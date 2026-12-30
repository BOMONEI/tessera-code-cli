import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import { chmod, mkdir, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { GLOBAL_CONFIG, HOME_DIR, saveGlobalSetting, type AccountState } from '../config.js';
import { accountRefreshDue, refreshAccount } from '../account.js';
import { SessionController } from './controller.js';
import { Devices } from './devices.js';
import type { Decision, Sequenced, SessionList, SessionState, StoredSession } from './protocol.js';
import { readLiveRegistry, tuiRequest, tuiSubscribe, type LiveEntry } from './liveControl.js';
import { startServer, type Hub } from './server.js';
import type { Link } from './link.js';

export const DEFAULT_PORT = 8723;
/** Sessions open at once (each may start MCP servers). */
const MAX_SESSIONS = 8;
export const DEVICES_FILE = join(HOME_DIR, 'remote.json');

export interface RemoteSettings {
  port: number;
  /** Directories (and everything under them) where the remote app may open sessions. */
  roots: string[];
  /** The relay (`tessera-code relay` on a server) that makes this computer reachable from anywhere. */
  relay?: { url: string; token: string };
}

const expand = (p: string) => (p === '~' || p.startsWith('~/') || p.startsWith('~\\') ? join(homedir(), p.slice(1)) : p);

/** "remote": { "port", "roots", "relay" } from ~/.tessera-code/config.json (the user's own file only, never a project's). */
export async function remoteSettings(cwd: string): Promise<RemoteSettings> {
  let remote: { port?: unknown; roots?: unknown; relay?: unknown } = {};
  if (existsSync(GLOBAL_CONFIG)) remote = ((JSON.parse(await readFile(GLOBAL_CONFIG, 'utf8')) as { remote?: object }).remote ?? {}) as typeof remote;
  const port = remote.port ?? DEFAULT_PORT;
  if (!Number.isInteger(port) || (port as number) < 0 || (port as number) > 65535) throw new Error(`Invalid "remote.port" in config: ${JSON.stringify(port)}`);
  // An empty "roots" (saved by an earlier run, or cleared by hand) behaves like an absent one: sessions open in
  // the serve directory — the error it used to raise made serve unstartable until the file was edited by hand.
  const roots = Array.isArray(remote.roots) && remote.roots.length ? remote.roots : [cwd];
  if (remote.roots !== undefined && !Array.isArray(remote.roots)) throw new Error('Invalid "remote.roots" in config: use a list of directories.');
  if (roots.some((r) => typeof r !== 'string')) throw new Error('Invalid "remote.roots" in config: use a list of directories.');
  return { port: port as number, roots: (roots as string[]).map((r) => resolve(expand(r))), ...(remote.relay === undefined ? {} : { relay: relaySettings(remote.relay) }) };
}

/** 계정 등록 없이 /serve가 바로 쓰는 기본 relay (배포 토큰; E2E라 유출돼도 채널 수립 불가). */
export const DEFAULT_PAIR_HOST = 'https://tessera.20120816.xyz';

export const DEFAULT_RELAY = {
  url: 'https://relay.20120816.xyz',
  token: 'QOESw78rZPUxm7OX/cTbDjBQSt9EFYbP3l1w1Z2c9JI=',
};

export function relaySettings(value: unknown): { url: string; token: string } {
  const r = (value ?? {}) as { url?: unknown; token?: unknown };
  if (typeof r.url !== 'string' || typeof r.token !== 'string' || !r.token) throw new Error('Invalid "remote.relay" in config: use { "url": "https://…", "token": "…" }.');
  let url: URL;
  try {
    url = new URL(r.url);
  } catch {
    throw new Error(`Invalid "remote.relay.url" in config: ${r.url}`);
  }
  // The pages a phone opens there hold its keys: only HTTPS, except a relay on this computer (testing).
  const local = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
  if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw new Error('"remote.relay.url" must start with https://');
  return { url: url.origin, token: r.token };
}

/**
 * Validates `serve --relay/--relay-token`: both must be given together, the URL follows the same rules as
 * "remote.relay.url" in config.json (HTTPS, except localhost for testing) and the token is at least 32 characters,
 * like `tessera-code relay` requires. Returns the normalized relay, or undefined when neither option is given.
 */
export function parseRelayOptions(opts: { relay?: string; relayToken?: string }): { url: string; token: string } | undefined {
  if ((opts.relay === undefined) !== (opts.relayToken === undefined)) {
    throw new Error('--relay and --relay-token must be used together: `tessera-code serve --relay https://relay.example.com --relay-token <token>`');
  }
  if (opts.relay === undefined) return undefined;
  const token = opts.relayToken as string;
  if (token.length < 32) throw new Error('The relay token must be at least 32 characters (e.g. `openssl rand -base64 32`).');
  const { url } = relaySettings({ url: opts.relay, token });
  return { url, token };
}

/** Saves the relay as "remote.relay" in ~/.tessera-code/config.json (read-modify-write, atomic like saveApiKey). */
export async function saveRelay(relay: { url: string; token: string }): Promise<void> {
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(await readFile(GLOBAL_CONFIG, 'utf8'));
  } catch (e) {
    if (existsSync(GLOBAL_CONFIG)) throw new Error(`Invalid JSON in ${GLOBAL_CONFIG}: ${(e as Error).message}`);
    json = {};
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) throw new Error(`Invalid JSON in ${GLOBAL_CONFIG}: expected an object.`);
  const remote = (json.remote && typeof json.remote === 'object' && !Array.isArray(json.remote) ? json.remote : {}) as Record<string, unknown>;
  json.remote = { ...remote, relay };
  await mkdir(HOME_DIR, { recursive: true });
  const tmp = `${GLOBAL_CONFIG}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(json, null, 2) + '\n', { mode: 0o600 });
  await rename(tmp, GLOBAL_CONFIG);
  await chmod(GLOBAL_CONFIG, 0o600);
}

/** Saves the allowed directories as "remote.roots" in ~/.tessera-code/config.json (read-modify-write, atomic like saveRelay). */
export async function saveRoots(roots: string[]): Promise<void> {
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(await readFile(GLOBAL_CONFIG, 'utf8'));
  } catch (e) {
    if (existsSync(GLOBAL_CONFIG)) throw new Error(`Invalid JSON in ${GLOBAL_CONFIG}: ${(e as Error).message}`);
    json = {};
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) throw new Error(`Invalid JSON in ${GLOBAL_CONFIG}: expected an object.`);
  const remote = (json.remote && typeof json.remote === 'object' && !Array.isArray(json.remote) ? json.remote : {}) as Record<string, unknown>;
  json.remote = { ...remote, roots };
  await mkdir(HOME_DIR, { recursive: true });
  const tmp = `${GLOBAL_CONFIG}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(json, null, 2) + '\n', { mode: 0o600 });
  await rename(tmp, GLOBAL_CONFIG);
  await chmod(GLOBAL_CONFIG, 0o600);
}

/** The saved AI Chat account (global config.json) when someone signed in on this machine, else undefined. */
export async function savedAccount(): Promise<AccountState | undefined> {
  try {
    const json = JSON.parse(await readFile(GLOBAL_CONFIG, 'utf8')) as { account?: { accessToken?: unknown } };
    const a = json.account;
    return a && typeof a === 'object' && typeof a.accessToken === 'string' && a.accessToken ? (a as AccountState) : undefined;
  } catch {
    return undefined; // no or unreadable config: serve runs unregistered (manual pairing still works)
  }
}

export interface ServeRegistration {
  relay: { url: string; token: string };
  device: { id: string; name: string };
  /** The one-time pairing code that was registered; serve seeds it so the backend's stored code pairs right away. */
  pairingCode: string;
}

/**
 * Registers this computer at the backend on serve start, with the saved account: the same idempotent registration
 * `/serve` does, so a daemon restart renews the pairing code and the backend can re-pair with the code it stored.
 * The account is trusted to have an access token (callers gate on `savedAccount()`); `registerServeRelay` reuses
 * this machine's daemon key, so the same registration (device row) is updated, not duplicated. The fetch is cut
 * off after 10 seconds: serve must not wait on a dead network.
 */
export async function serveStartRegistration(account: AccountState, fetchFn: typeof fetch = fetch): Promise<ServeRegistration> {
  const { registerServeRelay } = await import('./register.js');
  const limited: typeof fetch = (input, init) => fetchFn(input, { ...init, signal: init?.signal ?? AbortSignal.timeout(10_000) });
  // A minimal config shell is enough: ensureAccount renews the tokens through it when they are due.
  return registerServeRelay({ account } as Parameters<typeof registerServeRelay>[0], { fetch: limited });
}

/** TUI의 라이브 세션을 데몬 Hub에서 쓸 수 있게 하는 어댑터 — 요청은 TUI 제어 소켓으로 중계된다. */
export class TuiProxy {
  constructor(
    readonly id: string,
    private entry: () => LiveEntry | undefined,
  ) {}

  state(): SessionState {
    const e = this.entry();
    return {
      id: this.id,
      session: this.id,
      cwd: e?.cwd ?? '',
      title: e?.title || undefined,
      model: e?.model ?? '',
      busy: e?.busy ? 'turn' : undefined,
      source: 'tui',
      mode: 'default',
      queued: 0,
    } as unknown as SessionState;
  }

  events(_after?: number): { events: Sequenced[]; reset: boolean } {
    // TUI 쪽 replay는 소켓 구독(after)으로 처리된다 — 로컬 캐시 없음
    return { events: [], reset: false };
  }

  subscribe(fn: (e: Sequenced) => void): () => void {
    const e = this.entry();
    if (!e) return () => {};
    return tuiSubscribe(e, this.id, 0, (seq, event) => fn({ seq, event: event as Sequenced['event'] }));
  }

  async send(text: string): Promise<void> {
    const e = this.entry();
    if (!e) throw new Error('the TUI is gone');
    await tuiRequest(e, 'POST', `/api/sessions/${this.id}/send`, { text });
  }

  interrupt(): void {
    const e = this.entry();
    if (e) void tuiRequest(e, 'POST', `/api/sessions/${this.id}/interrupt`).catch(() => {});
  }

  answer(id: string, decision: Decision): boolean {
    void id; void decision;
    return false; // v1: TUI 권한 프롬프트는 TUI 화면에서만 답한다
  }

  async choose(_id: string, _index: number): Promise<boolean> {
    return false;
  }

  async close(): Promise<void> {
    const e = this.entry();
    if (e) await tuiRequest(e, 'POST', `/api/sessions/${this.id}/close`).catch(() => {});
  }
}

/** The sessions `tessera-code serve` keeps open, each driven by a SessionController, merged with live TUI sessions. */
export class Daemon implements Hub {
  private sessions = new Map<string, SessionController>();
  private opening = new Map<string, Promise<SessionState>>();
  /** Opens reserved but not yet in `sessions`: `create` awaits, so the cap is checked against this too. */
  private creating = 0;
  /** 살아 있는 TUI 레지스트리 (3초 갱신) */
  private tui: LiveEntry[] = [];
  private tuiProxies = new Map<string, TuiProxy>();
  private tuiTimer?: ReturnType<typeof setInterval>;

  constructor(readonly roots: string[]) {
    const refresh = (): void => {
      const entries = readLiveRegistry();
      this.tui = entries;
      const seen = new Set<string>();
      for (const e of entries) {
        seen.add(e.sessionId);
        if (!this.tuiProxies.has(e.sessionId)) {
          const proxy = new TuiProxy(e.sessionId, () => this.tui.find((x) => x.pid === e.pid));
          this.tuiProxies.set(e.sessionId, proxy);
        }
      }
      for (const id of [...this.tuiProxies.keys()]) if (!seen.has(id)) this.tuiProxies.delete(id);
    };
    refresh();
    this.tuiTimer = setInterval(refresh, 3_000);
  }

  async list(): Promise<SessionList> {
    const tuiStates = this.tui.map((e) =>
      ({
        id: e.sessionId,
        session: e.sessionId,
        cwd: e.cwd,
        title: e.title || undefined,
        model: e.model,
        busy: e.busy ? 'turn' : undefined,
        source: 'tui',
        mode: 'default',
        queued: 0,
      }) as unknown as SessionState,
    );
    return {
      open: [...[...this.sessions.values()].map((s) => s.state()), ...tuiStates],
      roots: this.roots,
    };
  }

  get(id: string): SessionController | TuiProxy | undefined {
    return this.sessions.get(id) ?? this.tuiProxies.get(id);
  }

  async open(cwd: string | undefined, resume?: string): Promise<SessionState> {
    const dir = await this.allowed(cwd ?? this.roots[0]!);
    if (resume) {
      // Already open (from another device): join it instead of running the conversation twice.
      const open = [...this.sessions.values()].find((s) => s.state().session === resume);
      if (open) return open.state();
      const key = `${dir}\0${resume}`;
      const pending = this.opening.get(key);
      if (pending) return pending;
      const p = this.create(dir, resume).finally(() => this.opening.delete(key));
      this.opening.set(key, p);
      return p;
    }
    return this.create(dir);
  }

  private async create(dir: string, resume?: string): Promise<SessionState> {
    // Reserve the slot before the first await: opens arriving together must not all see room for the last one.
    if (this.sessions.size + this.creating >= MAX_SESSIONS) throw new Error(`${MAX_SESSIONS} sessions are open; close one first.`);
    this.creating++;
    try {
      const { createApp } = await import('../app.js');
      let controller: SessionController | undefined;
      const app = await createApp({
        cwd: dir,
        resume,
        prompt: (req) => (controller ? controller.ask(req) : Promise.resolve('deny')),
        onDiff: (path, diff) => controller?.onDiff(path, diff),
        // Nobody is at the computer to answer: project hooks and MCP servers run only if trusted there before.
        confirmTrust: async () => false,
      });
      // "dangerous" (no prompts at all) is for someone watching the screen; remotely the guard stays on.
      if (app.permissions.mode === 'dangerous') app.permissions.mode = 'bypass';
      controller = new SessionController(app);
      this.sessions.set(controller.id, controller);
      return controller.state();
    } finally {
      this.creating--;
    }
  }

  async close(id: string): Promise<void> {
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    await s.close();
  }

  async closeAll(): Promise<void> {
    if (this.tuiTimer) clearInterval(this.tuiTimer);
    await Promise.allSettled([...this.sessions.keys()].map((id) => this.close(id)));
  }

  async stored(cwd: string): Promise<StoredSession[]> {
    const { SessionStore } = await import('../session/store.js');
    const list = await SessionStore.list(await this.allowed(cwd), 30);
    return list.map((s) => ({ id: s.id, title: s.title, updatedAt: s.updatedAt.toISOString(), messages: s.messages }));
  }

  /** `path` resolved (symlinks too), if it is a directory under one of the roots. */
  async allowed(path: string): Promise<string> {
    const real = await realpath(resolve(expand(path))).catch(() => undefined);
    if (!real || !(await stat(real)).isDirectory()) throw new Error(`Not a directory: ${path}`);
    for (const root of this.roots) {
      const r = await realpath(root).catch(() => undefined);
      if (!r) continue;
      const rel = relative(r, real);
      if (rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel))) return real;
    }
    throw new Error(`${path} is outside the allowed directories (${this.roots.join(', ')}); add it to "remote.roots" in ${GLOBAL_CONFIG}.`);
  }
}

export interface ServeOptions {
  port?: number;
  forgetDevices?: boolean;
  /** The pairing code /serve issued at registration: used for the first link, then fresh codes again. */
  pairingCode?: string;
  /** Test hooks: the fetch for the start registration, and a signal that stops serve (like SIGINT would). */
  fetch?: typeof fetch;
  signal?: AbortSignal;
  log: (line: string) => void;
}

/** `tessera-code serve`: the daemon, the web app on 127.0.0.1, and a pairing link. Resolves when stopped. */
export async function serve(opts: ServeOptions): Promise<void> {
  const settings = await remoteSettings(process.cwd());
  const devices = await Devices.load(DEVICES_FILE);
  if (opts.forgetDevices) await devices.revokeAll();
  const daemon = new Daemon(settings.roots);
  const server = await startServer(daemon, devices, { port: opts.port ?? settings.port });
  // Self-registration (daemon-restart self-healing): with a saved account, re-register with the backend —
  // idempotent per daemon key — so the fresh pairing code it issues is seeded here and the backend's stored
  // code pairs immediately, without a /serve from the TUI. A failure (offline, expired account) is one
  // warning line: serve keeps running and manual pairing still works.
  // When /serve just registered and spawned this daemon, it passes its own pairing code (--pairing-code):
  // registering again would mint a different code than the one seeded, so the hook steps aside there.
  let registered: ServeRegistration | undefined;
  const account = await savedAccount();
  if (account && !opts.pairingCode) {
    try {
      registered = await serveStartRegistration(account, opts.fetch);
      await saveRelay(registered.relay);
      opts.log(`registered with ${account.server} (device ${registered.device.id})`);
    } catch (e) {
      opts.log(`⚠ self-registration failed: ${(e as Error).message}`);
    }
  }
  // The backend's answer is authoritative when it came; the saved relay is the fallback (and what manual /serve wrote).
  const relayConf = registered?.relay ?? settings.relay ?? DEFAULT_RELAY; // 무계정 기본 relay 폴백
  let relay: { link: Link; pairUrl: (code: string) => string } | undefined;
  if (relayConf) {
    const { startLink } = await import('./link.js');
    const { exportPublic, keyId } = await import('./e2e.js');
    const daemonKey = await devices.daemonKey();
    const daemonPub = await exportPublic(daemonKey.publicKey);
    const daemonId = await keyId(daemonPub);
    const { url, token } = relayConf;
    relay = {
      link: startLink({
        relay: url,
        token,
        daemonKey,
        daemonPub,
        daemonId,
        hub: daemon,
        devices,
        log: opts.log,
        // Account login: a hello claiming the account's user key is decided by the account server (online check
        // per connection). The saved account is re-read per call so a refreshed token is the one used; with no
        // account saved (or an unreadable config) account logins are refused and QR pairing is the only way in.
        accountAuth: async (req) => {
          const acc = await savedAccount();
          if (!acc?.accessToken) return false;
          // Lazy token refresh: the daemon can be idle for hours, and the access token expires after one hour
          // (same as app.ts) — renew it when due and persist the new one, so a reconnection after idle still works.
          let account = acc;
          if (accountRefreshDue(acc)) {
            // Cap the token refresh at 15s (refreshAccount itself allows 30s): the handshake timer (45s) must cover
            // the refresh plus the authorize call below (15s), so a slow refresh cannot kill a valid reconnect.
            const baseFetch = opts.fetch ?? fetch;
            const refreshFetch: typeof fetch = (input, init) => baseFetch(input, { ...init, signal: AbortSignal.timeout(15_000) });
            const fresh = await refreshAccount(acc, refreshFetch);
            if (fresh) {
              await saveGlobalSetting('account', fresh).catch(() => {});
              account = fresh;
            }
            // Refresh failed (offline, refused): fall through with the old token — a 401 on the authorize call denies it.
          }
          const { authorizeAccountConnection } = await import('./register.js');
          return authorizeAccountConnection(account, daemonId, req, opts.fetch);
        },
      }),
      // Everything after "#" stays in the phone: the relay never sees the key or the pairing code.
      // r= 실제 relay 주소(transport) — 호스트는 QR 착지용 테세라 앱 도메인
      pairUrl: (code) => `${DEFAULT_PAIR_HOST}/remote#d=${daemonId}&k=${daemonPub}&p=${code}&r=${encodeURIComponent(url)}`,
    };
  }
  let seeded: string | undefined = opts.pairingCode ?? registered?.pairingCode;
  const pairing = async (intro: string) => {
    let code: string;
    if (seeded) {
      devices.seedPairingCode(seeded);
      code = seeded;
      seeded = undefined; // once shown, a fresh code on the next press (the seeded one stays one-time)
    } else {
      code = devices.newPairingCode();
      // 웹앱(같은 계정)이 붙여넣기 없이 자동 페어링할 수 있게, 데몬이 지금 수용하는 코드를 백엔드에 등록한다.
      void syncPairingCode(code);
    }
    opts.log(`${intro} (one device, valid 10 minutes):`);
    opts.log(`  this computer: http://127.0.0.1:${server.port}/#pair=${code}`);
    if (relay) {
      const { renderUnicodeCompact } = await import('uqr');
      opts.log(`  phone (scan): ${relay.pairUrl(code)}`);
      opts.log(renderUnicodeCompact(relay.pairUrl(code), { border: 2 }));
    }
  };
  // 백엔드에 저장된 페어링 코드는 10분 만료라, serve가 살아 있는 동안 8분마다 새 코드로 갱신 등록한다.
  // → 웹앱의 "원격" 메뉴는 serve가 켜져 있기만 하면 URL 붙여넣기 없이 즉시 페어링/제어할 수 있다.
  const syncPairingCode = async (code: string): Promise<void> => {
    const account = await savedAccount();
    if (!account || !relayConf) return;
    try {
      const { refreshRegistration } = await import('./register.js');
      await refreshRegistration(account, code, { fetch: opts.fetch });
    } catch (e) {
      opts.log(`⚠ pairing-code refresh failed: ${(e as Error).message}`);
    }
  };
  if (relayConf) {
    // 8분마다 새 일회성 코드를 민팅하고 백엔드에 갱신 등록(유효 10분이므로 항상 유효한 코드가 서버에 있게 된다)
    setInterval(() => {
      void (async () => {
        const account = await savedAccount();
        if (!account) return;
        await syncPairingCode(devices.newPairingCode());
      })();
    }, 8 * 60 * 1000);
  }
  opts.log(`tessera-code serve: http://127.0.0.1:${server.port}`);
  opts.log(`Sessions may open in: ${settings.roots.join(', ')}`);
  if (relayConf) opts.log(`relay: ${relayConf.url} (paired browser URL below)`);
  const wholeRoot = (r: string) => r === homedir() || r === '/' || /^[A-Za-z]:[\\/]?$/.test(r);
  if (settings.roots.some(wholeRoot)) {
    opts.log(`⚠ That includes your whole ${settings.roots.some((r) => r === homedir()) ? 'home directory' : 'disk'}; set "remote.roots" in ${GLOBAL_CONFIG} to the projects you want.`);
  }
  opts.log('A paired browser can do anything you can in a terminal here (including "!" shell lines). Pair only your own devices.');
  opts.log(`Paired devices: ${devices.all.length}${devices.all.length ? ` (${devices.all.map((d) => d.name).join(', ')})` : ''}`);
  await pairing('Pair a browser');
  // The computer must stay awake while it serves (macOS: until this process exits).
  if (process.platform === 'darwin') spawn('caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' }).on('error', () => {}).unref();

  await new Promise<void>((done) => {
    let stopping = false;
    let keyHandler: ((key: string) => void) | undefined;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      if (keyHandler) process.stdin.removeListener('data', keyHandler); // no keys are read while closing
      opts.log('Stopping…');
      relay?.link.close();
      void daemon
        .closeAll()
        .then(() => server.close())
        .finally(done);
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    process.once('SIGHUP', stop);
    opts.signal?.addEventListener('abort', stop, { once: true });
    if (process.stdin.isTTY) {
      opts.log('Keys: p = new pairing link, q = quit');
      process.stdin.setRawMode(true);
      process.stdin.setEncoding('utf8');
      keyHandler = (key: string) => {
        if (key === 'p') void pairing('New pairing code');
        else if (key === 'q' || key === '\x03') stop();
      };
      process.stdin.on('data', keyHandler);
    }
  });
  if (process.stdin.isTTY) process.stdin.setRawMode(false);
}
