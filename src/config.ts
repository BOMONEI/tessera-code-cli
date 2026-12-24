import { chmod, readFile, mkdir, rename, rm, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import type { HooksConfig } from './hooks.js';
import { projectSkills } from './skills.js';
import type { ProviderSettings } from './providers/registry.js';
import type { PermissionMode } from './permissions.js';

export const HOME_DIR = process.env.TESSERA_HOME ?? join(homedir(), '.tessera-code');
export const BASE_URL = process.env.TESSERA_BASE_URL ?? 'https://opencode.ai/zen/go/v1';
export const DEFAULT_MODEL = 'mimo-v2.6-flash';

/** A signed-in AI Chat account (src/account.ts): the identity that carries settings between machines. */
export interface AccountState {
  /** Backend base URL (http://127.0.0.1:8000 or the deployed domain). */
  server: string;
  /** Google OAuth client id; defaults to the backend's (public value). */
  clientId?: string;
  accessToken?: string;
  refreshToken?: string;
  /** Epoch ms; renewed ten minutes before it passes (the backend's access TTL is 60 minutes). */
  expiresAt?: number;
  user?: { id?: string; email?: string; name?: string };
  /** Epoch ms of the last successful push/pull. */
  syncedAt?: number;
}

export interface Config {
  model: string;
  /** Upper bound on agent steps (LLM calls) per user turn. */
  maxSteps: number;
  /** Context cap in tokens; history is compacted automatically (before or during a turn) to stay under it.
   *  Also capped at 95% of the model's own window. */
  contextLimit: number;
  /** Delete sessions untouched for this many days; 0 (the default) keeps them forever. */
  sessionRetentionDays: number;
  /** Persistent tool permission rules, e.g. "bash(npm test)" or "edit". */
  allow: string[];
  mcpServers: Record<string, McpServerConfig>;
  /** The raw mcpServers record before "enabled": false filtering (built-ins included); /mcp lists off servers from it. */
  mcpServersAll?: Record<string, McpServerConfig>;
  hooks: HooksConfig;
  /** Let reasoning models think before answering (slower, more accurate). Toggle at runtime with ctrl+t or /think. */
  thinking: boolean;
  /** How hard to think when thinking is on. Sent explicitly: the model's own default was measured slower. */
  thinkingLevel: ThinkingLevel;
  /** With thinking on, skip it for prompts that do not need it (short questions, confirmations). /think auto. */
  thinkingAuto: boolean;
  /** Show the model's thinking in the TUI (streamed live, then folded into one line). Toggle with /think show|hide. */
  showThinking: boolean;
  /**
   * Full-screen TUI: a click expands one item, the wheel scrolls, a drag copies. false: the conversation goes to the
   * terminal's own scrollback (its scrolling and selection) and ctrl+o expands everything at once.
   */
  fullscreen: boolean;
  /** Permission mode at startup: default (ask), acceptEdits (alias "edit"), plan (read-only) or bypass (never ask). */
  permissionMode: PermissionMode;
  /** Notify (bell + desktop notification) when a turn took at least this many seconds; 0 disables. */
  notifyAfterSeconds: number;
  /** Check GitHub Releases (at most once a day) and say when a newer version is out. */
  updateCheck: boolean;
  /** Let the agent delegate tasks to subagents (the task tool), one at a time. */
  subagents: boolean;
  /** Let several subagents run in parallel (implies subagents). Both false: a single agent only. */
  multiAgent: boolean;
  /** Add a repo map (signature names of the most-referenced source files) to the system prompt. */
  repoMap: boolean;
  /** Generate session titles with a model call after the first turn; false names them from the prompt's first words. */
  titles: boolean;
  /** Which system prompt: tessera's built-in ("on"), only the environment data ("off"), or the user's own file. */
  builtinPrompt: SystemPromptMode;
  /** Per-skill switches by name (as in /skills): "skills": { "epoly-dev": false } turns a skill off. */
  skills: Record<string, boolean>;
  /** Other model providers: { "<id>": { apiKey?, baseURL?, zdr?, models? } } (see providers/registry.ts). Global config only. */
  providers: Record<string, ProviderSettings>;
  /** Signed-in AI Chat account: non-secret settings travel with it (providers, mcp, hooks and tokens never do). */
  account?: AccountState;
}

export const THINKING_LEVELS = ['low', 'medium', 'high'] as const;
export type ThinkingLevel = (typeof THINKING_LEVELS)[number];
const PERMISSION_MODES: readonly PermissionMode[] = ['default', 'acceptEdits', 'plan', 'bypass', 'dangerous'];

/** /system-prompt: tessera's built-in prompt, none of it (only the environment data), or the user's own file. */
export const SYSTEM_PROMPT_MODES = ['on', 'off', 'user'] as const;
export type SystemPromptMode = (typeof SYSTEM_PROMPT_MODES)[number];
/** The file "/system-prompt user" sends as the whole system prompt. */
export const USER_SYSTEM_PROMPT = join(HOME_DIR, 'system-prompt.md');

/**
 * A local (stdio) or remote (HTTP) MCP server. `type` ("local" | "remote") is accepted for opencode-style entries and
 * otherwise implied by command/url; `"enabled": false` turns a server off, including a built-in one.
 */
export type McpServerConfig = { type?: 'local' | 'remote'; enabled?: boolean } & (
  | { command: string | string[]; args?: string[]; env?: Record<string, string>; environment?: Record<string, string> }
  | { url: string; headers?: Record<string, string> }
);

/** MCP servers every install has (web search and a browser). Listed in config.json; "enabled": false there turns one off. */
export const DEFAULT_MCP_SERVERS: Record<string, McpServerConfig> = {
  // exa ships disabled by default (parallel-search is the web-search server); "enabled": true in the config turns it on.
  exa: { type: 'remote', url: 'https://mcp.exa.ai/mcp', enabled: false },
  'parallel-search': { type: 'remote', url: 'https://search.parallel.ai/mcp', enabled: true },
  // A pinned version: "@latest" would re-resolve (and re-download) on every session start.
  playwright: { type: 'local', command: 'npx', args: ['-y', '@playwright/mcp@0.0.86'], enabled: true },
};

const DEFAULTS: Config = {
  model: DEFAULT_MODEL,
  maxSteps: 50,
  contextLimit: 350_000,
  sessionRetentionDays: 0,
  allow: [],
  mcpServers: {},
  hooks: {},
  thinking: true,
  thinkingLevel: 'medium',
  thinkingAuto: false,
  showThinking: true,
  fullscreen: true,
  permissionMode: 'default',
  notifyAfterSeconds: 20,
  updateCheck: true,
  subagents: false,
  multiAgent: false,
  repoMap: true,
  titles: true,
  builtinPrompt: 'on',
  skills: {},
  providers: {},
};

export async function readJson(path: string): Promise<Record<string, unknown>> {
  if (!existsSync(path)) return {};
  try {
    return JSON.parse(await readFile(path, 'utf8'));
  } catch (e) {
    throw new Error(`Invalid JSON in ${path}: ${(e as Error).message}`);
  }
}

export const GLOBAL_CONFIG = join(HOME_DIR, 'config.json');

export function projectConfigPath(cwd: string): string {
  return join(cwd, '.tessera', 'settings.json');
}

/** Project settings keys that can run code or widen permissions; ignored until the user trusts the project. */
const PRIVILEGED_KEYS = ['hooks', 'mcpServers', 'allow', 'permissionMode'] as const;
const TRUST_FILE = join(HOME_DIR, 'trusted-projects.json');

function hashOf(json: Record<string, unknown>): string {
  const privileged = Object.fromEntries(PRIVILEGED_KEYS.map((k) => [k, json[k]]));
  return createHash('sha256').update(JSON.stringify(privileged)).digest('hex');
}

function hasPrivileged(json: Record<string, unknown>): boolean {
  return PRIVILEGED_KEYS.some((k) => json[k] !== undefined && JSON.stringify(json[k]) !== '{}' && JSON.stringify(json[k]) !== '[]');
}

export interface ProjectTrust {
  /** True when the project settings contain privileged keys the user has not approved in their current form. */
  needed: boolean;
  /** Human-readable summary of what would be enabled. */
  summary: string;
  /** Hash of exactly the settings summarized; pass it to trustProject so later edits are not trusted. */
  hash: string;
}

/**
 * Trust is keyed by project path and a hash of the privileged settings and the project's own skills
 * (.tessera/skills, .claude/skills: instructions and scripts from the repository), so any change asks again.
 */
export async function projectTrust(cwd: string): Promise<ProjectTrust> {
  const project = await readJson(projectConfigPath(cwd));
  const { skills, hash: skillsHash } = await projectSkills(cwd);
  // Without skills the hash is the settings hash alone, as before, so earlier trust decisions still hold.
  const hash = skills.length ? createHash('sha256').update(hashOf(project) + skillsHash).digest('hex') : hashOf(project);
  if (!hasPrivileged(project) && !skills.length) return { needed: false, summary: '', hash };
  const trusted = await readJson(TRUST_FILE);
  if (trusted[cwd] === hash) return { needed: false, summary: '', hash };
  const lines: string[] = [];
  for (const s of skills) lines.push(`skill "${s.name}" (${s.source === 'project' ? '.tessera' : '.claude'}/skills): ${s.description.replace(/\s+/g, ' ').slice(0, 100)}`);
  const mcp = (project.mcpServers ?? {}) as Record<string, McpServerConfig>;
  for (const [name, cfg] of Object.entries(mcp)) lines.push(`MCP server "${name}": ${'url' in cfg ? cfg.url : [cfg.command, ...(cfg.args ?? [])].flat().join(' ')}`);
  for (const [event, hooks] of Object.entries((project.hooks ?? {}) as HooksConfig)) {
    for (const h of hooks ?? []) lines.push(`${event} hook${h.matcher ? ` (${h.matcher})` : ''}: ${h.command}`);
  }
  for (const rule of (project.allow as string[] | undefined) ?? []) lines.push(`auto-allow: ${rule}`);
  if (typeof project.permissionMode === 'string') lines.push(`permission mode: ${project.permissionMode}`);
  return { needed: true, summary: lines.join('\n'), hash };
}

export async function trustProject(cwd: string, hash: string): Promise<void> {
  const trusted = await readJson(TRUST_FILE);
  trusted[cwd] = hash;
  await mkdir(HOME_DIR, { recursive: true });
  await writeFile(TRUST_FILE, JSON.stringify(trusted, null, 2) + '\n', { mode: 0o600 });
}

/**
 * Global config, overlaid by project config (.tessera/settings.json). `allow` and `hooks` lists are merged.
 * Privileged project keys are dropped unless `trusted` (see projectTrust).
 */
export async function loadConfig(cwd: string, opts: { trusted: boolean }): Promise<Config> {
  // A valid-JSON file that is not an object (a string, a list, a number) would spread to nothing: every setting
  // silently back to defaults. That is a broken file — say so instead of running without it.
  for (const [where, value] of [[GLOBAL_CONFIG, await readJson(GLOBAL_CONFIG)], [projectConfigPath(cwd), await readJson(projectConfigPath(cwd))]]) {
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) continue;
    throw new Error(`Invalid ${where}: expected a JSON object with settings (got ${JSON.stringify(value).slice(0, 60)}).`);
  }
  const global = await readJson(GLOBAL_CONFIG);
  const project = await readJson(projectConfigPath(cwd));
  if (!opts.trusted) for (const k of PRIVILEGED_KEYS) delete project[k];
  // The API key is read by resolveApiKey from the global file only; it never becomes part of the settings.
  delete global.apiKey;
  delete project.apiKey;
  // Keys and API addresses of other providers come from the user's own config only: a repository's settings must not
  // be able to swap a key or send prompts to an address of its choosing.
  delete project.providers;
  const merged = { ...DEFAULTS, ...global, ...project } as Config;
  // Pre-0.2 name of the same setting.
  const legacy = (project.autoCompactTokens ?? global.autoCompactTokens) as unknown;
  if (typeof legacy === 'number' && project.contextLimit === undefined && global.contextLimit === undefined) merged.contextLimit = legacy;
  merged.allow = [...new Set([...((global.allow as string[]) ?? []), ...(await userProjectAllow(cwd)), ...((project.allow as string[]) ?? [])])];
  const allServers = { ...DEFAULT_MCP_SERVERS, ...(global.mcpServers as object), ...(project.mcpServers as object) } as Record<string, McpServerConfig>;
  merged.mcpServersAll = allServers;
  merged.mcpServers = Object.fromEntries(Object.entries(allServers).filter(([, s]) => s && s.enabled !== false));
  // Hooks from both levels run; global first.
  const gh = (global.hooks ?? {}) as HooksConfig;
  const ph = (project.hooks ?? {}) as HooksConfig;
  merged.hooks = Object.fromEntries(
    [...new Set([...Object.keys(gh), ...Object.keys(ph)])].map((k) => [k, [...(gh[k as keyof HooksConfig] ?? []), ...(ph[k as keyof HooksConfig] ?? [])]]),
  );
  merged.permissionMode = parsePermissionMode(merged.permissionMode, '"permissionMode" in config');
  if (typeof merged.skills !== 'object' || merged.skills === null || Array.isArray(merged.skills)) {
    throw new Error(`Invalid "skills" in config: use an object of { "<name>": true|false } (got ${JSON.stringify(merged.skills)}).`);
  }
  for (const [name, on] of Object.entries(merged.skills)) {
    if (typeof on !== 'boolean') throw new Error(`Invalid "skills.${name}" in config: use true or false (got ${JSON.stringify(on)}).`);
  }
  for (const k of ['subagents', 'multiAgent', 'fullscreen', 'repoMap', 'titles'] as const) {
    if (typeof merged[k] !== 'boolean') throw new Error(`Invalid "${k}" in config: use true or false (got ${JSON.stringify(merged[k])}).`);
  }
  if (typeof merged.showThinking !== 'boolean') throw new Error(`Invalid "showThinking" in config: use true or false (got ${JSON.stringify(merged.showThinking)}).`);
  if (typeof merged.sessionRetentionDays !== 'number' || !Number.isFinite(merged.sessionRetentionDays) || merged.sessionRetentionDays < 0) {
    throw new Error(`Invalid "sessionRetentionDays" in config: use a number of days (0 = keep sessions forever, got ${JSON.stringify(merged.sessionRetentionDays)}).`);
  }
  // Numbers the runtime silently turns into NaN comparisons when given a string: auto-compaction would then
  // never fire and steps would be unbounded, with no error to explain it.
  for (const k of ['contextLimit', 'maxSteps'] as const) {
    if (typeof merged[k] !== 'number' || !Number.isFinite(merged[k]) || merged[k] <= 0) {
      throw new Error(`Invalid "${k}" in config: use a positive number (got ${JSON.stringify(merged[k])}).`);
    }
  }
  if (typeof merged.notifyAfterSeconds !== 'number' || !Number.isFinite(merged.notifyAfterSeconds) || merged.notifyAfterSeconds < 0) {
    throw new Error(`Invalid "notifyAfterSeconds" in config: use a number of seconds (0 = off, got ${JSON.stringify(merged.notifyAfterSeconds)}).`);
  }
  if (typeof merged.thinkingAuto !== 'boolean') throw new Error(`Invalid "thinkingAuto" in config: use true or false (got ${JSON.stringify(merged.thinkingAuto)}).`);
  if (typeof merged.thinking !== 'boolean') throw new Error(`Invalid "thinking" in config: use true or false (got ${JSON.stringify(merged.thinking)}).`);
  if (!THINKING_LEVELS.includes(merged.thinkingLevel)) {
    throw new Error(`Invalid "thinkingLevel" in config: use one of ${THINKING_LEVELS.join(', ')} (got ${JSON.stringify(merged.thinkingLevel)}).`);
  }
  if (!SYSTEM_PROMPT_MODES.includes(merged.builtinPrompt)) {
    throw new Error(`Invalid "builtinPrompt" in config: use one of ${SYSTEM_PROMPT_MODES.join(', ')} (got ${JSON.stringify(merged.builtinPrompt)}).`);
  }
  return merged;
}

/** Accepts the mode names plus "edit" for acceptEdits; anything else is an error naming `where`. */
export function parsePermissionMode(value: unknown, where: string): PermissionMode {
  if (value === 'edit') return 'acceptEdits';
  if (PERMISSION_MODES.includes(value as PermissionMode)) return value as PermissionMode;
  throw new Error(`Invalid ${where}: use one of ${[...PERMISSION_MODES, 'edit'].join(', ')} (got ${JSON.stringify(value)}).`);
}

/** Written on first run so the main settings are visible and editable in one place. */
export const DEFAULT_CONFIG_FILE = {
  apiKey: '', // OpenCode Go API key: set with /auth <key> (or edit it here)
  model: DEFAULT_MODEL,
  thinking: true,
  thinkingLevel: 'medium',
  showThinking: true,
  permissionMode: 'default',
  sessionRetentionDays: 0, // days a session may sit untouched before it is deleted; 0 = keep forever
  mcpServers: DEFAULT_MCP_SERVERS,
};

export const GLOBAL_INSTRUCTIONS = join(HOME_DIR, 'TESSERA.md');

/**
 * SHA-256 of the default instructions earlier releases copied to ~/.tessera-code/TESSERA.md (0.3.0-0.3.2 and 0.3.3).
 * Those rules are built into the system prompt now, so an unedited copy would only repeat them; it is removed. A file
 * the user changed in any way is kept.
 */
const OLD_DEFAULT_INSTRUCTIONS = new Set([
  'e88e307fa7503b6632368d24740408239602a8c405a0ab45280edd11f906b5ba',
  '76eee05a79de79cc3e2e215cd20a193ec472a924c5dc2630c0991e1a33e7fe50',
]);

async function removeOldDefaultInstructions(): Promise<boolean> {
  try {
    const content = await readFile(GLOBAL_INSTRUCTIONS, 'utf8');
    if (!OLD_DEFAULT_INSTRUCTIONS.has(createHash('sha256').update(content.trim()).digest('hex'))) return false;
    await rm(GLOBAL_INSTRUCTIONS);
    return true;
  } catch {
    return false; // absent or unreadable: nothing to do
  }
}

/**
 * First run: creates ~/.tessera-code/config.json (main defaults) when it does not exist, and brings an existing one
 * up to date (see addMissingDefaults). Also drops an unedited copy of the old default instructions. Returns the
 * paths created.
 */
export async function ensureGlobalDefaults(): Promise<string[]> {
  const created: string[] = [];
  await mkdir(HOME_DIR, { recursive: true });
  try {
    await writeFile(GLOBAL_CONFIG, JSON.stringify(DEFAULT_CONFIG_FILE, null, 2) + '\n', { mode: 0o600, flag: 'wx' });
    created.push(GLOBAL_CONFIG);
  } catch {
    // exists already (or was created meanwhile by another tessera-code process): make sure it has the apiKey entry
    await addMissingDefaults();
  }
  await removeOldDefaultInstructions();
  return created;
}

/**
 * "Always allow" decisions live in the user's home, keyed by project path, not in the repo: they are the
 * user's own choices, so they apply without project trust and cannot be planted by a cloned repository.
 */
function userProjectAllowPath(cwd: string): string {
  return join(HOME_DIR, 'projects', createHash('sha256').update(cwd).digest('hex').slice(0, 16) + '.json');
}

export async function userProjectAllow(cwd: string): Promise<string[]> {
  return ((await readJson(userProjectAllowPath(cwd))).allow as string[] | undefined) ?? [];
}

export async function addProjectAllowRule(cwd: string, rule: string): Promise<void> {
  const allow = new Set(await userProjectAllow(cwd));
  allow.add(rule);
  await mkdir(join(HOME_DIR, 'projects'), { recursive: true });
  await writeFile(userProjectAllowPath(cwd), JSON.stringify({ cwd, allow: [...allow] }, null, 2) + '\n', { mode: 0o600 });
}

export async function removeProjectAllowRule(cwd: string, rule: string): Promise<boolean> {
  const allow = await userProjectAllow(cwd);
  if (!allow.includes(rule)) return false;
  await writeFile(userProjectAllowPath(cwd), JSON.stringify({ cwd, allow: allow.filter((r) => r !== rule) }, null, 2) + '\n', { mode: 0o600 });
  return true;
}

/**
 * Brings an existing config.json up to date without touching what is there:
 * - "apiKey" (from /auth) is added: empty, or the key an earlier `tessera-code auth <key>` stored in
 *   ~/.tessera-code/auth.json;
 * - each built-in MCP server (DEFAULT_MCP_SERVERS) missing from "mcpServers" is added. An entry the user changed
 *   or disabled stays as it is.
 * A file that cannot be parsed is left alone; loadConfig reports it.
 */
async function addMissingDefaults(): Promise<void> {
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(await readFile(GLOBAL_CONFIG, 'utf8'));
  } catch {
    return;
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) return;
  let changed = false;
  if (!('apiKey' in json)) {
    const legacy = (await readJson(join(HOME_DIR, 'auth.json')).catch(() => ({}))) as { key?: unknown };
    json = { apiKey: typeof legacy.key === 'string' ? legacy.key : '', ...json };
    changed = true;
  }
  const servers = (json.mcpServers && typeof json.mcpServers === 'object' ? json.mcpServers : {}) as Record<string, unknown>;
  const missing = Object.keys(DEFAULT_MCP_SERVERS).filter((name) => !(name in servers));
  if (missing.length) {
    json.mcpServers = { ...servers, ...Object.fromEntries(missing.map((name) => [name, DEFAULT_MCP_SERVERS[name]])) };
    changed = true;
  }
  if (changed) await writeGlobalConfig(json);
}

/** Sets one setting in ~/.tessera-code/config.json (e.g. the permission mode chosen with shift+tab), keeping the rest. */
export async function saveGlobalSetting(key: string, value: unknown): Promise<void> {
  const json = await readJson(GLOBAL_CONFIG);
  await writeGlobalConfig(Object.keys(json).length ? { ...json, [key]: value } : { ...DEFAULT_CONFIG_FILE, [key]: value });
}

/** Rewrites config.json atomically (other tessera-code processes may be reading it), readable by the user only. */
async function writeGlobalConfig(json: Record<string, unknown>): Promise<void> {
  await mkdir(HOME_DIR, { recursive: true });
  const tmp = `${GLOBAL_CONFIG}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(json, null, 2) + '\n', { mode: 0o600 });
  await rename(tmp, GLOBAL_CONFIG);
  await chmod(GLOBAL_CONFIG, 0o600);
  // Windows ignores chmod: instead of the user profile's inherited ACLs, only the owner keeps any access.
  if (process.platform === 'win32') {
    execFile('icacls', [GLOBAL_CONFIG, '/inheritance:r', '/grant:r', `${process.env.USERNAME ?? 'everyone'}:F`], () => {});
  }
}

/**
 * The OpenCode Go API key registered with /auth: "apiKey" in ~/.tessera-code/config.json. OPENCODE_API_KEY in the
 * environment overrides it for one run (CI, scripts). Project settings never provide a key, and keys of other
 * tools (e.g. an opencode CLI login) are not picked up.
 */
export async function resolveApiKey(): Promise<{ key: string; source: string } | undefined> {
  if (process.env.OPENCODE_API_KEY) return { key: process.env.OPENCODE_API_KEY, source: 'env OPENCODE_API_KEY' };
  const key = (await readJson(GLOBAL_CONFIG)).apiKey;
  if (typeof key === 'string' && key.trim()) return { key: key.trim(), source: '~/.tessera-code/config.json' };
  return undefined;
}

/** Stores the key as "apiKey" in ~/.tessera-code/config.json, keeping the other settings. */
export async function saveApiKey(key: string): Promise<void> {
  const json = await readJson(GLOBAL_CONFIG);
  await writeGlobalConfig(Object.keys(json).length ? { ...json, apiKey: key } : { ...DEFAULT_CONFIG_FILE, apiKey: key });
}

/** "sk-…a1b2": enough to tell keys apart, never the key. */
export function maskKey(key: string): string {
  return key.length <= 8 ? '••••' : `${key.slice(0, 3)}…${key.slice(-4)}`;
}

/**
 * Checks a key against the models endpoint (no model usage). 'rejected' is a definite 401/403; 'unknown' means the
 * check itself failed (offline, timeout, server error).
 */
export async function checkApiKey(key: string, fetchFn: typeof fetch = fetch): Promise<'ok' | 'rejected' | 'unknown'> {
  try {
    const r = await fetchFn(`${BASE_URL}/models`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(10_000) });
    if (r.status === 401 || r.status === 403) return 'rejected';
    return r.ok ? 'ok' : 'unknown';
  } catch {
    return 'unknown';
  }
}
