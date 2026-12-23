// Boots the BUILT dist/remote.js against a local authorization server, and
// speaks raw JSON-RPC to it in both protocol eras. Raw on purpose: a client and
// a server from the same SDK can agree with each other and still both be wrong
// about the wire. Run `npm run build` first, as for tests/remote-startup.test.ts.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { pickTestUrl } from './test-db-guard.js';

export const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const REMOTE_ENTRY = resolve(REPO_ROOT, 'dist/remote.js');
const AUDIENCE = 'https://r2mcp-remote-harness.invalid/';

export const MODERN = '2026-07-28';

export interface TokenOptions {
  audience?: string;
  expiresInSeconds?: number;
}

export interface Issuer {
  url: string;
  token(options?: TokenOptions): Promise<string>;
  close(): Promise<void>;
}

export async function startIssuer(): Promise<Issuer> {
  const { publicKey, privateKey } = await generateKeyPair('RS256', { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid: 'harness', alg: 'RS256', use: 'sig' };
  let url = '';
  const server: Server = createServer((req, res) => {
    const body =
      req.url === '/.well-known/oauth-authorization-server'
        ? {
            issuer: url,
            jwks_uri: `${url}/jwks`,
            authorization_endpoint: `${url}/authorize`,
            token_endpoint: `${url}/token`,
            response_types_supported: ['code'],
          }
        : req.url === '/jwks'
          ? { keys: [jwk] }
          : null;
    res.writeHead(body ? 200 : 404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    token: ({ audience = AUDIENCE, expiresInSeconds = 3600 } = {}) => {
      const now = Math.floor(Date.now() / 1000);
      return new SignJWT({})
        .setProtectedHeader({ alg: 'RS256', kid: 'harness' })
        .setIssuedAt(now - 7200)
        .setIssuer(url)
        .setAudience(audience)
        .setSubject('harness-user')
        .setExpirationTime(now + expiresInSeconds)
        .sign(privateKey);
    },
    close: () => new Promise((done) => server.close(() => done())),
  };
}

export interface Remote {
  baseUrl: string;
  stderr(): string;
  stop(): Promise<void>;
}

/** Starts dist/remote.js on a free port. Rejects with its stderr if it exits instead. */
export async function startRemote(
  issuer: Issuer,
  scope: string,
  env: Record<string, string> = {},
): Promise<Remote> {
  const projectRoot = mkdtempSync(join(tmpdir(), 'r2mcp-remote-harness-'));
  const child: ChildProcessWithoutNullStreams = spawn('node', [REMOTE_ENTRY], {
    cwd: REPO_ROOT,
    // Minimal env: nothing from the developer's shell or .env can leak in.
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      NODE_ENV: process.env.NODE_ENV,
      PROJECT_ROOT: projectRoot,
      R2MCP_SCOPE: scope,
      R2MCP_DATABASE_URL: pickTestUrl(),
      R2MCP_OPENROUTER_API_KEY: 'placeholder-not-a-real-key',
      R2MCP_OAUTH_ISSUER: issuer.url,
      R2MCP_OAUTH_AUDIENCE: AUDIENCE,
      R2MCP_HTTP_PORT: '0',
      ...env,
    },
  });
  let stderr = '';
  const exited = new Promise<void>((done) => child.once('exit', () => done()));
  const stop = async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    await exited;
    rmSync(projectRoot, { recursive: true, force: true });
  };
  const port = await new Promise<string>((ready, fail) => {
    const timer = setTimeout(() => fail(new Error(`remote did not start: ${stderr}`)), 15_000);
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
      const match = /on http:\/\/127\.0\.0\.1:(\d+)/.exec(stderr);
      if (!match) return;
      clearTimeout(timer);
      ready(match[1]);
    });
    void exited.then(() => {
      clearTimeout(timer);
      fail(new Error(`remote exited with ${child.exitCode}: ${stderr}`));
    });
  }).catch(async (err) => {
    await stop();
    throw err;
  });
  return { baseUrl: `http://127.0.0.1:${port}`, stderr: () => stderr, stop };
}

export interface RpcMessage {
  result?: any;
  error?: { code: number; message: string };
}

/** The JSON-RPC message in a response, framed as JSON or as SSE. */
export async function payload(response: Response): Promise<RpcMessage> {
  const text = await response.text();
  if (!response.headers.get('content-type')?.startsWith('text/event-stream')) {
    return JSON.parse(text);
  }
  const data = text.split('\n').filter((line) => line.startsWith('data:'));
  return JSON.parse(data[data.length - 1].slice('data:'.length));
}

const BASE_HEADERS = {
  'Content-Type': 'application/json',
  Accept: 'application/json, text/event-stream',
};
const CLIENT_INFO = { name: 'r2mcp-wire-tests', version: '0' };

export function modernHeaders(method: string, name?: unknown): Record<string, string> {
  return {
    ...BASE_HEADERS,
    'MCP-Protocol-Version': MODERN,
    'Mcp-Method': method,
    ...(name ? { 'Mcp-Name': String(name) } : {}),
  };
}

export function modernBody(method: string, params: Record<string, unknown> = {}): string {
  const _meta = {
    'io.modelcontextprotocol/protocolVersion': MODERN,
    'io.modelcontextprotocol/clientInfo': CLIENT_INFO,
    'io.modelcontextprotocol/clientCapabilities': {},
  };
  return JSON.stringify({ jsonrpc: '2.0', id: 1, method, params: { _meta, ...params } });
}

/** One stateless request of the 2026-07-28 revision: no `initialize`, no session. */
export function modern(
  baseUrl: string,
  method: string,
  params: Record<string, unknown> = {},
  { token }: { token?: string } = {},
): Promise<Response> {
  return fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      ...modernHeaders(method, params.uri ?? params.name),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: modernBody(method, params),
  });
}

/** One request as a 2025-era client sends it. `version` omitted: no version header, as for `initialize`. */
export function legacy(
  baseUrl: string,
  method: string,
  params: Record<string, unknown> = {},
  { token, version }: { token?: string; version?: string } = {},
): Promise<Response> {
  return fetch(`${baseUrl}/mcp`, {
    method: 'POST',
    headers: {
      ...BASE_HEADERS,
      ...(version ? { 'MCP-Protocol-Version': version } : {}),
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
}

export function initializeParams(version: string): Record<string, unknown> {
  return { protocolVersion: version, capabilities: {}, clientInfo: CLIENT_INFO };
}
