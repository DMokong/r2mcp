/**
 * trk-q3t0.7 — an unfinished reply is billed, so its span must carry the cost.
 */
import { trace, type Span, type TracerProvider } from '@opentelemetry/api';
import { afterAll, describe, expect, it } from 'vitest';
import { RefusedResponseError } from '../src/providers/errors.js';
import { withLLMCallSpan } from '../src/telemetry.js';

const attributes: Record<string, unknown> = {};
const span = {
  setAttribute: (key: string, value: unknown) => (attributes[key] = value),
  setStatus: () => span,
  end: () => {},
} as unknown as Span;

afterAll(() => trace.disable());

describe('withLLMCallSpan', () => {
  it('records the cost and reason of a reply the model did not finish', async () => {
    trace.setGlobalTracerProvider({
      getTracer: () => ({ startActiveSpan: (_name: string, fn: (s: Span) => unknown) => fn(span) }),
    } as unknown as TracerProvider);
    await expect(
      withLLMCallSpan('memory.test.call', { provider: 'anthropic' }, async () => {
        throw new RefusedResponseError({ provider: 'anthropic', cost_usd: 0.02 });
      }),
    ).rejects.toBeInstanceOf(RefusedResponseError);
    expect(attributes).toMatchObject({ 'llm.cost_usd': 0.02, 'llm.failure': 'refused' });
  });
});
