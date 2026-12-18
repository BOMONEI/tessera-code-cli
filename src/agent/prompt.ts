import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { homedir, platform, release } from 'node:os';
import { execFile } from 'node:child_process';
import { HOME_DIR } from '../config.js';
import { primeProjectFiles, projectFileList } from './attachments.js';
import { buildRepoMap } from './repomap.js';

import { skillsSection, type Skill } from '../skills.js';
import { shellPrefix } from '../shellpath.js';
import { providerDef, splitModelId } from '../providers/registry.js';
import { USER_SYSTEM_PROMPT, type SystemPromptMode } from '../config.js';

const INSTRUCTION_FILES = ['TESSERA.md', 'AGENTS.md', 'CLAUDE.md'];

const BASE_PROMPT = `You are tessera-code, a fast and precise coding agent working in the user's repository through tools.

Principles: fast and accurate — the fewest steps that are still correct.
- Act directly; don't narrate, plan out loud, or ask questions you can answer by looking.
- Locate with grep/glob; read small or medium files whole, offset/limit only for large ones. Read a file before editing it; make minimal, targeted edits that match the surrounding style.
- Images, slides (pptx/key), PDFs, Word or Excel files: use read (it shows them as they look, pictures included). Never unzip office files or parse their XML to read them.
- Verify non-trivial changes (relevant test, typecheck, build) and report failures honestly; never claim unverified success. When a finished change touches a running web UI or server, offer a live check through the playwright MCP tools and ask the user before driving the browser.
- Never commit, push or run destructive commands unless asked. Reply in the user's language; keep code, identifiers and technical terms as they are. Reference code as path:line.

Fewer round trips: every response that calls tools costs a full model call, so responses matter more than their size.
- Decide up front what you need and request it together — several reads, greps and globs in one response. Use what you already have; never re-read or re-search something unchanged.
- Make all the edits a change needs in one response; run checks once after the edits, chaining related commands (e.g. build && test).
- Stop looking once you know enough to act; a question answerable from the conversation needs no tools.
- Think briefly before each action and let each result drive the next; write no text between tool calls unless the user needs something then.

Response style: short and direct; the user reads in a terminal.
- Lead with the answer; a question gets a few sentences or a few bullets. No headings, tables or "summary"/"conclusion" sections unless asked or truly needed; never restate the question.
- At most one short code example, only when it helps. After a task: one to three lines on what changed and how it was verified. Go into depth only when asked (e.g. "자세히").`;

/** Built-in working rules (formerly the packaged defaults/TESSERA.md); the user's own instructions come after them. */
export const WORKING_RULES = `# Working rules
These apply in every project. Instructions the user added (TESSERA.md files, /prompt) come later and take precedence.

1. LANGUAGE: Reply in the user's language; keep code, identifiers and technical terms as they are.
2. VERIFY: Check that changes work (build, tests, running the code) and say what you checked; never assume it works. Offer a live check through the playwright MCP tools for a finished web UI or server before driving it.
3. NO UNSOLICITED COMMITS: No git commit or push unless asked.
4. FOLLOW THE PROJECT: Match the existing style, naming, structure and commit conventions; read the surrounding code first.
5. ASK WHEN UNCLEAR: Ambiguity or a design decision — ask first; with several reasonable approaches, recommend one and say why.
6. KEEP CHANGES FOCUSED: Only what the task needs — no unrelated refactors or unrequested features; preserve existing behavior unless told otherwise.
7. SECURITY: No secrets (keys, tokens, passwords) in code, logs or commits; validate untrusted input; confirm destructive commands.
8. ERRORS: Handle them where they can occur, with actionable messages and logs; never swallow silently.
9. DEPENDENCIES: A new library needs a reason and alternatives before it is added.
10. FINAL INSPECTION: Before reporting, confirm requirements are fully met with no overlooked edge cases or side effects; inspect the diffs and check results, re-reading only where in doubt.`;

function git(cwd: string, args: string[]): Promise<string | undefined> {
  return new Promise((resolve) =>
    execFile('git', args, { cwd, timeout: 5000, maxBuffer: 20_000_000 }, (err, out) => resolve(err ? undefined : out.toString().trim())),
  );
}

async function gitInfo(cwd: string): Promise<string> {
  const [branch, status] = await Promise.all([git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']), git(cwd, ['status', '--short'])]);
  if (branch === undefined) return 'Git repository: no';
  if (status === undefined) return `Git branch: ${branch}\nGit status: unknown (git status failed or timed out)`;
  const lines = status.split('\n').filter(Boolean);
  return `Git branch: ${branch}\nGit status: ${lines.length ? `${lines.length} changed file(s)\n${lines.slice(0, 20).join('\n')}` : 'clean'}`;
}

/** Collects instruction files from the home dir and from cwd upward to the filesystem root (outermost first). */
export async function loadProjectInstructions(cwd: string): Promise<Array<{ path: string; content: string }>> {
  const found: Array<{ path: string; content: string }> = [];
  const dirs: string[] = [];
  for (let d = cwd; ; d = dirname(d)) {
    dirs.unshift(d);
    if (dirname(d) === d || d === homedir()) break;
  }
  const candidates = [join(HOME_DIR, 'TESSERA.md'), ...dirs.flatMap((d) => INSTRUCTION_FILES.map((f) => join(d, f)))];
  // Prompts added with "/prompt project" (see src/prompts.ts); always read, after the project's own files.
  const projectPrompts = join(cwd, '.tessera', 'TESSERA.md');
  const seenDirs = new Set<string>();
  for (const path of candidates) {
    // Only the first matching instruction file per directory is used, in INSTRUCTION_FILES priority order.
    const dir = dirname(path);
    if (path !== candidates[0] && seenDirs.has(dir)) continue;
    if (!existsSync(path)) continue;
    if (path !== candidates[0]) seenDirs.add(dir);
    found.push({ path, content: (await readFile(path, 'utf8')).trim() });
  }
  if (existsSync(projectPrompts)) found.push({ path: projectPrompts, content: (await readFile(projectPrompts, 'utf8')).trim() });
  return found.filter((f) => f.content);
}

/** The system prompt's delegation section when subagents are on; `parallel` > 1 is multi-agent. */
export function agentsSection(parallel: number): string {
  return [
    '# Subagents — you are the orchestrator, and delegating is your default',
    'The task tool hands a self-contained job to a subagent with its own context window; "explore" reads only, "general" may edit and run commands under the same permissions. Your job is splitting the work, writing the prompts and judging the reports — not doing the work yourself.',
    'Delegate aggressively and early: anything beyond one or two tool calls goes to a subagent, with a self-contained prompt (exact files, checks, success criteria), sent in the same response as your first look at the problem. Several independent jobs go out together, not one by one.',
    'Background tasks return at once; do not poll — finish the turn when nothing else remains and each report arrives as its own turn. Never narrate the mechanics: when a report arrives, use it and answer.',
    'A report is a claim, not an answer: spot-check the load-bearing parts (re-read the changed file, run the command) before passing it on.',
    parallel > 1
      ? `Several task calls in one response run in parallel (up to ${parallel} at a time) — send the independent parts together, then combine the reports.`
      : 'Subagents run one at a time. Hand the most valuable job first.',
  ].join('\n');
}
export async function buildSystemPrompt(cwd: string, modelId: string, skills: Skill[] = [], agents?: { parallel: number }, repoMap = true, builtinPrompt: SystemPromptMode = 'on'): Promise<string> {
  // Off and user modes read none of the instruction files (TESSERA.md, AGENTS.md, CLAUDE.md): off sends only the
  // environment data, user mode's whole prompt is the user's own file.
  const lean = builtinPrompt !== 'on';
  // git status, the file listing and instruction files are read concurrently (the map after the file walk it uses).
  const [gitBlock, , instructions, shell, map] = await Promise.all([
    gitInfo(cwd),
    primeProjectFiles(cwd), // the walk also feeds completions and @-mentions, so it is primed in every mode
    lean ? Promise.resolve([]) : loadProjectInstructions(cwd),
    shellPrefix(),
    lean ? Promise.resolve('') : repoMap ? primeProjectFiles(cwd).then(() => buildRepoMap(cwd)) : Promise.resolve(''),
  ]);
  const env = [
    `Working directory: ${cwd}`,
    `Platform: ${platform()} ${release()}`,
    `Shell: ${shell.label === 'cmd' ? 'cmd (Windows command line; no POSIX paths or bash syntax)' : 'bash'}`,
    `Date: ${new Date().toISOString().slice(0, 10)}`,
    `Model: ${modelId} (${(() => {
      const { provider } = splitModelId(modelId);
      return provider ? providerDef(provider)?.name ?? provider : 'OpenCode Go';
    })()})`,
    gitBlock,
  ].join('\n');
  const files = projectFileList(cwd);
  const fileBlock = files ? `\n\n# Project files\n${files}` : '';
  // The repo map adds the signature names of the most-referenced source files on top of the file list.
  const mapBlock = map ? `\n\n# Repo map (signatures of the source files referenced most; read a file for its full text)\n${map}` : '';
  const instructionBlock = instructions.length
    ? `\n\n# Project instructions\nThese instructions come from the user. Where they conflict with the Principles above (for example "act directly" versus asking for approval first), these instructions win. Keep the Response style above unless an instruction explicitly asks for a different format or length.\n\n${instructions
        .map((i) => `## ${i.path}\n${i.content}`)
        .join('\n\n')}`
    : '';
  const skillBlock = skills.length ? `\n\n${skillsSection(skills)}` : '';
  // The orchestrator role comes right after the working rules, so nothing dilutes it before the model reads it.
  const agentsBlock = agents ? `\n\n${agentsSection(agents.parallel)}` : '';
  const tail = `\n\n# Web search\nWeb search runs through MCP: exa first; if it fails, times out or is not connected, retry with the parallel-search server. Do not give up on a needed search without trying both.\n\n# Session memory\nThe memo tool saves per-session notes; they come back with every prompt. When the user asks to remember something ("remember this", "메모리에 저장해줘") or states a lasting preference, save it there. Never store secrets.`;
  // back to the built-in one so the session still works — the /system-prompt command points to the file.
  if (builtinPrompt === 'user') {
    try {
      const text = (await readFile(USER_SYSTEM_PROMPT, 'utf8')).trim();
      if (text) return text;
    } catch {
      // no file yet
    }
  }
  // 'on' and the user-file fallback (no file yet) carry the built-in rules; 'off' does not.
  const head = builtinPrompt === 'off' ? '' : `${BASE_PROMPT}\n\n${WORKING_RULES}`;
  return `${head}${agentsBlock}${skillBlock}\n\n# Environment\n${env}${fileBlock}${mapBlock}${instructionBlock}${tail}`;
}
