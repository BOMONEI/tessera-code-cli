import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findOccurrences, fileTools } from '../src/tools/files.js';
import { parseCatalog } from '../src/providers/catalog.js';
import { PermissionManager } from '../src/permissions.js';

describe('findOccurrences', () => {
  it('finds exact matches', () => {
    expect(findOccurrences('a b a', 'a')).toEqual([{ start: 0, end: 1 }, { start: 4, end: 5 }]);
  });
  it('falls back to trailing-whitespace-insensitive line matching', () => {
    const content = 'function f() {  \n  return 1;\n}\n';
    const hits = findOccurrences(content, 'function f() {\n  return 1;');
    expect(hits).toHaveLength(1);
    expect(content.slice(hits[0]!.start, hits[0]!.end)).toBe('function f() {  \n  return 1;');
  });
  it('returns nothing when absent', () => expect(findOccurrences('abc', 'xyz')).toEqual([]));
});

describe('parseCatalog', () => {
  it('maps per-model npm packages to API formats', () => {
    const models = parseCatalog({
      'opencode-go': {
        npm: '@ai-sdk/openai-compatible',
        models: {
          'glm-5.2': { name: 'GLM', limit: { context: 1000, output: 100 }, cost: { input: 1, output: 2 } },
          'minimax-m3': { provider: { npm: '@ai-sdk/anthropic' } },
          'gpt-6-luna': { provider: { npm: '@ai-sdk/openai' } },
          'no-tools': { tool_call: false },
        },
      },
    });
    expect(Object.fromEntries(models.map((m) => [m.id, m.format]))).toEqual({ 'glm-5.2': 'chat', 'gpt-6-luna': 'responses', 'minimax-m3': 'messages' });
  });
});

describe('read permission gate', () => {
  /** A read tool whose permission prompts always deny, recording what was asked. */
  function setup(mode: 'default' | 'dangerous') {
    const cwd = mkdtempSync(join(tmpdir(), 'tessera-read-'));
    const asked: string[] = [];
    const permissions = new PermissionManager([], async (r) => (asked.push(r.title), 'deny'), mode);
    const read = fileTools({ cwd, permissions, readFiles: new Map() } as never).read as unknown as {
      execute: (input: object, opts: object) => Promise<string>;
    };
    const run = (input: string | object) => read.execute(typeof input === 'string' ? { path: input } : input, { abortSignal: undefined, toolCallId: 't', messages: [] });
    return { cwd, asked, run, cleanup: () => rmSync(cwd, { recursive: true, force: true }) };
  }

  it('asks before reading a secret file, and denies when the user says no', async () => {
    const { cwd, asked, run, cleanup } = setup('default');
    try {
      writeFileSync(join(cwd, '.env'), 'KEY=1');
      const out = await run('.env');
      expect(out).toMatch(/denied|deny/i);
      expect(asked[0]).toMatch(/\.env/);
    } finally {
      cleanup();
    }
  });

  it('asks before reading outside the project (config.json, ssh keys are unreachable without a yes)', async () => {
    const { run, asked, cleanup } = setup('default');
    try {
      const outside = join(tmpdir(), 'tessera-outside-read.txt');
      writeFileSync(outside, 'x');
      const out = await run(outside);
      expect(out).toMatch(/denied|deny/i);
      expect(asked.length).toBe(1);
      rmSync(outside, { force: true });
    } finally {
      cleanup();
    }
  });

  it('reads in-project non-secret files without a prompt', async () => {
    const { cwd, asked, run, cleanup } = setup('default');
    try {
      writeFileSync(join(cwd, 'plain.txt'), 'hello');
      expect(await run('plain.txt')).toContain('hello');
      expect(asked).toEqual([]);
    } finally {
      cleanup();
    }
  });

  it('says when an offset is past the end instead of returning an empty string', async () => {
    const { cwd, run, cleanup } = setup('dangerous');
    try {
      writeFileSync(join(cwd, 'short.txt'), 'a\nb\nc');
      expect(await run({ path: 'short.txt', offset: 10 })).toContain('past the end');
    } finally {
      cleanup();
    }
  });
});
