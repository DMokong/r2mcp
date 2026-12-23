import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
  closeSync,
  openSync,
} from 'node:fs';
import { join } from 'node:path';
import type { CompletionFailure } from '../completion-failures.js';
import type { RunSummary, StateRecord } from './types.js';

export interface EntityStateInit {
  runId: string;
  dataDir: string;
  resumeFrom?: string;
}

const RAW_TRUNC = 2048;
const STATE_FILE = 'entity-state.jsonl';
const RUNS_DIR = 'entity-state.runs';
const TERMINAL: ReadonlySet<StateRecord['status']> = new Set(['extracted', 'skipped', 'refused']);

export class EntityState {
  readonly runId: string;
  private readonly dataDir: string;
  private readonly stateFile: string;
  private readonly terminalMemoryIds = new Set<string>();

  constructor({ runId, dataDir, resumeFrom }: EntityStateInit) {
    this.runId = runId;
    this.dataDir = dataDir;
    if (!existsSync(dataDir)) mkdirSync(dataDir, { recursive: true });
    this.stateFile = join(dataDir, STATE_FILE);
    if (!existsSync(this.stateFile)) closeSync(openSync(this.stateFile, 'a'));
    if (resumeFrom) this.loadTerminalSet(resumeFrom);
  }

  private loadTerminalSet(resumeRunId: string): void {
    const content = readFileSync(this.stateFile, 'utf8');
    const finished = new Map<string, StateRecord>();
    for (const line of content.split('\n')) {
      if (!line.trim()) continue;
      let rec: StateRecord;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (rec.run_id !== resumeRunId) continue;
      // parse_failed, completion_failed and cap_reached are intentionally
      // non-terminal — re-run will retry
      if (TERMINAL.has(rec.status)) finished.set(rec.memory_id, rec);
    }
    // A resume runs under a new run_id. Carry the finished memories over, or
    // resuming that run in turn would pay for them again.
    for (const [memoryId, rec] of finished) {
      this.terminalMemoryIds.add(memoryId);
      if (resumeRunId !== this.runId) this.appendRecord({ ...rec, run_id: this.runId });
    }
  }

  isMemoryTerminal(memoryId: string): boolean {
    return this.terminalMemoryIds.has(memoryId);
  }

  /**
   * Append a terminal-status row for one memory. Flushes synchronously.
   *
   * Per-record sync flush (see appendRecord) is intentional: it guarantees
   * a crash mid-run can be resumed exactly. At current corpus scale (~100
   * memories per run) the syscall overhead is negligible — the LLM call
   * dominates the loop.
   *
   * TODO(perf, claw-2jbo finding 5): batch flushes (every N records or
   * every M seconds) when the corpus exceeds ~1000 memories. Until then,
   * durability beats batching.
   */
  recordTerminal(memoryId: string, status: 'extracted' | 'skipped' | 'refused'): void {
    this.terminalMemoryIds.add(memoryId);
    this.appendRecord({
      run_id: this.runId,
      memory_id: memoryId,
      status,
      timestamp: new Date().toISOString(),
    });
  }

  /**
   * Append a parse_failed row (non-terminal — resume will retry).
   *
   * Same per-record sync flush as recordTerminal; same durability rationale.
   * See TODO(perf, claw-2jbo finding 5) on recordTerminal.
   */
  recordParseFailed(memoryId: string, raw: string): void {
    this.appendRecord({
      run_id: this.runId,
      memory_id: memoryId,
      status: 'parse_failed',
      timestamp: new Date().toISOString(),
      raw: raw.length > RAW_TRUNC ? raw.slice(0, RAW_TRUNC) : raw,
    });
  }

  /** Append a cap_reached row (non-terminal — a resume with more budget continues). */
  recordCapReached(memoryId: string): void {
    this.appendRecord({
      run_id: this.runId,
      memory_id: memoryId,
      status: 'cap_reached',
      timestamp: new Date().toISOString(),
    });
  }

  /** Append a completion_failed row (non-terminal — resume will retry). */
  recordCompletionFailed(memoryId: string, failure: CompletionFailure): void {
    this.appendRecord({
      run_id: this.runId,
      memory_id: memoryId,
      status: 'completion_failed',
      timestamp: new Date().toISOString(),
      failure,
    });
  }

  /**
   * Sync-append a state record to the JSONL state file. Per-record flush
   * is durability-first by design — see recordTerminal doc-comment for the
   * crash-recovery rationale and the batching TODO. Do not refactor to
   * async/batched writes without a covering benchmark on real backfill load.
   */
  private appendRecord(rec: StateRecord): void {
    appendFileSync(this.stateFile, JSON.stringify(rec) + '\n');
  }

  close(): void {
    /* explicit no-op; appendFileSync flushes per call */
  }

  writeRunSummary(summary: RunSummary): void {
    const runsDir = join(this.dataDir, RUNS_DIR);
    if (!existsSync(runsDir)) mkdirSync(runsDir, { recursive: true });
    writeFileSync(join(runsDir, `${summary.run_id}.json`), JSON.stringify(summary, null, 2));
  }
}
