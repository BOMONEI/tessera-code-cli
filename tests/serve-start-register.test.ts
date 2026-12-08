import { describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// A throwaway home: HOME_DIR/GLOBAL_CONFIG/DEVICES_FILE are computed when the config/daemon modules load.
const home = mkdtempSync(join(tmpdir(), 'tessera-'));
process.env.TESSERA_HOME = home;

const { serve, savedAccount, serveStartRegistration } = await import('../src/remote/daemon.js');
const { GLOBAL_CONFIG } = await import('../src/config.js');

/** One scripted backend endpoint; records every request (url, method, auth, body). */
async function fakeBackend(handler: (req: { url: string; method: string; auth?: string; body: unknown }) => { status: number; json?: unknown }): Promise<{ server: Server; seen: Array<{ url: string; method: string; auth?: string; body: unknown }>; url: string }> {
  const seen: Array<{ url: string; method: string; auth?: string; body: unknown }> = [];
  const server = createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? (JSON.parse(raw) as unknown) : undefined;
      seen.push({ url: req.url ?? '', method: req.method ?? '', auth: req.headers.authorization, body });
      const out = handler(seen[seen.length - 1]!);
      res.writeHead(out.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out.json ?? {}));
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return { server, seen, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

async function close(server: Server): Promise<void> {
  await new Promise((done) => server.close(done));
}

/** Signs in on `server` in the throwaway home, far from any token refresh. */
async function saveAccountAt(server: string): Promise<void> {
  const raw = await import('node:fs/promises').then((f) => f.readFile(GLOBAL_CONFIG, 'utf8').catch(() => '{}'));
  let json: Record<string, unknown>;
  try {
    json = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    json = {};
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) json = {};
  json.account = { server, accessToken: 'at-1', refreshToken: 'rt-1', expiresAt: Date.now() + 86_400_000, user: { email: 'me@x.y' } };
  writeFileSync(GLOBAL_CONFIG, JSON.stringify(json, null, 2), { mode: 0o600 });
}

const okRegister = (base: string) => ({ status: 201, json: { relay: { url: `${base}/any/path`, token: 't'.repeat(40) }, device: { id: 'dev-1', name: 'laptop' } } });

/** Runs serve until `until` sees the expected log lines, lets `while` run against the live serve, then stops it. */
async function runServe(until: (lines: string[]) => boolean, whileRunning?: (lines: string[]) => Promise<void>, ms = 10_000): Promise<string[]> {
  const lines: string[] = [];
  const ac = new AbortController();
  const done = serve({ port: 0, log: (l) => lines.push(l), signal: ac.signal }).catch((e: unknown) => `serve threw: ${(e as Error).message}`);
  const ok = await Promise.race([
    new Promise<boolean>((resolve) => {
      const t = setInterval(() => {
        if (until(lines)) {
          clearInterval(t);
          resolve(true);
        }
      }, 25);
      setTimeout(() => {
        clearInterval(t);
        resolve(false);
      }, ms);
    }),
  ]);
  if (ok && whileRunning) await whileRunning(lines);
  ac.abort();
  const result = await done;
  if (typeof result === 'string') throw new Error(result);
  if (!ok) throw new Error(`serve never logged what was expected:\n${lines.join('\n')}`);
  return lines;
}

const pairCode = (lines: string[]): string | undefined => {
  const m = lines.join('\n').match(/#pair=([A-Za-z0-9_-]{43})/);
  return m?.[1];
};

describe('savedAccount', () => {
  it('returns the account only when it has an access token (no sign-in is ever triggered from serve start)', async () => {
    writeFileSync(GLOBAL_CONFIG, JSON.stringify({ account: { server: 'https://x', refreshToken: 'r' } }), { mode: 0o600 });
    expect(await savedAccount()).toBeUndefined();
    await saveAccountAt('https://x');
    expect((await savedAccount())?.accessToken).toBe('at-1');
    writeFileSync(GLOBAL_CONFIG, 'not json');
    expect(await savedAccount()).toBeUndefined();
  });
});

describe('serveStartRegistration', () => {
  it('renews the registration idempotently: the same daemon key, a fresh pairing code, the relay back', async () => {
    const backend = await fakeBackend(() => okRegister(backend.url));
    try {
      const first = await serveStartRegistration({ server: backend.url, accessToken: 'at-1' } as never);
      const second = await serveStartRegistration({ server: backend.url, accessToken: 'at-1' } as never);
      const req = backend.seen[0]!;
      expect(req.method).toBe('POST');
      expect(req.url).toBe('/api/agents/register');
      expect(req.auth).toBe('Bearer at-1');
      expect(String((req.body as { daemon_id: string }).daemon_id)).toHaveLength(22);
      expect(first.pairingCode).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(second.pairingCode).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(second.pairingCode).not.toBe(first.pairingCode);
      expect(second.relay).toEqual(first.relay);
      expect(second.device).toEqual(first.device);
      expect(backend.seen).toHaveLength(2);
    } finally {
      await close(backend.server);
    }
  });
});

describe('serve start registration (the daemon-restart self-healing hook)', () => {
  it('registers with the saved account on boot and seeds the registered code for the first pairing link', async () => {
    const backend = await fakeBackend(() => okRegister(backend.url));
    try {
      await saveAccountAt(backend.url);
      const lines = await runServe(
        (ls) => ls.some((l) => l.includes('Pair a browser')),
        async (ls) => {
          // The seeded code is the one this running serve accepts: pairing over its own HTTP API works.
          const port = ls.find((l) => l.startsWith('tessera-code serve: http://'))!.match(/:(\d+)/)![1];
          const paired = await fetch(`http://127.0.0.1:${port}/api/pair`, {
            method: 'POST',
            headers: { 'content-type': 'application/json', 'x-tessera': '1' },
            body: JSON.stringify({ code: pairCode(ls), name: 'phone' }),
          });
          expect(paired.status).toBe(200);
          expect(((await paired.json()) as { token?: string }).token).toBeTruthy();
        },
      );
      expect(lines.join('\n')).toContain(`registered with ${backend.url} (device dev-1)`);
      const reg = backend.seen.find((r) => r.url === '/api/agents/register')!;
      expect(reg.auth).toBe('Bearer at-1');
      const code = pairCode(lines);
      // The link's code is the one that was registered: the backend can pair with the code it stored.
      expect(code).toBe((reg.body as { pairing_code: string }).pairing_code);
      // The relay the backend handed out is saved as "remote.relay".
      const saved = JSON.parse(await import('node:fs/promises').then((f) => f.readFile(GLOBAL_CONFIG, 'utf8'))) as { remote?: { relay?: { url?: string } } };
      expect(saved.remote?.relay?.url).toBe(backend.url);
    } finally {
      await close(backend.server);
    }
  });

  it('keeps serving when the backend is down: a warning line, and the local pairing link still appears', async () => {
    const dead = await fakeBackend(() => ({ status: 500 }));
    const port = (dead.server.address() as AddressInfo).port;
    await close(dead.server);
    await saveAccountAt(`http://127.0.0.1:${port}`);
    const lines = await runServe((ls) => ls.some((l) => l.includes('Pair a browser')));
    expect(lines.join('\n')).toMatch(/⚠ self-registration failed/);
    expect(pairCode(lines)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(lines.join('\n')).toContain('this computer: http://127.0.0.1:');
  });

  it('says to sign in again on 401, but still keeps serving', async () => {
    const backend = await fakeBackend(() => ({ status: 401, json: { detail: 'expired' } }));
    try {
      await saveAccountAt(backend.url);
      const lines = await runServe((ls) => ls.some((l) => l.includes('Pair a browser')));
      expect(lines.join('\n')).toMatch(/⚠ self-registration failed: .*sign-in is expired or invalid — run \/account login <server>/);
      expect(pairCode(lines)).toMatch(/^[A-Za-z0-9_-]{43}$/);
    } finally {
      await close(backend.server);
    }
  });

  it('re-registering after a daemon restart renews the code with the same device (idempotent)', async () => {
    const backend = await fakeBackend(() => okRegister(backend.url));
    try {
      await saveAccountAt(backend.url);
      const first = await runServe((ls) => ls.some((l) => l.includes('Pair a browser')));
      const second = await runServe((ls) => ls.some((l) => l.includes('Pair a browser')));
      const regs = backend.seen.filter((r) => r.url === '/api/agents/register');
      expect(regs).toHaveLength(2);
      expect(regs[1]!.body).toMatchObject({ daemon_id: (regs[0]!.body as { daemon_id: string }).daemon_id });
      expect(pairCode(first)).toBe((regs[0]!.body as { pairing_code: string }).pairing_code);
      expect(pairCode(second)).toBe((regs[1]!.body as { pairing_code: string }).pairing_code);
      expect(pairCode(second)).not.toBe(pairCode(first));
      expect(second.join('\n')).toContain('(device dev-1)');
    } finally {
      await close(backend.server);
    }
  });
});
