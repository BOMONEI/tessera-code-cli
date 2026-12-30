import { describe, expect, it } from 'vitest';
import type { AccountState } from '../src/config.js';
import { refreshAccount } from '../src/account.js';
import { AccountTokenRefresher, type AccountTokenRefreshDeps } from '../src/remote/daemon.js';

/** An expired saved account: a reconnection now must renew it before authorizing. */
const acc = (over: Partial<AccountState> = {}): AccountState => ({
  server: 'http://backend',
  accessToken: 'at-1',
  refreshToken: 'rt-1',
  expiresAt: Date.now() - 1000,
  user: { email: 'me@x.y' },
  ...over,
});

interface Harness extends AccountTokenRefreshDeps {
  /** What config.json holds (only `save` writes it, as saveGlobalSetting would). */
  disk: () => AccountState | undefined;
  saved: AccountState[];
  lines: string[];
  refreshCalls: Array<{ body: unknown; signal?: AbortSignal }>;
}

/** Real refreshAccount + scripted refresh endpoint, like the account.test.ts fakes; everything else injectable. */
function harness(over: Partial<AccountTokenRefreshDeps> = {}): Harness {
  let stored: AccountState | undefined = acc();
  const h: Harness = {
    load: async () => stored,
    disk: () => stored,
    refresh: refreshAccount,
    save: async (a) => {
      h.saved.push(a);
      stored = a;
    },
    fetchFn: (async (url: string, init?: RequestInit) => {
      expect(String(url)).toBe('http://backend/api/auth/refresh');
      h.refreshCalls.push({ body: JSON.parse(String(init?.body)), signal: init?.signal as AbortSignal });
      return new Response(JSON.stringify({ access_token: 'at-2', refresh_token: 'rt-2' }), { status: 200 });
    }) as unknown as typeof fetch,
    log: (l) => h.lines.push(l),
    saved: [],
    lines: [],
    refreshCalls: [],
    ...over,
  };
  return h;
}

describe('the serve account token refresh (single-flight)', () => {
  it('runs ONE refresh for concurrent accountAuth calls and hands the same fresh state to every caller', async () => {
    const h = harness();
    const refresher = new AccountTokenRefresher(h);
    const results = await Promise.all(Array.from({ length: 5 }, () => refresher.current()));
    expect(h.refreshCalls).toHaveLength(1); // the rotated refresh token was consumed exactly once
    expect(h.refreshCalls[0]?.body).toEqual({ refresh_token: 'rt-1' });
    expect(h.refreshCalls[0]?.signal).toBeInstanceOf(AbortSignal); // the 15s handshake-budget cap is applied
    for (const r of results) {
      expect(r?.accessToken).toBe('at-2');
      expect(r?.refreshToken).toBe('rt-2');
      expect(r?.expiresAt).toBeGreaterThan(Date.now());
    }
    expect(h.saved).toHaveLength(1); // persisted once, not once per connection
    expect(h.disk()?.accessToken).toBe('at-2');
    expect(h.lines).toEqual([]); // nothing to warn about on success
  });

  it('does not refresh at all while the token is still good, and returns undefined without a saved account', async () => {
    const h = harness({ load: async () => acc({ expiresAt: Date.now() + 3_600_000 }) });
    expect((await new AccountTokenRefresher(h).current())?.accessToken).toBe('at-1');
    expect(h.refreshCalls).toHaveLength(0);
    expect(await new AccountTokenRefresher({ ...h, load: async () => undefined }).current()).toBeUndefined();
  });

  it('keeps the connection working when saving fails: loud warning, fresh in-memory state, no second refresh', async () => {
    const h = harness({
      save: async () => {
        throw new Error('disk full');
      },
    });
    const refresher = new AccountTokenRefresher(h);
    const results = await Promise.all([refresher.current(), refresher.current(), refresher.current()]);
    expect(h.refreshCalls).toHaveLength(1);
    for (const r of results) expect(r?.accessToken).toBe('at-2'); // this session still gets the fresh token
    expect(h.saved).toHaveLength(0);
    expect(h.disk()?.accessToken).toBe('at-1'); // config.json never received the rotated refresh token
    expect(h.lines.join('\n')).toMatch(/could NOT be saved/);
    expect(h.lines.join('\n')).toMatch(/\/sync login/);
    expect(h.lines.join('\n')).toMatch(/re-login|no longer works/);
    // A later connection must NOT re-consume the already-rotated refresh token from the stale disk copy.
    const later = await refresher.current();
    expect(later?.accessToken).toBe('at-2');
    expect(h.refreshCalls).toHaveLength(1);
  });

  it('falls through with the old token when the refresh is refused, without touching config.json', async () => {
    const h = harness({ fetchFn: (async () => new Response('nope', { status: 401 })) as unknown as typeof fetch });
    const fresh = await new AccountTokenRefresher(h).current();
    expect(fresh?.accessToken).toBe('at-1');
    expect(h.saved).toHaveLength(0);
    expect(h.lines).toEqual([]);
  });

  it('never rejects the connection path when the injected refresh throws', async () => {
    const h = harness({ refresh: async () => { throw new Error('network down'); } });
    const fresh = await new AccountTokenRefresher(h).current();
    expect(fresh?.accessToken).toBe('at-1');
    expect(h.lines.join('\n')).toMatch(/account token refresh failed/);
  });
});
