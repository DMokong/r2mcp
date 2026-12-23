// SPEC-046 Task 6 — extractor driver.
//
// Orchestrates pre-filter → LLM call → strict parse → DB writes → state
// recording → run summary, with cost cap enforcement and resume support.
// All DB writes go through the entity DB layer (Task 4), which accepts both
// pg.Pool and pg.PoolClient. State machinery is delegated to EntityState
// (Task 5).

import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { noCompletionFailures, type CompletionFailureCounts } from '../completion-failures.js';
import { CompletionError } from '../providers/errors.js';
import { completeWithRetry } from '../providers/retry.js';
import type { CompleteResponse, LLMProvider } from '../providers/types.js';
import { withLLMCallSpan } from '../telemetry.js';
import { effortFor, resolveModelTier } from '../model-tier.js';
import { buildExtractionPrompt, parseExtractionResponse, type PromptInput } from './prompt.js';
import {
  findCandidateMemories,
  getTopEntitiesByFrequency,
  upsertEntity,
  linkMemoryToEntity,
} from './db.js';
import { normalizeEntityName } from './normalize.js';
import { currentScope } from '../env.js';
import { EntityState } from './state.js';
import type { RunSummary } from './types.js';

export interface RunExtractorOptions {
  client: pg.Pool | pg.PoolClient;
  provider: LLMProvider;
  dataDir: string;
  maxCostUsd: number;
  contextTopN: number;
  /** claw-nyxd: extraction operates within one project scope (default: current). */
  scope?: string;
  sinceDays?: number;
  full?: boolean;
  resumeFrom?: string;
}

// Thinking counts toward the cap: 366-561 tokens measured on Sonnet 5.6 at
// medium effort, more for a memory that names many entities (trk-q3t0.7).
const MAX_OUTPUT_TOKENS = 8192;

/** One extraction call for one memory, inside its telemetry span. */
export function extractFromMemory(
  provider: LLMProvider,
  memory_content: string,
  known_entities: PromptInput['known_entities'],
): Promise<CompleteResponse> {
  const prompt = buildExtractionPrompt({ memory_content, known_entities });
  // claw-1ejd: wrap the LLM call in a child span so the parent context
  // restored from OTEL_TRACEPARENT (set by the MCP wrapper) has a
  // concrete operation to inherit. No-op when SDK is not initialized.
  // claw-x1mg: env-resolvable tier, resolved once for span + request.
  const model = resolveModelTier('extract-entities');
  return completeWithRetry(() =>
    withLLMCallSpan('memory.extract_entities.call', { provider: provider.name, model }, () =>
      provider.complete({
        prompt,
        model,
        max_tokens: MAX_OUTPUT_TOKENS,
        effort: effortFor('extract-entities'),
      }),
    ),
  );
}

export async function runExtractor(opts: RunExtractorOptions): Promise<RunSummary> {
  const startedAt = new Date();
  const runId = randomUUID();
  const scope = opts.scope ?? currentScope();
  const state = new EntityState({ runId, dataDir: opts.dataDir, resumeFrom: opts.resumeFrom });

  let memories_seen = 0;
  let memories_extracted = 0;
  let entities_created = 0;
  let entities_updated = 0;
  let links_created = 0;
  let total_cost_usd = 0;
  let parse_failures = 0;
  const completion_failures = noCompletionFailures();
  let hit_cost_cap = false;
  let hallucinated_matched = 0;

  const candidates = await findCandidateMemories(
    opts.client,
    {
      sinceDays: opts.sinceDays,
      full: opts.full,
    },
    scope,
  );
  const known = await getTopEntitiesByFrequency(opts.client, opts.contextTopN, scope);

  // claw-2jbo finding 1: build a normalized-name → entity-id map once per run
  // so LLM-matched canonical_names resolve synchronously instead of issuing
  // findEntityByInput() per match (N+1). The spec requires the LLM to echo a
  // canonical_name verbatim from the known set, so the map should always hit
  // for well-behaved LLM output. Map misses (counted via hallucinated_matched)
  // are the hallucination signal — see finding 2.
  //
  // Key by normalized canonical_name AND each alias so a match-by-alias still
  // resolves (aliases stored normalized; see db.ts upsertEntity/mergeAliases).
  const knownById = new Map<string, string>(); // normalized lookup → entity id
  for (const e of known) {
    knownById.set(e.normalized_name, e.id);
    for (const alias of e.aliases) knownById.set(alias, e.id);
  }

  for (const mem of candidates) {
    memories_seen++;
    if (state.isMemoryTerminal(mem.id)) continue;
    if (total_cost_usd >= opts.maxCostUsd) {
      state.recordTerminal(mem.id, 'cap_reached');
      hit_cost_cap = true;
      continue;
    }

    let rawResponse: string;
    try {
      const result = await extractFromMemory(opts.provider, mem.content, known);
      total_cost_usd += result.cost_usd;
      rawResponse = result.response;
    } catch (e) {
      // The model did not finish this one memory (refused, cut off, malformed):
      // record it and go on, so a single memory cannot abort the run.
      if (e instanceof CompletionError) {
        total_cost_usd += e.cost_usd;
        completion_failures[e.failure]++;
        if (e.failure === 'refused') state.recordTerminal(mem.id, 'refused');
        else state.recordCompletionFailed(mem.id, e.failure);
        if (total_cost_usd >= opts.maxCostUsd) hit_cost_cap = true;
        continue;
      }
      // Surface provider failures via run summary error; do not mark terminal.
      return finalize(state, startedAt, runId, {
        memories_seen,
        memories_extracted,
        entities_created,
        entities_updated,
        links_created,
        total_cost_usd,
        hit_cost_cap,
        parse_failures,
        completion_failures,
        hallucinated_matched,
        error: `provider error: ${(e as Error).message}`,
      });
    }

    if (total_cost_usd >= opts.maxCostUsd) hit_cost_cap = true;

    const parsed = parseExtractionResponse(rawResponse);
    if (!parsed.ok) {
      parse_failures++;
      state.recordParseFailed(mem.id, rawResponse);
      continue;
    }

    for (const m of parsed.value.matched) {
      // Synchronous lookup against the in-memory map built from the known set
      // above (claw-2jbo finding 1). A miss means the LLM returned a
      // canonical_name not in the context we provided — i.e. a hallucination.
      // Increment hallucinated_matched and skip the link (no DB write for a
      // canonical we never told the model about).
      const entityId = knownById.get(normalizeEntityName(m.canonical_name));
      if (!entityId) {
        hallucinated_matched++;
        continue;
      }
      const link = await linkMemoryToEntity(
        opts.client,
        mem.id,
        entityId,
        m.confidence,
        'classifier',
      );
      if (link.inserted) links_created++;
    }
    for (const n of parsed.value.new_entities) {
      const up = await upsertEntity(
        opts.client,
        {
          type: n.type,
          canonical_name: n.canonical_name,
          aliases: n.aliases,
        },
        scope,
      );
      if (up.created) entities_created++;
      else entities_updated++;
      // Alias merge happens inside upsertEntity's ON CONFLICT clause (see db.ts).
      const link = await linkMemoryToEntity(opts.client, mem.id, up.id, n.confidence, 'classifier');
      if (link.inserted) links_created++;
    }

    memories_extracted++;
    state.recordTerminal(mem.id, 'extracted');
  }

  return finalize(state, startedAt, runId, {
    memories_seen,
    memories_extracted,
    entities_created,
    entities_updated,
    links_created,
    total_cost_usd,
    hit_cost_cap,
    parse_failures,
    completion_failures,
    hallucinated_matched,
  });
}

function finalize(
  state: EntityState,
  startedAt: Date,
  runId: string,
  counts: {
    memories_seen: number;
    memories_extracted: number;
    entities_created: number;
    entities_updated: number;
    links_created: number;
    total_cost_usd: number;
    hit_cost_cap: boolean;
    parse_failures: number;
    completion_failures: CompletionFailureCounts;
    hallucinated_matched: number;
    error?: string;
  },
): RunSummary {
  const summary: RunSummary = {
    run_id: runId,
    started_at: startedAt.toISOString(),
    ended_at: new Date().toISOString(),
    ...counts,
  };
  if (!summary.error) {
    const failed = Object.entries({
      'parse failures': counts.parse_failures,
      ...counts.completion_failures,
    }).filter(([, n]) => n > 0);
    if (failed.length > 0) summary.error = failed.map(([what, n]) => `${what}: ${n}`).join('; ');
  }
  state.writeRunSummary(summary);
  state.close();
  return summary;
}
