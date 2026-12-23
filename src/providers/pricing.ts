import type { LogicalModel } from './types.js';

/**
 * List prices in USD per million tokens (2026-12), shared by the anthropic and
 * openrouter providers: OpenRouter passes Anthropic's list price through.
 */
interface Price {
  input: number;
  output: number;
  /** Rates for the whole request once its prompt exceeds `above` tokens. */
  long?: { above: number; input: number; output: number };
}

const PRICES: Record<LogicalModel, Price> = {
  haiku: { input: 0.1, output: 0.5, long: { above: 100_000, input: 0.5, output: 2.5 } },
  opus: { input: 4.0, output: 20.0 },
  sonnet: { input: 2.0, output: 10.0 },
};

export function priceForTokens(
  model: LogicalModel,
  inputTokens: number,
  outputTokens: number,
): number {
  const p = PRICES[model];
  const rate = p.long && inputTokens > p.long.above ? p.long : p;
  return (inputTokens / 1_000_000) * rate.input + (outputTokens / 1_000_000) * rate.output;
}
