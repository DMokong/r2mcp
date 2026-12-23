/**
 * Provider error surfaces: selection failures, and replies the model did not
 * finish. Kept in a dedicated module so consumers can import them without
 * pulling in the heavy adapter modules.
 */

import type { CompletionFailure } from '../completion-failures.js';
import type { ProviderName } from './types.js';

export class ProviderUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProviderUnavailableError';
  }
}

/**
 * The exact error message thrown when no provider can be auto-selected.
 * D.AC4 requires that all three remediation paths be named.
 */
export const NO_PROVIDER_AVAILABLE_MESSAGE =
  'No LLM provider is configured. Pick one of:\n' +
  '  • Claude Code (Max plan, $0/call): run `claude /login` so the headless adapter can spawn `claude -p`.\n' +
  '  • Anthropic API: export ANTHROPIC_API_KEY=sk-... and re-run.\n' +
  '  • OpenRouter: export R2MCP_OPENROUTER_API_KEY=sk-or-... and re-run.\n' +
  'You can also force a specific provider via --provider=<claude-code|anthropic|openrouter> or R2MCP_CLASSIFIER_PROVIDER.';

export interface CompletionErrorDetails {
  provider: ProviderName;
  /** What the unusable reply cost; it is billed all the same. */
  cost_usd: number;
  /** Text produced before the reply stopped. */
  partial?: string;
  /** Refusals only: the policy category, when the provider reports one. */
  category?: string | null;
}

/**
 * The request succeeded but the model did not finish its answer. Distinct from
 * transport errors (the provider may be down) and from parse failures (the
 * model finished, but wrote something else). Messages never quote the reply or
 * the prompt: both hold memory content, and messages end up in logs.
 */
export abstract class CompletionError extends Error {
  abstract readonly failure: CompletionFailure;
  /** Whether sending the identical request again is worth its cost. */
  abstract readonly retryable: boolean;
  readonly provider: ProviderName;
  cost_usd: number;

  constructor(message: string, details: CompletionErrorDetails) {
    super(message);
    this.provider = details.provider;
    this.cost_usd = details.cost_usd;
  }
}

/**
 * Not retryable: the caps leave several times the measured usage, so a reply
 * that reaches one would most likely reach it again at full price.
 */
export class TruncatedResponseError extends CompletionError {
  override readonly name = 'TruncatedResponseError';
  readonly failure = 'truncated';
  readonly retryable = false;
  readonly partial: string;

  constructor(details: CompletionErrorDetails) {
    super(`${details.provider}: the reply was cut off at the output token limit`, details);
    this.partial = details.partial ?? '';
  }
}

/** Not retryable: the same content is declined again. */
export class RefusedResponseError extends CompletionError {
  override readonly name = 'RefusedResponseError';
  readonly failure = 'refused';
  readonly retryable = false;
  readonly category: string | null;

  constructor(details: CompletionErrorDetails) {
    const category = details.category ?? null;
    super(
      `${details.provider}: the model declined the request${category ? ` (${category})` : ''}`,
      details,
    );
    this.category = category;
  }
}

/** Retryable: a sampling accident; the API docs say resending can succeed. */
export class SchemaEnforcementError extends CompletionError {
  override readonly name = 'SchemaEnforcementError';
  readonly failure = 'schema_enforcement_failed';
  readonly retryable = true;

  constructor(details: CompletionErrorDetails) {
    super(`${details.provider}: the reply did not match the requested schema`, details);
  }
}

/** The error for an Anthropic stop reason, or null when the reply is usable. */
export function completionErrorFor(
  stopReason: unknown,
  details: CompletionErrorDetails,
): CompletionError | null {
  switch (stopReason) {
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return new TruncatedResponseError(details);
    case 'refusal':
      return new RefusedResponseError(details);
    case 'schema_enforcement_failed':
      return new SchemaEnforcementError(details);
    default:
      return null;
  }
}

/** What the calls behind a failure cost, as recorded by withBilledCost(). */
export function billedCost(err: unknown): number {
  const cost = (err as { cost_usd?: unknown } | null | undefined)?.cost_usd;
  return typeof cost === 'number' ? cost : 0;
}

/**
 * Record on an error the total cost of everything billed before it was thrown,
 * earlier attempts included. Returns the same error, so callers can still tell
 * a transport error from a CompletionError.
 */
export function withBilledCost(err: unknown, total: number): unknown {
  if (total === 0) return err;
  const error = err instanceof Error ? err : new Error(String(err));
  return Object.assign(error, { cost_usd: total });
}
