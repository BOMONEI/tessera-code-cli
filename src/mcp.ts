import { spawn } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { stderr, kill } from 'node:process';
import type { MCPClient } from '@ai-sdk/mcp';
import type { ToolSet } from 'ai';
import type { McpServerConfig } from './config.js';

export interface McpServerStatus {
  name: string;
  ok: boolean;
  tools: string[];
  error?: string;
}

export interface McpConnection {
  tools: ToolSet;
  /** Namespaced tool name -> server name (names may contain "__", so never parse them back). */
  serverOf: Record<string, string>;
  status: McpServerStatus[];
  close(): Promise<void>;
}

const CONNECT_TIMEOUT_MS = 15_000;
/** How long a child server may take to exit after SIGTERM before SIGKILL finishes it. */
const EXIT_GRACE_MS = 500;

function withTimeout<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms}ms`)), ms);
  });
  // Whichever side wins, the other is settled with nothing pending: no dangling timer keeps the event loop alive.
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer!));
}

/**
 * Closes a client and makes sure its child process is really gone. A plain `client.close()` sends SIGTERM via the
 * spawn signal; a server that ignores it (a DB connection pool that does not stop) would stay alive and pile up one
 * orphan per reconnect. After the grace window SIGKILL finishes it. `pid` is undefined for a client whose child
 * never spawned or was already reaped.
 */
export async function closeClient(client: MCPClient, pid: number | undefined): Promise<void> {
  try {
    await client.close();
  } catch {
    // The child may already be dead; the escalation below is what guarantees it.
  }
  if (pid === undefined) return;
  // Most servers exit promptly on SIGTERM: skip the grace window entirely when the child is already gone.
  if (!pidAlive(pid)) return;
  await new Promise((r) => setTimeout(r, EXIT_GRACE_MS)); // let a server that flushes state on SIGTERM finish
  if (!pidAlive(pid)) return;
  try {
    kill(pid, 'SIGKILL');
  } catch {
    // Gone between the check and the kill — nothing left to do.
  }
  await new Promise((r) => setTimeout(r, 50)); // let the parent's exit event fire so no handle is left behind
}

/** True while a process with this pid still exists; `kill(pid, 0)` probes it without sending a signal. */
function pidAlive(pid: number): boolean {
  try {
    kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

/** The SDK transport keeps its child on a field it does not type; this reads the pid off it. */
function childPidOf(transport: unknown): number | undefined {
  const child = (transport as { process?: { pid?: number } } | undefined)?.process;
  return typeof child?.pid === 'number' ? child.pid : undefined;
}

/**
 * A local server's command line, from tessera's form ({ command: "npx", args: [...], env }) or opencode's
 * ({ command: ["npx", ...], environment }), so a config copied from opencode works as it is.
 */
export function localCommand(cfg: Record<string, unknown>): { command: string; args: string[]; env: Record<string, string> } {
  const raw = cfg.command;
  const parts = Array.isArray(raw) ? raw.map(String) : typeof raw === 'string' ? [raw] : [];
  if (!parts[0]) throw new Error('no "command" to run');
  const args = [...parts.slice(1), ...(Array.isArray(cfg.args) ? cfg.args.map(String) : [])];
  const env = { ...((cfg.environment ?? {}) as Record<string, string>), ...((cfg.env ?? {}) as Record<string, string>) };
  return { command: parts[0], args, env };
}

/** Tool names are namespaced as mcp__<server>__<tool> and sanitized to provider-safe characters. */
export function mcpToolName(server: string, tool: string): string {
  return `mcp__${server}__${tool}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
}

/**
 * Connects to every configured server in parallel; a failing server is reported, not fatal. `onProgress` gets the
 * tools and status so far each time one server is done, so fast servers are usable before a slow one finishes.
 */
export async function connectMcp(
  servers: Record<string, McpServerConfig>,
  cwd: string,
  onProgress?: (partial: Omit<McpConnection, 'close'>) => void,
): Promise<McpConnection> {
  if (!Object.keys(servers).length) return { tools: {}, serverOf: {}, status: [], close: async () => {} };
  // The MCP SDK loads only when servers are configured.
  const [{ createMCPClient }, { Experimental_StdioMCPTransport: StdioMCPTransport }] = await Promise.all([import('@ai-sdk/mcp'), import('@ai-sdk/mcp/mcp-stdio')]);
  const children: Array<{ client: MCPClient; pid: number | undefined }> = [];
  const tools: ToolSet = {};
  const serverOf: Record<string, string> = {};
  const settled = new Map<string, McpServerStatus>();
  const snapshot = (): McpServerStatus[] => Object.keys(servers).map((name) => settled.get(name) ?? { name, ok: false, tools: [], error: 'connecting…' });
  const report = (s: McpServerStatus): McpServerStatus => {
    settled.set(s.name, s);
    onProgress?.({ tools: { ...tools }, serverOf: { ...serverOf }, status: snapshot() });
    return s;
  };
  const status = await Promise.all(
    Object.entries(servers).map(async ([name, cfg]): Promise<McpServerStatus> => {
      try {
        const transport =
          'url' in cfg
            ? { type: 'http' as const, url: cfg.url, headers: cfg.headers }
            : (() => {
                const local = localCommand(cfg as Record<string, unknown>);
                return new StdioMCPTransport({ command: local.command, args: local.args, env: { ...(process.env as Record<string, string>), ...local.env }, cwd, stderr: 'ignore' });
              })();
        const client = await withTimeout(createMCPClient({ transport }), CONNECT_TIMEOUT_MS, `MCP server "${name}"`);
        const pid = 'process' in transport ? childPidOf(transport) : undefined;
        if ('process' in transport && pid === undefined) {
          // Fail visibly rather than silently: without the pid, a server that ignores SIGTERM survives close.
          stderr.write(`MCP server "${name}": could not read the child process id — its process may outlive this connection.\n`);
        }
        // A client whose tools listing fails would otherwise be dropped with its child still alive: close it here.
        try {
          const serverTools = await withTimeout(client.tools(), CONNECT_TIMEOUT_MS, `Listing tools of "${name}"`);
          children.push({ client, pid });
          for (const [toolName, t] of Object.entries(serverTools)) {
            let qualified = mcpToolName(name, toolName);
            // The 64-character cut can collide two long names of one server: disambiguate instead of overwriting.
            for (let i = 2; qualified in tools; i++) qualified = `${mcpToolName(name, toolName)}_${i}`;
            tools[qualified] = t;
            serverOf[qualified] = name;
          }
          return report({ name, ok: true, tools: Object.keys(serverTools) });
        } catch (e) {
          await closeClient(client, pid);
          throw e;
        }
      } catch (e) {
        return report({ name, ok: false, tools: [], error: (e as Error).message });
      }
    }),
  );
  return {
    tools,
    serverOf,
    status,
    async close() {
      // Every client carries the pid of its child server, so closing escalates to SIGKILL for one that
      // ignores SIGTERM — the orphan-pileup that made a DB MCP server leak processes per reconnect.
      await Promise.allSettled(children.map(({ client, pid }) => closeClient(client, pid)));
    },
  };
}

/** Where playwright puts the browsers it downloads (PLAYWRIGHT_BROWSERS_PATH wins, as playwright itself does). */
export function playwrightBrowserCacheDir(): string {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) return process.env.PLAYWRIGHT_BROWSERS_PATH;
  if (process.platform === 'win32') return join(process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local'), 'ms-playwright');
  if (process.platform === 'darwin') return join(homedir(), 'Library', 'Caches', 'ms-playwright');
  return join(homedir(), '.cache', 'ms-playwright');
}

/** True when at least one chromium build is already downloaded (any `chromium-*` directory with a file in it). */
export function chromiumInstalled(cacheDir: string): boolean {
  try {
    for (const dir of readdirSync(cacheDir)) {
      if (dir.startsWith('chromium') && existsSync(join(cacheDir, dir)) && readdirSync(join(cacheDir, dir)).length > 0) return true;
    }
  } catch {
    // No cache directory at all: nothing installed.
  }
  return false;
}

/** The '@playwright/mcp' server's pinned version, or "latest" when the config does not pin one. */
function playwrightMcpVersion(servers: Record<string, McpServerConfig>): string | undefined {
  for (const cfg of Object.values(servers)) {
    if ('url' in cfg) continue;
    const args = (cfg.args ?? []).map(String);
    if ([cfg.command, ...args].some((p) => String(p).includes('@playwright/mcp'))) {
      const pinned = args.find((a) => a.startsWith('@playwright/mcp@'));
      return pinned ? pinned.slice('@playwright/mcp@'.length) : 'latest';
    }
  }
  return undefined;
}

export interface EnsureOptions {
  /** Runs the install instead of the real npx (tests). */
  spawnImpl?: typeof spawn;
  /** Set for tests; when false the install is spawned detached like in production. */
  log?: (line: string) => void;
}

/**
 * Makes sure the playwright MCP server has its Chromium, downloading it once in the background when it does not —
 * the browser is hundreds of MB and @playwright/mcp does not install it itself. It installs through the very same
 * npx package the server uses (`-p @playwright/mcp@<pinned> playwright-core install chromium`), so the browser
 * build matches what the server's playwright-core expects; an existing download is never repeated.
 */
export function ensurePlaywrightBrowser(servers: Record<string, McpServerConfig>, opts: EnsureOptions = {}): boolean {
  const version = playwrightMcpVersion(servers);
  if (!version) return false;
  const cache = playwrightBrowserCacheDir();
  if (chromiumInstalled(cache)) return false;
  const child = (opts.spawnImpl ?? spawn)('npx', ['-y', '-p', `@playwright/mcp@${version}`, 'playwright-core', 'install', 'chromium'], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
  });
  child.unref();
  child.on('error', () => {}); // no browser then; the server's tool calls say how to install it by hand
  opts.log?.(`Playwright MCP: Chromium is not installed yet — downloading in the background (first start only).`);
  return true;
}
