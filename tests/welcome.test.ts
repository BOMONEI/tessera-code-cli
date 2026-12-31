import { createElement } from 'react';
import { renderToString } from 'ink';
import stripAnsi from 'strip-ansi';
import stringWidth from 'string-width';
import { describe, expect, it } from 'vitest';
import { WelcomeCard, welcomeHintRows } from '../src/ui/tui/components.js';

const info = { version: '0.8.46', session: 'session-12345678', notes: [] as string[] };

function render(width: number) {
  const raw = renderToString(createElement(WelcomeCard, { info, width }), { columns: width });
  const plain = stripAnsi(raw);
  const lines = plain.split('\n');
  return { plain, lines, max: Math.max(...lines.map((line) => stringWidth(line))) };
}

describe('WelcomeCard', () => {
  it('is borderless and keeps every line inside the terminal width at all responsive tiers', () => {
    for (const width of [120, 100, 90, 88, 87, 80, 64, 62, 61, 58, 57, 48, 32, 24]) {
      const { plain, max } = render(width);
      expect(max, `width ${width}`).toBeLessThanOrEqual(width);
      expect(plain, `width ${width}`).not.toContain('╭');
    }
  });

  it('shows the ANSI Shadow lockup beside the mark when wide and drops the mark before overflowing', () => {
    const wide = render(100).plain;
    expect([...wide].filter((c) => c === '█').length).toBeGreaterThan(200);
    expect([...wide].filter((c) => c === '▀').length).toBeGreaterThan(0);

    const medium = render(80).plain;
    expect([...medium].filter((c) => c === '█').length).toBeGreaterThan(200);
    expect([...medium].filter((c) => c === '▀').length).toBe(0);

    const compact = render(58).plain;
    expect(compact).toContain('tessera-code');
    expect([...compact].filter((c) => c === '▀').length).toBeGreaterThan(0);

    const narrow = render(48).plain;
    expect(narrow).toContain('tessera-code');
    expect([...narrow].filter((c) => c === '▀').length).toBe(0);
  });

  it('wraps key hints evenly without trailing separators or a lone orphan line', () => {
    expect(welcomeHintRows(100).map((row) => row.length)).toEqual([6]);
    expect(welcomeHintRows(90).map((row) => row.length)).toEqual([4, 2]);
    expect(welcomeHintRows(80).map((row) => row.length)).toEqual([4, 2]);
    expect(welcomeHintRows(58).map((row) => row.length)).toEqual([3, 3]);
    expect(welcomeHintRows(48).map((row) => row.length)).toEqual([2, 2, 2]);
    for (const width of [100, 90, 80, 58, 48, 32]) {
      for (const row of welcomeHintRows(width)) {
        const text = row.map((item) => `${item.key}${item.label}`).join(' · ');
        expect(stringWidth(text)).toBeLessThanOrEqual(Math.max(1, width - 4));
      }
    }
  });

  it('shows the examples line only when it fits the width', () => {
    expect(render(100).plain).toContain('Try: fix the failing test');
    expect(render(48).plain).not.toContain('Try:');
    expect(render(48).plain).toContain('@ attach files');
  });
});
