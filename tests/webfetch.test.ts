import { describe, expect, it, afterAll } from 'vitest';
import { createServer, type Server } from 'node:http';
import { PermissionManager, type Decision } from '../src/permissions.js';
import { fetchUrlText, htmlToText, webFetchTool } from '../src/tools/webfetch.js';

/** A tool whose permission prompts always answer with `decision`, recording what was asked. */
function setup(mode: 'default', decision: Decision) {
  const asked: string[] = [];
  const permissions = new PermissionManager([], async (r) => (asked.push(r.title), decision), mode);
  const webfetch = webFetchTool({ cwd: '/tmp', permissions } as never).webfetch as unknown as {
    execute: (input: object, opts: object) => Promise<string>;
  };
  const run = (url: string) => webfetch.execute({ url }, { abortSignal: undefined, toolCallId: 't', messages: [] });
  return { asked, run };
}

let server: Server | undefined;
let base = '';
const HTML = `<!doctype html><html><head><title>Page</title><style>p{color:red}</style><script>evil()</script></head>
<body><h1>Hello</h1><p>World</p><a href="/next">next</a><img src="x.png" alt="a pic"><div>tail</div></body></html>`;

afterAll(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
});

/** Starts the test HTTP server once; every route is defined by a handler switch. */
async function ensureServer() {
  if (server) return;
  server = createServer((req, res) => {
    const q = new URL(req.url ?? '/', 'http://x');
    if (q.pathname === '/html') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(HTML);
    } else if (q.pathname === '/json') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"a":1,"b":[2,3]}');
    } else if (q.pathname === '/redirect') {
      res.writeHead(302, { location: '/html' });
      res.end();
    } else if (q.pathname === '/loop') {
      res.writeHead(302, { location: '/loop' });
      res.end();
    } else if (q.pathname === '/png') {
      res.writeHead(200, { 'content-type': 'image/png' });
      res.end(Buffer.from('89504e47', 'hex'));
    } else if (q.pathname === '/big') {
      res.writeHead(200, { 'content-type': 'text/plain', 'content-length': String(6 * 1024 * 1024) });
      res.end('x'.repeat(6 * 1024 * 1024));
    } else if (q.pathname === '/404') {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('nope');
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

describe('fetchUrlText', () => {
  it('turns HTML into readable text: script/style gone, link URLs and image alts kept', async () => {
    await ensureServer();
    const { text } = await fetchUrlText(`${base}/html`, new AbortController().signal);
    expect(text).toContain('Hello');
    expect(text).toContain('World');
    expect(text).toContain('next (http://127.0.0.1');
    expect(text).toContain('[image: a pic]');
    expect(text).not.toMatch(/evil|color:\s*red|<p>/);
  });

  it('passes JSON through pretty-printed and follows redirects, re-validating each hop', async () => {
    await ensureServer();
    const json = await fetchUrlText(`${base}/json`, new AbortController().signal);
    expect(json.text).toContain('"a": 1');
    const redirected = await fetchUrlText(`${base}/redirect`, new AbortController().signal);
    expect(redirected.finalUrl).toBe(`${base}/html`);
    expect(redirected.text).toContain('Hello');
  });

  it('gives up on redirect loops, HTTP errors and oversized or binary bodies with clear messages', async () => {
    await ensureServer();
    await expect(fetchUrlText(`${base}/loop`, new AbortController().signal)).rejects.toThrow(/Too many redirects/);
    await expect(fetchUrlText(`${base}/404`, new AbortController().signal)).rejects.toThrow(/HTTP 404/);
    await expect(fetchUrlText(`${base}/png`, new AbortController().signal)).rejects.toThrow(/binary resource/);
    await expect(fetchUrlText(`${base}/big`, new AbortController().signal)).rejects.toThrow(/over 5 MB/);
  });

  it('refuses link-local (metadata) addresses outright', async () => {
    await expect(fetchUrlText('http://169.254.169.254/latest/meta-data/', new AbortController().signal)).rejects.toThrow(/link-local/);
  });
});

describe('webfetch tool', () => {
  it('asks before fetching a local server (never rememberable), and proceeds on allow', async () => {
    await ensureServer();
    const { asked, run } = setup('default', 'allow-once');
    const out = await run(`${base}/html`);
    expect(asked).toHaveLength(1);
    expect(out).toContain('Hello');
  });

  it('returns the denial without fetching when the user says no', async () => {
    await ensureServer();
    const { asked, run } = setup('default', 'deny');
    const out = await run(`${base}/html`);
    expect(out).toMatch(/denied|deny/i);
    expect(asked).toHaveLength(1);
  });

  it('does not even prompt for a non-http scheme', async () => {
    const { asked, run } = setup('default', 'allow-once');
    await expect(run('ftp://example.com/x')).rejects.toThrow(/Only http\(s\)/);
    expect(asked).toEqual([]);
  });
});

describe('htmlToText', () => {
  it('decodes entities and collapses blank runs', () => {
    expect(htmlToText('<p>A &amp; B</p><p>C</p><p></p><p>D</p>')).toBe('A & B\n\nC\n\nD');
  });
});
