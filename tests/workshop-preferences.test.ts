import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import test, { mock } from 'node:test';
import { fileURLToPath } from 'node:url';
import type { StoredSteamAccount } from '../src/main/steam/index';
import {
  getStoredAccount, listAccounts, markLastLogin, saveAccountCheck, setWorkshopPreference, upsertAccount,
} from '../src/main/store';
import type { AccountPinKey, WorkshopPreferenceRequest } from '../src/shared/types';
import { app, safeStorage } from './fixtures/electron';

const steamId = '76561198000001001';
const knownId = '76561198000001002';
const loginId = '76561198000001003';
const checkId = '76561198000001004';
const account = (id: string, steamId: string | null = null): StoredSteamAccount => ({
  id, login: id, label: id, steamId, authKind: 'password', secret: 'example-password',
  sharedSecret: null, note: '', createdAt: 0, lastLoginAt: null,
});
const stored = async (id: string) => {
  const row = await getStoredAccount(id);
  assert.ok(row);
  return row;
};
const snapshot = async () => Object.fromEntries((await listAccounts()).map(
  (row) => [row.id, row.keepWorkshopSubscriptions ?? false],
));

const reload = process.env.STEAMDOCK_WORKSHOP_RELOAD_DIR;
if (reload) {
  mock.method(app, 'getPath', () => reload);
  process.stdout.write(JSON.stringify(await snapshot()));
} else {
  const root = app.getPath();
  const vault = join(root, 'steamdock-vault.dat');
  const workshopExclusions: AccountPinKey[] = [`steam:${steamId}`, 'vault:known', 'vault:login', 'vault:pending'];
  const seed = {
    version: 1, settings: { language: 'en', unsubscribeWorkshopOnLogin: true }, workshopExclusions,
    accounts: [
      account('primary', steamId), account('duplicate', steamId), account('pending'),
      account('known', knownId), account('alias', knownId), account('login'), account('check'),
      account('loginPeer', loginId), account('checkPeer', checkId),
    ],
  };
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(vault, Buffer.concat([Buffer.from('SDV1'), safeStorage.encryptString(JSON.stringify(seed))]));
  const coldSnapshot = (): Record<string, boolean> => JSON.parse(execFileSync(
    process.execPath, [fileURLToPath(import.meta.url)],
    { env: { ...process.env, STEAMDOCK_WORKSHOP_RELOAD_DIR: root }, encoding: 'utf8' },
  ));

  test('a cold vault shares Workshop exceptions by SteamID and normalizes already resolved vault keys', async () => {
    assert.deepEqual(await snapshot(), {
      primary: true, duplicate: true, pending: true, known: true, alias: true,
      login: true, check: false, loginPeer: false, checkPeer: false,
    });
  });

  test('a failed Workshop preference write leaves the cached and encrypted vault unchanged', async (t) => {
    const request: WorkshopPreferenceRequest = {
      source: 'vault', id: 'duplicate', expectedLogin: 'duplicate', expectedKey: `steam:${steamId}`, keep: false,
    };
    const before = await fs.readFile(vault);
    t.mock.method(fs, 'rename', async () => { throw new Error('test rename failure'); });
    await assert.rejects(setWorkshopPreference(request), /test rename failure/);
    assert.equal((await snapshot()).duplicate, true);
    assert.deepEqual(await fs.readFile(vault), before);
    assert.deepEqual(await fs.readdir(root), ['steamdock-vault.dat']);
  });

  test('first login and first successful check preserve provisional exceptions across restarts', async () => {
    const saved = await setWorkshopPreference({
      source: 'vault', id: 'check', expectedLogin: 'check', expectedKey: 'vault:check', keep: true,
    });
    assert.ok(saved.ok);
    assert.equal(coldSnapshot().check, true);
    await markLastLogin(await stored('login'), loginId);
    await saveAccountCheck(await stored('check'), {
      checkedAt: 1, status: 'ok', nickname: null, steamId: checkId, cooldown: null,
      communicationCooldown: false, cs2Banned: false, gcVacCode: 0, vacBanned: false, vacBanAppIds: [],
      gameBanned: false, communityBanned: false, accountLocked: false, limited: null, tradeBanState: null,
      tradeBanExpiresAt: null, prime: null, cs2Level: null, gcOk: true, gcpdOk: true,
    });
    const current = await snapshot();
    for (const id of ['login', 'loginPeer', 'check', 'checkPeer']) assert.equal(current[id], true, id);
    const raw = await fs.readFile(vault);
    const persisted = JSON.parse(safeStorage.decryptString(raw.subarray(4))) as { workshopExclusions: AccountPinKey[] };
    assert.deepEqual(persisted.workshopExclusions.sort(), [
      `steam:${steamId}`, `steam:${knownId}`, `steam:${loginId}`, `steam:${checkId}`, 'vault:pending',
    ]);
    assert.deepEqual(coldSnapshot(), current);
  });

  test('replacing a resolved or provisional account never transfers the old Workshop exception', async () => {
    for (const id of ['primary', 'pending']) {
      const edited = await upsertAccount({ id, login: 'other-' + id, secret: 'new-password' });
      assert.ok(edited.ok);
      assert.equal((await snapshot())[id], false);
      await markLastLogin(await stored(id), '76561198000001005');
      assert.equal((await stored(id)).steamId, '76561198000001005');
    }
    const reloaded = coldSnapshot();
    assert.equal(reloaded.primary, false);
    assert.equal(reloaded.pending, false);
    assert.equal(reloaded.duplicate, true);
  });
}
