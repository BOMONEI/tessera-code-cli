/**
 * `/serve` without a relay: signs in with the AI Chat account (src/account.ts) and registers this computer at the
 * backend, which returns the relay (URL + token) to save as "remote.relay" and a device row for the device list.
 * Registration is idempotent per daemon key: the ECDH key from remote.json is reused, so running /serve again
 * updates the same registration and issues a fresh one-time pairing code.
 */
import { hostname, platform } from 'node:os';
import { accountRefreshDue, loginAccount, normalizeServer, refreshAccount, saveAccount } from '../account.js';
import type { AccountState, Config } from '../config.js';
import { DEVICES_FILE, relaySettings } from './daemon.js';
import { Devices, printable } from './devices.js';
import { exportPublic, keyId } from './e2e.js';

/** The backend used when no account is saved yet (the AI Chat deployment this CLI ships with). */
export const DEFAULT_ACCOUNT_SERVER = 'https://tessera.20120816.xyz';

/** The registration request; the field names are the backend's contract and must not be renamed. */
export interface AgentRegistrationRequest {
  /** This computer's public key id on the relay (22 characters of base64url). */
  daemon_id: string;
  /** The daemon's raw public key, base64url (65 bytes, uncompressed P-256 point). */
  daemon_pub: string;
  /** Where the device list shows this computer (hostname · platform). */
  name: string;
  /** The one-time code this serve accepts for its first pairing (32 bytes base64url, valid 10 minutes). */
  pairing_code: string;
}

/** The backend's answer: the relay to serve through, and the device row it now keeps. */
export interface AgentRegistration {
  relay: { url: string; token: string };
  device: { id: string; name: string };
}

/** A registration failure with the HTTP status attached (401 means the account tokens are dead — sign in again). */
export class AgentRegisterError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'AgentRegisterError';
  }
}

export interface RegisterOptions {
  fetch?: typeof fetch;
  /** Drives the sign-in in tests instead of opening the browser. */
  onAuthorize?: (url: string) => void | Promise<void>;
}

/** The account to register with: the saved one (renewed when it is due), or a fresh sign-in on the saved server, else the default one. */
export async function ensureAccount(config: Config, opts: RegisterOptions = {}): Promise<AccountState> {
  const existing = config.account;
  if (existing?.accessToken) {
    if (accountRefreshDue(existing)) {
      const fresh = await refreshAccount(existing, opts.fetch);
      if (fresh) {
        await saveAccount(config, fresh);
        return fresh;
      }
      // The refresh could not run (offline or refused): the register call decides — a 401 there says to sign in again.
    }
    return existing;
  }
  const account = await loginAccount(existing?.server ?? DEFAULT_ACCOUNT_SERVER, { fetch: opts.fetch, onAuthorize: opts.onAuthorize });
  await saveAccount(config, account);
  return account;
}

/** POSTs the registration; the answer's relay is normalized (HTTPS origin) exactly like a hand-written one would be. */
export async function registerAgent(account: AccountState, req: AgentRegistrationRequest, fetchFn: typeof fetch = fetch): Promise<AgentRegistration> {
  const server = normalizeServer(account.server);
  let r: Response;
  try {
    r = await fetchFn(`${server}/api/agents/register`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${account.accessToken}` },
      body: JSON.stringify(req),
      signal: AbortSignal.timeout(30_000),
    });
  } catch (e) {
    throw new AgentRegisterError(`Could not reach ${server} (${(e as Error).message}) — check the network and run /serve again.`);
  }
  if (r.status === 401) throw new AgentRegisterError('The account sign-in is expired or invalid — run /account login <server>, then /serve again.', 401);
  if (!r.ok) throw new AgentRegisterError(`${server} refused the agent registration (HTTP ${r.status}).`, r.status);
  const j = (await r.json().catch(() => undefined)) as { relay?: { url?: unknown; token?: unknown }; device?: { id?: unknown; name?: unknown } } | undefined;
  if (typeof j?.relay?.url !== 'string' || typeof j.relay.token !== 'string' || !j.relay.token || typeof j.device?.id !== 'string' || typeof j.device?.name !== 'string') {
    throw new AgentRegisterError(`${server} sent an unexpected agent registration answer (HTTP ${r.status}).`, r.status);
  }
  return { relay: relaySettings({ url: j.relay.url, token: j.relay.token }), device: { id: j.device.id, name: j.device.name } };
}

/** 웹앱(app)이 저장 코드로 자동 페어링할 수 있게, 데몬이 지금 수용 중인 코드를 백엔드에 갱신한다.
 *  /serve 기동 자재등록 외에 주기 갱신(10분 만료 대응)과 p 키(새 코드) 동기화에 쓴다. */
export async function refreshRegistration(account: AccountState, pairingCode: string, opts: RegisterOptions = {}): Promise<AgentRegistration> {
  const devices = await Devices.load(DEVICES_FILE);
  const key = await devices.daemonKey();
  const daemonPub = await exportPublic(key.publicKey);
  const daemonId = await keyId(daemonPub);
  return registerAgent(account, { daemon_id: daemonId, daemon_pub: daemonPub, name: printable(`${hostname()} · ${platform()}`), pairing_code: pairingCode }, opts.fetch);
}

/** Why the account server denied a connection: `offline`/`server-error` are temporary (retry), while
 *  `token-expired`/`token-revoked`/`not-registered` are permanent (the user must sign in / register again). */
export type AccountAuthReason = 'token-expired' | 'token-revoked' | 'not-registered' | 'server-error' | 'offline';

/** The account server's verdict on a connection: approved, or denied with a structured reason (plus the HTTP
 *  status when one was seen) so clients can retry temporary errors and stop on permanent ones. */
export type AccountAuthorization = { ok: true } | { ok: false; reason: AccountAuthReason; status?: number };

/**
 * Account login, online check: forwards a hello's `acct`/`acct_proof` (plus this daemon's id and the connecting
 * browser's public key) to the account server, which holds the account's user key and its secret. The server
 * answers 200 only when the proof verifies against the stored key *and* the daemon belongs to that account —
 * anything else (offline server, dead token, revoked key, unknown daemon) denies the connection, each with its
 * own structured reason instead of a bare "refused".
 */
export async function authorizeAccountConnection(
  account: AccountState,
  daemonId: string,
  req: { acct: string; devicePub: string; proof: string; name: string },
  fetchFn: typeof fetch = fetch,
): Promise<AccountAuthorization> {
  const server = normalizeServer(account.server);
  let r: Response;
  try {
    r = await fetchFn(`${server}/api/agents/authorize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${account.accessToken}` },
      body: JSON.stringify({
        acct: req.acct,
        device_pub: req.devicePub,
        proof: req.proof,
        name: req.name,
        daemon_id: daemonId,
      }),
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return { ok: false, reason: 'offline' }; // unreachable or timed out: deny rather than let an unverified connection through
  }
  if (r.status === 200) return { ok: true };
  if (r.status === 401) {
    // Both dead-token cases deny; the body (when the backend says so) tells a plain expiry from a revoked token.
    const body = await r.text().catch(() => '');
    return { ok: false, reason: /revo?ke/i.test(body) ? 'token-revoked' : 'token-expired', status: 401 };
  }
  if (r.status === 403) return { ok: false, reason: 'not-registered', status: 403 }; // user key / device unknown to the account
  return { ok: false, reason: 'server-error', status: r.status }; // 5xx, 429, or any other refusal: temporary
}

/** Everything /serve needs when it has no relay: the account, this computer's daemon key, a one-time pairing code, and the backend's relay. */
export async function registerServeRelay(config: Config, opts: RegisterOptions = {}): Promise<AgentRegistration & { pairingCode: string }> {
  const account = await ensureAccount(config, opts);
  const devices = await Devices.load(DEVICES_FILE);
  const key = await devices.daemonKey(); // created and saved on first use; reused afterwards (idempotent registration)
  const daemonPub = await exportPublic(key.publicKey);
  const daemonId = await keyId(daemonPub);
  const pairingCode = devices.newPairingCode(); // 32 bytes base64url, the same shape the pairing links carry
  const name = printable(`${hostname()} · ${platform()}`);
  const assigned = await registerAgent(account, { daemon_id: daemonId, daemon_pub: daemonPub, name, pairing_code: pairingCode }, opts.fetch);
  return { ...assigned, pairingCode };
}
