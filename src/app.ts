import { randomUUID } from 'node:crypto';
import { appendFile, readFile } from 'node:fs/promises';
import { stderr } from 'node:process';
import { join } from 'node:path';
import type { ToolSet } from 'ai';
import { HOME_DIR, THINKING_LEVELS, addProjectAllowRule, loadConfig, projectTrust, resolveApiKey, saveGlobalSetting, trustProject, type Config, type ThinkingLevel } from './config.js';
import { loadCatalog, findModel, isAllowedModel, isZdr, modelIsZdr, type ModelInfo } from './providers/catalog.js';
import { isLocalModel, providerDef, providerKey, setProviderSettings, unknownProviderWarnings } from './providers/registry.js';
import { PermissionManager, type PermissionMode, type PromptFn } from './permissions.js';
import { Agent, recentFilesBudget } from './agent/agent.js';
import { MissingProviderKeyError, NonZdrModelError } from './providers/index.js';
import { closePool, warmUp } from './providers/net.js';
import { buildSystemPrompt } from './agent/prompt.js';
import { SessionStore, type Checkpoint, type SessionState } from './session/store.js';
import { Checkpoints, type RewindMode, type RewindResult } from './session/checkpoints.js';
import { generateTitle } from './agent/compact.js';
import type { AgentEvent, ImageInput } from './agent/agent.js';
import { runShell } from './tools/shell.js';
import { truncate } from './tools/context.js';
import { formatClock, formatTiming, formatUsage } from './ui/format.js';
import { fetchGoUsage, type GoUsage } from './cost/go.js';
import { skillTools } from './tools/skill.js';
import { SUBAGENT_ROLES, taskTool, type SubagentBlock, type SubagentProgress } from './tools/task.js';
import { discoverSkills, type Skill } from './skills.js';
import { refreshDueProviders } from './oauth.js';
import { accountRefreshDue, refreshAccount } from './account.js';
import { attachMentionedFiles } from './agent/attachments.js';
import { mediaKind, mediaKindPlural, modelSees } from './agent/media.js';
import { HookRunner } from './hooks.js';
import { connectMcp, ensurePlaywrightBrowser, type McpConnection, type McpServerStatus } from './mcp.js';
import type { ToolContext } from './tools/context.js';
import { fileTools } from './tools/files.js';
import { memoTools } from './tools/memo.js';
import { searchTools } from './tools/search.js';
import { shellTools } from './tools/shell.js';
import { webFetchTool } from './tools/webfetch.js';

export interface AppOptions {
  cwd: string;
  model?: string;
  /** Session id to resume, or true for the most recent session in cwd. */
  resume?: string | true;
  permissionMode?: PermissionMode;
  /** Overrides config.thinking for this run. */
  thinking?: boolean;
  prompt: PromptFn;
  onDiff?: (path: string, diff: string) => void;
  /** Asked once when project settings would run hooks/MCP servers or widen permissions. */
  confirmTrust?: (summary: string) => Promise<boolean>;
}

export interface App {
  agent: Agent;
  /** The current session's store; replaced on /resume, /fork and /clear. */
  readonly store: SessionStore;
  readonly checkpoints: Checkpoints;
  /** Session title (generated after the first turn, or set with /rename). */
  readonly title: string | undefined;
  ctx: ToolContext;
  permissions: PermissionManager;
  catalog: ModelInfo[];
  config: Config;
  /** Where the API key came from ('' while none is registered). */
  readonly apiKeySource: string;
  /** Uses a key registered with /auth from now on (the caller has stored it). */
  setApiKey(key: string, source: string): void;
  /** Re-reads instruction files (TESSERA.md, /prompt) and the skill list into the system prompt; applies from the next request. */
  reloadInstructions(): Promise<void>;
  /** Skills usable here: the project's own (if trusted), global ones and Claude's (~/.claude/skills). */
  listSkills(): Promise<Skill[]>;
  /** single: no subagents; subagents: the task tool, one at a time; multi: several subagents in parallel. */
  agentsMode(): AgentsMode;
  /** Switches the mode now and saves it ("subagents" / "multiAgent" in config.json). */
  setAgentsMode(mode: AgentsMode): Promise<void>;
  /** Set by the UI: what a running subagent is doing. */
  onTaskProgress?: (p: SubagentProgress) => void;
  /** Set by the UI: an uncollected subagent report finished while idle — the agent continues on its own. */
  onAutoTurn?: (prompt: string) => void;
  /** True while a turn runs — commands that need an idle session check this (/update refuses mid-turn). */
  isBusy?: () => boolean;
  /** 턴 엔진(팬아웃): onEvent로 모든 이벤트가 나가고 passive 리스너에도 흘러간다. */
  turn(prompt: string, signal?: AbortSignal, images?: ImageInput[], onEvent?: (ev: AgentEvent) => void): Promise<void>;
  /** 원격 제어: 실행 중 턴 중단 (TUI의 esc와 동일). 유휴면 no-op. */
  interruptTurn?: () => void;
  /** passive 이벤트 구독 — 해제 함수 반환 (원격 이벤트 기록/전파용) */
  onPassiveEvents?: (fn: (ev: AgentEvent) => void) => () => void;
  /** Set by /update after it installed a new version: the CLI hands the terminal to a fresh process that
   *  resumes this session (TUI only; the REPL prints a note and stays). */
  restart?: { sessionId?: string } | undefined;
  /** Drops the cached provider clients (after /login, /logout or a token refresh). */
  invalidateModels(): void;
  /** Switches the permission mode and makes it the default everywhere ("permissionMode" in config.json). */
  setPermissionMode(mode: PermissionMode): Promise<void>;
  mcpStatus: McpServerStatus[];
  /** Resolves once MCP servers have connected (or failed); their tools are available from then on. */
  readonly mcpReady: Promise<void>;
  /** Re-reads mcpServers from the config files and reconnects (/mcp reload); resolves with the new status. */
  reloadMcp(): Promise<McpServerStatus[]>;
  /** Fallback model ids in use, in order. */
  /** Startup problems worth showing (invalid hook matchers etc.). */
  warnings: string[];
  /** False when privileged project settings were ignored because the user did not trust them. */
  projectTrusted: boolean;
  /** Runs one user turn with undo checkpoints, persistence and title generation around the agent. */
  run(prompt: string, signal?: AbortSignal, images?: ImageInput[]): AsyncGenerator<AgentEvent>;
  /** Runs a command typed by the user ("!cmd"); its output is given to the model with the next prompt. */
  shell(command: string, signal?: AbortSignal): Promise<{ output: string; code: number | null }>;
  /** Persists model/thinking/mode/usage for resume. */
  saveState(): Promise<void>;
  /** Finished turns' timing summaries (⏱ …); restored on resume. */
  summaries(): Array<{ index: number; text: string }>;
  /** File diffs produced by turns; restored on resume. */
  diffs(): Array<{ index: number; path: string; diff: string }>;
  /** Per-session memory notes (/memo); injected into every prompt. */
  memos(): string[];
  addMemo(text: string): Promise<void>;
  removeMemo(index: number): Promise<void>;
  /** Deletes sessions untouched for `sessionRetentionDays` days (0 = never); returns the deleted ids. */
  pruneSessions(): Promise<string[]>;
  /** The OpenCode Go server's own usage (percent per window); undefined for other providers or when unreachable. */
  goUsage(): Promise<GoUsage | undefined>;
  /** Live tail of a background subagent (the panel viewer); undefined when the id is unknown. */
  subagentTail(id: string): SubagentBlock[] | undefined;
  setModel(id: string): Promise<void>;
  /** Continues another session of this directory, restoring its history and settings. */
  switchSession(id: string): Promise<void>;
  /** Copies the current session into a new one and continues there; returns the new id. */
  fork(): Promise<string>;
  rename(title: string): Promise<void>;
  rewind(cp: Checkpoint, mode: RewindMode): Promise<RewindResult>;
  /** Starts a new, empty session. */
  clear(): Promise<void>;
  close(): Promise<void>;
}

/** How long a turn waits for MCP servers that are still connecting (exa usually connects in ~0.6-0.75 s; measured
 *  750 ms for both built-ins). 800 ms covers the usual case; a slower server just joins from the next prompt. */
const MCP_TURN_WAIT_MS = 800;

/** The prompt an auto-turn runs with when a background subagent's report arrives (its text comes as context). */
const AUTO_TURN_PROMPT =
  'A background subagent finished. Its report was folded into this message — review it and continue the task you were doing.';

/** Appends the compaction-quality sample (reads in the turn right after a compaction) to
 *  ~/.tessera-code/compaction-log.jsonl, so the tail budget can be tuned from real sessions. Best effort. */
function logCompactionSample(sessionId: string, reads: number): void {
  const line = `${JSON.stringify({ at: new Date().toISOString(), sessionId, reads })}\n`;
  void appendFile(join(HOME_DIR, 'compaction-log.jsonl'), line, { mode: 0o600, flag: 'a' }).catch(() => {});
}

/** Shown when a model that may keep data is in use (startup, /model). */
export function nonZdrWarning(model: Pick<ModelInfo, 'id' | 'provider'>): string {
  const name = model.provider ? (providerDef(model.provider)?.name ?? model.provider) : 'OpenCode Go';
  return `${model.id} is not zero-data-retention: ${name} may keep prompts and code under its own terms. Avoid confidential data, or set "zdr": true for it in config.json if your account has a ZDR agreement.`;
}

export type AgentsMode = 'single' | 'subagents' | 'multi';
/** Subagents running at once in multi-agent mode. */
const MULTI_AGENT_PARALLEL = 4;

export const NO_API_KEY = 'No OpenCode Go API key registered. Run /auth <key> (or: tessera-code auth <key>).';

function stringify(v: unknown): string {
  return typeof v === 'string' ? v : JSON.stringify(v);
}

/** Wraps every tool with PreToolUse/PostToolUse hooks, and MCP tools with a permission check. */
export function guardTools(tools: ToolSet, hooks: HookRunner, permissions: PermissionManager, mcpServerOf: Record<string, string> = {}): ToolSet {
  const out: ToolSet = {};
  for (const [name, t] of Object.entries(tools)) {
    const execute = t.execute;
    if (!execute) {
      out[name] = t;
      continue;
    }
    const server = mcpServerOf[name];
    out[name] = {
      ...t,
      execute: async (input: unknown, options: Parameters<typeof execute>[1]) => {
        if (server) {
          const denied = await permissions.check({
            tool: 'mcp',
            rule: `mcp(${server}/${name})`,
            saveRule: `mcp(${server}/*)`,
            title: `${server}: ${name}`,
            detail: JSON.stringify(input, null, 2).slice(0, 2000),
            signal: options.abortSignal,
          });
          if (denied) return denied;
        }
        if (hooks.configured) {
          const pre = await hooks.run('PreToolUse', { tool: name, input });
          if (pre.blocked) return `Blocked by PreToolUse hook: ${pre.blocked}`;
        }
        const result = await execute(input as never, options);
        if (hooks.configured) {
          const post = await hooks.run('PostToolUse', { tool: name, input, output: result });
          if (post.blocked) return `${stringify(result)}\n\n[PostToolUse hook feedback: ${post.blocked}]`;
        }
        return result;
      },
    } as typeof t;
  }
  return out;
}

export function buildTools(ctx: ToolContext): ToolSet {
  return { ...fileTools(ctx), ...searchTools(ctx), ...webFetchTool(ctx), ...shellTools(ctx), ...skillTools(ctx), ...memoTools(ctx) };
}

export async function createApp(opts: AppOptions): Promise<App> {
  // Without a key the app still starts, so /auth can register one; turns are refused until then.
  let auth = (await resolveApiKey()) ?? { key: '', source: '' };
  if (auth.key) warmUp(auth.key); // TLS handshake happens while the rest starts up and the user types
  const trust = await projectTrust(opts.cwd);
  let trusted = !trust.needed;
  if (trust.needed && (await opts.confirmTrust?.(trust.summary))) {
    await trustProject(opts.cwd, trust.hash);
    trusted = true;
  }
  const config = await loadConfig(opts.cwd, { trusted });
  // MCP servers (npx-launched ones can take seconds) connect in the background; the first turn waits only if they
  // are still starting by then.
  // Each server's tools are usable as soon as it connects (the agent is created meanwhile; see applyMcp below).
  let mcpLatest: Omit<McpConnection, 'close'> | undefined;
  let applyMcp: ((m: Omit<McpConnection, 'close'>) => void) | undefined;
  /** Bumped by /mcp reload: progress from an earlier connection round is ignored. */
  let mcpGeneration = 0;
  const connecting = (servers: Record<string, unknown>): McpServerStatus[] => Object.keys(servers).map((name) => ({ name, ok: false, tools: [], error: 'connecting…' }));
  const startMcp = (servers: Config['mcpServers']) => {
    const generation = ++mcpGeneration;
    // The playwright MCP needs its Chromium; download it once in the background when missing (never repeated).
    void ensurePlaywrightBrowser(servers, { log: (line) => stderr.write(`${line}\n`) });
    return connectMcp(servers, opts.cwd, (partial) => {
      if (generation !== mcpGeneration) return;
      mcpLatest = partial;
      applyMcp?.(partial);
    });
  };
  let mcpConnecting = startMcp(config.mcpServers);
  let mcpStatus: McpServerStatus[] = connecting(config.mcpServers);
  setProviderSettings(config.providers);
  const catalog = await loadCatalog();

  let resumeId: string | undefined;
  if (opts.resume === true) {
    const latest = (await SessionStore.list(opts.cwd, 1))[0];
    if (!latest) throw new Error('No previous session in this directory.');
    resumeId = latest.id;
  } else if (typeof opts.resume === 'string') {
    resumeId = await SessionStore.find(opts.cwd, opts.resume);
    if (!resumeId) {
      throw new Error(
        `No session "${opts.resume}" in this directory. -r takes a session id (see \`tessera-code sessions\`); ` +
          'to pick one use -r alone, and put a prompt after the id: tessera-code -r <id> "prompt".',
      );
    }
  }
  const sessionId = randomUUID();
  let store = new SessionStore(opts.cwd, sessionId);
  const checkpoints = new Checkpoints(() => store, opts.cwd);
  let title: string | undefined;
  const pendingShell: string[] = [];
  /** Reports of background subagents that finished uncollected: they go out with the next prompt. */
  const pendingReports: string[] = [];
  /** A background subagent's report wakes the agent when no turn is running (claude-code style). The report
   *  itself rides the turn as beforeTurn context; this only starts the turn. Reports that land within a short
   *  window of each other ride one auto-turn together, instead of waking one turn per report. */
  const AUTO_REPORT_MERGE_MS = 2_500;
  const AUTO_REPORT_MAX_WAIT_MS = 10_000;
  let autoTimer: ReturnType<typeof setTimeout> | undefined;
  let autoFirstAt = 0;
  const fireAutoTurn = () => {
    autoTimer = undefined;
    autoFirstAt = 0;
    if (!running && pendingReports.length && app.onAutoTurn) app.onAutoTurn(AUTO_TURN_PROMPT);
  };
  const maybeAutoTurn = () => {
    if (running || !pendingReports.length || !app.onAutoTurn) return;
    autoFirstAt ||= Date.now();
    const delay = Math.min(AUTO_REPORT_MERGE_MS, AUTO_REPORT_MAX_WAIT_MS - (Date.now() - autoFirstAt));
    if (autoTimer) clearTimeout(autoTimer);
    if (delay <= 0) {
      fireAutoTurn();
      return;
    }
    autoTimer = setTimeout(fireAutoTurn, delay);
  };
  // One turn at a time; session switches and rewinds must not interleave with a running turn (its end would
  // overwrite the history they install).
  let running = false;
  /** 현재 턴의 AbortController — 원격 interrupt용 */
  let currentAbort: AbortController | undefined;
  /** passive 이벤트 리스너: TUI 렌더(repl)와 원격 구독(liveControl)이 모두 흘려본다 */
  const passiveEvents = new Set<(ev: AgentEvent) => void>();
  const idle = () => {
    if (running) throw new Error('Wait for the current turn to finish (esc to interrupt).');
  };

  const permissions = new PermissionManager(config.allow, opts.prompt, opts.permissionMode ?? config.permissionMode, (rule) =>
    addProjectAllowRule(opts.cwd, rule),
  );
  // Diffs of the running turn are buffered here so they can be saved with the turn (shown again on resume).
  let diffSink: ((path: string, diff: string) => void) | undefined;
  const onDiff = (path: string, diff: string): void => {
    diffSink?.(path, diff);
    opts.onDiff?.(path, diff);
  };
  const ctx: ToolContext = { cwd: opts.cwd, permissions, readFiles: new Map(), onDiff, beforeWrite: (abs) => checkpoints.beforeWrite(abs) };
  // Skills are looked up when used, so ones installed or edited meanwhile are picked up; the project's own only when trusted.
  // Skills the user turned off in config ("skills": { name: false }) are invisible everywhere: the prompt, the
  // skill tool and /skills.
  const listSkills = (): Promise<Skill[]> =>
    discoverSkills({ home: HOME_DIR, cwd: opts.cwd, projectTrusted: trusted })
      .catch(() => [])
      .then((list) => list.filter((s) => config.skills?.[s.name] !== false));
  ctx.skills = listSkills;
  ctx.addMemo = (text) => store.addMemo(text);
  const hooks = new HookRunner(config.hooks, opts.cwd, sessionId);
  const base = guardTools(buildTools(ctx), hooks, permissions);
  // Subagents (task tool) when "subagents" or "multiAgent" is on; multi-agent lets up to 4 run at once.
  const agentsOn = () => config.subagents || config.multiAgent;
  const parallel = () => (config.multiAgent ? MULTI_AGENT_PARALLEL : 1);
  const systemPrompt = async (modelId: string) =>
    buildSystemPrompt(opts.cwd, modelId, await listSkills(), agentsOn() ? { parallel: parallel() } : undefined, config.repoMap, config.builtinPrompt);
  let mcpTools: ToolSet = {};
  let mcpServerOf: Record<string, string> = {};

  const model = findModel(catalog, opts.model ?? config.model);
  if (!isAllowedModel(model)) throw new NonZdrModelError(model.id);
  const agent: Agent = new Agent({
    model,
    apiKey: auth.key,
    sessionId,
    system: await systemPrompt(model.id), // a resume replaces this with the session's recorded prompt (adoptSession)
    tools: base,
    // Set below, once the task tool exists: lets a polling-only step end the turn instead of waiting.
    backgroundPending: () => backgroundPendingCount(),
    maxSteps: config.maxSteps,
    thinking: opts.thinking ?? config.thinking,
    thinkingLevel: config.thinkingLevel,
    thinkingAuto: config.thinkingAuto,
    contextLimit: config.contextLimit,
    // After a compaction the current heads of recently edited files are re-injected (claude-code restores them):
    // up to 5 files, ~5k tokens each.
    recentFiles: async () => {
      // Scaled to the window (see recentFilesBudget): a fixed 5 x 20k characters ate a fifth of a 128k window
      // right after the compaction that had just freed it.
      const { perFile } = recentFilesBudget(agent.contextLimit);
      const out: Array<{ path: string; content: string }> = [];
      for (const p of checkpoints.recentTouched(5)) {
        try {
          const content = (await readFile(p, 'utf8')).slice(0, perFile);
          out.push({ path: p, content: content.length === perFile ? `${content}\n… (truncated)` : content });
        } catch {
          // deleted or unreadable since: skip
        }
      }
      return out;
    },
    earlyTools: !hooks.configured,
    beforeTurn: async (prompt) => {
      const hook = hooks.configured ? await hooks.run('UserPromptSubmit', { prompt }) : {};
      if (hook.blocked) return hook;
      // Attachments are reads: they honor PreToolUse hooks for the read tool.
      const files = await attachMentionedFiles(ctx, prompt, async (abs) =>
        hooks.configured ? !(await hooks.run('PreToolUse', { tool: 'read', input: { path: abs } })).blocked : true,
      );
      // @-mentioned media: sent with the prompt only when the current model can read that kind.
      const media: ImageInput[] = [];
      for (const m of files.media ?? []) {
        if (modelSees(agent.model, m.mediaType)) media.push({ data: m.data, mediaType: m.mediaType });
        else files.notes.push(`@${m.path}: the current model cannot read ${mediaKindPlural(mediaKind(m.mediaType)!)}; not attached`);
      }
      const shell = pendingShell.length ? `Commands the user ran in the terminal:\n${pendingShell.splice(0).join('\n\n')}` : undefined;
      const reportList = pendingReports.splice(0);
      const reports = reportList.length ? `Reports from your background subagents:\n\n${reportList.join('\n\n')}` : undefined;
      // Session memories: the user saved these with /memo; they ride every prompt of this session.
      const memoList = store.memos.length ? `Session memories (the user saved these notes; keep them in mind):\n${store.memos.map((m) => `- ${m}`).join('\n')}` : undefined;
      return {
        context: [hook.context, shell, reports, memoList, files.context].filter(Boolean).join('\n\n') || undefined,
        notes: [...files.notes, ...(reportList.length ? [`${reportList.length} background subagent report${reportList.length === 1 ? '' : 's'} arrived and were folded into this prompt`] : [])],
        media: media.length ? media : undefined,
      };
    },
    afterTurn: hooks.configured ? async () => void (await hooks.run('Stop', {})) : undefined,
  });
  /** Changes the agent's system prompt and records it with the session: a resume then sends the exact same
   *  prefix bytes, which is what a prompt cache (local or cloud) matches on. */
  const setSystem = (text: string): void => {
    agent.system = text;
    void store.saveSystem(text).catch(() => {}); // a missed record only costs a cache hit, not correctness
  };
  // A new session records its freshly built prompt now (a resume adopts the one its file holds instead).
  if (!resumeId) setSystem(agent.system);
  // read shows images and rendered documents (slides, PDF pages) to the model through the agent.
  ctx.showImages = (label, images) => agent.attachImages(label, images);
  ctx.canSeeImages = () => agent.model.images === true;

  let backgroundPendingCount: () => number = () => 0;
  const { task, tasks, tail: subagentTailTool, cancelAll: cancelSubagents, pendingCount } = taskTool({
    apiKey: auth.key,
    model: () => agent.model,
    tools: () => agent.tools,
    system: async (type) => `${await systemPrompt(agent.model.id)}\n\n# Your role\n${SUBAGENT_ROLES[type]}`.replace(/\n\n# Subagents[\s\S]*?(?=\n\n# )/, ''),
    agentOptions: () => ({ maxSteps: config.maxSteps, thinking: agent.thinking, thinkingLevel: agent.thinkingLevel, thinkingAuto: agent.thinkingAuto, contextLimit: config.contextLimit }),
    parallel,
    onProgress: (p) => app.onTaskProgress?.(p),
    onUsage: (u) => agent.absorbUsage(u),
    // An uncollected report goes out with the next prompt (like a completion notification). An interrupted
    // subagent's note is the exception: the user stopped the work, so it neither rides the next prompt nor wakes a turn.
    onFinished: (t) => {
      if (t.interrupted) return;
      pendingReports.push(
        `Subagent report (${t.type}, ${t.description}):\n\n${t.report}${t.errors.length ? `\n\n[subagent errors: ${t.errors.join('; ')}]` : ''}`,
      );
      maybeAutoTurn();
    },
  });
  backgroundPendingCount = pendingCount;
  /** The agent's tools: built-ins, connected MCP servers, and the subagent tools when subagents are on. */
  const rebuildTools = () => {
    const extras: ToolSet = agentsOn() ? { task, tasks } : {};
    agent.tools = guardTools({ ...buildTools(ctx), ...mcpTools, ...extras }, hooks, permissions, mcpServerOf);
  };
  if (agentsOn()) rebuildTools();
  applyMcp = (m) => {
    mcpStatus = m.status;
    mcpTools = m.tools;
    mcpServerOf = m.serverOf;
    if (Object.keys(m.tools).length || agentsOn()) rebuildTools();
  };
  if (mcpLatest) applyMcp(mcpLatest);
  const whenReady = (conn: Promise<McpConnection>, generation: number) =>
    conn
      .then((mcp) => {
        if (generation === mcpGeneration) applyMcp!(mcp);
      })
      .catch((e: Error) => {
        if (generation === mcpGeneration) mcpStatus = mcpStatus.map((s) => ({ ...s, error: e.message }));
      });
  let mcpReady = whenReady(mcpConnecting, mcpGeneration);

  /**
   * Re-reads the MCP servers from the config files and reconnects, keeping the conversation: servers added, changed
   * or removed since startup take effect now. The old connections are closed.
   */
  const reloadMcp = async (): Promise<McpServerStatus[]> => {
    const fresh = await loadConfig(opts.cwd, { trusted });
    config.mcpServers = fresh.mcpServers;
    const old = mcpConnecting;
    mcpTools = {};
    mcpServerOf = {};
    mcpStatus = connecting(config.mcpServers);
    mcpConnecting = startMcp(config.mcpServers);
    mcpReady = whenReady(mcpConnecting, mcpGeneration);
    rebuildTools();
    void old.then((m) => m.close()).catch(() => {});
    await mcpReady;
    return mcpStatus;
  };

  /** Deletes sessions older than the retention window (config `sessionRetentionDays`, 0 = keep forever), keeping
   *  the session being resumed. Runs at startup and when /sessions is listed. */
  const pruneSessions = async (): Promise<string[]> => {
    const days = config.sessionRetentionDays;
    if (!days) return [];
    try {
      return await SessionStore.prune(opts.cwd, days, resumeId ? [resumeId] : []);
    } catch {
      return []; // a locked or half-deleted file must never break startup
    }
  };

  const saveState = async () => {
    if (!agent.messages.length && !store.exists) return; // an unused session leaves no file behind
    await store.saveState({ model: agent.model.id, thinking: agent.thinking, thinkingLevel: agent.thinkingLevel, thinkingAuto: agent.thinkingAuto, mode: permissions.mode, total: { ...agent.total }, contextTokens: agent.contextTokens });
  };

  const setModel = async (id: string) => {
    const next = findModel(catalog, id);
    if (!isAllowedModel(next)) throw new NonZdrModelError(id);
    if (next.provider && !providerDef(next.provider)?.local && !providerKey(next.provider)) {
      throw new MissingProviderKeyError(`No API key for ${providerDef(next.provider)!.name}: /auth ${next.provider} <key> first.`);
    }
    agent.model = next;
    setSystem(await systemPrompt(agent.model.id));
  };

  /** Moves the app onto `next`, with its history; `state` restores per-session settings. */
  const adoptSession = async (next: SessionStore, loaded: { messages: import('ai').ModelMessage[]; title?: string; state?: SessionState; system?: string; checkpoints: Checkpoint[] }, keep: { model?: boolean; thinking?: boolean; mode?: boolean } = {}) => {
    store = next;
    pendingShell.length = 0; // "!cmd" output belongs to the session it was run in
    pendingReports.length = 0; // the reports belong to the session they were run in
    if (autoTimer) clearTimeout(autoTimer); // a scheduled auto-turn belongs to the old session too
    autoTimer = undefined;
    autoFirstAt = 0;
    cancelSubagents(); // background subagents do not survive a session switch
    agent.switchSession(next.sessionId, loaded.messages, loaded.state?.total);
    // The saved gauge is the last real request size; the estimate would be far off for a long (Korean) history.
    if (typeof loaded.state?.contextTokens === 'number') agent.contextTokens = loaded.state.contextTokens;
    store.adopt(agent);
    hooks.sessionId = next.sessionId;
    checkpoints.reset(loaded.checkpoints);
    ctx.readFiles.clear();
    title = loaded.title;
    const st = loaded.state;
    // Whether the agent's prompt ends up rebuilt: a model switch (state restore, or a forced -m that differs from
    // the session's) rebuilds it, and that rebuild is what the session should keep — the recorded prompt names the old model.
    const stateModelUsable = !!st && catalog.some((m) => m.id === st.model) && isAllowedModel(findModel(catalog, st.model));
    const modelSwitched = !!st && st.model !== agent.model.id && (keep.model || stateModelUsable);
    if (st) {
      if (!keep.model && stateModelUsable && st.model !== agent.model.id) await setModel(st.model).catch(() => {});
      if (!keep.thinking) {
        agent.thinking = st.thinking;
        if (THINKING_LEVELS.includes(st.thinkingLevel as ThinkingLevel)) agent.thinkingLevel = st.thinkingLevel as ThinkingLevel;
        if (typeof st.thinkingAuto === 'boolean') agent.thinkingAuto = st.thinkingAuto;
      }
      // The configured mode applies to every run; a session only brings back plan mode (read-only, so restoring it
      // never grants more than the user chose). acceptEdits/bypass come from the config or are chosen each run.
      if (!keep.mode && st.mode === 'plan') permissions.mode = st.mode;
    }
    // Reuse the system prompt this session was recorded with: a resume must send the same prefix bytes, or every
    // prompt cache (a local server's, a cloud provider's) misses after a restart. A forced model (-m) or a
    // state-restoring model switch rebuilt it instead, and that rebuild is what the session keeps from now on.
    if (loaded.system && !modelSwitched) agent.system = loaded.system;
    else setSystem(agent.system);
  };

  const switchSession = async (id: string, keep?: { model?: boolean; thinking?: boolean; mode?: boolean }) => {
    idle();
    await store.sync(agent);
    const next = new SessionStore(opts.cwd, id);
    await adoptSession(next, await next.load(), keep);
  };

  if (resumeId) await switchSession(resumeId, { model: !!opts.model, thinking: opts.thinking !== undefined, mode: opts.permissionMode !== undefined });

  const app: App = {
    agent,
    get store() {
      return store;
    },
    checkpoints,
    get title() {
      return title;
    },
    ctx,
    permissions,
    catalog,
    config,
    get apiKeySource() {
      return auth.source;
    },
    async reloadInstructions() {
      setSystem(await systemPrompt(agent.model.id));
    },
    isBusy: () => running,
    /** 원격 제어: 실행 중 턴 중단 (TUI의 esc와 동일) */
    interruptTurn: () => currentAbort?.abort(),
    /** passive 이벤트 구독 — 해제 함수 반환 */
    onPassiveEvents(fn: (ev: AgentEvent) => void): () => void {
      passiveEvents.add(fn);
      return () => passiveEvents.delete(fn);
    },
    agentsMode: () => (config.multiAgent ? 'multi' : config.subagents ? 'subagents' : 'single'),
    async setAgentsMode(mode) {
      config.subagents = mode !== 'single';
      config.multiAgent = mode === 'multi';
      rebuildTools();
      setSystem(await systemPrompt(agent.model.id));
      await saveGlobalSetting('subagents', config.subagents);
      await saveGlobalSetting('multiAgent', config.multiAgent);
    },
    listSkills,
    async setPermissionMode(mode) {
      permissions.mode = mode;
      config.permissionMode = mode;
      await saveGlobalSetting('permissionMode', mode);
    },
    setApiKey(key, source) {
      auth = { key, source };
      agent.apiKey = key;
      warmUp(key);
    },
    get mcpStatus() {
      return mcpStatus;
    },
    get mcpReady() {
      return mcpReady;
    },
    reloadMcp,
    projectTrusted: trusted,
    warnings: [
      ...(auth.key || model.provider ? [] : [NO_API_KEY]),
      ...(modelIsZdr(model) ? [] : [nonZdrWarning(model)]),
      ...hooks.warnings,
      ...unknownProviderWarnings(config.providers),],
    /**
     * 턴 엔진 (팬아웃 방식): emit으로 모든 이벤트가 나가고 passive 리스너(TUI 렌더, 원격 구독)에도 흘러간다.
     * run() 제너레이터는 이것의 호환 어댑터다.
     */
    async turn(prompt: string, signal?: AbortSignal, images?: ImageInput[], onEvent?: (ev: AgentEvent) => void): Promise<void> {
      const emit = (ev: AgentEvent): void => {
        onEvent?.(ev);
        for (const passive of passiveEvents) passive(ev);
      };
      // The OpenCode key is needed for Go models; other providers check their own key.
      if (!agent.model.provider && !agent.apiKey) {
        emit({ type: 'error', message: NO_API_KEY });
        return;
      }
      idle();
      running = true;
      // 신호 없이 시작된 턴(원격 주도): 소유 컨트롤러를 만들어 interrupt 가능하게 한다.
      const owned = signal ? undefined : new AbortController();
      currentAbort = owned;
      if (owned) signal = owned.signal;
      // A subscription token close to expiry is renewed before the request goes out (best effort).
      const renewed = await refreshDueProviders(config);
      if (renewed.changed) agent.invalidateModels();
      if (renewed.stale.length) {
        // The refresh token was definitely refused (rotated out by another machine, revoked, expired): the request
        // below would 401 in silence otherwise.
        emit({ type: 'info', text: `${renewed.stale.join(', ')} sign-in expired — run /login to sign in again on this machine` });
      }
      // The account session (settings sync) renews the same way: silently, never failing the turn.
      if (config.account && accountRefreshDue(config.account)) {
        const next = await refreshAccount(config.account);
        if (next) {
          config.account = next;
          await saveGlobalSetting('account', next).catch(() => {});
        }
      }
      const firstTurn = !agent.messages.length && !title;
      let started = false;
      let summary: Extract<AgentEvent, { type: 'turn-finish' }> | undefined;
      const turnDiffs: Array<{ path: string; diff: string }> = [];
      diffSink = (path, diff) => turnDiffs.push({ path, diff });
      try {
        // MCP servers still starting: wait a little for them (their tools belong to this turn), but never for a slow
        // or dead one (its connect timeout is 15 s): the turn goes on with what is connected, the rest come next time.
        const waitStart = performance.now();
        await Promise.race([
          mcpReady,
          new Promise<void>((resolve) => setTimeout(resolve, MCP_TURN_WAIT_MS).unref()),
          new Promise<void>((resolve) => (signal?.aborted ? resolve() : signal?.addEventListener('abort', () => resolve(), { once: true }))),
        ]);
        const waited = performance.now() - waitStart;
        const pending = mcpStatus.filter((s) => s.error === 'connecting…').map((s) => s.name);
        if (pending.length && !signal?.aborted) {
          emit({ type: 'info', text: `MCP still connecting (${pending.join(', ')}): its tools come with the next prompt.` });
        }
        checkpoints.begin(prompt, agent.messages);
        // esc interrupts the background subagents too (option 1): they were decoupled from the turn's signal on
        // purpose (a soft cut-in keeps them), so an interrupt cancels them here and the note says how many.
        let stoppedSubagents: number | undefined;
        const stopSubagents = () => {
          const n = cancelSubagents();
          if (n) stoppedSubagents = n;
        };
        // The interrupt can land before this point too (esc during the MCP wait above): an already-aborted signal
        // never fires the listener again, so check it first.
        if (signal?.aborted) stopSubagents();
        else signal?.addEventListener('abort', stopSubagents, { once: true });
        for await (const ev of agent.run(prompt, signal, images)) {
          // A compaction before the turn replaces the history the checkpoint points to.
          if (ev.type === 'compacted' && !started) checkpoints.begin(prompt, agent.messages);
          else if (ev.type === 'turn-finish' && ev.discarded) checkpoints.discard();
          else if (ev.type !== 'info') started = true;
          let out: AgentEvent = ev;
          if (ev.type === 'turn-finish') {
            // Timings cover the whole turn as the user saw it, including the MCP wait.
            out = { ...ev, elapsedMs: ev.elapsedMs + waited, firstOutputMs: ev.firstOutputMs === undefined ? undefined : ev.firstOutputMs + waited };
            if (ev.finishReason === 'interrupted' && stoppedSubagents) {
              out = { ...out, stopNote: `${stoppedSubagents} background subagent${stoppedSubagents > 1 ? 's' : ''} stopped with the interrupt` };
            }
            // The timing line is remembered, so resuming the session shows it again.
            if (!ev.discarded) summary = out;
            // Compaction-quality sample (readsAfterCompaction) is logged for tuning the tail budget.
            if (ev.readsAfterCompaction !== undefined) logCompactionSample(sessionId, ev.readsAfterCompaction);
          }
          emit(out);
        }
      } finally {
        // Each step in its own guard, and the messages saved first: a failure in the checkpoint metadata
        // must never leave the turn's conversation unwritten.
        const failures: string[] = [];
        try {
          await store.sync(agent);
        } catch (e) {
          failures.push(`saving the conversation failed: ${(e as Error).message}`);
        }
        try {
          await checkpoints.end();
        } catch (e) {
          failures.push(`saving the undo checkpoints failed: ${(e as Error).message}`);
        }
        try {
          if (summary) {
            await store.addSummary(agent.messages.length, `${formatTiming(summary)}${summary.stopNote ? ` · ${summary.stopNote}` : ''} · ${formatUsage(summary.usage)} · ${formatClock()}`);
            // Diffs are remembered with the turn so resuming shows the change cards again.
            for (const d of turnDiffs) await store.addDiff(agent.messages.length, d.path, d.diff);
          }
          await saveState();
        } catch (e) {
          failures.push(`saving the session state failed: ${(e as Error).message}`);
        }
        diffSink = undefined;
        if (failures.length) stderr.write(`⚠ ${failures.join(' · ')}\n`);
        running = false;
        currentAbort = undefined;
        maybeAutoTurn(); // a report that arrived mid-turn wakes the agent now
      }
      if (firstTurn && !signal?.aborted) {
        const target = store;
        // Fall back to the prompt's first words when the model gives nothing usable.
        const fallback = prompt.replace(/\s+/g, ' ').trim().slice(0, 50);
        // A local model gets no naming request at all: an extra cycle on a small local model is not worth a
        // nicer title, and "titles": false turns it off everywhere (the fallback names the session instead).
        const nameLocally = !isLocalModel(agent.model.id) && config.titles !== false;
        void (nameLocally
          ? generateTitle({ model: agent.model, apiKey: agent.apiKey, sessionId: agent.sessionId, prompt }).catch(() => undefined)
          : Promise.resolve(undefined as string | undefined))
          .then(async (generated) => {
            const t = generated ?? fallback;
            if (!t || store !== target || title) return;
            title = t;
            await target.setTitle(t);
          })
          .catch(() => {}); // a missing title only affects the session list
      }
    },
    /** TUI 렌더와의 호환 어댑터: run()은 여전히 제너레이터로 소비 가능하다. */
    async *run(prompt: string, signal?: AbortSignal, images?: ImageInput[]): AsyncGenerator<AgentEvent> {
      const q: AgentEvent[] = [];
      let wake: (() => void) | null = null;
      let settled: { ok: true } | { ok: false; error: unknown } | undefined;
      const emit = (ev: AgentEvent): void => {
        q.push(ev);
        wake?.();
        wake = null;
      };
      this.turn(prompt, signal, images, emit).then(
        () => {
          settled = { ok: true };
          wake?.();
        },
        (error: unknown) => {
          settled = { ok: false, error };
          wake?.();
        },
      );
      for (;;) {
        while (q.length) yield q.shift()!;
        if (settled) {
          if (!settled.ok) throw settled.error;
          return;
        }
        await new Promise<void>((r) => (wake = r));
      }
    },
    async shell(command, signal) {
      const { code, output, timedOut } = await runShell(command, opts.cwd, 120_000, signal);
      const body = truncate(output.trim(), 20_000) || '(no output)';
      const status = timedOut ? ' (timed out)' : code ? ` (exit code ${code})` : '';
      pendingShell.push(`$ ${command}${status}\n${body}`);
      return { output: output.trim(), code };
    },
    saveState,
    summaries: () => store.summaries,
    diffs: () => store.diffs,
    memos: () => store.memos,
    addMemo: (text) => store.addMemo(text),
    removeMemo: (index) => store.removeMemo(index),
    pruneSessions,
    invalidateModels: () => agent.invalidateModels(),
    // Real usage only for Go models: the allowance is theirs to spend; other providers have no such endpoint.
    goUsage: () => (!agent.model.provider && agent.apiKey ? fetchGoUsage(agent.apiKey) : Promise.resolve(undefined)),
    subagentTail: (id) => subagentTailTool(id),
    setModel,
    switchSession: (id) => switchSession(id),
    async fork() {
      idle();
      await store.sync(agent);
      await saveState();
      const next = await store.fork(randomUUID());
      const loaded = await next.load();
      if (title) await next.setTitle(`${title} (fork)`);
      await adoptSession(next, { ...loaded, title: title && `${title} (fork)` }, { model: true, thinking: true, mode: true });
      return next.sessionId;
    },
    async rename(t) {
      title = t;
      await store.setTitle(t);
    },
    async rewind(cp, mode) {
      idle();
      const r = await checkpoints.rewind(cp, mode, agent.messages);
      if (r.messages) agent.replaceHistory(r.messages);
      ctx.readFiles.clear(); // restored files must be read again before editing
      await store.sync(agent);
      return r;
    },
    async clear() {
      idle();
      await store.sync(agent);
      await saveState();
      await adoptSession(new SessionStore(opts.cwd, randomUUID()), { messages: [], checkpoints: [] }, { model: true, thinking: true, mode: true });
    },
    // Quitting never waits for MCP servers that are still starting: they are closed once they finish connecting.
    close: async () => {
      const mcp = await Promise.race([mcpConnecting, new Promise<undefined>((resolve) => setTimeout(resolve, 200))]);
      if (mcp) await mcp.close();
      else void mcpConnecting.then((m) => m.close());
      // The keep-alive pool must not hold the process open after the work is done (a one-shot -p run waits for
      // the sockets' 60 s idle timeout otherwise).
      await Promise.race([closePool(), new Promise<void>((resolve) => setTimeout(resolve, 1_000).unref())]);
    },
  };
  // Sessions untouched for longer than the retention window go away at startup (sessionRetentionDays in config;
  // 0 = the default keeps them forever). Fire-and-forget: a locked file must not delay the app.
  void pruneSessions();
  return app;
}
