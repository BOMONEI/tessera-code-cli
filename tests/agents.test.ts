import { describe, expect, it, vi } from 'vitest';
import { tool } from 'ai';
import { z } from 'zod';
import type { LanguageModelV4, LanguageModelV4StreamPart } from '@ai-sdk/provider';
import type { ModelInfo } from '../src/providers/catalog.js';

// Every request answers after 100 ms with a report naming its prompt; `active`/`peak` count concurrent requests.
let active = 0;
let peak = 0;
// When > 0, the next stream call(s) die mid-stream with a transport-looking error (network-drop retry tests).
let dropsLeft = 0;
const usage = { inputTokens: { total: 100, noCache: 100, cacheRead: 0, cacheWrite: 0 }, outputTokens: { total: 10, text: 10, reasoning: 0 } };
vi.mock('../src/providers/index.js', async (orig) => ({
  ...(await orig<typeof import('../src/providers/index.js')>()),
  createModel: (): LanguageModelV4 =>
    ({
      specificationVersion: 'v4',
      provider: 'mock',
      modelId: 'mock',
      supportedUrls: {},
      async doGenerate() {
        throw new Error('unused');
      },
      async doStream({ prompt }: { prompt: Array<{ role: string; content: unknown }> }) {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 100));
        active--;
        // The drop is keyed on a "drop" marker anywhere in the prompt: earlier tests' background subagents may
        // still be streaming when the retry test runs, and they must not consume its drops.
        if (dropsLeft > 0 && JSON.stringify(prompt).includes('drop')) {
          dropsLeft--;
          const parts: LanguageModelV4StreamPart[] = [
            { type: 'stream-start', warnings: [] },
            { type: 'text-start', id: 't' },
            { type: 'text-delta', id: 't', delta: 'partial' },
            { type: 'error', error: new Error('fetch failed') },
          ];
          return { stream: new ReadableStream({ start: (c) => (parts.forEach((p) => c.enqueue(p)), c.close()) }) };
        }
        const asked = JSON.stringify(prompt.at(-1)?.content);
        const parts: LanguageModelV4StreamPart[] = [
          { type: 'stream-start', warnings: [] },
          { type: 'text-start', id: 't' },
          { type: 'text-delta', id: 't', delta: `REPORT for ${asked.includes('alpha') ? 'alpha' : 'beta'}` },
          { type: 'text-end', id: 't' },
          { type: 'finish', usage, finishReason: { unified: 'stop', raw: 'stop' } },
        ];
        return { stream: new ReadableStream({ start: (c) => (parts.forEach((p) => c.enqueue(p)), c.close()) }) };
      },
    }) as unknown as LanguageModelV4,
}));
vi.mock('../src/cost/ledger.js', () => ({ recordSpend: async () => {} }));

const { taskTool, subagentTools } = await import('../src/tools/task.js');
const { agentsSection, buildSystemPrompt } = await import('../src/agent/prompt.js');
const { runCommand } = await import('../src/commands.js');

const model: ModelInfo = { id: 'mock', name: 'mock', format: 'chat', context: 1_000_000, output: 1000, reasoning: false, cost: { input: 1, output: 1, cacheRead: 0 } };
const dummy = (name: string) => tool({ description: name, inputSchema: z.object({}), execute: async () => name });
const parentTools = { read: dummy('read'), grep: dummy('grep'), glob: dummy('glob'), skill: dummy('skill'), edit: dummy('edit'), bash: dummy('bash'), mcp__x__y: dummy('mcp'), task: dummy('task') };

function makeTask(parallel: number) {
  const absorbed: number[] = [];
  const progress: string[] = [];
  const t = taskTool({
    apiKey: 'k',
    model: () => model,
    tools: () => parentTools,
    system: async (type) => `system for ${type}`,
    agentOptions: () => ({ maxSteps: 5, thinking: false, contextLimit: 500_000 }),
    parallel: () => parallel,
    onProgress: (p) => progress.push(`${p.id}:${p.description}:${p.state}:${p.activity}`),
    onUsage: (u) => absorbed.push(u.inputTokens),
  }).task as unknown as { execute: (i: object, o: object) => Promise<string> };
  let n = 0;
  const run = (prompt: string) => t.execute({ description: prompt, prompt, subagent_type: 'explore', wait: true }, { abortSignal: undefined, toolCallId: `call${++n}`, messages: [] });
  return { run, absorbed, progress };
}

describe('subagents', () => {
  it('explore subagents get read-only tools; none get the task tool', () => {
    expect(Object.keys(subagentTools('explore', parentTools)).sort()).toEqual(['glob', 'grep', 'read', 'skill']);
    expect(Object.keys(subagentTools('general', parentTools)).sort()).toEqual(['bash', 'edit', 'glob', 'grep', 'mcp__x__y', 'read', 'skill']);
  });

  it('returns the subagent\'s final report and adds its usage to the session', async () => {
    const { run, absorbed, progress } = makeTask(1);
    const out = await run('look at alpha');
    expect(out).toMatch(/^REPORT for alpha/);
    expect(out).toContain('[explore subagent · 0 tool calls]');
    expect(absorbed).toEqual([100]);
    expect(progress).toEqual(['call1:look at alpha:running:starting', 'call1:look at alpha:done:finished — report ready']); // a free slot: never reported as queued
  });

  it('runs one at a time with subagents, in parallel with multi-agent', async () => {
    peak = 0;
    const serial = makeTask(1);
    let t = Date.now();
    const a = await Promise.all([serial.run('alpha'), serial.run('beta')]);
    expect(peak).toBe(1);
    expect(Date.now() - t).toBeGreaterThanOrEqual(190);
    expect(a.map((r) => r.split('\n')[0])).toEqual(['REPORT for alpha', 'REPORT for beta']);

    peak = 0;
    const multi = makeTask(4);
    t = Date.now();
    await Promise.all([multi.run('alpha'), multi.run('beta'), multi.run('alpha'), multi.run('beta')]);
    expect(peak).toBe(4);
    expect(Date.now() - t).toBeLessThan(190);
  });

  it('reports each concurrent subagent separately, with the ones over the limit queued', async () => {
    const { run, progress } = makeTask(1);
    await Promise.all([run('alpha'), run('beta')]);
    // One slot: alpha runs at once, beta waits and starts only after alpha is done.
    expect(progress).toContain('call2:beta:queued:waiting for a free slot');
    expect(progress).not.toContain('call1:alpha:queued:waiting for a free slot');
    expect(progress.indexOf('call2:beta:running:starting')).toBeGreaterThan(progress.indexOf('call1:alpha:done:finished'));
    // With free slots nobody is reported as waiting.
    const multi = makeTask(4);
    await Promise.all([multi.run('alpha'), multi.run('beta')]);
    expect(multi.progress.filter((p) => p.includes(':queued:'))).toEqual([]);
  });
});

describe('background subagents', () => {
  const make = (onFinished?: (r: { id: string; type: string; description: string; report: string; errors: string[]; toolCalls: number }) => void, parallel = 2) =>
    taskTool({
      apiKey: 'k',
      model: () => model,
      tools: () => parentTools,
      system: async () => 's',
      agentOptions: () => ({ maxSteps: 5, thinking: false, contextLimit: 500_000 }),
      parallel: () => parallel,
      onFinished,
    }) as unknown as {
      task: { execute: (i: object, o: object) => Promise<string> };
      tasks: { execute: (i: object, o: object) => Promise<string> };
      cancelAll: () => void;
    };
  const spawn = (t: ReturnType<typeof make>, description: string, id: string) =>
    t.task.execute({ description, prompt: description, subagent_type: 'explore' }, { abortSignal: undefined, toolCallId: id, messages: [] });

  it('returns at once and delivers the report when the subagent finishes', async () => {
    const finished: Array<{ description: string; report: string }> = [];
    const t = make((r) => finished.push(r));
    expect(await spawn(t, 'look at alpha', 'b1')).toContain('Background subagent started');
    while (!finished.length) await new Promise((r) => setTimeout(r, 20));
    expect(finished[0]!.report).toContain('REPORT for alpha');
    expect(await t.tasks.execute({}, {})).toContain('No background subagents'); // collected: not listed any more
    await new Promise((r) => setTimeout(r, 50));
    expect(finished).toHaveLength(1); // delivered once
  });

  it('lists them with the tasks tool; cancelAll stops the ones that never started', async () => {
    const finished: Array<{ description: string; report: string }> = [];
    const t = make((r) => finished.push(r), 1); // one slot: beta waits behind alpha
    await Promise.all([spawn(t, 'alpha', 'b1'), spawn(t, 'beta', 'b2')]);
    const listing = (await t.tasks.execute({}, {})) as string;
    expect(listing).toContain('[running] explore: alpha');
    expect(listing).toContain('[queued] explore: beta');
    t.cancelAll(); // a session switch: both are stopped, whatever their state
    while (finished.length < 2) await new Promise((r) => setTimeout(r, 20));
    const reports = finished.map((f) => f.report);
    expect(reports.every((r) => r.includes('interrupted'))).toBe(true);
    expect(await t.tasks.execute({}, {})).toContain('No background subagents');
  });
});

describe('system prompt', () => {
  it('describes delegation only when subagents are on, and parallelism for multi-agent', async () => {
    expect(await buildSystemPrompt(process.cwd(), 'm')).not.toContain('# Subagents');
    expect(await buildSystemPrompt(process.cwd(), 'm', [], { parallel: 1 })).toContain('Subagents run one at a time.');
    expect(agentsSection(4)).toContain('run in parallel (up to 4 at a time)');
  });

  it('casts the agent as the orchestrator when subagents are on, and never discourages delegating', () => {
    for (const section of [agentsSection(1), agentsSection(4)]) {
      expect(section).toContain('you are the orchestrator');
      expect(section).toContain('Anything beyond one or two tool calls');
      expect(section).toContain('not do the work yourself'); // the old "failure mode" wording, condensed
      expect(section).not.toContain('Do small tasks yourself');
    }
    expect(agentsSection(4)).toContain('run in parallel (up to 4 at a time)');
    expect(agentsSection(1)).toContain('Subagents run one at a time.');
    const t = taskTool({
      apiKey: 'k',
      model: () => model,
      tools: () => parentTools,
      system: async () => '',
      agentOptions: () => ({ maxSteps: 5, thinking: false, contextLimit: 500_000 }),
      parallel: () => 1,
    }) as unknown as { task: { description: string } };
    expect(t.task.description).toContain('You are the orchestrator');
    expect(t.task.description).not.toContain('Do small tasks yourself');
  });
});

describe('stream retry', () => {
  it('restarts the attempt once when the stream dies mid-turn, and finishes normally', async () => {
    dropsLeft = 1;
    const { Agent } = await import('../src/agent/agent.js');
    const a = new Agent({ model, apiKey: 'k', sessionId: 's', system: 'sys', tools: {}, maxSteps: 5, thinking: false, contextLimit: 300_000 });
    const events: Array<{ type: string; text?: string }> = [];
    for await (const ev of a.run('drop alpha')) events.push(ev as { type: string });
    const infos = events.filter((e) => e.type === 'info').map((e) => e.text);
    expect(infos).toEqual(['stream dropped — retrying once (network)']); // exactly one retry notice
    expect(events.filter((e) => e.type === 'turn-finish')).toHaveLength(1); // one turn, finished normally
    expect(events.at(-1)?.type).toBe('turn-finish');
    expect(events.some((e) => e.type === 'error')).toBe(false);
    expect(JSON.stringify(a.messages.at(-1))).toContain('REPORT'); // the retry's answer is in the history

    // A second drop in the same turn reports the failure instead of retrying again.
    dropsLeft = 2;
    const b = new Agent({ model, apiKey: 'k', sessionId: 's', system: 'sys', tools: {}, maxSteps: 5, thinking: false, contextLimit: 300_000 });
    const bEvents: Array<{ type: string }> = [];
    for await (const ev of b.run('drop alpha')) bEvents.push(ev as { type: string });
    expect(bEvents.some((e) => e.type === 'error')).toBe(true);
  });
});

describe('/agents', () => {
  it('switches and saves the mode, by name or from the picker', async () => {
    let mode: 'single' | 'subagents' | 'multi' = 'single';
    const app = { ctx: { cwd: process.cwd() }, listSkills: async () => [], agentsMode: () => mode, setAgentsMode: async (m: typeof mode) => void (mode = m) };
    expect((await runCommand(app as never, '/agents multi')).output).toMatch(/multi-agent[\s\S]*multiAgent: true/);
    expect(mode).toBe('multi');
    const picker = (await runCommand(app as never, '/agents')).choose!;
    expect(picker.options.map((o) => o.label)).toEqual(['  single', '  subagents', '● multi']);
    await picker.select(0);
    expect(mode).toBe('single');
    expect((await runCommand(app as never, '/agents many')).output).toMatch(/^Usage/);
  });
});
