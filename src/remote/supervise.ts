import { execFile } from 'node:child_process';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';

/**
 * OS 프로세스 감시(supervision): `tessera-code serve`를 launchd(macOS)/systemd(Linux)에 등록해
 * 크래시·외부 종료·재부팅 뒤에도 자동으로 되살아나게 한다 (docs/remote-reconnect-hardening.md 항목 6).
 * Windows는 자동 설치가 아직 없어 수동 안내만 한다.
 */

/** launchd/systemd 양쪽에서 같은 라벨을 쓴다(이 PC의 수동 plist도 이 라벨 — 재사용 필수). */
export const SERVE_LABEL = 'com.tessera.serve';

/** 명령 실행 주입점(테스트는 real launchd/systemd를 만지지 않게 이 자리에 fake를 넣는다). */
export type ExecRunner = (file: string, args: string[]) => Promise<{ stdout: string; stderr: string }>;

const defaultExec: ExecRunner = promisify(execFile) as unknown as ExecRunner;

export interface SuperviseOptions {
  /** 기본은 node:child_process execFile; 테스트에서 fake로 대체. */
  exec?: ExecRunner;
  platform?: NodeJS.Platform;
  home?: string;
  uid?: number;
}

const uidOf = (opts: SuperviseOptions): number => opts.uid ?? process.getuid?.() ?? 501;

/**
 * serve가 지금 OS 감시 아래 돌고 있는지: 감시자(launchd/systemd)에게 물어본다.
 * - macOS: `launchctl print gui/<uid>/com.tessera.serve` 성공(종료코드 0) = 등록됨
 * - Linux: `systemctl --user is-active com.tessera.serve`가 "active" = 실행 중
 * - Windows: 자동 설치가 없어 수동 관리("windows-manual")
 */
export async function supervised(opts: SuperviseOptions = {}): Promise<'launchd' | 'systemd' | 'windows-manual' | false> {
  const { platform = process.platform } = opts;
  if (platform === 'win32') return 'windows-manual';
  const run = opts.exec ?? defaultExec;
  if (platform === 'darwin') {
    try {
      await run('launchctl', ['print', `gui/${uidOf(opts)}/${SERVE_LABEL}`]);
      return 'launchd';
    } catch {
      return false;
    }
  }
  if (platform === 'linux') {
    try {
      const { stdout } = await run('systemctl', ['--user', 'is-active', SERVE_LABEL]);
      return stdout.trim() === 'active' ? 'systemd' : false;
    } catch {
      return false; // 미등록/비활성(is-active는 비활성일 때 종료코드 3으로 실패한다)
    }
  }
  return false;
}

/** 감시된 serve를 재시작한다: launchd는 kickstart -k(기존 프로세스 kill + 재기동), systemd는 restart. */
export async function restartSupervised(opts: SuperviseOptions = {}): Promise<void> {
  const { platform = process.platform } = opts;
  const run = opts.exec ?? defaultExec;
  if (platform === 'darwin') {
    await run('launchctl', ['kickstart', '-k', `gui/${uidOf(opts)}/${SERVE_LABEL}`]);
    return;
  }
  if (platform === 'linux') {
    await run('systemctl', ['--user', 'restart', SERVE_LABEL]);
    return;
  }
  throw new Error(supervisionUnsupported(platform));
}

/** 감시 중인 serve의 stderr 로그 파일 (macOS: ~/Library/Logs/tessera/serve.err.log, Linux: ~/.local/state/tessera/…). */
export function logFile(opts: Pick<SuperviseOptions, 'platform' | 'home'> = {}): string {
  const { platform = process.platform, home = homedir() } = opts;
  return platform === 'darwin'
    ? join(home, 'Library', 'Logs', 'tessera', 'serve.err.log')
    : join(home, '.local', 'state', 'tessera', 'serve.err.log');
}

const supervisionUnsupported = (platform: string) =>
  `Process supervision is not supported on ${platform} yet (docs/remote-reconnect-hardening.md item 6): run \`tessera-code serve\` in a terminal instead.`;

/**
 * serve를 OS 감시에 등록하고 바로 기동한다 (이미 같은 라벨이 등록돼 있으면 교체).
 * - macOS: LaunchAgents plist (KeepAlive + RunAtLoad) → bootout(기존 것 무시) → bootstrap
 * - Linux: systemd user unit (Restart=always) → daemon-reload → enable --now
 * - Windows: 지원 안 함(명확한 안내 메시지로 실패; 호출부가 detached spawn으로 폴백한다)
 */
export async function installSupervision(cwd: string, opts: SuperviseOptions = {}): Promise<void> {
  const { platform = process.platform, home = homedir() } = opts;
  const run = opts.exec ?? defaultExec;
  if (platform === 'darwin') {
    const plistPath = join(home, 'Library', 'LaunchAgents', `${SERVE_LABEL}.plist`);
    const stdoutPath = join(home, 'Library', 'Logs', 'tessera', 'serve.out.log');
    const stderrPath = logFile(opts);
    const plist = launchdPlist({
      label: SERVE_LABEL,
      execPath: process.execPath,
      entry: process.argv[1]!,
      workingDirectory: cwd,
      stdoutPath,
      stderrPath,
    });
    await mkdir(dirname(plistPath), { recursive: true });
    await mkdir(dirname(stderrPath), { recursive: true });
    await writeFile(plistPath, plist);
    const uid = uidOf(opts);
    // bootout은 미등록이면 실패하지만 그대로 무시: 목적은 "확실히 비운 뒤 bootstrap"
    await run('launchctl', ['bootout', `gui/${uid}/${SERVE_LABEL}`]).catch(() => {});
    await run('launchctl', ['bootstrap', `gui/${uid}`, plistPath]);
    return;
  }
  if (platform === 'linux') {
    const unitPath = join(home, '.config', 'systemd', 'user', `${SERVE_LABEL}.service`);
    const stdoutPath = join(home, '.local', 'state', 'tessera', 'serve.out.log');
    const stderrPath = logFile(opts);
    const unit = systemdUnit({
      execPath: process.execPath,
      entry: process.argv[1]!,
      workingDirectory: cwd,
      pathEnv: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      stdoutPath,
      stderrPath,
    });
    await mkdir(dirname(unitPath), { recursive: true });
    await mkdir(dirname(stderrPath), { recursive: true });
    await writeFile(unitPath, unit);
    await run('systemctl', ['--user', 'daemon-reload']);
    await run('systemctl', ['--user', 'enable', '--now', SERVE_LABEL]);
    return;
  }
  throw new Error(supervisionUnsupported(platform));
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** launchd plist 본문(순수 함수 — 테스트에서 KeepAlive/RunAtLoad/WorkingDirectory/라벨을 검증한다). */
export function launchdPlist(o: {
  label: string;
  execPath: string;
  entry: string;
  args?: string[];
  workingDirectory: string;
  stdoutPath: string;
  stderrPath: string;
}): string {
  const args = [o.execPath, o.entry, ...(o.args ?? ['serve'])];
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>${esc(o.label)}</string>
  <key>ProgramArguments</key>
  <array>
${args.map((a) => `    <string>${esc(a)}</string>`).join('\n')}
  </array>
  <key>KeepAlive</key>
  <true/>
  <key>RunAtLoad</key>
  <true/>
  <key>ThrottleInterval</key>
  <integer>10</integer>
  <key>WorkingDirectory</key>
  <string>${esc(o.workingDirectory)}</string>
  <key>StandardOutPath</key>
  <string>${esc(o.stdoutPath)}</string>
  <key>StandardErrorPath</key>
  <string>${esc(o.stderrPath)}</string>
</dict>
</plist>
`;
}

/** systemd user unit 본문(순수 함수 — ExecStart/Restart=always/WorkingDirectory를 검증한다). */
export function systemdUnit(o: {
  execPath: string;
  entry: string;
  args?: string[];
  workingDirectory: string;
  pathEnv: string;
  stdoutPath: string;
  stderrPath: string;
  restartSec?: number;
}): string {
  const args = [o.execPath, o.entry, ...(o.args ?? ['serve'])];
  const cmd = args.map(systemdEscape).join(' ');
  const restartSec = o.restartSec ?? 5;
  return `[Unit]
Description=tessera-code serve (remote-control daemon)

[Service]
ExecStart=${cmd}
WorkingDirectory=${systemdEscape(o.workingDirectory)}
Environment=PATH=${systemdEscape(o.pathEnv)}
Restart=always
RestartSec=${restartSec}
StandardOutput=append:${o.stdoutPath}
StandardError=append:${o.stderrPath}

[Install]
WantedBy=default.target
`;
}

/** systemd ExecStart/Environment 이스케이프: 공백·역슬래시·% 는 유닛 파서가 특별 취급한다. */
const systemdEscape = (s: string) => s.replace(/\\/g, '\\\\').replace(/ /g, '\\ ').replace(/%/g, '%%');

/** serve가 stderr에 찍는 페어링 URL들 — spawnServe.ts의 PAIR_URL과 같은 패턴. */
const PAIR_URL = /https?:\/\/\S*#\S+/g;

/**
 * 감시된 serve의 로그에서 페어링 URL을 골라낸다: 로그에는 누적되므로 "마지막" 출현이 최신이고,
 * relay URL(전화용, #d=…)이 local URL(#pair=…)보다 나중에 찍히므로 relay를 우선한다.
 */
export function pairingUrlsFromLog(text: string): { relay?: string; local?: string } {
  const found = [...text.matchAll(PAIR_URL)].map((m) => m[0]);
  const relay = [...found].reverse().find((u) => /#\w+=/.test(u) && !/#pair=/.test(u));
  return { ...(relay ? { relay } : {}), ...(found.length ? { local: found.at(-1) } : {}) };
}

/** 로그에서 `from` 오프셋 뒤(이번 기동분)만 잘라 마지막 ~200줄로 돌려준다 — 옛날 페어링 URL 재사용 방지. */
export async function freshLogTail(path: string, from: number): Promise<string> {
  const text = await readFile(path, 'utf8').catch(() => '');
  const fresh = from && text.length >= from ? text.slice(from) : text;
  return fresh.split('\n').slice(-200).join('\n');
}
