import type { IncomingMessage, ServerResponse } from 'node:http';
import type { McpServer as LegacyMcpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { toJsonSchemaCompat } from '@modelcontextprotocol/sdk/server/zod-json-schema-compat.js';
import { toNodeHandler } from '@modelcontextprotocol/node';
import {
  createMcpHandler,
  McpServer,
  type CallToolResult,
  type StandardSchemaWithJSON,
} from '@modelcontextprotocol/server';
import type { SkillCatalog } from '@modelcontextprotocol/server/ext/skills';
import { z, type ZodRawShape } from 'zod';
import { REMOTE_INSTRUCTIONS } from './register/remote-descriptions.js';
import { registerRemoteProfile } from './register/remote-profile.js';
import { SERVER_VERSION } from './register/version.js';

/**
 * Protocol revision 2026-07-28 for the remote profile: the same five tools,
 * plus Agent Skills, which exist only from that revision on. It needs the v2
 * SDK. Older clients never get here; src/remote.ts keeps serving them with v1.
 */
const FIRST_MODERN_REVISION = '2026-07-28';

/**
 * Whether a request declares revision 2026-07-28 or later. The header alone
 * decides (clients of those revisions must send it), so the body of every
 * other request is left unread for the v1 transport.
 */
export function isModernRequest(req: IncomingMessage): boolean {
  const version = req.headers['mcp-protocol-version'];
  return (
    typeof version === 'string' &&
    /^\d{4}-\d{2}-\d{2}$/.test(version) &&
    version >= FIRST_MODERN_REVISION
  );
}

export function createModernHandler(
  scope: string,
  skills: SkillCatalog | undefined,
): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  const onerror = (err: Error) => console.error('[r2mcp-remote] 2026-07-28 request:', err.message);
  const handler = createMcpHandler(
    () => {
      const server = new McpServer(
        { name: 'r2mcp', version: SERVER_VERSION },
        { instructions: REMOTE_INSTRUCTIONS, extensions: skills ? [skills] : [] },
      );
      registerRemoteProfile(asLegacyServer(server), { scope });
      return server;
    },
    { legacy: 'reject', onerror },
  );
  return toNodeHandler(handler, { onerror });
}

type ToolHandler = (args: unknown) => Promise<CallToolResult>;

/**
 * Lets the shared tool registrations, written against the v1 server, register
 * on a v2 one. `tool()` in the one form they use is all of v1 it provides.
 */
function asLegacyServer(server: McpServer): LegacyMcpServer {
  const tool = (name: string, description: string, shape: ZodRawShape, handler: ToolHandler) =>
    server.registerTool(name, { description, inputSchema: inputSchema(shape) }, handler);
  return { tool } as unknown as LegacyMcpServer;
}

/** Validates with zod 3 and advertises the JSON Schema that v1 advertises. */
function inputSchema(shape: ZodRawShape): StandardSchemaWithJSON {
  const schema = z.object(shape);
  const json = () => toJsonSchemaCompat(schema, { strictUnions: true, pipeStrategy: 'input' });
  return { '~standard': { ...schema['~standard'], jsonSchema: { input: json, output: json } } };
}
