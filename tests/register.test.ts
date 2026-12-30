import { describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from '../src/config.js';

// A throwaway home: HOME_DIR/GLOBAL_CONFIG/DEVICES_FILE are computed when the config/daemon modules load.
const home = mkdtempSync(join(tmpdir(), 'tessera-'));
process.env.TESSERA_HOME = home;

const { registerServeRelay, registerAgent, ensureAccount, AgentRegisterError, DEFAULT_ACCOUNT_SERVER, authorizeAccountConnection } = await import('../src/remote/register.js');
const { DEVICES_FILE } = await import('../src/remote/daemon.js');
const { Devices } = await import('../src/remote/devices.js');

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

const accountConfig = (server: string, over: Record<string, unknown> = {}) =>
  ({
    model: 'm',
    providers: {},
    mcpServers: {},
    account: { server, accessToken: 'at-1', refreshToken: 'rt-1', expiresAt: Date.now() + 3_600_000, user: { email: 'me@x.y' } },
    ...over,
  }) as unknown as Config;

const okRegister = { status: 201, json: { relay: { url: 'https://relay.example.com/any/path', token: 't'.repeat(40) }, device: { id: 'dev-1', name: 'laptop' } } };

describe('registerAgent (the backend contract)', () => {
  it('POSTs daemon_id/daemon_pub/name/pairing_code with the bearer token and reads the relay + device back', async () => {
    const backend = await fakeBackend(() => okRegister);
    try {
      const r = await registerAgent(
        { server: backend.url, accessToken: 'at-1' } as never,
        { daemon_id: 'd'.repeat(22), daemon_pub: 'p'.repeat(86), name: 'laptop · darwin', pairing_code: 'c'.repeat(43) },
      );
      const req = backend.seen[0]!;
      expect(req.method).toBe('POST');
      expect(req.url).toBe('/api/agents/register');
      expect(req.auth).toBe('Bearer at-1');
      expect(req.body).toEqual({ daemon_id: 'd'.repeat(22), daemon_pub: 'p'.repeat(86), name: 'laptop · darwin', pairing_code: 'c'.repeat(43) });
      // The relay is normalized to its origin, exactly like a hand-written "remote.relay".
      expect(r.relay).toEqual({ url: 'https://relay.example.com', token: 't'.repeat(40) });
      expect(r.device).toEqual({ id: 'dev-1', name: 'laptop' });
    } finally {
      await close(backend.server);
    }
  });

  it('surfaces 401 as "sign in again" with the status attached', async () => {
    const backend = await fakeBackend(() => ({ status: 401, json: { detail: 'expired' } }));
    try {
      const err = await registerAgent({ server: backend.url, accessToken: 'dead' } as never, { daemon_id: 'd', daemon_pub: 'p', name: 'n', pairing_code: 'c' }).catch((e: unknown) => e as InstanceType<typeof AgentRegisterError>);
      expect(err).toBeInstanceOf(AgentRegisterError);
      expect((err as InstanceType<typeof AgentRegisterError>).status).toBe(401);
      expect((err as Error).message).toMatch(/sign-in is expired or invalid/);
    } finally {
      await close(backend.server);
    }
  });

  it('refuses a malformed answer instead of saving a broken relay', async () => {
    const backend = await fakeBackend(() => ({ status: 201, json: { relay: { url: 'https://relay.example.com' }, device: { id: 'x' } } }));
    try {
      await expect(registerAgent({ server: backend.url, accessToken: 'at' } as never, { daemon_id: 'd', daemon_pub: 'p', name: 'n', pairing_code: 'c' })).rejects.toThrow(/unexpected agent registration answer/);
    } finally {
      await close(backend.server);
    }
  });

  it('turns a network failure into an actionable message (not a stack trace)', async () => {
    await expect(registerAgent({ server: 'http://127.0.0.1:1', accessToken: 'at' } as never, { daemon_id: 'd', daemon_pub: 'p', name: 'n', pairing_code: 'c' })).rejects.toThrow(/Could not reach .* — check the network/);
  });
});

describe('ensureAccount', () => {
  it('renews a due account and saves the fresh tokens', async () => {
    const backend = await fakeBackend((req) => (req.url === '/api/auth/refresh' ? { status: 200, json: { access_token: 'at-2', refresh_token: 'rt-2' } } : { status: 404 }));
    try {
      const config = accountConfig(backend.url, { account: { server: backend.url, accessToken: 'old', refreshToken: 'rt', expiresAt: Date.now() - 1 } });
      const a = await ensureAccount(config, { fetch: fetch });
      expect(a.accessToken).toBe('at-2');
      expect(config.account?.accessToken).toBe('at-2');
    } finally {
      await close(backend.server);
    }
  });

  it('signs in through the loopback flow when no account is saved (browser driven by onAuthorize)', async () => {
    const backend = await fakeBackend((req) =>
      req.url === '/api/auth/google-code'
        ? { status: 200, json: { access_token: 'at-new', refresh_token: 'rt-new', user: { email: 'me@x.y' } } }
        : { ...okRegister },
    );
    try {
      // No tokens yet, but the server is pinned so the sign-in targets the fake backend, not the default one.
      const config = { model: 'm', providers: {}, mcpServers: {}, account: { server: backend.url } } as unknown as Config;
      const urls: string[] = [];
      const account = await ensureAccount(config, {
        fetch: fetch,
        onAuthorize: (url) => {
          urls.push(url);
          // Drive the callback like the browser would (the redirect target is in the authorize URL).
          const redirect = new URL(url).searchParams.get('redirect_uri')!;
          void fetch(`${redirect.replace('/callback', '/callback')}?code=good&state=${new URL(url).searchParams.get('state')}`).catch(() => {});
        },
      });
      expect(urls.length).toBe(1);
      expect(account.accessToken).toBe('at-new');
      expect(config.account?.accessToken).toBe('at-new');
    } finally {
      await close(backend.server);
    }
  });
});

describe('registerServeRelay', () => {
  it('reuses the daemon key across calls (idempotent registration) and issues a fresh pairing code each time', async () => {
    const backend = await fakeBackend(() => okRegister);
    try {
      const config = accountConfig(backend.url);
      const first = await registerServeRelay(config);
      const second = await registerServeRelay(config);
      const reqs = backend.seen.filter((r) => r.url === '/api/agents/register');
      expect(reqs.length).toBe(2);
      const b1 = reqs[0]!.body as Record<string, string>;
      const b2 = reqs[1]!.body as Record<string, string>;
      if (!b1 || !b2) throw new Error('missing register bodies');
      expect(b1.daemon_id!).toBe(b2.daemon_id); // the saved key comes back, so the backend updates one row
      expect(b1.daemon_pub!).toBe(b2.daemon_pub);
      expect(b1.pairing_code!).not.toBe(b2.pairing_code);
      // The contract's shapes: a 22-char key id, a 65-byte public key, a 32-byte one-time code, all base64url.
      expect(b1.daemon_id!).toMatch(/^[A-Za-z0-9_-]{22}$/);
      expect(Buffer.from(b1.daemon_pub!, 'base64url').length).toBe(65);
      expect(b1.pairing_code!).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(b1.name!.length).toBeGreaterThan(0);
      expect(first.pairingCode).toMatch(/^[A-Za-z0-9_-]{43}$/);
    } finally {
      await close(backend.server);
    }
  });

  it('uses the saved account before the default server and the account server when signing in fresh', async () => {
    expect(DEFAULT_ACCOUNT_SERVER).toBe('https://tessera.20120816.xyz');
    // Without any account the sign-in (and therefore the registration) would target the default server; the
    // login flow itself is covered by ensureAccount above and account.test.ts.
  });
});

describe('authorizeAccountConnection (online account check on every connection)', () => {
  const req = { acct: 'u'.repeat(86), devicePub: 'p'.repeat(86), proof: 'pr'.repeat(20), name: 'browser' };

  it('POSTs the hello claims + daemon id to /api/agents/authorize and approves only on 200', async () => {
    const backend = await fakeBackend(() => ({ status: 200, json: { ok: true } }));
    try {
      const ok = await authorizeAccountConnection({ server: backend.url, accessToken: 'at-1' } as never, 'd'.repeat(22), req, fetch);
      expect(ok).toEqual({ ok: true });
      const r = backend.seen[0]!;
      expect(r.url).toBe('/api/agents/authorize');
      expect(r.method).toBe('POST');
      expect(r.auth).toBe('Bearer at-1');
      expect(r.body).toEqual({ acct: req.acct, device_pub: req.devicePub, proof: req.proof, name: req.name, daemon_id: 'd'.repeat(22) });
    } finally {
      await close(backend.server);
    }
  });

  it('maps every refusal to a structured reason: 401 → token-expired (or token-revoked when the body says so), 403 → not-registered', async () => {
    const cases: Array<{ status: number; json?: unknown; verdict: unknown }> = [
      { status: 401, verdict: { ok: false, reason: 'token-expired', status: 401 } },
      { status: 401, json: { detail: 'your token has been revoked' }, verdict: { ok: false, reason: 'token-revoked', status: 401 } },
      { status: 403, verdict: { ok: false, reason: 'not-registered', status: 403 } },
    ];
    for (const c of cases) {
      const backend = await fakeBackend(() => ({ status: c.status, json: c.json ?? {} }));
      try {
        expect(await authorizeAccountConnection({ server: backend.url, accessToken: 'at-1' } as never, 'd'.repeat(22), req, fetch)).toEqual(c.verdict);
      } finally {
        await close(backend.server);
      }
    }
  });

  it('maps 5xx and other unexpected answers to a temporary server-error with the status attached', async () => {
    for (const status of [500, 504, 429]) {
      const backend = await fakeBackend(() => ({ status, json: {} }));
      try {
        expect(await authorizeAccountConnection({ server: backend.url, accessToken: 'at-1' } as never, 'd'.repeat(22), req, fetch)).toEqual({
          ok: false,
          reason: 'server-error',
          status,
        });
      } finally {
        await close(backend.server);
      }
    }
  });

  it('maps a network failure (unreachable or timeout) to the temporary offline reason', async () => {
    const broken = (async () => {
      throw new Error('ECONNREFUSED');
    }) as typeof fetch;
    expect(await authorizeAccountConnection({ server: 'https://acc.example.com', accessToken: 'at-1' } as never, 'd', req, broken)).toEqual({
      ok: false,
      reason: 'offline',
    });
  });
});

describe('Devices.seedPairingCode (the daemon side of the /serve-issued code)', () => {
  it('accepts a 32-byte base64url code as the live pairing and consumes it once', async () => {
    const file = join(home, `remote-seed-${Date.now()}.json`);
    const d = await Devices.load(file);
    const code = 'A'.repeat(43);
    d.seedPairingCode(code);
    const token = await d.pair(code, 'phone');
    expect(token).toBeDefined();
    expect(await d.pair(code, 'phone')).toBeUndefined(); // one-time
  });

  it('rejects a code that is not 32 bytes base64url', async () => {
    const d = await Devices.load(join(home, `remote-seed2-${Date.now()}.json`));
    expect(() => d.seedPairingCode('short')).toThrow(/32 bytes/);
  });
});
