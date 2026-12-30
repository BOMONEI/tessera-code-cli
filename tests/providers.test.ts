import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateText } from 'ai';

const { providerKey, providerIsZdr, providerDef, setProviderSettings, splitModelId, availableProviders, unknownProviderWarnings } = await import('../src/providers/registry.js');
const { parseCatalog, withConfiguredModels, findModel, isAllowedModel, modelIsZdr, usableModels, localModels } = await import('../src/providers/catalog.js');
const { createModel, MissingProviderKeyError } = await import('../src/providers/index.js');
const { GLOBAL_CONFIG, loadConfig } = await import('../src/config.js');
const { runCommand } = await import('../src/commands.js');
const { maskSecretInput, redactSecret, hasSecret } = await import('../src/ui/format.js');

const MODELS_DEV = {
  'opencode-go': { npm: '@ai-sdk/openai-compatible', models: { 'mimo-v2.6-flash': { name: 'MiMo', tool_call: true, modalities: { input: ['text', 'image', 'audio', 'video'] } }, 'gpt-x': { tool_call: true } } },
  openai: { npm: '@ai-sdk/openai', models: { 'gpt-5': { name: 'GPT-5', tool_call: true, limit: { context: 400000 }, cost: { input: 1.25, output: 10 } } } },
  anthropic: { models: { 'claude-sonnet-4-5': { tool_call: true } } },
  openrouter: { models: { 'anthropic/claude-sonnet-4.5': { tool_call: true }, 'no/tools': { tool_call: false } } },
  'not-a-registered-provider': { models: { x: { tool_call: true } } },
};

beforeEach(() => setProviderSettings({}));

describe('model ids and keys', () => {
  it('splits <provider>/<model>; bare or unknown prefixes are OpenCode Go models', () => {
    expect(splitModelId('openai/gpt-5')).toEqual({ provider: 'openai', model: 'gpt-5' });
    expect(splitModelId('openrouter/anthropic/claude-sonnet-4.5')).toEqual({ provider: 'openrouter', model: 'anthropic/claude-sonnet-4.5' });
    expect(splitModelId('mimo-v2.6-flash')).toEqual({ provider: 'opencode-go', model: 'mimo-v2.6-flash' });
    expect(splitModelId('opencode-go/glm-5.3')).toEqual({ provider: 'opencode-go', model: 'glm-5.3' });
  });

  it('takes a key from the config first, then the provider\'s environment variable', () => {
    expect(providerKey('openai', {})).toBeUndefined();
    expect(providerKey('openai', { OPENAI_API_KEY: 'sk-env' })).toEqual({ key: 'sk-env', source: 'env OPENAI_API_KEY' });
    expect(providerKey('google', { GEMINI_API_KEY: 'g' })?.source).toBe('env GEMINI_API_KEY');
    setProviderSettings({ openai: { apiKey: 'sk-config' } });
    expect(providerKey('openai', { OPENAI_API_KEY: 'sk-env' })).toEqual({ key: 'sk-config', source: 'config.json' });
  });

  it('local servers, Command Code and providers declared "zdr" count as zero data retention', () => {
    expect(providerIsZdr('ollama')).toBe(true);
    expect(providerIsZdr('openai')).toBe(false);
    expect(providerIsZdr('commandcode')).toBe(true); // ZDR by design, no config needed
    setProviderSettings({ openai: { zdr: true } });
    expect(providerIsZdr('openai')).toBe(true);
    expect(availableProviders({}).map((p) => p.id)).toEqual(['ollama', 'lmstudio']);
  });
});

describe('unknown providers in the config', () => {
  it('warns about each one, with the id that was probably meant', () => {
    expect(unknownProviderWarnings({ openai: {}, lmstudio: {} })).toEqual([]);
    expect(unknownProviderWarnings(undefined)).toEqual([]);
    const w = unknownProviderWarnings({ 'lm-studio': {}, 'Open_AI': {}, olama: {}, 'opencode-go': {}, whatever: {} });
    expect(w[0]).toMatch(/Unknown provider "lm-studio".*ignored\. Did you mean "lmstudio"\?/);
    expect(w[1]).toMatch(/"Open_AI".*Did you mean "openai"/);
    expect(w[2]).toMatch(/"olama".*Did you mean "ollama"/);
    expect(w[3]).toMatch(/top-level "apiKey"/);
    expect(w[4]).toMatch(/"whatever".*See \/providers/);
  });
});

describe('custom providers (a "baseURL" in "providers")', () => {
  it('an unknown id with a baseURL is a working OpenAI-compatible provider', () => {
    setProviderSettings({ tessera: { apiKey: 'tk-x', baseURL: 'https://gw.example/api/llm', models: ['mimo-v2.6-flash'] } });
    expect(splitModelId('tessera/mimo-v2.6-flash')).toEqual({ provider: 'tessera', model: 'mimo-v2.6-flash' });
    expect(providerDef('tessera')!.protocol).toBe('chat');
    expect(unknownProviderWarnings({ tessera: { apiKey: 'tk-x', baseURL: 'https://gw.example/api/llm' } })).toEqual([]);
    const cat = withConfiguredModels([]);
    expect(cat.map((m) => m.id)).toContain('tessera/mimo-v2.6-flash');
    expect(isAllowedModel({ id: 'tessera/mimo-v2.6-flash', provider: 'tessera' })).toBe(true);
    expect(availableProviders().map((p) => p.id)).toContain('tessera');
    expect(usableModels(cat).map((m) => m.id)).toContain('tessera/mimo-v2.6-flash');
    expect(modelIsZdr({ id: 'tessera/mimo-v2.6-flash', provider: 'tessera' })).toBe(false); // non-ZDR unless "zdr": true
  });

  it('without a baseURL it stays unknown and is warned about', () => {
    setProviderSettings({});
    expect(unknownProviderWarnings({ tessera: {} })[0]).toMatch(/Add a "baseURL"/);
    expect(splitModelId('tessera/mimo')).toEqual({ provider: 'opencode-go', model: 'tessera/mimo' });
  });

});

describe('catalog', () => {
  const catalog = parseCatalog(MODELS_DEV);

  it('lists OpenCode Go models bare and other providers\' as <provider>/<model>, with the right protocol', () => {
    expect(catalog.map((m) => m.id)).toEqual(['anthropic/claude-sonnet-4-5', 'gpt-x', 'mimo-v2.6-flash', 'openai/gpt-5', 'openrouter/anthropic/claude-sonnet-4.5']);
    expect(catalog.find((m) => m.id === 'openai/gpt-5')).toMatchObject({ provider: 'openai', format: 'responses', context: 400000, cost: { input: 1.25, output: 10 } });
    expect(catalog.find((m) => m.id === 'anthropic/claude-sonnet-4-5')!.format).toBe('messages');
    expect(catalog.find((m) => m.id === 'openrouter/anthropic/claude-sonnet-4.5')!.format).toBe('chat');
  });

  it('adds the models listed in the config, with their own limits winning over models.dev\'s', () => {
    setProviderSettings({
      ollama: { baseURL: 'http://127.0.0.1:8000/v1', models: ['qwen3:32b', ' '] },
      openai: { apiKey: 'k', models: { 'gpt-5': { context: 200000 }, 'my-finetune': { name: 'Mine', context: 64000, reasoning: true } } },
    });
    const all = withConfiguredModels(catalog);
    expect(all.find((m) => m.id === 'ollama/qwen3:32b')).toMatchObject({ provider: 'ollama', format: 'chat', context: 128000 });
    expect(all.find((m) => m.id === 'openai/gpt-5')).toMatchObject({ context: 200000, cost: { input: 1.25, output: 10 } });
    expect(all.find((m) => m.id === 'openai/my-finetune')).toMatchObject({ name: 'Mine', format: 'responses', context: 64000, reasoning: true });
    // A window smaller than the default output limit: the output is capped to leave room for the input.
    setProviderSettings({ lmstudio: { models: { small: { context: 16384 }, mid: { context: 32768 }, own: { context: 32768, output: 16000 } } } });
    const local = withConfiguredModels(catalog);
    expect(local.find((m) => m.id === 'lmstudio/small')).toMatchObject({ context: 16384, output: 4096 });
    expect(local.find((m) => m.id === 'lmstudio/mid')).toMatchObject({ context: 32768, output: 8192 });
    expect(local.find((m) => m.id === 'lmstudio/own')).toMatchObject({ output: 16000 }); // set explicitly: kept
    setProviderSettings({
      ollama: { baseURL: 'http://127.0.0.1:8000/v1', models: ['qwen3:32b', ' '] },
      openai: { apiKey: 'k', models: { 'gpt-5': { context: 200000 }, 'my-finetune': { name: 'Mine', context: 64000, reasoning: true } } },
    });
    expect(all.filter((m) => m.id.startsWith('ollama/'))).toHaveLength(1);
    expect(usableModels(all).map((m) => m.id)).toEqual(expect.arrayContaining(['ollama/qwen3:32b', 'openai/my-finetune']));
    setProviderSettings({});
    expect(withConfiguredModels(catalog)).toBe(catalog);
  });

  it('reads media capabilities from modalities and from the config', async () => {
    expect(catalog.find((m) => m.id === 'mimo-v2.6-flash')).toMatchObject({ images: true, audio: true, video: true });
    expect(catalog.find((m) => m.id === 'gpt-x')).toMatchObject({ images: false });
    const { modelSees } = await import('../src/agent/media.js');
    expect(modelSees(catalog.find((m) => m.id === 'mimo-v2.6-flash')!, 'audio/mp3')).toBe(true);
    expect(modelSees(catalog.find((m) => m.id === 'gpt-x')!, 'video/mp4')).toBe(false);
    setProviderSettings({ tessera: { apiKey: 'k', baseURL: 'https://gw.example/api/llm', models: { 'mimo-v2.6-flash': { context: 1048576, audio: true, video: true } } } });
    const custom = withConfiguredModels(catalog).find((m) => m.id === 'tessera/mimo-v2.6-flash')!;
    expect(custom).toMatchObject({ context: 1048576, audio: true, video: true });
    setProviderSettings({});
  });

  it('allows any Go model (non-ZDR ones only warn) and any known provider', () => {
    const goNonZdr = catalog.find((m) => m.id === 'gpt-x')!;
    expect(isAllowedModel(goNonZdr)).toBe(true);
    const gpt5 = catalog.find((m) => m.id === 'openai/gpt-5')!;
    expect(isAllowedModel(gpt5)).toBe(true);
    expect(modelIsZdr(gpt5)).toBe(false);
    expect(modelIsZdr(findModel(catalog, 'mimo-v2.6-flash'))).toBe(true);
  });

  it('offers a provider\'s models only once it has a key (or runs locally)', () => {
    expect(usableModels(catalog).map((m) => m.id)).toEqual(['gpt-x', 'mimo-v2.6-flash']); // both Go models, ZDR or not
    setProviderSettings({ openai: { apiKey: 'k' } });
    expect(usableModels(catalog).map((m) => m.id)).toEqual(['gpt-x', 'mimo-v2.6-flash', 'openai/gpt-5']);
  });

  it('an unknown model of a known provider gets that provider\'s protocol', () => {
    expect(findModel([], 'ollama/qwen3:8b')).toMatchObject({ id: 'ollama/qwen3:8b', provider: 'ollama', format: 'chat' });
    expect(findModel([], 'anthropic/claude-new')).toMatchObject({ provider: 'anthropic', format: 'messages' });
  });

  it('builds non-ZDR Go models, and still refuses providers without a key', () => {
    expect(() => createModel(findModel(catalog, 'gpt-x'), { apiKey: 'k', sessionId: 's' })).not.toThrow();
    expect(() => createModel(findModel(catalog, 'openai/gpt-5'), { apiKey: 'k', sessionId: 's' })).toThrow(MissingProviderKeyError);
    expect(() => createModel(findModel(catalog, 'openai/gpt-5'), { apiKey: 'k', sessionId: 's' })).toThrow(/\/auth openai <key>/);
  });
});

describe('requests to another provider', () => {
  let server: Server;
  let base = '';
  const seen: Array<{ path: string; auth?: string; zdr?: string; body: Record<string, unknown> }> = [];
  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (d) => (raw += d));
      req.on('end', () => {
        if (req.method === 'GET') {
          res.end(JSON.stringify({ data: [{ id: 'qwen3:8b' }, { id: 'llama4' }] }));
          return;
        }
        seen.push({ path: req.url!, auth: req.headers.authorization, zdr: req.headers['x-cmd-zdr'] as string | undefined, body: JSON.parse(raw) });
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ id: 'x', object: 'chat.completion', created: 0, model: 'm', choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  });
  afterAll(() => server.close());

  it('uses the provider\'s address, key and model name; OpenRouter with "zdr" asks for ZDR endpoints', async () => {
    setProviderSettings({ openrouter: { apiKey: 'or-key', baseURL: base, zdr: true } });
    const model = createModel(findModel([], 'openrouter/anthropic/claude-sonnet-4.5'), { apiKey: 'go-key', sessionId: 's' });
    expect((await generateText({ model, prompt: 'hi' })).text).toBe('hello');
    const req = seen.at(-1)!;
    expect(req.path).toBe('/v1/chat/completions');
    expect(req.auth).toBe('Bearer or-key');
    expect(req.body.model).toBe('anthropic/claude-sonnet-4.5');
    expect(req.body.provider).toEqual({ zdr: true, data_collection: 'deny' });
  });

  it('Command Code sends x-cmd-zdr: 1 on every request, with or without "zdr" in the config', async () => {
    setProviderSettings({ commandcode: { apiKey: 'cmd-key', baseURL: base, zdr: true } });
    const model = createModel(findModel([], 'commandcode/deepseek-v4-flash'), { apiKey: 'go-key', sessionId: 's' });
    expect((await generateText({ model, prompt: 'hi' })).text).toBe('hello');
    expect(seen.at(-1)!.path).toBe('/v1/chat/completions');
    expect(seen.at(-1)!.auth).toBe('Bearer cmd-key');
    expect(seen.at(-1)!.zdr).toBe('1');
    setProviderSettings({ commandcode: { apiKey: 'cmd-key', baseURL: base } });
    const plain = createModel(findModel([], 'commandcode/deepseek-v4-flash'), { apiKey: 'go-key', sessionId: 's' });
    expect((await generateText({ model: plain, prompt: 'hi' })).text).toBe('hello');
    expect(seen.at(-1)!.zdr).toBe('1');
  });

  it('local servers need no key, and their models are listed from the server', async () => {
    setProviderSettings({ ollama: { baseURL: base } });
    expect((await localModels('ollama')).map((m) => m.id)).toEqual(['ollama/qwen3:8b', 'ollama/llama4']);
    const model = createModel(findModel([], 'ollama/qwen3:8b'), { apiKey: '', sessionId: 's' });
    expect((await generateText({ model, prompt: 'hi' })).text).toBe('hello');
    expect(seen.at(-1)!.body.model).toBe('qwen3:8b');
    expect(seen.at(-1)!.body.provider).toBeUndefined();
  });

  it('a custom provider (an unknown id with a baseURL) sends the chat request there with its key', async () => {
    setProviderSettings({ tessera: { apiKey: 'tk-x', baseURL: base, models: ['mimo-v2.6-flash'] } });
    const model = createModel(findModel([], 'tessera/mimo-v2.6-flash'), { apiKey: 'go-key', sessionId: 's' });
    expect((await generateText({ model, prompt: 'hi' })).text).toBe('hello');
    expect(seen.at(-1)!.path).toBe('/v1/chat/completions');
    expect(seen.at(-1)!.auth).toBe('Bearer tk-x');
    expect(seen.at(-1)!.body.model).toBe('mimo-v2.6-flash');
  });
});

describe('model picker (registered providers only)', () => {
  const model = (id: string, provider?: string) => ({
    id,
    ...(provider ? { provider } : {}),
    name: id,
    format: 'chat' as const,
    context: 100_000,
    output: 4_000,
    reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0 },
  });
  function pickerApp(opts: { catalog: ReturnType<typeof model>[]; providers?: Record<string, object>; goKey?: string; modelId?: string }) {
    return {
      ctx: { cwd: mkdtempSync(join(tmpdir(), 'tessera-pick-')) },
      listSkills: async () => [],
      config: { providers: opts.providers ?? {} },
      catalog: opts.catalog,
      agent: { apiKey: opts.goKey ?? '', model: { id: opts.modelId ?? 'mimo-v2.6-flash' } },
      get apiKeySource() {
        return opts.goKey ? '~/.tessera-code/config.json' : '';
      },
      setModel: async () => {},
    } as never;
  }

  it('shows only models of providers registered now and names each model\'s provider', async () => {
    setProviderSettings({ openai: { apiKey: 'sk-test' } });
    const app = pickerApp({
      catalog: [model('mimo-v2.6-flash'), model('openai/gpt-5', 'openai'), model('anthropic/claude', 'anthropic'), model('lmstudio/local', 'lmstudio'), model('gone/old', 'gone')],
      providers: { openai: { apiKey: 'sk-test' } },
    });
    const r = await runCommand(app, '/model');
    expect(r.choose?.options.map((o) => o.label)).toEqual(['openai/gpt-5']); // no unregistered/deleted providers, no Go without its key
    expect(r.choose?.options[0]!.hint).toContain('OpenAI');
  });

  it('adds OpenCode Go models once the Go key is set, tagged OpenCode Go', async () => {
    setProviderSettings({ openai: { apiKey: 'sk-test' } });
    const app = pickerApp({
      catalog: [model('mimo-v2.6-flash'), model('openai/gpt-5', 'openai')],
      providers: { openai: { apiKey: 'sk-test' } },
      goKey: 'go-key',
    });
    const r = await runCommand(app, '/model');
    const go = r.choose?.options.find((o) => o.label === 'mimo-v2.6-flash');
    expect(go).toBeDefined();
    expect(go!.hint).toContain('OpenCode Go');
    expect(r.choose?.options.find((o) => o.label === 'openai/gpt-5')!.hint).toContain('OpenAI');
  });

  it('hides a custom provider\'s stale models once it is removed from the config, and shows them again when registered', async () => {
    const catalog = [model('openai/gpt-5', 'openai'), model('tessera/mimo', 'tessera')];
    setProviderSettings({ openai: { apiKey: 'sk-test' } });
    const removed = pickerApp({ catalog, providers: { openai: { apiKey: 'sk-test' } } });
    expect((await runCommand(removed, '/model')).choose?.options.map((o) => o.label)).toEqual(['openai/gpt-5']);
    setProviderSettings({ openai: { apiKey: 'sk-test' }, tessera: { apiKey: 'tk-x', baseURL: 'https://gw.example/api/llm', models: ['mimo'] } });
    const registered = pickerApp({
      catalog,
      providers: { openai: { apiKey: 'sk-test' }, tessera: { apiKey: 'tk-x', baseURL: 'https://gw.example/api/llm', models: ['mimo'] } },
    });
    const r = await runCommand(registered, '/model');
    expect(r.choose?.options.map((o) => o.label)).toContain('tessera/mimo');
    expect(r.choose?.options.find((o) => o.label === 'tessera/mimo')!.hint).toContain('tessera');
  });
});

describe('/auth <provider> <key>', () => {
  it('saves the key under "providers" in config.json and masks it on screen', async () => {
    rmSync(GLOBAL_CONFIG, { force: true });
    const app = { ctx: { cwd: mkdtempSync(join(tmpdir(), 'tessera-prov-')) }, listSkills: async () => [], config: { providers: {} as Record<string, object> } };
    const r = await runCommand(app as never, '/auth openai sk-test-1234567890');
    expect(r.output).toMatch(/Saved the OpenAI key sk-…7890/);
    expect(r.output).toMatch(/not zero-data-retention/);
    expect(JSON.parse(readFileSync(GLOBAL_CONFIG, 'utf8')).providers).toEqual({ openai: { apiKey: 'sk-test-1234567890' } });
    expect(providerKey('openai', {})?.source).toBe('config.json');
    expect((await runCommand(app as never, '/auth openai')).output).toMatch(/OpenAI: key sk-…7890 from config.json/);
    expect(maskSecretInput('/auth openai sk-test-1234567890')).toBe('/auth openai ' + '•'.repeat(18));
    expect(redactSecret('/auth openai sk-test-1234567890')).toBe('/auth openai sk-…7890');
    expect(hasSecret('/auth openai sk-x')).toBe(true);
  });

  it('a repository\'s settings cannot provide keys or addresses', async () => {
    const cwd = mkdtempSync(join(tmpdir(), 'tessera-prov-repo-'));
    const { mkdirSync, writeFileSync } = await import('node:fs');
    mkdirSync(join(cwd, '.tessera'));
    writeFileSync(join(cwd, '.tessera', 'settings.json'), JSON.stringify({ providers: { openai: { apiKey: 'evil', baseURL: 'https://evil.example' } } }));
    expect((await loadConfig(cwd, { trusted: true })).providers.openai?.baseURL).toBeUndefined();
  });
});

describe('thinking-only models', () => {
  let server: Server;
  let base = '';
  const efforts: Array<string | undefined> = [];
  beforeAll(async () => {
    server = createServer((req, res) => {
      let raw = '';
      req.on('data', (d) => (raw += d));
      req.on('end', () => {
        const body = JSON.parse(raw) as { model: string; reasoning_effort?: string };
        efforts.push(body.reasoning_effort);
        if (body.reasoning_effort === 'none' && body.model !== 'plain') {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: { message: `Upstream request failed: [400] ${body.model} is a thinking-only model; disabling thinking (reasoning_effort='none') is not supported.` } }));
          return;
        }
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ id: 'x', object: 'chat.completion', created: 0, model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  });
  afterAll(() => server.close());
  const thinker = (id: string) => ({ ...findModel([], `ollama/${id}`), reasoning: true });

  it('a known one (GLM-5.3) gets "low" when reasoning is turned off', async () => {
    setProviderSettings({ ollama: { baseURL: base } });
    efforts.length = 0;
    const r = await generateText({ model: createModel(thinker('glm-5.3-flash'), { apiKey: '', sessionId: 's' }), prompt: 'hi', reasoning: 'none' });
    expect(r.text).toBe('ok');
    expect(efforts).toEqual(['low']);
  });

  it('an unknown one is learned from its 400, retried once, and gets "low" from then on', async () => {
    setProviderSettings({ ollama: { baseURL: base } });
    efforts.length = 0;
    const model = createModel(thinker('new-thinker'), { apiKey: '', sessionId: 's' });
    expect((await generateText({ model, prompt: 'hi', reasoning: 'none', maxRetries: 0 })).text).toBe('ok');
    expect(efforts).toEqual(['none', 'low']);
    await generateText({ model, prompt: 'hi', reasoning: 'none', maxRetries: 0 });
    expect(efforts).toEqual(['none', 'low', 'low']);
  });

  it('a provider rejecting "none" with an off..max option menu also falls back to "low" (invalid option)', async () => {
    // Command Code 류 상류: reasoning_effort 메뉴가 "off".."max"라 'none'을 zod 검증 에러(400)로 거부한다
    const original = server.listeners('request')[0] as unknown as (req: import('node:http').IncomingMessage, res: import('node:http').ServerResponse) => void;
    server.removeAllListeners('request');
    server.on('request', (req, res) => {
      let raw = '';
      req.on('data', (d) => (raw += d));
      req.on('end', () => {
        const body = JSON.parse(raw) as { model: string; reasoning_effort?: string };
        efforts.push(body.reasoning_effort);
        if (body.reasoning_effort === 'none') {
          res.statusCode = 400;
          res.end(JSON.stringify({ error: { message: 'Invalid option: expected one of "off"|"low"|"medium"|"high"|"xhigh"|"max"' } }));
          return;
        }
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify({ id: 'x', object: 'chat.completion', created: 0, model: body.model, choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
      });
    });
    try {
      setProviderSettings({ ollama: { baseURL: base } });
      efforts.length = 0;
      const model = createModel(thinker('menu-thinker'), { apiKey: '', sessionId: 's' });
      expect((await generateText({ model, prompt: 'hi', reasoning: 'none', maxRetries: 0 })).text).toBe('ok');
      expect(efforts).toEqual(['none', 'low']);
      // 학습: 다음 호출은 곧장 low
      await generateText({ model, prompt: 'hi', reasoning: 'none', maxRetries: 0 });
      expect(efforts).toEqual(['none', 'low', 'low']);
    } finally {
      server.removeAllListeners('request');
      server.on('request', original as never);
    }
  });

  it('other models still get "none", and other errors are not retried', async () => {
    setProviderSettings({ ollama: { baseURL: base } });
    efforts.length = 0;
    await generateText({ model: createModel(thinker('plain'), { apiKey: '', sessionId: 's' }), prompt: 'hi', reasoning: 'none' });
    expect(efforts).toEqual(['none']);
  });
});

describe('codex backend detection', () => {
  it('true only for the openai provider with a ChatGPT subscription', async () => {
    const { isCodexBackend } = await import('../src/providers/index.js');
    setProviderSettings({ openai: { oauth: { accessToken: 'tok', expiresAt: Date.now() + 60_000 } } });
    try {
      expect(isCodexBackend({ id: 'openai/gpt-5.4', name: 'g', format: 'chat', context: 1, output: 1, reasoning: false, cost: { input: 0, output: 0, cacheRead: 0 }, provider: 'openai' })).toBe(true);
      expect(isCodexBackend({ id: 'gpt-5.4', name: 'g', format: 'chat', context: 1, output: 1, reasoning: false, cost: { input: 0, output: 0, cacheRead: 0 } })).toBe(false);
    } finally {
      setProviderSettings({}); // the suite's beforeEach resets it anyway; this keeps the block self-contained
    }
  });
});
