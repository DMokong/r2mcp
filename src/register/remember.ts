import { z } from 'zod';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { remember } from '../tools/remember.js';
import { withToolSpan } from '../telemetry.js';
import { asMcpResponse } from '../mcp-response.js';
import type { RememberContext } from './types.js';

const DESCRIPTION =
  'Store, update, or archive a memory in the long-term memory system. Check for an existing memory on the topic with recall or search first: ADD if there is none, UPDATE or ARCHIVE it by target_id if there is. Response includes a next_tools[] array of {name, usage, why} suggested follow-ups (may be empty).';

export function registerRemember(server: McpServer, ctx: RememberContext): void {
  server.tool(
    'remember',
    ctx.description ?? DESCRIPTION,
    {
      operation: z
        .enum(['ADD', 'UPDATE', 'ARCHIVE', 'REJECTION', 'NOOP'])
        .describe(
          'ADD: store something new; text identical to a stored memory only refreshes that memory. ' +
            'UPDATE: overwrite memory target_id with this content, tier and metadata; fields left out are cleared, not kept. ' +
            'ARCHIVE: retire memory target_id because it no longer holds; recall stops returning it, and non-empty content is stored as its replacement. ' +
            'REJECTION: store an approach the user turned down, with the reason; recall leaves these out. ' +
            'NOOP: store nothing.',
        ),
      tier: z
        .enum(['preferences', 'project-context', 'conversations'])
        .describe(
          'preferences: how the user wants things done, decisions with their rationale, corrections. ' +
            'project-context: what exists and its state (architecture, systems, work in progress). ' +
            'conversations: continuity between sessions (open threads, things mentioned in passing).',
        ),
      content: z
        .string()
        .describe(
          'The memory text, understandable on its own. For ARCHIVE, the replacement memory, or an empty string to archive without one.',
        ),
      metadata: z.object({
        type: z
          .enum(['preference', 'decision', 'context', 'relationship', 'observation', 'rejection'])
          .describe('Kind of memory. Stored as rejection whatever is given for REJECTION.'),
        topics: z.array(z.string()).optional().describe('1-3 short lowercase tags'),
        people: z
          .array(z.string())
          .optional()
          .describe('People the memory is about; search finds them with filter.persons'),
        section: z.string().optional().describe('Heading to group the memory under'),
        date: z.string().optional().describe('YYYY-MM-DD the memory refers to'),
      }),
      target_id: z
        .string()
        .optional()
        .describe(
          'Id of the memory to change. Required for UPDATE and ARCHIVE, which do nothing without it; get it from recall, search, or an earlier remember response. Ignored by the other operations.',
        ),
      scope: z
        .string()
        .optional()
        .describe(
          'Write to a specific project scope instead of the default (e.g. "ai-landscape" for digest extracts). Defaults to the server scope.',
        ),
    },
    async (args) => {
      const result = await withToolSpan(
        'remember',
        {
          operation: args.operation,
          tier: args.tier,
        },
        async (span) => {
          const r = await remember(
            {
              operation: args.operation,
              tier: args.tier,
              content: args.content,
              metadata: args.metadata,
              target_id: args.target_id,
            },
            args.scope ?? ctx.scope,
          );
          // SPEC-059 parity: this replaces the three in-tool triggerGraphRebuild
          // call sites that used to live in src/tools/remember.ts (lines 104,
          // 159, 213 pre-change). Those fired after a successful ADD/REJECTION
          // insert, a successful UPDATE, and a successful ARCHIVE. Every
          // non-firing return path (NOOP, missing/unmatched target_id,
          // unknown operation) returns no `id`; the dedup path is the one
          // return that carries an `id` without having written new content, and
          // it is the only one that sets `dedup: true` — hence the guard.
          if (r.id && !r.dedup) ctx.afterWrite?.();
          span.setAttribute('dedup_triggered', r.dedup ?? false);
          return r;
        },
      );

      return asMcpResponse('remember', result, args);
    },
  );
}
