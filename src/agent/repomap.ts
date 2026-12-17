import { readFile, stat } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { projectFiles } from './attachments.js';

/** Map budget: signatures of the most-referenced source files, ~1.7k tokens' worth. */
const BUDGET_CHARS = 6_000;
const MAX_FILES = 1_000;
const MAX_FILE_BYTES = 200_000;
/** A map rebuilt when older than this: new files and renames show up on the next turn without re-walking every time. */
const REFRESH_MS = 10 * 60_000;

const SYNTAX: Record<string, RegExp[]> = {
  js: [
    /^(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s+([A-Za-z_$][\w$]*)/,
    /^(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
    /^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*(?:async\s+)?(?:function\b|\([^)]*\)\s*(?::[^=]+)?=>|[A-Za-z_$][\w$]*\s*=>)/,
    /^(?:export\s+)?(?:interface|enum)\s+([A-Za-z_$][\w$]*)/,
    /^(?:export\s+)?type\s+([A-Za-z_$][\w$]*)\s*=/,
  ],
  py: [/^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)/, /^\s*class\s+([A-Za-z_]\w*)/],
  go: [/^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/, /^type\s+([A-Za-z_]\w*)\s+(?:struct|interface)\b/],
  classic: [/^\s*(?:public|private|protected|internal)?\s*(?:static\s+)?(?:final\s+)?(?:abstract\s+)?(?:class|interface|enum|record)\s+([A-Za-z_]\w*)/],
  rs: [/^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_]\w*)/, /^\s*(?:pub\s+)?(?:struct|enum|trait)\s+([A-Za-z_]\w*)/],
  rb: [/^\s*def\s+([A-Za-z_]\w*)/, /^\s*class\s+([A-Za-z_]\w*)/],
};
const LANG_OF_EXT: Record<string, keyof typeof SYNTAX> = {
  '.ts': 'js', '.tsx': 'js', '.mts': 'js', '.cts': 'js', '.mjs': 'js', '.cjs': 'js', '.js': 'js', '.jsx': 'js',
  '.py': 'py',
  '.go': 'go',
  '.java': 'classic', '.kt': 'classic', '.cs': 'classic',
  '.rs': 'rs',
  '.rb': 'rb',
};

interface FileSymbols {
  path: string;
  symbols: string[];
  /** How often the file's symbol names appear in the other mapped files: the importance score. */
  score: number;
}

/** Extracts the top-level signature names of one file (deduped, comments ignored by requiring line starts). */
function symbolsOf(text: string, lang: keyof typeof SYNTAX): string[] {
  const found = new Set<string>();
  for (const line of text.split('\n')) {
    if (SYNTAX[lang] === undefined) continue;
    for (const re of SYNTAX[lang]) {
      const m = re.exec(line);
      if (m?.[1]) found.add(m[1]);
      if (found.size >= 60) return [...found]; // a file with hundreds of defs contributes little to a compact map
    }
  }
  return [...found];
}

const cache = new Map<string, { at: number; text: string }>();

/**
 * A compact map of the repository's source files: the signature names (functions, classes, types…) of the files
 * whose symbols are referenced most by the rest of the code, grouped by file. Like Aider's repo map, it gives the
 * model the shape of the codebase for a fraction of the cost of reading files; `false` in config.json turns it off.
 */
export async function buildRepoMap(cwd: string): Promise<string> {
  const hit = cache.get(cwd);
  if (hit && Date.now() - hit.at < REFRESH_MS) return hit.text;
  const listed = projectFiles(cwd);
  // Only git repositories: the no-git listing is a directory walk that, run in a home directory, crawls caches
  // (10k paths, seconds of disk reads) and maps dependencies' .d.ts files — the exact mess the map must not be.
  if (!listed.git) {
    cache.set(cwd, { at: Date.now(), text: '' });
    return '';
  }
  const candidates = listed.files.filter((p) => LANG_OF_EXT[extname(p).toLowerCase()]).slice(0, MAX_FILES);
  if (!candidates.length) return '';
  const mapped: FileSymbols[] = [];
  const mentions = new Map<string, number>(); // symbol name -> occurrences across all mapped files
  const texts = new Map<string, string>();
  for (const path of candidates) {
    try {
      if ((await stat(join(cwd, path))).size > MAX_FILE_BYTES) continue;
      const text = (await readFile(join(cwd, path), 'utf8')).slice(0, MAX_FILE_BYTES);
      const symbols = symbolsOf(text, LANG_OF_EXT[extname(path).toLowerCase()]!);
      if (!symbols.length) continue;
      texts.set(path, text);
      mapped.push({ path, symbols, score: 0 });
      for (const s of symbols) mentions.set(s, (mentions.get(s) ?? 0) + 1);
    } catch {
      // unreadable since the listing: skip
    }
  }
  // A file matters when its symbols are used elsewhere: count word-boundary occurrences in the other files' text.
  for (const f of mapped) {
    for (const [path, text] of texts) {
      if (path === f.path) continue;
      for (const s of f.symbols) {
        if (new RegExp(`\\b${s.replace(/[$]/g, '\\$')}\\b`).test(text)) f.score++;
      }
      if (f.score > 2_000) break; // clearly important already; stop paying for the scan
    }
  }
  mapped.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));
  const lines: string[] = [];
  let budget = BUDGET_CHARS;
  for (const f of mapped) {
    const shown = f.symbols.slice(0, 12).join(', ');
    const line = `${f.path}: ${shown}`;
    if (line.length + 1 > budget) break;
    budget -= line.length + 1;
    lines.push(line);
  }
  const text = lines.join('\n');
  cache.set(cwd, { at: Date.now(), text });
  return text;
}
