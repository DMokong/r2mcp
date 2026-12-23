import {
  billedCost,
  CompletionError,
  TruncatedResponseError,
  withBilledCost,
} from '../providers/errors.js';
import type { CompleteResponse } from '../providers/types.js';

/**
 * trk-6qd: an LLM reply that cannot be parsed (empty, or cut off before any
 * usable field) used to drop the pair silently. Ask once more before giving
 * up; the cost of every attempt is counted.
 *
 * A reply the model did not finish arrives as a CompletionError. A truncated
 * one is used if its text already holds the answer; otherwise the error says
 * whether asking again is worthwhile, and it is what the caller sees.
 */
export async function completeAndParse<T>(
  call: () => Promise<CompleteResponse>,
  parse: (text: string) => T,
  attempts = 2,
): Promise<{ parsed: T; cost_usd: number }> {
  let cost = 0;
  let lastError: unknown;
  for (let i = 0; i < attempts; i++) {
    let result: CompleteResponse;
    try {
      result = await call();
    } catch (err) {
      cost += billedCost(err);
      if (err instanceof TruncatedResponseError) {
        try {
          return { parsed: parse(err.partial), cost_usd: cost };
        } catch {
          // No usable answer before the cut: report the truncation.
        }
      }
      lastError = err;
      if (err instanceof CompletionError && err.retryable) continue;
      break;
    }
    cost += result.cost_usd;
    try {
      return { parsed: parse(result.response), cost_usd: cost };
    } catch (err) {
      lastError = err;
    }
  }
  throw withBilledCost(lastError, cost);
}
