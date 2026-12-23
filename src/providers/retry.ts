import { billedCost, CompletionError, withBilledCost } from './errors.js';
import type { CompleteResponse } from './types.js';

/**
 * Run a completion, sending it again only for a CompletionError marked
 * retryable. The cost of failed attempts is added to the result, or to
 * whatever error is finally thrown.
 */
export async function completeWithRetry(
  call: () => Promise<CompleteResponse>,
  attempts = 2,
): Promise<CompleteResponse> {
  let spent = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await call();
      return spent > 0 ? { ...result, cost_usd: result.cost_usd + spent } : result;
    } catch (err) {
      spent += billedCost(err);
      const again = err instanceof CompletionError && err.retryable && attempt < attempts;
      if (!again) throw withBilledCost(err, spent);
    }
  }
}
