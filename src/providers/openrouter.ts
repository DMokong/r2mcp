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

const OPENROUTER_URL = 'https://openrouter.ai/api/v1/chat/completions';

// OpenRouter routes Anthropic models under their own slugs. Logical model →
// OpenRouter slug. We pick the same family as the AnthropicProvider so cross-
// provider agreement (D.AC6) measures abstraction quality, not model swap.
// claw-x1mg: latest generation per tier, verified against OpenRouter's live
// /api/v1/models registry on 2026-12-24. Keep in lockstep with anthropic.ts —
// if these two families diverge, D.AC6 silently starts measuring a model swap.
const MODEL_IDS: Record<LogicalModel, string> = {
  haiku: 'anthropic/claude-haiku-5.5',
  opus: 'anthropic/claude-opus-5.6',
  sonnet: 'anthropic/claude-sonnet-5.6',
};

/** The Anthropic stop reasons behind OpenRouter's normalized finish_reason. */
const STOP_REASONS: Record<string, string> = {
  length: 'max_tokens',
  content_filter: 'refusal',
};

interface OpenRouterError {
  code?: number | string;
  message?: string;
}

interface OpenRouterReply {
  choices?: Array<{
    message?: { content?: string | null };
    finish_reason?: string | null;
    /** The model's own stop reason, unnormalized. */
    native_finish_reason?: string | null;
    error?: OpenRouterError;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number };
  error?: OpenRouterError;
}

type FetchFn = typeof fetch;

export interface OpenRouterOptions {
  apiKey?: string;
  fetchFn?: FetchFn;
  /** Override the API endpoint (tests use this). */
  endpoint?: string;
}

export class OpenRouterProvider implements LLMProvider {
  readonly name: ProviderName = 'openrouter';
  readonly concurrencyLimit = 10;

  private readonly apiKey: string;
  private readonly fetchFn: FetchFn;
  private readonly endpoint: string;

  constructor(opts: OpenRouterOptions = {}) {
    const apiKey = opts.apiKey ?? process.env.R2MCP_OPENROUTER_API_KEY;
    if (!apiKey) {
      throw new Error('R2MCP_OPENROUTER_API_KEY is required to construct OpenRouterProvider');
    }
    this.apiKey = apiKey;
    this.fetchFn = opts.fetchFn ?? fetch;
    this.endpoint = opts.endpoint ?? OPENROUTER_URL;
  }

  static readonly priceForTokens = priceForTokens;

  async complete(req: CompleteRequest): Promise<CompleteResponse> {
    const startedAt = Date.now();
    const messages: Array<{ role: 'system' | 'user'; content: string }> = [];
    if (req.system) messages.push({ role: 'system', content: req.system });
    messages.push({ role: 'user', content: req.prompt });

    const body = {
      model: MODEL_IDS[req.model],
      max_tokens: req.max_tokens ?? DEFAULT_MAX_TOKENS,
      messages,
      ...(req.effort ? { reasoning: { effort: req.effort } } : {}),
    };
    const res = await this.fetchFn(this.endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${this.apiKey}`,
        'HTTP-Referer': 'https://github.com/DMokong/r2mcp',
        'X-Title': 'r2mcp-classifier',
      },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      const errBody = await res.text();
      throw new Error(`OpenRouter ${res.status}: ${errBody.slice(0, 400)}`);
    }
    const data = (await res.json()) as OpenRouterReply;
    const choice = data.choices?.[0];
    const text = choice?.message?.content ?? '';
    const inputTokens = data.usage?.prompt_tokens ?? 0;
    const outputTokens = data.usage?.completion_tokens ?? 0;
    const cost_usd = priceForTokens(req.model, inputTokens, outputTokens);
    const details = { provider: this.name, cost_usd, partial: text };
    // The native reason is more specific, so it wins over the normalized one.
    const failure =
      completionErrorFor(choice?.native_finish_reason, details) ??
      completionErrorFor(STOP_REASONS[choice?.finish_reason ?? ''], details);
    if (failure) throw failure;
    // An upstream failure can arrive inside an HTTP 200.
    const upstream = data.error ?? choice?.error;
    if (upstream || choice?.finish_reason === 'error') {
      throw new Error(
        `OpenRouter ${upstream?.code ?? 'error'}: ${(upstream?.message ?? 'upstream failure').slice(0, 400)}`,
      );
    }
    return {
      response: text,
      cost_usd,
      latency_ms: Date.now() - startedAt,
      input_tokens: inputTokens,
      output_tokens: outputTokens,
      raw: data,
    };
  }
}
