import assert from 'node:assert/strict';
import { ChildProcess, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createWriteStream, existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { promisify } from 'node:util';
import { mainWindowIpcHandler, reserveUpdateShutdown } from '../src/main/ipc';
import {
  fetchAsset, parseRelease, shouldNotify, UpdateIntegrityError, verifyInstaller, writeVerifiedAsset,
} from '../src/main/update-release';
import { findInstallScope, registerUpdates } from '../src/main/updates';
import { app, dialog, handlers, shell } from './fixtures/electron';
import type { UpdateState } from '../src/shared/updates';

const body = 'a SteamDock release artifact';
const digest = createHash('sha256').update(body).digest('hex');
const asset = (name: string, content = body) => ({
  name, state: 'uploaded', size: Buffer.byteLength(content),
  digest: `sha256:${createHash('sha256').update(content).digest('hex')}`,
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
    asset('SteamDock-1.10.0-mac-arm64.zip'),
    asset('SteamDock-1.10.0-mac-x64.dmg'),
    asset('SteamDock-1.10.0-mac-x64.zip'),
  ],
};
const installed = { platform: 'win32', arch: 'x64', variant: 'installed' } as const;
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((success, failure) => {
    resolve = success;
    reject = failure;
  });
  return { promise, resolve, reject };
}

const parseAvailable = (release: unknown = raw, current = '1.0.0', target: Parameters<typeof parseRelease>[2] = installed) => {
  const parsed = parseRelease(release, current, target);
  assert.equal(parsed.status, 'available');
  return parsed;
};

test('offers only a newer stable release with the matching build and trusted download URL', () => {
  const parsed = parseAvailable(raw, '1.9.9');
  assert.equal(parsed.release.version, '1.10.0');
  assert.equal(parsed.release.notes, raw.body);
  assert.deepEqual(parsed.release.packages.map((file) => file.name), ['SteamDock-Setup-1.10.0.exe']);
  assert.equal(parsed.assets[0].installable, true);
  assert.equal(parsed.assets[0].url, 'https://github.com/Belagum/SteamDock/releases/download/v1.10.0/SteamDock-Setup-1.10.0.exe');
  assert.equal(parsed.assets[0].digest, digest);
  assert.equal(parseRelease(raw, '1.10.0-beta.1', installed).status, 'available');
  assert.equal(parseRelease(raw, '1.10.0+build', installed).status, 'current');
  assert.equal(parseRelease(raw, '1.10.0', installed).status, 'current');
  assert.equal(parseRelease(raw, '1.11.0', installed).status, 'current');
  assert.equal(parseRelease({ ...raw, prerelease: true }, '1.9.9', installed).status, 'no-release');
  assert.equal(parseRelease({ ...raw, draft: true }, '1.9.9', installed).status, 'no-release');
  assert.equal(parseRelease({ ...raw, tag_name: 'nightly' }, '1.9.9', installed).status, 'no-release');
  assert.equal(parseRelease(raw, 'nightly', installed).status, 'no-release');
  assert.equal(parseRelease(raw, '1.10.0-', installed).status, 'no-release');
  assert.equal(parseRelease(raw, '1.10.0-01', installed).status, 'no-release');

  const targetPackages = (target: Parameters<typeof parseRelease>[2]) =>
    parseAvailable(raw, '1.0.0', target).release.packages;
  assert.deepEqual(targetPackages({ platform: 'win32', arch: 'x64', variant: 'portable' })?.map((file) => [file.name, file.installable]),
    [['SteamDock-Portable-1.10.0.exe', false]]);
  assert.equal(targetPackages({ platform: 'win32', arch: 'x64' })?.[0].name, 'SteamDock-1.10.0-win-x64.zip');
  assert.equal(targetPackages({ platform: 'linux', arch: 'x64', variant: 'appimage' })?.[0].name, 'SteamDock-1.10.0-linux-x86_64.AppImage');
  assert.deepEqual(targetPackages({ platform: 'linux', arch: 'x64' })?.map((file) => file.name),
    ['SteamDock-1.10.0-linux-amd64.deb', 'SteamDock-1.10.0-linux-x64.tar.gz']);
  assert.equal(targetPackages({ platform: 'darwin', arch: 'arm64' })?.[0].name, 'SteamDock-1.10.0-mac-arm64.dmg');
  assert.equal(targetPackages({ platform: 'linux', arch: 'arm64' })?.length, 0);

  const unsignedMetadata = parseAvailable({ ...raw, assets: [{ ...raw.assets[0], digest: null }] });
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

test('offers Electron 45 updates on Ventura and preserves older releases on Monterey', () => {
  const monterey = { platform: 'darwin', arch: 'arm64', osRelease: '21.6.0' };
  const ventura = { ...monterey, osRelease: '22.0.0' };
  const rollout = { tag_name: 'v1.3.1', assets: [asset('SteamDock-1.3.1-mac-arm64.dmg')] };
  assert.equal(parseRelease(rollout, '1.3.0', monterey).status, 'no-release');
  assert.equal(parseRelease(raw, '1.3.0', monterey).status, 'no-release');
  assert.equal(parseAvailable(rollout, '1.3.0', ventura).release.packages[0]?.name, 'SteamDock-1.3.1-mac-arm64.dmg');
  const previous = { tag_name: 'v1.3.0', assets: [asset('SteamDock-1.3.0-mac-arm64.dmg')] };
  assert.equal(parseAvailable(previous, '1.2.2', monterey).assets[0]?.name, 'SteamDock-1.3.0-mac-arm64.dmg');
  assert.equal(parseRelease(raw, '1.3.0', { ...monterey, arch: 'x64' }).status, 'no-release');
  assert.equal(parseAvailable(raw, '1.3.0', { ...ventura, arch: 'x64' }).assets[0]?.name, 'SteamDock-1.10.0-mac-x64.dmg');
});

test('follows release CDN redirects and rejects foreign or insecure redirects before fetching', async () => {
  const source = parseAvailable().assets[0].url;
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

test('verifies streamed bytes and rejects corruption, truncation, oversize and cancellation', async (t) => {
  const dir = await mkdtemp(join(process.env.STEAMDOCK_TEST_DIR!, 'updates-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const installer = parseAvailable().assets[0];
  const path = join(dir, 'verified');
  const signal = new AbortController().signal;
  const progress: number[] = [];
  await writeVerifiedAsset(new Response(body).body!, createWriteStream(path), installer, signal, (value) => progress.push(value));
  assert.equal(await readFile(path, 'utf8'), body);
  assert.equal(progress.at(-1), 100);
  assert.equal(await verifyInstaller(path, installer), true);
  await writeFile(path, body.toUpperCase());
  assert.equal(await verifyInstaller(path, installer), false);
  for (const [index, invalid] of [body.toUpperCase(), body.slice(1), body + '!'].entries()) {
    await assert.rejects(writeVerifiedAsset(new Response(invalid).body!, createWriteStream(join(dir, String(index))), installer, signal, () => {}), UpdateIntegrityError);
  }
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(writeVerifiedAsset(new Response(body).body!, createWriteStream(join(dir, 'canceled')), installer, controller.signal, () => {}),
    { name: 'AbortError' });
});

async function updateFixture(t: TestContext) {
  const dir = await mkdtemp(join(process.env.STEAMDOCK_TEST_DIR!, 'update-ipc-'));
  const quitHandlers = new Map<string, (event: { preventDefault(): void }) => void>();
  const originalHandlers = new Map(handlers);
  const fixture = {
    isPackaged: true,
    getVersion: () => '1.0.0',
    getPath: () => dir,
    on: (event: string, callback: (event: { preventDefault(): void }) => void) => quitHandlers.set(event, callback),
    once: (event: string, callback: (event: { preventDefault(): void }) => void) => quitHandlers.set(event, callback),
    quit: t.mock.fn(),
  };
  const descriptors = new Map(Object.keys(fixture).map((key) => [key, Object.getOwnPropertyDescriptor(app, key)]));
  Object.assign(app, fixture);
  const preventDefault = t.mock.fn();
  t.after(async () => {
    quitHandlers.get('will-quit')?.({ preventDefault });
    for (const [key, descriptor] of descriptors) {
      if (descriptor) Object.defineProperty(app, key, descriptor);
      else Reflect.deleteProperty(app, key);
    }
    handlers.clear();
    for (const [channel, handler] of originalHandlers) handlers.set(channel, handler);
    await rm(dir, { recursive: true, force: true });
  });
  const send = t.mock.fn((_channel: string, _state: UpdateState) => {});
  const sender = { mainFrame: {}, send };
  const getWindow = () => ({ webContents: sender, isDestroyed: () => false }) as never;
  const event = { sender, senderFrame: sender.mainFrame };
  const invokeChannel = async (channel: string, ...args: unknown[]) => handlers.get(channel)!(event, ...args);
  const invoke = (command: string, ...args: unknown[]) => invokeChannel(`updates:${command}`, ...args);
  return {
    dir, getWindow, invoke, invokeChannel, get: async () => await invoke('get') as UpdateState,
    quit: fixture.quit, preventDefault, send,
    beforeQuit: () => quitHandlers.get('before-quit')?.({ preventDefault }),
    register: (options?: Parameters<typeof registerUpdates>[1]) => registerUpdates(getWindow, options),
  };
}

function downloadablePackages() {
  return parseAvailable(raw, '1.0.0', { platform: process.platform, arch: process.arch }).assets;
}

test('update IPC saves verified files, preserves destinations on failure and persists skip choices', async (t) => {
  const packages = downloadablePackages();
  if (!packages.length) return t.skip('No matching release target on this platform');
  const name = packages.at(-1)!.name;
  const { dir, register, invoke, get } = await updateFixture(t);
  const destination = join(dir, 'SteamDock-download');
  t.mock.method(dialog, 'showSaveDialog', async () => ({ canceled: false, filePath: destination }));
  const revealed = t.mock.method(shell, 'showItemInFolder', () => {});
  let downloaded = body.toUpperCase();
  let requestError = false;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.startsWith('https://api.github.com/')) {
      if (requestError) throw new Error('Offline');
      return Response.json(raw);
    }
    return new Response(downloaded);
  });
  register({ getInstallScope: async () => null });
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
  assert.equal((await get()).savedPackage, name);
  assert.equal((await get()).activePackage, undefined);
  assert.equal(await readFile(destination, 'utf8'), body);
  await invoke('show-file');
  assert.deepEqual(revealed.mock.calls[0].arguments, [destination]);

  await invoke('preference', 'skip', raw.tag_name.slice(1));
  assert.equal((await get()).notify, false);
  assert.equal(JSON.parse(await readFile(join(dir, 'updates', 'preferences.json'), 'utf8')).skipped, '1.10.0');
  await invoke('check');
  assert.equal((await get()).release?.version, '1.10.0');
  assert.equal((await get()).status, 'saved');
  requestError = true;
  await invoke('check');
  assert.equal((await get()).error, 'check');

  downloaded = body.toUpperCase();
  await invoke('download', packages[0].name);
  assert.equal((await get()).status, 'saved');
  assert.equal((await get()).error, 'integrity');
  assert.equal((await get()).savedPackage, name);
  assert.equal(await readFile(destination, 'utf8'), body);
  await invoke('show-file');
  assert.deepEqual(revealed.mock.calls[1].arguments, [destination]);
});

test('active IPC requests block shutdown until they complete, including rejections', async (t) => {
  const { getWindow, invokeChannel } = await updateFixture(t);
  const handle = mainWindowIpcHandler(getWindow);
  const request = deferred<void>();
  handle('steam:pending-test', () => request.promise);
  handle('steam:sync-error-test', () => { throw new Error('Synchronous failure'); });
  handle('updates:pending-test', () => 'allowed');
  const pending = invokeChannel('steam:pending-test');
  assert.equal(reserveUpdateShutdown(), null);
  request.reject(new Error('Asynchronous failure'));
  await assert.rejects(pending, /Asynchronous failure/);
  await assert.rejects(invokeChannel('steam:sync-error-test'), /Synchronous failure/);

  const release = reserveUpdateShutdown();
  assert.ok(release);
  try {
    assert.equal(reserveUpdateShutdown(), null);
    await assert.rejects(invokeChannel('steam:pending-test'), /closing for an update/);
    assert.equal(await invokeChannel('updates:pending-test'), 'allowed');
  } finally {
    release();
  }
});

test('ineligible releases never report current and unused check responses are canceled', async (t) => {
  const { register, invoke, get } = await updateFixture(t);
  let response = Response.json(raw);
  t.mock.method(globalThis, 'fetch', async () => response);
  register({ getInstallScope: async () => null });
  for (const release of [
    { ...raw, prerelease: true }, { ...raw, draft: true }, { ...raw, tag_name: 'v1.10.0-beta.1' },
    { ...raw, tag_name: 'nightly' },
  ]) {
    response = Response.json(release);
    await invoke('check');
    assert.equal((await get()).status, 'no-release');
    assert.equal((await get()).release, undefined);
  }
  response = Response.json({ ...raw, tag_name: 'v1.0.0' });
  await invoke('check');
  assert.equal((await get()).status, 'current');
  for (const [status, error] of [[404, undefined], [403, 'rate-limit'], [429, 'rate-limit'], [500, 'check']] as const) {
    const cancel = t.mock.fn();
    response = new Response(new ReadableStream({ cancel }), { status });
    await invoke('check');
    assert.equal(cancel.mock.callCount(), 1);
    assert.equal((await get()).error, error);
    if (status === 404) assert.equal((await get()).status, 'no-release');
  }
});

test('the save picker stays outside transfer tracking and a live download can be canceled', async (t) => {
  const packages = downloadablePackages();
  if (!packages.length) return t.skip('No matching release target on this platform');
  const name = packages.at(-1)!.name;
  const { dir, register, invoke, get, beforeQuit, preventDefault, quit } = await updateFixture(t);
  const destination = join(dir, 'download');
  const picker = deferred<{ canceled: boolean; filePath?: string }>();
  const showSaveDialog = t.mock.method(dialog, 'showSaveDialog', () => picker.promise);
  const pulling = deferred<void>();
  const cancel = t.mock.fn();
  let fetchSignal: AbortSignal | undefined;
  const fetch = t.mock.method(globalThis, 'fetch', async (url: string, options?: RequestInit) => {
    if (url.startsWith('https://api.github.com/')) return Response.json(raw);
    fetchSignal = options?.signal ?? undefined;
    return new Response(new ReadableStream({
      start(controller) { controller.enqueue(Buffer.from(body.slice(0, 4))); },
      pull() { pulling.resolve(); },
      cancel,
    }));
  });
  register({ getInstallScope: async () => null });
  await invoke('check');
  await writeFile(destination, 'keep');
  const pending = invoke('download', name);
  await invoke('download', name);
  beforeQuit();
  assert.equal(showSaveDialog.mock.callCount(), 1);
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(preventDefault.mock.callCount(), 0);
  assert.equal(quit.mock.callCount(), 0);
  assert.equal((await get()).status, 'available');
  assert.equal((await get()).activePackage, undefined);

  picker.resolve({ canceled: false, filePath: destination });
  await Promise.race([
    pulling.promise,
    pending.then(() => assert.fail('Download ended before the stream started pulling')),
  ]);
  assert.equal((await get()).status, 'downloading');
  assert.equal((await get()).activePackage, name);
  assert.match((await readdir(dir)).find((path) => path.endsWith('.part'))!, /^\.steamdock-[\w-]+\.part$/);
  await invoke('cancel');
  await pending;
  assert.equal(fetchSignal?.aborted, true);
  assert.equal(cancel.mock.callCount(), 1);
  assert.equal((await get()).status, 'available');
  assert.equal((await get()).error, undefined);
  assert.equal((await get()).activePackage, undefined);
  assert.equal(await readFile(destination, 'utf8'), 'keep');
  assert.deepEqual(await readdir(dir), ['download']);
});

test('download completion preserves a concurrent preference write error', async (t) => {
  const [file] = downloadablePackages();
  if (!file) return t.skip('No matching release target on this platform');
  const { dir, register, invoke, get } = await updateFixture(t);
  const destination = join(dir, 'download');
  const started = deferred<void>();
  const assetResponse = deferred<Response>();
  await mkdir(join(dir, 'updates', 'preferences.json'), { recursive: true });
  t.mock.method(dialog, 'showSaveDialog', async () => ({ canceled: false, filePath: destination }));
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.startsWith('https://api.github.com/')) return Response.json(raw);
    started.resolve();
    return assetResponse.promise;
  });
  register({ getInstallScope: async () => null });
  await invoke('check');
  const pending = invoke('download', file.name);
  try {
    await Promise.race([
      started.promise,
      pending.then(() => assert.fail('Download ended before requesting the asset')),
    ]);
    await invoke('preference', 'disable');
    assert.equal((await get()).error, 'preferences');
  } finally {
    assetResponse.resolve(new Response(body));
    await pending;
  }
  assert.equal((await get()).status, 'saved');
  assert.equal((await get()).error, 'preferences');
  assert.equal(await readFile(destination, 'utf8'), body);
});

test('startup preserves user files in staging and downloads reject staging destinations', async (t) => {
  const [file] = downloadablePackages();
  if (!file) return t.skip('No matching release target on this platform');
  const { dir, register, invoke, get } = await updateFixture(t);
  const updates = join(dir, 'updates');
  const staging = join(updates, 'staging');
  const stale = join(staging, 'installer-old');
  const subdir = join(staging, '..keep');
  await mkdir(stale, { recursive: true });
  await mkdir(subdir);
  const userFile = join(subdir, file.name);
  await writeFile(userFile, 'user file');
  await writeFile(join(stale, file.name), 'stale');
  await writeFile(join(updates, 'installer.part'), 'legacy');
  await writeFile(join(updates, 'SteamDock-Setup.exe'), 'legacy');
  let destination = join(staging, file.name);
  t.mock.method(dialog, 'showSaveDialog', async () => ({ canceled: false, filePath: destination }));
  const fetch = t.mock.method(globalThis, 'fetch', async () => Response.json(raw));
  register({ getInstallScope: async () => null });
  await invoke('check');
  assert.deepEqual(await readdir(updates), ['staging']);
  assert.deepEqual(await readdir(staging), ['..keep']);
  await invoke('download', file.name);
  assert.equal((await get()).error, 'download');
  await assert.rejects(stat(destination), { code: 'ENOENT' });
  destination = userFile;
  await invoke('download', file.name);
  assert.equal((await get()).status, 'available');
  assert.equal((await get()).error, 'download');
  assert.equal(fetch.mock.callCount(), 1);
  assert.equal(await readFile(userFile, 'utf8'), 'user file');
});

test('asset HTTP errors cancel the response body and clean up the temporary file', async (t) => {
  const [file] = downloadablePackages();
  if (!file) return t.skip('No matching release target on this platform');
  const { dir, register, invoke, get } = await updateFixture(t);
  t.mock.method(dialog, 'showSaveDialog', async () => ({ canceled: false, filePath: join(dir, 'download') }));
  const cancel = t.mock.fn();
  t.mock.method(globalThis, 'fetch', async (url: string) => url.startsWith('https://api.github.com/')
    ? Response.json(raw) : new Response(new ReadableStream({ cancel }), { status: 503 }));
  register({ getInstallScope: async () => null });
  await invoke('check');
  await invoke('download', file.name);
  assert.equal(cancel.mock.callCount(), 1);
  assert.equal((await get()).status, 'available');
  assert.equal((await get()).error, 'download');
  assert.deepEqual(await readdir(dir), []);
});

test('AppImage downloads are executable even when saved under a different name', {
  skip: process.platform !== 'linux' || process.arch !== 'x64',
}, async (t) => {
  const { dir, register, invoke, get } = await updateFixture(t);
  const previous = process.env.APPIMAGE;
  process.env.APPIMAGE = '/test/SteamDock.AppImage';
  t.after(() => {
    if (previous === undefined) delete process.env.APPIMAGE;
    else process.env.APPIMAGE = previous;
  });
  const destination = join(dir, 'custom-name');
  const name = 'SteamDock-1.10.0-linux-x86_64.AppImage';
  t.mock.method(dialog, 'showSaveDialog', async () => ({ canceled: false, filePath: destination }));
  t.mock.method(globalThis, 'fetch', async (url: string) => url.startsWith('https://api.github.com/')
    ? Response.json(raw) : new Response(body));
  register({ getInstallScope: async () => null });
  await invoke('check');
  await invoke('download', name);
  assert.equal((await get()).savedPackage, name);
  assert.equal((await stat(destination)).mode & 0o777, 0o755);
});

test('Windows install scopes match Unicode registry locations and ignore stale paths', {
  skip: process.platform !== 'win32' || process.arch !== 'x64',
}, async (t) => {
  const { dir } = await updateFixture(t);
  const installDir = join(dir, 'Пользователь', 'SteamDock');
  await mkdir(installDir, { recursive: true });
  const run = promisify(execFile);
  const registryPath = (path: string) => `'${path.replaceAll("'", "''")}'`;
  const scopeFor = (currentUser: string, localMachine: string) => findInstallScope(join(installDir, 'SteamDock.exe'), (script, powershell) => {
    assert.match(script, /OpenBaseKey\(\$hive, \[Microsoft.Win32.RegistryView\]::Registry64\)/);
    // Replace the registry values on stdout without writing to the Windows registry.
    const fixture = script.replace('ConvertTo-Json', [
      `$locations = @{ CurrentUser = ${registryPath(currentUser)}; LocalMachine = ${registryPath(localMachine)} }`,
      'ConvertTo-Json',
    ].join('\n'));
    return run(powershell, ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(fixture, 'utf16le').toString('base64')],
      { encoding: 'utf8', windowsHide: true, timeout: 5000 });
  });
  const stale = join(dir, 'Удалённая папка');
  assert.equal(await scopeFor(installDir, stale), '/currentuser');
  assert.equal(await scopeFor(stale, installDir), '/allusers');
  assert.equal(await scopeFor(stale, stale), null);

  const previous = process.env.SystemRoot;
  process.env.SystemRoot = join(dir, 'missing-system-root');
  try {
    const runScript = t.mock.fn(async () => ({ stdout: '{}', stderr: '' }));
    assert.equal(await findInstallScope(join(installDir, 'SteamDock.exe'), runScript), null);
    assert.equal(runScript.mock.callCount(), 0);
  } finally {
    if (previous === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = previous;
  }
});

test('ready refresh keeps a matching installer and removes it on replacement, no release, or discard', {
  skip: process.platform !== 'win32' || process.arch !== 'x64',
}, async (t) => {
  const { dir, register, invoke, get, send } = await updateFixture(t);
  const name = raw.assets[0].name;
  const staging = join(dir, 'updates', 'staging');
  await mkdir(join(staging, 'installer-old'), { recursive: true });
  await writeFile(join(staging, 'installer-old', name), 'old');
  await writeFile(join(dir, 'updates', 'installer.part'), 'old');
  let release = raw;
  let content = body;
  let offline = false;
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (!url.startsWith('https://api.github.com/')) return new Response(content);
    if (offline) throw new Error('Offline');
    return Response.json(release);
  });
  register({ getInstallScope: async () => '/currentuser' });
  await invoke('check');
  assert.deepEqual(await readdir(staging), []);
  const legacyPart = join(dir, 'updates', 'installer.part');
  await assert.rejects(stat(legacyPart), { code: 'ENOENT' });
  await writeFile(legacyPart, 'leave alone');
  await invoke('download', name);
  const [first] = await readdir(staging);
  assert.deepEqual(await readdir(join(staging, first)), [name]);
  assert.equal(await readFile(legacyPart, 'utf8'), 'leave alone');

  await invoke('check');
  assert.equal((await get()).status, 'ready');
  assert.deepEqual(await readdir(staging), [first]);
  offline = true;
  await invoke('check');
  assert.equal((await get()).status, 'ready');
  assert.equal((await get()).error, 'check');
  offline = false;

  content = body.toUpperCase();
  release = { ...raw, assets: [asset(name, content)] };
  await invoke('check');
  assert.equal((await get()).status, 'available');
  assert.deepEqual(await readdir(staging), []);
  await invoke('download', name);
  const [second] = await readdir(staging);
  assert.notEqual(first, second);

  const hotfix = 'SteamDock-Setup-1.10.1.exe';
  release = { ...raw, tag_name: 'v1.10.1', assets: [asset(hotfix, content)] };
  await invoke('check');
  assert.equal((await get()).status, 'available');
  assert.equal((await get()).release?.version, '1.10.1');
  assert.deepEqual(await readdir(staging), []);
  await invoke('download', hotfix);
  const [discarded] = await readdir(staging);
  const existsWhenAvailable: boolean[] = [];
  send.mock.mockImplementation((_channel, state) => {
    if (state.status === 'available') existsWhenAvailable.push(existsSync(join(staging, discarded)));
  });
  await invoke('cancel');
  assert.deepEqual(existsWhenAvailable, [false]);
  assert.equal((await get()).status, 'available');
  assert.deepEqual(await readdir(staging), []);

  await invoke('download', hotfix);
  release = { ...raw, tag_name: 'v1.0.0' };
  await invoke('check');
  assert.equal((await get()).status, 'current');
  assert.deepEqual(await readdir(staging), []);
});

test('install checks registry scope, integrity, IPC activity, and installer startup', {
  skip: process.platform !== 'win32' || process.arch !== 'x64',
}, async (t) => {
  const { dir, register, getWindow, invokeChannel, invoke, get, quit } = await updateFixture(t);
  const staging = join(dir, 'updates', 'staging');
  const name = raw.assets[0].name;
  let scope: '/allusers' | null = '/allusers';
  let spawnError = true;
  const unref = t.mock.fn();
  const spawnInstaller = t.mock.fn((_path: string, _args: readonly string[], _options: object) => {
    const child = new ChildProcess();
    child.unref = unref;
    queueMicrotask(() => {
      if (spawnError) child.emit('error', new Error('Spawn failed'));
      else child.emit('spawn');
    });
    return child;
  });
  t.mock.method(globalThis, 'fetch', async (url: string) => url.startsWith('https://api.github.com/')
    ? Response.json(raw) : new Response(body));
  register({ getInstallScope: async () => scope, spawnInstaller });
  await invoke('check');
  await invoke('download', name);
  const [first] = await readdir(staging);

  scope = null;
  await invoke('install');
  assert.equal((await get()).status, 'ready');
  assert.equal((await get()).error, 'install');
  scope = '/allusers';
  await writeFile(join(staging, first, name), 'corrupt');
  await invoke('install');
  assert.equal((await get()).status, 'available');
  assert.equal((await get()).error, 'integrity');
  assert.deepEqual(await readdir(staging), []);
  await invoke('download', name);
  const [second] = await readdir(staging);

  const request = deferred<void>();
  mainWindowIpcHandler(getWindow)('steam:install-busy-test', () => request.promise);
  const pending = invokeChannel('steam:install-busy-test');
  await invoke('install');
  assert.equal((await get()).status, 'ready');
  assert.equal((await get()).error, 'busy');
  assert.equal(spawnInstaller.mock.callCount(), 0);
  request.resolve();
  await pending;

  await invoke('install');
  assert.equal((await get()).status, 'ready');
  assert.equal((await get()).error, 'install');
  assert.equal(quit.mock.callCount(), 0);
  await invokeChannel('steam:install-busy-test');
  spawnError = false;
  await invoke('install');
  assert.equal((await get()).status, 'installing');
  assert.equal((await get()).error, undefined);
  assert.equal(quit.mock.callCount(), 1);
  assert.equal(unref.mock.callCount(), 1);
  assert.deepEqual(spawnInstaller.mock.calls[1].arguments, [
    join(staging, second, name), ['--updated', '/allusers'], { detached: true, stdio: 'ignore' },
  ]);
  assert.equal(reserveUpdateShutdown(), null);
});

test('reminders reschedule after a 24-hour clamp and an early timer firing', async (t) => {
  const { dir, register, invoke, get } = await updateFixture(t);
  const day = 24 * 60 * 60 * 1000;
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  t.mock.timers.enable({ apis: ['setTimeout'] });
  await mkdir(join(dir, 'updates'));
  await writeFile(join(dir, 'updates', 'preferences.json'), JSON.stringify({
    automatic: true, remind: { version: '1.10.0', until: now + 2 * day },
  }));
  t.mock.method(globalThis, 'fetch', async () => Response.json(raw));
  register({ getInstallScope: async () => null });
  t.mock.timers.tick(3000);
  await invoke('check');
  assert.equal((await get()).notify, false);

  now += day;
  t.mock.timers.tick(day);
  assert.equal((await get()).notify, false);
  now += day - 10;
  t.mock.timers.tick(day);
  assert.equal((await get()).notify, false);
  now += 10;
  t.mock.timers.tick(10);
  assert.equal((await get()).notify, true);
});
