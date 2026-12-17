import { BASE_URL } from '../config.js';
import type { LanguageModelV4, LanguageModelV4CallOptions } from '@ai-sdk/provider';

type Undici = typeof import('undici');
let pool: Promise<{ agent: InstanceType<Undici['Agent']>; fetch: Undici['fetch'] }> | undefined;

/**
 * One connection pool for every API call. Node's fetch drops idle connections after 4s, so a turn that starts
 * after the user typed for a while paid a new TLS handshake (~300-400ms) each time; OpenCode Go (Cloudflare) keeps
 * idle connections well over a minute, so they are kept for 60s. undici loads on first use (it costs ~90ms).
 */
function connections() {
  pool ??= import('undici').then((mod) => {
    const u = (mod as unknown as { default?: Undici }).default ?? mod; // CommonJS: bundled under `default`
    // headersTimeout: a connection that silently died (Wi-Fi/VPN switch) fails in 2 minutes, not undici's 5.
    return { agent: new u.Agent({ keepAliveTimeout: 60_000, keepAliveMaxTimeout: 600_000, headersTimeout: 120_000 }), fetch: u.fetch };
  });
  return pool;
}

/** A kept-alive socket the network dropped meanwhile (laptop sleep, Wi-Fi/VPN switch) fails before any response. */
function staleSocket(e: unknown): boolean {
  const cause = (e as { cause?: { code?: string } })?.cause;
  return ['UND_ERR_SOCKET', 'ECONNRESET', 'EPIPE', 'UND_ERR_CLOSED'].includes(cause?.code ?? '');
}

export const apiFetch: typeof fetch = async (input, init) => {
  const { agent, fetch } = await connections();
  const send = () => fetch(input as Parameters<Undici['fetch']>[0], { ...(init as Parameters<Undici['fetch']>[1]), dispatcher: agent }) as unknown as Promise<Response>;
  try {
    return await send();
  } catch (e) {
    // No response arrived, so the request never ran: retry once on a fresh connection before the caller
    // treats it as an outage.
    if (staleSocket(e) && !init?.signal?.aborted && typeof init?.body !== 'object') return send();
    throw e;
  }
};

/** Closes the pooled connections, so a one-shot run (-p, --repl) does not outlive its work waiting for
 *  keep-alive sockets to close (the pool holds them for 60 s). */
export async function closePool(): Promise<void> {
  const p = pool;
  pool = undefined;
  if (p) await p.then(({ agent }) => agent.close()).catch(() => {});
}

/**
 * Whether an error is a transport failure (the connection dropped, or died before the first byte) rather than
 * an application error: retried on the SAME model, never a different one.
 */
export function isTransportError(e: unknown): boolean {
  const err = e as { statusCode?: number; responseBody?: string };
  if (typeof err?.statusCode === 'number' || err?.responseBody) return false; // a real HTTP answer: report it, do not re-send
  for (let cur: unknown = e; cur instanceof Error; cur = (cur as { cause?: unknown }).cause) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === 'string' && /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|EPIPE|EHOSTUNREACH|ENETUNREACH|UND_ERR_SOCKET|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_BODY_TIMEOUT|UND_ERR_CLOSED)$/.test(code)) return true;
    if ((cur as { isRetryable?: boolean }).isRetryable === true) return true;
    if (/fetch failed|socket|network|terminated|other side closed|timed out|timeout of/i.test(cur.message)) return true;
  }
  return false;
}

/**
 * HTTP answers worth re-sending: rate limits (429) and transient server faults (502/503/504). Other statuses
 * (400 bad request, 401 bad key) are application errors the retry must never mask.
 */
export function isRetryableStatus(e: unknown): boolean {
  const code = (e as { statusCode?: number })?.statusCode;
  return code === 429 || code === 502 || code === 503 || code === 504;
}

/** A 429/5xx response's Retry-After, in ms — undefined when absent or unparsable (the caller then uses its own
 *  backoff). A header that says 0 means "retry now" and is honored as such; capped at 2 minutes. */
export function retryAfterMs(e: unknown): number | undefined {
  const err = e as { responseHeaders?: Record<string, string>; headers?: Record<string, string> };
  const raw = err?.responseHeaders?.['retry-after'] ?? err?.headers?.['retry-after'];
  const seconds = Number(raw);
  return raw !== undefined && Number.isFinite(seconds) && seconds >= 0 && seconds <= 120 ? seconds * 1000 : undefined;
}

/**
 * Wraps a model so its stream setup is retried on a transport error, always on the SAME model: a stream that
 * dies before the first content byte (a connection drop, or a hang the fetch timeout kills) is re-requested
 * instead of failing the turn. A stream that already carried content is returned as-is and never re-run, and an
 * application error (a 400 from a bad request) surfaces untouched — a request is never moved to another model.
 * A rate limit (429) or a transient server fault (502/503/504) is retried up to 3 times on its own schedule:
 * the response's Retry-After when it says so, otherwise exponential backoff (3s, 6s, 12s, capped at 30s).
 */
export function retrySameModel(model: LanguageModelV4, retries = 1, onRetry?: (error: unknown) => void): LanguageModelV4 {
  const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const run = async <T>(call: () => PromiseLike<T>): Promise<T> => {
    let last: unknown;
    let transport = 0; // quick fresh-connection attempts for a dropped stream
    let rate = 0; // patient attempts for 429/5xx
    for (;;) {
      try {
        return await call();
      } catch (e) {
        last = e;
        if ((e as { name?: string })?.name === 'AbortError') throw e;
        if (isRetryableStatus(e) && rate < 3) {
          rate++;
          onRetry?.(e);
          await sleep(retryAfterMs(e) ?? Math.min(1_500 * 2 ** rate, 30_000));
          continue; // does not consume the transport retry: a busy server and a dropped socket are separate
        }
        if (isTransportError(e) && transport < retries) {
          transport++;
          onRetry?.(e);
          await sleep(1_500); // a dropped connection is worth one quick fresh attempt
          continue;
        }
        throw e;
      }
    }
  };
  return {
    specificationVersion: 'v4',
    provider: model.provider,
    modelId: model.modelId,
    supportedUrls: model.supportedUrls,
    doGenerate: (options: LanguageModelV4CallOptions) => run(() => model.doGenerate(options)),
    doStream: (options: LanguageModelV4CallOptions) => run(() => model.doStream(options)),
  };
}

/** Opens the connection in the background (DNS + TLS) so the first request does not pay for it. */
export function warmUp(apiKey: string): void {
  apiFetch(`${BASE_URL}/models`, { headers: { authorization: `Bearer ${apiKey}` }, signal: AbortSignal.timeout(10_000) })
    .then((r) => r.arrayBuffer())
    .catch(() => {}); // only an optimization
}
