import { readFile, writeFile, stat, mkdir } from 'node:fs/promises';
import { createReadStream, existsSync, realpathSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { basename, dirname, extname, join, relative, isAbsolute, sep } from 'node:path';
import { homedir } from 'node:os';
import { tool } from 'ai';
import { z } from 'zod';
import { createTwoFilesPatch } from 'diff';
import { type ToolContext, resolvePath, displayPath } from './context.js';
import { MAX_PAGES, TEXT_FIRST, fileKind, loadImage, parsePages, renderPages, extractText } from './render.js';
import { MEDIA_TYPES } from '../agent/media.js';
import { isSecretName } from '../agent/attachments.js';

const MAX_LINES = 2000;
const MAX_LINE_LENGTH = 2000;
/** Cap on a document's extracted text: past it, page images are the way to read on. */
const MAX_DOC_TEXT_CHARS = 150_000;

/** A read never scans past this many lines to find its window; deeper offsets go through bash (sed/awk stream too). */
const MAX_SCAN_LINES = 2_000_000;

/**
 * Reads only the `limit` lines starting at `offset`, streaming: loading a 200 MB log whole just to show 2,000
 * lines of it spiked the heap by the file's size (and this machine may be the one running the model server).
 * Memory stays at the window; the cost is a sequential scan to `offset`, capped at MAX_SCAN_LINES.
 */
async function readTextWindow(abs: string, offset: number, limit: number): Promise<{ lines: string[]; total: number; capped: boolean }> {
  const rl = createInterface({ input: createReadStream(abs, { encoding: 'utf8' }), crlfDelay: Infinity });
  const lines: string[] = [];
  let total = 0;
  let capped = false;
  try {
    for await (const line of rl) {
      total++;
      if (total > MAX_SCAN_LINES) {
        capped = true;
        break;
      }
      if (total >= offset) {
        lines.push(line);
        if (lines.length >= limit) break;
      }
    }
  } finally {
    rl.close();
  }
  return { lines, total, capped };
}

async function mtime(path: string): Promise<number> {
  return (await stat(path)).mtimeMs;
}

async function assertFresh(ctx: ToolContext, abs: string): Promise<void> {
  const seen = ctx.readFiles.get(abs);
  if (seen === undefined) throw new Error(`You must read ${displayPath(ctx, abs)} with the read tool before modifying it.`);
  if ((await mtime(abs)) !== seen) throw new Error(`${displayPath(ctx, abs)} changed since you last read it. Read it again before modifying it.`);
}

/** Marks a file as read at `mtimeMs`, keeping the map bounded: a session that reads thousands of files would
 *  otherwise grow it forever (small entries, but never released). The oldest reads are forgotten first — a file
 *  edited after being forgotten simply asks to be read again, which the normal flow does anyway. */
function remember(ctx: ToolContext, abs: string, mtimeMs: number): void {
  ctx.readFiles.set(abs, mtimeMs);
  if (ctx.readFiles.size <= 512) return;
  let drop = ctx.readFiles.size - 384;
  for (const k of ctx.readFiles.keys()) {
    if (drop-- <= 0) break;
    ctx.readFiles.delete(k);
  }
}

/**
 * Paths where an edit always needs explicit approval: outside the project, or files that grant
 * the agent new powers (its own settings, git hooks).
 */
export function isSensitivePath(cwd: string, abs: string): boolean {
  // Resolve symlinks (through the nearest existing ancestor) and compare case-insensitively, since the
  // default macOS filesystem treats ".Git" as ".git".
  const real = (p: string): string => {
    let dir = p;
    const rest: string[] = [];
    while (!existsSync(dir) && dirname(dir) !== dir) {
      rest.unshift(basename(dir));
      dir = dirname(dir);
    }
    try {
      return join(realpathSync(dir), ...rest).toLowerCase();
    } catch {
      return p.toLowerCase();
    }
  };
  const root = real(cwd);
  const target = real(abs);
  const rel = relative(root, target);
  if (rel === '' || rel.startsWith('..') || isAbsolute(rel)) return true;
  const top = rel.split(sep)[0];
  return top === '.tessera' || top === '.git' || target.startsWith(real(join(homedir(), '.tessera-code')));
}

// Serializes writes per file: parallel edit calls on one file would otherwise overwrite each other.
const fileLocks = new Map<string, Promise<unknown>>();

async function withFileLock<T>(abs: string, fn: () => Promise<T>): Promise<T> {
  const prev = fileLocks.get(abs) ?? Promise.resolve();
  const run = prev.then(fn, fn);
  const tail = run.catch(() => {});
  fileLocks.set(abs, tail);
  try {
    return await run;
  } finally {
    if (fileLocks.get(abs) === tail) fileLocks.delete(abs);
  }
}

/** Shows an image, or a document's pages rendered as images, to the model; returns the text result of the read. */
async function readVisual(ctx: ToolContext, abs: string, kind: 'image' | 'document', pages: string | undefined, signal?: AbortSignal): Promise<string> {
  const rel = displayPath(ctx, abs);
  if (!ctx.showImages || ctx.canSeeImages?.() === false) {
    throw new Error(`${rel} has to be looked at as an image, and the current model cannot see images. Ask the user to switch to a model that can (e.g. /model mimo-v2.6-flash).`);
  }
  if (kind === 'image') {
    ctx.showImages(`Image ${rel}:`, [await loadImage(abs)]);
    return `${rel} is shown to you as an image in the next message.`;
  }
  // Text first: the whole document in one result, no 10-pages-per-call splitting (an explicit `pages` asks for images).
  if (!pages && TEXT_FIRST.has(extname(abs).toLowerCase())) {
    const t = await extractText(abs, signal);
    const body = t.text.trim();
    if (body) {
      const pdf = extname(abs).toLowerCase() === '.pdf';
      const head =
        pdf && t.chunks > 1
          ? `${rel}: the text of all ${t.chunks} pages`
          : t.chunks > 1
            ? `${rel}: the text of ${t.chunks} sheets`
            : `${rel}: the text of the document`;
      const cut = body.length > MAX_DOC_TEXT_CHARS ? `${body.slice(0, MAX_DOC_TEXT_CHARS)}\n\n(…the text was cut at ${MAX_DOC_TEXT_CHARS.toLocaleString()} characters; use page ranges to see the rest as images)` : '';
      const tail = pdf ? ' Layout, tables and pictures are not in this text — read it again with pages ("3", "11-20") to see pages rendered as images.' : '';
      return `${head}:\n\n${cut || body}${tail}`;
    }
    // A scan (no text layer): the images are what is readable.
    return renderAsImages(ctx, abs, rel, pages, signal);
  }
  return renderAsImages(ctx, abs, rel, pages, signal);
}

/** Renders the requested pages, attaches them, and returns the text note about what was shown. */
async function renderAsImages(ctx: ToolContext, abs: string, rel: string, pages: string | undefined, signal?: AbortSignal): Promise<string> {
  const r = await renderPages(abs, parsePages(pages), signal);
  if (!r.images.length) return `${rel} has ${r.total} page${r.total === 1 ? '' : 's'}; there is nothing at ${pages}.`;
  const span = r.first === r.last ? `page ${r.first}` : `pages ${r.first}-${r.last}`;
  ctx.showImages!(`${rel}, ${span} of ${r.total}, rendered as they look (in order):`, r.images);
  const more = r.last < r.total ? ` Read pages "${r.last + 1}-${Math.min(r.total, r.last + MAX_PAGES)}" for the next ones.` : '';
  return `Rendered ${rel}: ${span} of ${r.total}, shown to you as images in the next message.${more}`;
}

export function unifiedDiff(path: string, before: string, after: string): string {
  return createTwoFilesPatch(path, path, before, after, '', '', { context: 3 })
    .split('\n')
    .slice(2) // drop the "===" and "---/+++" header noise beyond the hunk headers
    .join('\n')
    .trim();
}

/**
 * Locate old_string in content. Falls back to matching with trailing whitespace ignored per line,
 * since models often drop or add trailing spaces when echoing code back.
 */
export function findOccurrences(content: string, needle: string): Array<{ start: number; end: number }> {
  const exact: Array<{ start: number; end: number }> = [];
  for (let i = content.indexOf(needle); i !== -1; i = content.indexOf(needle, i + Math.max(needle.length, 1))) {
    exact.push({ start: i, end: i + needle.length });
  }
  if (exact.length) return exact;

  const lines = content.split('\n');
  const target = needle.split('\n').map((l) => l.trimEnd());
  const offsets: number[] = [];
  let pos = 0;
  for (const l of lines) {
    offsets.push(pos);
    pos += l.length + 1;
  }
  const loose: Array<{ start: number; end: number }> = [];
  for (let i = 0; i + target.length <= lines.length; i++) {
    if (target.every((t, j) => lines[i + j]!.trimEnd() === t)) {
      const lastLine = i + target.length - 1;
      loose.push({ start: offsets[i]!, end: offsets[lastLine]! + lines[lastLine]!.length });
      i = lastLine; // continue after this match so hits never overlap
    }
  }
  return loose;
}

export function fileTools(ctx: ToolContext) {
  return {
    read: tool({
      description:
        'Read a file from the local filesystem. Text files: lines prefixed with line numbers (cat -n format), up to ' +
        `${MAX_LINES} lines by default; use offset/limit for large files. Always read a file before editing it. ` +
        'Images (png, jpg, gif, webp) are shown to you as they are. Documents (pdf, docx/doc/odt, xlsx/xls/ods, ' +
        `pptx/ppt/key/odp) are read as text first — the whole document at once, page or sheet markers included; ` +
        'read again with pages ("11-20") to see pages rendered as images exactly as they look (layout, tables, pictures), ' +
        `up to ${MAX_PAGES} pages per call. A scanned document (no text layer) comes as page images right away. ` +
        'Use this instead of unzipping office files or extracting their XML. Audio and video files cannot be read; ' +
        'have them attached to the prompt instead (@mention or drag into the terminal).',
      inputSchema: z.object({
        path: z.string().describe('Absolute path or path relative to the working directory'),
        offset: z.number().int().min(1).optional().describe('Text files: 1-based line number to start from'),
        limit: z.number().int().min(1).optional().describe('Text files: number of lines to read'),
        pages: z.string().optional().describe(`Documents: page or slide range, e.g. "3" or "11-20" (at most ${MAX_PAGES}; default the first ${MAX_PAGES})`),
      }),
      execute: async ({ path, offset = 1, limit = MAX_LINES, pages }, { abortSignal }) => {
        const abs = resolvePath(ctx, path);
        if (!existsSync(abs)) throw new Error(`File not found: ${path}`);
        const s = await stat(abs);
        if (s.isDirectory()) throw new Error(`${path} is a directory. Use the glob tool to list files.`);
        const kind = fileKind(abs);
        if (kind === 'media') {
          const what = MEDIA_TYPES[extname(abs).toLowerCase()]?.startsWith('audio/') ? 'audio' : 'video';
          throw new Error(`${path} is an ${what} file; read cannot play it. Attach it to the prompt instead: drag the file into the terminal or mention it with @.`);
        }
        // Secrets and paths outside the project are shown to the model, so they need an explicit yes, like an
        // attachment does: otherwise injected content could read a key or token and send it to the provider.
        if (isSecretName(abs) || isSensitivePath(ctx.cwd, abs)) {
          const denied = await ctx.permissions.check({
            tool: 'read',
            rule: 'read',
            title: `Read ${displayPath(ctx, abs)}`,
            sensitive: true,
            signal: abortSignal,
          });
          if (denied) return denied;
        }
        if (kind !== 'text') return readVisual(ctx, abs, kind, pages, abortSignal);
        const window = await readTextWindow(abs, offset, limit);
        if (window.total === 0 && !window.capped) {
          remember(ctx, abs, s.mtimeMs);
          return '(file is empty)';
        }
        if (window.capped && window.lines.length === 0) {
          return `(the file has more than ${MAX_SCAN_LINES} lines; read that deep with bash: \`sed -n '${offset},${offset + limit - 1}p' ${path}\`)`;
        }
        if (window.lines.length === 0) {
          return `(nothing to show: the file has ${window.total} line${window.total === 1 ? '' : 's'}; offset ${offset} is past the end)`;
        }
        remember(ctx, abs, s.mtimeMs);
        const slice = window.lines;
        const body = slice
          .map((l, i) => `${String(offset + i).padStart(6)}\t${l.length > MAX_LINE_LENGTH ? l.slice(0, MAX_LINE_LENGTH) + '…' : l}`)
          .join('\n');
        const remaining = window.capped ? -1 : window.total - (offset - 1 + slice.length);
        if (remaining === -1) return `${body}\n\n(more than ${MAX_SCAN_LINES} lines; use bash (sed/awk) to read deeper offsets)`;
        return remaining > 0 ? `${body}\n\n(${remaining} more lines; use offset=${offset + slice.length} to continue)` : body;
      },
    }),

    write: tool({
      description:
        'Create a new file or completely overwrite an existing one. Prefer the edit tool for changes to existing files. ' +
        'Existing files must be read first.',
      inputSchema: z.object({
        path: z.string(),
        content: z.string().describe('The full file content'),
      }),
      execute: async ({ path, content }, { abortSignal }) => {
        const abs = resolvePath(ctx, path);
        const rel = displayPath(ctx, abs);
        return withFileLock(abs, async () => {
          const exists = existsSync(abs);
          const before = exists ? await readFile(abs, 'utf8') : '';
          if (exists) await assertFresh(ctx, abs);
          const diff = unifiedDiff(rel, before, content);
          const denied = await ctx.permissions.check({
            tool: 'edit',
            rule: 'edit',
            title: `${exists ? 'Overwrite' : 'Create'} ${rel}`,
            detail: diff,
            sensitive: isSensitivePath(ctx.cwd, abs),
            signal: abortSignal,
          });
          if (denied) return denied;
          // The user may have changed the file while the permission dialog was open.
          if (exists) await assertFresh(ctx, abs);
          else if (existsSync(abs)) throw new Error(`${rel} was created by someone else meanwhile. Read it before overwriting.`);
          await ctx.beforeWrite?.(abs);
          await mkdir(dirname(abs), { recursive: true });
          await writeFile(abs, content);
          remember(ctx, abs, await mtime(abs));
          ctx.onDiff?.(rel, diff);
          return `${exists ? 'Overwrote' : 'Created'} ${rel} (${content.split('\n').length} lines)`;
        });
      },
    }),

    edit: tool({
      description:
        'Replace an exact string in a file. old_string must match the file content exactly (including indentation) ' +
        'and must be unique unless replace_all is true. Include enough surrounding lines to make it unique. ' +
        'Read the file first. Do not include line-number prefixes from the read output.',
      inputSchema: z.object({
        path: z.string(),
        old_string: z.string().min(1),
        new_string: z.string(),
        replace_all: z.boolean().optional().describe('Replace every occurrence'),
      }),
      execute: async ({ path, old_string, new_string, replace_all }, { abortSignal }) => {
        const abs = resolvePath(ctx, path);
        const rel = displayPath(ctx, abs);
        if (!existsSync(abs)) throw new Error(`File not found: ${path}. Use the write tool to create new files.`);
        if (old_string === new_string) throw new Error('old_string and new_string are identical.');
        return withFileLock(abs, async () => {
          await assertFresh(ctx, abs);
          const before = await readFile(abs, 'utf8');
          const hits = findOccurrences(before, old_string);
          if (hits.length === 0) {
            throw new Error(`old_string was not found in ${rel}. Re-read the file and copy the exact text, including whitespace.`);
          }
          if (hits.length > 1 && !replace_all) {
            throw new Error(`old_string matches ${hits.length} locations in ${rel}. Add surrounding context to make it unique, or set replace_all.`);
          }
          let after = before;
          for (const h of [...hits].reverse()) after = after.slice(0, h.start) + new_string + after.slice(h.end);
          const diff = unifiedDiff(rel, before, after);
          const denied = await ctx.permissions.check({ tool: 'edit', rule: 'edit', title: `Edit ${rel}`, detail: diff, sensitive: isSensitivePath(ctx.cwd, abs), signal: abortSignal });
          if (denied) return denied;
          await assertFresh(ctx, abs); // changed while the permission dialog was open?
          await ctx.beforeWrite?.(abs);
          await writeFile(abs, after);
          remember(ctx, abs, await mtime(abs));
          ctx.onDiff?.(rel, diff);
          return `Edited ${rel} (${hits.length} replacement${hits.length > 1 ? 's' : ''})`;
        });
      },
    }),
  };
}
