import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { App } from '../src/app.js';
import { SessionController } from '../src/remote/controller.js';
import { Devices } from '../src/remote/devices.js';
import { deviceHello, exportPublic, generateKeyPair, keyId, type Welcome } from '../src/remote/e2e.js';
import { startLink } from '../src/remote/link.js';
import { startRelay } from '../src/remote/relay.js';
import type { Hub } from '../src/remote/server.js';
import type { AccountAuthorization } from '../src/remote/register.js';
import { remoteCheckRows, type RemoteDiagnostics } from '../src/doctor.js';

/**
 * P1-8 원격 진단 — link 상태 스냅샷(계정 거부 링버퍼 포함)과 doctor의 remote 섹션 행 생성.
 * 문서: tessera-app/docs/remote-reconnect-hardening.md
 */

const TOKEN = 'r'.repeat(43); // relay 토큰 최소 32자

/** remote-relay.test.ts와 동일한 최소 브라우저 클라이언트 (IndexedDB 없는 RelayTransport). */
async function connectDevice(base: string, daemonId: string, daemonPub: string, device: CryptoKeyPair, secret?: string, account?: { publicKey: string; secret: string }) {
  const conn = `conn-${Math.random().toString(36).slice(2)}-xxxxxxxx`;
  const ac = new AbortController();
  const res = await fetch(`${base}/relay/c/${daemonId}/stream?conn=${conn}`, { signal: ac.signal });
  const reader = res.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buf = '';
  const next = async (): Promise<string> => {
    for (;;) {
      const i = buf.indexOf('\n\n');
      if (i >= 0) {
        const block = buf.slice(0, i);
        buf = buf.slice(i + 2);
        const data = /^data: (.*)$/m.exec(block)?.[1];
        if (data !== undefined) return data;
        continue;
      }
      const { value, done } = await reader.read();
      if (done) throw new Error('closed');
      buf += value;
    }
  };
  const send = async (data: string) => {
    await fetch(`${base}/relay/c/${daemonId}/send`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ conn, data }) });
  };
  const { hello, finish } = await deviceHello(device, daemonPub, secret ? { pairingSecret: secret, name: 'test phone' } : account ? { account, name: 'test browser' } : {});
  await send(JSON.stringify(hello));
  const reply = JSON.parse(await next()) as Welcome | { type: 'error'; error: string; reason?: string; status?: number };
  if (reply.type === 'error') {
    ac.abort();
    return reply;
  }
  const deviceSide = await finish(reply as Welcome);
  return {
    close: () => ac.abort(),
    request: async (m: { id: string; method: string; path: string }) => {
      await send(JSON.stringify(m));
      return JSON.parse(await next()) as unknown;
    },
    receive: next,
    _deviceSide: deviceSide,
  };
}

async function linkHarness(accountAuth?: () => Promise<AccountAuthorization | boolean>) {
  const relay = await startRelay({ port: 0, token: TOKEN });
  const base = `http://127.0.0.1:${relay.port}`;
  const app = {
    agent: { sessionId: 's1', model: { id: 'mock', reasoning: false }, thinking: false, messages: [], interject() {}, takeInterjections: () => [] },
    ctx: { cwd: '/work' },
    permissions: { mode: 'default' },
    run: async function* (): AsyncGenerator<{ type: string; text?: string }> {
      yield { type: 'text', text: 'hi' };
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
  const devices = await Devices.load(join(mkdtempSync(join(tmpdir(), 'tessera-doc-')), 'remote.json'));
  const daemonKey = await devices.daemonKey();
  const daemonPub = await exportPublic(daemonKey.publicKey);
  const logs: string[] = [];
  const link = startLink({
    relay: base,
    token: TOKEN,
    daemonKey,
    daemonPub,
    daemonId: await keyId(daemonPub),
    hub,
    devices,
    log: (l) => logs.push(l),
    ...(accountAuth ? { accountAuth } : {}),
  });
  await new Promise<void>((done) => {
    const t = setInterval(() => logs.some((l) => l.startsWith('Connected')) && (clearInterval(t), done()), 50);
  });
  return { base, daemonId: await keyId(daemonPub), daemonPub, devices, logs, link, done: async () => { link.close(); await relay.close(); } };
}

describe('link status snapshot (P1-8)', () => {
  it('연결되면 connected=true·마지막 수신 시각을 기록한다', async () => {
    const t = await linkHarness();
    try {
      const st = t.link.status();
      expect(st.connected).toBe(true);
      expect(st.lastRecvAt).toBeGreaterThan(0);
      expect(st.reconnects).toBe(0);
      expect(st.refusals).toHaveLength(0);
    } finally {
      await t.done();
    }
  });

  it('계정 연결 거부 시 사유가 링버퍼에 기록된다(최신이 앞쪽)', async () => {
    const user = await generateKeyPair(false);
    const userPub = await exportPublic(user.publicKey);
    const t = await linkHarness(async () => ({ ok: false, reason: 'not-registered' }));
    try {
      const d = await connectDevice(t.base, t.daemonId, t.daemonPub, await generateKeyPair(false), undefined, { publicKey: userPub, secret: 'user-secret' });
      expect(d).toMatchObject({ reason: 'not-registered' });
      // 거부 기록은 비동기 링버퍼에 쌓인다 — 짧게 대기 후 스냅샷 확인
      await new Promise((r) => setTimeout(r, 300));
      const st = t.link.status();
      expect(st.refusals.length).toBeGreaterThanOrEqual(1);
      expect(st.refusals[0]!.reason).toBe('not-registered');
      expect(st.refusals[0]!.at).toBeGreaterThan(0);
    } finally {
      await t.done();
    }
  });
});

describe('doctor remote check rows (P1-8)', () => {
  const base: RemoteDiagnostics = { port: 8723, serving: true, supervision: 'launchd' };

  it('serve 실행 중+감시됨: 정상 행', () => {
    const rows = remoteCheckRows({ ...base, relayUrl: 'https://relay.example', link: { connected: true, lastRecvAt: Date.now() - 2_000, reconnects: 1 } });
    const serve = rows.find((r) => r.name === 'Remote serve')!;
    expect(serve.ok).toBe(true);
    expect(serve.detail).toContain('listening');
    expect(serve.detail).toContain('launchd');
    const link = rows.find((r) => r.name === 'Remote relay link')!;
    expect(link.ok).toBe(true);
    expect(link.detail).toContain('connected');
    expect(link.detail).toContain('1 reconnects');
    expect(rows.find((r) => r.name === 'Remote supervision')!.ok).toBe(true);
  });

  it('serve가 꺼져 있으면 안내 행', () => {
    const rows = remoteCheckRows({ ...base, serving: false });
    const serve = rows.find((r) => r.name === 'Remote serve')!;
    expect(serve.ok).toBe(false);
    expect(serve.detail).toContain('/serve');
  });

  it('상태 파일이 멈추면(15s 초과) serve 사망 경고', () => {
    const now = Date.now();
    const rows = remoteCheckRows({ ...base, link: { connected: true }, statusUpdatedAt: now - 60_000 }, now);
    const link = rows.find((r) => r.name === 'Remote relay link')!;
    expect(link.ok).toBe('warn');
    expect(link.detail).toContain('멈췄다');
  });

  it('구버전 serve(상태 파일 없음) 경고 + 감시 미설치 경고', () => {
    const rows = remoteCheckRows({ ...base, supervision: false });
    expect(rows.find((r) => r.name === 'Remote relay link')!.detail).toContain('상태 파일이 없다');
    expect(rows.find((r) => r.name === 'Remote supervision')!.ok).toBe('warn');
  });

  it('최근 계정 거부는 경고 행으로 노출된다', () => {
    const rows = remoteCheckRows({
      ...base,
      link: { connected: true, lastRecvAt: Date.now(), refusals: [{ reason: 'token-expired', status: 401, at: Date.now() }] },
    });
    const row = rows.find((r) => r.name === 'Account refusals')!;
    expect(row.ok).toBe('warn');
    expect(row.detail).toContain('token-expired');
    expect(row.detail).toContain('401');
  });

  it('relay 미설정은 경고', () => {
    const rows = remoteCheckRows({ ...base });
    expect(rows.find((r) => r.name === 'Remote relay')!.ok).toBe('warn');
  });
});
