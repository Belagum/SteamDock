import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  fetchAsset, parseRelease, shouldNotify, UpdateIntegrityError, verifyInstaller, writeVerifiedAsset,
} from '../src/main/update-release';
import { registerUpdates } from '../src/main/updates';
import { app, dialog, handlers } from './fixtures/electron';
import type { UpdateState } from '../src/shared/updates';

const body = 'a SteamDock release artifact';
const digest = createHash('sha256').update(body).digest('hex');
const asset = (name: string) => ({
  name, state: 'uploaded', size: Buffer.byteLength(body), digest: `sha256:${digest}`,
  browser_download_url: 'https://other.invalid/example.exe',
});
const raw = {
  tag_name: 'v1.10.0', body: '## Changes\n- Update',
  assets: [
    asset('SteamDock-Setup-1.10.0.exe'),
    asset('SteamDock-Portable-1.10.0.exe'),
    asset('SteamDock-1.10.0-win-x64.zip'),
    asset('SteamDock-1.10.0-linux-x86_64.AppImage'),
    asset('SteamDock-1.10.0-linux-amd64.deb'),
    asset('SteamDock-1.10.0-linux-x64.tar.gz'),
    asset('SteamDock-1.10.0-mac-arm64.dmg'),
    asset('SteamDock-1.10.0-mac-x64.dmg'),
  ],
};
const installed = { platform: 'win32', arch: 'x64', variant: 'installed' } as const;

test('offers only a newer stable release with the matching build and trusted download URL', () => {
  const parsed = parseRelease(raw, '1.9.9', installed)!;
  assert.equal(parsed.release.version, '1.10.0');
  assert.equal(parsed.release.notes, raw.body);
  assert.deepEqual(parsed.release.packages.map((file) => file.name), ['SteamDock-Setup-1.10.0.exe']);
  assert.equal(parsed.assets[0].installable, true);
  assert.equal(parsed.assets[0].url, 'https://github.com/Belagum/SteamDock/releases/download/v1.10.0/SteamDock-Setup-1.10.0.exe');
  assert.ok(parseRelease(raw, '1.10.0-beta.1', installed));
  assert.equal(parseRelease(raw, '1.10.0', installed), null);
  assert.equal(parseRelease(raw, '1.11.0', installed), null);
  assert.equal(parseRelease({ ...raw, prerelease: true }, '1.9.9', installed), null);
  assert.equal(parseRelease({ ...raw, draft: true }, '1.9.9', installed), null);
  assert.equal(parseRelease({ ...raw, tag_name: 'nightly' }, '1.9.9', installed), null);

  const targetPackages = (target: Parameters<typeof parseRelease>[2]) =>
    parseRelease(raw, '1.0.0', target)?.release.packages;
  assert.deepEqual(targetPackages({ platform: 'win32', arch: 'x64', variant: 'portable' })?.map((file) => [file.name, file.installable]),
    [['SteamDock-Portable-1.10.0.exe', false]]);
  assert.equal(targetPackages({ platform: 'win32', arch: 'x64' })?.[0].name, 'SteamDock-1.10.0-win-x64.zip');
  assert.equal(targetPackages({ platform: 'linux', arch: 'x64', variant: 'appimage' })?.[0].name, 'SteamDock-1.10.0-linux-x86_64.AppImage');
  assert.deepEqual(targetPackages({ platform: 'linux', arch: 'x64' })?.map((file) => file.name),
    ['SteamDock-1.10.0-linux-amd64.deb', 'SteamDock-1.10.0-linux-x64.tar.gz']);
  assert.equal(targetPackages({ platform: 'darwin', arch: 'arm64' })?.[0].name, 'SteamDock-1.10.0-mac-arm64.dmg');
  assert.equal(targetPackages({ platform: 'linux', arch: 'arm64' })?.length, 0);

  const unsignedMetadata = parseRelease({ ...raw, assets: [{ ...raw.assets[0], digest: null }] }, '1.0.0', installed)!;
  assert.deepEqual(unsignedMetadata.release.packages, []);
  assert.equal(unsignedMetadata.release.missingDigest, true);
});

test('suppresses only the selected version unless automatic checks are off', () => {
  const prefs = { automatic: true, skipped: '2.0.0', remind: { version: '2.1.0', until: 100 } };
  assert.equal(shouldNotify(prefs, '2.0.0', 200), false);
  assert.equal(shouldNotify(prefs, '2.1.0', 99), false);
  assert.equal(shouldNotify(prefs, '2.1.0', 100), true);
  assert.equal(shouldNotify(prefs, '2.2.0', 99), true);
  assert.equal(shouldNotify({ ...prefs, automatic: false }, '2.2.0', 99), false);
});

test('follows release CDN redirects and rejects foreign or insecure redirects before fetching', async () => {
  const source = parseRelease(raw, '1.0.0', installed)!.assets[0].url;
  const signal = new AbortController().signal;
  const cdn = 'https://release-assets.githubusercontent.com/asset?token=example';
  const requests: string[] = [];
  const result = await fetchAsset(source, signal, async (input, options) => {
    requests.push(String(input));
    assert.equal(options?.redirect, 'manual');
    return String(input) === source ? Response.redirect(cdn) : new Response(body);
  });
  assert.deepEqual(requests, [source, cdn]);
  assert.equal(await result.text(), body);
  for (const url of ['https://example.com/asset', 'http://release-assets.githubusercontent.com/asset']) {
    await assert.rejects(fetchAsset(source, signal, async (input) => {
      assert.equal(input, source);
      return Response.redirect(url);
    }), /Unexpected release asset redirect/);
  }
});

test('verifies streamed bytes and rejects corruption, truncation, oversize and cancellation', async () => {
  const dir = await mkdtemp(join(process.env.STEAMDOCK_TEST_DIR!, 'updates-'));
  try {
    const installer = parseRelease(raw, '1.0.0', installed)!.assets[0];
    const path = join(dir, 'verified');
    const signal = new AbortController().signal;
    const progress: number[] = [];
    await writeVerifiedAsset(new Response(body).body!, path, installer, signal, (value) => progress.push(value));
    assert.equal(await readFile(path, 'utf8'), body);
    assert.equal(progress.at(-1), 100);
    assert.equal(await verifyInstaller(path, installer), true);
    await writeFile(path, body.toUpperCase());
    assert.equal(await verifyInstaller(path, installer), false);
    for (const [index, invalid] of [body.toUpperCase(), body.slice(1), body + '!'].entries()) {
      await assert.rejects(writeVerifiedAsset(new Response(invalid).body!, join(dir, String(index)), installer, signal, () => {}), UpdateIntegrityError);
    }
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(writeVerifiedAsset(new Response(body).body!, join(dir, 'canceled'), installer, controller.signal, () => {}),
      { name: 'AbortError' });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('update IPC saves verified files, preserves destinations on failure and persists skip choices', async (t) => {
  const dir = await mkdtemp(join(process.env.STEAMDOCK_TEST_DIR!, 'update-ipc-'));
  const quitHandlers = new Map<string, () => void>();
  const destination = join(dir, 'SteamDock-download');
  Object.assign(app, {
    isPackaged: true,
    getVersion: () => '1.0.0',
    getPath: () => dir,
    on: (event: string, callback: () => void) => quitHandlers.set(event, callback),
    once: (event: string, callback: () => void) => quitHandlers.set(event, callback),
  });
  t.after(() => quitHandlers.get('will-quit')?.());
  t.mock.method(dialog, 'showSaveDialog', async () => ({ canceled: false, filePath: destination }));
  const names: Record<string, string> = {
    win32: 'SteamDock-1.10.0-win-x64.zip',
    darwin: `SteamDock-1.10.0-mac-${process.arch}.dmg`,
    linux: 'SteamDock-1.10.0-linux-amd64.deb',
  };
  const name = names[process.platform];
  if (!name || (process.platform !== 'darwin' && process.arch !== 'x64')) {
    t.skip('No matching release target on this platform');
    return;
  }
  let downloaded = body.toUpperCase();
  let requestError = false;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.startsWith('https://api.github.com/')) {
      if (requestError) throw new Error('Offline');
      return Response.json({ ...raw, assets: [asset(name)] });
    }
    return new Response(downloaded);
  });
  const sender = { mainFrame: {}, send() {} };
  registerUpdates(() => ({ webContents: sender, isDestroyed: () => false }) as never);
  const invoke = async (command: string, ...args: unknown[]) =>
    handlers.get(`updates:${command}`)!({ sender, senderFrame: sender.mainFrame }, ...args);
  const get = async () => await invoke('get') as UpdateState;

  await invoke('check');
  assert.equal((await get()).notify, true);
  await writeFile(destination, 'existing file');
  await invoke('download', name);
  assert.equal((await get()).error, 'integrity');
  assert.equal(await readFile(destination, 'utf8'), 'existing file');
  assert.deepEqual(await readdir(dir), ['SteamDock-download']);
  downloaded = body;
  await invoke('download', name);
  assert.equal((await get()).status, 'saved');
  assert.equal(await readFile(destination, 'utf8'), body);

  await invoke('preference', 'skip', raw.tag_name.slice(1));
  assert.equal((await get()).notify, false);
  assert.equal(JSON.parse(await readFile(join(dir, 'updates', 'preferences.json'), 'utf8')).skipped, '1.10.0');
  await invoke('check');
  assert.equal((await get()).release?.version, '1.10.0');
  assert.equal((await get()).status, 'saved');
  requestError = true;
  await invoke('check');
  assert.equal((await get()).error, 'check');
});
