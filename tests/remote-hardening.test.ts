import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ANSWER_MS, CONNECTION_TTL_MS, HEARTBEAT_MS } from '../src/remote/relay.js';
import { HANDSHAKE_MS, IDLE_MS, startLink } from '../src/remote/link.js';
import type { Devices } from '../src/remote/devices.js';
import type { Hub } from '../src/remote/server.js';

/**
 * 원격 재연결 안정화(hardening) 회귀 테스트 — 문서: tessera-app/docs/remote-reconnect-hardening.md P1-9.
 * 실제 코드에서 상수를 import해 단언하므로, 미래의 값 변경이 예산 관계를 깨면 즉시 실패한다.
 */

describe('remote timeout budget (상수 관계 고정)', () => {
  it('relay ping(10s)은 데몬 idle watchdog(60s)과 앱 read idle(75s)보다 짧아야 한다', () => {
    // relay가 ping을 10초마다 보내므로 정상 채널은 10초마다 트래픽이 있다.
    // 데몬(IDLE_MS)과 앱(tessera-app/src/lib/remote-client.ts의 READ_IDLE_MS)이
    // ping보다 느슨해야 Cloudflare 지터의 순단이 채널을 죽이지 않는다.
    expect(HEARTBEAT_MS).toBeLessThan(IDLE_MS);
    expect(HEARTBEAT_MS).toBeLessThan(75_000); // 앱 READ_IDLE_MS (tessera-app/src/lib/remote-client.ts)
  });

  it('앱 read idle(75s)은 데몬 idle watchdog(60s)보다 느슨해야 한다', () => {
    // 데몬이 먼저 포기해 스트림을 다시 여는 쪽이 데몬이고, 앱은 더 오래 기다린다 —
    // 앱이 데몬보다 빨리 끊으면 불필요한 이중 재연결 경합이 생긴다.
    expect(75_000).toBeGreaterThan(IDLE_MS);
  });

  it('유휴 회수 TTL(90s)은 relay ping 주기(10s)에 비해 충분히 길어야 한다', () => {
    // 회수 판정은 relay가 한다(데몬은 브라우저 생존을 볼 수 없다): relay ping 송신 성공이 생존 신호이고
    // ping 주기에 비해 TTL이 충분히 커야 한두 번의 송신 지연으로 정상 연결이 회수되지 않는다.
    // 0.8.40 회귀 방지: 데몬 link에 연결 TTL reaper를 다시 넣으면 조용한 정상 연결이 90초마다 죽는다.
    expect(CONNECTION_TTL_MS).toBeGreaterThanOrEqual(HEARTBEAT_MS * 5);
    expect(CONNECTION_TTL_MS).toBeGreaterThan(IDLE_MS);
  });

  it('데몬 핸드셰이크 예산(45s)은 relay의 ANSWER_MS(50s) 안에 들어야 한다', () => {
    // 계정 승인은 refresh(≤15s) + authorize(≤15s)를 핸드셰이크 45s 안에 끝낸다.
    // relay가 기다리는 ANSWER_MS가 그보다 짧으면 느린 승인 중 연결이 relay에 의해 잘린다.
    expect(HANDSHAKE_MS).toBeLessThan(ANSWER_MS);
    expect(ANSWER_MS - HANDSHAKE_MS).toBeGreaterThanOrEqual(5_000);
  });
});

describe('link idle watchdog: 무수신 스트림을 감지해 재연결한다', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function stallStream(signal?: AbortSignal): Response {
    // 절대 데이터를 내보내지도 닫지도 않는 스트림 — half-open TCP(수면·네트워크 전환) 시뮬레이션.
    // abort 시그널이 오면 스트림도 에러(undici가 fetch 시그널을 body에 묶는 것과 동일하게).
    return new Response(
      new ReadableStream({
        start(c) {
          signal?.addEventListener('abort', () => c.error(new Error('This operation was aborted')));
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );
  }

  it('IDLE_MS 동안 아무 데이터도 오지 않으면 스트림을 끊고 다시 연결을 시도한다', async () => {
    const calls: string[] = [];
    const log: string[] = [];
    const fetchMock = vi.fn((input: string | URL | Request, init?: RequestInit) => {
      calls.push(String(input));
      // 실제 undici처럼 fetch의 abort 시그널이 응답 스트림도 끊는다 — 아니면 idle abort가 read를 못 깬다
      return Promise.resolve(stallStream(init?.signal ?? undefined));
    });
    vi.stubGlobal('fetch', fetchMock);

    const link = startLink({
      relay: 'http://relay.test',
      token: 't',
      daemonKey: {} as CryptoKeyPair,
      daemonPub: 'pub',
      daemonId: 'd1',
      hub: {} as Hub,
      devices: { onRevoke: () => {} } as unknown as Devices,
      log: (l) => log.push(l),
      idleMs: 1_000, // 테스트 주입 — 실제 60s 대신 1초로
    });
    try {
      await vi.advanceTimersByTimeAsync(2_600); // 1s idle abort → catch → 1s 재시도 지연 → 두 번째 fetch
      expect(calls.length).toBeGreaterThanOrEqual(2);
      expect(calls.every((c) => c.includes('/relay/d/d1/stream'))).toBe(true);
      expect(log.some((l) => l.includes('Relay connection lost'))).toBe(true);
      expect(log.some((l) => l.includes('no data from relay'))).toBe(true);
    } finally {
      link.close();
      await vi.advanceTimersByTimeAsync(100);
    }
  });

  it('닫기 요청(close()) 후에는 재연결 루프가 돌지 않는다', async () => {
    const fetchMock = vi.fn(() => Promise.resolve(stallStream()));
    vi.stubGlobal('fetch', fetchMock);
    const link = startLink({
      relay: 'http://relay.test',
      token: 't',
      daemonKey: {} as CryptoKeyPair,
      daemonPub: 'pub',
      daemonId: 'd1',
      hub: {} as Hub,
      devices: { onRevoke: () => {} } as unknown as Devices,
      log: () => {},
      idleMs: 1_000,
    });
    await vi.advanceTimersByTimeAsync(200); // 첫 fetch 1회
    link.close();
    const after = fetchMock.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_000); // idle·재시도 주기가 지나도 추가 시도 없음
    expect(fetchMock.mock.calls.length).toBe(after);
  });
});
