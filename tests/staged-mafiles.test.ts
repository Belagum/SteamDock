import assert from 'node:assert/strict';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import type { BulkImportResult, MafileImportResult, PickedMafileItem } from '../src/shared/types';
import '../src/main/index';
import { MAX_MAFILE_BYTES, resolveMafileItems, stagedMafiles } from '../src/main/steam/staged-mafiles';
import { getStoredAccount } from '../src/main/store';
import { app, BrowserWindow, clipboard, dialog, handlers, session } from './fixtures/electron';

const invoke = async (channel: string, ...args: unknown[]) => {
  const contents = BrowserWindow.current.webContents;
  return handlers.get(channel)!({ sender: contents, senderFrame: contents.mainFrame }, ...args);
};

const mafile = (login: string, seed: number) => JSON.stringify({
  account_name: login,
  shared_secret: Buffer.alloc(20, seed).toString('base64'),
  identity_secret: Buffer.alloc(20, seed + 1).toString('base64'),
  revocation_code: 'R12345',
});

test('native file picker returns only staged IDs and safe previews, and IPC imports consume them', async (t) => {
  t.after(() => stagedMafiles.clear());
  const dir = join(app.getPath(), 'mafiles');
  await mkdir(dir, { recursive: true });
  const files = ['guard', 'account', 'bulk'].map((name) => join(dir, name + '.maFile'));
  const oversized = join(dir, 'oversized.maFile');
  await Promise.all([
    ...files.map((path, index) => writeFile(path, mafile(['guard', 'account', 'bulk'][index]!, index + 10))),
    writeFile(oversized, Buffer.alloc(MAX_MAFILE_BYTES + 1)),
  ]);
  t.mock.method(dialog, 'showOpenDialog', async () => ({ canceled: false, filePaths: [...files, oversized] }));
  const picked = await invoke('guard:pick-files', { multi: true, scope: 1 }) as {
    files: PickedMafileItem[];
    errors: string[];
  };
  assert.equal(picked.errors.length, 1);
  assert.match(picked.errors[0]!, /512/);
  assert.equal(picked.files.length, 3);
  const [guard, account, bulk] = picked.files as [PickedMafileItem, PickedMafileItem, PickedMafileItem];
  for (const file of picked.files) {
    assert.deepEqual(Object.keys(file).sort(), ['name', 'preview', 'stagedId']);
    assert.equal(file.preview.valid, true);
    assert.equal(file.preview.hasRevocationCode, true);
    assert.doesNotMatch(JSON.stringify(file), /R12345|shared_secret|identity_secret/);
  }
  const repeated = await invoke('guard:pick-files', { multi: true, scope: 1 }) as typeof picked;
  assert.deepEqual(repeated.files.map((file) => file.stagedId), picked.files.map((file) => file.stagedId));
  assert.deepEqual(await invoke('guard:preview', { stagedId: guard.stagedId }), guard.preview);
  assert.deepEqual(await invoke('guard:preview', mafile('guard', 10)), guard.preview);

  const guardInput = { stagedId: guard.stagedId, mode: 'standalone' };
  const result = await invoke('guard:import', [guardInput, { content: mafile('manual', 20), mode: 'standalone' }]) as MafileImportResult;
  assert.equal(result.addedStandalone, 2);
  const replay = await invoke('guard:import', [guardInput]) as MafileImportResult;
  assert.equal(replay.skipped, 1);
  assert.match(replay.errors[0]!, /select it again/i);
  await assert.rejects(invoke('guard:preview', { stagedId: guard.stagedId }), /select it again/i);

  const accountInput = { login: 'account', stagedId: account.stagedId };
  assert.equal((await invoke('accounts:upsert', { ...accountInput, secret: '' }) as { ok: boolean }).ok, false);
  assert.deepEqual(await invoke('guard:preview', { stagedId: account.stagedId }), account.preview);
  const saved = await invoke('accounts:upsert', { ...accountInput, secret: 'example-password' }) as {
    ok: boolean; account: { hasGuard: boolean };
  };
  assert.equal(saved.ok, true);
  assert.equal(saved.account.hasGuard, true);
  await assert.rejects(invoke('guard:preview', { stagedId: account.stagedId }), /select it again/i);

  const bulkResult = await invoke('accounts:bulk-import', 'bulk:example-password', {
    mafiles: [
      { stagedId: bulk.stagedId, name: bulk.name },
      { content: mafile('manual-bulk', 21), name: 'manual-bulk.maFile' },
    ],
    importUnmatchedAsStandalone: true,
  }) as BulkImportResult;
  assert.deepEqual([bulkResult.added, bulkResult.linkedMafiles, bulkResult.addedStandalone, bulkResult.skipped], [1, 1, 1, 0]);
  await assert.rejects(invoke('guard:preview', { stagedId: bulk.stagedId }), /select it again/i);
});

test('an expired staged file aborts both import IPCs before touching the vault or linking an old Guard', async (t) => {
  t.after(() => stagedMafiles.clear());
  const { entryIds: [oldId] } = await invoke('guard:import', [{ content: mafile('alice', 41), mode: 'standalone' }]) as MafileImportResult;
  const vault = join(app.getPath(), 'steamdock-vault.dat');
  const before = await readFile(vault);
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const expired = stagedMafiles.stage('alice.maFile', mafile('alice', 42));
  t.mock.timers.setTime(300_000);
  const fresh = stagedMafiles.stage('fresh.maFile', mafile('fresh', 43));
  const mafiles = [fresh, expired].map(({ name, stagedId }) => ({ name, stagedId }));

  const bulk = await invoke('accounts:bulk-import', 'alice:password', { mafiles, importUnmatchedAsStandalone: true }) as BulkImportResult;
  assert.deepEqual([bulk.added, bulk.linkedMafiles, bulk.addedStandalone], [0, 0, 0]);
  assert.match(bulk.errors[0]!, /alice\.maFile.*select it again/i);
  const guard = await invoke('guard:import', mafiles) as MafileImportResult;
  assert.deepEqual(guard.entryIds, []);
  assert.match(guard.errors[0]!, /select it again/i);
  assert.deepEqual(await readFile(vault), before);
  assert.ok(!(await invoke('accounts:list') as { login: string }[]).some(({ login }) => login === 'alice'));
  const entries = await invoke('guard:list') as { id: string; login: string; source: string }[];
  assert.deepEqual(entries.filter(({ login }) => login === 'alice').map(({ id, source }) => [id, source]), [[oldId, 'standalone']]);
  const lease = stagedMafiles.acquire(fresh.stagedId);
  assert.ok(lease);
  lease.finish(false);
});

for (const channel of ['accounts:bulk-import', 'guard:import']) {
  test(`${channel} consumes only the successful staged file after a SteamID conflict`, async (t) => {
    t.after(() => stagedMafiles.clear());
    const login = 'conflict-' + channel.split(':')[0];
    const original = JSON.parse(mafile(login, 51));
    const saved = await invoke('accounts:upsert', {
      login, secret: 'example-password', guard: JSON.stringify({ ...original, steamid: '76561198000000001' }),
    }) as { ok: boolean };
    assert.equal(saved.ok, true);
    const good = stagedMafiles.stage(`${login}-new.maFile`, mafile(`${login}-new`, channel === 'guard:import' ? 53 : 52));
    const conflict = stagedMafiles.stage(`${login}.maFile`, JSON.stringify({ ...original, steamid: '76561198000000002' }));
    const items = [good, conflict].map(({ name, stagedId }) => ({ name, stagedId }));
    const result = (channel === 'guard:import'
      ? await invoke(channel, items)
      : await invoke(channel, '', { mafiles: items, importUnmatchedAsStandalone: true })) as MafileImportResult | BulkImportResult;
    assert.equal(result.addedStandalone, 1);
    assert.equal(result.skipped, 1);
    assert.deepEqual(result.mafileResults.map(({ ok }) => ok), [true, false]);
    assert.match(result.errors[0]!, /SteamID mismatch/);
    assert.equal(stagedMafiles.acquire(good.stagedId), undefined);
    const retry = stagedMafiles.acquire(conflict.stagedId);
    assert.ok(retry);
    retry.finish(false);
  });
}

test('bulk import deduplicates a dropped file and both staged leases for the same file', async (t) => {
  t.after(() => stagedMafiles.clear());
  const name = 'mixed-source.maFile';
  const content = mafile('mixed-source', 61);
  const first = stagedMafiles.stage(name, '\uFEFF' + content, 1);
  const second = stagedMafiles.stage(name, content, 2);
  const result = await invoke('accounts:bulk-import', '', {
    mafiles: [{ name, content }, { name, stagedId: first.stagedId }, { name, stagedId: second.stagedId }],
    importUnmatchedAsStandalone: true,
  }) as BulkImportResult;
  assert.equal(result.addedStandalone, 1);
  assert.deepEqual(result.mafileResults.map(({ ok }) => ok), [true, true, true]);
  assert.equal(stagedMafiles.acquire(first.stagedId), undefined);
  assert.equal(stagedMafiles.acquire(second.stagedId), undefined);
  assert.equal((await invoke('guard:list') as { login: string }[]).filter(({ login }) => login === 'mixed-source').length, 1);
});

test('Guard deduplicates mixed sources and releases every rejected lease for retry', async (t) => {
  t.after(() => stagedMafiles.clear());
  const name = 'guard-duplicate.maFile';
  const content = mafile('guard-duplicate', 88);
  const files = [1, 2].map((scope) => stagedMafiles.stage(name, content, scope));
  const items = [...files.map(({ stagedId }) => ({ stagedId, name })), { name, content }];
  const rejected = await invoke('guard:import', items.map((item) => ({
    ...item, targetAccountId: 'deleted-target',
  }))) as MafileImportResult;
  assert.equal(rejected.skipped, 1);
  assert.deepEqual(rejected.mafileResults.map(({ ok }) => ok), [false, false, false]);
  const retry = await invoke('guard:import', items) as MafileImportResult;
  assert.equal(retry.addedStandalone, 1);
  assert.deepEqual(retry.mafileResults.map(({ ok }) => ok), [true, true, true]);
  for (const { stagedId } of files) assert.equal(stagedMafiles.preview(stagedId), undefined);
});

test('a removed explicit Guard target cannot redirect a staged replacement to another account', async (t) => {
  t.after(() => stagedMafiles.clear());
  const login = 'explicit-guard-target';
  const { account } = await invoke('accounts:upsert', {
    login, secret: 'example-password', guard: mafile(login, 89),
  }) as { account: { id: string } };
  const original = await getStoredAccount(account.id);
  const { stagedId } = stagedMafiles.stage('replacement.maFile', mafile(login, 90));
  const replace = (targetAccountId: string) =>
    invoke('guard:import', [{ stagedId, targetAccountId, mode: 'replace' }]) as Promise<MafileImportResult>;
  const failed = await replace('deleted-target');
  assert.deepEqual(failed.entryIds, []);
  assert.equal(failed.mafileResults[0]?.ok, false);
  assert.deepEqual(await getStoredAccount(account.id), original);
  assert.equal((await replace(account.id)).replaced, 1);
});

test('different secrets for the same new account do not silently overwrite an accepted bulk attachment', async (t) => {
  t.after(() => stagedMafiles.clear());
  const login = 'bulk-two-secrets';
  const first = stagedMafiles.stage(login + '.maFile', mafile(login, 91));
  const second = stagedMafiles.stage(login + '.maFile', mafile(login, 92));
  const result = await invoke('accounts:bulk-import', login + ':password', {
    mafiles: [first, second].map(({ name, stagedId }) => ({ name, stagedId })),
  }) as BulkImportResult;
  assert.deepEqual(result.mafileResults.map(({ ok }) => ok), [true, false]);
  const accounts = await invoke('accounts:list') as { login: string; id: string }[];
  const saved = await getStoredAccount(accounts.find((row) => row.login === login)!.id);
  assert.equal(saved?.guard?.sharedSecret, JSON.parse(mafile(login, 91)).shared_secret);
  assert.equal(stagedMafiles.preview(first.stagedId), undefined);
  const retry = stagedMafiles.acquire(second.stagedId);
  assert.ok(retry);
  retry.finish(false);
});

test('bulk and preview reject malformed or oversized input before acquiring a file or adding accounts', async (t) => {
  t.after(() => stagedMafiles.clear());
  const { name, stagedId } = stagedMafiles.stage('validate.maFile', mafile('validate', 93));
  const acquire = t.mock.method(stagedMafiles, 'acquire');
  const oversized = 'x'.repeat(MAX_MAFILE_BYTES + 1);
  for (const opts of [
    null, [], { importUnmatchedAsStandalone: 'false' }, { mafiles: null },
    { mafiles: [{ name, stagedId }, { content: mafile('unnamed', 94) }] },
    { mafiles: [{ name, stagedId }, { name, content: oversized }] },
    { mafiles: [{ name, stagedId, targetAccountId: 'ignored' }] },
  ]) {
    const result = await invoke('accounts:bulk-import', 'invalid-batch:password', opts) as BulkImportResult;
    assert.equal(result.added, 0);
    assert.equal(result.skipped, 1);
  }
  for (const source of [oversized, { content: oversized }]) {
    await assert.rejects(invoke('guard:preview', source), /Invalid \.maFile input/);
  }
  for (const extra of [{ guard: 'mixed' }, { clearGuard: true }]) {
    const result = await invoke('accounts:upsert', {
      login: 'invalid-batch', secret: 'password', stagedId, ...extra,
    }) as { ok: boolean };
    assert.equal(result.ok, false);
  }
  assert.equal(acquire.mock.callCount(), 0);
  assert.ok(!(await invoke('accounts:list') as { login: string }[]).some(({ login }) => login === 'invalid-batch'));
});

test('malformed batches are validated before acquiring leases and preview rejects invalid sources', async (t) => {
  t.after(() => stagedMafiles.clear());
  const first = stagedMafiles.stage('first.maFile', mafile('first', 71));
  const acquire = t.mock.method(stagedMafiles, 'acquire');
  const valid = { stagedId: first.stagedId };
  const result = await invoke('guard:import', [valid, { stagedId: 123 }, { content: 456 }, null]) as MafileImportResult;
  assert.match(result.errors[0]!, /select it again/i);
  assert.equal(result.errors.length, 3);
  assert.equal(acquire.mock.callCount(), 0);
  for (const invalid of [{ stagedId: 123 }, { content: 456 }, { ...valid, content: 'mixed' }, [], null]) {
    await assert.rejects(invoke('guard:preview', invalid), /Invalid \.maFile input/);
  }
});

test('resolution releases acquired leases if a later acquisition throws or is busy', (t) => {
  t.after(() => stagedMafiles.clear());
  const first = stagedMafiles.stage('first.maFile', mafile('first', 72));
  const second = stagedMafiles.stage('second.maFile', mafile('second', 73));
  const items = [first, second].map(({ stagedId }) => ({ stagedId }));
  const acquire = stagedMafiles.acquire.bind(stagedMafiles);
  const busy = acquire(second.stagedId)!;
  assert.equal(resolveMafileItems(items).ok, false);
  const retry = acquire(first.stagedId)!;
  retry.finish(false);
  busy.finish(false);

  t.mock.method(stagedMafiles, 'acquire', (id: string) => {
    if (id === second.stagedId) throw new Error('test acquisition failure');
    return acquire(id);
  });
  assert.throws(() => resolveMafileItems(items), /test acquisition failure/);
  const released = acquire(first.stagedId);
  assert.ok(released);
  released.finish(false);
});

test('reselecting the same scoped file refreshes its staged ID expiry and timer', (t) => {
  t.after(() => stagedMafiles.clear());
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 0 });
  const content = mafile('refresh', 81);
  const file = stagedMafiles.stage('refresh.maFile', content, 1);
  t.mock.timers.tick(240_000);
  assert.equal(stagedMafiles.stage(file.name, content, 1).stagedId, file.stagedId);
  t.mock.timers.tick(299_999);
  assert.deepEqual(stagedMafiles.preview(file.stagedId), file.preview);
  t.mock.timers.tick(1);
  // Reset the wall clock to distinguish deletion by the timer from lazy expiry in preview().
  t.mock.timers.setTime(0);
  assert.equal(stagedMafiles.preview(file.stagedId), undefined);
});

test('browser permissions are denied while the desktop clipboard IPC still works', async (t) => {
  const { permissionCheck, permissionRequest } = session.defaultSession;
  assert.ok(permissionCheck && permissionRequest);
  for (const permission of ['media', 'geolocation', 'notifications', 'clipboard-read', 'clipboard-sanitized-write']) {
    assert.equal(permissionCheck(null, permission), false);
    let response: boolean | undefined;
    permissionRequest(null, permission, (granted) => { response = granted; });
    assert.equal(response, false);
  }
  const write = t.mock.method(clipboard, 'writeText');
  await invoke('app:copy-text', 'desktop clipboard');
  assert.deepEqual(write.mock.calls[0]?.arguments, ['desktop clipboard']);
});

test('staged files are bounded, expire, and are released on discard or renderer reset', async (t) => {
  t.after(() => stagedMafiles.clear());
  t.mock.timers.enable({ apis: ['Date'], now: 0 });
  const content = mafile('temp', 30);
  const first = stagedMafiles.stage('first.maFile', content);
  const lease = stagedMafiles.acquire(first.stagedId);
  assert.equal(lease?.content, content);
  assert.equal(stagedMafiles.acquire(first.stagedId), undefined);
  lease?.finish(false);
  for (let i = 1; i < 128; i++) stagedMafiles.stage(i + '.maFile', content);
  assert.throws(() => stagedMafiles.stage('overflow.maFile', content), /128/);
  t.mock.timers.setTime(300_000);
  await assert.rejects(invoke('guard:preview', { stagedId: first.stagedId }), /select it again/i);

  const discarded = stagedMafiles.stage('discarded.maFile', content);
  await invoke('guard:discard-files', [discarded.stagedId]);
  assert.equal(stagedMafiles.acquire(discarded.stagedId), undefined);

  const reset = stagedMafiles.stage('reset.maFile', content);
  BrowserWindow.current.webContents.emit('did-start-loading');
  assert.equal(stagedMafiles.acquire(reset.stagedId), undefined);

  let resolveDialog!: (result: { canceled: boolean; filePaths: string[] }) => void;
  const pendingDialog = new Promise<{ canceled: boolean; filePaths: string[] }>((resolve) => { resolveDialog = resolve; });
  t.mock.method(dialog, 'showOpenDialog', () => pendingDialog);
  const closing = stagedMafiles.stage('closing.maFile', content);
  const picking = invoke('guard:pick-files');
  BrowserWindow.current.emit('closed');
  resolveDialog({ canceled: false, filePaths: ['unread.maFile'] });
  assert.deepEqual(await picking, { canceled: true, files: [], errors: [] });
  assert.equal(stagedMafiles.acquire(closing.stagedId), undefined);
});
