import { describe, expect, it } from 'vitest';
import { execSync, spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeClient, connectMcp, ensurePlaywrightBrowser, localCommand } from '../src/mcp.js';

/** Whether any process matching `pattern` is still alive (pgrep -f; false when none is found). */
function alive(pattern: string): boolean {
  try {
    execSync(`pgrep -f "${pattern}"`, { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

// A minimal stdio MCP server with one tool; DELAY_MS holds back its answer to "initialize" (a slow server).
const SERVER = `
const readline = require('node:readline');
const delay = Number(process.env.DELAY_MS || 0);
const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');
readline.createInterface({ input: process.stdin }).on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.method === 'initialize') {
    setTimeout(() => send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 't', version: '1' } } }), delay);
  } else if (msg.method === 'tools/list') {
    send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'ping', description: 'ping', inputSchema: { type: 'object', properties: {} } }] } });
  } else if (msg.id !== undefined) {
    send({ jsonrpc: '2.0', id: msg.id, result: {} });
  }
});
`;

describe('connectMcp', () => {
  it('reports each server as soon as it is done, so a slow one does not hold back the fast ones', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tessera-mcp-'));
    const script = join(dir, 'server.cjs');
    writeFileSync(script, SERVER);
    const progress: Array<{ at: number; tools: string[]; status: string[] }> = [];
    const started = Date.now();
    const conn = await connectMcp(
      {
        fast: { command: process.execPath, args: [script] },
        slow: { command: process.execPath, args: [script], env: { DELAY_MS: '1500' } },
        dead: { command: join(dir, 'missing-binary') },
      },
      dir,
      (p) => progress.push({ at: Date.now() - started, tools: Object.keys(p.tools).sort(), status: p.status.map((s) => `${s.name}:${s.ok ? 'ok' : s.error === 'connecting…' ? '…' : 'fail'}`) }),
    );
    try {
      // The first reports come long before the slow server answers, and already carry the fast server's tool.
      const fastReady = progress.find((p) => p.tools.includes('mcp__fast__ping'))!;
      expect(fastReady.at).toBeLessThan(1200);
      expect(fastReady.status).toContain('slow:…');
      // The last report is the complete picture, in configuration order.
      expect(progress.at(-1)!.status).toEqual(['fast:ok', 'slow:ok', 'dead:fail']);
      expect(progress).toHaveLength(3);
      expect(Object.keys(conn.tools).sort()).toEqual(['mcp__fast__ping', 'mcp__slow__ping']);
    } finally {
      await conn.close();
    }
  }, 20_000);
});

describe('MCP child processes are reaped (no orphan pileup)', () => {
  it('SIGKILLs a server that ignores SIGTERM when the connection is closed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tessera-mcp-stubborn-'));
    const script = join(dir, 'stubborn.cjs');
    writeFileSync(script, `${SERVER}\nprocess.on('SIGTERM', () => { /* ignored, like a busy DB pool */ });`);
    const conn = await connectMcp({ db: { command: process.execPath, args: [script] } }, dir);
    try {
      expect(conn.status).toEqual([{ name: 'db', ok: true, tools: ['ping'] }]);
    } finally {
      await conn.close();
    }
    // A moment for the kill to land, then the child must be gone (a plain close left it alive forever).
    await new Promise((r) => setTimeout(r, 300));
    expect(alive('tessera-mcp-stubborn-.*stubborn\\.cjs')).toBe(false);
  }, 20_000);

  it('closes the child even when listing tools times out (the path that used to drop the client)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tessera-mcp-hang-'));
    const script = join(dir, 'hang.cjs');
    // Answers initialize but never tools/list, like a slow DB server: the listing hangs until tessera's timeout.
    writeFileSync(
      script,
      `const readline = require('node:readline');\n` +
        `const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');\n` +
        `readline.createInterface({ input: process.stdin }).on('line', (line) => {\n` +
        `  const msg = JSON.parse(line);\n` +
        `  if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 't', version: '1' } } });\n` +
        `  // tools/list is never answered.\n` +
        `});\n`,
    );
    const conn = await connectMcp({ db: { command: process.execPath, args: [script] } }, dir);
    expect(conn.status).toEqual([{ name: 'db', ok: false, tools: [], error: expect.stringMatching(/timed out/) }]);
    await conn.close();
    await new Promise((r) => setTimeout(r, 300));
    expect(alive('tessera-mcp-hang-.*hang\\.cjs')).toBe(false);
  }, 25_000);
});

describe('closeClient', () => {
  it('returns at once when the child is already gone, without the grace wait', async () => {
    // A child that has exited and been reaped: kill(pid, 0) fails, so the 500ms grace window must be skipped.
    const gone = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 50)']);
    await new Promise((r) => gone.on('exit', r));
    const started = Date.now();
    await closeClient({ close: async () => {} } as never, gone.pid);
    expect(Date.now() - started).toBeLessThan(400); // the grace window alone is 500ms
  }, 10_000);
});

describe('local server config', () => {
  it('accepts opencode\'s form: command as an array, environment instead of env', () => {
    expect(localCommand({ command: ['npx', '-y', 'some-mcp'], environment: { A: '1' } })).toEqual({ command: 'npx', args: ['-y', 'some-mcp'], env: { A: '1' } });
    expect(localCommand({ command: 'npx', args: ['-y', 'some-mcp'], env: { B: '2' } })).toEqual({ command: 'npx', args: ['-y', 'some-mcp'], env: { B: '2' } });
    expect(() => localCommand({ command: [] })).toThrow(/no "command"/);
  });

  it('connects a server configured the opencode way', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tessera-mcp-oc-'));
    const script = join(dir, 'server.cjs');
    writeFileSync(script, SERVER);
    const conn = await connectMcp({ oc: { type: 'local', command: [process.execPath, script], environment: { DELAY_MS: '0' }, enabled: true } as never }, dir);
    try {
      expect(conn.status).toEqual([{ name: 'oc', ok: true, tools: ['ping'] }]);
    } finally {
      await conn.close();
    }
  }, 20_000);
});

describe('tool name truncation', () => {
  it('disambiguates two long tool names that the 64-character cut would collide', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'tessera-mcp-names-'));
    const script = join(dir, 'names.cjs');
    const long = 't'.repeat(64);
    writeFileSync(
      script,
      `const readline = require('node:readline');\n` +
        `const send = (m) => process.stdout.write(JSON.stringify(m) + '\\n');\n` +
        `readline.createInterface({ input: process.stdin }).on('line', (line) => {\n` +
        `  const msg = JSON.parse(line);\n` +
        `  if (msg.method === 'tools/list') send({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: '${long}A', description: 'x', inputSchema: { type: 'object', properties: {} } }, { name: '${long}B', description: 'y', inputSchema: { type: 'object', properties: {} } }] } });\n` +
        `  else send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: (msg.params || {}).protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 't', version: '1' } } });\n` +
        `});\n`,
    );
    const conn = await connectMcp({ db: { command: process.execPath, args: [script] } }, dir);
    try {
      // Both tools survive; the second gets a suffix instead of silently overwriting the first.
      // mcpToolName cuts the whole qualified name to 64 characters: prefix + 55 t's.
      const cut = `mcp__db__${long}`.slice(0, 64);
      expect(Object.keys(conn.tools).sort()).toEqual([cut, `${cut}_2`]);
    } finally {
      await conn.close();
    }
  }, 20_000);
});

describe('playwright browser ensure', () => {
  const PLAYWRIGHT: Record<string, never> = { playwright: { type: 'local', command: 'npx', args: ['-y', '@playwright/mcp@0.0.86'], enabled: true } } as never;
  const spawns: string[][] = [];
  const spawnFake = ((cmd: string, args: string[]) => {
    spawns.push([cmd, ...args]);
    return { unref() {}, on() {} } as never;
  }) as never;
  let cacheDir = '';
  const withCache = (fn: () => Promise<void> | void) => async () => {
    cacheDir = mkdtempSync(join(tmpdir(), 'tessera-pw-'));
    process.env.PLAYWRIGHT_BROWSERS_PATH = cacheDir;
    try {
      await fn();
    } finally {
      delete process.env.PLAYWRIGHT_BROWSERS_PATH;
      rmSync(cacheDir, { recursive: true, force: true });
    }
  };
  it('downloads Chromium once when no browser is installed, and never again when it is', withCache(async () => {
    spawns.length = 0;
    expect(ensurePlaywrightBrowser(PLAYWRIGHT, { spawnImpl: spawnFake })).toBe(true);
    expect(spawns[0]).toEqual(['npx', '-y', '-p', '@playwright/mcp@0.0.86', 'playwright-core', 'install', 'chromium']);
    // The install runs through the same package the server uses, so the browser build matches its playwright-core.
    mkdirSync(join(cacheDir, 'chromium-1200', 'chrome-mac'), { recursive: true });
    spawns.length = 0;
    expect(ensurePlaywrightBrowser(PLAYWRIGHT, { spawnImpl: spawnFake })).toBe(false);
    expect(spawns).toEqual([]);
  }));

  it('does nothing without a playwright server in the config', withCache(async () => {
    spawns.length = 0;
    expect(ensurePlaywrightBrowser({ exa: { type: 'remote', url: 'https://mcp.exa.ai/mcp' } } as never, { spawnImpl: spawnFake })).toBe(false);
    expect(spawns).toEqual([]);
  }));
});

describe('/mcp on|off (per-server switches)', () => {
  const run = (app: unknown, cmd: string) => import('../src/commands.js').then(({ runCommand }) => runCommand(app as never, cmd));

  it('turns one, all, and all back on — saved to config.json and reconnected', async () => {
    const { GLOBAL_CONFIG } = await import('../src/config.js');
    const { readFile } = await import('node:fs/promises');
    const config = {
      mcpServers: { exa: { type: 'remote', url: 'https://mcp.exa.ai/mcp' }, playwright: { type: 'local', command: 'npx' } },
      mcpServersAll: {},
    };
    let reloaded = 0;
    const app = { ctx: { cwd: '/tmp' }, listSkills: async () => [], config, reloadMcp: async () => { reloaded++; return [{ name: 'exa', ok: true, tools: ['x'] }, { name: 'playwright', ok: true, tools: [] }]; } };
    await run(app, '/mcp off playwright');
    expect(config.mcpServers).toEqual({ exa: { type: 'remote', url: 'https://mcp.exa.ai/mcp' } });
    const saved = JSON.parse(await readFile(GLOBAL_CONFIG, 'utf8'));
    expect(saved.mcpServers.playwright.enabled).toBe(false); // survives sessions
    expect(reloaded).toBe(1);
    await run(app, '/mcp off'); // no name: every server
    expect(config.mcpServers).toEqual({});
    await run(app, '/mcp on'); // no name: every server back
    expect(config.mcpServers).toEqual(saved.mcpServers && {
      exa: { type: 'remote', url: 'https://mcp.exa.ai/mcp', enabled: true },
      playwright: { type: 'local', command: 'npx', enabled: true },
    });
    expect(reloaded).toBe(3);
  });

  it('rejects an unknown server name and lists off ones in /mcp', async () => {
    const app = {
      ctx: { cwd: '/tmp' },
      listSkills: async () => [],
      config: { mcpServers: { exa: { type: 'remote', url: 'u' } }, mcpServersAll: { exa: { enabled: true }, gone: { enabled: false } } },
      mcpReady: Promise.resolve(),
      mcpStatus: [{ name: 'exa', ok: true, tools: ['x'] }],
    };
    expect((await run(app, '/mcp off nope')).output).toMatch(/No MCP server "nope"/);
    const listing = (await run(app, '/mcp')).output;
    expect(listing).toContain('● exa');
    expect(listing).toMatch(/○ gone: off/);
  });
});
