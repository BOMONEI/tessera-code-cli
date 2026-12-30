import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readLiveRegistry, startLiveControl, tuiRequest } from '../src/remote/liveControl.js';
import { TuiProxy } from '../src/remote/daemon.js';
import type { App } from '../src/app.js';

/**
 * TUI 세션의 원격 Compact — 앱의 Compact 버튼이 TUI 세션(원격 세션은 이것)에서 400으로 실패하던 문제.
 * TUI 라이브 제어 소켓에 compact 라우트를 추가하고 TuiProxy.compact로 중계한다 (TUI의 /compact 커맨드 경로 실행).
 */
// TUI 라이브 제어는 유닉스 소켓 기반(macOS/Linux) — Windows에서는 소켓 경로가 없어 이 기능 자체가 꺼져 있다
describe.skipIf(process.platform === 'win32')('remote compact for TUI sessions', () => {
  const home = mkdtempSync(join(tmpdir(), 'tessera-tui-compact-'));
  let prevHome: string | undefined;
  const cold: string[] = [];
  const app = {
    agent: {
      sessionId: 'tui-session-1',
      model: { id: 'mock' },
      messages: [],
      contextTokens: 500,
      compact: async (focus?: string) => {
        cold.push(`compact:${focus ?? ''}`);
        app.agent.contextTokens = 100;
      },
    },
    store: { sync: async () => void cold.push('sync') },
    ctx: { cwd: home },
    isBusy: () => false,
    listSkills: async () => [],
    onPassiveEvents: () => () => {},
  } as unknown as App;

  beforeAll(() => {
    prevHome = process.env.HOME;
    process.env.HOME = home; // LIVE_DIR(~/.tessera-code/live)를 임시 HOME으로 격리 — 실제 TUI 레지스트리와 섞이지 않게
    startLiveControl(app);
  });
  afterAll(() => {
    process.env.HOME = prevHome;
  });

  const entry = () => readLiveRegistry().find((e) => e.socket.includes(String(process.pid)));

  it('POST /api/sessions/:id/compact runs the /compact command path (summarize + store sync)', async () => {
    const e = entry();
    expect(e).toBeDefined();
    const res = await tuiRequest(e!, 'POST', '/api/sessions/tui-session-1/compact');
    expect(cold).toEqual(['compact:', 'sync']);
    expect(String(res.output ?? '')).toContain('Compacted conversation');
  });

  it('TuiProxy.compact relays through the live socket (app Compact button path)', async () => {
    cold.length = 0;
    const proxy = new TuiProxy('tui-session-1', () => entry());
    await proxy.compact();
    expect(cold).toEqual(['compact:', 'sync']);
  });

  it('rejects a session id that is not this TUI', async () => {
    const e = entry();
    await expect(tuiRequest(e!, 'POST', '/api/sessions/other-session/compact')).rejects.toThrow(/No such TUI session|404/);
  });
});
