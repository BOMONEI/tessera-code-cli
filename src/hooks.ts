import { spawn } from 'node:child_process';
import { killTree, shellPrefix } from './shellpath.js';

export type HookEvent = 'PreToolUse' | 'PostToolUse' | 'UserPromptSubmit' | 'Stop';

export interface HookConfig {
  /** Regex matched against the tool name (PreToolUse/PostToolUse only). Omit to match every tool. */
  matcher?: string;
  command: string;
  timeout_ms?: number;
}

export type HooksConfig = Partial<Record<HookEvent, HookConfig[]>>;

export interface HookOutcome {
  /** Set when a hook exits with code 2: the action is blocked and this reason is shown to the model. */
  blocked?: string;
  /** stdout of successful hooks; for UserPromptSubmit it is added to the prompt as context. */
  context?: string;
}

const DEFAULT_TIMEOUT_MS = 60_000;
/** Cap on captured output: a chatty hook must not grow the heap without bound. The head is kept (it is what
 *  becomes the model's context or the block reason) and the rest dropped, with a marker. */
const MAX_HOOK_OUTPUT = 2_000_000;
const TRUNCATED = '\n…[output truncated]…\n';

function runHook(hook: HookConfig, payload: unknown, cwd: string): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    let child: ReturnType<typeof spawn> | undefined;
    let stdout = '';
    let stderr = '';
    let timer: NodeJS.Timeout | undefined;
    let reaper: NodeJS.Timeout | undefined;
    let finished = false;
    const finish = (r: { code: number | null; stdout: string; stderr: string }) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      if (reaper) clearTimeout(reaper);
      resolve(r);
    };
    const kill = () => {
      if (child) killTree(child); // the tree dies too, so grandchildren holding stdout cannot outlive it
      // A detached grandchild holding the stdio pipes can keep 'close' from ever firing after the kill:
      // resolve anyway instead of hanging the turn forever (as in tools/shell.ts).
      reaper ??= setTimeout(() => finish({ code: null, stdout, stderr: `${stderr}[the hook did not exit after being killed]` }), 3000);
    };
    void shellPrefix()
      .then(({ argv }) => {
        child = spawn(argv[0]!, [...argv.slice(1), hook.command], { cwd, env: { ...process.env, TESSERA_PROJECT_DIR: cwd }, detached: true });
        timer = setTimeout(kill, hook.timeout_ms ?? DEFAULT_TIMEOUT_MS);
        child.stdout!.on('data', (d) => {
          if (stdout.length > MAX_HOOK_OUTPUT) return;
          stdout += d;
          if (stdout.length > MAX_HOOK_OUTPUT) stdout = stdout.slice(0, MAX_HOOK_OUTPUT - TRUNCATED.length) + TRUNCATED;
        });
        child.stderr!.on('data', (d) => {
          if (stderr.length > MAX_HOOK_OUTPUT) return;
          stderr += d;
          if (stderr.length > MAX_HOOK_OUTPUT) stderr = stderr.slice(0, MAX_HOOK_OUTPUT - TRUNCATED.length) + TRUNCATED;
        });
        child.on('error', (e) => finish({ code: 1, stdout, stderr: e.message }));
        child.on('close', (code) => finish({ code, stdout, stderr }));
        child.stdin!.on('error', () => {}); // hook may exit without reading stdin
        child.stdin!.end(JSON.stringify(payload));
      })
      .catch((e) => finish({ code: 1, stdout: '', stderr: `hook shell failed: ${(e as Error).message}` })); // a rejecting shellPrefix must not hang the hook forever
  });
}

/**
 * Hook protocol (shell commands, JSON payload on stdin):
 * exit 0 -> continue (stdout becomes context), exit 2 -> block (stderr is the reason), other -> ignored.
 */
export class HookRunner {
  private compiled: Partial<Record<HookEvent, Array<HookConfig & { re?: RegExp }>>> = {};
  /** Config problems (e.g. invalid matcher regex); those hooks are skipped. */
  readonly warnings: string[] = [];

  constructor(
    config: HooksConfig,
    private cwd: string,
    public sessionId: string,
  ) {
    for (const [event, hooks] of Object.entries(config) as Array<[HookEvent, HookConfig[] | undefined]>) {
      this.compiled[event] = [];
      for (const h of hooks ?? []) {
        if (!h.matcher) {
          this.compiled[event]!.push(h);
          continue;
        }
        try {
          this.compiled[event]!.push({ ...h, re: new RegExp(`^(?:${h.matcher})$`) });
        } catch (e) {
          this.warnings.push(`Skipping ${event} hook with invalid matcher "${h.matcher}": ${(e as Error).message}`);
        }
      }
    }
  }

  get configured(): boolean {
    return Object.values(this.compiled).some((list) => list?.length);
  }

  async run(event: HookEvent, data: { tool?: string; [k: string]: unknown }): Promise<HookOutcome> {
    const hooks = (this.compiled[event] ?? []).filter((h) => !h.re || !data.tool || h.re.test(data.tool));
    const context: string[] = [];
    for (const hook of hooks) {
      const r = await runHook(hook, { event, session_id: this.sessionId, cwd: this.cwd, ...data }, this.cwd);
      if (r.code === 2) return { blocked: r.stderr.trim() || `Blocked by ${event} hook: ${hook.command}` };
      if (r.code === 0 && r.stdout.trim()) context.push(r.stdout.trim());
    }
    return { context: context.join('\n') || undefined };
  }
}
