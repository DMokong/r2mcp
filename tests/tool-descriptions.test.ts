/**
 * trk-q3t0.7 — what a model sees in tools/list on the stdio server. Lists the
 * tools through a real MCP client, so this checks the shipped text, not a copy.
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { beforeAll, describe, expect, it } from 'vitest';
import { registerClassify } from '../src/register/classify.js';
import { registerCompile } from '../src/register/compile.js';
import { registerDumpEdgesSidecar } from '../src/register/dump-edges-sidecar.js';
import { registerExtractEntities } from '../src/register/extract-entities.js';
import { registerLint } from '../src/register/lint.js';
import { registerMeditate } from '../src/register/meditate.js';
import { registerRecall } from '../src/register/recall.js';
import { registerReject } from '../src/register/reject.js';
import { registerRemember } from '../src/register/remember.js';
import { registerSearch } from '../src/register/search.js';
import { registerStats } from '../src/register/stats.js';

interface Schema {
  description?: string;
  properties?: Record<string, Schema>;
}
interface Tool {
  name: string;
  description?: string;
  inputSchema: Schema;
}

let tools: Record<string, Tool>;

beforeAll(async () => {
  const server = new McpServer({ name: 'test', version: '0.0.0' });
  const ctx = { scope: 'test', projectRoot: '/nonexistent' };
  for (const register of [
    registerRemember,
    registerRecall,
    registerSearch,
    registerStats,
    registerReject,
    registerMeditate,
    registerCompile,
    registerClassify,
    registerExtractEntities,
    registerDumpEdgesSidecar,
    registerLint,
  ]) {
    register(server, ctx);
  }
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'test', version: '0.0.0' });
  await Promise.all([server.connect(a), client.connect(b)]);
  const listed = (await client.listTools()).tools as Tool[];
  tools = Object.fromEntries(listed.map((t) => [t.name, t]));
  await client.close();
});

describe('stdio tool descriptions', () => {
  it('carry no internal spec or issue ids', () => {
    expect(Object.keys(tools)).toHaveLength(11);
    for (const tool of Object.values(tools)) {
      expect(JSON.stringify(tool), tool.name).not.toMatch(/SPEC-\d|\b(?:claw|trk)-[a-z0-9]/i);
    }
  });

  it('remember explains every operation and tier', () => {
    const { properties = {} } = tools.remember.inputSchema;
    for (const op of ['ADD', 'UPDATE', 'ARCHIVE', 'REJECTION', 'NOOP']) {
      expect(properties.operation.description).toContain(op);
    }
    for (const tier of ['preferences', 'project-context', 'conversations']) {
      expect(properties.tier.description).toContain(tier);
    }
  });

  it('remember says when target_id is required and where to get it', () => {
    const text = tools.remember.inputSchema.properties?.target_id.description ?? '';
    expect(text).toMatch(/required for UPDATE and ARCHIVE/i);
    expect(text).toMatch(/recall|search/);
  });

  it('remember says an ARCHIVE with content stores a replacement', () => {
    const text = tools.remember.inputSchema.properties?.content.description ?? '';
    expect(text).toMatch(/ARCHIVE/);
    expect(text).toMatch(/empty/i);
  });

  it("search ties its persons filter to remember's people", () => {
    const filter = tools.search.inputSchema.properties?.filter;
    expect(filter?.properties?.persons.description).toMatch(/people/);
  });
});
