import { readdir, readFile, rm, stat } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { App, AgentsMode } from './app.js';
import { HOME_DIR, SYSTEM_PROMPT_MODES, THINKING_LEVELS, USER_SYSTEM_PROMPT, type McpServerConfig, type SystemPromptMode, type ThinkingLevel } from './config.js';
import { GO_LIMITS, spendWindows } from './cost/ledger.js';
import { isAllowedModel, isZdr, localModels, modelIsZdr, usableModels, type ModelInfo } from './providers/catalog.js';
import { OPENCODE_GO, PROVIDERS, allProviderDefs, providerDef, providerIsZdr, providerKey, providerSettings, setProviderSettings, splitModelId } from './providers/registry.js';
import { nonZdrWarning } from './app.js';
import type { PermissionMode } from './permissions.js';
import { SessionStore } from './session/store.js';
import { formatTokens, formatUsage } from './ui/format.js';
import type { ModelMessage } from 'ai';
import { checkApiKey, maskKey, removeProjectAllowRule, saveApiKey, saveGlobalSetting, userProjectAllow } from './config.js';
import { apiFetch } from './providers/net.js';
import { addPrompt, listPrompts, promptFile, removePrompt, type PromptScope } from './prompts.js';
import { OAUTH_FLOWS, fetchCodexModels, forgetProvider, loginFlow, oauthFlow, oauthStatus } from './oauth.js';
import { createSkill, discoverSkills, installSkills, skillPrompt, skillTarget, type Skill } from './skills.js';
import { projectTrust, trustProject } from './config.js';
import { copyTargets, copyToClipboard } from './ui/clipboard.js';
import { formatChecks, runDoctor } from './doctor.js';
import type { RewindMode } from './session/checkpoints.js';
import { INTERJECTION_PREFIX } from './agent/agent.js';
import { readChangelog } from './changelog.js';
import { VERSION } from './version.js';
import { runUpdate } from './update.js';
import {
  ACCOUNT_PORT,
  SYNC_KEYS,
  accountRefreshDue,
  accountStatus,
  applySyncable,
  backupConfig,
  forgetAccount,
  loginAccount,
  normalizeServer,
  packSecrets,
  pickSyncable,
  pushSettings,
  pullSettings,
  refreshAccount,
  saveAccount,
  secretsIn,
  unpackSecrets,
} from './account.js';
import { DEFAULT_ACCOUNT_SERVER } from './remote/register.js';

export interface CommandResult {
  output?: string;
  /** Text to submit to the agent as the user's prompt. */
  prompt?: string;
  exit?: boolean;
  /** Ask the user to pick one option, then continue with `select`. */
  choose?: Choice;
  /** Ask for a secret in its own masked box (the /auth key entry), then continue with `run`. */
  keyPrompt?: { title: string; run: (key: string) => Promise<CommandResult> };
  /** The update installed a new version: the TUI closes this session and reopens it in the new code. */
  restart?: boolean;
  /** The conversation was replaced (resume, rewind, clear): redraw it. */
  reload?: boolean;
  /** Text to put back into the input box (e.g. the prompt that was rewound). */
  input?: string;
  /** File diffs to show. */
  diffs?: Array<{ path: string; diff: string }>;
  /** Markdown to render like an answer (e.g. release notes). */
  markdown?: string;
  /** Something was put on the clipboard (the TUI flashes a notice). */
  copied?: boolean;
}

export interface Choice {
  title: string;
  options: Array<{ label: string; hint?: string }>;
  /** `save` (ctrl+s) additionally stores the choice as the default for new sessions, for commands that support it. */
  select(index: number, save?: boolean): Promise<CommandResult>;
  /** The picker offers ctrl+s (save as the default for new sessions). */
  canSave?: boolean;
}

export interface SlashCommand {
  name: string;
  description: string;
  argHint?: string;
  run(app: App, arg: string, save?: boolean): Promise<CommandResult>;
  /** Argument candidates for completion menus. */
  suggest?(app: App): Promise<Array<{ value: string; hint?: string }>>;
}

/** /command: everything the bottom bar no longer spells out. */
export const KEYS_HELP = [
  'Keys',
  '  ctrl+t          thinking on → auto → off (/think for the level and showing it)',
  '  shift+tab       permission mode: default → acceptEdits → plan → bypass (/mode for dangerous)',
  '  ctrl+o          expand/collapse all tool output, thinking and diffs',
  '  click           expand/collapse that one item (full screen)',
  '  wheel, PgUp/Dn  scroll the conversation (full screen)',
  '  drag            select conversation text and copy it (full screen)',
  '  ctrl+v          paste an image from the clipboard',
  '  ctrl+r          search earlier prompts',
  '  ctrl+g          edit the prompt in $EDITOR',
  '  ctrl+l          redraw the screen',
  '  ctrl+c          copy the selection, else clear the input, else quit',
  '  esc             interrupt the agent',
  '  shift+arrows    select text in the prompt',
  '  \\ enter         new line (shift+enter where the terminal supports it)',
  '',
  'Bottom bar',
  '  path ⎇ branch                 working directory and git branch',
  '  ctx ▕███░░░░░░░▏ 38% (500k)   context used of the limit in brackets (/context)',
  '  5h  ▕█░░░░░░░░░▏ 1%           OpenCode Go spend in the 5-hour window, this machine (/cost)',
  '  wk/mo ▕░░░░░░░░░▏ %          the same spend over the week / month window (/cost)',
  '  model · medium · bypass · mcp 2/3',
  '                                model, thinking level (ctrl+t), permission mode (shift+tab),',
  '                                MCP servers connected/configured (/mcp)',
].join('\n');

const MODES: PermissionMode[] = ['default', 'acceptEdits', 'plan', 'bypass', 'dangerous'];

const INIT_PROMPT = `Analyze this repository and create a TESSERA.md file in the working directory with guidance for future coding sessions. Include:
- Build, lint and test commands (including how to run a single test)
- High-level architecture that requires reading multiple files to understand
- Project-specific conventions that are not obvious from any single file
Keep it concise; do not list every file or include generic advice. If TESSERA.md, AGENTS.md or CLAUDE.md already exists, improve it instead.`;

/** Text of the latest assistant answer (all assistant messages after the last user prompt). */
export function lastAnswer(messages: ModelMessage[]): string {
  const out: string[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.role === 'user' && !(typeof m.content === 'string' && m.content.startsWith(INTERJECTION_PREFIX))) break;
    if (m.role !== 'assistant') continue;
    const text = typeof m.content === 'string' ? m.content : m.content.map((p) => (p.type === 'text' ? p.text : '')).join('');
    if (text.trim()) out.unshift(text.trim());
  }
  return out.join('\n\n');
}

function ago(date: Date | string): string {
  const s = (Date.now() - new Date(date).getTime()) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86_400)}d ago`;
}

function oneLine(text: string, max = 70): string {
  const t = text.replace(/\s+/g, ' ').trim();
  return t.length > max ? t.slice(0, max - 1) + '…' : t;
}

const REWIND_MODES: Array<{ mode: RewindMode; label: string; hint: string }> = [
  { mode: 'both', label: 'Conversation and code', hint: 'undo the files and forget the conversation from here' },
  { mode: 'conversation', label: 'Conversation only', hint: 'keep the files as they are now' },
  { mode: 'code', label: 'Code only', hint: 'keep the conversation' },
];

async function rewindTo(app: App, turn: number, mode: RewindMode): Promise<CommandResult> {
  const cp = app.checkpoints.list.find((c) => c.turn === turn);
  if (!cp) return { output: 'That point is no longer available.' };
  const r = await app.rewind(cp, mode);
  const lines = [
    r.files.length ? `Restored ${r.files.length} file${r.files.length > 1 ? 's' : ''}: ${r.files.join(', ')}` : mode !== 'conversation' ? 'No file changes to undo (changes made with bash are not tracked).' : '',
    mode !== 'code' ? (r.conversation ? 'Conversation rewound to before: ' + oneLine(cp.prompt) : 'The conversation was compacted or cleared since then; only files were restored.') : '',
    r.redo ? 'The files as they were before this rewind were saved: /undo brings them back.' : '',
  ].filter(Boolean);
  return { output: lines.join('\n'), reload: r.conversation, input: r.conversation ? cp.prompt : undefined };
}

async function newSession(app: App): Promise<CommandResult> {
  const previous = app.agent.messages.length ? app.agent.sessionId : undefined;
  await app.clear();
  return { reload: true, output: previous ? `New session. Resume the previous one with /resume or: tessera-code -r ${previous.slice(0, 8)}` : 'New session.' };
}

function pct(n: number, of: number): string {
  return `${((n / of) * 100).toFixed(0)}%`;
}

/** Flips MCP servers on/off in the global config and reconnects (the switch /mcp's picker toggles). */
async function mcpSwitch(app: App, affected: string[], on: boolean): Promise<CommandResult> {
  const servers: Record<string, McpServerConfig> = { ...(app.config.mcpServersAll ?? {}), ...app.config.mcpServers };
  for (const name of affected) servers[name] = { ...servers[name]!, enabled: on };
  await saveGlobalSetting('mcpServers', servers);
  app.config.mcpServersAll = servers;
  app.config.mcpServers = Object.fromEntries(Object.entries(servers).filter(([, s]) => s.enabled !== false));
  const status = await app.reloadMcp();
  const lines = [
    `${on ? 'Enabled' : 'Disabled'} ${affected.length === 1 ? `MCP server "${affected[0]}"` : `all ${affected.length} MCP servers`}. Saved to ~/.tessera-code/config.json.`,
    ...status.map((s) => (s.ok ? `● ${s.name}: ${s.tools.length} tools` : `✗ ${s.name}: ${s.error}`)),
  ];
  return { output: lines.join('\n') };
}

/** The status text under /mcp (connected servers with their tools, then the turned-off ones). */
function mcpLines(app: App, status: Array<{ name: string; ok: boolean; error?: string; tools: string[] }>, servers: Record<string, McpServerConfig>): string {
  const lines = status.map((s) => (s.ok ? `● ${s.name}: ${s.tools.length} tools (${s.tools.join(', ')})` : `✗ ${s.name}: ${s.error}`));
  const off = Object.entries(servers)
    .filter(([, s]) => s.enabled === false)
    .filter(([name]) => !status.some((s) => s.name === name))
    .map(([name]) => `○ ${name}: off (select it to turn on)`);
  if (off.length) lines.push('', ...off);
  return lines.join('\n') || 'No MCP servers configured.';
}

export const BUILTIN_COMMANDS: SlashCommand[] = [
  {
    name: 'serve',
    description: 'start `tessera-code serve` in the background under OS process supervision (launchd/systemd; survives crashes and reboots) and show the pairing QR for the tessera.20120816.xyz remote menu (no sign-in needed; pairings persist across restarts)',
    async run(app) {
      const { qrFor, serveRunning, spawnDetachedServe } = await import('./remote/spawnServe.js');
      const { remoteSettings, saveRelay } = await import('./remote/daemon.js');
      let port: number;
      let hasRelay: boolean;
      try {
        const settings = await remoteSettings(app.ctx.cwd);
        port = settings.port;
        hasRelay = Boolean(settings.relay);
      } catch (e) {
        return { output: `✗ ${(e as Error).message}` };
      }
      try {
        let note = '';
        if (!hasRelay) {
          // 계정/등록 없이 기본 relay로 바로 페어링(E2E라 relay는 평문을 볼 수 없다).
          const { DEFAULT_RELAY } = await import('./remote/daemon.js');
          await saveRelay(DEFAULT_RELAY);
          note = `\nUsing the built-in relay ${DEFAULT_RELAY.url}.`;
        }
        const sup = await import('./remote/supervise.js');
        const mode = await sup.supervised();
        const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

        // 감시된 serve 기동 후 공통 뒤처리: 포트 대기 → stderr 로그에서 이번 기동의 페어링 URL 폴링(각 ~15초).
        const waitSupervisedUrl = async (log: string, fromSize: number): Promise<string | undefined> => {
          let up = false;
          for (let i = 0; i < 30 && !up; i++) {
            await sleep(500);
            up = await serveRunning(port);
          }
          if (!up) return undefined;
          // local URL이 먼저 찍히고 relay URL이 뒤따를 수 있어, local만 보여도 잠깐 더 본다(spawnServe의 settle과 같음).
          let urls: { relay?: string; local?: string } = {};
          let localSeen = -1;
          for (let i = 0; i < 30; i++) {
            await sleep(500);
            urls = sup.pairingUrlsFromLog(await sup.freshLogTail(log, fromSize));
            if (urls.relay) break;
            if (urls.local && localSeen < 0) localSeen = i;
            if (urls.local && i - localSeen >= 2) break;
          }
          return urls.relay ?? urls.local;
        };

        // 이미 감시 중(launchd/systemd): stop+spawn은 KeepAlive/Restart가 되살려 EADDRINUSE를 내므로
        // 감시자에게 재시작을 시키고 새 QR은 로그에서 읽는다 (hardening 문서 항목 6).
        if (mode === 'launchd' || mode === 'systemd') {
          const log = sup.logFile();
          const before = (await stat(log).catch(() => null))?.size ?? 0;
          await sup.restartSupervised();
          const url = await waitSupervisedUrl(log, before);
          if (!url) {
            return { output: `✗ serve was restarted under ${mode} supervision, but no pairing URL appeared for 127.0.0.1:${port} within 30 s — check ${log}.` };
          }
          return { output: `serve restarted under ${mode} supervision — it now survives crashes and reboots.${note}\nPair this computer from tessera.20120816.xyz 원격 메뉴 (one device, valid 10 minutes):\n${url}\n${await qrFor(url)}` };
        }

        // 미감시(Windows 포함): 먼저 수동 serve가 살아 있으면 내린다 — 재실행 = 기존 serve 폐기 + 새 QR(요구사항: 매번 새 페어링).
        // (launchd/systemd는 위에서 early-return, 여기 mode는 false | 'windows-manual')
        let installed = false;
        let supNote = '';
        if (await serveRunning(port)) {
          const { stopServe } = await import('./remote/spawnServe.js');
          await stopServe(port);
          if (await serveRunning(port)) {
            return { output: '✗ Could not stop the serve already running on 127.0.0.1:' + port + ' — close that terminal (or press q there) and run /serve again.' };
          }
        }
        if (mode === false) {
          // 감시 설치 시도(설치 시 서비스가 바로 기동된다). 실패하면 기존 detached spawn으로 폴백.
          try {
            await sup.installSupervision(app.ctx.cwd);
            installed = true;
            supNote = `\nsupervision installed (${process.platform === 'darwin' ? 'launchd' : 'systemd'}): the serve now survives crashes and reboots.`;
          } catch (e) {
            supNote = `\n⚠ process supervision was not installed: ${(e as Error).message}`;
          }
        }

        if (installed) {
          const log = sup.logFile();
          // 설치 직후 기준 크기부터 읽는다: launchd/systemd는 append라 옛날 내용이 파일에 남는다.
          const before = (await stat(log).catch(() => null))?.size ?? 0;
          const url = await waitSupervisedUrl(log, before);
          if (!url) {
            return { output: `✗ serve was started under supervision, but no pairing URL appeared for 127.0.0.1:${port} within 30 s — check ${log}.` };
          }
          return { output: `serve started in the background, keeps running after this UI closes and survives crashes and reboots.${note}${supNote}\nPair this computer from tessera.20120816.xyz 원격 메뉴 (one device, valid 10 minutes):\n${url}\n${await qrFor(url)}` };
        }

        // 폴백: 감시 없이 기존 방식(detached spawn). Windows 또는 설치 실패(권한 등)일 때.
        const { pid, url } = await spawnDetachedServe({ args: ['serve'] }); // 페어링은 디스크 키로 유지 — 재실행 후에도 앱이 그대로 이어붙는다(Pi remote 방식)
        return { output: `serve started in the background (pid ${pid}), keeps running after this UI closes.${note}${supNote}\nPair this computer from tessera.20120816.xyz 원격 메뉴 (one device, valid 10 minutes):\n${url}\n${await qrFor(url)}` };
      } catch (e) {
        return { output: `✗ ${(e as Error).message}` };
      }
    },
  },
  {
    name: 'serve-status',
    description: 'remote (serve/relay) status — running, supervision, relay link, recent account refusals (원격 진단)',
    async run(app) {
      const { serveRunning } = await import('./remote/spawnServe.js');
      const sup = await import('./remote/supervise.js');
      const { remoteSettings, DEVICES_FILE } = await import('./remote/daemon.js');
      let port = 8723;
      let relayUrl: string | undefined;
      try {
        const s = await remoteSettings(app.ctx.cwd);
        port = s.port;
        relayUrl = s.relay?.url;
      } catch (e) {
        return { output: `✗ ${(e as Error).message}` };
      }
      const serving = await serveRunning(port).catch(() => false);
      const supervision = await sup.supervised().catch(() => false as const);
      const lines: string[] = [];
      lines.push(`serve: ${serving ? `running on 127.0.0.1:${port}` : `not running on 127.0.0.1:${port} — /serve로 시작하세요`}`);
      lines.push(`supervision: ${supervision ? `${supervision} — 크래시·외부 종료 시 자동 재시작` : 'not installed — /serve를 다시 실행하면 설치된다'}`);
      lines.push(`relay: ${relayUrl ?? 'not configured'}`);
      try {
        const st = JSON.parse(await readFile(join(HOME_DIR, 'remote-status.json'), 'utf8')) as {
          connected?: boolean; lastRecvAt?: number; reconnects?: number; updatedAt?: number;
          refusals?: Array<{ reason?: string; status?: number; at: number }>;
        };
        const age = st.updatedAt ? Math.round((Date.now() - st.updatedAt) / 1000) : undefined;
        if (age !== undefined && age > 15) lines.push(`relay link: 상태 파일이 ${age}초 전에 멈췄다 — serve가 비정상 종료했을 수 있다`);
        else if (st.connected !== undefined)
          lines.push(`relay link: ${st.connected ? 'connected' : 'disconnected (재연결 시도 중)'} · 마지막 수신 ${st.lastRecvAt ? `${Math.round((Date.now() - st.lastRecvAt) / 1000)}s 전` : 'unknown'} · 재연결 ${st.reconnects ?? 0}회`);
        if (st.refusals?.length) {
          const r = st.refusals[0]!;
          lines.push(`account refusals: 최근 ${r.reason ?? 'unknown'}${r.status ? ` (HTTP ${r.status})` : ''} — /sync login이 필요할 수 있다`);
        }
      } catch {
        lines.push('relay link: 상태 파일 없음 — 구버전 serve거나 serve가 감시 기록을 남긴 적 없다 (tessera update)');
      }
      try {
        const devices = JSON.parse(await readFile(DEVICES_FILE, 'utf8')) as { devices?: unknown[] };
        if (Array.isArray(devices.devices)) lines.push(`paired devices: ${devices.devices.length}`);
      } catch {
        /* remote.json 없음 — 생략 */
      }
      // 감시 로그에 찍힌 최신 페어링 URL (있으면) — 새 기기 페어링을 즉시 할 수 있게
      try {
        const log = sup.logFile();
        const tail = await sup.freshLogTail(log, 0);
        const urls = sup.pairingUrlsFromLog(tail);
        if (urls.relay || urls.local) lines.push(`pairing URL: ${urls.relay ?? urls.local} (10분 유효)`);
        else lines.push(`log: ${log} — 페어링 URL이 필요하면 /serve를 다시 실행`);
      } catch {
        /* 로그 없음 — 생략 */
      }
      return { output: lines.join('\n') };
    },
  },
  {
    name: 'help',
    description: 'list commands, grouped',
    async run(app) {
      const all = await loadCommands(app.ctx.cwd, await app.listSkills());
      const byName = new Map(all.map((c) => [c.name, c]));
      const groups: Array<[string, string[]]> = [
        ['Session', ['new', 'resume', 'sessions', 'rename', 'fork', 'compact', 'context', 'memo', 'exit']],
        ['Model & providers', ['model', 'providers', 'auth', 'login', 'forget']],
        ['Behavior', ['agents', 'mode', 'permissions', 'think', 'system-prompt', 'rule']],
        ['Skills & MCP', ['skills', 'mcp']],
        ['Account sync', ['sync']],
        ['History & output', ['undo', 'rewind', 'diff', 'copy']],
        ['Maintenance', ['update', 'doctor', 'changelog', 'stats', 'cost', 'serve', 'serve-status', 'init', 'keys', 'help']],
      ];
      const line = (c: SlashCommand) => `  ${(c.name + (c.argHint ? ` ${c.argHint}` : '')).padEnd(24)} ${c.description}`;
      const seen = new Set<string>();
      const out: string[] = [];
      for (const [title, names] of groups) {
        const rows = names.map((n) => byName.get(n)).filter((c): c is SlashCommand => Boolean(c));
        if (!rows.length) continue;
        out.push(title, ...rows.map(line), '');
        for (const c of rows) seen.add(c.name);
      }
      const rest = all.filter((c) => !seen.has(c.name));
      if (rest.length) out.push('Other', ...rest.map(line), '');
      out.push('Keys: /keys · Many commands open a picker when run bare: choose there, esc to leave.');
      return { output: out.join('\n') };
    },
  },
  {
    name: 'auth',
    description: 'register an API key: /auth picks the provider, then the key (masked); /auth <key> for OpenCode Go',
    argHint: '[provider] [key]',
    async run(app, arg) {
      const [first = '', second = ''] = arg.trim().split(/\s+/);
      const def = providerDef(first);
      /** Saves a provider's key and opens that provider's model picker. */
      const saveProviderKey = async (d: NonNullable<typeof def>, value: string): Promise<CommandResult> => {
        const providers = { ...app.config.providers, [d.id]: { ...app.config.providers[d.id], apiKey: value } };
        await saveGlobalSetting('providers', providers);
        app.config.providers = providers;
        setProviderSettings(providers);
        const zdr = providerIsZdr(d.id) ? '' : ` ⚠ ${d.name} is not zero-data-retention unless your account has a ZDR agreement (then set "zdr": true for it).`;
        const pick = await providerModelChoose(app, d.id);
        // The saved message stays visible above the model picker that opens for this provider.
        return { output: `Saved the ${d.name} key ${maskKey(value)} to ~/.tessera-code/config.json.${zdr}`, ...(pick?.choose ? { choose: pick.choose } : {}) };
      };
      /** Verifies, saves and opens the model picker for the OpenCode Go key. */
      const saveGoKey = async (value: string): Promise<CommandResult> => {
        if (/\s/.test(value)) return { output: 'An API key has no spaces. Usage: /auth <key>' };
        const check = await checkApiKey(value, apiFetch);
        if (check === 'rejected') return { output: `✗ OpenCode Go rejected ${maskKey(value)}; nothing was saved. Check the key and try again.` };
        await saveApiKey(value);
        app.setApiKey(value, '~/.tessera-code/config.json');
        const env = process.env.OPENCODE_API_KEY ? ' (OPENCODE_API_KEY is set in the environment and will override it on the next start)' : '';
        const saved =
          check === 'ok'
            ? `✓ API key ${maskKey(value)} verified and saved to ~/.tessera-code/config.json${env}.`
            : `API key ${maskKey(value)} saved to ~/.tessera-code/config.json, but it could not be verified now (network?)${env}.`;
        const pick = await providerModelChoose(app, OPENCODE_GO);
        return { output: saved, ...(pick?.choose ? { choose: pick.choose } : {}) };
      };
      /** The key box for OpenCode Go: status first, then a masked entry of its own. */
      const goKeyPrompt = (): CommandResult => ({
        output: app.agent.apiKey
          ? `API key ${maskKey(app.agent.apiKey)} · from ${app.apiKeySource}. Paste a new key below to replace it.`
          : 'No API key registered. Get one at https://opencode.ai (OpenCode Go), then paste the key below.',
        keyPrompt: { title: 'OpenCode Go API key', run: saveGoKey },
      });
      // Picked from the provider list: its own masked box asks for the key.
      if (first === OPENCODE_GO && !second) return goKeyPrompt();
      if (def) {
        if (!second) {
          if (def.local) {
            const choose = await providerModelChoose(app, def.id);
            return choose ?? { output: `${def.name} runs locally, but no models answered — is the server running? Its models appear here once it is.` };
          }
          const k = providerKey(def.id);
          return {
            output: k
              ? `${def.name}: key ${maskKey(k.key)} from ${k.source}. Paste a new key below to replace it.`
              : `${def.name}: paste the API key below. It is saved to ~/.tessera-code/config.json.`,
            keyPrompt: { title: `${def.name} API key`, run: (value) => saveProviderKey(def, value) },
          };
        }
        return saveProviderKey(def, second);
      }
      const key = arg.trim();
      if (!key) return goKeyPrompt();
      return saveGoKey(key);
    },
    async suggest(app) {
      const go = app.agent.apiKey ? ' · key set' : ' · no key';
      return [
        { value: OPENCODE_GO, hint: `OpenCode Go (default)${go}` },
        ...allProviderDefs().map((p) => ({ value: p.id, hint: `${p.name}${p.local ? ' (local)' : providerKey(p.id) ? ' · key set' : ' · no key yet'}` })),
      ];
    },
  },
  {
    name: 'rule',
    description: 'your own instruction snippets (TESSERA.md): bare opens the picker; /rule <text> saves it; /rule g1 removes',
    argHint: '[<text> | g1|p1]',
    async run(app, arg) {
      const text = arg.trim();
      const files = { global: promptFile('global', app.ctx.cwd), project: promptFile('project', app.ctx.cwd) };
      const where = (scope: PromptScope) => (scope === 'global' ? '~/.tessera-code/TESSERA.md' : '.tessera/TESSERA.md');
      const add = async (scope: PromptScope, prompt: string): Promise<CommandResult> => {
        const n = await addPrompt(files[scope], prompt);
        await app.reloadInstructions();
        return { output: `Added to ${where(scope)} as ${scope[0]}${n} (${scope === 'global' ? 'every project' : 'this project'}). Applies from the next message.` };
      };
      const removal = /^(?:remove\s+|rm\s+|delete\s+)?([gp])(\d+)$/i.exec(text);
      if (removal) {
        const scope: PromptScope = removal[1]!.toLowerCase() === 'g' ? 'global' : 'project';
        const removed = await removePrompt(files[scope], Number(removal[2]));
        await app.reloadInstructions();
        return { output: `Removed from ${where(scope)}: ${removed.split('\n')[0]}` };
      }
      const scoped = /^(global|project)\s+([\s\S]+)$/i.exec(text);
      if (scoped) return add(scoped[1]!.toLowerCase() as PromptScope, scoped[2]!);
      if (/^(global|project|remove|rm|delete)$/i.test(text)) return { output: 'Usage: /rule global <text> · /rule project <text> · /rule g1 · bare opens the picker' };
      if (text) {
        return {
          choose: {
            title: 'Save this rule for',
            options: [
              { label: 'Every project (global)', hint: where('global') },
              { label: 'This project only', hint: `${where('project')} in ${app.ctx.cwd}` },
            ],
            select: (i) => add(i === 0 ? 'global' : 'project', text),
          },
        };
      }
      // Bare: the lists plus a picker — where a new rule goes (the input gets the continuation typed in), or
      // which existing one to remove (checkbox-style: the picker reopens after each removal until esc).
      const [g, p] = await Promise.all([listPrompts(files.global), listPrompts(files.project)]);
      const lines = (items: string[], key: string) => (items.length ? items.map((t, i) => `  ${key}${i + 1}. ${t.replace(/\n/g, ' ')}`).join('\n') : '  (none)');
      const options: Choice['options'] = [
        { label: 'Add a rule for every project…', hint: where('global') },
        { label: 'Add a rule for this project…', hint: `${where('project')} in ${app.ctx.cwd}` },
        ...g.map((t, i) => ({ label: `Remove g${i + 1}: ${t.replace(/\n/g, ' ').slice(0, 60)}`, hint: 'global' })),
        ...p.map((t, i) => ({ label: `Remove p${i + 1}: ${t.replace(/\n/g, ' ').slice(0, 60)}`, hint: 'project' })),
      ];
      const output = [
        `Global — every project (${where('global')}):`,
        lines(g, 'g'),
        `Project — this project only (${where('project')}):`,
        lines(p, 'p'),
      ].join('\n');
      return {
        output,
        choose: {
          title: 'Your rules',
          options,
          async select(i) {
            if (i === 0) return { input: 'rule global ', output: 'Type the rule and press enter (it lands in ~/.tessera-code/TESSERA.md).' };
            if (i === 1) return { input: 'rule project ', output: 'Type the rule and press enter (it lands in .tessera/TESSERA.md).' };
            const gi = i - 2;
            const id = gi >= 0 ? `g${gi + 1}` : `p${gi - g.length + 1}`;
            const scope: PromptScope = gi >= 0 ? 'global' : 'project';
            const removed = await removePrompt(files[scope], Number(id.slice(1)));
            await app.reloadInstructions();
            return { output: `Removed from ${where(scope)}: ${removed.split('\n')[0]}`, choose: (await runCommand(app, '/rule')).choose };
          },
        },
      };
    },
  },
  {
    name: 'agents',
    description: 'single agent, subagents, or multi-agent (parallel subagents); saved to config.json',
    argHint: '[single|subagents|multi]',
    async run(app, arg) {
      const modes: Record<AgentsMode, string> = {
        single: 'single agent only (fastest; no delegation)',
        subagents: 'subagents: the agent may delegate tasks, one at a time',
        multi: 'multi-agent: several subagents run in parallel (up to 4)',
      };
      const set = async (mode: AgentsMode): Promise<CommandResult> => {
        await app.setAgentsMode(mode);
        return { output: `Agents: ${modes[mode]}. Saved to ~/.tessera-code/config.json (subagents: ${mode !== 'single'}, multiAgent: ${mode === 'multi'}).` };
      };
      const wanted = arg.trim().toLowerCase();
      if (wanted === 'single' || wanted === 'subagents' || wanted === 'multi') return set(wanted);
      if (wanted) return { output: 'Usage: /agents [single|subagents|multi]' };
      const order: AgentsMode[] = ['single', 'subagents', 'multi'];
      const current = app.agentsMode();
      return {
        choose: {
          title: 'Agents',
          options: order.map((m) => ({ label: `${m === current ? '● ' : '  '}${m}`, hint: modes[m] })),
          select: (i) => set(order[i]!),
        },
      };
    },
    async suggest(app) {
      const current = app.agentsMode();
      return [
        { value: 'single', hint: `${current === 'single' ? 'current · ' : ''}one agent, no delegation` },
        { value: 'subagents', hint: `${current === 'subagents' ? 'current · ' : ''}delegate tasks, one at a time` },
        { value: 'multi', hint: `${current === 'multi' ? 'current · ' : ''}parallel subagents (up to 4)` },
      ];
    },
  },
  {
    name: 'skills',
    description: 'skills: bare lists them and toggles (checkbox); install and create are in the picker; /<name> runs one',
    async run(app, arg) {
      // Guided continuations typed after a picker choice (and kept for muscle memory): /skills install|new <source>,
      // /skills on|off <name>, /skills remove <name>.
      const [sub = '', target = '', scopeArg = 'global'] = arg.trim().split(/\s+/);
      const scope = scopeArg === 'project' ? 'project' : 'global';
      const dir = skillTarget(scope, { home: HOME_DIR, cwd: app.ctx.cwd });
      const shown = scope === 'global' ? '~/.tessera-code/skills' : '.tessera/skills';
      const trustedDone = async (output: string): Promise<CommandResult> => {
        if (scope === 'project' && app.projectTrusted) await trustProject(app.ctx.cwd, (await projectTrust(app.ctx.cwd)).hash);
        await app.reloadInstructions();
        return { output };
      };
      if ((sub === 'on' || sub === 'off') && target) {
        const name = target.toLowerCase();
        const known = await discoverSkills({ home: HOME_DIR, cwd: app.ctx.cwd, projectTrusted: app.projectTrusted });
        if (!known.some((s) => s.name === name)) return { output: `No skill "${name}". See /skills.` };
        const switches = { ...(app.config.skills ?? {}) };
        if (sub === 'on') delete switches[name];
        else switches[name] = false;
        app.config.skills = switches;
        await saveGlobalSetting('skills', switches);
        await app.reloadInstructions();
        return { output: sub === 'on' ? `/skills: ${name} is on — usable again from your next message.` : `/skills: ${name} is off — hidden from the agent until /skills on ${name}. Saved as the default.` };
      }
      if (sub === 'install' && target) {
        const r = await installSkills(target, dir);
        const parts = [r.installed.length ? `Installed ${r.installed.map((n) => `/${n}`).join(', ')} into ${shown}.` : 'Nothing new installed.'];
        if (r.skipped.length) parts.push(`Already there (not replaced): ${r.skipped.join(', ')} — remove it first to reinstall.`);
        return trustedDone(parts.join(' '));
      }
      if (sub === 'new' && target) return trustedDone(`Created ${await createSkill(target, dir)} — edit its description and instructions.`);
      if (sub === 'remove' && target) {
        const known = await discoverSkills({ home: HOME_DIR, cwd: app.ctx.cwd, projectTrusted: app.projectTrusted });
        const skill = known.find((s) => s.name === target.toLowerCase());
        if (!skill) return { output: `No skill "${target}". See /skills.` };
        if (skill.source !== 'global' && skill.source !== 'project') return { output: `${skill.name} belongs to Claude (${skill.dir}); remove it there.` };
        await rm(skill.dir, { recursive: true, force: true });
        if (skill.source === 'project' && app.projectTrusted) await trustProject(app.ctx.cwd, (await projectTrust(app.ctx.cwd)).hash);
        await app.reloadInstructions();
        return { output: `Removed /${skill.name} (${skill.dir}).` };
      }
      const all = await discoverSkills({ home: HOME_DIR, cwd: app.ctx.cwd, projectTrusted: app.projectTrusted });
      const enabled = (s: Skill) => app.config.skills?.[s.name] !== false;
      const where: Record<Skill['source'], string> = { project: '.tessera/skills', global: '~/.tessera-code/skills', 'claude-project': '.claude/skills', claude: '~/.claude/skills' };
      if (!all.length) {
        return {
          output: 'No skills yet.',
          choose: {
            title: 'Skills',
            options: [
              { label: 'Install from a Git URL or folder…', hint: 'you paste the source next' },
              { label: 'Create a new skill…', hint: 'you type the name next' },
            ],
            select: async (i) => (i === 0 ? { input: 'skills install ', output: 'Paste the Git URL (or folder path) after "skills install", add "project" to put it in this repo, and press enter.' } : { input: 'skills new ', output: 'Type the skill name after "skills new" (add "project" for this repo) and press enter.' }),
          },
        };
      }
      const usable = all.filter(enabled);
      const output = [
        ...all.map((s) => `/${s.name.padEnd(24)} ${enabled(s) ? '' : '(off) '}${(s.description || '(no description)').replace(/\s+/g, ' ').slice(0, 90)}  · ${where[s.source]}`),
        '',
        `The agent picks one when a task fits; /<name> [task] runs it directly.${usable.length < all.length ? ` ${all.length - usable.length} off.` : ''}`,
      ].join('\n');
      return {
        output,
        choose: {
          title: 'Skills (select toggles it; esc when done)',
          options: [
            { label: '↻ Install from a Git URL or folder…', hint: 'you paste the source next' },
            { label: '✎ Create a new skill…', hint: 'you type the name next' },
            { label: '✗ Remove a skill…', hint: "yours only; Claude's are removed there" },
            ...all.map((s) => ({ label: `${enabled(s) ? '●' : '○'} ${s.name}`, hint: `${enabled(s) ? 'on — turn off' : 'off — turn on'} · ${(s.description || '').replace(/\s+/g, ' ').slice(0, 60)}` })),
          ],
          async select(i) {
            if (i === 0) return { input: 'skills install ', output: 'Paste the Git URL (or folder path) after "skills install", add "project" to put it in this repo, and press enter.' };
            if (i === 1) return { input: 'skills new ', output: 'Type the skill name after "skills new" (add "project" for this repo) and press enter.' };
            if (i === 2) {
              const removable = all.filter((s) => s.source === 'global' || s.source === 'project');
              if (!removable.length) return { output: 'No removable skills — the rest belong to Claude (~/.claude/skills).' };
              return {
                choose: {
                  title: 'Remove which skill?',
                  options: removable.map((s) => ({ label: s.name, hint: where[s.source] })),
                  select: async (j) => {
                    const skill = removable[j]!;
                    await rm(skill.dir, { recursive: true, force: true });
                    if (skill.source === 'project' && app.projectTrusted) await trustProject(app.ctx.cwd, (await projectTrust(app.ctx.cwd)).hash);
                    await app.reloadInstructions();
                    return { output: `Removed /${skill.name} (${skill.dir}).` };
                  },
                },
              };
            }
            const skill = all[i - 3]!;
            const switches = { ...(app.config.skills ?? {}) };
            if (enabled(skill)) switches[skill.name] = false;
            else delete switches[skill.name];
            app.config.skills = switches;
            await saveGlobalSetting('skills', switches);
            await app.reloadInstructions();
            const state = enabled(skill) ? 'off — hidden from the agent until turned back on. Saved as the default.' : 'on — usable again from your next message.';
            return { output: `/skills: ${skill.name} is ${state}`, choose: (await runCommand(app, '/skills')).choose };
          },
        },
      };
    },
  },
  {
    name: 'keys',
    description: 'keyboard shortcuts and what the bottom bar shows',
    async run() {
      return { output: KEYS_HELP };
    },
  },
  {
    name: 'model',
    description: 'show or switch the model (OpenCode Go, or <provider>/<model> of a connected provider)',
    argHint: '[id]',
    async run(app, arg, save) {
      const zdrNote = (m: ModelInfo) => (modelIsZdr(m) ? '' : `\n⚠ ${nonZdrWarning(m)}`);
      if (!arg) return { output: `${app.agent.model.id} (${app.agent.model.format})${zdrNote(app.agent.model)}` };
      const models = await pickableModels(app);
      const local = splitModelId(arg).provider;
      if (!models.some((m) => m.id === arg) && !providerDef(local)?.local) {
        const { provider } = splitModelId(arg);
        if (provider !== OPENCODE_GO && !providerKey(provider)) return { output: `No API key for ${providerDef(provider)?.name ?? provider}: /auth ${provider} <key> first. See /providers.` };
        if (provider === OPENCODE_GO && app.catalog.some((m) => m.id === arg)) return { output: `${arg} is not zero-data-retention and is not allowed on OpenCode Go.` };
        return { output: `Unknown model "${arg}". See /model.` };
      }
      await app.setModel(arg);
      if (save) await saveGlobalSetting('model', arg); // new sessions start with this model too
      return {
        output: `Model set to ${app.agent.model.id} (${app.agent.model.format})${zdrNote(app.agent.model)}${save ? ' — saved as the default for new sessions.' : ''}`,
      };
    },
    async suggest(app) {
      return (await pickableModels(app)).map((m) => ({
        value: m.id,
        hint: `${m.id === app.agent.model.id ? 'current · ' : ''}${modelProviderName(m)} · ${modelIsZdr(m) ? '' : 'non-ZDR · '}ctx ${formatTokens(m.context)} · $${m.cost.input}/$${m.cost.output} per 1M${m.reasoning ? ' · thinking' : ''}`,
      }));
    },
  },
  {
    name: 'providers',
    description: 'model providers: which are connected, and how to add one',
    async run(app) {
      const counts = new Map<string, number>();
      for (const m of await pickableModels(app)) counts.set(m.provider ?? OPENCODE_GO, (counts.get(m.provider ?? OPENCODE_GO) ?? 0) + 1);
      const go = `${app.agent.apiKey ? '✓' : ' '} ${'opencode-go'.padEnd(14)} OpenCode Go (default)${''.padEnd(5)} ${app.agent.apiKey ? `key from ${app.apiKeySource}` : 'no key: /auth <key>'} · ZDR models only · ${counts.get(OPENCODE_GO) ?? 0} models`;
      const rows = allProviderDefs().map((p) => {
        const key = providerKey(p.id);
        const ready = p.local || key;
        const state = p.local ? `local (${providerSettings(p.id).baseURL ?? p.baseURL})` : key ? `key from ${key.source}` : `no key: /auth ${p.id} <key>`;
        return `${ready ? '✓' : ' '} ${p.id.padEnd(14)} ${p.name.padEnd(26)} ${state} · ${providerIsZdr(p.id) ? 'ZDR' : 'non-ZDR'}${ready ? ` · ${counts.get(p.id) ?? 0} models` : ''}`;
      });
      return {
        output: [go, ...rows, '', 'Models are named <provider>/<model> (e.g. /model openai/gpt-5). Non-ZDR providers may keep prompts; set "zdr": true under "providers" in config.json if your account has a ZDR agreement.'].join('\n'),
      };
    },
  },
  {
    name: 'new',
    description: 'start a new session (the current one stays resumable)',
    run: newSession,
  },
  {
    name: 'changelog',
    description: 'release notes: bare picks this version or all; /changelog <x.y.z> shows one',
    argHint: '[x.y.z]',
    async run(_app, arg) {
      const sections = await readChangelog();
      if (!sections.length) return { output: 'No CHANGELOG.md found in this installation.' };
      if (!arg.trim()) {
        return {
          choose: {
            title: 'Release notes',
            options: [
              { label: `Changes in this version (${VERSION})`, hint: 'what the update installed' },
              { label: 'The whole changelog', hint: 'every version, newest first' },
              ...sections.filter((s) => s.version !== VERSION).slice(0, 8).map((s) => ({ label: `Version ${s.version}`, hint: '' })),
            ],
            select: async (i) => {
              const wanted = i === 0 ? sections.filter((s) => s.version === VERSION) : i === 1 ? sections : sections.filter((s) => s.version === sections.filter((x) => x.version !== VERSION)[i - 2]!.version);
              return { markdown: wanted.map((s) => s.markdown).join('\n\n') };
            },
          },
        };
      }
      const wanted = sections.filter((s) => s.version === arg.trim());
      if (!wanted.length) return { output: `No notes for ${arg}. Versions: ${sections.map((s) => s.version).join(', ')}` };
      return { markdown: wanted.map((s) => s.markdown).join('\n\n') };
    },
  },
  {
    name: 'compact',
    description: 'summarize the conversation to free context',
    argHint: '[focus]',
    async run(app, arg) {
      const before = app.agent.contextTokens;
      await app.agent.compact(arg || undefined);
      await app.store.sync(app.agent);
      return { output: `Compacted conversation (was ${formatTokens(before)} tokens of context).` };
    },
  },
  {
    name: 'cost',
    description: 'session usage and estimated OpenCode Go spend',
    async run(app) {
      const w = await spendWindows();
      const go = await app.goUsage();
      const gp = (v?: number) => (v === undefined ? '—' : `${Math.round(v)}%`);
      return {
        output: [
          `Session: ${formatUsage(app.agent.total)}`,
          // The server's own numbers (real); absent for other providers or when it cannot be reached.
          ...(go ? [`Go usage (server): 5h ${gp(go.fiveHour)} · week ${gp(go.week)} · month ${gp(go.month)}`] : []),
          `Go spend (this machine): 5h $${w.fiveHour.toFixed(2)}/${GO_LIMITS.fiveHour} (${pct(w.fiveHour, GO_LIMITS.fiveHour)}) · ` +
            `week $${w.week.toFixed(2)}/${GO_LIMITS.week} · month $${w.month.toFixed(2)}/${GO_LIMITS.month}`,
        ].join('\n'),
      };
    },
  },
  {
    name: 'mode',
    description: 'permission mode: default | acceptEdits | plan | bypass | dangerous',
    argHint: '[mode]',
    async run(app, arg) {
      if (arg) {
        const mode = arg === 'edit' ? 'acceptEdits' : arg;
        if (!MODES.includes(mode as PermissionMode)) return { output: `Unknown mode. Choose one of: ${MODES.join(', ')} (or edit)` };
        await app.setPermissionMode(mode as PermissionMode);
        return { output: `Permission mode: ${mode} (saved to ~/.tessera-code/config.json for every project)` };
      }
      return { output: `Permission mode: ${app.permissions.mode}` };
    },
    async suggest(app) {
      const hints: Record<PermissionMode, string> = {
        default: 'ask before edits and commands',
        acceptEdits: 'apply edits without asking; still ask for commands',
        plan: 'read-only: no edits or commands',
        bypass: 'ask only for destructive commands (careful)',
        dangerous: 'never ask, not even for rm -rf or files outside the project',
      };
      return MODES.map((m) => ({ value: m, hint: `${m === app.permissions.mode ? 'current · ' : ''}${hints[m]}` }));
    },
  },
  {
    name: 'think',
    description: 'reasoning: on | auto | off | low | medium | high (auto low|medium|high: the most it may think); show | hide its text',
    argHint: '[on|auto|off|low|medium|high|show|hide]',
    async run(app, arg, save) {
      const { agent } = app;
      if (arg === 'show' || arg === 'hide') {
        app.config.showThinking = arg === 'show';
        await saveGlobalSetting('showThinking', app.config.showThinking); // survives the restart too
        return {
          output: `${app.config.showThinking ? 'Thinking is shown while the model works (folded afterwards; ctrl+o expands).' : 'Thinking is hidden (only the status line shows it is thinking; ctrl+o still shows it in full).'} Saved as the default.`,
        };
      }
      // "auto high" (auto, at most high), "low" / "on low" (always low), "on", "auto", "off" or nothing (toggle).
      const words = arg.toLowerCase().split(/\s+/).filter(Boolean);
      const switchTo = words.find((w) => w === 'on' || w === 'off' || w === 'auto');
      const level = words.find((w) => THINKING_LEVELS.includes(w as ThinkingLevel)) as ThinkingLevel | undefined;
      if (words.length > (switchTo ? 1 : 0) + (level ? 1 : 0) || (switchTo === 'off' && level)) {
        return { output: 'Usage: /think [on|auto|off] [low|medium|high] · /think show|hide' };
      }
      if (switchTo === 'off') agent.thinking = false; // turning it off works on any model, reasoning or not
      else {
        if (!agent.model.reasoning) return { output: `${agent.model.id} has no reasoning mode.` };
        if (level) agent.thinkingLevel = level;
        if (switchTo || level) {
          agent.thinking = true;
          agent.thinkingAuto = switchTo === 'auto';
        } else agent.thinking = !agent.thinking;
      }
      if (save) {
        await saveGlobalSetting('thinking', agent.thinking); // new sessions start in this mode too
        if (agent.thinking) {
          await saveGlobalSetting('thinkingAuto', agent.thinkingAuto);
          await saveGlobalSetting('thinkingLevel', agent.thinkingLevel);
        }
      }
      if (!agent.thinking) return { output: `Thinking off — faster, best for simple edits${save ? ' — saved as the default for new sessions.' : ''}` };
      return {
        output: agent.thinkingAuto
          ? `Thinking auto, at most ${agent.thinkingLevel} — each prompt gets what it needs: none for questions and confirmations, more for real work`
          : `Thinking on (${agent.thinkingLevel}) — slower, more accurate`,
      };
    },
    async suggest(app) {
      const { thinking: on, thinkingLevel: level, thinkingAuto: auto } = app.agent;
      const hints: Record<ThinkingLevel, string> = { low: 'quick reasoning', medium: 'balanced (default)', high: 'deepest, slowest' };
      return [
        { value: 'on', hint: `${on && !auto ? 'current · ' : ''}reasoning at ${level}` },
        ...THINKING_LEVELS.map((l) => ({ value: `auto ${l}`, hint: `${on && auto && l === level ? 'current · ' : ''}per prompt, at most ${l}` })),
        { value: 'off', hint: `${on ? '' : 'current · '}faster, best for simple edits` },
        ...THINKING_LEVELS.map((l) => ({ value: l, hint: `${on && !auto && l === level ? 'current · ' : ''}always ${l}: ${hints[l]}` })),
        { value: 'show', hint: `${app.config.showThinking ? 'current · ' : ''}show thinking text` },
        { value: 'hide', hint: `${app.config.showThinking ? '' : 'current · '}hide thinking text` },
      ];
    },
  },
  {
    name: 'system-prompt',
    description: `which system prompt: on | off | user (your own: ${USER_SYSTEM_PROMPT}); bare shows the mode`,
    argHint: '[on|off|user]',
    async run(app, arg) {
      const modes = SYSTEM_PROMPT_MODES as readonly string[];
      if (arg && !modes.includes(arg)) return { output: `Usage: /system-prompt [on|off|user]` };
      if (!arg) {
        const current = app.config.builtinPrompt;
        return {
          choose: {
            title: 'System prompt (select to switch; esc keeps it)',
            options: (['on', 'off', 'user'] as SystemPromptMode[]).map((m) => ({ label: `${current === m ? '●' : '○'} ${m}`, hint: m === 'on' ? "tessera's built-in prompt" : m === 'off' ? 'only the environment data' : `your own file: ${USER_SYSTEM_PROMPT}` })),
            select: async (i) => {
              const next = (['on', 'off', 'user'] as SystemPromptMode[])[i]!;
              app.config.builtinPrompt = next;
              await saveGlobalSetting('builtinPrompt', next);
              await app.reloadInstructions();
              const exists = await readFile(USER_SYSTEM_PROMPT, 'utf8').then(() => true, () => false);
              const line = next === 'user'
                ? exists ? `System prompt: your own file (${USER_SYSTEM_PROMPT}), sent as the whole system prompt.` : `System prompt: "user" set, but ${USER_SYSTEM_PROMPT} does not exist yet — the built-in prompt stays until you create it.`
                : next === 'on' ? 'System prompt: the built-in one (persona and working rules, plus TESSERA.md/AGENTS.md/CLAUDE.md). Saved as the default.' : 'System prompt: off — no built-in rules and no instruction files; only environment data. Saved as the default.';
              return { output: `${line} Applies from your next message.`, choose: (await runCommand(app, '/system-prompt')).choose };
            },
          },
        };
      }
      const next: SystemPromptMode = arg as SystemPromptMode;
      app.config.builtinPrompt = next;
      await saveGlobalSetting('builtinPrompt', next);
      await app.reloadInstructions(); // applies from the next request
      const exists = await readFile(USER_SYSTEM_PROMPT, 'utf8').then(() => true, () => false);
      if (next === 'user') {
        return {
          output: exists
            ? `System prompt: your own file (${USER_SYSTEM_PROMPT}), sent as the whole system prompt. Applies from your next message.`
            : `System prompt: "user" set, but ${USER_SYSTEM_PROMPT} does not exist yet — the built-in prompt stays until you create it (any editor; it is sent verbatim).`,
        };
      }
      return {
        output:
          next === 'on'
            ? 'System prompt: the built-in one (persona and working rules, plus TESSERA.md/AGENTS.md/CLAUDE.md). Applies from your next message. Saved as the default.'
            : 'System prompt: off — no built-in rules and no TESSERA.md/AGENTS.md/CLAUDE.md; only environment data (working dir, model, git, project files) goes in the system slot. Applies from your next message. Saved as the default.',
      };
    },
    async suggest(app) {
      const current = app.config.builtinPrompt;
      return [
        { value: 'on', hint: `${current === 'on' ? 'current · ' : ''}tessera's built-in prompt` },
        { value: 'off', hint: `${current === 'off' ? 'current · ' : ''}only environment data` },
        { value: 'user', hint: `${current === 'user' ? 'current · ' : ''}your own file: ${USER_SYSTEM_PROMPT}` },
      ];
    },
  },
  {
    name: 'memo',
    description: 'session memories that ride every prompt: /memo <text> saves; bare lists and removes in the picker',
    argHint: '[<text>]',
    async run(app, arg) {
      const list = () => app.memos().map((m, i) => `  ${i + 1}. ${m.replace(/\n/g, ' ')}`);
      const removal = /^remove\s+(\d+)$/i.exec(arg.trim());
      if (removal) {
        await app.removeMemo(Number(removal[1]) - 1);
        const left = app.memos();
        return { output: left.length ? `Removed. ${left.length} left:\n${list().join('\n')}` : 'Removed. No memos left.' };
      }
      const memos = app.memos();
      if (!arg.trim()) {
        if (!memos.length) return { output: 'No memos in this session yet. Save one: /memo <text>' };
        return {
          output: `Session memories (${memos.length}):\n${list().join('\n')}`,
          choose: {
            title: 'Memories (select removes it; esc when done)',
            options: memos.map((m, i) => ({ label: `Remove ${i + 1}: ${m.replace(/\n/g, ' ').slice(0, 70)}` })),
            async select(i) {
              await app.removeMemo(i);
              const left = app.memos();
              return { output: left.length ? `Removed. ${left.length} left:\n${list().join('\n')}` : 'Removed. No memos left.', choose: (await runCommand(app, '/memo')).choose };
            },
          },
        };
      }
      await app.addMemo(arg.trim());
      return { output: `Memorized for this session (rides every prompt):\n  ${app.memos().length}. ${arg.trim().replace(/\n/g, ' ')}` };
    },
  },
  {
    name: 'login',
    description: 'sign in with a subscription (OAuth): /login picks the provider, then the browser',
    argHint: '[provider]',
    async run(app, arg) {
      const id = arg.trim();
      const flow = oauthFlow(id);
      if (!flow) return { output: `No subscription sign-in for ${id || '(nothing given)'}. Available: ${OAUTH_FLOWS.map((f) => f.id).join(', ')} — or /auth <provider> <key>.` };
      let result: { key?: string; oauth?: import('./oauth.js').OAuthTokens };
      try {
        result = await loginFlow(flow);
      } catch (e) {
        return { output: `Sign-in failed: ${(e as Error).message}` };
      }
      const providers = { ...app.config.providers };
      if (result.key) providers[id] = { ...providers[id], apiKey: result.key };
      else if (result.oauth) providers[id] = { ...providers[id], oauth: result.oauth };
      await saveGlobalSetting('providers', providers);
      app.config.providers = providers;
      setProviderSettings(providers);
      app.invalidateModels();
      // ChatGPT plans serve their own model slugs: ask the backend, register them here and in config so the
      // picker (and later sessions) see what the plan actually allows.
      if (id === 'openai' && result.oauth) {
        const slugs = await fetchCodexModels(result.oauth);
        if (slugs?.length) {
          for (const slug of slugs) {
            const mid = `openai/${slug}`;
            if (!app.catalog.some((m) => m.id === mid)) {
              app.catalog.push({ id: mid, name: slug, format: 'responses', context: 400_000, output: 128_000, reasoning: true, images: true, provider: 'openai', cost: { input: 0, output: 0, cacheRead: 0 } });
            }
          }
          const withModels = { ...providers, openai: { ...providers.openai, models: Object.fromEntries(slugs.map((sl) => [sl, {}])) } };
          await saveGlobalSetting('providers', withModels);
          app.config.providers = withModels;
          setProviderSettings(withModels);
        }
      }
      const noAccount =
        id === 'openai' && result.oauth && !result.oauth.accountId
          ? ' ⚠ The sign-in returned no ChatGPT account id — calls to the Codex backend may fail with 401 until it is there. If they do: /logout openai, then /login openai.'
          : '';
      const saved = (result.key ? `Saved the ${flow.name} key to ~/.tessera-code/config.json.` : `Signed in with ${flow.name}. ${oauthStatus(id) ?? ''}`.trim()) + noAccount;
      const pick = await providerModelChoose(app, id);
      return { output: saved, ...(pick?.choose ? { choose: pick.choose } : {}) };
    },
    async suggest() {
      return OAUTH_FLOWS.map((f) => ({ value: f.id, hint: `${f.name}${providerKey(f.id) ? ' · connected' : ''}` }));
    },
  },
  {
    name: 'forget',
    description: 'remove a saved key or subscription: bare picks the provider; /forget <provider> forgets it',
    argHint: '[provider]',
    async run(app, arg) {
      const id = arg.trim();
      const saved = Object.entries(app.config.providers).filter(([, v]) => v.apiKey || v.oauth).map(([k]) => k);
      if (!id) {
        if (!saved.length) return { output: 'Nothing saved yet. /auth or /login stores keys and subscriptions.' };
        return {
          choose: {
            title: 'Forget saved credentials (esc keeps them)',
            options: saved.map((pid) => ({ label: pid, hint: providerDef(pid)?.name ?? pid })),
            async select(i) {
              const pid = saved[i]!;
              const had = await forgetProvider(app.config, pid);
              app.invalidateModels();
              return { output: had ? `Removed the saved credentials for ${pid}. It is usable again once you /auth or /login it.` : `Nothing saved for ${pid}.` };
            },
          },
        };
      }
      const had = await forgetProvider(app.config, id);
      if (!had) return { output: `Nothing saved for ${id}.` };
      app.invalidateModels();
      return { output: `Removed the saved credentials for ${id}. It is usable again once you /auth or /login it.` };
    },
    async suggest(app) {
      return Object.entries(app.config.providers)
        .filter(([, v]) => v.apiKey || v.oauth)
        .map(([id]) => ({ value: id, hint: providerDef(id)?.name ?? id }));
    },
  },
  {
    name: 'update',
    description: 'update tessera-code: latest release, or a specific version — then this session reopens in it',
    argHint: '[version]',
    async run(app, arg) {
      const want = arg.trim();
      if (want && !/^v?\d+\.\d+\.\d+$/.test(want)) return { output: `Usage: /update or /update <version> — e.g. /update ${VERSION}.` };
      if (app.isBusy?.()) return { output: 'A task is running — wait for it to finish (esc interrupts it), then run /update again.' };
      const lines: string[] = [];
      let installed = false;
      try {
        const code = await runUpdate(VERSION, { target: want || undefined }, {
          write: (t) => lines.push(t.replace(/\n+$/, '')),
          onInstalled: () => { installed = true; },
        });
        const output = lines.join('\n');
        return code === 0 && installed ? { output, restart: true } : { output };
      } catch (e) {
        return { output: [`Update failed: ${(e as Error).message}`, lines.join('\n')].filter(Boolean).join('\n') };
      }
    },
  },
  {
    name: 'sync',
    description: 'your AI Chat account: settings travel between machines — bare picks: sign in, push, pull, sign out',
    async run(app, arg) {
      const [sub = '', extra = ''] = arg.trim().split(/\s+/);
      const a = app.config.account;
      if (!sub) {
        const status = accountStatus(a);
        const output = status
          ? `Signed in: ${status}\nTravels with the account: ${SYNC_KEYS.join(', ')} — plus everything secret (keys, providers, mcp, account tokens), encrypted with your passphrase\nNever synced: hooks (they run commands on this machine).`
          : [
              'Not signed in. Signing in binds your settings to your AI Chat account.',
              'Without it everything works exactly as now — local config.json only.',
            ].join('\n');
        return {
          output,
          choose: {
            title: 'Account sync',
            options: [
              { label: 'Sign in…', hint: a?.server ?? 'browser sign-in; the server is saved' },
              { label: 'Sign in to a specific server…', hint: 'type the URL after sync login' },
              ...(status ? [
                { label: 'Push settings to the account', hint: `${Object.keys(pickSyncable(app.config)).length} settings; secrets encrypted` },
                { label: 'Pull settings from the account', hint: 'the server\'s settings replace yours (a backup is kept)' },
                { label: 'Sign out on this machine', hint: 'the settings stay on the server' },
              ] : []),
            ],
            async select(i) {
              if (i === 0) return runCommand(app, '/sync login');
              if (i === 1) return { input: 'sync login ', output: `Type the server URL after "sync login" and press enter (default: ${DEFAULT_ACCOUNT_SERVER}).` };
              return runCommand(app, `/sync ${['', '', 'push', 'pull', 'logout'][i]}`);
            },
          },
        };
      }
      if (sub === 'login') {
        const server = normalizeServer(extra || a?.server || DEFAULT_ACCOUNT_SERVER);
        if (!/^https?:\/\//.test(server)) return { output: 'The server needs http(s):// — e.g. /sync login https://your-domain.' };
        try {
          const account = await loginAccount(server);
          await saveAccount(app.config, account);
          return {
            output: `Signed in as ${account.user?.email ?? account.user?.name ?? account.server} (${account.server}).\nThen: /sync push sends these settings · /sync pull takes the server's.`,
          };
        } catch (e) {
          return {
            output: `Sign-in failed: ${(e as Error).message}\nOne-time setup if Google showed redirect_uri_mismatch: add http://127.0.0.1:${ACCOUNT_PORT}/callback as a redirect URI of the OAuth client, then /sync login again.`,
          };
        }
      }
      if (sub === 'logout') {
        const had = await forgetAccount(app.config);
        return { output: had ? 'Signed out on this machine. The settings stay on the server.' : 'Not signed in.' };
      }
      if (sub !== 'push' && sub !== 'pull') return { output: 'Usage: /sync (bare opens the picker) · /sync login <server> · /sync push | pull | logout' };
      if (!a?.accessToken) return { output: 'Not signed in — run /sync login first.' };
      // A session close to expiry renews first (same silent policy as provider tokens).
      const acc = accountRefreshDue(a) ? (await refreshAccount(a)) ?? a : a;
      if (accountRefreshDue(acc)) return { output: 'The session could not be renewed — run /sync login again.' };
      /** The masked passphrase box: the output line explains, the box collects, `run` continues the operation. */
      const secretBox = (output: string, title: string, run: (secret: string) => Promise<CommandResult>): CommandResult => ({
        output,
        keyPrompt: { title, run },
      });
      if (sub === 'push') {
        const finish = async (secrets?: unknown): Promise<CommandResult> => {
          try {
            await pushSettings(acc, app.config, { secrets });
          } catch (e) {
            return { output: (e as Error).message };
          }
          acc.syncedAt = Date.now();
          await saveAccount(app.config, acc);
          const where = secretsIn(app.config)
            ? ' — providers, mcp and the account travel encrypted with your passphrase; hooks stay local'
            : ' — hooks and account tokens stay local';
          return { output: `Pushed ${Object.keys(pickSyncable(app.config)).length} settings to ${acc.server}${where}.` };
        };
        if (!secretsIn(app.config)) return finish();
        return secretBox('Providers and mcp tokens are encrypted before they leave this machine.', 'Sync passphrase (8+ characters)', async (passphrase) => {
          if (passphrase.length < 8) return { output: 'Use at least 8 characters for the sync passphrase.' };
          return finish(packSecrets(app.config, passphrase));
        });
      }
      let incoming: Record<string, unknown>;
      try {
        incoming = await pullSettings(acc);
      } catch (e) {
        return { output: (e as Error).message };
      }
      const backup = await backupConfig();
      const changed = applySyncable(app.config, incoming);
      for (const k of changed) await saveGlobalSetting(k, (app.config as unknown as Record<string, unknown>)[k]);
      let warn = '';
      const done = async (applied: string[]): Promise<CommandResult> => {
        acc.syncedAt = Date.now();
        await saveAccount(app.config, acc);
        const note = applied.length
          ? `Changed: ${applied.join(', ')}${backup ? ` · backup: ${backup}` : ''}\nNew sessions pick these up; the current one keeps its model until /model.`
          : `Nothing to change${backup ? ` · backup: ${backup}` : ''}.`;
        return { output: `Pulled settings from ${acc.server}. ${note}${warn}` };
      };
      const blob = incoming.secrets;
      if (typeof blob === 'object' && blob !== null) {
        return secretBox('The server sent encrypted secrets.', 'Sync passphrase', async (passphrase) => {
          const applied = [...changed];
          try {
            const unpacked = unpackSecrets(blob, passphrase);
            if (unpacked.apiKey) {
              await saveApiKey(unpacked.apiKey);
              app.setApiKey(unpacked.apiKey, '~/.tessera-code/config.json');
              applied.push('apiKey');
            }
            for (const k of ['providers', 'mcpServers', 'account'] as const) {
              const v = unpacked[k];
              if (v && JSON.stringify(app.config[k]) !== JSON.stringify(v)) {
                app.config[k] = v as never;
                await saveGlobalSetting(k, v);
                applied.push(k);
              }
            }
          } catch {
            warn = ' Encrypted secrets were not applied — the passphrase is wrong or the data was damaged.';
          }
          if (applied.includes('providers') || applied.includes('mcpServers')) {
            // The registry and the cached model clients still hold the old keys and oauth tokens.
            setProviderSettings(app.config.providers);
            app.invalidateModels();
          }
          return done(applied);
        });
      }
      return done(changed);
    },
  },
  {
    name: 'context',
    description: 'show context window usage',
    async run(app) {
      const { contextTokens, model, contextLimit, messages } = app.agent;
      return {
        output: `${formatTokens(contextTokens)} / ${formatTokens(contextLimit)} tokens (${pct(contextTokens, contextLimit)}) · ${messages.length} messages · auto-compacts at the limit (model window ${formatTokens(model.context)})`,
      };
    },
  },
  {
    name: 'stats',
    description: 'compaction quality: reads the model needed right after each compaction',
    async run() {
      const entries: Array<{ at: string; sessionId: string; reads: number }> = [];
      try {
        for (const line of (await readFile(join(HOME_DIR, 'compaction-log.jsonl'), 'utf8')).split('\n')) {
          try {
            const e = JSON.parse(line) as { at?: string; sessionId?: string; reads?: unknown };
            if (typeof e.reads === 'number' && typeof e.at === 'string' && typeof e.sessionId === 'string') entries.push(e as { at: string; sessionId: string; reads: number });
          } catch {
            // skip broken lines
          }
        }
      } catch {
        return { output: 'No compactions logged yet.' };
      }
      if (!entries.length) return { output: 'No compactions logged yet.' };
      const reads = entries.map((e) => e.reads).sort((a, b) => a - b);
      const counts: number[] = [...new Set(reads)];
      const dist = counts.map((n) => `${n}×${reads.filter((x) => x === n).length}`).join(', ');
      const avg = reads.reduce((a, b) => a + b, 0) / reads.length;
      const mid = Math.floor(reads.length / 2);
      const median = reads.length % 2 ? reads[mid]! : (reads[mid - 1]! + reads[mid]!) / 2;
      const fmt = (n: number) => (n % 1 ? n.toFixed(1) : String(n));
      const recent = [...entries].sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime()).slice(0, 5)
        .map((e) => `${ago(e.at)} · ${e.sessionId.slice(0, 8)} · ${e.reads} reads`);
      const sessions = new Set(entries.map((e) => e.sessionId)).size;
      return {
        output: [
          `${entries.length} compaction${entries.length > 1 ? 's' : ''} logged across ${sessions} session${sessions > 1 ? 's' : ''}`,
          `reads after compaction: ${dist}`,
          `average ${avg.toFixed(1)} · median ${fmt(median)}`,
          ...recent,
        ].join('\n'),
      };
    },
  },
  {
    name: 'resume',
    description: 'continue an earlier session of this directory',
    argHint: '[id or title]',
    async run(app, arg) {
      const list = (await SessionStore.list(app.ctx.cwd)).filter((x) => x.id !== app.agent.sessionId);
      const pick = (x: typeof list[number]) => ({ label: oneLine(x.title, 60), hint: `${ago(x.updatedAt)} · ${x.messages} msgs${x.model ? ` · ${x.model}` : ''} · ${x.id.slice(0, 8)}` });
      const open = async (id: string): Promise<CommandResult> => {
        await app.switchSession(id);
        return { reload: true, output: `Resumed ${app.title ? `"${app.title}"` : id.slice(0, 8)} (${app.agent.messages.length} messages).` };
      };
      if (arg) {
        const hit = list.find((x) => x.id.startsWith(arg));
        if (hit) return open(hit.id);
        const byTitle = list.filter((x) => x.title.toLowerCase().includes(arg.toLowerCase()));
        if (byTitle.length === 1) return open(byTitle[0]!.id);
        if (byTitle.length > 1) {
          return { choose: { title: `Resume a session matching "${arg}"`, options: byTitle.map(pick), select: (i) => open(byTitle[i]!.id) } };
        }
        return { output: `No session matching "${arg}" — Run /resume to pick one.` };
      }
      if (!list.length) return { output: 'No other sessions in this directory.' };
      return {
        choose: { title: 'Resume a session', options: list.map(pick), select: (i) => open(list[i]!.id) },
      };
    },
    async suggest(app) {
      return (await SessionStore.list(app.ctx.cwd))
        .filter((x) => x.id !== app.agent.sessionId)
        .map((x) => ({ value: x.id.slice(0, 8), hint: `${oneLine(x.title, 40)} · ${ago(x.updatedAt)} · ${x.messages} msgs` }));
    },
  },
  {
    name: 'sessions',
    description: 'sessions of this directory: bare lists them; open or delete one in the picker',
    async run(app, arg) {
      const pruned = await app.pruneSessions(); // apply the retention window first, so the list is the truth
      const list = (await SessionStore.list(app.ctx.cwd)).slice(0, 15);
      const removal = /^remove\s+(\d+)$/i.exec(arg.trim());
      if (removal) {
        const i = Number(removal[1]) - 1;
        const target = list[i];
        if (!target) return { output: `No session ${removal[1]}. Run /sessions and pick "Delete"` };
        if (target.id === app.agent.sessionId) return { output: 'That is the session you are in; it cannot be removed. (/new starts a fresh one.)' };
        await SessionStore.remove(app.ctx.cwd, target.id);
        return { output: `Removed ${target.id.slice(0, 8)}${target.title ? ` "${target.title}"` : ''} (${target.messages} msgs).` };
      }
      const lines = list.map((s, i) => `${s.id === app.agent.sessionId ? '●' : ' '}${String(i + 1).padStart(2)}. ${s.id.slice(0, 8)}  ${ago(s.updatedAt).padEnd(9)} ${String(s.messages).padStart(4)} msgs  ${s.title}`);
      const output = [
        pruned.length ? `Deleted ${pruned.length} session(s) past the retention window ("sessionRetentionDays" in config; 0 keeps everything).` : '',
        lines.join('\n') || 'No sessions.',
      ].filter(Boolean).join('\n');
      if (!list.length) return { output };
      return {
        output,
        choose: {
          title: 'Sessions of this directory',
          options: [
            ...list.map((s) => ({ label: `Open ${s.id.slice(0, 8)}${s.title ? ` — ${s.title}` : ''}`, hint: `${ago(s.updatedAt)} · ${s.messages} msgs${s.id === app.agent.sessionId ? ' · current' : ''}` })),
            ...list.filter((s) => s.id !== app.agent.sessionId).map((s) => ({ label: `Delete ${s.id.slice(0, 8)}${s.title ? ` — ${s.title}` : ''}`, hint: 'removes its file (and snapshots) from this machine' })),
          ],
          async select(i) {
            if (i < list.length) return runCommand(app, `/resume ${list[i]!.id}`);
            const target = list.filter((s) => s.id !== app.agent.sessionId)[i - list.length]!;
            await SessionStore.remove(app.ctx.cwd, target.id);
            return { output: `Removed ${target.id.slice(0, 8)}${target.title ? ` "${target.title}"` : ''} (${target.messages} msgs).`, choose: (await runCommand(app, '/sessions')).choose };
          },
        },
      };
    },
  },
  {
    name: 'rename',
    description: 'set the session title',
    argHint: '<title>',
    async run(app, arg) {
      if (!arg) return { output: `Title: ${app.title ?? '(none yet)'}. Usage: /rename <title>` };
      await app.rename(arg.slice(0, 80));
      return { output: `Session renamed to "${arg.slice(0, 80)}".` };
    },
  },
  {
    name: 'fork',
    description: 'copy this session and continue in the copy',
    async run(app) {
      if (!app.agent.messages.length) return { output: 'Nothing to fork yet.' };
      const original = app.agent.sessionId;
      const id = await app.fork();
      return { output: `Forked into ${id.slice(0, 8)}. The original stays as it was: /resume ${original.slice(0, 8)}` };
    },
  },
  {
    name: 'undo',
    description: 'undo the last turn: its file changes and messages',
    async run(app) {
      const cp = app.checkpoints.list.at(-1);
      if (!cp) return { output: 'Nothing to undo in this session.' };
      return rewindTo(app, cp.turn, 'both');
    },
  },
  {
    name: 'rewind',
    description: 'go back to before an earlier prompt (code and/or conversation)',
    async run(app) {
      const list = [...app.checkpoints.list].reverse();
      if (!list.length) return { output: 'Nothing to rewind in this session.' };
      return {
        choose: {
          title: 'Rewind to before…',
          options: list.map((c) => ({
            label: oneLine(c.prompt, 60),
            hint: `${ago(c.at)}${c.files.length ? ` · ${c.files.length} file${c.files.length > 1 ? 's' : ''}` : ''}${app.checkpoints.reachable(c, app.agent.messages) ? '' : ' · files only'}`,
          })),
          select: async (i) => {
            const cp = list[i]!;
            return {
              choose: {
                title: `Rewind to before "${oneLine(cp.prompt, 40)}"`,
                options: REWIND_MODES.map((m) => ({ label: m.label, hint: m.hint })),
                select: (j) => rewindTo(app, cp.turn, REWIND_MODES[j]!.mode),
              },
            };
          },
        },
      };
    },
  },
  {
    name: 'diff',
    description: 'show the file changes made in this session',
    async run(app) {
      const all = await app.checkpoints.diff();
      if (!all) return { output: 'No file changes in this session (changes made with bash are not tracked).' };
      const diffs = all.split(/\n\n(?=\S)/).map((block) => {
        const [head, ...rest] = block.split('\n');
        return { path: head!, diff: rest.join('\n') };
      });
      return { diffs, output: `${diffs.length} file${diffs.length > 1 ? 's' : ''} changed in this session.` };
    },
  },
  {
    name: 'permissions',
    description: 'show and remove "always allow" rules',
    async run(app) {
      const project = await userProjectAllow(app.ctx.cwd);
      const session = app.permissions.sessionAllowed;
      const fromConfig = app.config.allow.filter((r) => !project.includes(r));
      const rules = [
        ...session.map((rule) => ({ rule, source: 'this session', removable: true })),
        ...project.map((rule) => ({ rule, source: 'always (this project)', removable: true })),
        ...fromConfig.map((rule) => ({ rule, source: 'config file', removable: false })),
      ];
      if (!rules.length) return { output: `No allow rules. Permission mode: ${app.permissions.mode}.` };
      return {
        choose: {
          title: 'Allow rules (select one to remove it)',
          options: rules.map((r) => ({ label: r.rule, hint: r.source + (r.removable ? '' : ' · edit the config file to remove') })),
          async select(i) {
            const r = rules[i]!;
            if (!r.removable) return { output: `${r.rule} comes from a config file (~/.tessera-code/config.json or .tessera/settings.json); edit it there.` };
            app.permissions.forget(r.rule);
            await removeProjectAllowRule(app.ctx.cwd, r.rule);
            app.config.allow = app.config.allow.filter((x) => x !== r.rule);
            return { output: `Removed ${r.rule}. The agent will ask again.` };
          },
        },
      };
    },
  },
  {
    name: 'copy',
    description: 'copy the last response or one of its code blocks',
    argHint: '[n]',
    async run(app, arg) {
      const answer = lastAnswer(app.agent.messages);
      if (!answer) return { output: 'No response to copy yet.' };
      const targets = copyTargets(answer);
      const copy = async (i: number): Promise<CommandResult> => {
        const t = targets[i];
        if (!t) return { output: `No block ${i}. Run /copy to pick.` };
        const via = await copyToClipboard(t.text);
        return { copied: Boolean(via), output: via ? `Copied ${t.label.toLowerCase()} (${t.hint.split(' · ')[0]}) via ${via}.` : 'Could not reach the clipboard (no pbcopy/wl-copy/xclip and no terminal support).' };
      };
      if (arg) return copy(Number(arg));
      if (targets.length === 1) return copy(0);
      return { choose: { title: 'Copy', options: targets.map((t) => ({ label: t.label, hint: t.hint })), select: copy } };
    },
    async suggest(app) {
      const answer = lastAnswer(app.agent.messages);
      return answer ? copyTargets(answer).map((t, i) => ({ value: String(i), hint: `${t.label} · ${t.hint}` })) : [];
    },
  },
  {
    name: 'doctor',
    description: 'check API key, network, models and the environment',
    async run(app) {
      return { output: formatChecks(await runDoctor(app)) };
    },
  },
  {
    name: 'mcp',
    description: 'MCP servers: bare lists them and toggles (checkbox); /mcp <server> toggles one; reload is in the picker',
    argHint: '[server]',
    async run(app, arg) {
      const servers: Record<string, McpServerConfig> = { ...(app.config.mcpServersAll ?? {}), ...app.config.mcpServers };
      const names = Object.keys(servers);
      if (!names.length) return { output: 'No MCP servers configured. Add "mcpServers" to .tessera/settings.json or ~/.tessera-code/config.json.' };
      const [verb = '', rest = ''] = arg.trim().toLowerCase().split(/\s+/);
      if (verb === 'on' || verb === 'off') {
        // Muscle-memory compat: /mcp on|off [server] — the picker is the primary interface.
        if (rest && !names.includes(rest)) return { output: `No MCP server "${rest}". Configured: ${names.join(', ')}` };
        return mcpSwitch(app, rest ? [rest] : names, verb === 'on');
      }
      if (verb === 'reload') {
        const st = await app.reloadMcp();
        return { output: `Reloaded MCP servers: ${st.filter((s) => s.ok).length}/${st.length} connected.\n${st.map((s) => (s.ok ? `● ${s.name}: ${s.tools.length} tools` : `✗ ${s.name}: ${s.error}`)).join('\n')}` };
      }
      if (verb && verb !== 'list' && !names.includes(verb)) return { output: `No MCP server "${verb}". Configured: ${names.join(', ')}` };
      if (verb) return mcpSwitch(app, [verb], servers[verb]!.enabled === false);
      const status = (await app.mcpReady, app.mcpStatus);
      const output = mcpLines(app, status, servers);
      return {
        output,
        choose: {
          title: 'MCP servers (select toggles it; esc when done)',
          options: [
            { label: '↻ Reload all', hint: 're-read the config files and reconnect' },
            ...names.map((name) => {
              const live = status.find((s) => s.name === name);
              const off = servers[name]!.enabled === false;
              return { label: `${off ? '○' : live?.ok ? '●' : '◌'} ${name}`, hint: off ? 'off — turn on' : live ? (live.ok ? `${live.tools.length} tools — turn off` : live.error) : 'connecting…' };
            }),
          ],
          async select(i) {
            if (i === 0) {
              const st = await app.reloadMcp();
              const again = await runCommand(app, '/mcp');
              return { output: `Reloaded MCP servers: ${st.filter((s) => s.ok).length}/${st.length} connected.\n${st.map((s) => (s.ok ? `● ${s.name}: ${s.tools.length} tools` : `✗ ${s.name}: ${s.error}`)).join('\n')}`, choose: again.choose };
            }
            const name = names[i - 1]!;
            const turningOn = servers[name]!.enabled === false;
            const r = await mcpSwitch(app, [name], turningOn);
            const again = await runCommand(app, '/mcp');
            return { ...r, choose: again.choose };
          },
        },
      };
    },
    async suggest(app) {
      return [
        ...Object.keys({ ...(app.config.mcpServersAll ?? {}), ...app.config.mcpServers }).map((name) => ({ value: name, hint: 'toggle on/off' })),
      ];
    },
  },
  {
    name: 'init',
    description: 'create a TESSERA.md with project guidance',
    async run() {
      return { prompt: INIT_PROMPT };
    },
  },
  {
    name: 'exit',
    description: 'quit',
    async run() {
      return { exit: true };
    },
  },
];

/** Parses optional `---\ndescription: ...\n---` frontmatter. */
function parseCommandFile(name: string, raw: string): SlashCommand {
  let body = raw;
  let description = 'custom command';
  const fm = /^---\n([\s\S]*?)\n---\n?/.exec(raw);
  if (fm) {
    body = raw.slice(fm[0].length);
    const d = /^description:\s*(.+)$/m.exec(fm[1]!);
    if (d) description = d[1]!.trim();
  }
  return {
    name,
    description,
    argHint: body.includes('$ARGUMENTS') ? '<args>' : undefined,
    async run(_app, arg) {
      return { prompt: body.includes('$ARGUMENTS') ? body.replaceAll('$ARGUMENTS', arg) : arg ? `${body}\n\n${arg}` : body };
    },
  };
}

/** The models of one provider (or of OpenCode Go) as a picker — registration leads straight into picking.
 *  Never throws: a catalogless stub or an odd app state must not break /auth or /login. */
async function providerModelChoose(app: App, provider: string): Promise<CommandResult | undefined> {
  try {
    // A local server chosen explicitly (/auth ollama) may not be in the config yet: probe its /models too.
    const models = (await pickableModels(app, provider)).filter((m) => (m.provider ?? OPENCODE_GO) === provider);
    if (!models.length || !app.agent.model) return undefined;
    return {
      choose: {
        title: `Models for ${provider === OPENCODE_GO ? 'OpenCode Go' : providerDef(provider)?.name ?? provider}`,
        options: models.map((m) => ({
          label: m.id,
          hint: `${m.id === app.agent.model.id ? 'current · ' : ''}${modelProviderName(m)} · ${modelIsZdr(m) ? '' : 'non-ZDR · '}ctx ${formatTokens(m.context)} · ${m.cost.input === 0 ? 'subscription' : `$${m.cost.input}/$${m.cost.output} per 1M`}${m.reasoning ? ' · thinking' : ''}`,
        })),
        select: async (i, save) => {
          const id = models[i]!.id;
          await app.setModel(id);
          if (save) await saveGlobalSetting('model', id);
          return { output: `Model set to ${id}${save ? ' — saved as the default for new sessions.' : ''}` };
        },
        canSave: true,
      },
    };
  } catch {
    return undefined;
  }
}

/** The provider name shown next to a model in the pickers (OpenCode Go for bare Go model ids). */
function modelProviderName(m: ModelInfo): string {
  if (!m.provider || m.provider === OPENCODE_GO) return 'OpenCode Go';
  return providerDef(m.provider)?.name ?? m.provider;
}

/**
 * Providers registered on this install: OpenCode Go once its key is set, providers with a key (config or env),
 * and local servers or custom endpoints that have a "providers" entry in the config. Providers that were never
 * registered, or were removed from the config, stay out so their models never show up in the pickers.
 */
function registeredProviderIds(app: App): Set<string> {
  const ids = new Set<string>();
  if (app.agent?.apiKey || app.apiKeySource) ids.add(OPENCODE_GO);
  const configured = app.config?.providers ?? {};
  for (const def of allProviderDefs()) {
    if (def.id === OPENCODE_GO) continue;
    const builtin = PROVIDERS.some((p) => p.id === def.id);
    if (providerKey(def.id) || (!builtin && Boolean(configured[def.id])) || (def.local && Boolean(configured[def.id]))) ids.add(def.id);
  }
  return ids;
}

/**
 * Models that can be picked now: only those of registered providers (and, for a local server chosen explicitly,
 * models its /models endpoint reports right now). A stale catalog entry of a removed provider is filtered out too.
 */
async function pickableModels(app: App, probeLocal?: string): Promise<ModelInfo[]> {
  const registered = registeredProviderIds(app);
  const localDefs = allProviderDefs().filter((p) => p.local && (registered.has(p.id) || p.id === probeLocal));
  const local = (await Promise.all(localDefs.map((p) => localModels(p.id)))).flat();
  const seen = new Set<string>();
  return [...usableModels(app.catalog ?? []), ...local].filter((m) => {
    const provider = m.provider ?? OPENCODE_GO;
    return (registered.has(provider) || provider === probeLocal) && isAllowedModel(m) && !seen.has(m.id) && seen.add(m.id);
  });
}

/** Runs a skill directly: its instructions (and the arguments) become the prompt. */
function skillCommand(skill: Skill): SlashCommand {
  return {
    name: skill.name,
    description: `skill: ${(skill.description || skill.source).replace(/\s+/g, ' ').slice(0, 80)}`,
    argHint: '[task]',
    async run(_app, arg) {
      return { prompt: `${await skillPrompt(skill, arg)}\n\nUse the skill above${arg ? ' for the arguments given' : ''}.` };
    },
  };
}

/** The commands directories on disk, rescanned at most every COMMAND_SCAN_TTL_MS: the completion menu and
 * runCommand call loadCommands often, and re-reading every .md each time is needless I/O. Only the file scan is
 * cached (keyed by cwd); built-ins and skills are merged fresh on every call, so a /skills reload is never stale. */
const commandScan = new Map<string, { at: number; cmds: SlashCommand[] }>();
const COMMAND_SCAN_TTL_MS = 2000;

async function scanCommandFiles(cwd: string): Promise<SlashCommand[]> {
  const hit = commandScan.get(cwd);
  if (hit && Date.now() - hit.at < COMMAND_SCAN_TTL_MS) return hit.cmds;
  const byName = new Map<string, SlashCommand>();
  for (const dir of [join(HOME_DIR, 'commands'), join(cwd, '.tessera', 'commands')]) {
    if (!existsSync(dir)) continue;
    for (const f of await readdir(dir)) {
      if (!f.endsWith('.md')) continue;
      const name = basename(f, '.md');
      if (BUILTIN_COMMANDS.some((c) => c.name === name)) continue; // built-ins cannot be shadowed
      byName.set(name, parseCommandFile(name, await readFile(join(dir, f), 'utf8')));
    }
  }
  const cmds = [...byName.values()];
  commandScan.set(cwd, { at: Date.now(), cmds });
  return cmds;
}

/**
 * Built-ins, then markdown commands from ~/.tessera-code/commands and .tessera/commands (project wins), then skills
 * as /<name>. Built-ins are never shadowed; a command beats a skill of the same name.
 */
export async function loadCommands(cwd: string, skills: Skill[] = []): Promise<SlashCommand[]> {
  const byName = new Map(BUILTIN_COMMANDS.map((c) => [c.name, c]));
  for (const c of await scanCommandFiles(cwd)) byName.set(c.name, c);
  for (const skill of skills) if (!byName.has(skill.name)) byName.set(skill.name, skillCommand(skill));
  return [...byName.values()];
}

/** Bare commands whose own no-argument behavior stays: /resume and /agents already open their own picker. */
const BARE_HAS_BEHAVIOR = new Set(['resume', 'agents', 'system-prompt', 'mcp', 'sync', 'sessions', 'memo', 'changelog', 'skills', 'rule', 'forget']); // bare runs its own picker/status
/** Commands whose picker select honors the ctrl+s "save as the default" flag. */
const SAVABLE = new Set(['model', 'think']);

export async function runCommand(app: App, line: string): Promise<CommandResult> {
  const [name = '', ...rest] = line.slice(1).split(/\s+/);
  const cmd = (await loadCommands(app.ctx.cwd, await app.listSkills())).find((c) => c.name === name);
  if (!cmd) return { output: `Unknown command /${name}. Try /help.` };
  const arg = rest.join(' ').trim();
  // "/mode" + enter opens the same selectbox tab completion shows (like /resume does), instead of just printing.
  if (!arg && cmd.argHint && cmd.suggest && !BARE_HAS_BEHAVIOR.has(name)) {
    const options = await cmd.suggest(app);
    if (options.length) {
      return {
        choose: {
          title: `/${name} ${cmd.argHint}`,
          options: options.map((o) => ({ label: o.value, hint: o.hint })),
          select: (i, save) => cmd.run(app, options[i]!.value, save),
          canSave: SAVABLE.has(name),
        },
      };
    }
  }
  return cmd.run(app, arg);
}
