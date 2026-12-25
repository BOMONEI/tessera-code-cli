import { createInterface, type Interface } from 'node:readline/promises';
import { stdin, stdout } from 'node:process';
import type { App } from '../app.js';
import type { Decision, PermissionRequest } from '../permissions.js';
import { loadCommands, runCommand, type CommandResult } from '../commands.js';
import { complete, fsPathCandidates, pathTokenAt, splitFsToken } from './completion.js';
import { iconAnsi } from './logo.js';
import { VERSION } from '../version.js';
import { suggestFiles } from '../agent/attachments.js';
import { bold, colorDiff, cyan, dim, formatClock, formatTiming, formatTokens, formatUsage, red, toolLabel, toolPreview, yellow } from './format.js';

/** Plain readline front end (Phase 2). The Ink TUI supersedes it for interactive use. */
export class Repl {
  private rl: Interface;
  private abort?: AbortController;
  /** 마지막 이벤트가 text였는지 — 문단 띄우기 결정 */
  private inText = false;

  constructor(private app: App) {
    this.rl = createInterface({
      input: stdin,
      output: stdout,
      terminal: true,
      // Tab completes @-mentions with project files.
      // Tab completes /commands, their arguments, @files and earlier !commands (same rules as the TUI menu).
      completer: async (line: string): Promise<[string[], string]> => {
        try {
          const commands = await loadCommands(app.ctx.cwd, await app.listSkills());
          const name = /^\/(\S+)\s/.exec(line)?.[1];
          const args = name ? ((await commands.find((c) => c.name === name)?.suggest?.(app)) ?? []) : [];
          const c = complete(line, line.length, { commands, args: () => args, files: (q) => suggestFiles(app.ctx.cwd, q, 20), history: [] });
          if (c) return [c.items.map((i) => i.value), line.slice(c.start)];
          // Shell-style TAB on a path token (src/to| -> src/tools/): readline inserts the common prefix, then cycles.
          const at = pathTokenAt(line, line.length);
          if (at) {
            // Outside the project ("~/Docu", "/etc/mo"): list the real directory instead of the project file list.
            if (at.token.startsWith('~') || at.token.startsWith('/')) {
              const { dir, prefix, display } = splitFsToken(at.token);
              const names = await fsPathCandidates(dir, prefix);
              const matches = names.map((n) => display + n);
              if (matches.length) return [matches, at.token];
            } else {
              const rel = at.token.replace(/^\.\//, '');
              const matches = suggestFiles(app.ctx.cwd, rel, 30).filter((f) => f.startsWith(rel)).map((f) => (at.token.startsWith('./') ? './' + f : f));
              if (matches.length) return [matches, at.token];
            }
          }
          return [[], line];
        } catch {
          return [[], line];
        }
      },
    });
  }

  static async ask(rl: Interface, req: PermissionRequest): Promise<Decision> {
    stdout.write(`\n${yellow('⚠ Permission required:')} ${bold(req.title)}\n`);
    if (req.detail) stdout.write((req.tool === 'edit' ? colorDiff(req.detail) : dim(req.detail)) + '\n');
    const saved = req.saveRule ?? req.rule;
    const choices = req.sensitive ? '[y] once  [n] no' : `[y] once  [s] session (${saved})  [a] always (${saved})  [n] no`;
    const answer = (await rl.question(`${dim(choices)} > `)).trim().toLowerCase();
    if (req.sensitive) return answer === 'y' ? 'allow-once' : 'deny';
    return answer === 'y' || answer === '' ? 'allow-once' : answer === 's' ? 'allow-session' : answer === 'a' ? 'allow-always' : 'deny';
  }

  get readline(): Interface {
    return this.rl;
  }

  async start(initialPrompt?: string): Promise<void> {
    const { agent } = this.app;
    // TUI 프로세스 제어 소켓: serve 데몬이 이 TUI의 라이브 세션을 병합·중계한다
    const { startLiveControl } = await import('../remote/liveControl.js');
    startLiveControl(this.app);
    const info = [
      `${bold('tessera-code')} ${dim(`v${VERSION}`)}`,
      dim('Fast, precise coding agent'),
      '',
      `${dim('model ')} ${agent.model.id}${agent.model.reasoning ? dim(` · thinking ${agent.thinking ? (agent.thinkingAuto ? 'auto' : 'on') : 'off'}`) : ''}`,
      `${dim('cwd   ')} ${this.app.ctx.cwd}`,
    ];
    const icon = stdout.isTTY && (stdout.columns ?? 80) >= 64 ? iconAnsi() : [];
    for (let i = 0; i < Math.max(icon.length, info.length); i++) stdout.write(`  ${icon[i] ?? (icon.length ? ' '.repeat(12) : '')}   ${info[i] ?? ''}\n`);
    stdout.write(dim(`session ${agent.sessionId} · ${this.app.apiKeySource ? `key from ${this.app.apiKeySource}` : 'no API key: /auth <key>'} · /help for commands\n`));
    if (agent.messages.length) stdout.write(dim(`(resumed ${agent.messages.length} messages)\n`));

    // 원격(liveControl) 주도 턴의 이벤트도 TUI에 렌더한다 — 양쪽에서 같은 대화를 본다.
    const renderPassive = (ev: import('../agent/agent.js').AgentEvent): void => {
      if (!this.abort) this.renderEvent(ev); // 사용자 턴 중이면 이미 자기 렌더가 보고 있다
    };
    this.app.onPassiveEvents?.(renderPassive);

    this.rl.on('SIGINT', () => {
      if (this.abort) {
        this.abort.abort();
      } else {
        stdout.write('\n');
        this.rl.close();
      }
    });

    let next = initialPrompt;
    for (;;) {
      if (next === undefined) {
        try {
          next = await this.rl.question(`\n${cyan('›')} `);
        } catch {
          break; // readline closed (Ctrl+C / Ctrl+D)
        }
      }
      const input = next.trim();
      next = undefined;
      if (!input) continue;
      if (input.startsWith('/')) {
        if ((await this.command(input)) === 'exit') break;
        continue;
      }
      if (input.startsWith('!')) {
        const { output } = await this.app.shell(input.slice(1).trim());
        stdout.write(dim((output || '(no output)').replace(/^/gm, '  ')) + '\n' + dim('(shared with the model along with your next message)\n'));
        continue;
      }
      await this.turn(input);
    }
    this.rl.close();
  }

  /** 이벤트 1건을 TUI에 렌더 (사용자 턴과 원격 턴이 공유) */
  private renderEvent = (ev: import('../agent/agent.js').AgentEvent): void => {
    const { agent } = this.app;
    if (!this.inText) {
      if (ev.type === 'text') stdout.write('\n');
      this.inText = ev.type === 'text';
    }
    switch (ev.type) {
      case 'text':
        stdout.write(ev.text);
        break;
      case 'reasoning':
        break;
      case 'tool-call':
        this.inText = false;
            stdout.write(`\n${cyan('●')} ${toolLabel(ev.name, ev.input)}\n`);
            break;
      case 'tool-result':
        stdout.write(dim(toolPreview(ev.output).replace(/^/gm, '  ')) + '\n');
        break;
      case 'turn-finish':
        stdout.write(`\n${dim(`${formatTiming(ev)} · ${formatUsage(ev.usage)} · context ${formatTokens(agent.contextTokens)}/${formatTokens(agent.contextLimit)} · ${formatClock()}`)}\n`);
        this.inText = false;
        break;
      case 'info':
        stdout.write(dim(`${ev.text}\n`));
        break;
      case 'compacted':
        stdout.write(dim(`(context compacted from ${formatTokens(ev.before)} tokens)\n`));
        break;
      case 'error':
        stdout.write(`\n${red(`✗ ${ev.message}`)}\n`);
        this.inText = false;
        break;
    }
  };

  private async turn(input: string): Promise<void> {
    this.abort = new AbortController();
    this.inText = false;
    try {
      await this.app.turn(input, this.abort.signal, undefined, (ev) => this.renderEvent(ev));
      if (this.abort.signal.aborted) stdout.write(`\n${yellow('Interrupted.')}\n`);
    } finally {
      this.abort = undefined;
    }
  }

  private async command(line: string): Promise<'exit' | void> {
    try {
      let r: CommandResult = await runCommand(this.app, line);
      // Pickers become numbered lists.
      while (r.choose) {
        if (r.output) stdout.write(r.output + '\n');
        const { title, options, select } = r.choose;
        stdout.write(`${title}\n${options.map((o, i) => `  ${String(i + 1).padStart(2)}. ${o.label}${o.hint ? dim(`  ${o.hint}`) : ''}`).join('\n')}\n`);
        const answer = Number((await this.rl.question(dim('number (enter to cancel): '))).trim());
        if (!Number.isInteger(answer) || answer < 1 || answer > options.length) return;
        r = await select(answer - 1);
      }
      if (r.output) stdout.write(r.output + '\n');
      for (const d of r.diffs ?? []) stdout.write(`${d.path}\n${colorDiff(d.diff)}\n`);
      if (r.keyPrompt) stdout.write(dim(`${r.keyPrompt.title}: paste it in the next command, e.g. /auth <provider> <key>\n`));
      else if (r.input) stdout.write(dim(`Previous prompt: ${r.input}\n`));
      if (r.restart) stdout.write(dim('Restart tessera-code to use the new version.\n'));
      await this.app.saveState();
      if (r.prompt) await this.turn(r.prompt);
      if (r.exit) return 'exit';
    } catch (e) {
      stdout.write(red(`✗ ${(e as Error).message}\n`));
    }
  }
}
