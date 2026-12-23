import { spawn, type ChildProcess } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { completionErrorFor } from './errors.js';
import type {
  CompleteRequest,
  CompleteResponse,
  LLMProvider,
  LogicalModel,
  ProviderName,
} from './types.js';

/**
 * Claude Code headless adapter.
 *
 * Spawns `claude -p <prompt> --output-format=json` and reads the JSON envelope
 * from stdout. Auth is OAuth-based (Max plan); `cost_usd` is exactly 0 for
 * every call (Max-covered, D.AC5 strict equality).
 *
 * Probe: `probeClaudeCode()` runs a minimal prompt with a 5s timeout to
 * detect whether the binary is on PATH and the user is logged in.
 */

// Map logical models to the model identifiers Claude Code's CLI accepts.
// claw-x1mg: keep these on the LATEST generation of each tier — a stale id
// here is invisible until a job fails at runtime. Validated against the
// installed CLI on 2026-12-24.
const MODEL_IDS: Record<LogicalModel, string> = {
  haiku: 'claude-haiku-5-5',
  opus: 'claude-opus-5-6',
  sonnet: 'claude-sonnet-5-6',
};

const DEFAULT_PROBE_TIMEOUT_MS = 5_000;
const DEFAULT_RUN_TIMEOUT_MS = 120_000;
const DEFAULT_CONCURRENCY = 2;
const MAX_CONCURRENCY = 16;

/**
 * Slim harness (trk-72v). The provider's prompt is self-contained — the system
 * section is inlined as `[SYSTEM]…[/SYSTEM]` — so everything Claude Code loads
 * around it is overhead: the working directory's CLAUDE.md, settings hooks,
 * plugins, MCP servers, tool schemas and the default agent system prompt.
 * Measured from a real workspace (2026-09-15): ~44K cache-write + ~19K
 * cache-read tokens per call with the harness, 2–5K without, the same answers
 * on classify/extract prompts, ~4x faster, and no session transcript written
 * per call. Slim calls run from an empty directory outside any project so no
 * CLAUDE.md is discovered.
 *
 * `--bare` is deliberately not used: it never reads OAuth/keychain
 * credentials, which is how the Max plan authenticates.
 */
export const SLIM_SYSTEM_PROMPT =
  "You are a precise text-processing function. Follow the user's instructions exactly and output only what they ask for.";

export const SLIM_ARGS: readonly string[] = [
  '--setting-sources',
  'project',
  '--strict-mcp-config',
  '--tools',
  '',
  '--disable-slash-commands',
  '--no-session-persistence',
  '--system-prompt',
  SLIM_SYSTEM_PROMPT,
];

/** Slim unless `R2MCP_CLAUDE_SLIM=0`. */
export function slimFromEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.R2MCP_CLAUDE_SLIM !== '0';
}

/** `R2MCP_CLAUDE_CONCURRENCY` when it is an integer in 1..16, else 2 (D.R6). */
export function concurrencyFromEnv(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.R2MCP_CLAUDE_CONCURRENCY);
  return Number.isInteger(n) && n >= 1 && n <= MAX_CONCURRENCY ? n : DEFAULT_CONCURRENCY;
}

/**
 * The directory slim calls run from: private to this user, made once per
 * process and removed at exit. Project settings are enabled for slim calls and
 * can hold hooks, so anyone able to write here could run code as this user.
 * That rules out a predictable name in a shared temp directory. The check on
 * reuse covers a temp cleaner removing the directory during a long run, after
 * which its name is free for others.
 */
let slimDir: string | null = null;

function privateSlimCwd(): string {
  if (slimDir && isPrivateAndEmpty(slimDir)) return slimDir;
  const dir = mkdtempSync(join(tmpdir(), 'r2mcp-claude-slim-')); // mode 0700
  process.once('exit', () => rmSync(dir, { recursive: true, force: true }));
  slimDir = dir;
  return dir;
}

function slimCwd(override?: string): string {
  if (!override) return privateSlimCwd();
  mkdirSync(override, { recursive: true });
  return override;
}

function isPrivateAndEmpty(dir: string): boolean {
  try {
    const stat = lstatSync(dir); // not stat: a symlink must not pass
    return (
      stat.isDirectory() &&
      stat.uid === (process.getuid?.() ?? stat.uid) &&
      (process.platform === 'win32' || (stat.mode & 0o077) === 0) &&
      readdirSync(dir).length === 0
    );
  } catch {
    return false;
  }
}

export interface ClaudeCodeOptions {
  /** Override the binary name (tests use this to point at a stub). */
  binary?: string;
  /** Override the spawn function (tests use this to inject a mock child process). */
  spawnFn?: typeof spawn;
  /** Per-call timeout in milliseconds. Default 120s. */
  runTimeoutMs?: number;
  /** Run calls without the Claude Code project harness. Default: true unless R2MCP_CLAUDE_SLIM=0. */
  slim?: boolean;
  /**
   * Directory slim calls run from, created if missing. Must not be writable by
   * other users. Default: a private temporary directory, removed at exit.
   */
  slimCwd?: string;
  /** Parallel subprocess cap. Default: R2MCP_CLAUDE_CONCURRENCY, else 2. */
  concurrencyLimit?: number;
}

export class ClaudeCodeProvider implements LLMProvider {
  readonly name: ProviderName = 'claude-code';
  // Subprocess overhead — keep this conservative by default (D.R6). Slim calls
  // are light enough that operators may raise it via R2MCP_CLAUDE_CONCURRENCY.
  readonly concurrencyLimit: number;

  private readonly binary: string;
  private readonly spawnFn: typeof spawn;
  private readonly runTimeoutMs: number;
  private readonly slim: boolean;
  private readonly slimCwd?: string;

  constructor(opts: ClaudeCodeOptions = {}) {
    // Resolution precedence: explicit opts.binary → R2MCP_CLAUDE_BIN env →
    // bare 'claude'. The env var lets packaged consumers point at an
    // absolute install path (e.g., ~/.local/bin/claude) when the spawning
    // process inherits a sanitized PATH (launchd jobs, systemd services).
    this.binary = opts.binary ?? process.env.R2MCP_CLAUDE_BIN ?? 'claude';
    this.spawnFn = opts.spawnFn ?? spawn;
    this.runTimeoutMs = opts.runTimeoutMs ?? DEFAULT_RUN_TIMEOUT_MS;
    this.slim = opts.slim ?? slimFromEnv();
    this.slimCwd = opts.slimCwd;
    this.concurrencyLimit = opts.concurrencyLimit ?? concurrencyFromEnv();
  }

  async complete(req: CompleteRequest): Promise<CompleteResponse> {
    const startedAt = Date.now();
    const args = [
      '-p',
      this.composePrompt(req),
      '--output-format=json',
      '--model',
      MODEL_IDS[req.model],
      ...(req.effort ? ['--effort', req.effort] : []),
      ...(this.slim ? SLIM_ARGS : []),
    ];
    let stdout: string;
    try {
      stdout = await runClaude(
        this.spawnFn,
        this.binary,
        args,
        this.runTimeoutMs,
        this.slim ? slimCwd(this.slimCwd) : undefined,
      );
    } catch (err) {
      // An unfinished reply may also exit non-zero; the envelope tells them apart.
      if (err instanceof ClaudeExitError) throwIfUnfinished(err.stdout);
      throw err;
    }
    throwIfUnfinished(stdout);
    const parsed = parseClaudeJson(stdout);
    return {
      response: parsed.text,
      cost_usd: 0, // Max-covered (D.AC5 strict equality)
      latency_ms: Date.now() - startedAt,
      raw: parsed.raw,
    };
  }

  private composePrompt(req: CompleteRequest): string {
    if (!req.system) return req.prompt;
    // Claude Code headless takes a single prompt string. Inline the system
    // section so the same prompt structure works across providers.
    return `[SYSTEM]\n${req.system}\n[/SYSTEM]\n\n${req.prompt}`;
  }
}

/**
 * Probe whether Claude Code is logged in. Fast (~5s timeout). Used by
 * `selectProvider()` for auto-fallback (D.AC1).
 */
export async function probeClaudeCode(
  opts: {
    binary?: string;
    spawnFn?: typeof spawn;
    timeoutMs?: number;
    slim?: boolean;
    slimCwd?: string;
  } = {},
): Promise<boolean> {
  const binary = opts.binary ?? process.env.R2MCP_CLAUDE_BIN ?? 'claude';
  const spawnFn = opts.spawnFn ?? spawn;
  const timeoutMs = opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
  const slim = opts.slim ?? slimFromEnv();
  const args = ['-p', 'ok', '--output-format=json', ...(slim ? SLIM_ARGS : [])];
  try {
    const out = await runClaude(
      spawnFn,
      binary,
      args,
      timeoutMs,
      slim ? slimCwd(opts.slimCwd) : undefined,
    );
    const parsed = parseClaudeJson(out);
    return typeof parsed.text === 'string';
  } catch {
    return false;
  }
}

/**
 * claw-8cjf.7: an ENOENT here means the claude CLI isn't on this process's
 * PATH (common under launchd / MCP hosts with sanitized PATH). Name the
 * escape hatch instead of surfacing a bare `spawn claude ENOENT`.
 */
function wrapSpawnError(err: Error, binary: string): Error {
  if ((err as NodeJS.ErrnoException).code !== 'ENOENT') return err;
  return new Error(
    `could not spawn '${binary}' (ENOENT) — the claude CLI is not on this process's PATH. ` +
      `Set R2MCP_CLAUDE_BIN to the absolute path of the claude binary ` +
      `(e.g. ~/.local/bin/claude) in your environment or .mcp.json "env" block.`,
    { cause: err },
  );
}

/** A non-zero exit, with whatever the CLI had already printed. */
class ClaudeExitError extends Error {
  constructor(
    message: string,
    readonly stdout: string,
  ) {
    super(message);
    this.name = 'ClaudeExitError';
  }
}

/**
 * Throw when the envelope says the model did not finish its reply, or that the
 * `result` text is an error report rather than a reply. Output that is not an
 * envelope is left for the caller to report.
 */
function throwIfUnfinished(stdout: string): void {
  let envelope: { stop_reason?: unknown; is_error?: unknown; result?: unknown } | null;
  try {
    envelope = JSON.parse(stdout);
  } catch {
    return;
  }
  const text = typeof envelope?.result === 'string' ? envelope.result : '';
  const failure = completionErrorFor(envelope?.stop_reason, {
    provider: 'claude-code',
    cost_usd: 0,
    partial: text,
  });
  if (failure) throw failure;
  if (envelope?.is_error === true) {
    throw new Error(`claude reported an error: ${text.slice(0, 500)}`);
  }
}

function runClaude(
  spawnFn: typeof spawn,
  binary: string,
  args: string[],
  timeoutMs: number,
  cwd?: string,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawnFn(binary, args, { stdio: ['ignore', 'pipe', 'pipe'], ...(cwd ? { cwd } : {}) });
    } catch (err) {
      reject(wrapSpawnError(err instanceof Error ? err : new Error(String(err)), binary));
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        /* ignore */
      }
    }, timeoutMs);
    child.stdout?.on('data', (d: Buffer | string) => {
      stdout += d.toString();
    });
    child.stderr?.on('data', (d: Buffer | string) => {
      stderr += d.toString();
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(wrapSpawnError(err, binary));
    });
    child.on('exit', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) return reject(new Error(`claude timed out after ${timeoutMs}ms`));
      if (code !== 0) {
        return reject(
          new ClaudeExitError(
            `claude exited ${code} (signal=${signal}): ${stderr.slice(0, 500)}`,
            stdout,
          ),
        );
      }
      resolve(stdout);
    });
  });
}

interface ClaudeJsonEnvelope {
  text: string;
  raw: unknown;
}

export function parseClaudeJson(stdout: string): ClaudeJsonEnvelope {
  // Claude Code's --output-format=json envelope wraps the assistant response.
  // Shape varies slightly across versions; the canonical fields are
  // { result: "...", ... } or { messages: [...], ... }. We accept either.
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error(`Claude Code output was not JSON: ${stdout.slice(0, 200)}`);
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error('Claude Code JSON envelope is not an object');
  }
  const obj = parsed as Record<string, unknown>;
  // Preferred: top-level `result` field
  if (typeof obj.result === 'string') {
    return { text: obj.result, raw: parsed };
  }
  // Fallback: messages array, take the last assistant message text
  if (Array.isArray(obj.messages)) {
    const msgs = obj.messages as Array<Record<string, unknown>>;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i];
      if (m.role !== 'assistant') continue;
      if (typeof m.content === 'string') return { text: m.content, raw: parsed };
      if (Array.isArray(m.content)) {
        const text = m.content
          .filter((b: unknown): b is { type: 'text'; text: string } => {
            return !!b && typeof b === 'object' && (b as { type?: unknown }).type === 'text';
          })
          .map((b) => b.text)
          .join('');
        if (text) return { text, raw: parsed };
      }
    }
  }
  throw new Error(`Claude Code JSON envelope had no readable response: ${stdout.slice(0, 200)}`);
}
