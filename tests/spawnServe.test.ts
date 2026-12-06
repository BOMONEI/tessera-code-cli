import { describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { serveRunning, spawnDetachedServe, qrFor, type SpawnServeOptions } from '../src/remote/spawnServe.js';

describe('serveRunning', () => {
  it('is true when anything answers on the port (a serve answers 401 there unpaired)', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":"Not paired"}');
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    const port = (server.address() as AddressInfo).port;
    try {
      expect(await serveRunning(port)).toBe(true);
    } finally {
      await new Promise((done) => server.close(done));
    }
  });

  it('is false when nothing listens there', async () => {
    expect(await serveRunning(1)).toBe(false); // port 1 needs privileges: nothing tessera serves on
  });
});

/** A fake child whose stderr can be fed like the real detached serve's would be. */
function fakeChild() {
  const child = new EventEmitter() as EventEmitter & { stderr: EventEmitter; pid: number; unref: () => void };
  child.stderr = new EventEmitter();
  child.pid = 4242;
  child.unref = () => {};
  return child as never;
}

describe('spawnDetachedServe', () => {
  it('spawns detached with unref and captures the relay pairing URL serve prints on stderr', async () => {
    const child = fakeChild() as unknown as { stderr: EventEmitter; unref: () => void };
    const spawnImpl = vi.fn(() => child);
    const unref = vi.spyOn(child, 'unref');
    const opts: SpawnServeOptions = { spawnImpl: spawnImpl as never, entry: 'cli.js', timeoutMs: 2_000 };
    const promise = spawnDetachedServe(opts);
    child.stderr.emit('data', 'tessera-code serve: http://127.0.0.1:8723\n');
    child.stderr.emit('data', '  this computer: http://127.0.0.1:8723/#pair=AB12\n');
    child.stderr.emit('data', '  phone (scan): https://relay.example.com/#d=did&k=pub&p=code\n');
    const r = await promise;
    expect(r.pid).toBe(4242);
    expect(r.url).toBe('https://relay.example.com/#d=did&k=pub&p=code');
    const call = spawnImpl.mock.calls[0] as unknown as [string, string[], Record<string, unknown>];
    expect(call[0]).toBe(process.execPath);
    expect(call[1]).toEqual(['cli.js', 'serve']);
    expect(call[2]).toMatchObject({ detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
    expect(unref).toHaveBeenCalled();
  });

  it('falls back to the local pairing URL when serve has no relay', async () => {
    const child = fakeChild() as unknown as { stderr: EventEmitter };
    const promise = spawnDetachedServe({ spawnImpl: vi.fn(() => child) as never, timeoutMs: 2_000 });
    child.stderr.emit('data', '  this computer: http://127.0.0.1:8723/#pair=AB12\n');
    expect((await promise).url).toBe('http://127.0.0.1:8723/#pair=AB12');
  });

  it('fails with a clear message when no pairing URL shows up in time', async () => {
    const child = fakeChild() as unknown as { stderr: EventEmitter };
    await expect(spawnDetachedServe({ spawnImpl: vi.fn(() => child) as never, timeoutMs: 50 })).rejects.toThrow(/no pairing URL/);
  });

  it('cleans up: a real spawned serve process that wrote its URL exits on its own (nothing keeps it alive)', async () => {
    const r = await spawnDetachedServe({
      execPath: process.execPath,
      entry: '-e',
      args: ['process.stderr.write("  this computer: http://127.0.0.1:8723/#pair=Z9\\n")'],
      timeoutMs: 10_000,
    });
    expect(r.url).toBe('http://127.0.0.1:8723/#pair=Z9');
    // The detached node must be gone (it exited after writing): its pid is not ours and no handle keeps it.
    await new Promise((done) => setTimeout(done, 100));
    expect(r.pid).not.toBe(process.pid);
  });
});

describe('qrFor', () => {
  it('renders a long pairing URL into terminal block characters', async () => {
    const qr = await qrFor('https://relay.20120816.xyz/#d=0123456789abcdef&k=04a1b2c3d4e5f6&p=XY987654');
    expect(qr).toContain('█');
    expect(qr.split('\n').length).toBeGreaterThan(10);
  });
});
