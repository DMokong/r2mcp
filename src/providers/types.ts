/**
 * LLMProvider interface — the runtime-configurable layer that lets the edge
 * classifier and the wiki compiler call into Anthropic SDK, Claude Code
 * headless (Max OAuth), or OpenRouter without baking a cost-mode assumption
 * into the architecture. SPEC-044 Section D.
 */

export type LogicalModel = 'haiku' | 'opus' | 'sonnet';

export type ProviderName = 'anthropic' | 'claude-code' | 'openrouter';

/** How much the model thinks before answering. Omitted = the model's default. */
export type Effort = 'low' | 'medium' | 'high' | 'xhigh' | 'max';

export interface CompleteRequest {
  model: LogicalModel;
  prompt: string;
  system?: string;
  /**
   * Ceiling on output tokens, thinking included. Not enforced by claude-code,
   * whose CLI has no such flag. Keep it under ~21K: the Anthropic SDK rejects
   * larger non-streaming requests.
   */
  max_tokens?: number;
  effort?: Effort;
}

/**
 * Used when a request sets no max_tokens. On the 5.6 models thinking is always
 * on and counts toward the cap, so size caps for thinking plus the answer. A
 * cap is a ceiling, not a cost: unused headroom is free.
 */
export const DEFAULT_MAX_TOKENS = 8192;

export interface CompleteResponse {
  response: string;
  cost_usd: number;
  latency_ms: number;
  input_tokens?: number;
  output_tokens?: number;
  raw?: unknown;
}

export interface LLMProvider {
  readonly name: ProviderName;
  readonly concurrencyLimit: number;
  /** Rejects with a CompletionError (errors.ts) when the model does not finish its reply. */
  complete(req: CompleteRequest): Promise<CompleteResponse>;
}
