#!/usr/bin/env node
import { Command, Option } from 'commander';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { stdout, stderr } from 'node:process';
import type { App } from './app.js';
import { VERSION } from './version.js';
import type { PromptFn } from './permissions.js';
import type { TuiBridge } from './ui/tui/App.js';
import { livePermission } from './remote/liveControl.js';
// Everything heavier (AI SDK, Ink/React, markdown) is imported where it is needed: `-v`, `sessions` and `-p`
// should not pay for the TUI, and the TUI modules load while the app is being set up.
import { dim, formatClock, formatTiming, formatTokens, formatUsage, red, toolLabel, yellow } from './ui/format.js';
import { createInterface } from 'node:readline/promises';

// The SDK prints provider compatibility warnings to stderr; they are noise for an interactive CLI.
(globalThis as { AI_SDK_LOG_WARNINGS?: false }).AI_SDK_LOG_WARNINGS = false;

/** Non-interactive mode: answer on stdout, activity on stderr. Permission prompts are denied. */
async function runPrint(app: App, input: string): Promise<void> {
  let prompt = input;
  if (input.startsWith('/')) {
    const { runCommand } = await import('./commands.js');
    const r = await runCommand(app, input);
    if (r.output) stdout.write(r.output + '\n');
    if (r.choose) {
      // A picker cannot be answered here: say so instead of silently doing nothing.
      stderr.write(red(`✗ "${r.choose.title}" needs a choice (${r.choose.options.map((o) => o.label).join(' / ')}): run it in the TUI, or give the choice in the command.\n`));
      process.exitCode = 1;
      return;
    }
    if (!r.prompt) return;
    prompt = r.prompt;
  }
  let failed = false;
  let midLine = false;
  // Subagents report on stderr like the main agent's tool calls, one line per step.
  app.onTaskProgress = (p) => {
    if (p.state === 'queued' || p.activity === 'starting') return;
    stderr.write(dim(`${midLine ? '\n' : ''}  ↳ ${p.type} · ${p.description} › ${p.activity}\n`));
    midLine = false;
  };
  for await (const ev of app.run(prompt)) {
    if (ev.type === 'text') {
      stdout.write(ev.text);
      midLine = !ev.text.endsWith('\n');
    } else if (ev.type === 'tool-call') {
      stderr.write(dim(`${midLine ? '\n' : ''}● ${toolLabel(ev.name, ev.input)}\n`));
      midLine = false;
    } else if (ev.type === 'info') {
      stderr.write(dim(`${ev.text}\n`));
    } else if (ev.type === 'turn-finish') {
      stderr.write(dim(`\n${formatTiming(ev)} · ${formatUsage(ev.usage)} · context ${formatTokens(app.agent.contextTokens)} · ${formatClock()}\n`));
    } else if (ev.type === 'error') {
      failed = true;
      stderr.write(red(`✗ ${ev.message}\n`));
    }
  }
  stdout.write('\n');
  process.exitCode = failed ? 1 : 0;
}

/** Asks whether to enable privileged project settings. Non-interactive runs never trust implicitly. */
async function confirmTrust(summary: string, interactive: boolean): Promise<boolean> {
  if (!interactive) return false;
  stderr.write(`\n${yellow('This project (.tessera/settings.json, project skills) wants to enable:')}\n${summary.replace(/^/gm, '  ')}\n`);
  stderr.write(dim('These run commands on your machine. Only trust projects you know.\n'));
  const rl = createInterface({ input: process.stdin, output: stderr });
  const answer = await rl.question('Trust this project? [y/N] ');
  rl.close();
  return answer.trim().toLowerCase() === 'y';
}

const program = new Command();

program
  .name('tessera-code')
  .description('Fast, precise coding agent powered by OpenCode Go')
  .version(VERSION, '-v, --version')
  .argument('[prompt...]', 'initial prompt')
  .option('-p, --print', 'run the prompt non-interactively, print the answer and exit')
  .option('-m, --model <id>', 'model id (see `tessera-code models`)')
  .option('-c, --continue', 'continue the most recent session in this directory')
  .option('-r, --resume [sessionId]', 'resume a session (pick from a list when no id is given)')
  .addOption(new Option('--permission-mode <mode>', 'tool permission mode (default: "permissionMode" in ~/.tessera-code/config.json)').choices(['default', 'acceptEdits', 'edit', 'plan', 'bypass', 'dangerous']))
  .option('--thinking', 'force reasoning on for this run')
  .option('--no-thinking', 'force reasoning off for this run (faster)')
  .option('--repl', 'use the plain readline interface instead of the TUI')
  .action(async (promptParts: string[], opts) => {
    const prompt = promptParts.join(' ').trim() || undefined;
    if (opts.print && !prompt) throw new Error('--print requires a prompt');
    // "-r" without an id opens the session picker once the UI is up.
    const pickSession = opts.resume === true;
    if (pickSession && opts.print) throw new Error('--print needs a session id: tessera-code -p -r <id> (see `tessera-code sessions`)');
    // The UI that answers permission prompts is created after the app, so route through a late-bound function.
    let ask: PromptFn = async () => 'deny';
    const bridge: TuiBridge = {};
    const interactive = !opts.print && !opts.repl && process.stdin.isTTY === true;
    const tui = interactive ? Promise.all([import('react'), import('ink'), import('./ui/tui/App.js')]) : undefined;
    const [{ createApp }, config] = await Promise.all([import('./app.js'), import('./config.js')]);
    for (const file of await config.ensureGlobalDefaults()) {
      stderr.write(dim(`Created ${file} (API key (/auth), model, thinking, permission mode). Edit it to change the defaults.\n`));
    }
    const app = await createApp({
      cwd: process.cwd(),
      model: opts.model,
      resume: opts.continue ? true : pickSession ? undefined : opts.resume,
      permissionMode: opts.permissionMode === undefined ? undefined : config.parsePermissionMode(opts.permissionMode, '--permission-mode'),
      thinking: opts.thinking,
      prompt: (req) => ask(req),
      onDiff: (p, d) => bridge.onDiff?.(p, d),
      confirmTrust: (summary) => confirmTrust(summary, !opts.print && process.stdin.isTTY === true),
    });
    if (opts.print || opts.repl) for (const w of app.warnings) stderr.write(yellow(`⚠ ${w}\n`)); // the TUI shows them in its banner
    if (!app.projectTrusted) stderr.write(yellow('⚠ Ignoring untrusted hooks/MCP servers/allow rules in .tessera/settings.json\n'));
    try {
      /** 권한 요청 레이스: 원격(앱) 답변과 로컬 UI 답변 중 먼저 온 쪽이 이긴다. 원격 구독자가 없으면 로컬만. */
function permissionRace(req: PromptFn extends (r: infer R) => unknown ? R : never, local: PromptFn): Promise<import('./remote/protocol.js').Decision> {
  const remote = livePermission.ask?.(req);
  if (!remote) return local(req);
  return new Promise((resolve) => {
    let settled = false;
    const done = (d: import('./remote/protocol.js').Decision): void => {
      if (settled) return;
      settled = true;
      resolve(d);
    };
    remote.promise.then(done, () => done('deny'));
    local(req).then(
      (d) => {
        if (!settled) {
          livePermission.cancel?.(remote.id); // 로컬 선승: 앱 쪽 카드 정리(permission-done deny)
          done(d);
        }
      },
      () => {
        if (!settled) {
          livePermission.cancel?.(remote.id);
          done('deny');
        }
      },
    );
  });
}

if (opts.print) {
        await runPrint(app, prompt!);
        await app.close();
        // Don't linger for background work (the API's keep-alive pool, a title generation still streaming): the
        // session is already persisted (run() syncs and saves state before returning).
        process.exit(process.exitCode ?? 0);
      } else if (opts.repl || !process.stdin.isTTY) {
        const { Repl } = await import('./ui/repl.js');
        const repl = new Repl(app);
        // 원격 구독자가 있으면 앱에서도 승인 가능(레이스) — 먼저 답한 쪽이 이긴다
        ask = (req) => permissionRace(req, (r) => Repl.ask(repl.readline, r));
        await repl.start(pickSession ? '/resume' : prompt);
        await app.close();
        process.exit(process.exitCode ?? 0); // as -p: the session is persisted, nothing holds the shell
      } else {
        // 원격 구독자가 있으면 앱에서도 승인 가능(레이스) — 먼저 답한 쪽이 이긴다
        ask = (req) => permissionRace(req, (r) => (bridge.ask ? bridge.ask(r) : Promise.resolve('deny')));
        const [react, { render }, { TuiRoot }] = await tui!;
        // React is CommonJS: a bundled dynamic import exposes it under `default`.
        const { createElement } = (react as unknown as { default?: typeof react }).default ?? react;
        // A resumed conversation is drawn immediately, so it needs the markdown renderer before the first frame.
        if (app.agent.messages.length) await (await import('./ui/lazy-markdown.js')).loadMarkdown();
        // First run after an update: the release notes since the version last seen (a few ms; no network).
        const { whatsNew, markChangelogSeen } = await import('./changelog.js');
        const news = await whatsNew(VERSION);
        // Ink asks the terminal about the kitty keyboard protocol right away, but turns on raw mode only when the
        // input mounts. An answer arriving in between (VS Code answers instantly) was echoed by the tty as
        // "^[[?0u" and pushed the startup card down a line. In raw mode nothing is echoed; Ink still reads it.
        process.stdin.setRawMode(true);
        // Full screen (default): the alternate screen with mouse reporting; the mouse sequences are taken out of the
        // input before Ink reads it. Mouse reporting is turned off however the process ends.
        const [{ mouseInput, MOUSE_ON, MOUSE_OFF }, { default: onExit }] = await Promise.all([import('./ui/tui/mouse.js'), import('signal-exit')]);
        const mouse = app.config.fullscreen ? mouseInput(process.stdin, stdout) : undefined;
        if (mouse) {
          stdout.write(MOUSE_ON);
          // Also on a kill (SIGTERM, SIGHUP), where 'exit' never fires: the shell must not be left reporting clicks.
          onExit(() => void stdout.write(MOUSE_OFF), { alwaysLast: true });
        }
        const ink = render(createElement(TuiRoot, { core: app, bridge, initialPrompt: prompt, initialCommand: pickSession ? '/resume' : undefined, whatsNew: news, mouse }), {
          exitOnCtrlC: false,
          // Lets terminals that support it report shift+enter (newline) distinctly from enter.
          kittyKeyboard: { mode: 'auto' },
          ...(mouse ? { stdin: mouse.stdin, alternateScreen: true } : {}),
        });
        if (news) void markChangelogSeen(news.version).catch(() => {}); // shown once; /changelog shows it again
        await ink.waitUntilExit();
        if (mouse) stdout.write(MOUSE_OFF);
        await app.store.sync(app.agent);
        await app.saveState();
        const restart = app.restart;
        if (app.agent.messages.length && !restart) stdout.write(dim(`Resume with: tessera-code -r ${app.agent.sessionId.slice(0, 8)}${app.title ? `  (${app.title})` : ''}\n`));
        await app.close();
        if (restart) {
          // /update installed a new version and the terminal is restored: hand the session to a fresh process.
          const argv = process.argv.slice(1);
          const args: string[] = [];
          for (let i = 0; i < argv.length; i++) {
            const a = argv[i]!;
            if (a === '-r' || a === '--resume') {
              if (i + 1 < argv.length && !argv[i + 1]!.startsWith('-')) i++; // the old session id goes too
              continue;
            }
            if (a === '-c' || a === '--continue' || a.startsWith('--resume=')) continue;
            args.push(a);
          }
          if (restart.sessionId) args.push('-r', restart.sessionId);
          try {
            spawn(process.execPath, args, { stdio: 'inherit' });
          } catch {
            stdout.write(dim('Updated — start tessera-code again to use the new version.\n'));
          }
        }
        process.exit(); // don't linger for background work (MCP servers still starting, connection pool)
      }
    } finally {
      await app.close();
    }
  });

program
  .command('models')
  .description('list usable models: OpenCode Go (ZDR) and connected providers (<provider>/<model>)')
  .option('--refresh', 'refetch the catalog from models.dev')
  .action(async (opts) => {
    const [{ loadCatalog, modelIsZdr, usableModels }, { loadConfig }, { setProviderSettings, unknownProviderWarnings }] = await Promise.all([
      import('./providers/catalog.js'),
      import('./config.js'),
      import('./providers/registry.js'),
    ]);
    const { providers } = await loadConfig(process.cwd(), { trusted: false });
    setProviderSettings(providers);
    for (const w of unknownProviderWarnings(providers)) stderr.write(yellow(`⚠ ${w}\n`));
    for (const m of usableModels(await loadCatalog({ refresh: opts.refresh }))) {
      stdout.write(`${m.id.padEnd(40)} ${(modelIsZdr(m) ? 'ZDR' : 'non-ZDR').padEnd(8)} ${m.format.padEnd(9)} ctx ${formatTokens(m.context).padEnd(7)} $${m.cost.input}/$${m.cost.output} per 1M\n`);
    }
  });

program
  .command('serve')
  .description('keep running in the background and let a paired browser drive sessions (remote control; 127.0.0.1 only)')
  .option('--port <port>', 'port to listen on (default: "remote.port" in config.json, else 8723)', (v) => Number(v))
  .option('--forget-devices', 'unpair every paired browser before starting')
  .option('--relay <url>', 'relay HTTPS origin (e.g. https://relay.example.com); stored as "remote.relay" in config.json')
  .option('--relay-token <token>', 'relay token (use together with --relay; at least 32 characters, see `tessera-code relay`)')
  .option('--pairing-code <code>', 'pairing code issued at /serve registration (internal; used once, then fresh codes again)')
  .action(async (opts: { port?: number; forgetDevices?: boolean; relay?: string; relayToken?: string; pairingCode?: string }) => {
    if (opts.port !== undefined && !(Number.isInteger(opts.port) && opts.port >= 0 && opts.port <= 65535)) throw new Error('--port must be a port number');
    const { serve, parseRelayOptions, saveRelay } = await import('./remote/daemon.js');
    const relay = parseRelayOptions(opts);
    if (relay) await saveRelay(relay);
    await serve({ port: opts.port, forgetDevices: opts.forgetDevices, pairingCode: opts.pairingCode, log: (line) => stderr.write(`${line}\n`) });
    process.exit(); // MCP servers and pooled connections of closed sessions must not keep the process alive
  });

program
  .command('relay')
  .description('run the remote-control relay on a server (forwards end-to-end encrypted traffic; token in TESSERA_RELAY_TOKEN)')
  .option('--port <port>', 'port to listen on', (v) => Number(v), 8080)
  .option('--host <host>', 'address to listen on (keep 127.0.0.1 behind a TLS proxy such as Caddy)', '127.0.0.1')
  .option('--token-file <path>', 'read the relay token from a file (used when TESSERA_RELAY_TOKEN is not set; e.g. a systemd credential or a chmod 600 file)')
  .action(async (opts: { port: number; host: string; tokenFile?: string }) => {
    if (!(Number.isInteger(opts.port) && opts.port >= 0 && opts.port <= 65535)) throw new Error('--port must be a port number');
    // 토큰 우선순위: TESSERA_RELAY_TOKEN 환경변수 → --token-file → 오류
    let token = process.env.TESSERA_RELAY_TOKEN ?? '';
    if (!token && opts.tokenFile) {
      try {
        token = (await readFile(opts.tokenFile, 'utf8')).trim();
      } catch (e) {
        const err = e as NodeJS.ErrnoException;
        throw new Error(`Could not read --token-file ${opts.tokenFile}: ${err.code === 'ENOENT' ? 'no such file' : err.message}`);
      }
    }
    if (!token) throw new Error('Set TESSERA_RELAY_TOKEN (e.g. `openssl rand -base64 32`); the same value goes into "remote.relay.token" on your computer.');
    const { startRelay } = await import('./remote/relay.js');
    const log = (line: string) => stderr.write(`${new Date().toISOString()} ${line}\n`);
    const relay = await startRelay({ port: opts.port, host: opts.host, token, log });
    log(`tessera-code relay listening on ${opts.host}:${relay.port}`);
    await new Promise<void>((resolve) => {
      process.once('SIGINT', resolve);
      process.once('SIGTERM', resolve);
    });
    await relay.close();
  });

program
  .command('sessions')
  .description('list sessions for the current directory')
  .action(async () => {
    const { SessionStore } = await import('./session/store.js');
    for (const s of await SessionStore.list(process.cwd())) {
      stdout.write(`${s.id.slice(0, 8)}  ${dim(s.updatedAt.toISOString().slice(0, 16).replace('T', ' '))}  ${dim(`${String(s.messages).padStart(4)} msgs`)}  ${s.title}\n`);
    }
  });

const rootsCommand = program
  .command('roots')
  .description('manage the directories remote sessions may open in ("remote.roots" in ~/.tessera-code/config.json)');

rootsCommand
  .command('add <path...>')
  .description('allow one or more directories (must exist; ~ is expanded)')
  .action(async (paths: string[]) => {
    const { stat } = await import('node:fs/promises');
    const { homedir } = await import('node:os');
    const { resolve, join } = await import('node:path');
    const { readJson, GLOBAL_CONFIG } = await import('./config.js');
    const { saveRoots } = await import('./remote/daemon.js');
    const expand = (p: string) => (p === '~' || p.startsWith('~/') || p.startsWith('~\\') ? join(homedir(), p.slice(1)) : p);
    // Operates on the list saved in the config (the daemon falls back to the cwd when nothing is saved), so
    // adding a directory never silently persists the cwd into the config.
    const saved = ((await readJson(GLOBAL_CONFIG) as { remote?: { roots?: unknown } } | undefined)?.remote?.roots);
    const next = Array.isArray(saved) ? (saved as string[]).map((r) => resolve(expand(r))) : [];
    for (const p of paths) {
      const abs = resolve(expand(p));
      const info = await stat(abs).catch(() => null);
      if (!info?.isDirectory()) throw new Error(`Not a directory: ${abs}`);
      if (next.includes(abs)) {
        stderr.write(yellow(`already allowed: ${abs}\n`));
        continue;
      }
      next.push(abs);
      stdout.write(`${dim('＋')} ${abs}\n`);
    }
    await saveRoots(next);
    stdout.write(`Saved → ~/.tessera-code/config.json (${dim('restart "tessera-code serve" to apply')})\n`);
  });

rootsCommand
  .command('remove <path...>')
  .description('remove one or more directories from the allowed list')
  .action(async (paths: string[]) => {
    const { homedir } = await import('node:os');
    const { resolve, join } = await import('node:path');
    const { readJson, GLOBAL_CONFIG } = await import('./config.js');
    const { saveRoots } = await import('./remote/daemon.js');
    const expand = (p: string) => (p === '~' || p.startsWith('~/') || p.startsWith('~\\') ? join(homedir(), p.slice(1)) : p);
    // The guard looks at the list actually saved in the config, not the effective one: with nothing saved the
    // daemon falls back to the cwd, so "remove the last saved root" must still be refused instead of silently
    // re-adding the cwd.
    const saved = ((await readJson(GLOBAL_CONFIG) as { remote?: { roots?: unknown } } | undefined)?.remote?.roots);
    const current = Array.isArray(saved) ? (saved as string[]).map((r) => resolve(expand(r))) : [];
    const targets = paths.map((p) => resolve(expand(p)));
    const next = current.filter((r) => !targets.includes(r));
    for (const t of targets) {
      if (!current.includes(t)) throw new Error(`Not in the allowed list: ${t}`);
      stdout.write(`${dim('－')} ${t}\n`);
    }
    if (!next.length) throw new Error('At least one directory must remain allowed.');
    await saveRoots(next);
    stdout.write(`Saved → ~/.tessera-code/config.json (${dim('restart "tessera-code serve" to apply')})\n`);
  });

rootsCommand.action(async () => {
  const { remoteSettings } = await import('./remote/daemon.js');
  const roots = (await remoteSettings(process.cwd())).roots;
  for (const r of roots) stdout.write(`${r}\n`);
  if (!roots.length) stdout.write('(none)\n');
});

program
  .command('auth')
  .description('register the OpenCode Go API key (same as /auth; stored in ~/.tessera-code/config.json)')
  .argument('<key>')
  .action(async (key: string) => {
    const { checkApiKey, maskKey, saveApiKey } = await import('./config.js');
    const { apiFetch } = await import('./providers/net.js');
    const check = await checkApiKey(key.trim(), apiFetch);
    if (check === 'rejected') throw new Error(`OpenCode Go rejected ${maskKey(key.trim())}; nothing was saved.`);
    await saveApiKey(key.trim());
    stdout.write(`${check === 'ok' ? 'Verified and saved' : 'Saved (could not verify it now)'}: ${maskKey(key.trim())} → ~/.tessera-code/config.json\n`);
  });

program
  .command('update')
  .description('update to the latest release (from GitHub Releases, checksum-verified)')
  .option('--check', 'only say whether an update is available')
  .action(async (opts: { check?: boolean }) => {
    const { runUpdate } = await import('./update.js');
    process.exitCode = await runUpdate(VERSION, { check: opts.check }, { write: (t) => stdout.write(t) });
  });

program.parseAsync().catch((e: Error) => {
  stderr.write(red(`✗ ${e.message}\n`));
  process.exit(1);
});
