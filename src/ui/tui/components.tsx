import stringWidth from 'string-width';
import { useEffect, useRef, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import type { Decision, PermissionRequest } from '../../permissions.js';
import { colorDiff, toolPreview } from '../format.js';
import { iconCells } from '../logo.js';
import { markdown } from '../lazy-markdown.js';

export type HistoryItem =
  | { id: number; kind: 'banner'; card: WelcomeInfo }
  | { id: number; kind: 'user'; text: string }
  /** Raw markdown, rendered at the current width each time the history is drawn (so resizes reflow it). */
  | { id: number; kind: 'assistant'; markdown: string }
  /**
   * `output`: the full result, shown with ctrl+o (expanded view); otherwise the first `lines` lines. `fullLabel`: the
   * call with its argument uncut (a long or multi-line command), shown instead of `label` when expanded. `running`:
   * the call is still executing — the dot blinks (bump `rev` per blink) and no result is shown yet.
   */
  | { id: number; kind: 'tool'; label: string; fullLabel?: string; preview?: string; output?: string; lines?: number; isError?: boolean; running?: boolean; rev?: number }
  /** First run after an update: one line when collapsed, the release notes in the expanded view (ctrl+o). */
  | { id: number; kind: 'changelog'; version: string; from: string; count: number; markdown: string }
  /** The model's thinking: one line when collapsed, the full text in the expanded view. */
  | { id: number; kind: 'reasoning'; text: string; ms?: number }
  | { id: number; kind: 'diff'; path: string; diff: string; maxLines?: number }
  /** A live subagent line: its state and current tool call update in place (bump `rev` so the cache redraws). */
  | { id: number; kind: 'task'; taskId: string; type: string; description: string; state: 'queued' | 'running' | 'done'; activity: string; since: number; endedAt?: number; rev: number }
  | { id: number; kind: 'info'; text: string }
  | { id: number; kind: 'error'; text: string };

/** HistoryItem without its id, kept as a discriminated union. */
export type NewHistoryItem = HistoryItem extends infer T ? (T extends HistoryItem ? Omit<T, 'id'> : never) : never;

/** Lines shown in the expanded view before a long output is cut (the full text stays in the session). */
const EXPANDED_MAX_LINES = 400;

function capLines(text: string, max: number): string {
  const lines = text.split('\n');
  return lines.length > max ? [...lines.slice(0, max), `… +${lines.length - max} lines`].join('\n') : text;
}

/** Background of the user's prompts: a gray band that sets them apart from answers (light text on it, any theme). */
export const USER_BG = '#3a3d42';

/** Whether an item has more to show when expanded (a click or ctrl+o). */
export function isExpandable(item: HistoryItem): boolean {
  switch (item.kind) {
    case 'changelog':
    case 'reasoning':
      return true;
    case 'tool':
      return item.fullLabel !== undefined || (item.output !== undefined && toolPreview(item.output, item.lines) !== item.output);
    case 'diff':
      return item.diff.split('\n').filter((l) => !l.startsWith('\\')).length > (item.maxLines ?? 30);
    default:
      return false;
  }
}

/**
 * `clickable`: the full-screen view, where a click expands or folds one item; the hints say so instead of ctrl+o
 * (which still expands everything).
 */
export function HistoryView({
  item,
  width,
  expanded = false,
  showThinking = true,
  clickable = false,
}: {
  item: HistoryItem;
  width: number;
  expanded?: boolean;
  showThinking?: boolean;
  clickable?: boolean;
}) {
  const expandHint = clickable ? 'click to expand' : 'ctrl+o to expand';
  const foldHint = clickable && expanded ? <Text dimColor italic> (click to fold)</Text> : null;
  switch (item.kind) {
    case 'banner':
      return <WelcomeCard info={item.card} />;
    case 'user': {
      const shell = item.text.startsWith('!');
      return (
        <Box marginTop={1} width={width} backgroundColor={USER_BG} paddingX={1}>
          <Text color={shell ? '#f0abfc' : '#67e8f9'} bold>
            {shell ? '!' : '›'}
          </Text>
          {/* A column of its own, so wrapped lines stay indented under the text. */}
          <Box paddingLeft={1} flexGrow={1} flexShrink={1}>
            <Text color="#f1f5f9">{shell ? item.text.slice(1).trimStart() : item.text}</Text>
          </Box>
        </Box>
      );
    }
    case 'assistant':
      return (
        <Box marginTop={1}>
          <Text>{markdown()?.renderMarkdown(item.markdown, width - 1) ?? item.markdown}</Text>
        </Box>
      );
    case 'changelog':
      return expanded ? (
        <Box marginTop={1} flexDirection="column">
          <Text>
            <Text color="#facc15" bold>
              ✨ Updated {item.from} → {item.version}
            </Text>
            {foldHint}
          </Text>
          <Text>{markdown()?.renderMarkdown(item.markdown, width - 1) ?? item.markdown}</Text>
        </Box>
      ) : (
        <Box marginTop={1}>
          <Text>
            <Text color="#facc15" bold>
              ✨ Updated to {item.version}
            </Text>
            <Text dimColor>
              {' '}
              (from {item.from}) · {item.count} change{item.count === 1 ? '' : 's'} · <Text italic>{expandHint} · /changelog</Text>
            </Text>
          </Text>
        </Box>
      );
    case 'reasoning': {
      if (!showThinking && !expanded) return null; // hidden; ctrl+o still shows it
      const seconds = item.ms !== undefined ? ` for ${Math.max(1, Math.round(item.ms / 1000))}s` : '';
      return expanded ? (
        <Box flexDirection="column" marginTop={1}>
          <Text>
            <Text color="magenta">∴ Thinking{seconds}</Text>
            {foldHint}
          </Text>
          <Text dimColor italic>
            {capLines(item.text.trim(), EXPANDED_MAX_LINES).replace(/^/gm, '  ')}
          </Text>
        </Box>
      ) : (
        <Box marginTop={1}>
          <Text dimColor>
            ∴ Thought{seconds} <Text italic>({expandHint})</Text>
          </Text>
        </Box>
      );
    }
    case 'tool': {
      const full = item.output ?? item.preview ?? '';
      const preview = item.output !== undefined ? toolPreview(item.output, item.lines) : item.preview;
      const more = item.output !== undefined && preview !== item.output;
      const shown = expanded && item.output !== undefined ? capLines(full, EXPANDED_MAX_LINES) : preview;
      const label = expanded && item.fullLabel ? capLines(item.fullLabel, EXPANDED_MAX_LINES).replace(/\n/g, '\n  ') : item.label;
      return (
        <Box flexDirection="column" marginTop={1}>
          <Text>
            <Text color={item.isError ? 'red' : 'cyan'}>{item.running ? ((item.rev ?? 0) % 2 ? '○ ' : '● ') : '● '}</Text>
            <Text bold>{label}</Text>
            {more || item.fullLabel ? foldHint : null}
            {item.fullLabel && !more && !expanded ? <Text dimColor italic> ({expandHint})</Text> : null}
          </Text>
          {shown ? <Text dimColor>{shown.replace(/^/gm, '  ')}</Text> : null}
          {more && !expanded ? <Text dimColor italic>    ({expandHint})</Text> : null}
        </Box>
      );
    }
    case 'task': {
      const seconds = Math.max(1, Math.round(((item.endedAt ?? Date.now()) - item.since) / 1000));
      const elapsed = item.state === 'running' ? ` ${seconds}s` : ` in ${seconds}s`;
      return (
        <Box marginTop={1}>
          <Text wrap="truncate">
            <Text color={item.state === 'done' ? 'green' : 'cyan'}>{item.state === 'done' ? '✔ ' : '◷ '}</Text>
            <Text color={item.state === 'queued' ? undefined : 'cyan'} dimColor={item.state === 'queued'}>
              {item.type}
            </Text>
            {/* Same cut as the bottom subagent panel (App.tsx), so both renderings of one subagent match. */}
            <Text> {middleEllipsis(item.description, 32)}</Text>
            <Text dimColor>
              {'  › '}
              {item.activity}
              {elapsed}
            </Text>
          </Text>
        </Box>
      );
    }
    case 'diff': {
      const lines = item.diff.split('\n').filter((l) => !l.startsWith('\\'));
      const limit = expanded ? Math.max(item.maxLines ?? 0, EXPANDED_MAX_LINES) : (item.maxLines ?? 30);
      const shown = lines.slice(0, limit);
      const over = lines.length > (item.maxLines ?? 30);
      return (
        <Box flexDirection="column" paddingLeft={2}>
          {item.maxLines || (foldHint && over) ? (
            <Text>
              {item.maxLines ? <Text bold>{item.path}</Text> : null}
              {over ? foldHint : null}
            </Text>
          ) : null}
          <Text>{colorDiff(shown.join('\n'), width - 2)}</Text>
          {lines.length > shown.length ? (
            <Text dimColor>
              … +{lines.length - shown.length} lines{expanded ? '' : <Text italic> ({expandHint})</Text>}
            </Text>
          ) : null}
        </Box>
      );
    }
    case 'info':
      return <Text dimColor>{item.text}</Text>;
    case 'error':
      return <Text color="red">✗ {item.text}</Text>;
  }
}

const OPTIONS: Array<{ key: string; decision: Decision; label: (rule: string) => string }> = [
  { key: 'y', decision: 'allow-once', label: () => 'Yes' },
  { key: 's', decision: 'allow-session', label: (r) => `Yes, for this session (${r})` },
  { key: 'a', decision: 'allow-always', label: (r) => `Yes, always in this project (${r})` },
  { key: 'n', decision: 'deny', label: () => 'No, tell the agent what to do differently' },
];

/** A secret typed into its own box: nothing is echoed (dots only), enter sends, esc cancels. */
export function KeyPrompt({ title, onSubmit, onCancel }: { title: string; onSubmit: (key: string) => void; onCancel: () => void }) {
  const [value, setValue] = useState('');
  useInput((input, key) => {
    if (key.escape || (key.ctrl && input === 'c')) onCancel();
    else if (key.return) {
      if (value.trim()) onSubmit(value.trim());
    } else if (key.backspace || key.delete) setValue((v) => v.slice(0, -1));
    else {
      const ch = input.replace(/[\x00-\x1f\x7f]/g, '');
      if (ch) setValue((v) => v + ch);
    }
  });
  return (
    <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1} marginTop={1}>
      <Text color="cyan" bold>
        {title}
      </Text>
      <Text>
        {value ? '●'.repeat(value.length) : <Text dimColor>type or paste it, then enter (esc cancels)</Text>}
      </Text>
    </Box>
  );
}

export function PermissionPrompt({ req, onDecide, onInterrupt }: { req: PermissionRequest; onDecide: (d: Decision) => void; onInterrupt: () => void }) {
  const [index, setIndex] = useState(0);
  const rule = req.saveRule ?? req.rule;
  // Sensitive requests cannot be remembered, so only offer once/deny. Index, wrap-around and keys all use this list.
  const options = req.sensitive ? OPTIONS.filter((o) => o.decision === 'allow-once' || o.decision === 'deny') : OPTIONS;
  useInput((input, key) => {
    if (key.ctrl && input === 'c') {
      onDecide('deny');
      onInterrupt();
    } else if (key.upArrow) setIndex((i) => (i + options.length - 1) % options.length);
    else if (key.downArrow) setIndex((i) => (i + 1) % options.length);
    else if (key.return) onDecide(options[index]!.decision);
    else if (key.escape) onDecide('deny');
    else {
      const hit = options.find((o) => o.key === input.toLowerCase());
      if (hit) onDecide(hit.decision);
    }
  });
  const columns = process.stdout.columns ?? 80;
  const detail = req.detail ? (req.tool === 'edit' ? colorDiff(req.detail, columns - 4) : req.detail) : undefined;
  return (
    <Box flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={1} marginTop={1}>
      <Text color="yellow" bold>
        {req.tool === 'bash' ? 'Run command?' : req.tool === 'edit' ? 'Apply change?' : 'Allow?'}
      </Text>
      <Text bold>{req.title}</Text>
      {detail ? <Text>{detail.split('\n').slice(0, 40).join('\n')}</Text> : null}
      <Box flexDirection="column" marginTop={1}>
        {options.map((o, i) => (
          <Text key={o.key} color={i === index ? 'cyan' : undefined}>
            {i === index ? '❯ ' : '  '}
            {o.key}. {o.label(rule)}
          </Text>
        ))}
      </Box>
    </Box>
  );
}

export interface WelcomeInfo {
  version: string;
  model: string;
  thinking?: boolean;
  cwd: string;
  session: string;
  /** Extra lines: MCP status, warnings, resume info. */
  notes: string[];
}

/** The app icon, drawn with half-block characters (two pixels per cell, truecolor). */
export function Icon() {
  return (
    <Box flexDirection="column">
      {iconCells().map((row, y) => (
        <Text key={y}>
          {row.map((cell, x) =>
            cell.fg ? (
              <Text key={x} color={cell.fg} backgroundColor={cell.bg}>
                {cell.char}
              </Text>
            ) : (
              <Text key={x}>{cell.char}</Text>
            ),
          )}
        </Text>
      ))}
    </Box>
  );
}

/** Shortens `text` to `max` display columns (CJK counts double) by cutting out its middle. */
export function middleEllipsis(text: string, max: number): string {
  if (stringWidth(text) <= max) return text;
  const chars = [...text];
  const take = (budget: number, from: string[]) => {
    const out: string[] = [];
    for (const ch of from) {
      budget -= stringWidth(ch);
      if (budget < 0) break;
      out.push(ch);
    }
    return out;
  };
  if (max < 8) return take(Math.max(1, max), chars).join('');
  const keep = max - 1;
  const head = take(Math.ceil(keep / 3), chars);
  const tail = take(keep - stringWidth(head.join('')), [...chars].reverse()).reverse();
  return `${head.join('')}…${tail.join('')}`;
}

/** Startup card ("thumbnail"): icon plus name, version, model and key hints. */
export function WelcomeCard({ info }: { info: WelcomeInfo }) {
  const columns = process.stdout.columns ?? 80;
  const wide = columns >= 64;
  const home = process.env.HOME ?? '';
  // Fit on one line: border+padding (6) + icon and gap (15 when shown) + label (8).
  const cwd = middleEllipsis(home && info.cwd.startsWith(home) ? '~' + info.cwd.slice(home.length) : info.cwd, columns - (wide ? 29 : 14));
  return (
    <Box flexDirection="column">
      <Box borderStyle="round" borderColor="#6366f1" paddingX={2} paddingY={0} gap={3}>
        {wide ? <Icon /> : null}
        <Box flexDirection="column" justifyContent="center">
          <Text>
            <Text bold color="#f8fafc">
              tessera-code
            </Text>
          </Text>
          <Text color="#a5b4fc">Fast, precise coding agent</Text>
          <Text> </Text>
          <Text>
            <Text color="#64748b">version </Text>
            <Text color="#facc15">{info.version}</Text>
          </Text>
          <Text>
            <Text color="#64748b">model   </Text>
            {middleEllipsis(info.model, 40)}
            {info.thinking === undefined ? '' : <Text color={info.thinking ? '#c084fc' : '#64748b'}>{info.thinking ? ' · thinking' : ' · fast'}</Text>}
          </Text>
          <Text>
            <Text color="#64748b">cwd     </Text>
            {cwd}
          </Text>
        </Box>
      </Box>
      <Text color="#64748b">
        {'  '}@ attach files · / commands · /command keys · ctrl+t thinking · shift+tab mode · esc interrupt
      </Text>
      {info.notes.map((n, i) => (
        <Text key={i} color={n.startsWith('⚠') ? 'yellow' : '#64748b'}>
          {'  '}
          {n}
        </Text>
      ))}
      {/* Brand-new session (no messages, hence no 'session:' note): one static hint line, examples slightly brighter. */}
      {!info.notes.some((n) => n.startsWith('session:')) ? (
        <Text dimColor wrap="truncate">
          {'  '}Try: <Text color="#94a3b8">fix the failing test</Text> · <Text color="#94a3b8">explain this codebase</Text> ·{' '}
          <Text color="#94a3b8">/help for commands</Text>
        </Text>
      ) : null}
    </Box>
  );
}

/** Single-choice list (↑↓ / number keys, enter, esc). Shows a window of `height` options around the selection. */
export function Picker({
  title,
  options,
  onSelect,
  onCancel,
  height = 10,
  saveHint,
}: {
  title: string;
  options: Array<{ label: string; hint?: string }>;
  onSelect: (index: number, save?: boolean) => void;
  onCancel: () => void;
  height?: number;
  /** When set, ctrl+s applies the choice and also stores it as the default for new sessions. */
  saveHint?: boolean;
}) {
  const [index, setIndex] = useState(0);
  // Number keys pick by position, so more than nine options are reachable too. Digits buffer briefly so "12" is not
  // read as "1" then "2"; a lone digit that cannot grow into a larger valid number picks at once.
  const digits = useRef('');
  const digitTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const pickByNumber = (buf: string) => {
    const n = Number(buf);
    if (n >= 1 && n <= options.length) onSelect(n - 1);
  };
  useEffect(() => () => clearTimeout(digitTimer.current), []);
  useInput((input, key) => {
    if (key.escape || (key.ctrl && input === 'c')) {
      clearTimeout(digitTimer.current);
      onCancel();
    } else if (key.upArrow) setIndex((i) => (i + options.length - 1) % options.length);
    else if (key.downArrow) setIndex((i) => (i + 1) % options.length);
    else if (key.pageUp) setIndex((i) => Math.max(0, i - height));
    else if (key.pageDown) setIndex((i) => Math.min(options.length - 1, i + height));
    else if (key.return) {
      clearTimeout(digitTimer.current);
      onSelect(index);
    } else if (key.ctrl && input === 's') {
      clearTimeout(digitTimer.current);
      onSelect(index, true);
    } else if (/^[0-9]$/.test(input)) {
      digits.current += input;
      const buf = digits.current;
      clearTimeout(digitTimer.current);
      const couldGrow = options.some((_, k) => {
        const s = String(k + 1);
        return s.length > buf.length && s.startsWith(buf);
      });
      if (couldGrow)
        digitTimer.current = setTimeout(() => {
          pickByNumber(buf);
          digits.current = '';
        }, 300);
      else {
        pickByNumber(buf);
        digits.current = '';
      }
    }
  });
  const start = Math.min(Math.max(0, index - Math.floor(height / 2)), Math.max(0, options.length - height));
  const shown = options.slice(start, start + height);
  return (
    <Box flexDirection="column" borderStyle="round" borderColor="cyan" paddingX={1} marginTop={1}>
      <Text color="cyan" bold>
        {title}
      </Text>
      {start > 0 ? <Text dimColor>  ↑ {start} more</Text> : null}
      {shown.map((o, k) => {
        const i = start + k;
        const selected = i === index;
        return (
          <Text key={i} wrap="truncate">
            <Text color={selected ? 'cyan' : undefined}>
              {selected ? '❯ ' : '  '}
              {`${String(i + 1).padStart(2)}. `}
              {o.label}
            </Text>
            {o.hint ? <Text dimColor>  {o.hint}</Text> : null}
          </Text>
        );
      })}
      {start + height < options.length ? <Text dimColor>  ↓ {options.length - start - height} more</Text> : null}
      <Text dimColor>{saveHint ? '↑↓ select · enter apply · ctrl+s also save as the default · esc cancel' : '↑↓ select · enter confirm · esc cancel'}</Text>
    </Box>
  );
}
