import { describe, expect, it } from 'vitest';
import type { LanguageModelV4, LanguageModelV4StreamPart } from '@ai-sdk/provider';
import { isTransportError, retrySameModel } from '../src/providers/net.js';

/** A V4 model that fails `failWith` on its first `doStream`, then succeeds; counts the attempts. */
function modelOnce(calls: string[], failWith?: (n: number) => unknown): LanguageModelV4 {
  return {
    specificationVersion: 'v4',
    provider: 'mock',
    modelId: 'mock',
    supportedUrls: {},
    doGenerate: async () => { throw new Error('unused'); },
    async doStream() {
      calls.push('doStream');
      const e = failWith?.(calls.length);
      if (e) throw e;
      return { stream: new ReadableStream<LanguageModelV4StreamPart>({ start(c) { c.enqueue({ type: 'stream-start', warnings: [] }); c.close(); } }), warnings: [] };
    },
  };
}

describe('isTransportError', () => {
  it('names a dropped connection as transport, an HTTP 400 as application', () => {
    expect(isTransportError(Object.assign(new Error('fetch failed'), { cause: Object.assign(new Error('x'), { code: 'ECONNRESET' }) }))).toBe(true);
    expect(isTransportError(new Error('socket hang up'))).toBe(true);
    expect(isTransportError(new Error('read timeout of 10000ms exceeded'))).toBe(true);
    expect(isTransportError(Object.assign(new Error('Bad Request'), { statusCode: 400 }))).toBe(false);
    expect(isTransportError(new TypeError('Cannot read properties of undefined'))).toBe(false);
  });
});

describe('retrySameModel: a dropped stream is retried on the SAME model, never another', () => {
  it('retries a transport failure once and returns the second attempt', async () => {
    const calls: string[] = [];
    const retried: unknown[] = [];
    const m = retrySameModel(modelOnce(calls, (n) => (n === 1 ? new Error('fetch failed') : undefined)), 1, (e) => retried.push(e));
    const r = await m.doStream({ prompt: [] } as never);
    expect(r).toBeDefined();
    expect(calls).toEqual(['doStream', 'doStream']); // one retry
    expect(retried).toHaveLength(1);
  });

  it('does not retry an application error', async () => {
    const calls: string[] = [];
    const m = retrySameModel(modelOnce(calls, () => Object.assign(new Error('Bad Request'), { statusCode: 400 })));
    await expect(m.doStream({ prompt: [] } as never)).rejects.toThrow(/Bad Request/);
    expect(calls).toEqual(['doStream']); // surfaced, no walk
  });

  it('does not retry a user abort', async () => {
    const calls: string[] = [];
    const m = retrySameModel(modelOnce(calls, () => Object.assign(new Error('aborted'), { name: 'AbortError' })));
    await expect(m.doStream({ prompt: [] } as never)).rejects.toThrow(/aborted/);
    expect(calls).toEqual(['doStream']);
  });

  it('keeps the model id and provider (the retry stays on the same model)', () => {
    const base = modelOnce([]);
    const m = retrySameModel(base);
    expect(m.modelId).toBe(base.modelId);
    expect(m.provider).toBe(base.provider);
  });
});
