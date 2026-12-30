import { mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { HOME_DIR } from '../config.js';
import { OPENCODE_GO, PROVIDERS, allProviderDefs, availableProviders, providerDef, providerIsZdr, providerSettings, splitModelId, type ConfiguredModel, type Protocol } from './registry.js';

/** Which wire protocol a Go model speaks. */
export type ApiFormat = 'chat' | 'messages' | 'responses';

export interface ModelInfo {
  /** "<model>" for OpenCode Go, "<provider>/<model>" for any other provider (see registry.ts). */
  id: string;
  /** Absent for OpenCode Go. */
  provider?: string;
  name: string;
  format: ApiFormat;
  context: number;
  output: number;
  reasoning: boolean;
  /** Accepts image input. */
  images?: boolean;
  /** Accepts audio files (wav/mp3) as input parts. */
  audio?: boolean;
  /** Accepts video files (mp4/webm/mov) as input parts. */
  video?: boolean;
  /** USD per 1M tokens. */
  cost: { input: number; output: number; cacheRead: number };
}

const CATALOG_URL = 'https://models.dev/api.json';
const CACHE_FILE = join(HOME_DIR, 'cache', 'models.json');
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;

// Used when models.dev is unreachable and nothing is cached.
const FALLBACK: ModelInfo[] = [
  { id: 'mimo-v2.6-flash', name: 'MiMo V2.6 Flash', format: 'chat', context: 1_048_576, output: 131_072, reasoning: true, images: true, audio: true, video: true, cost: { input: 0.14, output: 0.28, cacheRead: 0.0028 } },
  { id: 'glm-5.2', name: 'GLM-5.2', format: 'chat', context: 1_000_000, output: 131_072, reasoning: true, cost: { input: 1.4, output: 4.4, cacheRead: 0.26 } },
  { id: 'kimi-k2.7-code', name: 'Kimi K2.7 Code', format: 'chat', context: 262_144, output: 262_144, reasoning: true, cost: { input: 0.95, output: 4, cacheRead: 0.19 } },
  { id: 'deepseek-v4-flash', name: 'DeepSeek V4 Flash', format: 'chat', context: 1_000_000, output: 384_000, reasoning: true, cost: { input: 0.15, output: 0.6, cacheRead: 0.003 } },
  { id: 'minimax-m3', name: 'MiniMax M3', format: 'messages', context: 1_000_000, output: 131_072, reasoning: true, cost: { input: 0.3, output: 1.2, cacheRead: 0.06 } },
  { id: 'qwen3.7-plus', name: 'Qwen3.7 Plus', format: 'messages', context: 1_000_000, output: 65_536, reasoning: true, cost: { input: 0.4, output: 1.6, cacheRead: 0.04 } },
  { id: 'gpt-6-luna', name: 'GPT 6 Luna', format: 'responses', context: 1_050_000, output: 128_000, reasoning: true, cost: { input: 0.1, output: 0.5, cacheRead: 0.01 } },
];

const FORMAT_BY_NPM: Record<string, ApiFormat> = {
  '@ai-sdk/anthropic': 'messages',
  '@ai-sdk/openai': 'responses',
  '@ai-sdk/openai-compatible': 'chat',
};

interface ModelsDevModel {
  name?: string;
  reasoning?: boolean;
  tool_call?: boolean;
  limit?: { context?: number; output?: number };
  cost?: { input?: number; output?: number; cache_read?: number };
  provider?: { npm?: string };
  modalities?: { input?: string[] };
}

type ModelsDevJson = Record<string, { npm?: string; models?: Record<string, ModelsDevModel> }>;

const FORMAT_BY_PROTOCOL: Record<Protocol, ApiFormat> = { openai: 'responses', anthropic: 'messages', chat: 'chat' };

function toModel(id: string, m: ModelsDevModel, format: ApiFormat, provider?: string): ModelInfo {
  return {
    id,
    ...(provider ? { provider } : {}),
    name: m.name ?? id,
    format,
    context: m.limit?.context ?? 128_000,
    output: m.limit?.output ?? 32_000,
    reasoning: m.reasoning ?? false,
    images: m.modalities?.input?.includes('image') ?? false,
    ...(m.modalities?.input?.includes('audio') ? { audio: true } : {}),
    ...(m.modalities?.input?.includes('video') ? { video: true } : {}),
    cost: { input: m.cost?.input ?? 0, output: m.cost?.output ?? 0, cacheRead: m.cost?.cache_read ?? 0 },
  };
}

/** OpenCode Go models (bare ids) and the models of every provider in registry.ts ("<provider>/<model>"). */
export function parseCatalog(json: unknown): ModelInfo[] {
  const all = json as ModelsDevJson;
  const out: ModelInfo[] = [];
  const go = all[OPENCODE_GO];
  if (go?.models) {
    const defaultFormat = FORMAT_BY_NPM[go.npm ?? ''] ?? 'chat';
    for (const [id, m] of Object.entries(go.models)) {
      if (m.tool_call !== false) out.push(toModel(id, m, FORMAT_BY_NPM[m.provider?.npm ?? ''] ?? defaultFormat));
    }
  }
  for (const def of PROVIDERS) {
    for (const [id, m] of Object.entries(all[def.id]?.models ?? {})) {
      if (m.tool_call !== false) out.push(toModel(`${def.id}/${id}`, m, FORMAT_BY_PROTOCOL[def.protocol], def.id));
    }
  }
  return out.sort((a, b) => a.id.localeCompare(b.id, 'en'));
}

/** Bumped when the cache's content changes; an older cache is fetched again (0.4.4: other providers' models). */
const CACHE_VERSION = 2;

async function readCache(anyVersion = false): Promise<{ models: ModelInfo[]; ageMs: number } | undefined> {
  try {
    const s = await stat(CACHE_FILE);
    const json = JSON.parse(await readFile(CACHE_FILE, 'utf8')) as Record<string, unknown>;
    if (json._tessera !== CACHE_VERSION && !anyVersion) return undefined;
    const models = parseCatalog(json);
    return models.length ? { models, ageMs: Date.now() - s.mtimeMs } : undefined;
  } catch {
    return undefined;
  }
}

async function fetchCatalog(): Promise<ModelInfo[] | undefined> {
  try {
    const res = await fetch(CATALOG_URL, { signal: AbortSignal.timeout(5000) });
    if (!res.ok) return undefined;
    const json = await res.json();
    const models = parseCatalog(json);
    if (!models.length) return undefined;
    await mkdir(join(HOME_DIR, 'cache'), { recursive: true });
    // Temp file + rename: another tessera-code starting now must not read a half-written cache.
    const tmp = `${CACHE_FILE}.${process.pid}.tmp`;
    const keep = [OPENCODE_GO, ...PROVIDERS.map((p) => p.id)];
    await writeFile(tmp, JSON.stringify({ _tessera: CACHE_VERSION, ...Object.fromEntries(keep.map((k) => [k, (json as Record<string, unknown>)[k]]).filter(([, v]) => v)) }));
    await rename(tmp, CACHE_FILE);
    return models;
  } catch {
    return undefined;
  }
}

/**
 * Model catalog. A cached copy is used right away even when it is old (refreshed in the background for the next
 * start), so startup never waits on models.dev; only the first run, or `refresh`, fetches synchronously.
 */
export async function loadCatalog(opts: { refresh?: boolean } = {}): Promise<ModelInfo[]> {
  const cached = opts.refresh ? undefined : await readCache();
  if (cached) {
    if (cached.ageMs > CACHE_TTL_MS) void fetchCatalog();
    return withConfiguredModels(cached.models);
  }
  // Offline with an older cache: still better than the built-in list.
  return withConfiguredModels((await fetchCatalog()) ?? (await readCache(true))?.models ?? FALLBACK);
}

/** Models listed under "providers": { "<id>": { "models": … } } in the config: "<provider>/<model>" and the limits set there. */
function configuredModels(): Array<{ id: string; own: ConfiguredModel }> {
  return allProviderDefs().flatMap((def) => {
    const list = providerSettings(def.id).models ?? [];
    const entries = Array.isArray(list) ? list.map((id): [string, ConfiguredModel] => [id, {}]) : Object.entries(list);
    return entries.filter(([id]) => typeof id === 'string' && id.trim()).map(([id, own]) => ({ id: `${def.id}/${id.trim()}`, own: own ?? {} }));
  });
}

const CONFIGURABLE = new Set(['name', 'context', 'output', 'reasoning', 'images', 'audio', 'video']);

/** The catalog plus the configured models; limits set in the config win over models.dev's. */
export function withConfiguredModels(catalog: ModelInfo[]): ModelInfo[] {
  const extra = configuredModels();
  if (!extra.length) return catalog;
  const byId = new Map(catalog.map((m) => [m.id, m]));
  for (const { id, own } of extra) {
    const set = Object.fromEntries(Object.entries(own).filter(([k, v]) => v !== undefined && CONFIGURABLE.has(k)));
    const m = { ...(byId.get(id) ?? findModel([], id)), ...set };
    // Unless set, the answer gets at most a quarter of the window: with a small one (a local server's 32k) the default
    // 32k output limit would leave no room for the input, and servers like vLLM reject input + max_tokens > window.
    if (own.output === undefined) m.output = Math.min(m.output, Math.floor(m.context / 4));
    byId.set(id, m);
  }
  return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id, 'en'));
}

export function findModel(catalog: ModelInfo[], id: string): ModelInfo {
  const hit = catalog.find((m) => m.id === id);
  if (hit) return hit;
  // Unknown to the catalog (e.g. a model pulled into Ollama): the provider's protocol with conservative limits.
  const { provider } = splitModelId(id);
  const def = providerDef(provider);
  return {
    id,
    ...(def ? { provider } : {}),
    name: id,
    format: def ? FORMAT_BY_PROTOCOL[def.protocol] : 'chat',
    context: 128_000,
    output: 32_000,
    reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0 },
  };
}

/** Whether a model keeps no data: OpenCode Go's ZDR list, or a provider that is local or declared ZDR. */
export function modelIsZdr(info: Pick<ModelInfo, 'id' | 'provider'>): boolean {
  return info.provider ? providerIsZdr(info.provider) : isZdr(info.id);
}

/** Whether a model may be used: OpenCode Go only with ZDR models; other providers always (non-ZDR ones are flagged). */
/** A model may be used: any Go model (non-ZDR ones only carry a warning now) and any known provider's. */
export function isAllowedModel(info: Pick<ModelInfo, 'id' | 'provider'>): boolean {
  return info.provider ? Boolean(providerDef(info.provider)) : true;
}

/** Models that can be picked now: OpenCode Go's models and those of providers with a key (or local). */
export function usableModels(catalog: ModelInfo[]): ModelInfo[] {
  const ready = new Set(availableProviders().map((p) => p.id));
  return catalog.filter((m) => (m.provider ? ready.has(m.provider) : true));
}

/** Models a local server (Ollama, LM Studio) has right now, from its /models endpoint; [] when it is not running. */
export async function localModels(providerId: string): Promise<ModelInfo[]> {
  const def = providerDef(providerId);
  if (!def?.local) return [];
  try {
    const base = providerSettings(providerId).baseURL ?? def.baseURL;
    const r = await fetch(`${base.replace(/\/$/, '')}/models`, { signal: AbortSignal.timeout(1500) });
    if (!r.ok) return [];
    const ids = ((await r.json()) as { data?: Array<{ id?: string }> }).data?.map((m) => m.id).filter((x): x is string => Boolean(x)) ?? [];
    return ids.map((id) => findModel([], `${providerId}/${id}`));
  } catch {
    return [];
  }
}

/**
 * Zero-data-retention models per the OpenCode Go privacy table (opencode.ai/docs, checked 2026-10-13).
 * DeepSeek is listed as ZDR under an agreement renewed monthly (valid through 2026-10-31), so it is
 * excluded here until confirmed again. Unlisted models are treated as not ZDR.
 */
const ZDR_MODELS = new Set([
  'glm-5.3-flash', 'glm-5.3', 'glm-5.2', 'kimi-k3', 'kimi-k2.7-code', 'kimi-k2.6', 'longcat-2.0',
  'mimo-v2.6-pro', 'mimo-v2.6-flash', 'mimo-v2.5-pro', 'mimo-v2.5', 'qwen3.8-max', 'qwen3.8-flash',
  'qwen3.7-plus', 'minimax-m3', 'minimax-m2.7', 'hy4-preview', 'hy3', 'space-bunny',
]);

export function isZdr(id: string): boolean {
  return ZDR_MODELS.has(id);
}


// Models that cannot turn reasoning off: they reject reasoning_effort "none" with a 400 ("GLM-5.3 is a thinking-only
// model; disabling thinking … is not supported"). Known ones are listed; others are learned from that error.
const THINKING_ONLY = [/(^|\/)glm-5\.3/i];
const learnedThinkingOnly = new Set<string>();

export function isThinkingOnly(id: string): boolean {
  return learnedThinkingOnly.has(id) || THINKING_ONLY.some((r) => r.test(id));
}

export function markThinkingOnly(id: string): void {
  learnedThinkingOnly.add(id);
}

/** The error a thinking-only model gives when asked to turn reasoning off. */
export function isThinkingOnlyError(e: unknown): boolean {
  const text = [(e as { message?: string })?.message, (e as { responseBody?: string })?.responseBody].filter(Boolean).join(' ');
  if (/thinking-only|disabling thinking|reasoning_effort\s*=?\s*'?none'?[^.]*not supported/i.test(text)) return true;
  // 일부 상류(Command Code 등)는 reasoning_effort를 "off|low|medium|high|xhigh|max" 메뉴로만 받고 'none'을
  // 이런 검증 에러(400)로 거부한다 — 이 경우도 "reasoning 끄기 불가"로 학습해 low로 1회 폴백한다.
  return /Invalid option: expected one of/i.test(text) && /"(off|low)"/.test(text);
}

/**
 * Models whose reasoning effort accepts a fixed menu of values. tessera's levels (low/medium/high) and "none" must
 * be snapped onto it: the default "medium" is not on Qwen4's menu, and an off-menu value is a 400.
 */
const EFFORT_MENUS: Array<{ match: RegExp; levels: string[] }> = [
  // Qwen4 documents exactly xhigh / high / low / off.
  { match: /(^|\/)qwen4/i, levels: ['xhigh', 'high', 'low', 'off'] },
];

/** A level's cost rank, for picking the nearest allowed one ("none" ranks just under "off"). */
const EFFORT_ORDER = ['off', 'low', 'medium', 'high', 'xhigh'];
const effortRank = (l: string) => (l === 'none' ? -1 : EFFORT_ORDER.indexOf(l));

/**
 * Snaps a reasoning level onto the model's own menu: `medium` → `high` on Qwen4 (its menu starts at low), `none` →
 * `off`, `low` stays. Ties pick the higher level (medium: low and high are equally near — thinking models are meant
 * to think). A model without a known menu is returned unchanged, so this never changes behavior by surprise.
 */
export function snapEffort(id: string, level: string | undefined): string | undefined {
  const menu = EFFORT_MENUS.find((m) => m.match.test(id))?.levels;
  if (!menu || level === undefined || menu.includes(level)) return level;
  if (level !== 'none' && !EFFORT_ORDER.includes(level)) return level; // an unknown level string: pass it through
  const rank = effortRank(level);
  let best = menu[0]!;
  for (const candidate of menu) if (Math.abs(effortRank(candidate) - rank) < Math.abs(effortRank(best) - rank)) best = candidate;
  return best;
}
