/**
 * trk-q3t0.7 — on the 5.6 models thinking is always on and counts toward
 * max_tokens, so a cap sized for the visible answer cuts the reply. Measured at
 * medium effort (output tokens, thinking included): entity extraction 366-561,
 * stage 1 62-77, stage 2 94-226. Every call site must leave several times that
 * and must state its effort instead of inheriting a model default.
 */
import type Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it, vi } from 'vitest';
import { LLMEnumClassifier } from '../src/classifiers/llm-enum.js';
import { compileTier } from '../src/compiler/tier.js';
import { compileTopic } from '../src/compiler/topic.js';
import type { MemoryForCompile } from '../src/compiler/types.js';
import { stage1HaikuFilter } from '../src/edges/stage1-haiku.js';
import { stage2OpusClassify } from '../src/edges/stage2-opus.js';
import { extractFromMemory } from '../src/entities/extractor.js';
import { AnthropicProvider } from '../src/providers/anthropic.js';
import type { CompleteRequest, LLMProvider } from '../src/providers/types.js';

// The SDK refuses a non-streaming request it expects to run over 10 minutes.
const NON_STREAMING_LIMIT = 21_333;

function recorder(response: string) {
  const requests: CompleteRequest[] = [];
  const provider: LLMProvider = {
    name: 'anthropic',
    concurrencyLimit: 1,
    complete: async (req) => {
      requests.push(req);
      return { response, cost_usd: 0, latency_ms: 1 };
    },
  };
  return { provider, requests };
}

const pair = {
  from: { id: 'a', content: 'A', type: 'context' },
  to: { id: 'b', content: 'B', type: 'context' },
};
const memory: MemoryForCompile = {
  id: 'm1',
  tier: 'preferences',
  type: 'preference',
  content: 'use bun',
  topics: ['tooling'],
  people: [],
  created_at: '2026-05-01T00:00:00Z',
};
const compileInput = (provider: LLMProvider) => ({
  memories: [memory],
  provider,
  runId: 'r',
  maxCostUsd: 1,
  costMeter: { totalCostUsd: 0, hitCap: false },
});

const SITES: Array<[string, number, string, (p: LLMProvider) => Promise<unknown>]> = [
  ['entity extraction', 561, '{}', (p) => extractFromMemory(p, 'text', [])],
  ['edge stage 1', 77, 'YES — x', (p) => stage1HaikuFilter(p, pair)],
  [
    'edge stage 2',
    226,
    '{"relation":"none","confidence":0,"rationale":""}',
    (p) => stage2OpusClassify(p, pair),
  ],
  [
    'llm-enum',
    561,
    '{"q":0.5}',
    (p) =>
      new LLMEnumClassifier(p).classify({
        state: 's',
        questions: { q: { type: 'noul', instructions: 'i' } },
      }),
  ],
  [
    'compile tier',
    400,
    'prose',
    (p) => compileTier({ ...compileInput(p), tier: 'preferences' }),
  ],
  ['compile topic', 500, 'prose', (p) => compileTopic({ ...compileInput(p), topic: 'tooling' })],
];

describe('call-site output budgets', () => {
  it.each(SITES)('%s leaves room for thinking and sets effort', async (_n, used, reply, run) => {
    const { provider, requests } = recorder(reply);
    await run(provider);
    expect(requests.length).toBeGreaterThan(0);
    for (const req of requests) {
      expect(req.max_tokens).toBeGreaterThanOrEqual(used * 8);
      expect(req.max_tokens).toBeLessThan(NON_STREAMING_LIMIT);
      expect(req.effort).toBe('medium');
    }
  });

  it('the provider default leaves room too', async () => {
    const create = vi.fn().mockResolvedValue({
      content: [],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    const sdk = { messages: { create } } as unknown as Anthropic;
    await new AnthropicProvider({ sdk }).complete({ model: 'sonnet', prompt: 'x' });
    expect(create.mock.calls[0][0].max_tokens).toBeGreaterThanOrEqual(4096);
    expect(create.mock.calls[0][0].max_tokens).toBeLessThan(NON_STREAMING_LIMIT);
  });
});
