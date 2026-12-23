// Agent Skills over MCP (SEP-2640) from the remote profile, on the
// wire, in both protocol eras.
import { createHash } from 'node:crypto';
import { createServer, request } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { SkillsExtension } from '@modelcontextprotocol/server/ext/skills';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { REMOTE_INSTRUCTIONS } from '../src/register/remote-descriptions.js';
import { createModernHandler } from '../src/remote-modern.js';
import { loadRemoteSkills } from '../src/remote-skills.js';
import {
  initializeParams,
  legacy,
  modern,
  modernBody,
  modernHeaders,
  payload,
  REPO_ROOT,
  startIssuer,
  startRemote,
  type Issuer,
  type Remote,
} from './remote-harness.js';
import { setupTestDb, teardownTestDb } from './setup.js';

const EXTENSION = 'io.modelcontextprotocol/skills';
const INVALID_PARAMS = -32602;
const METHOD_NOT_FOUND = -32601;
const PACKAGED = resolve(REPO_ROOT, 'src/skills');
const TOOLS = ['recall', 'reject', 'remember', 'search', 'stats'];
const SCOPE = 'r2mcp-remote-skills-test';

let issuer: Issuer;
let token: string;
let extraDir: string;
let remote: Remote;

function write(root: string, path: string, content: string | Buffer): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

const skillFile = (name: string, body = 'Do the thing.') =>
  `---\nname: ${name}\ndescription: Test skill ${name}.\n---\n\n${body}\n`;

async function call(method: string, params: Record<string, unknown> = {}): Promise<any> {
  const response = await modern(remote.baseUrl, method, params, { token });
  const body = await payload(response);
  expect(body.error, `${method} failed`).toBeUndefined();
  return body.result;
}

async function listedUris({ baseUrl }: { baseUrl: string }): Promise<string[]> {
  const { result } = await payload(await modern(baseUrl, 'skills/list', {}, { token }));
  return result.skills.map((s: any) => s.uri).sort();
}

async function toolNames({ baseUrl }: { baseUrl: string }): Promise<string[]> {
  const { result } = await payload(await modern(baseUrl, 'tools/list', {}, { token }));
  return result.tools.map((t: any) => t.name).sort();
}

beforeAll(async () => {
  await setupTestDb();
  issuer = await startIssuer();
  token = await issuer.token();

  extraDir = mkdtempSync(join(tmpdir(), 'r2mcp-extra-skills-'));
  write(extraDir, 'local-notes/SKILL.md', skillFile('local-notes'));
  write(extraDir, 'local-notes/references/more.md', 'More.\n');
  write(extraDir, 'local-notes/data.bin', Buffer.from([0, 255, 128, 10]));
  write(extraDir, 'local-notes/.DS_Store', 'junk');
  write(extraDir, 'README.md', 'Not a skill: private-readme-marker\n');
  write(extraDir, 'broken/SKILL.md', 'no frontmatter\n');
  // The packaged skill of the same name must win, whole.
  write(extraDir, 'remember/SKILL.md', skillFile('remember', 'override-marker'));
  write(extraDir, 'remember/extra.md', 'override-marker\n');
  write(extraDir, 'linked/SKILL.md', skillFile('linked'));
  symlinkSync(join(extraDir, 'README.md'), join(extraDir, 'linked/leak.md'));

  remote = await startRemote(issuer, SCOPE, { R2MCP_SKILLS_DIR: extraDir });
});

afterAll(async () => {
  await remote?.stop();
  await issuer?.close();
  await teardownTestDb();
  if (extraDir) rmSync(extraDir, { recursive: true, force: true });
});

describe('2026-07-28 clients', () => {
  it('discover the skills extension, the tools and the instructions', async () => {
    const result = await call('server/discover');
    expect(result.supportedVersions).toContain('2026-07-28');
    expect(result.capabilities.extensions).toHaveProperty([EXTENSION]);
    expect(result.capabilities).toHaveProperty('resources');
    expect(result.capabilities).toHaveProperty('tools');
    expect(result.instructions).toBe(REMOTE_INSTRUCTIONS);
  });

  it('are listed the packaged skills and the valid ones of the extra directory', async () => {
    const { skills } = await call('skills/list');
    expect(skills.map((s: any) => s.uri).sort()).toEqual([
      'skill://local-notes/SKILL.md',
      'skill://remember/SKILL.md',
    ]);
    for (const entry of skills) {
      expect((await call('skills/get', { uri: entry.uri })).skill).toEqual(entry);
    }
  });

  it('get static manifests that match the bytes on disk and on the wire', async () => {
    const { skills } = await call('skills/list');
    const served: string[] = [];
    for (const entry of skills) {
      const root = entry.frontmatter.name === 'remember' ? PACKAGED : extraDir;
      expect(Array.isArray(entry.resources)).toBe(true);
      for (const file of entry.resources) {
        const path = file.uri.slice('skill://'.length);
        served.push(path);
        const onDisk = readFileSync(join(root, path));
        const {
          contents: [content],
        } = await call('resources/read', { uri: file.uri });
        const onWire = Buffer.from(content.text ?? content.blob, content.text ? 'utf8' : 'base64');
        expect(onWire.equals(onDisk)).toBe(true);
        expect(file.size).toBe(onDisk.length);
        expect(file.digest).toBe(`sha256:${createHash('sha256').update(onDisk).digest('hex')}`);
      }
    }
    expect(served.sort()).toEqual([
      'local-notes/SKILL.md',
      'local-notes/data.bin',
      'local-notes/references/more.md',
      'remember/SKILL.md',
    ]);
  });

  it('say on stderr which skills are served and which were left out', () => {
    const log = remote.stderr();
    expect(log).toMatch(/skills: .*local-notes.*remember/);
    for (const skipped of ['broken', 'linked', 'remember']) {
      expect(log).toMatch(new RegExp(`skill.*${skipped}.*skipped`));
    }
  });

  it.each([
    'skill://nope/SKILL.md',
    'skill://remember/missing.md',
    'skill://remember/extra.md',
    'skill://remember',
    'skill://README.md',
    'skill://broken/SKILL.md',
    'skill://linked/SKILL.md',
    'skill://linked/leak.md',
    'skill://local-notes/.DS_Store',
    'skill://local-notes/../README.md',
    'skill://local-notes/../../remote.js',
    'skill://local-notes/%2e%2e/README.md',
    'skill://local-notes/..%2fREADME.md',
    'skill://../remote.js',
    'skill://local-notes//etc/passwd',
    'file:///etc/passwd',
  ])('are refused %s', async (uri) => {
    for (const method of ['resources/read', 'skills/get']) {
      const body = await payload(await modern(remote.baseUrl, method, { uri }, { token }));
      expect(body.result, `${method} served ${uri}`).toBeUndefined();
      expect(body.error?.code).toBe(INVALID_PARAMS);
    }
  });

  it('see the same five tools as older clients, schemas included', async () => {
    const { tools } = await call('tools/list');
    const old = await payload(
      await legacy(remote.baseUrl, 'tools/list', {}, { token, version: '2025-06-18' }),
    );
    const pick = (list: any[]) =>
      list
        .map(({ name, description, inputSchema }) => ({ name, description, inputSchema }))
        .sort((a, b) => a.name.localeCompare(b.name));
    expect(pick(tools).map((t) => t.name)).toEqual(TOOLS);
    expect(pick(tools)).toEqual(pick(old.result.tools));
  });

  it('can use the tools: a write lands, and an older client reads it back', async () => {
    const content = `Wire test memory ${Date.now()}`;
    const written = await call('tools/call', {
      name: 'remember',
      arguments: {
        operation: 'ADD',
        tier: 'preferences',
        content,
        metadata: { type: 'preference', topics: ['wire'] },
      },
    });
    expect(written.isError).toBeFalsy();
    const { id } = JSON.parse(written.content[0].text);
    expect(id).toBeTruthy();

    const args = { name: 'search', arguments: { filter: { topics: ['wire'] } } };
    const viaModern = await call('tools/call', args);
    const viaLegacy = await payload(
      await legacy(remote.baseUrl, 'tools/call', args, { token, version: '2025-06-18' }),
    );
    expect(viaModern.content).toEqual(viaLegacy.result.content);
    expect(viaModern.content[0].text).toContain(content);
  });

  it('get a tool error, not a write, for invalid arguments', async () => {
    const args = {
      name: 'remember',
      arguments: { operation: 'DELETE', tier: 'preferences', content: 'x', metadata: {} },
    };
    const body = await payload(await modern(remote.baseUrl, 'tools/call', args, { token }));
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0].text).toMatch(/operation.*DELETE/s);
  });

  it('are not turned away for the public Host and Origin the tunnel forwards', async () => {
    // fetch() cannot set Host, so this one request goes through node:http.
    const status = await new Promise((done, fail) => {
      const req = request(`${remote.baseUrl}/mcp`, {
        method: 'POST',
        headers: {
          ...modernHeaders('skills/list'),
          Authorization: `Bearer ${token}`,
          Host: 'memory.example.com',
          Origin: 'https://claude.ai',
        },
      });
      req.on('response', (res) => done(res.resume().statusCode));
      req.on('error', fail);
      req.end(modernBody('skills/list'));
    });
    expect(status).toBe(200);
  });
});

describe('auth covers every method', () => {
  it.each([
    ['server/discover', {}],
    ['tools/list', {}],
    ['tools/call', { name: 'stats', arguments: {} }],
    ['skills/list', {}],
    ['skills/get', { uri: 'skill://remember/SKILL.md' }],
    ['resources/list', {}],
    ['resources/templates/list', {}],
    ['resources/read', { uri: 'skill://remember/SKILL.md' }],
    ['resources/directory/read', { uri: 'skill://remember' }],
    ['subscriptions/listen', { notifications: {} }],
  ])('%s', async (method, params) => {
    const bad = [
      undefined,
      'garbage',
      await issuer.token({ audience: 'https://elsewhere.invalid/' }),
      await issuer.token({ expiresInSeconds: -60 }),
    ];
    for (const candidate of bad) {
      const refused = await modern(remote.baseUrl, method, params, { token: candidate });
      expect(refused.status).toBe(401);
      expect(refused.headers.get('www-authenticate')).toContain('resource_metadata=');
      expect(await refused.text()).not.toContain('skill://');
    }
    if (method === 'subscriptions/listen') return; // stays open by design
    expect((await modern(remote.baseUrl, method, params, { token })).status).toBe(200);
  });

  it('GET /mcp is not a way in', async () => {
    const headers = { Authorization: `Bearer ${token}`, 'MCP-Protocol-Version': '2026-07-28' };
    expect((await fetch(`${remote.baseUrl}/mcp`)).status).toBe(401);
    expect((await fetch(`${remote.baseUrl}/mcp`, { headers })).status).toBe(405);
  });
});

describe('2025-era clients are served as before', () => {
  it.each(['2025-03-26', '2025-06-18', '2025-11-25'])('%s', async (version) => {
    const { result } = await payload(
      await legacy(remote.baseUrl, 'initialize', initializeParams(version), { token }),
    );
    expect(result.protocolVersion).toBe(version);
    expect(result.serverInfo.name).toBe('r2mcp');
    expect(result.instructions).toBe(REMOTE_INSTRUCTIONS);
    expect(result.capabilities).toEqual({ tools: { listChanged: true } });

    const send = async (method: string, params = {}) =>
      payload(await legacy(remote.baseUrl, method, params, { token, version }));
    const { tools } = (await send('tools/list')).result;
    expect(tools.map((t: any) => t.name).sort()).toEqual(TOOLS);

    for (const method of ['skills/list', 'resources/list', 'server/discover']) {
      expect((await send(method)).error?.code).toBe(METHOD_NOT_FOUND);
    }
  });
});

describe('R2MCP_SKILLS_DIR', () => {
  it('is read once: edits and removals show only after a restart', async () => {
    const path = join(extraDir, 'local-notes/references/more.md');
    const uri = 'skill://local-notes/references/more.md';
    const before = readFileSync(path, 'utf8');
    try {
      writeFileSync(path, 'Edited.\n');
      expect((await call('resources/read', { uri })).contents[0].text).toBe(before);
      rmSync(path);
      expect((await call('resources/read', { uri })).contents[0].text).toBe(before);
    } finally {
      writeFileSync(path, before);
    }
  });

  it('blank means unset: only the packaged skills are served', async () => {
    const plain = await startRemote(issuer, SCOPE, { R2MCP_SKILLS_DIR: ' ' });
    try {
      const { result } = await payload(await modern(plain.baseUrl, 'skills/list', {}, { token }));
      expect(result.skills.map((s: any) => s.uri)).toEqual(['skill://remember/SKILL.md']);
    } finally {
      await plain.stop();
    }
  });

  it('missing or not a directory: logs it and serves the packaged skills', async () => {
    for (const bad of [join(extraDir, 'missing'), join(extraDir, 'README.md')]) {
      const server = await startRemote(issuer, SCOPE, { R2MCP_SKILLS_DIR: bad });
      try {
        expect(await listedUris(server)).toEqual(['skill://remember/SKILL.md']);
        expect(server.stderr()).toContain(`cannot read the skills directory ${bad}`);
      } finally {
        await server.stop();
      }
    }
  });

  // Root reads everything, so permissions cannot be tested as root.
  it.skipIf(process.getuid?.() === 0)(
    'unreadable parts cost only the skill or directory they are in',
    async () => {
      const root = mkdtempSync(join(tmpdir(), 'r2mcp-unreadable-skills-'));
      write(root, 'healthy/SKILL.md', skillFile('healthy'));
      write(root, 'bad-file/SKILL.md', skillFile('bad-file'));
      write(root, 'bad-file/notes.txt', 'x');
      write(root, 'bad-subdir/SKILL.md', skillFile('bad-subdir'));
      write(root, 'bad-subdir/references/a.md', 'x');
      write(root, 'bad-dir/SKILL.md', skillFile('bad-dir'));
      const closed = ['bad-file/notes.txt', 'bad-subdir/references', 'bad-dir'];
      for (const path of closed) chmodSync(join(root, path), 0);
      try {
        const partly = await startRemote(issuer, SCOPE, { R2MCP_SKILLS_DIR: root });
        try {
          expect(await listedUris(partly)).toEqual([
            'skill://healthy/SKILL.md',
            'skill://remember/SKILL.md',
          ]);
          for (const skipped of ['bad-file', 'bad-subdir', 'bad-dir']) {
            expect(partly.stderr()).toMatch(new RegExp(`skill ${skipped}: .*EACCES.*skipped`));
          }
          expect(await toolNames(partly)).toEqual(TOOLS);
        } finally {
          await partly.stop();
        }

        chmodSync(root, 0);
        const none = await startRemote(issuer, SCOPE, { R2MCP_SKILLS_DIR: root });
        try {
          expect(await listedUris(none)).toEqual(['skill://remember/SKILL.md']);
          expect(none.stderr()).toContain(`cannot read the skills directory ${root}`);
        } finally {
          await none.stop();
        }
      } finally {
        chmodSync(root, 0o700);
        for (const path of closed) chmodSync(join(root, path), 0o700);
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it('takes skills one level deep only, so no name is published twice', async () => {
    const root = mkdtempSync(join(tmpdir(), 'r2mcp-nested-skills-'));
    write(root, 'local/remember/SKILL.md', skillFile('remember', 'nested-marker'));
    write(root, 'group/deep/other/SKILL.md', skillFile('other'));
    write(root, 'outer/SKILL.md', skillFile('outer'));
    write(root, 'outer/remember/SKILL.md', skillFile('remember', 'nested-marker'));
    write(root, 'healthy/SKILL.md', skillFile('healthy'));
    const server = await startRemote(issuer, SCOPE, { R2MCP_SKILLS_DIR: root });
    try {
      const { result } = await payload(await modern(server.baseUrl, 'skills/list', {}, { token }));
      const names = result.skills.map((s: any) => s.frontmatter.name).sort();
      expect(names).toEqual(['healthy', 'remember']);
      for (const uri of ['skill://local/remember/SKILL.md', 'skill://outer/remember/SKILL.md']) {
        const body = await payload(await modern(server.baseUrl, 'skills/get', { uri }, { token }));
        expect(body.error?.code).toBe(INVALID_PARAMS);
      }
      for (const skipped of ['local', 'group', 'outer']) {
        expect(server.stderr()).toMatch(new RegExp(`skill ${skipped}: .*skipped`));
      }
    } finally {
      await server.stop();
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('without a catalog', () => {
  it('loading resolves to nothing instead of failing', async () => {
    const load = vi.spyOn(SkillsExtension, 'load').mockRejectedValue(new Error('no catalog'));
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await loadRemoteSkills()).toBeUndefined();
      expect(log.mock.calls.flat().join('\n')).toMatch(/serving the tools without skills.*no catalog/);
    } finally {
      load.mockRestore();
      log.mockRestore();
    }
  });

  it('the tools are served, and the extension is not advertised', async () => {
    const handle = createModernHandler(SCOPE, undefined);
    const server = createServer((req, res) => void handle(req, res));
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const bare = { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
    try {
      const { result } = await payload(await modern(bare.baseUrl, 'server/discover'));
      expect(result.capabilities).toHaveProperty('tools');
      expect(result.capabilities.extensions ?? {}).not.toHaveProperty([EXTENSION]);
      expect(await toolNames(bare)).toEqual(TOOLS);
    } finally {
      server.closeAllConnections();
      await new Promise((done) => server.close(done));
    }
  });
});

describe('the stdio profile', () => {
  it('does not reach the skills code or the 2026-07-28 SDK', () => {
    const seen = new Set<string>();
    const queue = [resolve(REPO_ROOT, 'src/index.ts')];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      const source = readFileSync(file, 'utf8');
      expect(source, file).not.toMatch(/@modelcontextprotocol\/(server|node|core)/);
      for (const [, spec] of source.matchAll(/(?:from|import|import\()\s*['"](\.[^'"]+)\.js['"]/g)) {
        queue.push(resolve(dirname(file), `${spec}.ts`));
      }
    }
    expect(seen.size).toBeGreaterThan(20);
    expect([...seen].map((f) => relative(REPO_ROOT, f))).not.toContain('src/remote-modern.ts');
  });
});

describe('packaged skill text', () => {
  const names = existsSync(PACKAGED) ? readdirSync(PACKAGED) : [];

  it('is the remember skill, and the build copies it', () => {
    expect(names).toEqual(['remember']);
    const file = 'remember/SKILL.md';
    expect(readFileSync(resolve(REPO_ROOT, 'dist/skills', file), 'utf8')).toBe(
      readFileSync(join(PACKAGED, file), 'utf8'),
    );
  });

  it('fits a chat client of any deployment', () => {
    const text = readFileSync(join(PACKAGED, 'remember/SKILL.md'), 'utf8');
    // No people, machines, addresses, or one deployment's scope names.
    expect(text).not.toMatch(/dustin|ai-landscape|\/Users\/|~\/|@\w+\.\w+|https?:\/\//i);
    // Only what the remote profile has: no files, slash commands or stdio-only tools.
    expect(text).not.toMatch(/markdown|\.md\b|\/remember|mcp__/i);
    expect(text).not.toMatch(/`(meditate|compile|lint|classify|extract_entities|dump_edges)/);
    for (const word of ['ADD', 'UPDATE', 'ARCHIVE', 'REJECTION']) expect(text).toContain(word);
    for (const tier of ['preferences', 'project-context', 'conversations']) {
      expect(text).toContain(tier);
    }
    expect(text.split('\n').length).toBeLessThan(60);
  });
});
