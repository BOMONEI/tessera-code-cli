import { mkdtempSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  SERVE_LABEL,
  freshLogTail,
  installSupervision,
  launchdPlist,
  logFile,
  pairingUrlsFromLog,
  restartSupervised,
  supervised,
  systemdUnit,
  type ExecRunner,
} from '../src/remote/supervise.js';

/** launchd/systemd를 만지지 않는 fake exec: 기록 + 스크립트된 응답. */
function fakeExec(behavior: (file: string, args: string[]) => Promise<{ stdout: string; stderr: string }> = async () => ({ stdout: '', stderr: '' })) {
  const calls: Array<{ file: string; args: string[] }> = [];
  const run: ExecRunner = async (file, args) => {
    calls.push({ file, args });
    return behavior(file, args);
  };
  return { calls, run };
}

describe('launchdPlist', () => {
  const plist = launchdPlist({
    label: 'com.tessera.serve',
    execPath: '/usr/local/bin/node',
    entry: '/opt/tessera/bin/tessera-code.js',
    workingDirectory: '/Users/me/projects/mark',
    stdoutPath: '/Users/me/Library/Logs/tessera/serve.out.log',
    stderrPath: '/Users/me/Library/Logs/tessera/serve.err.log',
  });

  it('carries the label, the node entry args and the serve argument', () => {
    expect(plist).toContain('<string>com.tessera.serve</string>');
    expect(plist).toContain('<string>/usr/local/bin/node</string>');
    expect(plist).toContain('<string>/opt/tessera/bin/tessera-code.js</string>');
    expect(plist).toContain('<string>serve</string>');
  });

  it('keeps the process alive across crashes and launches at load', () => {
    expect(plist).toContain('<key>KeepAlive</key>');
    expect(plist).toContain('<true/>');
    expect(plist).toContain('<key>RunAtLoad</key>');
    expect(plist).toContain('<integer>10</integer>');
  });

  it('points the working directory and logs at the paths given', () => {
    expect(plist).toContain('<key>WorkingDirectory</key>');
    expect(plist).toContain('<string>/Users/me/projects/mark</string>');
    expect(plist).toContain('<key>StandardErrorPath</key>');
    expect(plist).toContain('<string>/Users/me/Library/Logs/tessera/serve.err.log</string>');
  });
});

describe('systemdUnit', () => {
  const unit = systemdUnit({
    execPath: '/usr/bin/node',
    entry: '/opt/tessera/bin/tessera-code.js',
    workingDirectory: '/home/me/mark',
    pathEnv: '/usr/local/bin:/usr/bin:/bin',
    stdoutPath: '/home/me/.local/state/tessera/serve.out.log',
    stderrPath: '/home/me/.local/state/tessera/serve.err.log',
  });

  it('starts node with the entry and serve, always restarting after 5 s', () => {
    expect(unit).toContain('ExecStart=/usr/bin/node /opt/tessera/bin/tessera-code.js serve');
    expect(unit).toContain('Restart=always');
    expect(unit).toContain('RestartSec=5');
  });

  it('sets the working directory, PATH and the log files', () => {
    expect(unit).toContain('WorkingDirectory=/home/me/mark');
    expect(unit).toContain('Environment=PATH=/usr/local/bin:/usr/bin:/bin');
    expect(unit).toContain('StandardError=append:/home/me/.local/state/tessera/serve.err.log');
  });

  it('escapes spaces and % in paths (systemd unit parser)', () => {
    const escaped = systemdUnit({
      execPath: '/usr/bin/node',
      entry: '/my dir/tessera.js',
      workingDirectory: '/home/me/100% mine',
      pathEnv: '/usr/bin',
      stdoutPath: '/tmp/out',
      stderrPath: '/tmp/err',
    });
    expect(escaped).toContain('/my\\ dir/tessera.js');
    expect(escaped).toContain('/home/me/100%%\\ mine');
  });
});

describe('supervised', () => {
  it('reports launchd when launchctl print succeeds (macOS)', async () => {
    const { run, calls } = fakeExec();
    expect(await supervised({ exec: run, platform: 'darwin', uid: 501 })).toBe('launchd');
    expect(calls[0]).toEqual({ file: 'launchctl', args: ['print', 'gui/501/com.tessera.serve'] });
  });

  it('reports false when launchctl print fails (not installed)', async () => {
    const { run } = fakeExec(async () => {
      throw new Error('Could not find service');
    });
    expect(await supervised({ exec: run, platform: 'darwin', uid: 501 })).toBe(false);
  });

  it('reports systemd only when is-active says active (Linux)', async () => {
    const { run, calls } = fakeExec(async () => ({ stdout: 'active\n', stderr: '' }));
    expect(await supervised({ exec: run, platform: 'linux' })).toBe('systemd');
    expect(calls[0]).toEqual({ file: 'systemctl', args: ['--user', 'is-active', SERVE_LABEL] });
    const { run: inactive } = fakeExec(async () => {
      throw new Error('inactive'); // is-active exits 3 when the unit is inactive
    });
    expect(await supervised({ exec: inactive, platform: 'linux' })).toBe(false);
  });

  it('returns windows-manual without touching any exec (Windows has no auto-install yet)', async () => {
    const { run, calls } = fakeExec();
    expect(await supervised({ exec: run, platform: 'win32' })).toBe('windows-manual');
    expect(calls).toEqual([]);
  });
});

describe('installSupervision', () => {
  it('writes the plist and bootstraps it after a tolerated bootout (macOS)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'supervise-'));
    const { run, calls } = fakeExec(async (file, args) => {
      if (file === 'launchctl' && args[0] === 'bootout') throw new Error('not bootstrapped yet'); // 미등록: 무시돼야 한다
      return { stdout: '', stderr: '' };
    });
    await installSupervision('/Users/me/mark', { exec: run, platform: 'darwin', home, uid: 501 });
    const plist = await readFile(join(home, 'Library', 'LaunchAgents', 'com.tessera.serve.plist'), 'utf8');
    expect(plist).toContain('com.tessera.serve');
    expect(plist).toContain('/Users/me/mark');
    expect(calls.map((c) => [c.file, c.args[0]])).toEqual([
      ['launchctl', 'bootout'],
      ['launchctl', 'bootstrap'],
    ]);
  });

  it('writes the unit and runs daemon-reload + enable --now (Linux)', async () => {
    const home = mkdtempSync(join(tmpdir(), 'supervise-'));
    const { run, calls } = fakeExec();
    await installSupervision('/home/me/mark', { exec: run, platform: 'linux', home });
    const unit = await readFile(join(home, '.config', 'systemd', 'user', 'com.tessera.serve.service'), 'utf8');
    expect(unit).toContain('Restart=always');
    expect(calls.map((c) => `${c.file} ${c.args.join(' ')}`)).toEqual([
      'systemctl --user daemon-reload',
      'systemctl --user enable --now com.tessera.serve',
    ]);
  });

  it('fails with a clear message on Windows instead of pretending', async () => {
    const { run, calls } = fakeExec();
    await expect(installSupervision('C:\\me', { exec: run, platform: 'win32', home: 'C:\\me' })).rejects.toThrow(/not supported/);
    expect(calls).toEqual([]);
  });
});

describe('restartSupervised', () => {
  it('kickstarts the launchd job (macOS) and restarts the unit (Linux)', async () => {
    const mac = fakeExec();
    await restartSupervised({ exec: mac.run, platform: 'darwin', uid: 501 });
    expect(mac.calls[0]).toEqual({ file: 'launchctl', args: ['kickstart', '-k', 'gui/501/com.tessera.serve'] });
    const linux = fakeExec();
    await restartSupervised({ exec: linux.run, platform: 'linux' });
    expect(linux.calls[0]).toEqual({ file: 'systemctl', args: ['--user', 'restart', SERVE_LABEL] });
  });
});

describe('pairingUrlsFromLog', () => {
  it('prefers the relay URL (the phone one) and otherwise the last local URL', () => {
    const both = pairingUrlsFromLog(
      '  this computer: http://127.0.0.1:8723/#pair=OLD\n  phone (scan): https://relay.example.com/#d=did&k=pub&p=code\n',
    );
    expect(both.relay).toBe('https://relay.example.com/#d=did&k=pub&p=code');
    const localOnly = pairingUrlsFromLog('  this computer: http://127.0.0.1:8723/#pair=AB12\n');
    expect(localOnly).toEqual({ local: 'http://127.0.0.1:8723/#pair=AB12' });
    expect(pairingUrlsFromLog('no pairing line yet')).toEqual({});
  });

  it('picks the newest occurrence when a log holds several rounds', () => {
    const r = pairingUrlsFromLog(
      '  phone (scan): https://relay.example.com/#d=old&k=old&p=old\n  this computer: http://127.0.0.1:8723/#pair=NEW\n  phone (scan): https://relay.example.com/#d=new&k=new&p=new\n',
    );
    expect(r.relay).toBe('https://relay.example.com/#d=new&k=new&p=new');
  });
});

describe('freshLogTail', () => {
  it('returns only the bytes appended after the offset (stale pairing URLs stay out)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'supervise-log-'));
    const path = join(dir, 'serve.err.log');
    const first = 'old run: http://127.0.0.1:8723/#pair=OLD\n';
    writeFileSync(path, first);
    expect(await freshLogTail(path, 0)).toContain('#pair=OLD');
    writeFileSync(path, `${first}new run: http://127.0.0.1:8723/#pair=NEW\n`);
    expect(await freshLogTail(path, first.length)).toBe('new run: http://127.0.0.1:8723/#pair=NEW\n');
  });

  it('returns an empty string for a log that does not exist yet', async () => {
    expect(await freshLogTail('/nonexistent/tessera/serve.err.log', 0)).toBe('');
  });
});

describe('logFile', () => {
  it('matches the paths the plist and unit files point at', () => {
    // Windows의 path.join은 \를 쓰므로 구분자를 정규화해 비교한다 (logFile은 darwin/linux에서만 쓰인다)
    const norm = (p: string) => p.replaceAll('\\', '/');
    expect(norm(logFile({ platform: 'darwin', home: '/Users/me' }))).toBe('/Users/me/Library/Logs/tessera/serve.err.log');
    expect(norm(logFile({ platform: 'linux', home: '/home/me' }))).toBe('/home/me/.local/state/tessera/serve.err.log');
  });
});
