import { spawn } from 'node:child_process';
import { tool } from 'ai';
import { z } from 'zod';
import { bashRule } from '../permissions.js';
import { killTree, shellPrefix } from '../shellpath.js';
import { type ToolContext, truncate } from './context.js';

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;
const MAX_BUFFER = 2_000_000;
/** Background jobs kept around (oldest is dropped past this, killed if still running): dev servers, watchers, long builds. */
const MAX_JOBS = 32;

export interface ShellResult {
  code: number | null;
  output: string;
  timedOut: boolean;
}

/** A running shell command: its output so far, its eventual result, and a way to stop it. */
export interface ShellRun {
  output(): string;
  done: Promise<ShellResult & { killed: boolean }>;
  kill(): void;
}

/**
 * Spawns `command` through the shell prefix and collects its combined output. `timeoutMs` of 0 means no
 * timeout (background jobs may run as long as they like); the abort signal kills it as an interrupt would.
 */
export function startShell(command: string, cwd: string, timeoutMs: number, signal?: AbortSignal): ShellRun {
  let resolveDone!: (r: ShellResult & { killed: boolean }) => void;
  const done = new Promise<ShellResult & { killed: boolean }>((r) => (resolveDone = r));
  let output = '';
  let killed = false;
  let timedOut = false;
  let finished = false;
  let child: ReturnType<typeof spawn> | undefined;
  let reaper: NodeJS.Timeout | undefined;
  let timer: NodeJS.Timeout | undefined;

  const finish = (r: ShellResult) => {
    if (finished) return;
    finished = true;
    if (timer) clearTimeout(timer);
    if (reaper) clearTimeout(reaper);
    signal?.removeEventListener('abort', kill);
    resolveDone({ ...r, killed });
  };
  // A detached grandchild holding the stdio pipes can keep 'close' from ever firing after the kill:
  // resolve instead of hanging the turn forever.
  const startReaper = () => {
    reaper ??= setTimeout(() => {
      reaper = undefined;
      finish({ code: child?.exitCode ?? null, output: `${output}${output ? '\n' : ''}[the command did not exit after being killed]`, timedOut: false });
    }, 3000);
  };
  const kill = () => {
    killed = true;
    if (child) killTree(child);
    startReaper();
  };

  void shellPrefix().then(({ argv }) => {
    if (finished) return; // aborted before the shell even started
    child = spawn(argv[0]!, [...argv.slice(1), command], { cwd, env: { ...process.env, TESSERA_CODE: '1' }, detached: true });
    if (timeoutMs > 0) timer = setTimeout(() => { timedOut = true; kill(); }, timeoutMs);
    if (signal?.aborted) kill();
    else signal?.addEventListener('abort', kill, { once: true });
    // Keep memory bounded for chatty commands; the head and tail are what truncate() shows anyway.
    const append = (d: Buffer) => {
      output += d;
      if (output.length > MAX_BUFFER) output = output.slice(0, MAX_BUFFER / 2) + '\n…\n' + output.slice(-MAX_BUFFER / 2);
    };
    child.stdout!.on('data', append);
    child.stderr!.on('data', append);
    child.on('error', (e) => {
      // spawn itself failed (missing interpreter): report it instead of crashing the process.
      finish({ code: null, output: `${output}${output ? '\n' : ''}[could not run the shell: ${e.message}]`, timedOut: false });
    });
    child.on('close', (code) => finish({ code, output, timedOut }));
  });
  return {
    output: () => output,
    done,
    kill,
  };
}

export async function runShell(command: string, cwd: string, timeoutMs: number, signal?: AbortSignal): Promise<ShellResult & { killed: boolean }> {
  const run = startShell(command, cwd, timeoutMs, signal);
  return await run.done;
}

interface BackgroundJob {
  id: string;
  command: string;
  run: ShellRun;
  startedAt: number;
  /** The final result once the command exited (or was killed); pruneJobs only drops finished jobs. */
  result?: ShellResult & { killed: boolean };
}

/** Background commands of this process (dev servers, long builds): start with bash, poll with bash_output. */
const jobs = new Map<string, BackgroundJob>();

/**
 * Drops jobs past the cap, oldest first: finished ones are forgotten outright; if everything left is still running,
 * the oldest is killed so a long session cannot grow the map (or its processes) forever.
 */
function pruneJobs(): void {
  for (const [id, job] of jobs) {
    if (jobs.size <= MAX_JOBS) return;
    if (job.result) jobs.delete(id);
  }
  for (const [id, job] of jobs) {
    if (jobs.size <= MAX_JOBS) return;
    job.run.kill();
    jobs.delete(id);
  }
}

export function shellTools(ctx: ToolContext) {
  return {
    bash: tool({
      description:
        'Run a shell command with bash in the working directory and return combined stdout/stderr. ' +
        'Use for builds, tests, git and other CLI tools. Do not use it to read, search or edit files (use the dedicated tools). ' +
        'Commands are non-interactive; avoid commands that wait for input. ' +
        'run_in_background starts the command and returns at once with a job id: poll its output with bash_output and ' +
        'stop it with bash_kill. Use it for dev servers, watchers and long builds you want to check on without waiting.',
      inputSchema: z.object({
        command: z.string(),
        description: z.string().optional().describe('Short description of what the command does'),
        timeout_ms: z.number().int().max(MAX_TIMEOUT_MS).optional(),
        run_in_background: z.boolean().optional().describe('Start the command in the background; collect its output with bash_output'),
      }),
      execute: async ({ command, description, timeout_ms, run_in_background }, { abortSignal }) => {
        const denied = await ctx.permissions.check({
          tool: 'bash',
          rule: `bash(${command.trim()})`,
          saveRule: bashRule(command),
          title: command,
          detail: description,
          signal: abortSignal,
        });
        if (denied) return denied;
        if (run_in_background) {
          const id = `bash_${++shellSeq}`;
          const run = startShell(command, ctx.cwd, timeout_ms ?? 0, abortSignal);
          const job: BackgroundJob = { id, command, run, startedAt: Date.now() };
          jobs.set(id, job);
          pruneJobs(); // enforce the cap at start too, in case nothing ever finishes
          void run.done
            .then((r) => {
              job.result = r;
              pruneJobs();
            })
            .catch(() => {}); // bash_output reports whatever came out; never an unhandled rejection
          return `Background command started (id ${id}): ${command}. Read its output with bash_output (id "${id}"); stop it with bash_kill.`;
        }
        const { code, output, timedOut } = await runShell(command, ctx.cwd, timeout_ms ?? DEFAULT_TIMEOUT_MS, abortSignal);
        const body = truncate(output.trim()) || '(no output)';
        if (timedOut) return `${body}\n\n[command timed out after ${timeout_ms ?? DEFAULT_TIMEOUT_MS}ms]`;
        return code === 0 ? body : `${body}\n\n[exit code ${code}]`;
      },
    }),

    bash_output: tool({
      description:
        'Read the output of a background command started with bash (run_in_background). Without an id, the most ' +
        'recently started job is used. `offset` (character position, from a previous call\'s "more characters" note) ' +
        'resumes from there, so a long log can be read in slices. Poll it repeatedly for a still-running command.',
      inputSchema: z.object({
        id: z.string().optional().describe('Job id from bash (e.g. "bash_1"); defaults to the newest job'),
        offset: z.number().int().min(0).optional().describe('Character position to read from (0 = the whole output so far)'),
      }),
      execute: async ({ id, offset = 0 }) => {
        const job = id ? jobs.get(id) : [...jobs.values()].at(-1);
        if (!job) return id ? `No background command "${id}" (it may have been dropped: finished jobs and the oldest running ones are pruned past the cap).` : 'No background commands are running.';
        const full = job.run.output();
        if (offset > full.length) {
          return `[${job.id}] ${jobStatus(job)}\n\n(offset ${offset} is past the end: the output is ${full.length} characters — read from offset 0)`;
        }
        const slice = full.slice(offset);
        const resumed = offset > 0 ? ` (resumed at character ${offset}; ${full.length} characters in total)` : '';
        return truncate(`[${job.id}] ${job.command}\n${jobStatus(job)}\n\n${slice || '(no output yet)'}`, 40_000) + resumed;
      },
    }),

    bash_kill: tool({
      description: 'Stop a background command started with bash (run_in_background) and return its final output.',
      inputSchema: z.object({
        id: z.string().describe('Job id from bash (e.g. "bash_1")'),
      }),
      execute: async ({ id }, { abortSignal }) => {
        const job = jobs.get(id);
        if (!job) return `No background command "${id}".`;
        job.run.kill();
        const { code, output, timedOut, killed } = await job.run.done;
        return truncate(`[${id}] ${job.command}\n${statusLine(code, timedOut, killed)}\n\n${output.trim() || '(no output)'}`, 40_000);
      },
    }),
  };
}

let shellSeq = 0;

/** "running (2m)" / "exit code 0" / "killed" / "timed out" for a job, without awaiting its end. */
function jobStatus(job: BackgroundJob): string {
  if (job.result) return statusLine(job.result.code, job.result.timedOut, job.result.killed);
  const seconds = Math.max(1, Math.round((Date.now() - job.startedAt) / 1000));
  return `running (${seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`})`;
}

function statusLine(code: number | null, timedOut: boolean, killed: boolean): string {
  if (killed) return 'killed';
  if (timedOut) return 'timed out';
  return `exit code ${code ?? 'unknown'}`;
}
