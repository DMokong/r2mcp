import { effortFor, resolveModelTier } from '../model-tier.js';
import {
  billedCost,
  CompletionError,
  TruncatedResponseError,
  withBilledCost,
} from '../providers/errors.js';
import { completeWithRetry } from '../providers/retry.js';
import type { LLMProvider } from '../providers/types.js';
import { withLLMCallSpan } from '../telemetry.js';
import type { CostMeter } from './types.js';

// The prompts hold the prose to a few sentences; the cap only has to leave
// room for thinking, which counts toward it (trk-q3t0.7).
const MAX_OUTPUT_TOKENS = 8192;

/**
 * Pre-call estimate for cap checks (reports use actual cost): sonnet list price
 * for ~800 input tokens and ~600 output tokens, thinking included.
 */
export const EST_CALL_COST_USD = 0.008;

/**
 * Write one paragraph of a wiki page. If the model does not finish it, the page
 * says so in its place and the compile carries on: one refused cluster must not
 * cost the rest of the wiki.
 */
export async function synthesize(
  provider: LLMProvider,
  request: { system: string; prompt: string },
  costMeter: CostMeter,
): Promise<{ prose: string; cost_usd: number }> {
  // claw-1ejd: wrap LLM call for cross-process trace inheritance.
  // claw-x1mg: resolve the tier once and reuse it for both the span attribute
  // and the request, so telemetry can never disagree with what actually ran.
  const model = resolveModelTier('compile-wiki');
  try {
    const result = await completeWithRetry(() =>
      withLLMCallSpan('memory.compile_wiki.call', { provider: provider.name, model }, () =>
        provider.complete({
          ...request,
          model,
          max_tokens: MAX_OUTPUT_TOKENS,
          effort: effortFor('compile-wiki'),
        }),
      ),
    );
    costMeter.totalCostUsd += result.cost_usd;
    return { prose: result.response.trim(), cost_usd: result.cost_usd };
  } catch (err) {
    costMeter.totalCostUsd += billedCost(err);
    // The compile ends here; the error reports what the whole run was billed.
    if (!(err instanceof CompletionError)) throw withBilledCost(err, costMeter.totalCostUsd);
    if (costMeter.failures) costMeter.failures[err.failure]++;
    const partial = err instanceof TruncatedResponseError ? err.partial.trim() : '';
    const note = `_(synthesis failed: ${err.failure})_`;
    return { prose: partial ? `${partial}\n\n${note}` : note, cost_usd: err.cost_usd };
  }
}
