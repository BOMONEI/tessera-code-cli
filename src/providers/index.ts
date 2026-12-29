import type { LanguageModel } from 'ai';
import { createOpenAICompatible } from '@ai-sdk/openai-compatible';
import { createAnthropic } from '@ai-sdk/anthropic';
import { createOpenAI } from '@ai-sdk/openai';
import { BASE_URL } from '../config.js';
import { isAllowedModel, isThinkingOnly, isThinkingOnlyError, markThinkingOnly, snapEffort, type ModelInfo } from './catalog.js';
import type { LanguageModelV4, LanguageModelV4CallOptions } from '@ai-sdk/provider';
import { providerDef, providerKey, providerSettings, splitModelId } from './registry.js';
import { apiFetch } from './net.js';
import { chatgptAccountFromToken } from '../oauth.js';

export interface ProviderOptions {
  apiKey: string;
  /** Sent as x-opencode-session; Go rejects requests without it and uses it for cache affinity. */
  sessionId: string;
  baseURL?: string;
}

export class NonZdrModelError extends Error {
  constructor(id: string) {
    super(`${id} is not a zero-data-retention model and cannot be used. See \`tessera-code models\` for allowed models.`);
  }
}

/** A provider is selected but has no key. */
export class MissingProviderKeyError extends Error {}

/** OpenRouter with "zdr": true: every request asks for zero-data-retention endpoints only. */
function withOpenRouterZdr(): typeof fetch {
  return (input, init) => {
    if (typeof init?.body === 'string') {
      try {
        const body = JSON.parse(init.body) as Record<string, unknown>;
        body.provider = { ...(body.provider as object), zdr: true, data_collection: 'deny' };
        return apiFetch(input, { ...init, body: JSON.stringify(body) });
      } catch {
        // not JSON: send as is
      }
    }
    return apiFetch(input, init);
  };
}

/** Command Code with "zdr": true: every request carries x-cmd-zdr: 1, so it is routed through ZDR-capable
 *  upstreams only (a model without one fails with 422 cmd_zdr_no_providers instead of keeping data). */
function withCommandCodeZdr(): typeof fetch {
  return (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set('x-cmd-zdr', '1');
    return apiFetch(input, { ...init, headers });
  };
}

/** A model of another provider (registry.ts), with that provider's key and protocol. */
function otherProviderModel(info: ModelInfo): LanguageModel {
  const def = providerDef(info.provider!)!;
  const settings = providerSettings(def.id);
  const key = providerKey(def.id)?.key ?? (def.local ? 'local' : undefined);
  if (!key) throw new MissingProviderKeyError(`No API key for ${def.name}. Run /auth ${def.id} <key> (or set ${def.env[0]}).`);
  const baseURL = (settings.baseURL ?? def.baseURL).replace(/\/$/, '');
  const { model } = splitModelId(info.id);
  const headers = { 'user-agent': 'tessera-code' };
  switch (def.protocol) {
    case 'openai':
      // A ChatGPT subscription token drives the Codex backend (its own host and headers), not api.openai.com.
      if (settings.oauth) {
        // Newer OpenAI tokens carry the account id only inside the nested "https://api.openai.com/auth" claim;
        // tokens saved before that support (accountId absent in config) are re-derived here, no re-login needed.
        const accountId = settings.oauth.accountId ?? chatgptAccountFromToken(settings.oauth.accessToken);
        return createOpenAI({
          baseURL: 'https://chatgpt.com/backend-api/codex',
          apiKey: key,
          headers: {
            ...headers,
            originator: 'tessera-code',
            'openai-beta': 'responses=experimental',
            ...(accountId ? { 'chatgpt-account-id': accountId } : {}),
          },
          fetch: apiFetch,
        }).responses(model);
      }
      return createOpenAI({ baseURL, apiKey: key, headers, fetch: apiFetch }).responses(model);
    case 'anthropic':
      // A subscription token goes as Authorization: Bearer plus the oauth beta (x-api-key rejects it).
      return settings.oauth
        ? createAnthropic({ baseURL, authToken: key, headers: { ...headers, 'anthropic-beta': 'oauth-2025-04-20' }, fetch: apiFetch })(model)
        : createAnthropic({ baseURL, apiKey: key, headers, fetch: apiFetch })(model);
    case 'chat':
      // xAI's subscription token only works on the Grok CLI proxy, which speaks the Responses API.
      if (def.id === 'xai' && settings.oauth) {
        return createOpenAI({
          baseURL: 'https://cli-chat-proxy.grok.com/v1',
          apiKey: key,
          headers: {
            ...headers,
            'x-xai-token-auth': 'xai-grok-cli',
            'x-authenticateresponse': 'authenticate-response',
            'x-grok-client-identifier': 'grok-shell',
            'x-grok-client-version': '1.0.0',
            'x-grok-client-mode': 'cli',
            'user-agent': 'grok-cli/1.0.0',
          },
          fetch: apiFetch,
        }).responses(model);
      }
      return createOpenAICompatible({
        name: def.id,
        baseURL,
        apiKey: key,
        headers,
        includeUsage: true,
        fetch:
          def.id === 'openrouter' && settings.zdr ? withOpenRouterZdr()
          : def.id === 'commandcode' && settings.zdr ? withCommandCodeZdr()
          : apiFetch,
      }).chatModel(model);
  }
}

/**
 * Every request goes through here, so this is where the model policy is enforced: OpenCode Go only with ZDR models;
 * other providers with their own key (non-ZDR ones are allowed, and flagged in the UI).
 */
export function createModel(info: ModelInfo, opts: ProviderOptions): LanguageModel {
  if (!isAllowedModel(info)) throw new NonZdrModelError(info.id);
  return keepReasoningOn(info, info.provider ? otherProviderModel(info) : openCodeGoModel(info, opts));
}

/**
 * Callers turn reasoning off ("none") for compaction, titles and ctrl+t. A thinking-only model rejects that, so it
 * gets the lowest level instead; one not known yet is learned from its 400 and the call is retried once. A model
 * with a fixed effort menu (Qwen4) also gets its level snapped onto that menu first.
 */
function keepReasoningOn(info: ModelInfo, model: LanguageModel): LanguageModel {
  if (!info.reasoning || typeof model === 'string') return model;
  const target = model as LanguageModelV4;
  const adjust = (o: LanguageModelV4CallOptions): LanguageModelV4CallOptions => {
    let out = o;
    const snapped = snapEffort(info.id, typeof out.reasoning === 'string' ? out.reasoning : undefined);
    if (snapped !== undefined && snapped !== out.reasoning) out = { ...out, reasoning: snapped as typeof out.reasoning };
    if (out.reasoning === 'none' && isThinkingOnly(info.id)) out = { ...out, reasoning: 'low' };
    return out;
  };
  const call = async <T>(fn: (o: LanguageModelV4CallOptions) => PromiseLike<T>, o: LanguageModelV4CallOptions): Promise<T> => {
    try {
      return await fn(adjust(o));
    } catch (e) {
      if (o.reasoning !== 'none' || isThinkingOnly(info.id) || !isThinkingOnlyError(e)) throw e;
      markThinkingOnly(info.id);
      return fn(adjust(o));
    }
  };
  return new Proxy(target, {
    get(t, p, r) {
      if (p === 'doStream') return (o: LanguageModelV4CallOptions) => call((x) => t.doStream(x), o);
      if (p === 'doGenerate') return (o: LanguageModelV4CallOptions) => call((x) => t.doGenerate(x), o);
      const v = Reflect.get(t, p, r);
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
}

function openCodeGoModel(info: ModelInfo, opts: ProviderOptions): LanguageModel {
  const baseURL = opts.baseURL ?? BASE_URL;
  const headers = { 'x-opencode-session': opts.sessionId, 'user-agent': 'tessera-code' };
  switch (info.format) {
    case 'messages':
      return createAnthropic({ baseURL, apiKey: opts.apiKey, headers, fetch: apiFetch })(info.id);
    case 'responses':
      return createOpenAI({ baseURL, apiKey: opts.apiKey, headers, fetch: apiFetch }).responses(info.id);
    case 'chat':
      return createOpenAICompatible({ name: 'opencode-go', baseURL, apiKey: opts.apiKey, headers, includeUsage: true, fetch: apiFetch }).chatModel(info.id);
  }
}

/**
 * The model runs on the Codex backend (a ChatGPT subscription drives chatgpt.com/backend-api, not
 * api.openai.com): it rejects `max_output_tokens` (400) and expects `store: false`. Both are passed as call
 * options now (agent.ts sends `providerOptions.openai.store` and no token cap), so no request body is ever
 * parsed and re-serialized — the old per-request rewrite cost a full JSON round-trip of the whole history,
 * every step.
 */
export function isCodexBackend(info: ModelInfo): boolean {
  return info.provider === 'openai' && Boolean(providerSettings('openai').oauth?.accessToken);
}

export function costOf(info: ModelInfo, usage: { inputTokens?: number; outputTokens?: number; cacheReadTokens?: number }): number {
  const cacheRead = usage.cacheReadTokens ?? 0;
  const freshInput = Math.max(0, (usage.inputTokens ?? 0) - cacheRead);
  return (freshInput * info.cost.input + cacheRead * info.cost.cacheRead + (usage.outputTokens ?? 0) * info.cost.output) / 1_000_000;
}
