import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { basename, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyCompletion, applyPathCompletion, complete, fsPathCandidates, pathTokenAt, rank, splitFsToken, type CompletionSources } from '../src/ui/completion.js';

const src: CompletionSources = {
  commands: [
    { name: 'help', description: 'list commands' },
    { name: 'model', description: 'show or switch the model', argHint: '[id]' },
    { name: 'mode', description: 'permission mode', argHint: '[mode]' },
    { name: 'resume', description: 'continue a session', argHint: '[id]' },
  ],
  args: (name) => (name === 'model' ? [{ value: 'mimo-v2.6-flash' }, { value: 'glm-5.3-flash' }, { value: 'qwen3.8-flash' }] : undefined),
  files: (q) => ['src/app.ts', 'src/'].filter((f) => f.includes(q)),
  history: ['!git status', 'fix the median bug', '!git log --oneline', 'run the tests'],
};

describe('slash command completion', () => {
  it('lists all commands for "/" and ranks prefix matches first', () => {
    expect(complete('/', 1, src)!.items).toHaveLength(4);
    const c = complete('/mo', 3, src)!;
    expect(c.kind).toBe('command');
    expect(c.items.map((i) => i.value)).toEqual(['/model', '/mode']);
    expect(c.items[0]!.hint).toBe('show or switch the model');
  });
  it('matches subsequences ("/rsm" -> /resume)', () => {
    expect(complete('/rsm', 4, src)!.items[0]!.value).toBe('/resume');
  });
  it('completes arguments of the command being typed', () => {
    const c = complete('/model gl', 9, src)!;
    expect(c.kind).toBe('argument');
    expect(c.items.map((i) => i.value)).toEqual(['glm-5.3-flash']);
    expect(applyCompletion('/model gl', c, c.items[0]!).value).toBe('/model glm-5.3-flash');
  });
  it('closes once the argument is complete, and for commands without candidates', () => {
    expect(complete('/model glm-5.3-flash', 20, src)).toBeUndefined();
    expect(complete('/resume ', 8, src)).toBeUndefined();
  });
  it('adds a space after a completed command name', () => {
    const c = complete('/mod', 4, src)!;
    expect(applyCompletion('/mod', c, c.items[0]!)).toEqual({ value: '/model ', cursor: 7 });
  });
});

describe('other completions', () => {
  it('@files: directories keep the menu open, files get a space', () => {
    const c = complete('look at @src', 12, src)!;
    expect(c.kind).toBe('file');
    const dir = c.items.find((i) => i.value === '@src/')!;
    expect(applyCompletion('look at @src', c, dir).value).toBe('look at @src/');
    const file = c.items.find((i) => i.value === '@src/app.ts')!;
    expect(applyCompletion('look at @src', c, file).value).toBe('look at @src/app.ts ');
  });
  it('!commands: earlier shell commands with the same prefix, never auto-run', () => {
    const c = complete('!git', 4, src)!;
    expect(c.items.map((i) => i.value)).toEqual(['!git status', '!git log --oneline']);
  });
  it('rank keeps the input order for equal scores', () => {
    expect(rank(['b-x', 'a-x'], 'x', (s) => s)).toEqual(['b-x', 'a-x']);
  });
});

describe('enter in menus (review)', async () => {
  const { enterAction } = await import('../src/ui/completion.js');
  it('runs what was typed for shell lines, never the longer suggestion', () => {
    const c = complete('!git', 4, src)!;
    expect(enterAction('!git', 4, c, c.items[0]!)).toBe('typed');
  });
  it('runs the bare command when no argument was typed yet (its picker/toggle runs)', () => {
    const c = complete('/model ', 7, { ...src, args: () => [{ value: 'glm-5.3-flash' }] })!;
    expect(enterAction('/model ', 7, c, c.items[0]!)).toBe('typed');
    // Picked with the arrows: run the highlighted model.
    expect(enterAction('/model ', 7, c, c.items[0]!, true)).toBe('complete-and-run');
    const typed = complete('/model gl', 9, src)!;
    expect(enterAction('/model gl', 9, typed, typed.items[0]!)).toBe('complete-and-run');
  });
  it('does not swap the command when the cursor is inside it', () => {
    const c = complete('/model x', 2, src)!;
    expect(enterAction('/model x', 2, c, c.items[0]!)).toBe('typed');
  });
  it('submits an already complete @dir/ instead of trapping enter', () => {
    const c = complete('see @src/', 9, { ...src, files: () => ['src/', 'src/app.ts'] })!;
    expect(enterAction('see @src/', 9, c, c.items[0]!)).toBe('typed');
  });
});

describe('shell-style path TAB completion', () => {
  it('finds the path-shaped token at the cursor', () => {
    expect(pathTokenAt('fix src/to', 10)).toEqual({ start: 4, token: 'src/to' });
    expect(pathTokenAt('./src/ap', 8)).toEqual({ start: 0, token: './src/ap' });
    expect(pathTokenAt('see docs/remote  ', 15)).toEqual({ start: 4, token: 'docs/remote' });
    expect(pathTokenAt('read src/app.ts now', 15)).toEqual({ start: 5, token: 'src/app.ts' });
  });

  it('never claims a command, a mention, a shell line or a path outside the project', () => {
    expect(pathTokenAt('/mod', 4)).toBeUndefined(); // a leading slash is a command
    expect(pathTokenAt('run /tmp/x', 10)).toEqual({ start: 4, token: '/tmp/x' }); // absolute mid-input completes
    expect(pathTokenAt('use ~/x', 7)).toEqual({ start: 4, token: '~/x' });
    expect(pathTokenAt('see @src/', 9)).toBeUndefined(); // the @ file menu owns it
    expect(pathTokenAt('!ls src', 7)).toBeUndefined(); // shell lines own it
    expect(pathTokenAt('plain words', 11)).toBeUndefined(); // no slash
    expect(pathTokenAt('a\nb src/', 9)).toBeUndefined(); // one line at a time
  });

  it('extends to the common prefix, then cycles through the matches', () => {
    const cands = ['src/app.ts', 'src/application.ts'];
    const first = applyPathCompletion('run src/ap', 10, { start: 4, token: 'src/ap' }, cands)!;
    expect(first.value).toBe('run src/app'); // common prefix of the matches
    const second = applyPathCompletion(first.value, first.cursor, { start: 4, token: 'src/app' }, cands, first.cycle)!;
    expect(second.value).toBe('run src/app.ts'); // no more prefix: the first match
    const third = applyPathCompletion(second.value, second.cursor, { start: 4, token: 'src/app.ts' }, cands, second.cycle)!;
    expect(third.value).toBe('run src/application.ts'); // TAB cycles on
  });

  it('completes a directory to its first match and keeps a typed ./', () => {
    const dir = applyPathCompletion('x src/to', 8, { start: 2, token: 'src/to' }, ['src/tools/'])!;
    expect(dir.value).toBe('x src/tools/');
    const dot = applyPathCompletion('x ./src/ap', 11, { start: 2, token: './src/ap' }, ['src/app.ts'])!;
    expect(dot.value).toBe('x ./src/app.ts');
    // Nothing matching the strict prefix: the tab does nothing (no fuzzy guessing).
    expect(applyPathCompletion('x src/zz', 8, { start: 2, token: 'src/zz' }, ['src/app.ts'])).toBeUndefined();
  });
});

describe('fs-style path completion (~/ and absolute)', () => {
  it('splits the token into directory, basename prefix and its "~" display shape', () => {
    const home = os.homedir();
    expect(splitFsToken('~/Docu')).toEqual({ dir: home + '/', prefix: 'Docu', display: '~/' });
    expect(splitFsToken('~/')).toEqual({ dir: home + '/', prefix: '', display: '~/' });
    expect(splitFsToken('/tmp/mo')).toEqual({ dir: '/tmp/', prefix: 'mo', display: '/tmp/' });
  });

  it('lists the real directory: entries match the prefix, directories carry a "/", hidden only when asked', async () => {
    const dir = await mkdtemp(join(os.tmpdir(), 'tessera-path-'));
    await mkdir(join(dir, 'sub'), { recursive: true });
    await writeFile(join(dir, 'alpha.txt'), 'a');
    await writeFile(join(dir, '.hidden'), 'h');
    expect(await fsPathCandidates(dir, '')).toEqual(['alpha.txt', 'sub/']);
    expect(await fsPathCandidates(dir, '.')).toEqual(['.hidden']);
    expect(await fsPathCandidates(dir, 'alp')).toEqual(['alpha.txt']);
    expect(await fsPathCandidates(join(dir, 'nope'), 'x')).toEqual([]); // missing dir: no candidates, no throw
  });

  it('completes a "~/"-style token without losing the tilde', async () => {
    const home = os.homedir();
    const dir = await mkdtemp(join(home, 'tessera-home-test-')); // inside home, so "~/" prefix works
    try {
      await writeFile(join(dir, 'note.txt'), 'n');
      const name = basename(dir);
      const token = '~/' + name.slice(0, 6);
      const { dir: d, prefix, display } = splitFsToken(token);
      const cands = (await fsPathCandidates(d, prefix)).map((n) => display + n);
      const r = applyPathCompletion('~/' + name.slice(0, 6), 2 + name.slice(0, 6).length, { start: 0, token }, cands)!;
      expect(r.value).toBe('~/' + name + '/');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
