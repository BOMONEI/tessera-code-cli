import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync } from 'node:fs';
import { readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { GLOBAL_CONFIG } from '../src/config.js';

// A throwaway home: HOME_DIR/GLOBAL_CONFIG/DEVICES_FILE are computed when the daemon module loads.
const home = mkdtempSync(join(tmpdir(), 'tessera-'));
process.env.TESSERA_HOME = home;
const { parseRelayOptions, remoteSettings, saveRelay } = await import('../src/remote/daemon.js');

const token = 'a'.repeat(32);
const longToken = 'b'.repeat(64);

describe('serve --relay/--relay-token parsing', () => {
  it('accepts both options together and normalizes the URL to its origin', () => {
    expect(parseRelayOptions({ relay: 'https://relay.example.com/some/path', relayToken: longToken })).toEqual({ url: 'https://relay.example.com', token: longToken });
  });

  it('returns undefined without either option', () => {
    expect(parseRelayOptions({})).toBeUndefined();
  });

  it('rejects either option alone', () => {
    expect(() => parseRelayOptions({ relay: 'https://relay.example.com' })).toThrow('--relay and --relay-token must be used together');
    expect(() => parseRelayOptions({ relayToken: longToken })).toThrow('--relay and --relay-token must be used together');
  });

  it('rejects a token shorter than 32 characters', () => {
    expect(() => parseRelayOptions({ relay: 'https://relay.example.com', relayToken: 'short' })).toThrow('The relay token must be at least 32 characters');
  });

  it('requires HTTPS except for a relay on this computer', () => {
    expect(() => parseRelayOptions({ relay: 'http://relay.example.com', relayToken: longToken })).toThrow('"remote.relay.url" must start with https://');
    expect(parseRelayOptions({ relay: 'http://localhost:8080', relayToken: longToken })).toEqual({ url: 'http://localhost:8080', token: longToken });
    expect(parseRelayOptions({ relay: 'http://127.0.0.1:8080', relayToken: longToken })).toEqual({ url: 'http://127.0.0.1:8080', token: longToken });
  });

  it('rejects a URL that is not a URL', () => {
    expect(() => parseRelayOptions({ relay: 'not a url', relayToken: longToken })).toThrow('Invalid "remote.relay.url"');
  });
});

describe('remoteSettings "remote.roots"', () => {
  it('treats an empty "roots" like an absent one: sessions open in the serve directory', async () => {
    await writeFile(GLOBAL_CONFIG, JSON.stringify({ remote: { roots: [] } }), { mode: 0o600 });
    expect((await remoteSettings('/work')).roots).toEqual([resolve('/work')]);
    await writeFile(GLOBAL_CONFIG, JSON.stringify({ remote: {} }), { mode: 0o600 });
    expect((await remoteSettings('/work')).roots).toEqual([resolve('/work')]);
  });

  it('still rejects a "roots" that is not a list of directories', async () => {
    await writeFile(GLOBAL_CONFIG, JSON.stringify({ remote: { roots: '/work' } }), { mode: 0o600 });
    await expect(remoteSettings('/work')).rejects.toThrow('use a list of directories');
    await writeFile(GLOBAL_CONFIG, JSON.stringify({ remote: { roots: ['/work', 3] } }), { mode: 0o600 });
    await expect(remoteSettings('/work')).rejects.toThrow('use a list of directories');
  });

  it('expands ~ to the real home and resolves relative entries against the process directory', async () => {
    await writeFile(GLOBAL_CONFIG, JSON.stringify({ remote: { roots: ['~/work', 'sub'] } }), { mode: 0o600 });
    const s = await remoteSettings('/work');
    expect(s.roots).toEqual([join(homedir(), 'work'), resolve(process.cwd(), 'sub')]);
  });
});

describe('saveRelay', () => {
  it('stores the relay as "remote.relay" and remoteSettings reads it back', async () => {
    const relay = { url: 'https://relay.example.com', token };
    await saveRelay(relay);
    expect(existsSync(GLOBAL_CONFIG)).toBe(true);
    const json = JSON.parse(await readFile(GLOBAL_CONFIG, 'utf8'));
    expect(json.remote.relay).toEqual(relay);
    expect((await remoteSettings('/work')).relay).toEqual(relay);
  });

  it('keeps the other settings in config.json and replaces an older relay', async () => {
    await saveRelay({ url: 'https://old.example.com', token });
    const json = JSON.parse(await readFile(GLOBAL_CONFIG, 'utf8'));
    json.model = 'mimo-v2.6-flash';
    json.remote = { ...json.remote, port: 9000, roots: ['~/work'] };
    await writeFile(GLOBAL_CONFIG, JSON.stringify(json, null, 2) + '\n', { mode: 0o600 });
    await saveRelay({ url: 'https://relay.example.com', token: longToken });
    const saved = JSON.parse(await readFile(GLOBAL_CONFIG, 'utf8'));
    expect(saved.model).toBe('mimo-v2.6-flash');
    expect(saved.remote.port).toBe(9000);
    expect(saved.remote.roots).toEqual(['~/work']);
    expect(saved.remote.relay).toEqual({ url: 'https://relay.example.com', token: longToken });
  });
});
