/**
 * TUI 프로세스의 로컬 제어 서버: serve 데몬이 이 TUI의 라이브 세션을 병합·중계할 수 있게 한다.
 *
 * - unix socket `~/.tessera-code/live/<pid>.sock` (0600) — JSONL 프로토콜:
 *     요청 {id, method, path, body} → 응답 {id, status, body | error}
 *     이벤트 구독 GET /api/sessions/:id/events → 계속 {id, seq, event} 라인 push (cancel로 정지)
 * - 발견용 레지스트리 `~/.tessera-code/live/<pid>.json` {pid, socket, cwd, sessionId, title, model,
 *   startedAt, heartbeat} — 5초마다 갱신, 20초 넘으면 데몬이 만료 취급(파일도 지움).
 * - 단일 소유자 원칙: TUI 세션의 에이전트 루프 소유자는 TUI 프로세스 하나. 이 서버는 지시를 넣고/
 *   승인하고/보는 클라이언트일 뿐이다. 이벤트는 app의 passive 리스너로 TUI 턴과 원격 턴 모두 수집.
 */
import { connect as netConnect, createServer, type Socket } from 'node:net';
import { mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { App } from '../app.js';
import type { AgentEvent } from '../agent/agent.js';
import type { PermissionRequest } from '../permissions.js';
import type { Decision } from './protocol.js';

export interface LiveEntry {
  pid: number;
  socket: string;
  cwd: string;
  sessionId: string;
  title: string;
  model: string;
  busy: boolean;
  startedAt: string;
  heartbeat: string;
}

const LIVE_DIR = () => path.join(homedir(), '.tessera-code', 'live');
const HEARTBEAT_MS = 5_000;
const STALE_MS = 20_000;
const RING_MAX = 2_000;

/** TUI 권한 프롬프트의 원격 브리지: 구독자가 있으면 앱에서도 승인할 수 있다(TUI 프롬프트와 레이스, 먼저 답한 쪽이 이긴다). */
export const livePermission: {
  ask?: (req: PermissionRequest) => { promise: Promise<Decision>; id: string } | undefined;
  cancel?: (id: string) => void;
} = {};

type Sequenced = { seq: number; event: Record<string, unknown> };

/** TUI 쪽: 제어 소켓 + 레지스트리 시작. createApp 성공 후 호출한다. */
export function startLiveControl(app: App): void {
  const dir = LIVE_DIR();
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    return; // 레지스트리 디렉터리 생성 실패: 기능 끔(본 기능은 부가)
  }
  const socketPath = path.join(dir, `${process.pid}.sock`);
  try {
    rmSync(socketPath, { force: true }); // 이전 프로세스 잔여 파일
  } catch {
    /* ignore */
  }

  // 이벤트 링 버퍼 + 구독자 (TUI 턴과 원격 주도 턴 모두 passive로 흘러온다)
  let seq = 0;
  const ring: Sequenced[] = [];
  const subscribers = new Set<Socket>();
  /** 구독 중인 (socket → 구독 요청 id) — cancel 식별용 */
  const streaming = new Map<Socket, string>();
  app.onPassiveEvents?.((ev: AgentEvent) => {
    const item: Sequenced = { seq: ++seq, event: ev as unknown as Record<string, unknown> };
    ring.push(item);
    if (ring.length > RING_MAX) ring.splice(0, ring.length - RING_MAX);
    const line = JSON.stringify({ id: 'ev', seq: item.seq, event: item.event }) + '\n';
    for (const s of [...subscribers]) {
      if (s.destroyed) {
        subscribers.delete(s);
        continue;
      }
      s.write(line);
    }
  });

  // 권한 브리지: 요청 이벤트를 ring+구독자로 흘리고, 소켓의 permission 응답으로 확정한다.
  const pendingPermission = new Map<string, (d: Decision) => void>();
  livePermission.ask = (req: PermissionRequest): { promise: Promise<Decision>; id: string } | undefined => {
    if (subscribers.size === 0) return undefined; // 원격 구독자 없음: TUI 프롬프트만
    const id = randomUUID();
    const item: Sequenced = {
      seq: ++seq,
      event: { kind: 'permission', id, title: req.title, detail: req.detail, tool: req.tool, rememberable: !req.sensitive } as unknown as Record<string, unknown>,
    };
    ring.push(item);
    if (ring.length > RING_MAX) ring.splice(0, ring.length - RING_MAX);
    const line = JSON.stringify({ id: 'ev', seq: item.seq, event: item.event }) + '\n';
    for (const s of [...subscribers]) if (!s.destroyed) s.write(line); else subscribers.delete(s);
    const promise = new Promise<Decision>((resolve) => {
      pendingPermission.set(id, resolve);
    });
    return { promise, id };
  };
  livePermission.cancel = (id: string): void => {
    const resolve = pendingPermission.get(id);
    if (resolve) {
      pendingPermission.delete(id);
      const item: Sequenced = { seq: ++seq, event: { kind: 'permission-done', id, decision: 'deny' } as unknown as Record<string, unknown> };
      ring.push(item);
      const line = JSON.stringify({ id: 'ev', seq: item.seq, event: item.event }) + '\n';
      for (const s of [...subscribers]) if (!s.destroyed) s.write(line); else subscribers.delete(s);
    }
  };

  const server = createServer((socket) => {
    let buf = '';
    socket.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      for (;;) {
        const i = buf.indexOf('\n');
        if (i < 0) return;
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        void handleLine(socket, line);
      }
    });

    const handleLine = async (s: Socket, line: string): Promise<void> => {
      let req: { id?: string; method?: string; path?: string; body?: Record<string, unknown>; cancel?: boolean };
      try {
        req = JSON.parse(line);
      } catch {
        return;
      }
      const id = String(req.id ?? '');
      if (req.cancel) {
        if (streaming.get(s) === req.id) {
          subscribers.delete(s);
          streaming.delete(s);
        }
        return;
      }
      try {
        const body = await route(req.method ?? '', req.path ?? '/', req.body ?? {}, s, id);
        if (body === 'streaming') return; // 구독 시작: 이후 이벤트는 push로 간다
        s.write(JSON.stringify({ id, status: 200, body }) + '\n');
      } catch (e) {
        const status = (e as { status?: number }).status ?? 400;
        s.write(JSON.stringify({ id, status, error: (e as Error).message }) + '\n');
      }
    };

    socket.on('close', () => subscribers.delete(socket));
    socket.on('error', () => subscribers.delete(socket));
  });

  server.listen(socketPath);
  server.unref();

  // 원격 큐: TUI 턴 실행 중에 온 지시는 끝나고 순차 실행
  const queue: string[] = [];
  const drain = (): void => {
    if (app.isBusy?.() || queue.length === 0) return;
    const next = queue.shift()!;
    void app
      .turn(next, undefined, undefined, () => {})
      .catch(() => {})
      .finally(() => setImmediate(drain));
  };
  app.onPassiveEvents?.((ev) => {
    if ((ev as { type?: string }).type === 'turn-finish') setImmediate(drain);
  });

  const heartbeat = (): void => {
    const entry: LiveEntry = {
      pid: process.pid,
      socket: socketPath,
      cwd: app.ctx.cwd,
      sessionId: app.agent.sessionId,
      title: app.title ?? '',
      model: app.agent.model.id,
      busy: Boolean(app.isBusy?.()),
      startedAt: startedAt,
      heartbeat: new Date().toISOString(),
    };
    try {
      writeFileSync(path.join(dir, `${process.pid}.json`), JSON.stringify(entry), { mode: 0o600 });
      // 남의 만료 파일 청소 (부담 없게 가끔)
      if (Math.random() < 0.1) sweepStale(dir);
    } catch {
      /* ignore */
    }
  };
  const startedAt = new Date().toISOString();
  heartbeat();
  const timer = setInterval(heartbeat, HEARTBEAT_MS);
  timer.unref();
  process.once('exit', () => {
    clearInterval(timer);
    try {
      rmSync(socketPath, { force: true });
      rmSync(path.join(dir, `${process.pid}.json`), { force: true });
    } catch {
      /* ignore */
    }
  });

  async function route(method: string, rawPath: string, body: Record<string, unknown>, s: Socket, reqId: string): Promise<unknown> {
    const url = new URL(rawPath, 'http://x');
    const p = url.pathname;
    if (method === 'GET' && p === '/api/sessions') {
      return {
        open: [
          {
            id: app.agent.sessionId,
            session: app.agent.sessionId,
            cwd: app.ctx.cwd,
            title: app.title ?? '',
            model: app.agent.model.id,
            busy: Boolean(app.isBusy?.()),
            source: 'tui',
          },
        ],
        roots: [app.ctx.cwd],
      };
    }
    if (method === 'GET' && /^\/api\/sessions\/[\w-]+\/events$/.test(p)) {
      // 구독: 이전 대화 합성(after=0일 때) → ring replay → live push
      const after = Number(url.searchParams.get('after') ?? 0) || 0;
      subscribers.add(s);
      streaming.set(s, reqId);
      // 구독 시작: 현재 상태 → 이전 대화 합성(after=0) → ring replay → live push
      s.write(
        JSON.stringify({
          id: reqId,
          seq: 0,
          event: {
            kind: 'state',
            state: {
              id: app.agent.sessionId,
              session: app.agent.sessionId,
              cwd: app.ctx.cwd,
              title: app.title ?? undefined,
              model: app.agent.model.id,
              busy: app.isBusy?.() ? 'turn' : undefined,
              source: 'tui',
              mode: 'default',
              queued: 0,
            },
          },
        }) + '\n',
      );
      if (after === 0) {
        for (const item of synthHistory(app))
          s.write(JSON.stringify({ id: reqId, seq: item.seq, event: item.event }) + '\n');
      }
      for (const item of ring) {
        if (item.seq > after) s.write(JSON.stringify({ id: reqId, seq: item.seq, event: item.event }) + '\n');
      }
      return 'streaming';
    }
    if (method === 'POST' && /^\/api\/sessions\/[\w-]+\/permission$/.test(p)) {
      const id = String(body.id ?? '');
      const decision = String(body.decision ?? '') as Decision;
      const resolve = pendingPermission.get(id);
      if (!resolve) return { ok: false };
      pendingPermission.delete(id);
      resolve(decision);
      const item: Sequenced = { seq: ++seq, event: { kind: 'permission-done', id, decision } as unknown as Record<string, unknown> };
      ring.push(item);
      const line = JSON.stringify({ id: 'ev', seq: item.seq, event: item.event }) + '\n';
      for (const s of [...subscribers]) if (!s.destroyed) s.write(line); else subscribers.delete(s);
      return { ok: true };
    }
    if (method === 'POST' && /^\/api\/sessions\/[\w-]+\/compact$/.test(p)) {
      // 원격 Compact: TUI의 /compact 슬래시 커맨드와 같은 경로(요약 + store sync + 결과 줄)를 실행한다.
      // (이전에는 TUI 세션에 compact가 없어 앱의 Compact 버튼이 400으로 실패했다 — 원격 세션은 TUI 세션이다.)
      const id = p.split('/')[3] ?? '';
      if (String(app.agent.sessionId) !== id) throw { status: 404, message: 'No such TUI session' } as { status: number; message: string };
      const { runCommand } = await import('../commands.js');
      const r = await runCommand(app, '/compact');
      return { output: r?.output ?? '' };
    }
    const m = /^\/api\/sessions\/([\w-]+)\/(send|interrupt)$/.exec(p);
    if (!m) throw { status: 404, message: 'Not found' } as { status: number; message: string };
    if (String(app.agent.sessionId) !== m[1]) throw { status: 404, message: 'No such TUI session' } as { status: number; message: string };
    if (method === 'POST' && m[2] === 'interrupt') {
      app.interruptTurn?.();
      return {};
    }
    if (method === 'POST' && m[2] === 'send') {
      const text = typeof body.text === 'string' ? body.text : '';
      if (!text.trim()) throw { status: 400, message: 'text is required' } as { status: number; message: string };
      if (app.isBusy?.()) {
        if (queue.length >= 8) throw { status: 429, message: 'too many queued prompts' } as { status: number; message: string };
        queue.push(text);
        return { queued: true };
      }
      void app
        .turn(text, undefined, undefined, () => {})
        .catch(() => {});
      return {};
    }
    throw { status: 405, message: 'Method not allowed' } as { status: number; message: string };
  }
}

/** 이전 대화 합성: agent.messages를 RemoteEvent로 변환 — 구독 직후 replay용 (seq는 음수, 라이브 seq와 충돌 없음) */
function synthHistory(app: App): Sequenced[] {
  const out: Sequenced[] = [];
  let n = 0;
  const push = (event: Record<string, unknown>): void => {
    out.push({ seq: --n, event });
  };
  const textOf = (v: unknown): string => {
    if (typeof v === 'string') return v;
    if (v && typeof v === 'object') {
      const o = v as { type?: string; value?: unknown };
      if (o.type === 'text') return String(o.value ?? '');
      return JSON.stringify(v);
    }
    return String(v ?? '');
  };
  for (const m of app.agent.messages) {
    const role = (m as { role?: string }).role;
    const content = (m as { content?: unknown }).content;
    if (role === 'user') {
      push({ kind: 'user', text: typeof content === 'string' ? content : JSON.stringify(content) });
    } else if (role === 'assistant' && Array.isArray(content)) {
      for (const part of content as Array<{ type?: string; text?: string; toolName?: string; toolCallId?: string; input?: unknown }>) {
        if (part.type === 'reasoning' && part.text) push({ kind: 'reasoning', text: part.text });
        else if (part.type === 'text' && part.text) push({ kind: 'text', text: part.text });
        else if (part.type === 'tool-call')
          push({ kind: 'tool', id: part.toolCallId ?? '', label: `${part.toolName ?? 'tool'}(${summarize(part.input)})` });
      }
    } else if (role === 'tool' && Array.isArray(content)) {
      for (const part of content as Array<{ type?: string; toolCallId?: string; toolName?: string; output?: unknown }>) {
        if (part.type === 'tool-result')
          push({ kind: 'tool-result', id: part.toolCallId ?? '', label: `${part.toolName ?? 'tool'}`, output: textOf(part.output), isError: false });
      }
    }
  }
  return out;
}

function summarize(input: unknown): string {
  if (!input || typeof input !== 'object') return '';
  const s = JSON.stringify(input);
  return s.length > 60 ? s.slice(0, 60) + '…' : s;
}

/** 데몬 쪽: 살아 있는 TUI 레지스트리 항목 (만료분은 파일까지 지운다) */
export function readLiveRegistry(): LiveEntry[] {
  const dir = LIVE_DIR();
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: LiveEntry[] = [];
  const now = Date.now();
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    const file = path.join(dir, name);
    try {
      const entry = JSON.parse(readFileSync(file, 'utf8')) as LiveEntry;
      if (now - new Date(entry.heartbeat).getTime() > STALE_MS) {
        rmSync(file, { force: true });
        rmSync(path.join(dir, `${entry.pid}.sock`), { force: true });
        continue;
      }
      out.push(entry);
    } catch {
      try {
        if (now - statSync(file).mtimeMs > STALE_MS) rmSync(file, { force: true });
      } catch {
        /* gone */
      }
    }
  }
  return out;
}

function sweepStale(dir: string): void {
  const now = Date.now();
  try {
    for (const name of readdirSync(dir)) {
      const file = path.join(dir, name);
      try {
        if (now - statSync(file).mtimeMs > STALE_MS) rmSync(file, { force: true });
      } catch {
        /* gone */
      }
    }
  } catch {
    /* ignore */
  }
}

/** 데몬 쪽: TUI 소켓 1회성 요청 (JSONL) */
export async function tuiRequest(entry: LiveEntry, method: string, apiPath: string, body?: Record<string, unknown>): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const sock = netConnect(entry.socket);
    let buf = '';
    const timer = setTimeout(() => {
      sock.destroy();
      reject(new Error('TUI control timeout'));
    }, 30_000);
    sock.on('connect', () => {
      sock.write(JSON.stringify({ id: 'q1', method, path: apiPath, body: body ?? {} }) + '\n');
    });
    sock.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      let i = buf.indexOf('\n');
      while (i >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (line.trim()) {
          clearTimeout(timer);
          sock.destroy();
          try {
            const msg = JSON.parse(line) as { status?: number; body?: Record<string, unknown>; error?: string };
            if (msg.status === 200) resolve(msg.body ?? {});
            else reject(Object.assign(new Error(msg.error ?? 'request failed'), { status: msg.status ?? 500 }));
          } catch (e) {
            reject(e);
          }
          return;
        }
        i = buf.indexOf('\n');
      }
    });
    sock.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

/** 데몬 쪽: TUI 이벤트 구독 (persistent). 반환: {stop, events: async iterator는 아님 — 콜백} */
export function tuiSubscribe(
  entry: LiveEntry,
  sessionId: string,
  after: number,
  onEvent: (seq: number, event: Record<string, unknown>) => void,
  onEnd?: (err?: Error) => void,
): () => void {
  const sock = netConnect(entry.socket);
  let buf = '';
  let closed = false;
  const finish = (err?: Error): void => {
    if (closed) return;
    closed = true;
    sock.destroy();
    onEnd?.(err);
  };
  sock.on('connect', () => {
    sock.write(JSON.stringify({ id: 's1', method: 'GET', path: `/api/sessions/${sessionId}/events`, body: {}, after }) + '\n');
  });
  sock.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    for (;;) {
      const i = buf.indexOf('\n');
      if (i < 0) break;
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (!line.trim()) continue;
      try {
        const msg = JSON.parse(line) as { id?: string; status?: number; error?: string; seq?: number; event?: Record<string, unknown> };
        if (msg.status !== undefined) {
          // 구독 요청의 에러 응답
          if (msg.status !== 200) finish(new Error(msg.error ?? 'subscribe failed'));
          continue;
        }
        if (typeof msg.seq === 'number') onEvent(msg.seq, msg.event ?? {});
      } catch {
        /* skip bad line */
      }
    }
  });
  sock.on('error', (e) => finish(e));
  sock.on('close', () => finish());
  return () => {
    if (!closed) {
      try {
        sock.write(JSON.stringify({ id: 's1', cancel: true }) + '\n');
      } catch {
        /* ignore */
      }
      finish();
    }
  };
}
