import { access, constants, mkdir, readFile } from 'node:fs/promises';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { execFileSync } from 'node:child_process';
import type { App } from './app.js';
import { BASE_URL, HOME_DIR } from './config.js';
import { findModel, modelIsZdr } from './providers/catalog.js';
import { apiFetch } from './providers/net.js';
import { shellPrefix } from './shellpath.js';

export interface Check {
  ok: boolean | 'warn';
  name: string;
  detail: string;
}

function has(cmd: string): boolean {
  if (process.platform === 'win32') {
    try {
      execFileSync('where', [cmd], { stdio: 'ignore' });
      return true;
    } catch {
      return false;
    }
  }
  try {
    execFileSync('/bin/sh', ['-c', `command -v ${cmd}`], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/** Environment checks for /doctor. One request to the models endpoint verifies network and API key (no model usage). */
export async function runDoctor(app: App): Promise<Check[]> {
  const checks: Check[] = [];
  const major = Number(process.versions.node.split('.')[0]);
  checks.push({ ok: major >= 22, name: 'Node.js', detail: `v${process.versions.node}${major >= 22 ? '' : ' (22+ required)'}` });

  const started = Date.now();
  if (!app.agent.apiKey) checks.push({ ok: false, name: 'OpenCode Go API', detail: 'no API key registered — run /auth <key>' });
  else try {
    const r = await apiFetch(`${BASE_URL}/models`, { headers: { authorization: `Bearer ${app.agent.apiKey}` }, signal: AbortSignal.timeout(10_000) });
    const ms = Date.now() - started;
    if (r.ok) checks.push({ ok: true, name: 'OpenCode Go API', detail: `reachable, key accepted (${ms} ms) · key from ${app.apiKeySource}` });
    else checks.push({ ok: false, name: 'OpenCode Go API', detail: `HTTP ${r.status}${r.status === 401 ? ' — the API key was rejected (register another with /auth <key>)' : ''} · key from ${app.apiKeySource}` });
  } catch (e) {
    checks.push({ ok: false, name: 'OpenCode Go API', detail: `unreachable: ${(e as Error).message}` });
  }

  const model = app.agent.model;
  const nonZdr = modelIsZdr(model) ? [] : [model.id];
  // Another provider's non-ZDR model is the user's choice (warned about), so it is a warning, not a failure.
  checks.push({ ok: nonZdr.length ? 'warn' : true, name: 'Models (ZDR)', detail: `${model.id}${nonZdr.length ? ` · not ZDR: ${nonZdr.join(', ')}` : ''} · every request goes to this model (no fallback)` });

  const catalogFile = join(HOME_DIR, 'cache', 'models.json');
  const age = existsSync(catalogFile) ? (Date.now() - statSync(catalogFile).mtimeMs) / 3_600_000 : undefined;
  checks.push({ ok: app.catalog.length > 0, name: 'Model catalog', detail: `${app.catalog.length} models${age !== undefined ? `, cached ${age.toFixed(1)}h ago` : ''}` });

  try {
    await mkdir(HOME_DIR, { recursive: true });
    await access(HOME_DIR, constants.W_OK);
    checks.push({ ok: true, name: 'Data directory', detail: `${HOME_DIR} writable` });
  } catch {
    checks.push({ ok: false, name: 'Data directory', detail: `${HOME_DIR} is not writable` });
  }

  let git = 'not a git repository';
  try {
    git = `branch ${execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: app.ctx.cwd, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim()}`;
  } catch {
    // not a repository
  }
  checks.push({ ok: has('git') ? true : 'warn', name: 'git', detail: has('git') ? git : 'git not installed (file list and branch info disabled)' });

  if (process.platform === 'win32') {
    const shell = await shellPrefix();
    checks.push(
      shell.label === 'bash'
        ? { ok: true, name: 'Shell (bash tool)', detail: `bash at ${shell.argv[0]} — commands run with bash semantics` }
        : { ok: 'warn', name: 'Shell (bash tool)', detail: 'no Git Bash found: commands run in cmd.exe; install Git for Windows so bash works' },
    );
  }

  const settings = join(app.ctx.cwd, '.tessera', 'settings.json');
  checks.push({
    ok: existsSync(settings) && !app.projectTrusted ? 'warn' : true,
    name: 'Project settings',
    detail: existsSync(settings) ? `.tessera/settings.json${app.projectTrusted ? '' : ' (hooks/MCP/allow ignored: not trusted)'}` : 'none',
  });

  await app.mcpReady;
  for (const s of app.mcpStatus) checks.push({ ok: s.ok, name: `MCP ${s.name}`, detail: s.ok ? `${s.tools.length} tools` : s.error ?? 'failed' });
  for (const w of app.warnings) checks.push({ ok: 'warn', name: 'Config', detail: w });

  const truecolor = /truecolor|24bit/i.test(process.env.COLORTERM ?? '');
  const terminalName = process.env.TERM_PROGRAM ?? (process.platform === 'win32' && process.env.WT_SESSION ? 'Windows Terminal' : process.env.TERM) ?? 'unknown';
  checks.push({ ok: truecolor ? true : 'warn', name: 'Terminal', detail: `${terminalName} ${process.stdout.columns ?? '?'}×${process.stdout.rows ?? '?'}${truecolor ? ', truecolor' : ', no truecolor (icon colors approximated)'}` });

  const clip = process.platform === 'win32' ? has('clip') : process.platform === 'darwin' ? has('pbcopy') : has('wl-copy') || has('xclip') || has('xsel');
  checks.push({ ok: clip ? true : 'warn', name: 'Clipboard', detail: clip ? 'available for /copy' : 'no clipboard tool; /copy falls back to OSC 52' });

  const compaction = await compactionStats();
  checks.push({ ok: true, name: 'Compaction', detail: compaction ?? 'none logged yet (the log is ~/.tessera-code/compaction-log.jsonl)' });
  const memos = app.memos().length;
  checks.push({ ok: true, name: 'Session memos', detail: memos ? `${memos} memo${memos > 1 ? 's' : ''} in this session (/memo)` : 'none in this session' });

  checks.push(copyOnSelect());

  const editor = process.env.VISUAL ?? process.env.EDITOR;
  checks.push({ ok: editor ? true : 'warn', name: 'Editor (ctrl+g)', detail: editor ?? '$EDITOR not set; using vi' });
  checks.push(...(await remoteChecks(app.ctx.cwd)));
  return checks;
}

/**
 * 원격 제어(serve/relay) 진단 — P1-8. serve는 별도 프로세스라 doctor가 메모리를 볼 수 없다:
 * 데몬이 주기적으로 쓰는 상태 파일(~/.tessera-code/remote-status.json)을 읽고, 나머지는
 * 포트 프로브·감시 여부·설정으로 판정한다. 테스트를 위해 판정 입력을 주입할 수 있게 분리했다.
 */
export interface RemoteDiagnostics {
  port: number;
  /** 127.0.0.1:port에 serve가 응답하는가 (HTTP 프루브 — 401이어도 "실행 중"이다) */
  serving: boolean;
  /** 프로세스 감시 방식 — 미설치면 false */
  supervision: 'launchd' | 'systemd' | 'windows-manual' | false;
  /** 데몬이 기록한 relay 링크 상태 (상태 파일이 없으면 undefined) */
  link?: { connected?: boolean; lastRecvAt?: number; reconnects?: number; refusals?: Array<{ reason?: string; status?: number; at: number }> };
  /** 상태 파일의 기록 시각 — 멈춰 있으면 serve가 죽은 것이다 */
  statusUpdatedAt?: number;
  relayUrl?: string;
  /** remote.json에 남은 페어링 기기 수 */
  pairedDevices?: number;
}

export async function gatherRemoteDiagnostics(cwd: string): Promise<RemoteDiagnostics> {
  const { remoteSettings, DEVICES_FILE } = await import('./remote/daemon.js');
  const { serveRunning } = await import('./remote/spawnServe.js');
  const { supervised } = await import('./remote/supervise.js');
  const out: RemoteDiagnostics = { port: 8723, serving: false, supervision: false };
  try {
    const s = await remoteSettings(cwd);
    out.port = s.port;
    out.relayUrl = s.relay?.url;
  } catch {
    /* 설정 오류 — 아래 체크가 기본값으로 안내한다 */
  }
  out.serving = await serveRunning(out.port).catch(() => false);
  out.supervision = await supervised().catch(() => false);
  try {
    out.link = JSON.parse(await readFile(join(HOME_DIR, 'remote-status.json'), 'utf8')) as RemoteDiagnostics['link'];
    out.statusUpdatedAt = (out.link as { updatedAt?: number } | undefined)?.updatedAt;
  } catch {
    /* 상태 파일 없음 — serve가 아직 감시 기록을 남긴 적 없음 */
  }
  try {
    const devices = JSON.parse(await readFile(DEVICES_FILE, 'utf8')) as { devices?: unknown[] };
    out.pairedDevices = Array.isArray(devices.devices) ? devices.devices.length : undefined;
  } catch {
    /* remote.json 없음 */
  }
  return out;
}

/** 진단 결과 → doctor 체크 행. 입력은 gatherRemoteDiagnostics가 모은다(테스트에서 직접 주입 가능). */
export function remoteCheckRows(d: RemoteDiagnostics, now = Date.now()): Check[] {
  const checks: Check[] = [];
  const sup = d.supervision;
  checks.push({
    ok: d.serving,
    name: 'Remote serve',
    detail: d.serving
      ? `listening on 127.0.0.1:${d.port}${sup ? `, supervised (${sup})` : ''}`
      : `not running on 127.0.0.1:${d.port} — run /serve (감시 설치 포함)`,
  });
  checks.push({
    ok: d.serving && sup ? true : sup ? 'warn' : d.serving ? 'warn' : 'warn',
    name: 'Remote supervision',
    detail: sup
      ? `${sup} — 크래시·외부 종료 시 자동 재시작`
      : d.serving
        ? 'not installed — /serve를 다시 실행하면 설치된다'
        : 'n/a — serve가 실행 중이 아니다',
  });
  checks.push({
    ok: d.relayUrl ? true : 'warn',
    name: 'Remote relay',
    detail: d.relayUrl ?? 'relay not configured — /serve가 기본 relay를 설정한다',
  });
  const stale = d.statusUpdatedAt !== undefined && now - d.statusUpdatedAt > 15_000;
  if (d.link && !stale) {
    const ago = d.link.lastRecvAt ? `${Math.round((now - d.link.lastRecvAt) / 1000)}s` : 'unknown';
    checks.push({
      ok: d.link.connected ? true : 'warn',
      name: 'Remote relay link',
      detail: d.link.connected
        ? `connected · last relay data ${ago} ago · ${d.link.reconnects ?? 0} reconnects`
        : 'disconnected — 데몬이 재연결을 시도 중이다',
    });
    const refusal = d.link.refusals?.[0];
    if (refusal) {
      checks.push({
        ok: 'warn',
        name: 'Account refusals',
        detail: `최근 거부: ${refusal.reason ?? 'unknown'}${refusal.status ? ` (HTTP ${refusal.status})` : ''} — 재로그인이 필요할 수 있다 (/sync login)`,
      });
    }
  } else if (d.statusUpdatedAt !== undefined && stale) {
    checks.push({
      ok: 'warn',
      name: 'Remote relay link',
      detail: `상태 파일이 멈췄다 (${Math.round((now - d.statusUpdatedAt) / 1000)}s 전 마지막 기록) — serve가 비정상 종료했을 수 있다`,
    });
  } else if (d.serving) {
    checks.push({ ok: 'warn', name: 'Remote relay link', detail: '상태 파일이 없다 — 구버전 serve다 (tessera update)' });
  }
  if (d.pairedDevices !== undefined) checks.push({ ok: true, name: 'Paired devices', detail: `${d.pairedDevices} device(s) in remote.json` });
  return checks;
}

export async function remoteChecks(cwd: string): Promise<Check[]> {
  return remoteCheckRows(await gatherRemoteDiagnostics(cwd));
}

/**
 * Copying output by dragging over it is the terminal's job: printed output lives in the terminal's scrollback,
 * where the app cannot see the selection. Reports whether this terminal copies a selection by itself.
 */
/** Totals from the compaction-quality log the app writes after compacting turns. */
async function compactionStats(): Promise<string | undefined> {
  try {
    const raw = await readFile(join(HOME_DIR, 'compaction-log.jsonl'), 'utf8');
    const reads: number[] = [];
    for (const line of raw.split('\n')) {
      try {
        const e = JSON.parse(line) as { reads?: unknown };
        if (typeof e.reads === 'number') reads.push(e.reads);
      } catch {
        // skip broken lines
      }
    }
    if (!reads.length) return undefined;
    const avg = reads.reduce((a, b) => a + b, 0) / reads.length;
    return `${reads.length} compaction${reads.length > 1 ? 's' : ''} logged · avg ${avg.toFixed(1)} reads after each (max ${Math.max(...reads)})`;
  } catch {
    return undefined;
  }
}

export function copyOnSelect(env = process.env, home = homedir(), platform = process.platform): Check {
  const name = 'Copy on select';
  switch (env.TERM_PROGRAM) {
    case 'vscode': {
      const base = platform === 'win32' ? (env.APPDATA ?? join(home, 'AppData', 'Roaming')) : platform === 'linux' ? join(home, '.config') : join(home, 'Library', 'Application Support');
      const dirs = ['Code', 'Code - Insiders', 'Cursor', 'VSCodium'].map((d) => join(base, d, 'User', 'settings.json'));
      const on = dirs.some((f) => {
        try {
          return /"terminal\.integrated\.copyOnSelection"\s*:\s*true/.test(readFileSync(f, 'utf8'));
        } catch {
          return false;
        }
      });
      return on
        ? { ok: true, name, detail: 'VS Code copies dragged selections' }
        : { ok: 'warn', name, detail: 'VS Code: set "terminal.integrated.copyOnSelection": true to copy by dragging (or cmd+c, /copy)' };
    }
    case 'iTerm.app':
      return { ok: true, name, detail: 'iTerm2 copies selections (Settings → General → Selection)' };
    case 'ghostty':
    case 'WezTerm':
      return { ok: true, name, detail: `${env.TERM_PROGRAM} copies selections by default` };
    case 'Apple_Terminal':
      return { ok: 'warn', name, detail: 'Terminal.app cannot copy on select; use cmd+c after selecting, or /copy' };
    default:
      return { ok: 'warn', name, detail: 'depends on the terminal; use its copy key after selecting, or /copy' };
  }
}

export function formatChecks(checks: Check[]): string {
  return checks.map((c) => `${c.ok === true ? '✓' : c.ok === 'warn' ? '!' : '✗'} ${c.name.padEnd(18)} ${c.detail}`).join('\n');
}
