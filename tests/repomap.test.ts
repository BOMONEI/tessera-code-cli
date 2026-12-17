import { describe, expect, it } from 'vitest';
import { execSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildRepoMap } from '../src/agent/repomap.js';

/** A git repo with a few source files: a TS module whose helpers are used elsewhere, plus other languages. */
function repo(withGit = true): string {
  const cwd = mkdtempSync(join(tmpdir(), 'tessera-map-'));
  mkdirSync(join(cwd, 'src'), { recursive: true });
  mkdirSync(join(cwd, 'node_modules/pkg'), { recursive: true });
  writeFileSync(join(cwd, 'src', 'util.ts'), 'export function formatMoney(cents) { return cents / 100; }\nexport class Wallet { pay() {} }\n');
  writeFileSync(join(cwd, 'src', 'shop.ts'), 'import { formatMoney } from "./util.js";\nexport const checkout = (cart) => formatMoney(cart.total);\n');
  writeFileSync(join(cwd, 'src', 'worker.py'), 'class Loader:\n    def load(self): pass\n\ndef run(): pass\n');
  writeFileSync(join(cwd, 'src', 'server.go'), 'func Start() {}\ntype Server struct {}\n');
  writeFileSync(join(cwd, 'node_modules', 'pkg', 'index.ts'), 'export function formatMoney() {}\n'); // must be excluded
  if (withGit) {
    execSync('git init -q', { cwd });
    execSync('git add -A && git -c user.email=t@t -c user.name=t commit -qm init', { cwd });
  }
  return cwd;
}

describe('buildRepoMap', () => {
  it('maps signature names per file, ranked by how often other files use them', async () => {
    const cwd = repo();
    try {
      const map = await buildRepoMap(cwd);
      expect(map).toContain('src/util.ts');
      expect(map).toContain('formatMoney');
      expect(map).toContain('Wallet');
      expect(map).toContain('checkout');
      expect(map).toContain('src/worker.py');
      expect(map).toContain('Loader');
      expect(map).toContain('src/server.go');
      expect(map).toContain('Start');
      // node_modules is not in the git listing and never in the map
      expect(map).not.toContain('node_modules');
      // shop.ts uses formatMoney from util.ts, so util.ts ranks no later than shop.ts
      expect(map.indexOf('src/util.ts')).toBeLessThan(map.indexOf('src/shop.ts'));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('stays within its character budget', async () => {
    const cwd = repo();
    try {
      for (let i = 0; i < 300; i++) {
        writeFileSync(join(cwd, 'src', `gen${i}.ts`), `export function generatedFunction${i}() {}\n`);
      }
      execSync('git add -A && git -c user.email=t@t -c user.name=t commit -qm more', { cwd });
      const map = await buildRepoMap(cwd);
      expect(map.length).toBeLessThanOrEqual(6_000 + 2_000); // budget + one overlong line
      expect(map.length).toBeGreaterThan(0);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 30_000);

  it('still maps a repository without git, via the directory walk fallback', async () => {
    const cwd = repo(false);
    try {
      const map = await buildRepoMap(cwd);
      expect(map).toContain('src/util.ts');
      expect(map).toContain('formatMoney');
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it('caches the map for the same cwd (a second call is served from memory)', async () => {
    const cwd = repo();
    try {
      const first = await buildRepoMap(cwd);
      writeFileSync(join(cwd, 'src', 'brandnew.ts'), 'export function justAdded() {}\n');
      execSync('git add -A && git -c user.email=t@t -c user.name=t commit -qm new', { cwd });
      expect(await buildRepoMap(cwd)).toBe(first); // within the refresh window the cached map stands
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  }, 30_000);
});
