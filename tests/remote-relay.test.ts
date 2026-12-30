import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { App } from '../src/app.js';
import type { AgentEvent } from '../src/agent/agent.js';
import { SessionController } from '../src/remote/controller.js';
import { Devices } from '../src/remote/devices.js';
import { accountProof, daemonWelcome, deviceHello, exportPublic, generateKeyPair, keyId, pairingProof, type Channel, type Welcome } from '../src/remote/e2e.js';
import { startLink } from '../src/remote/link.js';
import type { RemoteEvent } from '../src/remote/protocol.js';
import { startRelay } from '../src/remote/relay.js';
import { VERSION } from '../src/version.js';
import type { AccountAuthorization } from '../src/remote/register.js';
import type { Hub } from '../src/remote/server.js';

describe('end-to-end encryption', () => {
  async function handshake(opts: { pairingSecret?: string } = {}) {
    const daemon = await generateKeyPair(true);
    const device = await generateKeyPair(false);
    const daemonPub = await exportPublic(daemon.publicKey);
    const { hello, finish } = await deviceHello(device, daemonPub, opts);
    const { welcome, channel: daemonSide } = await daemonWelcome(daemon, hello);
    return { daemon, device, daemonPub, hello, welcome, daemonSide, deviceSide: await finish(welcome) };
  }

  it('derives matching keys on both sides, one per direction', async () => {
    const { daemonSide, deviceSide } = await handshake();
    expect(await daemonSide.open(await deviceSide.seal({ hi: 1 }))).toEqual({ hi: 1 });
    expect(await deviceSide.open(await daemonSide.seal('back'))).toBe('back');
    // A message cannot be reflected back to its sender: the other direction has its own key.
    const sealed = await deviceSide.seal('mine');
    await expect(deviceSide.open(sealed)).rejects.toThrow();
  });

  it('rejects tampered, replayed, reordered and missing messages', async () => {
    const { daemonSide, deviceSide } = await handshake();
    const a = await deviceSide.seal('a');
    const b = await deviceSide.seal('b');
    const c = await deviceSide.seal('c');
    const d = await deviceSide.seal('d');
    const flipped = a.slice(0, -4) + (a.at(-4) === 'A' ? 'B' : 'A') + a.slice(-3);
    await expect(daemonSide.open(flipped)).rejects.toThrow();
    await expect(daemonSide.open(b)).rejects.toThrow(/Missing message/); // a relay withholding "a"
    expect(await daemonSide.open(a)).toBe('a');
    await expect(daemonSide.open(a)).rejects.toThrow(/Replayed or reordered/);
    expect(await daemonSide.open(b)).toBe('b');
    await expect(daemonSide.open(d)).rejects.toThrow(/Missing message/);
    expect(await daemonSide.open(c)).toBe('c');
  });

  it('fails the handshake when the daemon key is not the one from the QR code', async () => {
    const real = await generateKeyPair(true);
    const impostor = await generateKeyPair(true);
    const device = await generateKeyPair(false);
    const { hello, finish } = await deviceHello(device, await exportPublic(real.publicKey));
    const { welcome } = await daemonWelcome(impostor, hello); // e.g. the relay answering itself
    await expect(finish(welcome)).rejects.toThrow();
  });

  it('binds the pairing proof to the secret and both keys', async () => {
    const { hello, daemonPub } = await handshake({ pairingSecret: 'code-1' });
    expect(hello.proof).toBe(await pairingProof('code-1', hello.device, daemonPub));
    expect(hello.proof).not.toBe(await pairingProof('code-2', hello.device, daemonPub));
    const other = await exportPublic((await generateKeyPair(false)).publicKey);
    expect(hello.proof).not.toBe(await pairingProof('code-1', other, daemonPub));
    // The name shown in the device list cannot be changed on the way (by the relay).
    const named = await deviceHello(await generateKeyPair(false), daemonPub, { pairingSecret: 'code-1', name: 'my phone' });
    expect(named.hello.proof).toBe(await pairingProof('code-1', named.hello.device, daemonPub, 'my phone'));
    expect(named.hello.proof).not.toBe(await pairingProof('code-1', named.hello.device, daemonPub, 'evil\x1b]0;x'));
  });

  it('binds the account proof to the user key secret and all three public keys', async () => {
    const user = await generateKeyPair(false);
    const userPub = await exportPublic(user.publicKey);
    const device = await generateKeyPair(false);
    const devicePub = await exportPublic(device.publicKey);
    const daemonPub = await exportPublic((await generateKeyPair(true)).publicKey);
    const proof = await accountProof('user-secret', userPub, devicePub, daemonPub);
    expect(proof).not.toBe(await accountProof('wrong-secret', userPub, devicePub, daemonPub));
    expect(proof).not.toBe(await accountProof('user-secret', await exportPublic((await generateKeyPair(false)).publicKey), devicePub, daemonPub));
    expect(proof).not.toBe(await accountProof('user-secret', userPub, await exportPublic((await generateKeyPair(false)).publicKey), daemonPub));
    expect(proof).not.toBe(await accountProof('user-secret', userPub, devicePub, await exportPublic((await generateKeyPair(true)).publicKey)));
    // The hello carries the proof; the daemon never sees the secret, only the proof to forward.
    const { hello } = await deviceHello(device, daemonPub, { account: { publicKey: userPub, secret: 'user-secret' }, name: 'browser' });
    expect(hello.acct).toBe(userPub);
    expect(hello.acct_proof).toBe(proof);
    expect(hello.proof).toBeUndefined(); // no pairing code involved
  });
});

const TOKEN = 'relay-token-0123456789-0123456789-abcdef';

/** A minimal device client (the browser's RelayTransport, without IndexedDB) talking to the relay over fetch. */
async function connectDevice(base: string, daemonId: string, daemonPub: string, device: CryptoKeyPair, secret?: string, account?: { publicKey: string; secret: string }) {
  const conn = `conn-${Math.random().toString(36).slice(2)}-xxxxxxxx`;
  const ac = new AbortController();
  const res = await fetch(`${base}/relay/c/${daemonId}/stream?conn=${conn}`, { signal: ac.signal });
  expect(res.status).toBe(200);
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  const raw: string[] = [];
  const next = async (): Promise<string> => {
    for (;;) {
      const i = buf.indexOf('\n\n');
      if (i >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (data !== undefined) {
          raw.push(data);
          return data;
        }
        continue;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error('closed');
      buf += value;
    }
  };
  const send = async (data: string) => {
    const r = await fetch(`${base}/relay/c/${daemonId}/send`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ conn, data }) });
    expect(r.status).toBe(200);
  };
  const { hello, finish } = await deviceHello(device, daemonPub, secret ? { pairingSecret: secret, name: 'test phone' } : account ? { account, name: 'test browser' } : {});
  await send(JSON.stringify(hello));
  const reply = JSON.parse(await next()) as Welcome | { type: 'error'; error: string; reason?: string; status?: number };
  if (reply.type === 'error') {
    ac.abort();
    // reason/status travel only on structured account refusals; undefined keys are invisible to toEqual.
    return { error: reply.error, reason: reply.reason, status: reply.status };
  }
  const channel: Channel = await finish(reply);
  let sends = Promise.resolve();
  type Frame = { id: string; status?: number; body?: unknown; error?: string; seq?: number; event?: RemoteEvent };
  /** {id, batch:[{seq,event}…]} 한 메시지로 묶여 온 스트림 이벤트를 단일 프레임으로 풀어 준다 (link.ts flushPending). */
  const queued: Frame[] = [];
  return {
    raw,
    close: () => ac.abort(),
    request: (msg: object) => (sends = sends.then(async () => send(await channel.seal(msg)))),
    receive: async (): Promise<Frame> => {
      if (queued.length) return queued.shift()!;
      const m = await channel.open<Frame & { batch?: Array<{ seq: number; event: RemoteEvent }> }>(await next());
      if (Array.isArray(m.batch)) {
        for (const f of m.batch) queued.push({ id: m.id, seq: f.seq, event: f.event });
        return queued.shift()!;
      }
      return m;
    },
  };
}

async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function setup(
  accountAuth?: (req: { acct: string; devicePub: string; proof: string; name: string }) => Promise<boolean | AccountAuthorization>,
  opts?: {
    relay?: { connectionTtlMs?: number; reapIntervalMs?: number };
    link?: { idleMs?: number };
  },
) {
  const relay = await startRelay({ port: 0, token: TOKEN, ...opts?.relay });
  const base = `http://127.0.0.1:${relay.port}`;
  const app = {
    agent: { sessionId: 's1', model: { id: 'mock', reasoning: false }, thinking: false, messages: [], interject() {}, takeInterjections: () => [] },
    ctx: { cwd: '/work' },
    permissions: { mode: 'default' },
    run: async function* (): AsyncGenerator<AgentEvent> {
      yield { type: 'text', text: 'secret answer text' };
      yield { type: 'turn-finish', usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cost: 0 }, finishReason: 'stop', elapsedMs: 1 };
    },
    close: async () => {},
    summaries: () => [],
    diffs: () => [],
  } as unknown as App;
  const session = new SessionController(app);
  const hub: Hub = {
    list: () => ({ open: [session.state()], roots: ['/work'] }),
    get: (id) => (id === session.id ? session : undefined),
    open: async () => session.state(),
    close: async () => {},
    stored: async () => [],
  };
  const devices = await Devices.load(join(mkdtempSync(join(tmpdir(), 'tessera-relay-')), 'remote.json'));
  const daemonKey = await devices.daemonKey();
  const daemonPub = await exportPublic(daemonKey.publicKey);
  const daemonId = await keyId(daemonPub);
  const logs: string[] = [];
  const link = startLink({ relay: base, token: TOKEN, daemonKey, daemonPub, daemonId, hub, devices, log: (l) => logs.push(l), ...(accountAuth ? { accountAuth } : {}), ...opts?.link });
  await until(() => logs.some((l) => l.startsWith('Connected')));
  return {
    base,
    daemonId,
    daemonPub,
    devices,
    session,
    logs,
    done: async () => {
      link.close();
      await relay.close();
    },
  };
}

describe('relay and link', () => {
  it('pairs a phone with the QR secret, then serves the API end-to-end encrypted', async () => {
    const t = await setup();
    try {
      const phone = await generateKeyPair(false);
      const secret = t.devices.newPairingCode();
      const d = await connectDevice(t.base, t.daemonId, t.daemonPub, phone, secret);
      if ('error' in d) throw new Error(d.error);
      expect(t.devices.all.map((x) => x.name)).toEqual(['test phone']);

      await d.request({ id: 'r1', method: 'GET', path: '/api/sessions' });
      const list = await d.receive();
      expect(list).toMatchObject({ id: 'r1', status: 200, body: { roots: ['/work'] } });

      await d.request({ id: 's1', method: 'GET', path: `/api/sessions/${t.session.id}/events` });
      expect(await d.receive()).toMatchObject({ id: 's1', seq: 0, event: { kind: 'state' } });
      await d.request({ id: 'r2', method: 'POST', path: `/api/sessions/${t.session.id}/send`, body: { text: 'my private prompt' } });
      const kinds: string[] = [];
      while (!kinds.includes('turn-finish')) {
        const m = await d.receive();
        if (m.event) kinds.push(m.event.kind);
      }
      expect(kinds.filter((k) => k !== 'state')).toEqual(['user', 'text', 'turn-finish']);
      // What passed through the relay is ciphertext only.
      expect(d.raw.join('\n')).not.toMatch(/secret answer text|my private prompt|"kind"/);
      d.close();

      // Next time the key alone is enough, without the (used up) secret.
      const again = await connectDevice(t.base, t.daemonId, t.daemonPub, phone);
      if ('error' in again) throw new Error(again.error);
      await again.request({ id: 'x', method: 'POST', path: '/api/sessions/nope/send', body: { text: 'x' } });
      expect(await again.receive()).toMatchObject({ id: 'x', status: 404 });
      again.close();
    } finally {
      await t.done();
    }
  });

  it('sends the daemon version in the welcome so the app can warn about version skew', async () => {
    const t = await setup();
    try {
      const phone = await generateKeyPair(false);
      const d = await connectDevice(t.base, t.daemonId, t.daemonPub, phone, t.devices.newPairingCode());
      if ('error' in d) throw new Error(d.error);
      // welcome은 평문으로 온다(첫 메시지) — 앱이 구버전 데몬 경고를 위해 이 필드를 읽는다.
      const welcome = JSON.parse(d.raw[0]!) as Welcome;
      expect(welcome.daemonVersion).toBe(VERSION);
      d.close();
    } finally {
      await t.done();
    }
  });

  it('refuses unknown devices, wrong or reused pairing secrets', async () => {
    const t = await setup();
    try {
      const stranger = await connectDevice(t.base, t.daemonId, t.daemonPub, await generateKeyPair(false));
      expect(stranger).toEqual({ error: expect.stringMatching(/not paired/) });
      const secret = t.devices.newPairingCode();
      expect(await connectDevice(t.base, t.daemonId, t.daemonPub, await generateKeyPair(false), 'wrong-secret')).toEqual({ error: expect.stringMatching(/invalid or expired/) });
      const first = await connectDevice(t.base, t.daemonId, t.daemonPub, await generateKeyPair(false), secret);
      expect('error' in first).toBe(false);
      if (!('error' in first)) first.close();
      expect(await connectDevice(t.base, t.daemonId, t.daemonPub, await generateKeyPair(false), secret)).toEqual({ error: expect.stringMatching(/invalid or expired/) });
      expect(t.devices.all).toHaveLength(1);
    } finally {
      await t.done();
    }
  });

  it('ends a device\'s open connection as soon as it is unpaired', async () => {
    const t = await setup();
    try {
      const phone = await generateKeyPair(false);
      const d = await connectDevice(t.base, t.daemonId, t.daemonPub, phone, t.devices.newPairingCode());
      if ('error' in d) throw new Error(d.error);
      await t.devices.revoke(t.devices.all[0]!.id);
      await expect(d.receive()).rejects.toThrow(/closed/);
      expect(await connectDevice(t.base, t.daemonId, t.daemonPub, phone)).toEqual({ error: expect.stringMatching(/not paired/) });
    } finally {
      await t.done();
    }
  });

  it('limits what a browser may send before the computer answered, and rejects multi-line data', async () => {
    const t = await setup();
    try {
      const open = async (conn: string) => {
        const ac = new AbortController();
        expect((await fetch(`${t.base}/relay/c/${t.daemonId}/stream?conn=${conn}`, { signal: ac.signal })).status).toBe(200);
        return ac;
      };
      const flood = await open('flood-connection-xxxxxx');
      const big = await fetch(`${t.base}/relay/c/${t.daemonId}/send`, { method: 'POST', body: JSON.stringify({ conn: 'flood-connection-xxxxxx', data: 'x'.repeat(10_000) }) });
      expect(big.status).toBe(413);
      flood.abort();
      const other = await open('other-connection-xxxxxx');
      const injected = await fetch(`${t.base}/relay/d/${t.daemonId}/send`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ conn: 'other-connection-xxxxxx', data: 'a\n\ndata: forged' }),
      });
      expect(injected.status).toBe(400);
      other.abort();
    } finally {
      await t.done();
    }
  });

  it('lets only token holders register a daemon, and says when the computer is not connected', async () => {
    const t = await setup();
    try {
      expect((await fetch(`${t.base}/relay/d/${t.daemonId}/stream`, { headers: { authorization: 'Bearer wrong' } })).status).toBe(401);
      expect((await fetch(`${t.base}/relay/d/${t.daemonId}/stream`)).status).toBe(401);
      const absent = await fetch(`${t.base}/relay/c/aaaaaaaaaaaaaaaaaaaaaa/stream?conn=cccccccccccccccccc`);
      expect(absent.status).toBe(503);
      expect((await fetch(`${t.base}/relay/c/${t.daemonId}/stream?conn=bad`)).status).toBe(400);
    } finally {
      await t.done();
    }
  });

  it('requires a long relay token', async () => {
    await expect(startRelay({ port: 0, token: 'short' })).rejects.toThrow(/at least 32/);
  });

  it('lets the account server approve a connection (hello carries acct/acct_proof, daemon asks accountAuth)', async () => {
    const user = await generateKeyPair(false);
    const userPub = await exportPublic(user.publicKey);
    const asked: Array<{ acct: string; devicePub: string; proof: string; name: string }> = [];
    const t = await setup(async (req) => {
      asked.push(req);
      return true; // the account server (here: the test) says yes
    });
    try {
      const browser = await generateKeyPair(false);
      const d = await connectDevice(t.base, t.daemonId, t.daemonPub, browser, undefined, { publicKey: userPub, secret: 'user-secret' });
      if ('error' in d) throw new Error(d.error);
      // The daemon asked the account server once, with the hello's claims verbatim.
      expect(asked).toHaveLength(1);
      expect(asked[0]!.acct).toBe(userPub);
      expect(asked[0]!.proof).toBe(await accountProof('user-secret', userPub, asked[0]!.devicePub, t.daemonPub));
      // Approved: the encrypted API works, but the account connection is NOT written to the device list.
      await d.request({ id: 'a1', method: 'GET', path: '/api/sessions' });
      expect(await d.receive()).toMatchObject({ id: 'a1', status: 200, body: { roots: ['/work'] } });
      expect(t.devices.all).toHaveLength(0);
      expect(t.logs.some((l) => l.includes('Connected through the account'))).toBe(true);
      d.close();
    } finally {
      await t.done();
    }
  });

  it('refuses an account connection when the account server says no, and when no accountAuth is wired', async () => {
    const user = await generateKeyPair(false);
    const userPub = await exportPublic(user.publicKey);
    const denied = await setup(async () => false);
    try {
      const d = await connectDevice(denied.base, denied.daemonId, denied.daemonPub, await generateKeyPair(false), undefined, { publicKey: userPub, secret: 'user-secret' });
      expect(d).toEqual({ error: expect.stringMatching(/account sign-in was rejected/) });
    } finally {
      await denied.done();
    }
    // No accountAuth at all (QR-only daemon): the same hello is refused too.
    const qrOnly = await setup();
    try {
      const d = await connectDevice(qrOnly.base, qrOnly.daemonId, qrOnly.daemonPub, await generateKeyPair(false), undefined, { publicKey: userPub, secret: 'user-secret' });
      expect(d).toEqual({ error: expect.stringMatching(/account sign-in was rejected/) });
      expect(qrOnly.devices.all).toHaveLength(0);
    } finally {
      await qrOnly.done();
    }
  });

  it('sends the structured reason and status with an account refusal (new clients retry temporary, stop permanent), keeping the message for legacy ones', async () => {
    const user = await generateKeyPair(false);
    const userPub = await exportPublic(user.publicKey);
    const connect = async (t: Awaited<ReturnType<typeof setup>>) =>
      connectDevice(t.base, t.daemonId, t.daemonPub, await generateKeyPair(false), undefined, { publicKey: userPub, secret: 'user-secret' });
    // Permanent: a dead token — the machine-readable reason says "re-login", the message stays readable.
    const dead = await setup(async () => ({ ok: false, reason: 'token-expired', status: 401 }));
    try {
      const d = await connect(dead);
      expect(d).toMatchObject({ error: expect.stringMatching(/sign-in has expired/), reason: 'token-expired', status: 401 });
      expect(dead.logs.some((l) => l.includes('Refused an account connection') && l.includes('token-expired') && l.includes('HTTP 401'))).toBe(true);
    } finally {
      await dead.done();
    }
    // Temporary: the account server was unreachable — a retrying client may try again, a legacy one still sees text.
    const offline = await setup(async () => ({ ok: false, reason: 'offline' }));
    try {
      const d = await connect(offline);
      expect(d).toMatchObject({ error: expect.stringMatching(/unreachable/), reason: 'offline' });
      expect(d.status).toBeUndefined(); // no HTTP status was seen; the key is simply absent on the wire
    } finally {
      await offline.done();
    }
  });

  it('re-checks the account on every connection: revoking (accountAuth → false) cuts the next one off', async () => {
    const user = await generateKeyPair(false);
    const userPub = await exportPublic(user.publicKey);
    let allowed = true;
    const t = await setup(async () => allowed);
    try {
      const first = await connectDevice(t.base, t.daemonId, t.daemonPub, await generateKeyPair(false), undefined, { publicKey: userPub, secret: 'user-secret' });
      if ('error' in first) throw new Error(first.error);
      await first.request({ id: 'x', method: 'GET', path: '/api/sessions' });
      expect(await first.receive()).toMatchObject({ id: 'x', status: 200 });
      first.close();
      // The account server revoked the key: nothing is stored locally, the next connection is refused at once.
      allowed = false;
      expect(await connectDevice(t.base, t.daemonId, t.daemonPub, await generateKeyPair(false), undefined, { publicKey: userPub, secret: 'user-secret' })).toEqual({
        error: expect.stringMatching(/account sign-in was rejected/),
      });
    } finally {
      await t.done();
    }
  });
});

describe('idle connection reaping', () => {
  /** 링크 없이 relay를 직접 보는 가짜 데몬: SSE 스트림을 열고 이벤트를 수집하며, answered로 만들 때 쓴다. */
  async function fakeDaemon(base: string, daemonId: string) {
    const ac = new AbortController();
    const res = await fetch(`${base}/relay/d/${daemonId}/stream`, { headers: { authorization: `Bearer ${TOKEN}` }, signal: ac.signal });
    expect(res.status).toBe(200);
    const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
    let buf = '';
    const events: Array<{ conn: string; type: string }> = [];
    const next = async (): Promise<{ conn: string; type: string } | undefined> => {
      for (;;) {
        const i = buf.indexOf('\n\n');
        if (i >= 0) {
          const data = /^data: (.*)$/m.exec(buf.slice(0, i))?.[1];
          buf = buf.slice(i + 2);
          if (data !== undefined) return JSON.parse(data) as { conn: string; type: string };
          continue;
        }
        const { value, done } = await reader.read();
        if (done) return undefined;
        buf += value;
      }
    };
    // 스트림이 닫히면 그대로 끝난다: 테스트 종료 뒤의 read 실패가 여기서 조용히 삼켜진다.
    const drain: Promise<void> = (async () => {
      for (;;) {
        const e = await next();
        if (!e) return;
        events.push(e);
      }
    })().catch(() => {});
    const answer = async (conn: string) => {
      const r = await fetch(`${base}/relay/d/${daemonId}/send`, { method: 'POST', headers: { authorization: `Bearer ${TOKEN}` }, body: JSON.stringify({ conn, data: 'welcome' }) });
      expect(r.status).toBe(200);
    };
    return { ac, events, drain, answer };
  }

  /** answered 연결로 32개 슬롯을 전부 채운다. */
  async function fillSlots(base: string, daemonId: string, answer: (conn: string) => Promise<void>) {
    const conns: Array<{ id: string; ac: AbortController }> = [];
    for (let i = 0; i < 32; i++) {
      const id = `idle-conn-${String(i).padStart(4, '0')}-xxxx`;
      const ac = new AbortController();
      const res = await fetch(`${base}/relay/c/${daemonId}/stream?conn=${id}`, { signal: ac.signal });
      expect(res.status).toBe(200);
      await answer(id);
      conns.push({ id, ac });
    }
    return conns;
  }

  const abortAll = (conns: Array<{ ac: AbortController }>, ...extra: Array<AbortController | undefined>) => {
    for (const c of conns) c.ac.abort();
    for (const ac of extra) ac?.abort();
  };

  it('reaps an answered connection gone idle after the TTL, freeing a slot so a new connection succeeds', async () => {
    const relay = await startRelay({ port: 0, token: TOKEN, connectionTtlMs: 400, reapIntervalMs: 100 });
    const base = `http://127.0.0.1:${relay.port}`;
    const daemonId = 'test-daemon-idle-reaping';
    const d = await fakeDaemon(base, daemonId);
    const conns = await fillSlots(base, daemonId, d.answer);
    try {
      // TTL(400ms)이 지나면 유휴 answered 연결이 회수된다: 데몬에 close가 통지되고,
      // 슬롯이 비어 새 연결이 429 대신 받아들여진다.
      await until(() => d.events.some((e) => e.type === 'close' && e.conn === conns[0]!.id));
      const fresh = new AbortController();
      expect((await fetch(`${base}/relay/c/${daemonId}/stream?conn=new-conn-xxxxxxxxxxxx`, { signal: fresh.signal })).status).toBe(200);
      abortAll(conns, fresh);
    } finally {
      d.ac.abort();
      await d.drain;
      await relay.close();
    }
  }, 15_000);

  it('a quiet but alive browser connection is kept: relay pings refresh its liveness (0.8.40 회귀)', async () => {
    // 0.8.40 회귀: answered 연결의 유휴 TTL 회수가 "아무 메시지 없음"을 죽음으로 봤는데, 브라우저는 읽기만 하고
    // 조용히 듣는 게 정상이다(relay ping이 살아 있음을 증명). ping 송신 성공을 생존 신호로 갱신해야 한다.
    const relay = await startRelay({ port: 0, token: TOKEN, connectionTtlMs: 300, reapIntervalMs: 50, heartbeatMs: 100 });
    const base = `http://127.0.0.1:${relay.port}`;
    const daemonId = 'test-daemon-quiet-alive';
    const d = await fakeDaemon(base, daemonId);
    const id = 'quiet-conn-xxxxxxxxxxxx';
    const ac = new AbortController();
    const res = await fetch(`${base}/relay/c/${daemonId}/stream?conn=${id}`, { signal: ac.signal });
    expect(res.status).toBe(200);
    await d.answer(id);
    try {
      // TTL(300ms)의 5배 동안 메시지 없이 대기 — ping(100ms)이 liveness를 갱신하므로 회수되면 안 된다.
      await new Promise((r) => setTimeout(r, 1_500));
      expect(d.events.some((e) => e.type === 'close' && e.conn === id)).toBe(false);
    } finally {
      ac.abort();
      d.ac.abort();
      await d.drain;
      await relay.close();
    }
  }, 15_000);

  it('at the connection cap, reclaims the oldest-idle answered slot to admit a new connection', async () => {
    const relay = await startRelay({ port: 0, token: TOKEN }); // reaper가 끼어들지 않게 기본 TTL 사용
    const base = `http://127.0.0.1:${relay.port}`;
    const daemonId = 'test-daemon-cap-reclaim';
    const d = await fakeDaemon(base, daemonId);
    const conns = await fillSlots(base, daemonId, d.answer);
    try {
      // 가득 찬 상태에서 새 연결: 가장 오래된(첫 번째) answered 슬롯이 회수되고 새 연결은 받아들여진다.
      const fresh = new AbortController();
      expect((await fetch(`${base}/relay/c/${daemonId}/stream?conn=new-conn-xxxxxxxxxxxx`, { signal: fresh.signal })).status).toBe(200);
      await until(() => d.events.some((e) => e.type === 'close' && e.conn === conns[0]!.id));
      await until(() => d.events.some((e) => e.type === 'open' && e.conn === 'new-conn-xxxxxxxxxxxx'));
      abortAll(conns, fresh);
    } finally {
      d.ac.abort();
      await d.drain;
      await relay.close();
    }
  }, 15_000);

  it('an active connection is never reaped, even with a short TTL on the relay', async () => {
    const t = await setup(undefined, {
      relay: { connectionTtlMs: 500, reapIntervalMs: 100 },
    });
    try {
      const phone = await generateKeyPair(false);
      const dev = await connectDevice(t.base, t.daemonId, t.daemonPub, phone, t.devices.newPairingCode());
      if ('error' in dev) throw new Error(dev.error);
      // TTL(500ms)보다 짧은 간격으로 계속 활동한다 — 회수됐다면 요청이 실패한다.
      for (let i = 0; i < 8; i++) {
        await dev.request({ id: `beat-${i}`, method: 'GET', path: '/api/sessions' });
        expect(await dev.receive()).toMatchObject({ id: `beat-${i}`, status: 200 });
        await new Promise((r) => setTimeout(r, 150));
      }
      await dev.request({ id: 'final', method: 'GET', path: '/api/sessions' });
      expect(await dev.receive()).toMatchObject({ id: 'final', status: 200 });
      dev.close();
    } finally {
      await t.done();
    }
  }, 15_000);

});
