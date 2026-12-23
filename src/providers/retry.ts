import { CompletionError } from './errors.js';
import type { CompleteResponse } from './types.js';

/**
 * Run a completion, sending it again only for a CompletionError marked
 * retryable. The cost of failed attempts is added to the result, or to the
 * error that is finally thrown. Any other error passes straight through.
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
      if (!(err instanceof CompletionError)) throw err;
      spent += err.cost_usd;
      if (!err.retryable || attempt >= attempts) {
        err.cost_usd = spent;
        throw err;
      }
    }
  }
}
