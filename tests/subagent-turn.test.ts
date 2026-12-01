import { describe, expect, it, vi } from 'vitest';
import { tool } from 'ai';
import { z } from 'zod';
import type { LanguageModelV4, LanguageModelV4StreamPart } from '@ai-sdk/provider';
import type { ModelInfo } from '../src/providers/catalog.js';

// Scripted model: 'tasks' steps call only the tasks tool, 'tasks+tool' mixes in a real one, 'text' answers.
const prompts: unknown[] = [];
const script: Array<'tasks' | 'tasks+tool' | 'text'> = [];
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
    async doStream({ prompt }) {
      prompts.push(prompt);
      const step = script.shift() ?? 'text';
      const parts: LanguageModelV4StreamPart[] = [{ type: 'stream-start', warnings: [] }];
      if (step !== 'text') {
        if (step === 'tasks+tool') parts.push({ type: 'tool-call', toolCallId: `c${prompts.length}a`, toolName: 'big', input: '{}' });
        parts.push({ type: 'tool-call', toolCallId: `c${prompts.length}t`, toolName: 'tasks', input: '{}' });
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
vi.mock('../src/cost/ledger.js', () => ({ recordSpend: async () => {} }));

const { Agent } = await import('../src/agent/agent.js');
type AgentEvent = import('../src/agent/agent.js').AgentEvent;

const model: ModelInfo = { id: 'mock', name: 'mock', format: 'chat', context: 1_000_000, output: 1000, reasoning: false, cost: { input: 0, output: 0, cacheRead: 0 } };
const big = tool({ description: 'big', inputSchema: z.object({}), execute: async () => 'x' });
const tasks = tool({ description: 'tasks', inputSchema: z.object({}), execute: async () => '- [running] explore: research' });

function agent(backgroundPending: () => number) {
  return new Agent({ model, apiKey: 'k', sessionId: 's', system: 'sys', tools: { big, tasks }, maxSteps: 10, thinking: false, contextLimit: 500_000, backgroundPending });
}

describe('a step that only polls for background subagents ends the turn', () => {
  it('ends the turn with a note instead of a waiting loop; the report continues it later', async () => {
    prompts.length = 0;
    script.push('tasks', 'text'); // the second step must never be asked for
    const a = agent(() => 1);
    const events: AgentEvent[] = [];
    for await (const ev of a.run('check on it')) events.push(ev);
    expect(prompts).toHaveLength(1); // one request, no polling loop
    const finish = events.find((e) => e.type === 'turn-finish') as Extract<AgentEvent, { type: 'turn-finish' }>;
    expect(finish.stopNote).toContain('background subagents still working');
    expect(events.some((e) => e.type === 'info' && e.text.includes('background subagents still working'))).toBe(true);
    // The polled step stays complete in the history: the tasks result arrived before the turn ended.
    expect(JSON.stringify(a.messages)).toContain('running');
  });

  it('does not trigger when the step also did real work, or when nothing is pending', async () => {
    prompts.length = 0;
    script.length = 0; // an earlier test's turn may have stopped before consuming its whole script
    script.push('tasks+tool', 'text');
    const a = agent(() => 1);
    const events: AgentEvent[] = [];
    for await (const ev of a.run('check and work')) events.push(ev);
    expect(prompts).toHaveLength(2); // the turn continued past the mixed step
    const finish = events.find((e) => e.type === 'turn-finish') as Extract<AgentEvent, { type: 'turn-finish' }>;
    expect(finish.stopNote).toBeUndefined();
    expect(JSON.stringify(a.messages)).toContain('done');

    prompts.length = 0;
    script.length = 0;
    script.push('tasks', 'text');
    const b = agent(() => 0); // nothing pending: the tasks call is real work, the turn goes on
    for await (const ev of b.run('check again')) events.push(ev);
    expect(prompts).toHaveLength(2);
  });
});
