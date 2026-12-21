import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PermissionManager } from '../src/permissions.js';
import { runShell, shellTools, startShell } from '../src/tools/shell.js';

const ALWAYS_ALLOW = new PermissionManager([], async () => 'allow-once', 'dangerous');

/** The three shell tools wired to a temp cwd with every command allowed. */
function setup() {
  const cwd = mkdtempSync(join(tmpdir(), 'tessera-shell-'));
  const tools = shellTools({ cwd, permissions: ALWAYS_ALLOW } as never) as unknown as Record<
    string,
    { execute: (input: object, opts: object) => Promise<string> }
  >;
  const run = (name: string, input: object) =>
    tools[name]!.execute(input, { abortSignal: undefined, toolCallId: 't', messages: [] });
  return { cwd, run, cleanup: () => rmSync(cwd, { recursive: true, force: true }) };
}

describe('startShell / runShell', () => {
  it('collects stdout and stderr combined, with the exit code', async () => {
    const { result, cleanup } = await (async () => {
      const r = await runShell(`echo out; echo err 1>&2`, process.cwd(), 10_000);
      return { result: r, cleanup: () => {} };
    })();
    expect(result.code).toBe(0);
    expect(result.output).toContain('out');
    expect(result.output).toContain('err');
    cleanup();
  });

  it('kills a command that hangs at the timeout and reports it', async () => {
    const started = Date.now();
    const r = await runShell(`sleep 30`, process.cwd(), 500);
    expect(r.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
  }, 15_000);

  it('kills on the abort signal (an esc interrupt stops the command)', async () => {
    const ctrl = new AbortController();
    setTimeout(() => ctrl.abort(), 300);
    const r = await runShell(`sleep 30`, process.cwd(), 0, ctrl.signal);
    expect(r.killed).toBe(true);
  }, 10_000);

  it('resolves even when a detached grandchild holds the pipes (the reaper)', async () => {
    const started = Date.now();
    const r = await runShell(`nohup sleep 30 0<&- 1>/dev/null 2>&1 & echo spawned`, process.cwd(), 500);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(r.output).toContain('spawned');
  }, 10_000);
});

describe('background bash', () => {
  it('starts a command, reads its output while running, and sees the final exit code', async () => {
    const { run, cleanup } = setup();
    try {
      const started = await run('bash', { command: `echo hello-from-bg; sleep 2`, run_in_background: true });
      expect(started).toMatch(/Background command started \(id bash_\d+\)/);
      const id = /id (bash_\d+)/.exec(started)![1]!;
      const first = await run('bash_output', { id });
      expect(first).toContain('hello-from-bg');
      expect(first).toMatch(/running \(\d+s\)/);
      // Wait for it to finish, then the status becomes the exit code and the output is complete.
      for (let i = 0; i < 40; i++) {
        const out = await run('bash_output', { id });
        if (/exit code 0/.test(out)) {
          expect(out).toContain('hello-from-bg');
          break;
        }
        await new Promise((r) => setTimeout(r, 200));
      }
      expect((await run('bash_output', { id }))).toMatch(/exit code 0/);
    } finally {
      cleanup();
    }
  }, 30_000);

  it('kills a running background job and reports it as killed', async () => {
    const { run, cleanup } = setup();
    try {
      const started = await run('bash', { command: `sleep 60`, run_in_background: true });
      const id = /id (bash_\d+)/.exec(started)![1]!;
      const killed = await run('bash_kill', { id });
      expect(killed).toMatch(/killed/);
      expect(await run('bash_output', { id })).toMatch(/killed/);
    } finally {
      cleanup();
    }
  }, 15_000);

  it('defaults bash_output to the newest job and reads from an offset', async () => {
    const { run, cleanup } = setup();
    try {
      const one = await run('bash', { command: `echo one; sleep 5`, run_in_background: true });
      const two = await run('bash', { command: `echo two; sleep 5`, run_in_background: true });
      const newest = await run('bash_output', {});
      expect(newest).toContain('two');
      expect(newest).not.toMatch(/echo one/);
      // An offset past the end says so instead of returning an empty string.
      const past = await run('bash_output', { id: 'bash_2', offset: 500 });
      expect(past).toMatch(/past the end/);
      // Kill both before the cleanup: on Windows a temp dir that is a running process's cwd cannot be removed.
      await run('bash_kill', { id: /id (bash_\d+)/.exec(one)![1]! });
      await run('bash_kill', { id: /id (bash_\d+)/.exec(two)![1]! });
    } finally {
      cleanup();
    }
  }, 20_000);

  it('runs a background command to completion past the foreground default timeout (no accidental kill)', async () => {
    const { run, cleanup } = setup();
    try {
      await run('bash', { command: `sleep 3; echo done-slow`, run_in_background: true });
      await new Promise((r) => setTimeout(r, 3_500));
      expect(await run('bash_output', {})).toMatch(/exit code 0/);
      expect(await run('bash_output', {})).toContain('done-slow');
    } finally {
      cleanup();
    }
  }, 20_000);

  it('kills the oldest unfinished job when the background cap is exceeded', async () => {
    const { run, cleanup } = setup();
    try {
      const ids: string[] = [];
      for (let i = 0; i < 33; i++) {
        const started = await run('bash', { command: `sleep 60`, run_in_background: true });
        ids.push(/id (bash_\d+)/.exec(started)![1]!);
      }
      // The cap holds at 32: the oldest running job was killed and dropped to make room for the newest.
      expect(await run('bash_output', { id: ids[0]! })).toMatch(/No background command/);
      expect(await run('bash_output', { id: ids[32]! })).toMatch(/running/);
      // Kill the survivors so no sleep outlives the test.
      for (const id of ids.slice(1)) await run('bash_kill', { id });
    } finally {
      cleanup();
    }
  }, 60_000);

  it('says so when asked about an unknown id', async () => {
    const { run, cleanup } = setup();
    try {
      expect(await run('bash_output', { id: 'bash_999' })).toMatch(/No background command/);
    } finally {
      cleanup();
    }
  });
});
