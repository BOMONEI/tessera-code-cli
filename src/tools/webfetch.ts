import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { tool } from 'ai';
import { z } from 'zod';
import { type ToolContext, truncate } from './context.js';

const FETCH_TIMEOUT_MS = 30_000;
/** Refuse bodies past this instead of pulling hundreds of MB into memory. */
const MAX_BYTES = 5_000_000;
const MAX_REDIRECTS = 5;

/** Never fetchable, even with a yes: cloud metadata services live on link-local addresses. */
function isBlockedIp(address: string): boolean {
  if (address.startsWith('::ffff:')) address = address.slice('::ffff:'.length); // IPv4-mapped IPv6
  if (isIP(address) === 6) {
    const low = address.toLowerCase();
    return low === '::' || low.startsWith('fe8') || low.startsWith('fe9') || low.startsWith('fea') || low.startsWith('feb'); // unspecified, link-local
  }
  const [a, b] = address.split('.').map(Number);
  if (a === 169 && b === 254) return true; // link-local: metadata services, always blocked
  return false; // unspecified/private/loopback are prompt-gated (isPrivateHost), not blocked outright
}

/** True when every address `host` resolves to is a loopback or private-network address. */
async function isPrivateHost(host: string): Promise<boolean> {
  const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true, verbatim: true });
  return addresses.every(({ address }) => {
    if (address.startsWith('::ffff:')) address = address.slice('::ffff:'.length);
    if (isIP(address) === 6) return address === '::1' || /^f[cd][0-9a-f]{2}:/.test(address.toLowerCase());
    const [a, b] = address.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b! >= 16 && b! <= 31) || (a === 192 && b === 168) || (a === 100 && b! >= 64 && b! <= 127);
  });
}

/**
 * Address-level SSRF guard, re-run for every redirect hop: link-local (cloud metadata) is refused outright,
 * loopback/private hosts are allowed but always prompt (see the tool's `sensitive` request).
 */
async function assertFetchable(host: string): Promise<void> {
  const addresses = isIP(host) ? [{ address: host }] : await lookup(host, { all: true, verbatim: true });
  for (const { address } of addresses) {
    if (isBlockedIp(address)) throw new Error(`Refusing to fetch ${host}: its address (${address}) is a link-local or metadata service address.`);
  }
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', '#39': "'" };
function decodeEntities(s: string): string {
  return s.replace(/&(#?\w+);/g, (m, name) => ENTITIES[name.toLowerCase()] ?? m);
}

/** Minimal HTML to text: drops script/style/comments, keeps link URLs (relative ones resolved against `base`)
 *  and image alts, collapses whitespace. */
export function htmlToText(html: string, base?: string): string {
  let text = html
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|svg|iframe|head)\b[\s\S]*?<\/\1>/gi, '')
    .replace(/<a\s[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, label) => {
      let shown = decodeEntities(href);
      if (base) {
        try {
          shown = new URL(shown, base).toString();
        } catch {
          // not resolvable even against the base: show it as it is
        }
      }
      return `${label} (${shown})`;
    })
    .replace(/<img\s[^>]*alt=["']([^"']*)["'][^>]*>/gi, '[image: $1]')
    .replace(/<(p|div|br|tr|li|h[1-6]|blockquote|pre)\b[^>]*>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|blockquote|pre|table|ul|ol|section|article)>/gi, '\n')
    .replace(/<t[dh]\b[^>]*>/gi, ' ')
    .replace(/<[^>]+>/g, '');
  text = decodeEntities(text)
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .replace(/^\s+|\s+$/g, '');
  return text;
}

/** One fetch with no redirect following: the caller re-validates each hop itself. */
function fetchOnce(url: string, outer: AbortSignal): Promise<Response> {
  const signal = AbortSignal.any([outer, AbortSignal.timeout(FETCH_TIMEOUT_MS)]);
  return fetch(url, {
    redirect: 'manual',
    signal,
    headers: {
      'user-agent': 'Mozilla/5.0 (compatible; tessera-code)',
      accept: 'text/html, text/plain, application/json, application/xhtml+xml;q=0.9, */*;q=0.1',
    },
  });
}

/**
 * Fetches a URL and returns its content as text: HTML becomes readable text (links kept), JSON and plain
 * text pass through, binaries are refused with a note. Every redirect hop is re-validated (SSRF guard).
 */
export async function fetchUrlText(rawUrl: string, signal: AbortSignal): Promise<{ text: string; finalUrl: string }> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`Not a URL: ${rawUrl}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`Only http(s) URLs can be fetched, not ${url.protocol}`);
  {
    let current = url;
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      await assertFetchable(current.hostname);
      const res = await fetchOnce(current.toString(), signal);
      if ([301, 302, 303, 307, 308].includes(res.status)) {
        const location = res.headers.get('location');
        if (!location) throw new Error(`${current.href} returned ${res.status} without a location.`);
        if (hop === MAX_REDIRECTS) throw new Error(`Too many redirects (more than ${MAX_REDIRECTS}).`);
        current = new URL(location, current);
        if (current.protocol !== 'http:' && current.protocol !== 'https:') throw new Error(`Redirect went to a non-http(s) URL: ${current}`);
        continue;
      }
      if (!res.ok) throw new Error(`${current.href} returned HTTP ${res.status}${res.statusText ? ` (${res.statusText})` : ''}.`);
      const type = res.headers.get('content-type') ?? '';
      const length = Number(res.headers.get('content-length') ?? 0);
      if (length > MAX_BYTES) throw new Error(`${current.href} is ${(length / 1048576).toFixed(1)} MB; pages over 5 MB are not fetched.`);
      const body = (await res.arrayBuffer()).slice(0, MAX_BYTES + 1);
      if (body.byteLength > MAX_BYTES) throw new Error(`${current.href} is over 5 MB; pages this large are not fetched.`);
      if (type.startsWith('image/') || type.startsWith('audio/') || type.startsWith('video/')) {
        throw new Error(`${current.href} is a binary resource (${type}); fetch cannot display it. Download it with bash and read the file instead.`);
      }
      const decoded = new TextDecoder(type.includes('charset=') ? (type.match(/charset=([\w-]+)/)?.[1] ?? 'utf-8') : 'utf-8').decode(body);
      const text = type.includes('html') ? htmlToText(decoded, current.toString()) : type.includes('json') ? JSON.stringify(JSON.parse(decoded), null, 2) : decoded;
      return { text, finalUrl: current.toString() };
    }
    throw new Error('unreachable');
  }
}

/** True when every address the host resolves to is loopback or private — such fetches always ask, never remembered. */
async function isLocalHost(host: string): Promise<boolean> {
  try {
    return await isPrivateHost(host);
  } catch {
    return false; // unresolvable: the fetch itself will fail
  }
}

export function webFetchTool(ctx: ToolContext) {
  return {
    webfetch: tool({
      description:
        'Fetch a URL and read its content as text: HTML pages become readable text (link URLs kept), JSON and plain text pass ' +
        'through as they are, binary resources (images, PDFs, archives) are refused with a note. Redirects are followed and ' +
        're-validated. For web search use the exa or parallel-search MCP tools instead; this fetches one URL you already know.',
      inputSchema: z.object({
        url: z.string().describe('Absolute http(s) URL to fetch'),
      }),
      execute: async ({ url }, { abortSignal }) => {
        let parsed: URL;
        try {
          parsed = new URL(url);
        } catch {
          throw new Error(`Not a URL: ${url}`);
        }
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new Error(`Only http(s) URLs can be fetched, not ${parsed.protocol}`);
        const local = await isLocalHost(parsed.hostname);
        // Local/private hosts (the user's own dev servers) always prompt and are never rememberable, so a planted
        // URL in fetched content can never silently point the agent at an internal service.
        const denied = await ctx.permissions.check({
          tool: 'webfetch',
          rule: `webfetch(${parsed.hostname})`,
          saveRule: `webfetch(${parsed.hostname})`,
          title: `Fetch ${url}`,
          signal: abortSignal,
          sensitive: local,
        });
        if (denied) return denied;
        const { text, finalUrl } = await fetchUrlText(url, abortSignal ?? new AbortController().signal);
        const moved = finalUrl !== url ? ` (redirected to ${finalUrl})` : '';
        return `${url}${moved}:\n\n${truncate(text, 40_000)}`;
      },
    }),
  };
}
