import { spawn } from 'node:child_process';
import { remoteSettings } from './daemon.js';

/** `GET /api/sessions` needs a paired device's token, so *any* HTTP answer on the port (200/401/…) proves
 *  a `tessera-code serve` is listening there; only a refused connection or a timeout says it is not. */
export async function serveRunning(port: number): Promise<boolean> {
  try {
    await fetch(`http://127.0.0.1:${port}/api/sessions`, { signal: AbortSignal.timeout(1500) });
    return true;
  } catch {
    return false;
  }
}

/** 이미 떠 있는 serve를 내린다(포트 점유 프로세스 종료): 재실행 시 기존 페어링 폐기 + 새 QR 발급용. */
export async function stopServe(port: number): Promise<void> {
  const { execFile } = await import('node:child_process');
  const { promisify } = await import('node:util');
  const run = promisify(execFile);
  try {
    const { stdout } = await run('lsof', ['-t', '-iTCP:' + port, '-sTCP:LISTEN']);
    for (const pid of stdout.split('\n').filter(Boolean)) {
      try {
        process.kill(Number(pid), 'SIGTERM');
      } catch {
        /* already gone */
      }
    }
  } catch {
    return; // lsof 실패(또는 점유 없음) — serveRunning 재확인은 호출부가 한다
  }
  // 포트가 실제로 열리기를 대기(최대 5초)
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 500));
    if (!(await serveRunning(port))) return;
  }
}

/** The pairing URLs `serve` logs to stderr: the local one (`…/#pair=…`) and, with a relay, the phone one
 *  (`…/#d=…&k=…&p=…`). The phone's is the one worth a QR code, so it wins when both appear. */
const PAIR_URL = /https?:\/\/\S*#\S+/g;

/** The child surface spawnDetachedServe needs (spawn returns unions whose intersection confuses TS; tests fake it). */
interface ServeChild {
  pid: number;
  unref(): void;
  on(event: string, cb: () => void): unknown;
  off(event: string, cb: () => void): unknown;
  stderr?: { on(event: 'data', cb: (chunk: Buffer | string) => void): unknown; off(event: 'data', cb: (chunk: Buffer | string) => void): unknown };
}
type ServeSpawn = (execPath: string, args: string[], opts: Record<string, unknown>) => ServeChild;

export interface SpawnServeOptions {
  execPath?: string;
  entry?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  spawnImpl?: ServeSpawn;
}

export interface SpawnedServe {
  pid: number;
  /** The full pairing URL the detached serve printed (relay one when set, else the local one). */
  url: string;
}

/**
 * Starts `tessera-code serve` detached: its own process (its own group on Windows), stdin closed and `unref()`ed, so
 * it outlives the TUI and the terminal. Waits up to `timeoutMs` for the pairing URL it prints on stderr, because
 * that URL (relay URL + fragment, or the local one) is what the phone pairs through — one-time, valid 10 minutes.
 */
export async function spawnDetachedServe(opts: SpawnServeOptions = {}): Promise<SpawnedServe> {
  const { execPath = process.execPath, entry = process.argv[1]!, args = ['serve'], env = process.env, timeoutMs = 15_000, spawnImpl = spawn as ServeSpawn } = opts;
  // execArgv is copied so the dev flow (`npm run dev` → tsx) spawns the same TypeScript entry the same way.
  const child = spawnImpl(execPath, [entry, ...args], {
    detached: true,
    stdio: ['ignore', 'ignore', 'pipe'],
    env,
    execArgv: process.execArgv,
    windowsHide: true,
  });
  child.unref();
  let buf = '';
  const url = await new Promise<string>((done) => {
    const onData = (chunk: Buffer | string) => {
      buf += chunk.toString();
      const found = [...buf.matchAll(PAIR_URL)].map((m) => m[0]);
      // The relay URL comes after the local one in the log ("phone (scan)"), so prefer the one with an e2e fragment.
      const relay = found.find((u) => /#\w+=/.test(u) && !/#pair=/.test(u));
      if (relay) finish(relay);
      else if (found[0] && !settled) {
        // The relay line (if any) usually follows the local one: settle briefly before using the local URL.
        clearTimeout(settle);
        settle = setTimeout(() => finish(found[0]!), 300);
      }
    };
    const timer = setTimeout(() => finish(undefined), timeoutMs);
    let settle: NodeJS.Timeout;
    let settled = false;
    const onError = () => finish(undefined);
    const cleanup = () => {
      clearTimeout(timer);
      clearTimeout(settle);
      child.stderr?.off('data', onData);
      child.off('error', onError);
    };
    const finish = (u: string | undefined) => {
      if (settled) return;
      settled = true;
      cleanup();
      done(u ?? '');
    };
    child.stderr?.on('data', onData);
    child.on('error', onError);
  });
  if (!url) throw new Error('serve started in the background, but no pairing URL appeared within 15 s; check the serve terminal.');
  return { pid: child.pid, url };
}

/** The pairing URL as a terminal QR code (the same renderer `serve` itself uses). */
export async function qrFor(url: string): Promise<string> {
  const { renderUnicodeCompact } = await import('uqr');
  return renderUnicodeCompact(url, { border: 2 });
}
