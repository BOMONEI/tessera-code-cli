import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { tool } from 'ai';
import { z } from 'zod';
import type { LanguageModelV4, LanguageModelV4StreamPart } from '@ai-sdk/provider';
import type { ModelInfo } from '../src/providers/catalog.js';
import { GLOBAL_CONFIG } from '../src/config.js';

// Scripted model: 'task' hands out one background subagent, 'big' keeps a subagent busy, 'text' answers.
// A subagent request (its prompt ends with the SUBTASK marker) gets a stream that never ends on its own — only an
// abort does — so an interrupt test can be sure the subagent is still running when it lands.
const prompts: unknown[] = [];
const script: Array<'task' | 'big' | 'text'> = [];
const usage = {
  inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 10, text: 10, reasoning: 0 },
};

function mockModel(): LanguageModelV4 {
  return {
    specificationVersion: 'v4',
    provider: 'mock',
    modelId: 'mock',
    supportedUrls: {},
    async doGenerate() {
      throw new Error('unused');
    },
    async doStream({ prompt }: { prompt: Array<{ role: string; content: unknown }> }) {
      prompts.push({});
      const asked = JSON.stringify(prompt.at(-1)?.content);
      if (asked.includes('SUBTASK')) {
        // Never closes: the subagent keeps "working" until its signal is aborted.
        const parts: LanguageModelV4StreamPart[] = [
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 't' },
          { type: 'text-delta', id: 't', delta: 'working' },
        ];
        return { stream: new ReadableStream({ start: (c) => parts.forEach((p) => c.enqueue(p)) }) };
      }
      const step = script.shift() ?? 'text';
      const parts: LanguageModelV4StreamPart[] = [{ type: 'stream-start', warnings: [] }];
      if (step === 'task') {
        parts.push({ type: 'tool-call', toolCallId: 'c1', toolName: 'task', input: '{"description":"research","prompt":"SUBTASK: look around","subagent_type":"explore"}' });
        parts.push({ type: 'finish', usage, finishReason: { unified: 'stop', raw: 'stop' } });
      } else if (step === 'big') {
        parts.push({ type: 'tool-call', toolCallId: `c${prompts.length}`, toolName: 'big', input: '{}' });
        parts.push({ type: 'finish', usage, finishReason: { unified: 'tool-calls', raw: 'tool_calls' } });
      } else {
        parts.push({ type: 'text-start', id: 't' }, { type: 'text-delta', id: 't', delta: 'done' }, { type: 'text-end', id: 't' });
        parts.push({ type: 'finish', usage, finishReason: { unified: 'stop', raw: 'stop' } });
      }
      return { stream: new ReadableStream({ start: (c) => (parts.forEach((p) => c.enqueue(p)), c.close()) }) };
    },
  } as LanguageModelV4;
}

vi.mock('../src/providers/index.js', async (orig) => ({
  ...(await orig<typeof import('../src/providers/index.js')>()),
  createModel: () => mockModel(),
}));
vi.mock('../src/providers/catalog.js', async (orig) => ({
  ...(await orig<typeof import('../src/providers/catalog.js')>()),
  loadCatalog: async () => [model],
  fetchCatalog: async () => undefined,
  readCache: async () => undefined,
}));

const model: ModelInfo = { id: 'mock', name: 'mock', format: 'chat', context: 1_000_000, output: 1000, reasoning: false, cost: { input: 0, output: 0, cacheRead: 0 } };
const big = tool({ description: 'big', inputSchema: z.object({}), execute: async () => 'x'.repeat(2000) });

const { createApp } = await import('../src/app.js');

function setup() {
  const cwd = mkdtempSync(join(tmpdir(), 'tessera-interrupt-'));
  // No MCP servers at all: the test must not open network connections.
  writeFileSync(GLOBAL_CONFIG, JSON.stringify({
    apiKey: 'sk-test',
    mcpServers: {
      exa: { type: 'remote', url: 'https://mcp.exa.ai/mcp', enabled: false },
      'parallel-search': { type: 'remote', url: 'https://search.parallel.ai/mcp', enabled: false },
      playwright: { type: 'local', command: 'npx', enabled: false },
    },
  }));
  mkdirSync(join(cwd, '.tessera'), { recursive: true });
  writeFileSync(join(cwd, '.tessera', 'settings.json'), JSON.stringify({ subagents: true }));
  const app = createApp({ cwd, model: 'mock', permissionMode: 'dangerous', prompt: async () => 'allow' as never });
  return { app, cleanup: () => rmSync(cwd, { recursive: true, force: true }) };
}

describe('esc interrupts the background subagents too', () => {
  it('cancels a running background subagent with the interrupt and says so', async () => {
    const { app, cleanup } = await setup();
    try {
      const appObj = await app;
      prompts.length = 0;
      // Main turn hands out one background subagent; the subagent keeps working (big steps) until the interrupt.
      script.push('task', 'big', 'big', 'big', 'big', 'big', 'big', 'text');
      const ctrl = new AbortController();
      const events: import('../src/agent/agent.js').AgentEvent[] = [];
      for await (const ev of appObj.run('do it', ctrl.signal)) {
        events.push(ev);
        // Interrupt once the task tool handed the subagent out and the turn moved on.
        if (events.length >= 2) ctrl.abort();
      }
      const finish = events.find((e) => e.type === 'turn-finish') as Extract<import('../src/agent/agent.js').AgentEvent, { type: 'turn-finish' }>;
      expect(finish.finishReason).toBe('interrupted');
      expect(finish.stopNote).toContain('background subagent');
      // The tasks tool shows it gone from the running list once the cancelled run unwinds (async — poll briefly);
      // the interruption is either listed (until collected) or already delivered with the next prompt.
      const tools = appObj.agent.tools as unknown as Record<string, { execute: () => Promise<string> }>;
      for (let i = 0; i < 20; i++) {
        if (!/\[running\]/.test(await tools['tasks']!.execute())) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(await tools['tasks']!.execute()).not.toMatch(/\[running\]/);
    } finally {
      cleanup();
    }
  }, 30_000);

  it('an interrupt landing before the handler is registered (esc during the MCP wait) still cancels the subagent', async () => {
    const { app, cleanup } = await setup();
    try {
      const appObj = await app;
      prompts.length = 0;
      script.length = 0;
      script.push('task', 'text'); // the main turn ends at once; the subagent's stream never ends on its own
      for await (const _ev of appObj.run('do it', new AbortController().signal)) {
        // drain turn one
      }
      // The background subagent is up and keeps "working" until it is cancelled.
      const tools = appObj.agent.tools as unknown as Record<string, { execute: () => Promise<string> }>;
      for (let i = 0; i < 50 && !/\[running\]/.test(await tools['tasks']!.execute()); i++) await new Promise((r) => setTimeout(r, 50));
      expect(await tools['tasks']!.execute()).toMatch(/\[running\]/);
      // esc landed before the turn registered its abort handler: the signal is already aborted when run() starts.
      const ctrl = new AbortController();
      ctrl.abort();
      const second: import('../src/agent/agent.js').AgentEvent[] = [];
      for await (const ev of appObj.run('next', ctrl.signal)) second.push(ev);
      const finish = second.find((e) => e.type === 'turn-finish') as Extract<import('../src/agent/agent.js').AgentEvent, { type: 'turn-finish' }>;
      expect(finish.finishReason).toBe('interrupted');
      expect(finish.stopNote).toContain('background subagent');
      for (let i = 0; i < 50; i++) {
        if (!/\[running\]/.test(await tools['tasks']!.execute())) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(await tools['tasks']!.execute()).not.toMatch(/\[running\]/);
    } finally {
      cleanup();
    }
  }, 30_000);

  it('an interrupted subagent does not wake a new turn with its report', async () => {
    const { app, cleanup } = await setup();
    try {
      const appObj = await app;
      prompts.length = 0;
      script.length = 0;
      script.push('task', 'big', 'text');
      const autoTurns: string[] = [];
      appObj.onAutoTurn = (p) => autoTurns.push(p);
      const ctrl = new AbortController();
      const events: import('../src/agent/agent.js').AgentEvent[] = [];
      for await (const ev of appObj.run('do it', ctrl.signal)) {
        events.push(ev);
        if (events.length >= 2) ctrl.abort(); // interrupt once the task tool handed the subagent out
      }
      // Wait past the auto-turn merge window (2.5 s): a delivered report would have fired it by now.
      await new Promise((r) => setTimeout(r, 2800));
      expect(autoTurns).toEqual([]);
    } finally {
      cleanup();
    }
  }, 30_000);
});
