import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/**
 * A local server reuses its prompt cache only when the prompt bytes are identical from one request to the next.
 * These tests lock the two invariants that make that work, so a refactor cannot quietly break cache hits:
 *  1. the system prompt is byte-identical across builds within a session (no timestamps, no random order),
 *  2. tool-result pruning happens only when the context overflows — the history is append-only in normal turns.
 */
const { buildSystemPrompt } = await import('../src/agent/prompt.js');
const { snapEffort } = await import('../src/providers/catalog.js');
const { pruneToolResults, compactedHistory, splitForCompaction } = await import('../src/agent/compact.js');
const { recentFilesBudget } = await import('../src/agent/agent.js');

describe('prompt cache stability', () => {
  it('the system prompt is byte-identical across builds in one session', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'tessera-prefix-'));
    mkdirSync(join(cwd, 'src'), { recursive: true });
    writeFileSync(join(cwd, 'src', 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(cwd, 'src', 'b.py'), 'def b():\n    pass\n');
    const [first, second] = [await buildSystemPrompt(cwd, 'mock-model'), await buildSystemPrompt(cwd, 'mock-model')];
    expect(first).toBe(second);
  }, 30_000);

  it('nothing is pruned while the history is under the limit (append-only turns)', () => {
    const history = [
      { role: 'user', content: 'list the files' },
      { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'c1', toolName: 'bash', input: '{}' }] },
      { role: 'tool', content: [{ type: 'tool-result', toolCallId: 'c1', output: { type: 'text', value: 'a.ts\nb.py' } }] },
      { role: 'assistant', content: 'here are the files' },
    ] as Parameters<typeof pruneToolResults>[0];
    // Small history: the free pass has nothing to do, so the history keeps every byte (the cache stays valid).
    expect(pruneToolResults(history)).toBeUndefined();
  });

  it('pruning only begins past the cap, and the kept tail is the newest part', () => {
    const big = 'x'.repeat(60_000); // ~15k tokens per message: two of these are over a 20k estimate limit
    const history = [
      { role: 'user', content: big },
      { role: 'assistant', content: big },
      { role: 'user', content: 'and now?' },
    ] as Parameters<typeof splitForCompaction>[0];
    const [, tail] = splitForCompaction(history);
    expect(tail.at(-1)).toEqual(history.at(-1)); // the newest message is kept verbatim after a compaction
    expect(compactedHistory('a summary')).toEqual([
      { role: 'user', content: expect.stringContaining('a summary') },
      { role: 'assistant', content: expect.any(String) },
    ]);
  });
});

describe('recent-files budget after a compaction', () => {
  it('scales with the window, and never exceeds the old fixed caps', () => {
    // A 128k local model: 5% of the ceiling in characters — about 6k tokens of restore, not a fifth of the window.
    const small = recentFilesBudget(Math.floor(131_072 * 0.95));
    expect(small.perFile).toBe(Math.floor(131_072 * 0.95 / 25));
    expect(small.total).toBe(small.perFile * 5);
    // The 350k default stays at or below the old 5 x 20k-character worst case.
    const big = recentFilesBudget(332_500);
    expect(big.perFile).toBeLessThanOrEqual(20_000);
    expect(big.total).toBeLessThanOrEqual(100_000);
    // A tiny window still gets a usable per-file head, and the caps hold.
    const tiny = recentFilesBudget(30_000);
    expect(tiny.perFile).toBeGreaterThanOrEqual(2_000);
    expect(tiny.total).toBeLessThanOrEqual(100_000);
  });
});

describe('effort snapping', () => {
  it('snaps onto a model with a fixed effort menu', () => {
    expect(snapEffort('qwen4-35b-a3b', 'medium')).toBe('high');
    expect(snapEffort('qwen4-35b-a3b', 'none')).toBe('off');
    expect(snapEffort('ollama/qwen4-35b-a3b', 'medium')).toBe('high');
    expect(snapEffort('qwen4-35b-a3b', 'low')).toBe('low');
    expect(snapEffort('qwen4-35b-a3b', 'high')).toBe('high');
  });
  it('leaves models without a known menu alone', () => {
    expect(snapEffort('mimo-v2.6-flash', 'medium')).toBe('medium');
    expect(snapEffort('glm-5.3-flash', 'none')).toBe('none');
    expect(snapEffort('qwen4-35b-a3b', 'weird')).toBe('weird');
  });
});
