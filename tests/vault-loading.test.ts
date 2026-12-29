import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { StoredSteamAccount } from '../src/main/steam/index';
import { getSettings, getStoredAccount, listAccounts, upsertAccount } from '../src/main/store';
import { app, BrowserWindow, handlers } from './fixtures/electron';
import { steamProcessCalls } from './fixtures/steam-login';

const steamId = '76561199222784677';
const guardSteamId = '76561197960287930';
const sharedSecret = Buffer.alloc(20, 7).toString('base64');
const encode = (data: object) => Buffer.from(JSON.stringify(data)).toString('base64url');
const token = `${encode({ alg: 'EdDSA', typ: 'JWT' })}.${encode({ iss: 'steam', sub: steamId, aud: ['client', 'derive'] })}.fake_signature_for_test_only`;
const account = (id: string, fields: Partial<StoredSteamAccount>): StoredSteamAccount => ({
  id, login: id, label: id, steamId: null, authKind: 'password',
  secret: 'example-password', sharedSecret: null, note: '', createdAt: 0, lastLoginAt: null, ...fields,
});

const root = app.getPath();
await fs.mkdir(root, { recursive: true });
const steamPath = await fs.mkdtemp(join(root, 'steam-'));
const vaultPath = join(root, 'steamdock-vault.dat');
await fs.writeFile(vaultPath, 'SDJ1' + JSON.stringify({
  version: 1,
  settings: { language: 'en', steamPath, steamInvisible: 'true', unsubscribeWorkshopOnLogin: 'true' },
  accounts: [
    account('inconsistent-token', { authKind: 'token', secret: token, steamId: guardSteamId }),
    account('legacy-guard', {
      sharedSecret,
      guard: { sharedSecret, steamId: guardSteamId } as NonNullable<StoredSteamAccount['guard']>,
    }),
    account('legacy-token', { secret: token, steamId: guardSteamId, steamIdFromGuard: true }),
    account('unmarked-legacy-token', { secret: token, steamId: guardSteamId }),
    account('verified-conflicting-token', { secret: token, steamId: guardSteamId, steamIdFromGuard: false }),
    account('verified-failed-recheck', {
      steamId: guardSteamId,
      steamIdFromGuard: false,
      sharedSecret,
      guard: { sharedSecret, steamId: guardSteamId } as NonNullable<StoredSteamAccount['guard']>,
      lastCheck: {
        checkedAt: 2, status: 'bad_credentials', nickname: null, steamId: guardSteamId,
        cooldown: null, communicationCooldown: false, cs2Banned: false, gcVacCode: 0,
        vacBanned: false, vacBanAppIds: [], gameBanned: false, communityBanned: false,
        accountLocked: false, limited: null, tradeBanState: null, tradeBanExpiresAt: null,
        prime: null, cs2Level: null, gcOk: false, gcpdOk: false,
      },
    }),
  ],
}));
await import('../src/main/index');

test('non-boolean login settings never enable Invisible or Workshop cleanup', async () => {
  const settings = await getSettings();
  assert.equal(settings.steamInvisible, false);
  assert.equal(settings.unsubscribeWorkshopOnLogin, false);
});

test('a persisted token account with a conflicting JWT subject cannot touch Steam', async () => {
  const persisted = await getStoredAccount('inconsistent-token');
  assert.equal(persisted?.steamId, guardSteamId);
  const handle = handlers.get('steam:login');
  assert.ok(handle);
  const sender = BrowserWindow.current.webContents;
  assert.deepEqual(await handle({ sender, senderFrame: sender.mainFrame }, persisted?.id), {
    ok: false, error: 'SteamID mismatch. The token or maFile belongs to a different account.',
  });
  assert.deepEqual(steamProcessCalls, []);
  assert.deepEqual(await fs.readdir(steamPath), []);
});

test('legacy hydration records Guard provenance and drops it when converting a stored JWT', async () => {
  const hydrated = await getStoredAccount('legacy-guard');
  assert.equal(hydrated?.steamId, guardSteamId);
  assert.equal(hydrated?.steamIdFromGuard, true);

  const migrated = await getStoredAccount('legacy-token');
  assert.equal(migrated?.authKind, 'token');
  assert.equal(migrated?.steamId, steamId);
  assert.equal(migrated?.steamIdFromGuard, undefined);
  const unmarked = await getStoredAccount('unmarked-legacy-token');
  assert.equal(unmarked?.authKind, 'token');
  assert.equal(unmarked?.steamId, steamId);
  const verified = await getStoredAccount('verified-conflicting-token');
  assert.equal(verified?.authKind, 'token');
  assert.equal(verified?.steamId, guardSteamId);
  const sender = BrowserWindow.current.webContents;
  assert.deepEqual(await handlers.get('steam:login')!({ sender, senderFrame: sender.mainFrame }, verified?.id), {
    ok: false, error: 'SteamID mismatch. The token or maFile belongs to a different account.',
  });
  const saved = JSON.parse((await fs.readFile(vaultPath)).subarray(4).toString('utf8')) as {
    accounts: StoredSteamAccount[];
    pins: unknown;
  };
  assert.equal((await fs.readFile(vaultPath)).subarray(0, 4).toString(), 'SDV1');
  assert.deepEqual(saved.pins, { bySteamId: {}, byVaultId: {}, byGuardId: {} });
  const views = await listAccounts();
  assert.equal(views.find((a) => a.id === 'inconsistent-token')?.pinKey, 'vault:inconsistent-token');
  assert.equal(views.find((a) => a.id === unmarked?.id)?.pinKey, 'steam:' + steamId);
  assert.equal(views.find((a) => a.id === verified?.id)?.pinKey, 'vault:verified-conflicting-token');
  assert.equal(views.find((a) => a.id === 'legacy-guard')?.pinKey, 'steam:' + guardSteamId);
  assert.ok(views.every((a) => a.pinnedAt === null));
  assert.equal(saved.accounts.find((a) => a.id === hydrated?.id)?.steamIdFromGuard, true);

  const cleared = await upsertAccount({ id: 'legacy-guard', login: 'legacy-guard', secret: '', clearGuard: true });
  assert.ok(cleared.ok);
  assert.equal(cleared.account.steamId, null);

  const rechecked = await getStoredAccount('verified-failed-recheck');
  assert.equal(rechecked?.steamIdFromGuard, false);
  const recheckedCleared = await upsertAccount({
    id: 'verified-failed-recheck', login: 'verified-failed-recheck', secret: '', clearGuard: true,
  });
  assert.ok(recheckedCleared.ok);
  assert.equal(recheckedCleared.account.steamId, guardSteamId);
});
