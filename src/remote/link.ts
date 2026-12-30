import { ApiError, callApi, eventsRoute, streamEvents, type Hub } from './api.js';
import { printable, type Devices } from './devices.js';
import { daemonWelcome, keyId, type Channel, type Hello } from './e2e.js';
import type { Sequenced } from './protocol.js';

/**
 * The daemon's side of the relay (relay.ts): one outbound event stream from the relay, a handshake per browser
 * connection (e2e.ts), then the same API as on 127.0.0.1, end-to-end encrypted.
 *
 * Inside the channel, browser → daemon: {id, method, path, body?, after?} and {id, cancel: true} (stops an event
 * stream); daemon → browser: {id, status, body | error} for a request, {id, seq, event} for each streamed event.
 */

export interface LinkOptions {
  relay: string;
  token: string;
  daemonKey: CryptoKeyPair;
  daemonPub: string;
  daemonId: string;
  hub: Hub;
  devices: Devices;
  log: (line: string) => void;
  /**
   * Account login: when a hello claims the account's user key (`acct`/`acct_proof`), the daemon asks this —
   * wired to the account server, which holds the key — whether the account owner may reach this daemon. The
   * decision is re-made on every connection: nothing is stored locally, so revoking the account or its user key
   * refuses the next connection at once (an already-open channel lasts until it closes, like any session).
   * Undefined: account logins are refused (QR only).
   */
  accountAuth?: (req: { acct: string; devicePub: string; proof: string; name: string }) => Promise<boolean>;
}

/** Browser connections at once; a connection that has not shaken hands by then is closed. */
const MAX_CONNECTIONS = 32;
/** Account handshakes include an online authorize round trip (token refresh ≤15s + authorize ≤15s), so the
 *  old 10s limit failed slow reconnects; 45s covers the whole approval budget with margin. */
const HANDSHAKE_MS = 45_000;
/** The relay pings every 25s; this much silence on the outbound stream means the TCP path is dead (half-open
 *  after sleep or a network switch) and the stream must be reopened instead of waiting forever. */
const IDLE_MS = 60_000;
/** Messages waiting to go out on one connection (a stalled relay or browser): beyond this it is closed. */
const MAX_QUEUED = 1000;
/** 한 배치(채널 메시지 1개)에 싣는 스트림 이벤트 상한.
 *  relay는 POST 1건 = 메시지 1개라, 이벤트마다 POST하면 replay가 왕복시간×N만큼 늘어진다.
 *  (relay의 MAX_BODY=2MB보다 충분히 작게 — 실을 때마다 base64+봉인이 붙는다) */
const MAX_BATCH_FRAMES = 200;
const MAX_BATCH_BYTES = 200_000;

interface Connection {
  channel?: Channel;
  device?: string;
  /** Connected through the account (hello carried `acct`/`acct_proof`, the account server approved) — not in the device list. */
  account?: boolean;
  timer: ReturnType<typeof setTimeout>;
  queued: number;
  /** Messages go out one at a time, in order (the browser rejects a reordered counter). */
  outbox: Promise<unknown>;
  streams: Map<string, () => void>;
  /** Incoming messages are handled one at a time, in order (decryption checks the counter). */
  inbox: Promise<unknown>;
  /** 아직 reply로 안 나간 스트림 이벤트 — 같은 tick에 쌓인 것끼리 한 메시지로 묶는다. */
  pending: Map<string, { frames: Array<{ seq: number; event: unknown }>; bytes: number }>;
  pendingTimer?: ReturnType<typeof setImmediate>;
}

interface Request {
  id?: string;
  method?: string;
  path?: string;
  body?: Record<string, unknown>;
  after?: number;
  cancel?: boolean;
}

export interface Link {
  close(): void;
}

export function startLink(opts: LinkOptions): Link {
  const base = opts.relay.replace(/\/+$/, '');
  const auth = { authorization: `Bearer ${opts.token}` };
  const connections = new Map<string, Connection>();
  let stopped = false;
  let current: AbortController | undefined;

  const post = async (body: object) => {
    const res = await fetch(`${base}/relay/d/${opts.daemonId}/send`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...auth },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok && res.status !== 404) throw new Error(`relay: ${res.status}`);
  };

  /**
   * Queues `make()` (the plaintext or sealed data) after the connection's earlier messages. A message that cannot be
   * delivered ends the connection: the browser would otherwise wait for it, and its counter is used up.
   */
  const send = (connId: string, c: Connection, make: () => Promise<string>) => {
    if (++c.queued > MAX_QUEUED) return close(connId);
    c.outbox = c.outbox
      .then(async () => {
        if (connections.get(connId) !== c) return;
        await post({ conn: connId, data: await make() });
        c.queued--;
      })
      .catch(() => close(connId));
  };
  const reply = (connId: string, c: Connection, message: object) => send(connId, c, () => c.channel!.seal(message));

  /** 쌓인 스트림 이벤트를 flush: 1건이면 기존 형식, 여러 건이면 {id, batch:[{seq,event}…]} 한 메시지. */
  function flushPending(connId: string, c: Connection): void {
    if (c.pendingTimer) {
      clearImmediate(c.pendingTimer);
      c.pendingTimer = undefined;
    }
    if (c.pending.size === 0) return;
    const pending = c.pending;
    c.pending = new Map();
    for (const [streamId, q] of pending) {
      if (q.frames.length === 1) reply(connId, c, { id: streamId, seq: q.frames[0]!.seq, event: q.frames[0]!.event });
      else reply(connId, c, { id: streamId, batch: q.frames });
    }
  }

  /** 스트림 이벤트를 같은 tick 분량끼리 모아 배치로 보낸다 (재개 replay처럼 몰려오는 이벤트는 POST 1~몇 번에 끝). */
  function queueFrame(connId: string, c: Connection, streamId: string, e: Sequenced): void {
    let q = c.pending.get(streamId);
    if (!q) {
      q = { frames: [], bytes: 0 };
      c.pending.set(streamId, q);
    }
    q.frames.push({ seq: e.seq, event: e.event });
    q.bytes += JSON.stringify(e).length;
    if (q.frames.length >= MAX_BATCH_FRAMES || q.bytes >= MAX_BATCH_BYTES) return flushPending(connId, c);
    if (!c.pendingTimer) c.pendingTimer = setImmediate(() => flushPending(connId, c));
  }

  function drop(connId: string): void {
    const c = connections.get(connId);
    if (!c) return;
    clearTimeout(c.timer);
    if (c.pendingTimer) clearImmediate(c.pendingTimer);
    c.pending.clear();
    for (const stop of c.streams.values()) stop();
    connections.delete(connId);
  }

  /** Drops the connection and asks the relay to end it for the browser too. */
  function close(connId: string): void {
    drop(connId);
    void post({ conn: connId, close: true }).catch(() => {});
  }

  // An unpaired device loses its open connections at once, not only its next one.
  opts.devices.onRevoke = (id) => {
    for (const [connId, c] of connections) if (c.device === id) close(connId);
  };

  async function onMessage(connId: string, c: Connection, data: string): Promise<void> {
    if (!c.channel) {
      // The first message is the plaintext hello; anything unexpected ends the connection.
      let hello: Hello;
      try {
        hello = JSON.parse(data) as Hello;
      } catch {
        return refuse(connId, 'Bad handshake');
      }
      if (hello.type !== 'hello' || typeof hello.device !== 'string') return refuse(connId, 'Bad handshake');
      const name = typeof hello.name === 'string' ? hello.name : 'phone';
      const device = await opts.devices.verifyKey(hello.device, opts.daemonPub, hello.proof, name).catch(() => undefined);
      if (!device) {
        // Account login: the hello claims the account's user key. The account server decides online whether that
        // key belongs to this daemon's account owner — re-checked on every connection, so revoking the account or
        // its user key cuts the connection off at its next message. Account connections are not written to the
        // device list; the id marks them as account-scoped for the API's device field.
        if (hello.acct && hello.acct_proof && opts.accountAuth) {
          const ok = await opts
            .accountAuth({ acct: hello.acct, devicePub: hello.device, proof: hello.acct_proof, name: printable(name) })
            .catch(() => false);
          if (ok) {
            const { welcome, channel } = await daemonWelcome(opts.daemonKey, hello);
            c.channel = channel;
            c.account = true;
            c.device = `acct:${await keyId(hello.acct)}`;
            clearTimeout(c.timer);
            send(connId, c, async () => JSON.stringify(welcome));
            opts.log(`Connected through the account: ${printable(name)}`);
            return;
          }
        }
        return refuse(
          connId,
          hello.proof
            ? 'The pairing code is invalid or expired: press p where `tessera-code serve` runs for a new QR code.'
            : hello.acct
              ? 'The account sign-in was rejected by the account server — sign in again in the tessera app.'
              : 'This device is not paired (or was unpaired).',
        );
      }
      const { welcome, channel } = await daemonWelcome(opts.daemonKey, hello);
      c.channel = channel;
      c.device = device;
      clearTimeout(c.timer);
      send(connId, c, async () => JSON.stringify(welcome));
      if (hello.proof) opts.log(`Paired a device through the relay: ${printable(name)}`);
      return;
    }
    let req: Request;
    try {
      req = await c.channel.open<Request>(data);
    } catch {
      // Tampered, replayed, reordered or missing: the channel can no longer be trusted.
      return close(connId);
    }
    // Paired devices can be unpaired mid-connection (onRevoke closes them; this is the belt-and-braces check).
    // Account connections carry a synthetic `acct:` id that is never in the device list — skip the check for them.
    if (!c.account && !opts.devices.has(c.device!)) return close(connId); // unpaired meanwhile
    const id = String(req.id ?? '');
    if (req.cancel) {
      c.streams.get(id)?.();
      c.streams.delete(id);
      c.pending.delete(id);
      return;
    }
    try {
      const method = String(req.method ?? 'GET');
      const path = String(req.path ?? '/');
      const session = eventsRoute(opts.hub, method, path);
      if (session) {
        c.streams.get(id)?.();
        let unsub: (() => void) | undefined;
        unsub = streamEvents(session, typeof req.after === 'number' ? req.after : undefined, (e) => {
          queueFrame(connId, c, id, e);
          // The session ended: drop the subscription so it cannot hold the (closed) controller alive.
          if (e.event.kind === 'closed' && unsub) {
            unsub();
            c.streams.delete(id);
          }
        });
        c.streams.set(id, unsub);
        return;
      }
      const body = await callApi(opts.hub, opts.devices, { method, path, body: req.body && typeof req.body === 'object' ? req.body : {}, device: c.device! });
      reply(connId, c, { id, status: 200, body });
    } catch (e) {
      reply(connId, c, { id, status: e instanceof ApiError ? e.status : 500, error: e instanceof Error ? e.message : String(e) });
    }
  }

  function refuse(connId: string, error: string): void {
    const c = connections.get(connId);
    if (!c) return;
    c.outbox = c.outbox
      .then(() => post({ conn: connId, data: JSON.stringify({ type: 'error', error }) }))
      .then(() => post({ conn: connId, close: true }))
      .catch(() => {});
    drop(connId);
  }

  async function run(): Promise<void> {
    let delay = 1000;
    let announced = false;
    while (!stopped) {
      const ac = new AbortController();
      current = ac;
      let idleTimer: ReturnType<typeof setTimeout> | undefined;
      const armIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => ac.abort(), IDLE_MS);
      };
      armIdle();
      try {
        const res = await fetch(`${base}/relay/d/${opts.daemonId}/stream`, { headers: auth, signal: ac.signal });
        if (res.status === 401) throw new Error('the relay rejected the token ("remote.relay.token")');
        if (!res.ok || !res.body) throw new Error(`relay answered ${res.status}`);
        opts.log(`Connected to the relay ${base}`);
        announced = false;
        delay = 1000;
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
        let buf = '';
        for (;;) {
          const { value, done } = await reader.read();
          if (done) break;
          armIdle();
          buf += value;
          for (let i = buf.indexOf('\n\n'); i >= 0; i = buf.indexOf('\n\n')) {
            const block = buf.slice(0, i);
            buf = buf.slice(i + 2);
            const data = /^data: (.*)$/m.exec(block)?.[1];
            if (data === undefined) continue;
            let m: { conn: string; type: 'open' | 'msg' | 'close'; data?: string };
            try {
              m = JSON.parse(data) as typeof m;
            } catch {
              continue; // not from a working relay; skip it rather than drop every connection
            }
            if (typeof m.conn !== 'string') continue;
            if (m.type === 'open') {
              if (connections.size >= MAX_CONNECTIONS) {
                void post({ conn: m.conn, close: true }).catch(() => {});
                continue;
              }
              const connId = m.conn;
              const timer = setTimeout(() => connections.get(connId)?.channel || close(connId), HANDSHAKE_MS);
              connections.set(connId, { outbox: Promise.resolve(), inbox: Promise.resolve(), streams: new Map(), timer, queued: 0, pending: new Map() });
            } else if (m.type === 'close') drop(m.conn);
            else {
              const c = connections.get(m.conn);
              if (c) c.inbox = c.inbox.then(() => onMessage(m.conn, c, m.data ?? '')).catch(() => drop(m.conn));
            }
          }
        }
      } catch (e) {
        if (stopped) return;
        const why = ac.signal.aborted ? `no data from relay for ${Math.round(IDLE_MS / 1000)}s` : (e as Error).message;
        if (!announced) opts.log(`Relay connection lost (${why}); retrying…`);
        announced = true;
      } finally {
        if (idleTimer) clearTimeout(idleTimer);
      }
      for (const id of [...connections.keys()]) drop(id); // the relay ends them too; browsers shake hands again
      if (stopped) return;
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 30_000);
    }
  }

  void run();
  return {
    close: () => {
      stopped = true;
      current?.abort();
      for (const id of [...connections.keys()]) drop(id);
    },
  };
}
