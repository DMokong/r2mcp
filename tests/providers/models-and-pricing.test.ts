/**
 * trk-q3t0.7 — model ids per provider and list prices. The ids are asserted on
 * the request each provider really sends, so a stale entry in any one table
 * fails here rather than at runtime in a nightly job.
 */
import type Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it, vi } from 'vitest';
import { AnthropicProvider } from '../../src/providers/anthropic.js';
import { OpenRouterProvider } from '../../src/providers/openrouter.js';

describe('model ids', () => {
  it.each([
    ['opus', 'claude-opus-5-6', 'anthropic/claude-opus-5.6'],
    ['sonnet', 'claude-sonnet-5-6', 'anthropic/claude-sonnet-5.6'],
    ['haiku', 'claude-haiku-5-5', 'anthropic/claude-haiku-5.5'],
  ] as const)('%s', async (model, anthropicId, openrouterSlug) => {
    const create = vi.fn().mockResolvedValue({
      content: [{ type: 'text', text: 'ok' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    await new AnthropicProvider({
      sdk: { messages: { create } } as unknown as Anthropic,
    }).complete({ model, prompt: 'hi' });
    expect(create.mock.calls[0][0].model).toBe(anthropicId);

    const fetchFn = vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }),
    } as Response);
    await new OpenRouterProvider({ apiKey: 'test', fetchFn }).complete({ model, prompt: 'hi' });
    expect(JSON.parse(fetchFn.mock.calls[0][1].body as string).model).toBe(openrouterSlug);
  });
});

describe.each([
  ['anthropic', AnthropicProvider],
  ['openrouter', OpenRouterProvider],
] as const)('%s list prices', (_name, provider) => {
  const M = 1_000_000;

  it('opus is $4 in / $20 out, sonnet $2 / $10 per MTok', () => {
    expect(provider.priceForTokens('opus', M, 0)).toBeCloseTo(4, 8);
    expect(provider.priceForTokens('opus', 0, M)).toBeCloseTo(20, 8);
    expect(provider.priceForTokens('sonnet', M, 0)).toBeCloseTo(2, 8);
    expect(provider.priceForTokens('sonnet', 0, M)).toBeCloseTo(10, 8);
  });

  it('haiku is $0.10 / $0.50 up to a 100K-token prompt', () => {
    expect(provider.priceForTokens('haiku', 100_000, 1000)).toBeCloseTo(0.01 + 0.0005, 8);
  });

  it('haiku bills the whole request at $0.50 / $2.50 beyond 100K', () => {
    expect(provider.priceForTokens('haiku', 100_001, 1000)).toBeCloseTo(0.0500005 + 0.0025, 8);
  });
});
