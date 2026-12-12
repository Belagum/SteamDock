import assert from 'node:assert/strict';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import type { BulkImportResult, MafileImportResult, PickedMafileItem } from '../src/shared/types';
import '../src/main/index';
import { MAX_MAFILE_BYTES, stagedMafiles } from '../src/main/steam/staged-mafiles';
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
      { stagedId: 'expired', name: 'expired.maFile' },
    ],
    importUnmatchedAsStandalone: true,
  }) as BulkImportResult;
  assert.deepEqual([bulkResult.added, bulkResult.linkedMafiles, bulkResult.addedStandalone, bulkResult.skipped], [1, 1, 1, 1]);
  assert.match(bulkResult.errors[0]!, /expired\.maFile.*select it again/i);
  await assert.rejects(invoke('guard:preview', { stagedId: bulk.stagedId }), /select it again/i);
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
