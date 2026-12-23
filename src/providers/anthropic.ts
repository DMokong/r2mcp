import Anthropic from '@anthropic-ai/sdk';
import type { TextBlock } from '@anthropic-ai/sdk/resources/messages';
import { completionErrorFor } from './errors.js';
import { priceForTokens } from './pricing.js';
import {
  DEFAULT_MAX_TOKENS,
  type CompleteRequest,
  type CompleteResponse,
  type LLMProvider,
  type LogicalModel,
  type ProviderName,
} from './types.js';

// claw-x1mg: latest generation per tier (2026-12-24). Keep in lockstep with
// openrouter.ts so cross-provider agreement compares like with like.
const MODEL_IDS: Record<LogicalModel, string> = {
  haiku: 'claude-haiku-5-5',
  opus: 'claude-opus-5-6',
  sonnet: 'claude-sonnet-5-6',
};

export class AnthropicProvider implements LLMProvider {
  readonly name: ProviderName = 'anthropic';
  readonly concurrencyLimit = 10;
  private sdk: Anthropic;

  constructor(opts: { apiKey?: string; sdk?: Anthropic } = {}) {
    if (opts.sdk) {
      this.sdk = opts.sdk;
      return;
    }
    const apiKey = opts.apiKey ?? process.env.ANTHROPIC_API_KEY;
    if (!apiKey) {
      throw new Error('ANTHROPIC_API_KEY is required to construct AnthropicProvider');
    }
    this.sdk = new Anthropic({ apiKey });
  }

  static readonly priceForTokens = priceForTokens;

  async complete(req: CompleteRequest): Promise<CompleteResponse> {
    const startedAt = Date.now();
    const response = await this.sdk.messages.create({
      model: MODEL_IDS[req.model],
      max_tokens: req.max_tokens ?? DEFAULT_MAX_TOKENS,
      system: req.system,
      messages: [{ role: 'user', content: req.prompt }],
      ...(req.effort ? { output_config: { effort: req.effort } } : {}),
    });
    const text = response.content
      .filter((b): b is TextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('');
    const inputTokens = response.usage.input_tokens;
    const outputTokens = response.usage.output_tokens;
    const cost_usd = priceForTokens(req.model, inputTokens, outputTokens);
    const failure = completionErrorFor(response.stop_reason, {
      provider: this.name,
      cost_usd,
      partial: text,
      category: response.stop_details?.category,
    });
    if (failure) throw failure;
    return {
      response: text,
      cost_usd,
      latency_ms: Date.now() - startedAt,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      raw: response,
    };
  }
}
