/**
 * trk-q3t0.7 — a reply the model did not finish (truncated, refused, schema
 * enforcement failed) must reach callers as a distinct, named error from every
 * provider, never as text that later fails to parse.
 */
import { EventEmitter } from 'node:events';
import type { spawn } from 'node:child_process';
import type Anthropic from '@anthropic-ai/sdk';
import { describe, expect, it, vi } from 'vitest';
import { AnthropicProvider } from '../../src/providers/anthropic.js';
import { ClaudeCodeProvider } from '../../src/providers/claude-code.js';
import { OpenRouterProvider } from '../../src/providers/openrouter.js';
import {
  billedCost,
  CompletionError,
  RefusedResponseError,
  SchemaEnforcementError,
  TruncatedResponseError,
} from '../../src/providers/errors.js';
import { completeWithRetry } from '../../src/providers/retry.js';
import type { CompleteRequest, Effort } from '../../src/providers/types.js';

const REQ: CompleteRequest = { model: 'sonnet', prompt: 'private memory text' };

function anthropic(message: Record<string, unknown>) {
  const create = vi.fn().mockResolvedValue({
    content: [{ type: 'text', text: 'partial' }],
    usage: { input_tokens: 1000, output_tokens: 500 },
    ...message,
  });
  const sdk = { messages: { create } } as unknown as Anthropic;
  return { provider: new AnthropicProvider({ sdk }), create };
}

function openrouter(payload: Record<string, unknown>) {
  const fetchFn = vi.fn().mockResolvedValue({ ok: true, json: async () => payload } as Response);
  const provider = new OpenRouterProvider({ apiKey: 'test', fetchFn });
  const body = () => JSON.parse((fetchFn.mock.calls[0][1] as RequestInit).body as string);
  return { provider, body };
}

function choice(extra: Record<string, unknown>) {
  return {
    choices: [{ message: { content: 'partial' }, ...extra }],
    usage: { prompt_tokens: 1000, completion_tokens: 500 },
  };
}

function claudeCode(stdout: string, exitCode = 0, stderr = '') {
  const calls: string[][] = [];
  const spawnFn = ((_bin: string, args: string[]) => {
    calls.push(args);
    const child = new EventEmitter() as EventEmitter & Record<string, unknown>;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = vi.fn();
    setImmediate(() => {
      (child.stdout as EventEmitter).emit('data', stdout);
      (child.stderr as EventEmitter).emit('data', stderr);
      child.emit('exit', exitCode, null);
    });
    return child;
  }) as unknown as typeof spawn;
  return { provider: new ClaudeCodeProvider({ spawnFn, slim: false }), calls };
}

async function caught(p: Promise<unknown>): Promise<unknown> {
  return p.then(
    () => {
      throw new Error('expected a rejection');
    },
    (e: unknown) => e,
  );
}

describe('AnthropicProvider stop_reason', () => {
  it.each([
    ['max_tokens', TruncatedResponseError, 'truncated'],
    ['model_context_window_exceeded', TruncatedResponseError, 'truncated'],
    ['refusal', RefusedResponseError, 'refused'],
    ['schema_enforcement_failed', SchemaEnforcementError, 'schema_enforcement_failed'],
  ] as const)('%s surfaces as a named error carrying its cost', async (stop, cls, failure) => {
    const { provider } = anthropic({ stop_reason: stop });
    const err = (await caught(provider.complete(REQ))) as CompletionError;
    expect(err).toBeInstanceOf(cls);
    expect(err.failure).toBe(failure);
    expect(err.provider).toBe('anthropic');
    // sonnet: 1000 in at $2/MTok + 500 out at $10/MTok — billed even though unusable
    expect(err.cost_usd).toBeCloseTo(0.007, 8);
  });

  it('keeps the partial text of a truncated reply, but never in the message', async () => {
    const { provider } = anthropic({ stop_reason: 'max_tokens' });
    const err = (await caught(provider.complete(REQ))) as TruncatedResponseError;
    expect(err.partial).toBe('partial');
    expect(err.message).not.toContain('partial');
    expect(err.message).not.toContain('private memory text');
  });

  it('reports the refusal category', async () => {
    const { provider } = anthropic({
      stop_reason: 'refusal',
      content: [],
      stop_details: { type: 'refusal', category: 'bio', explanation: null },
    });
    const err = (await caught(provider.complete(REQ))) as RefusedResponseError;
    expect(err.category).toBe('bio');
    expect(err.message).toContain('bio');
  });

  it('returns a finished reply as before', async () => {
    const { provider } = anthropic({ stop_reason: 'end_turn' });
    await expect(provider.complete(REQ)).resolves.toMatchObject({ response: 'partial' });
  });
});

describe('OpenRouterProvider finish_reason', () => {
  it.each([
    [{ finish_reason: 'length' }, TruncatedResponseError],
    [{ finish_reason: 'content_filter' }, RefusedResponseError],
    [{ finish_reason: 'stop', native_finish_reason: 'refusal' }, RefusedResponseError],
    [
      { finish_reason: 'error', native_finish_reason: 'schema_enforcement_failed' },
      SchemaEnforcementError,
    ],
  ])('%j surfaces as a named error carrying its cost', async (extra, cls) => {
    const { provider } = openrouter(choice(extra));
    const err = (await caught(provider.complete(REQ))) as CompletionError;
    expect(err).toBeInstanceOf(cls);
    expect(err.provider).toBe('openrouter');
    expect(err.cost_usd).toBeCloseTo(0.007, 8);
  });

  it('surfaces an upstream error delivered with HTTP 200', async () => {
    const onChoice = openrouter(
      choice({ finish_reason: 'error', error: { code: 502, message: 'upstream down' } }),
    );
    const e1 = await caught(onChoice.provider.complete(REQ));
    expect(e1).not.toBeInstanceOf(CompletionError);
    expect((e1 as Error).message).toMatch(/OpenRouter 502: upstream down/);

    const topLevel = openrouter({ error: { code: 429, message: 'slow down' } });
    expect(((await caught(topLevel.provider.complete(REQ))) as Error).message).toMatch(
      /OpenRouter 429: slow down/,
    );
  });

  it('returns a finished reply as before', async () => {
    const { provider } = openrouter(choice({ finish_reason: 'stop' }));
    await expect(provider.complete(REQ)).resolves.toMatchObject({ response: 'partial' });
  });
});

describe('ClaudeCodeProvider stop_reason', () => {
  it.each([
    ['refusal', RefusedResponseError],
    ['max_tokens', TruncatedResponseError],
  ] as const)('%s surfaces as a named error whatever the exit code', async (stop, cls) => {
    const envelope = JSON.stringify({ result: 'x', is_error: true, stop_reason: stop });
    for (const exitCode of [0, 1]) {
      const { provider } = claudeCode(envelope, exitCode);
      const err = (await caught(provider.complete(REQ))) as CompletionError;
      expect(err).toBeInstanceOf(cls);
      expect(err.cost_usd).toBe(0);
    }
  });

  it('does not pass off an error envelope as the model reply', async () => {
    const { provider } = claudeCode(
      JSON.stringify({ result: 'API Error: 529 overloaded', is_error: true, stop_reason: null }),
    );
    const err = await caught(provider.complete(REQ));
    expect(err).not.toBeInstanceOf(CompletionError);
    expect((err as Error).message).toMatch(/529 overloaded/);
  });
});

describe('effort', () => {
  it('is passed through by every provider', async () => {
    const effort: Effort = 'low';
    const a = anthropic({ stop_reason: 'end_turn' });
    await a.provider.complete({ ...REQ, effort });
    expect(a.create.mock.calls[0][0].output_config).toEqual({ effort: 'low' });

    const o = openrouter(choice({ finish_reason: 'stop' }));
    await o.provider.complete({ ...REQ, effort });
    expect(o.body().reasoning).toEqual({ effort: 'low' });

    const c = claudeCode('{"result":"ok"}');
    await c.provider.complete({ ...REQ, effort });
    expect(c.calls[0][c.calls[0].indexOf('--effort') + 1]).toBe('low');
  });

  it('is left to the model default when the caller sets none', async () => {
    const a = anthropic({ stop_reason: 'end_turn' });
    await a.provider.complete(REQ);
    expect(a.create.mock.calls[0][0]).not.toHaveProperty('output_config');

    const o = openrouter(choice({ finish_reason: 'stop' }));
    await o.provider.complete(REQ);
    expect(o.body()).not.toHaveProperty('reasoning');

    const c = claudeCode('{"result":"ok"}');
    await c.provider.complete(REQ);
    expect(c.calls[0]).not.toContain('--effort');
  });
});

describe('completeWithRetry', () => {
  const details = { provider: 'anthropic' as const, cost_usd: 0.01 };

  it('retries a schema failure once and counts what the failed attempt cost', async () => {
    const call = vi
      .fn()
      .mockRejectedValueOnce(new SchemaEnforcementError(details))
      .mockResolvedValueOnce({ response: 'ok', cost_usd: 0.02, latency_ms: 1 });
    const r = await completeWithRetry(call);
    expect(r.response).toBe('ok');
    expect(r.cost_usd).toBeCloseTo(0.03, 8);
  });

  it('gives up after the second schema failure, reporting both costs', async () => {
    const call = vi.fn(async () => {
      throw new SchemaEnforcementError(details);
    });
    const err = (await caught(completeWithRetry(call))) as CompletionError;
    expect(call).toHaveBeenCalledTimes(2);
    expect(err.cost_usd).toBeCloseTo(0.02, 8);
  });

  it.each([RefusedResponseError, TruncatedResponseError])(
    'does not resend the same request after %o',
    async (cls) => {
      const call = vi.fn().mockRejectedValue(new cls(details));
      await expect(completeWithRetry(call)).rejects.toBeInstanceOf(cls);
      expect(call).toHaveBeenCalledTimes(1);
    },
  );

  it('keeps the cost of a paid attempt when the retry dies in transport', async () => {
    const transport = new Error('upstream 503');
    const call = vi
      .fn()
      .mockRejectedValueOnce(new SchemaEnforcementError(details))
      .mockRejectedValueOnce(transport);
    const err = await caught(completeWithRetry(call));
    expect(err).toBe(transport); // same error, so callers classify it as before
    expect(billedCost(err)).toBeCloseTo(0.01, 8);
  });

  it('leaves transport errors to the caller', async () => {
    const call = vi.fn().mockRejectedValue(new Error('upstream 503'));
    await expect(completeWithRetry(call)).rejects.toThrow('upstream 503');
    expect(call).toHaveBeenCalledTimes(1);
  });
});
