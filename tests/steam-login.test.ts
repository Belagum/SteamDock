import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { LoginSession } from 'steam-session';
import SteamUser from 'steam-user';
import schema from 'steam-user/protobufs/generated/_load.js';
import '../src/main/index';
import { loginSteamAccount, type StoredSteamAccount } from '../src/main/steam/index';
import { parseGuardInput } from '../src/main/steam/mafile';
import { connectCacheKeys } from '../src/main/steam/connect-cache';
import { cancelPendingAuthenticator, unlinkGuardLocally } from '../src/main/steam/guard-lifecycle';
import { mergeLoginUsersVdf, writeVdfFile } from '../src/main/steam/vdf';
import { findVdfObject, parseVdf, writeVdfString } from '../src/main/steam/vdf-parse';
import { steam64ToSteam32 } from '../src/main/steam/steamid';
import type { AccountCheckResult, AccountPinRequest, AccountPinResult, AppSettings, CheckProgressEvent, GuardEntryView, LoginResult, PcSteamAccountView } from '../src/shared/types';
import {
  buildStoredGuardFromParsed,
  bulkImportAccounts,
  clearPcAccountMetadata,
  deleteAccount,
  getAllStoredAccounts,
  getGuardTarget,
  getPcChecks,
  getPcPinViews,
  getStoredAccount,
  importMafiles,
  listAccounts,
  markLastLogin,
  promoteStandaloneGuard,
  saveAccountCheck,
  saveMobileRefreshToken,
  savePcCheck,
  setAccountPin,
  updateSettings,
  upsertAccount,
} from '../src/main/store';
import { app, BrowserWindow, handlers } from './fixtures/electron';
import { steamLaunches, steamProcessCalls, steamProcessHooks } from './fixtures/steam-login';
import { emitWebSession } from './fixtures/workshop';

const steamId = '76561199222784677';
const otherSteamId = '76561197960287930';
const guard = buildStoredGuardFromParsed(parseGuardInput(Buffer.alloc(20, 7).toString('base64'))!);
const identitySecret = Buffer.alloc(20, 8).toString('base64');
const maFile = (steamid: string, extra = {}) => JSON.stringify({
  shared_secret: guard.sharedSecret, steamid, ...extra,
});
const staleLogin = { ok: false, error: 'The account was edited or deleted during sign-in.' };
const signal = () => {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
};
const check: AccountCheckResult = {
  checkedAt: 1, status: 'ok', nickname: null, steamId: null, cooldown: null,
  communicationCooldown: false, cs2Banned: false, gcVacCode: 0, vacBanned: false,
  vacBanAppIds: [], gameBanned: false, communityBanned: false, accountLocked: false,
  limited: null, tradeBanState: null, tradeBanExpiresAt: null, prime: null, cs2Level: null,
  gcOk: true, gcpdOk: true,
};

const token = (sub: string | undefined, platform: 'client' | 'mobile', jti = ''): string => {
  const encode = (data: object) => Buffer.from(JSON.stringify(data)).toString('base64url');
  return `${encode({ alg: 'EdDSA', typ: 'JWT' })}.${encode({ iss: 'steam', sub, aud: [platform, 'derive'], jti })}.fake_signature_for_test_only`;
};

const mockPasswordSignIn = (t: TestContext, beforeAuthenticated?: () => Promise<void> | void, accountName?: string) =>
  t.mock.method(LoginSession.prototype, 'startWithCredentials', async function (this: LoginSession) {
    await beforeAuthenticated?.();
    Object.defineProperties(this, {
      refreshToken: { value: token(steamId, 'client') },
      steamID: { value: { toString: () => steamId } },
      accountName: { value: accountName },
    });
    this.emit('authenticated');
    return { actionRequired: false };
  });

const ipc = (channel: string, ...args: unknown[]) => {
  const handle = handlers.get(channel);
  assert.ok(handle);
  const sender = BrowserWindow.current.webContents;
  return handle({ sender, senderFrame: sender.mainFrame }, ...args);
};

const setUpSteam = async () => {
  const root = app.getPath();
  await fs.mkdir(root, { recursive: true });
  const steamPath = await fs.mkdtemp(join(root, 'steam-'));
  await updateSettings({ steamPath, language: 'en', steamInvisible: false, unsubscribeWorkshopOnLogin: false });
  steamProcessCalls.length = 0;
  steamLaunches.length = 0;
  return steamPath;
};

const createAccount = async (login: string, guardInput?: string): Promise<StoredSteamAccount> => {
  const result = await upsertAccount({ login, secret: 'example-password', guard: guardInput });
  if (!result.ok) assert.fail(result.error);
  const stored = await getStoredAccount(result.account.id);
  assert.ok(stored);
  return stored;
};

const pcPinRequest = (id: string, pinned = true): AccountPinRequest =>
  ({ source: 'pc', id, expectedKey: `steam:${id}`, pinned });
const pinViaIpc = async (request: AccountPinRequest) => {
  const result = await ipc('pins:set', request) as AccountPinResult;
  assert.ok(result.ok && result.pinnedAt);
  return result.pinnedAt;
};
const pcRows = async () => await ipc('pc:list') as PcSteamAccountView[];
const writePcRow = (steamPath: string, login: string, id: string) =>
  mergeLoginUsersVdf(join(steamPath, 'config', 'loginusers.vdf'), login, id);

const onlinePrefs = '{ "ePersonaState": 1, "strNonFriendsAllowedToMsg": "keep", "extra": [1] }';
const localConfigPath = (steamPath: string, id = steamId) =>
  join(steamPath, 'userdata', steam64ToSteam32(id), 'config', 'localconfig.vdf');
const prefsKey = (id: string) => 'FriendStoreLocalPrefs_' + steam64ToSteam32(id);
const writeLocalConfig = async (steamPath: string, raw: string, id = steamId) => {
  const path = localConfigPath(steamPath, id);
  await writeVdfFile(path, writeVdfString({
    UserLocalConfigStore: {
      friends: { SignIntoFriends: '0' },
      WebStorage: { [prefsKey(id)]: raw },
    },
  }));
  return path;
};
const readFriendsAtLaunch = async (steamPath: string, id = steamId) => {
  const doc = parseVdf(await fs.readFile(localConfigPath(steamPath, id), 'utf8'), true);
  const friends = findVdfObject(doc, 'UserLocalConfigStore', 'friends')!;
  const storage = findVdfObject(doc, 'UserLocalConfigStore', 'WebStorage');
  return { friends, raw: storage?.[prefsKey(id)] as string | undefined };
};
const assertSingleLaunch = async () => {
  await setImmediate();
  assert.deepEqual(steamProcessCalls, ['shutdown', 'launch']);
  assert.deepEqual(steamLaunches, [{ target: 'steam://open/games', args: [] }]);
};

const startLogin = async (mode: 'token' | 'password' | 'pc', steamPath: string, t: TestContext) => {
  const login = 'friends-' + mode;
  if (mode === 'pc') {
    await writePcRow(steamPath, login, steamId);
    return () => ipc('pc:login', { steamId, login }) as Promise<LoginResult>;
  }
  if (mode === 'password') {
    const account = await createAccount(login);
    assert.equal(account.steamId, null);
    mockPasswordSignIn(t);
    return () => ipc('steam:login', account.id) as Promise<LoginResult>;
  }
  const result = await upsertAccount({ login, secret: token(steamId, 'client') });
  assert.ok(result.ok);
  return () => ipc('steam:login', result.account.id) as Promise<LoginResult>;
};

test('IPC tests start without an inherited renderer URL and the fixture supports dev startup', async () => {
  assert.equal(process.env.ELECTRON_RENDERER_URL, undefined);
  await BrowserWindow.current.loadURL('http://127.0.0.1:5173');
});

test('existing encrypted vaults recover Guard provenance without clearing verified identities', async () => {
  const legacy: StoredSteamAccount = {
    id: 'legacy', login: 'legacy', label: 'legacy', authKind: 'password', secret: 'example-password',
    sharedSecret: guard.sharedSecret, guard: { ...guard, steamId }, steamId, note: '',
    createdAt: 0, lastLoginAt: null,
  };
  const root = app.getPath();
  await fs.mkdir(root, { recursive: true });
  await fs.writeFile(join(root, 'steamdock-vault.dat'), 'SDV1' + JSON.stringify({
    version: 1,
    settings: { language: 'en' },
    accounts: [
      { ...legacy, lastCheck: { ...check, status: 'bad_credentials', steamId } },
      { ...legacy, id: 'legacy-checked', lastCheck: { ...check, steamId } },
      { ...legacy, id: 'legacy-signed-in', lastLoginAt: 1 },
    ],
  }));

  for (const id of ['legacy', 'legacy-checked', 'legacy-signed-in']) {
    const stored = await getStoredAccount(id);
    assert.equal(stored?.steamIdFromGuard, id === 'legacy', id);
    const cleared = await upsertAccount({ id, login: legacy.login, secret: '', clearGuard: true });
    assert.ok(cleared.ok);
    assert.equal(cleared.account.steamId, id === 'legacy' ? null : steamId, id);
  }
});

test('first Vault password login persists the resolved SteamID and keeps the IPC result clean', async (t) => {
  const steamPath = await setUpSteam();
  const account = await createAccount('first-login');
  assert.equal(account.steamId, null);
  const started = mockPasswordSignIn(t);

  assert.deepEqual(await ipc('steam:login', account.id), { ok: true });
  assert.equal(started.mock.callCount(), 1);
  assert.deepEqual(steamProcessCalls, ['shutdown', 'launch']);
  const persisted = await getStoredAccount(account.id);
  assert.equal(persisted?.steamId, steamId);
  assert.ok(persisted?.lastLoginAt);
  assert.match(await fs.readFile(join(steamPath, 'config', 'loginusers.vdf'), 'utf8'), new RegExp(steamId));
});

test('clearing a mistaken maFile lets the password account sign in with its real SteamID', async (t) => {
  await setUpSteam();
  const account = await createAccount('wrong-mafile');
  const fields = { id: account.id, login: account.login, secret: '' };
  assert.equal(account.steamId, null);
  assert.equal((await upsertAccount({ ...fields, guard: maFile(otherSteamId) })).ok, true);
  const attached = await getStoredAccount(account.id);
  assert.equal(attached?.steamId, otherSteamId);
  assert.equal(attached?.steamIdFromGuard, true);

  assert.equal((await upsertAccount({ ...fields, clearGuard: true })).ok, true);
  const cleared = await getStoredAccount(account.id);
  assert.equal(cleared?.steamId, null);
  assert.equal(cleared?.steamIdFromGuard, undefined);
  mockPasswordSignIn(t);
  assert.deepEqual(await ipc('steam:login', account.id), { ok: true });
  assert.equal((await getStoredAccount(account.id))?.steamId, steamId);
});

test('maFile imports, standalone linking and promotion track SteamIDs cleared by local unlink', async () => {
  const promotedSteamId = '76561197960287931';
  const bulkSteamId = '76561197960287932';
  const automaticSteamId = '76561197960287933';
  const targeted = await createAccount('targeted');
  const automatic = await createAccount('automatic');
  const standalone = await importMafiles([
    { content: maFile(otherSteamId), name: 'standalone-link.maFile', mode: 'standalone' },
    {
      content: maFile(promotedSteamId, { shared_secret: Buffer.alloc(20, 9).toString('base64') }),
      name: 'standalone-promote.maFile', mode: 'standalone',
    },
  ]);
  assert.equal(standalone.addedStandalone, 2);
  const [linkId, promoteId] = standalone.entryIds;
  const linked = await upsertAccount({ login: 'explicit-link', secret: 'password', linkStandaloneGuardId: linkId });
  const promoted = await promoteStandaloneGuard(promoteId!, { login: 'promoted', secret: 'password' });
  assert.ok(linked.ok && promoted.ok);

  assert.equal((await importMafiles([
    { content: maFile(otherSteamId), targetAccountId: targeted.id },
    { content: maFile(automaticSteamId, { account_name: automatic.login }) },
  ])).linked, 2);
  assert.equal((await bulkImportAccounts(`bulk-inline:password:${maFile(otherSteamId)}\nbulk-attach:password`, {
    mafiles: [{ name: 'bulk-attach.maFile', content: maFile(bulkSteamId) }],
  })).added, 2);

  const accounts = await getAllStoredAccounts();
  const ids = [
    targeted.id, automatic.id, linked.account.id, promoted.account.id,
    ...accounts.filter((a) => ['bulk-inline', 'bulk-attach'].includes(a.login)).map((a) => a.id),
  ];
  assert.equal(ids.length, 6);
  for (const id of ids) {
    const target = await getGuardTarget(id);
    assert.ok(target);
    assert.ok(target.steamId);
    assert.equal(target.account?.steamIdFromGuard, true, target.login);
    assert.deepEqual(await unlinkGuardLocally(target), { ok: true });
    const unlinked = await getStoredAccount(id);
    assert.equal(unlinked?.steamId, null);
    assert.equal(unlinked?.steamIdFromGuard, undefined);
  }
});

test('pc:list prefers verified SteamIDs, then matching Guard-derived identities', async () => {
  const steamPath = await setUpSteam();
  const pcSteamId = '76561197960287935';
  const canonicalLogin = 'steam-canonical-name';
  await mergeLoginUsersVdf(join(steamPath, 'config', 'loginusers.vdf'), canonicalLogin, pcSteamId);
  const exact = await createAccount(canonicalLogin.toUpperCase());
  const account = await createAccount('vault-login-alias');
  const matchingGuard = await createAccount(canonicalLogin, maFile(pcSteamId));
  const differentGuard = await createAccount('different-guard-login', maFile(pcSteamId));
  assert.equal(differentGuard.steamIdFromGuard, true);
  assert.ok(await saveAccountCheck(account, { ...check, steamId: pcSteamId, nickname: 'Verified nickname' }));
  const row = async () => {
    const rows = await ipc('pc:list') as PcSteamAccountView[];
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.login, canonicalLogin);
    return rows[0]!;
  };
  const linked = await row();
  assert.equal(linked.vaultAccountId, account.id);
  assert.equal(linked.lastCheck?.nickname, 'Verified nickname');

  await markLastLogin(exact, pcSteamId);
  assert.equal((await row()).vaultAccountId, exact.id);
  await deleteAccount(exact.id);
  await deleteAccount(account.id);
  assert.equal((await row()).vaultAccountId, matchingGuard.id);
  await deleteAccount(matchingGuard.id);
  assert.equal((await row()).vaultAccountId, null);
});

test('promoting a standalone Guard with a JWT requires a SteamID subject in the token', async () => {
  const promotedSteamId = '76561197960287934';
  const imported = await importMafiles([{
    content: maFile(promotedSteamId, { account_name: 'guard-promotion' }),
    name: 'promotion.maFile', mode: 'standalone',
  }]);
  const [id] = imported.entryIds;
  assert.ok(id);
  const jwt = token(undefined, 'client');
  for (const input of [{ login: 'guard-promotion', secret: jwt }, { login: jwt, secret: '' }]) {
    const rejected = await promoteStandaloneGuard(id, input);
    assert.equal(rejected.ok, false);
    if (!rejected.ok) assert.match(rejected.error, /Token does not contain SteamID64/);
  }
  const accepted = await promoteStandaloneGuard(id, { login: 'guard-promotion', secret: token(promotedSteamId, 'client') });
  assert.ok(accepted.ok);
  assert.equal(accepted.account.steamId, promotedSteamId);
});

test('locally discarding a pending maFile also clears its unverified SteamID', async () => {
  const account = await createAccount('discard-pending', maFile(otherSteamId, { fully_enrolled: false }));
  const target = await getGuardTarget(account.id);
  assert.ok(target?.guard?.pendingFinalize);
  assert.equal(account.steamIdFromGuard, true);
  assert.deepEqual(await cancelPendingAuthenticator(target, true), { ok: true });
  assert.equal((await getStoredAccount(account.id))?.steamId, null);
});

test('a saved check with a SteamID and a token conversion both establish verified provenance', async () => {
  const checked = await createAccount('checked-guard', maFile(steamId));
  assert.ok(await saveAccountCheck(checked, check));
  assert.equal((await getStoredAccount(checked.id))?.steamIdFromGuard, true);
  assert.ok(await saveAccountCheck(checked, { ...check, steamId }));

  const converted = await createAccount('converted-guard', maFile(steamId));
  assert.equal(converted.steamIdFromGuard, true);
  assert.ok((await upsertAccount({ id: converted.id, login: converted.login, secret: token(steamId, 'client') })).ok);

  assert.equal((await getStoredAccount(checked.id))?.steamIdFromGuard, false);
  assert.equal((await getStoredAccount(converted.id))?.steamIdFromGuard, undefined);
  for (const account of [checked, converted]) {
    const cleared = await upsertAccount({ id: account.id, login: account.login, secret: '', clearGuard: true });
    assert.ok(cleared.ok);
    assert.equal(cleared.account.steamId, steamId);
  }
});

test('account checks reject conflicting identities and preserve Guard provenance on failure', async () => {
  const verified = await createAccount('check-verified');
  await markLastLogin(verified, steamId);
  const attached = await createAccount('check-attached', maFile(steamId));
  const unresolved = await createAccount('check-unresolved');
  for (const account of [verified, attached]) {
    const before = await getStoredAccount(account.id);
    assert.equal(await saveAccountCheck(account, { ...check, steamId: otherSteamId }), null);
    assert.deepEqual(await getStoredAccount(account.id), before);
  }

  for (const status of ['bad_credentials', 'needs_guard', 'rate_limited', 'error'] as const) {
    const failed = { ...check, status, steamId };
    for (const account of [attached, unresolved]) {
      assert.deepEqual((await saveAccountCheck(account, failed))?.result, failed);
      const saved = await getStoredAccount(account.id);
      assert.equal(saved?.steamId, account.steamId);
      assert.equal(saved?.steamIdFromGuard, account.steamIdFromGuard);
      assert.deepEqual(saved?.lastCheck, failed);
    }
  }
});

test('Vault password login succeeds with matching Guard identity and mobile refresh subject', async (t) => {
  await setUpSteam();
  const account = await createAccount('matching-guard', JSON.stringify({
    shared_secret: guard.sharedSecret,
    steamid: steamId,
    Session: { SteamID: steamId, RefreshToken: token(steamId, 'mobile') },
  }));
  assert.equal(account.guard?.steamId, steamId);
  assert.equal(account.guard?.mobileRefreshToken, token(steamId, 'mobile'));
  mockPasswordSignIn(t);
  assert.deepEqual(await ipc('steam:login', account.id), { ok: true });
  assert.equal((await getStoredAccount(account.id))?.steamId, steamId);
  assert.ok((await getStoredAccount(account.id))?.lastLoginAt);
  assert.equal((await getStoredAccount(account.id))?.steamIdFromGuard, false);
  const target = await getGuardTarget(account.id);
  assert.ok(target);
  assert.deepEqual(await unlinkGuardLocally(target), { ok: true });
  assert.equal((await getStoredAccount(account.id))?.steamId, steamId);
});

test('a password login rejects each conflicting SteamID source before changing Steam', async (t) => {
  const customSteamPath = await setUpSteam();
  const account = await createAccount('conflicting-identity');
  const started = mockPasswordSignIn(t);
  const cases = [
    { ...account, steamId: otherSteamId },
    { ...account, guard: { ...guard, steamId: otherSteamId } },
    { ...account, guard: { ...guard, steamId, mobileRefreshToken: token(otherSteamId, 'mobile') } },
  ];
  for (const snapshot of cases) {
    const steps: string[] = [];
    assert.deepEqual(await loginSteamAccount({
      account: snapshot,
      customSteamPath,
      invisible: false,
      onProgress: (event) => steps.push(event.step),
      askGuardCode: async () => null,
      signal: new AbortController().signal,
    }), { ok: false, error: 'SteamID mismatch. The token or maFile belongs to a different account.' });
    assert.deepEqual(steps, ['acquiring-token']);
  }
  assert.equal(started.mock.callCount(), cases.length);
  assert.deepEqual(steamProcessCalls, []);
  assert.deepEqual(await fs.readdir(customSteamPath), []);
});

test('canceling Vault password login discards a late SteamID', async (t) => {
  const steamPath = await setUpSteam();
  const account = await createAccount('canceled-login');
  const started = mockPasswordSignIn(t, () => { ipc('steam:cancel-login'); });
  assert.deepEqual(await ipc('steam:login', account.id), { ok: false, error: 'Sign-in canceled' });
  assert.equal(started.mock.callCount(), 1);
  assert.deepEqual(await getStoredAccount(account.id), account);
  assert.deepEqual(steamProcessCalls, []);
  assert.deepEqual(await fs.readdir(steamPath), []);
});

test('canceling before launch rolls back Steam files and leaves the Vault account unchanged', async (t) => {
  const steamPath = await setUpSteam();
  const account = await createAccount('canceled-before-launch');
  mockPasswordSignIn(t);
  await updateSettings({ steamInvisible: true });
  const localConfig = await writeLocalConfig(steamPath, onlinePrefs);
  const localOriginal = await fs.readFile(localConfig);
  const registry = join(steamPath, 'registry.vdf');
  const original = '"Registry"\n{\n}\n';
  await fs.writeFile(registry, original);
  t.mock.method(BrowserWindow.current.webContents, 'send', (_name: string, event: { step?: string }) => {
    if (event.step === 'launching-steam') ipc('steam:cancel-login');
  });

  assert.deepEqual(await ipc('steam:login', account.id), { ok: false, error: 'Sign-in canceled' });
  assert.deepEqual(await getStoredAccount(account.id), account);
  assert.deepEqual(steamProcessCalls, ['shutdown']);
  assert.deepEqual(await fs.readFile(localConfig), localOriginal);
  assert.equal(await fs.readFile(registry, 'utf8'), original);
  await assert.rejects(fs.access(join(steamPath, 'config', 'loginusers.vdf')), { code: 'ENOENT' });
});

test('changing the password during authentication aborts before encrypting or touching Steam', async (t) => {
  const steamPath = await setUpSteam();
  const account = await createAccount('edited-during-login');
  const steps: string[] = [];
  t.mock.method(BrowserWindow.current.webContents, 'send', (_name: string, event: { step?: string }) => {
    if (event.step) steps.push(event.step);
  });
  mockPasswordSignIn(t, async () => {
    const edit = await upsertAccount({ id: account.id, login: account.login, secret: 'new-password' });
    assert.equal(edit.ok, true);
  });

  assert.deepEqual(await ipc('steam:login', account.id), staleLogin);
  assert.deepEqual(steps, ['acquiring-token']);
  assert.deepEqual(steamProcessCalls, []);
  assert.deepEqual(await fs.readdir(steamPath), []);
  const current = await getStoredAccount(account.id);
  assert.equal(current?.secret, 'new-password');
  assert.equal(current?.steamId, null);
  assert.equal(current?.lastLoginAt, null);
});

for (const replacement of [null, token(steamId, 'mobile', 'new')]) {
  test(`${replacement ? 'replacing' : 'removing'} the mobile token during authentication aborts sign-in`, async (t) => {
    const steamPath = await setUpSteam();
    const login = replacement ? 'replace-mobile' : 'remove-mobile';
    const mobileToken = token(steamId, 'mobile');
    const account = await createAccount(login, maFile(steamId, { Session: { RefreshToken: mobileToken } }));
    assert.equal(account.guard?.mobileRefreshToken, mobileToken);
    await markLastLogin(account, steamId);
    const snapshot = await getStoredAccount(account.id);
    assert.ok(snapshot?.lastLoginAt);
    mockPasswordSignIn(t, async () => {
      assert.equal(await saveMobileRefreshToken(account.id, replacement), true);
    });

    assert.deepEqual(await ipc('steam:login', account.id), staleLogin);
    assert.deepEqual(steamProcessCalls, []);
    assert.deepEqual(await fs.readdir(steamPath), []);
    await markLastLogin(snapshot, steamId);
    const current = await getStoredAccount(account.id);
    assert.equal(current?.guard?.mobileRefreshToken, replacement);
    assert.equal(current?.lastLoginAt, snapshot.lastLoginAt);
  });
}

test('deleting the account during authentication aborts sign-in', async (t) => {
  const steamPath = await setUpSteam();
  const account = await createAccount('deleted-during-login');
  mockPasswordSignIn(t, () => deleteAccount(account.id));
  assert.deepEqual(await ipc('steam:login', account.id), staleLogin);
  assert.deepEqual(steamProcessCalls, []);
  assert.deepEqual(await fs.readdir(steamPath), []);
});

test('case-only login, metadata and identity-secret edits during auth survive a successful sign-in', async (t) => {
  await setUpSteam();
  const account = await createAccount('metadata-edit', guard.sharedSecret);
  mockPasswordSignIn(t, async () => {
    const edited = await upsertAccount({
      id: account.id, login: 'Metadata-Edit', secret: '', note: 'new note', label: 'New label',
      guard: JSON.stringify({ shared_secret: guard.sharedSecret, identity_secret: identitySecret }),
    });
    assert.equal(edited.ok, true);
  });
  assert.deepEqual(await ipc('steam:login', account.id), { ok: true });
  const current = await getStoredAccount(account.id);
  assert.equal(current?.login, 'Metadata-Edit');
  assert.equal(current?.note, 'new note');
  assert.equal(current?.label, 'New label');
  assert.equal(current?.guard?.identitySecret, identitySecret);
  assert.equal(current?.steamId, steamId);
  assert.ok(current?.lastLoginAt);
});

test('pre-launch verification waits for a pending vault write before rolling back Steam files', async (t) => {
  const steamPath = await setUpSteam();
  const account = await createAccount('edited-before-launch');
  mockPasswordSignIn(t);
  const registry = join(steamPath, 'registry.vdf');
  const original = '"Registry"\n{\n}\n';
  await fs.writeFile(registry, original);
  const writing = signal();
  const release = signal();
  const launching = signal();
  const vaultPath = join(app.getPath(), 'steamdock-vault.dat');
  const rename = fs.rename;
  t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (to === vaultPath) {
      writing.resolve();
      await release.promise;
    }
    await rename(from, to);
  });
  t.mock.method(BrowserWindow.current.webContents, 'send', (_name: string, event: { step?: string }) => {
    if (event.step === 'launching-steam') launching.resolve();
  });
  let edit: ReturnType<typeof upsertAccount> | undefined;
  t.mock.method(steamProcessHooks, 'afterShutdown', async () => {
    edit = upsertAccount({ id: account.id, login: account.login, secret: 'new-password' });
    await writing.promise;
    return true;
  });
  const login = ipc('steam:login', account.id) as Promise<{ error?: string }>;
  try {
    await Promise.race([launching.promise, login]);
    await setImmediate();
    assert.deepEqual(steamProcessCalls, ['shutdown']);
  } finally {
    release.resolve();
    assert.equal((await edit)?.ok, true);
    await login;
  }
  assert.match(String((await login).error), /edited or deleted during sign-in/);
  assert.deepEqual(steamProcessCalls, ['shutdown']);
  assert.equal(await fs.readFile(registry, 'utf8'), original);
  await assert.rejects(fs.access(join(steamPath, 'config', 'loginusers.vdf')), { code: 'ENOENT' });
  assert.equal((await getStoredAccount(account.id))?.lastLoginAt, null);
});

test('markLastLogin skips deleted, edited, and conflicting accounts and preserves concurrent metadata', async () => {
  const snapshot = await createAccount('snapshot');
  for (const stale of [
    { ...snapshot, login: 'earlier-login' },
    { ...snapshot, authKind: 'token' as const },
    { ...snapshot, secret: 'earlier-password' },
    { ...snapshot, sharedSecret: guard.sharedSecret },
  ]) {
    await markLastLogin(stale, steamId);
    assert.deepEqual(await getStoredAccount(snapshot.id), snapshot);
  }

  const edit = await upsertAccount({ id: snapshot.id, login: snapshot.login, secret: '', note: 'new note' });
  assert.equal(edit.ok, true);
  await markLastLogin(snapshot, otherSteamId);
  const current = await getStoredAccount(snapshot.id);
  assert.equal(current?.steamId, otherSteamId);
  assert.equal(current?.note, 'new note');
  await markLastLogin(snapshot, steamId);
  assert.deepEqual(await getStoredAccount(snapshot.id), current);

  await deleteAccount(snapshot.id);
  await markLastLogin(snapshot, steamId);
  assert.equal(await getStoredAccount(snapshot.id), null);
});

test('IPC pins require the main frame and current identities, and duplicate logins remain independent', async () => {
  const steamPath = await setUpSteam();
  const known = '76561198000001611';
  const login = 'duplicated-pin-login';
  await writePcRow(steamPath, login, known);
  const guarded = await createAccount('known-pin-login', maFile(known));
  const duplicate = await createAccount(login, guard.sharedSecret);
  const duplicate2 = await createAccount(login, guard.sharedSecret);
  const request = pcPinRequest(known);
  const handle = handlers.get('pins:set')!;
  const sender = BrowserWindow.current.webContents;
  assert.throws(() => handle({ sender, senderFrame: {} }, request), /Unauthorized IPC sender/);
  for (const invalid of [null, [], { ...request, pinned: 1 }, { ...request, expectedKey: 'steam:1' },
    pcPinRequest(known + '\n'),
    { ...request, expectedLogin: login }]) {
    assert.deepEqual(await ipc('pins:set', invalid), { ok: false, error: 'Invalid account pin request' });
  }
  const at = await pinViaIpc(request);
  assert.equal((await pcRows()).find((row) => row.steamId === known)?.pinnedAt, at);
  const views = await ipc('guard:list') as GuardEntryView[];
  assert.equal(views.find((row) => row.id === guarded.id)?.pinnedAt, at);
  const inferred = views.find((row) => row.id === duplicate.id);
  assert.equal(inferred?.pcSteamId, known);
  assert.equal(inferred?.pinKey, `vault:${duplicate.id}`);
  assert.equal(inferred?.pinnedAt, null);
  const request2 = {
    source: 'guard', id: duplicate.id, expectedKey: `vault:${duplicate.id}`,
    expectedLogin: `  ${login.toUpperCase()}  `, pinned: true,
  } as const;
  for (const stale of [{ ...request2, expectedLogin: 'changed-login' },
    { ...request2, expectedKey: request.expectedKey }, pcPinRequest('76561198000001619')]) {
    assert.match((await ipc('pins:set', stale) as { error: string }).error, /changed or is no longer available/);
  }
  const secondAt = await pinViaIpc(request2);
  const vault = await listAccounts();
  assert.equal(vault.find((row) => row.id === duplicate.id)?.pinnedAt, secondAt);
  assert.equal(vault.find((row) => row.id === duplicate2.id)?.pinnedAt, null);
  assert.equal(vault.find((row) => row.id === guarded.id)?.pinnedAt, at);
});

test('PC pins survive session loss, retire on row removal, and stay shared with saved accounts', async () => {
  const steamPath = await setUpSteam();
  const onlyPc = '76561198000001612';
  const shared = '76561198000001613';
  const standaloneSid = '76561198000001617';
  const login = 'pc-only-pin';
  await writePcRow(steamPath, login, onlyPc);
  await writePcRow(steamPath, 'shared-pc-pin', shared);
  await writePcRow(steamPath, 'standalone-pc-pin', standaloneSid);
  await writeVdfFile(join(steamPath, 'local.vdf'), writeVdfString({
    MachineUserConfigStore: { Software: { Valve: { Steam: { ConnectCache: { [connectCacheKeys(login)[0]!]: 'cached' } } } } },
  }));
  const at = await pinViaIpc(pcPinRequest(onlyPc));
  assert.equal((await pcRows()).find((row) => row.steamId === onlyPc)?.hasSavedSession, true);
  await fs.unlink(join(steamPath, 'local.vdf'));
  assert.equal((await pcRows()).find((row) => row.steamId === onlyPc)?.hasSavedSession, false);
  assert.equal((await pcRows()).find((row) => row.steamId === onlyPc)?.pinnedAt, at);
  await savePcCheck(onlyPc, { ...check, steamId: onlyPc });
  assert.deepEqual(await ipc('pc:remove', { steamId: onlyPc, login }), { ok: true });
  assert.equal((await getPcChecks())[onlyPc], undefined);
  assert.equal((await getPcPinViews())(onlyPc).pinnedAt, null);
  assert.ok(!(await pcRows()).some((row) => row.steamId === onlyPc));
  assert.equal((await ipc('pins:set', pcPinRequest(onlyPc, false)) as AccountPinResult).ok, false);

  const sharedAccount = await createAccount('shared-pc-pin', maFile(shared));
  const sharedAt = await pinViaIpc(pcPinRequest(shared));
  assert.deepEqual(await ipc('pc:remove', { steamId: shared, login: 'shared-pc-pin' }), { ok: true });
  assert.equal((await listAccounts()).find((row) => row.id === sharedAccount.id)?.pinnedAt, sharedAt);
  assert.equal((await ipc('guard:list') as GuardEntryView[]).find((row) => row.id === sharedAccount.id)?.pinnedAt, sharedAt);
  await deleteAccount(sharedAccount.id);
  assert.equal((await getPcPinViews())(shared).pinnedAt, null);

  const standalone = await importMafiles([{
    content: maFile(standaloneSid, { account_name: 'standalone-pc-pin' }), mode: 'standalone',
  }]);
  const standaloneAt = await pinViaIpc(pcPinRequest(standaloneSid));
  assert.deepEqual(await ipc('pc:remove', { steamId: standaloneSid, login: 'standalone-pc-pin' }), { ok: true });
  assert.equal((await ipc('guard:list') as GuardEntryView[]).find((row) => row.id === standalone.entryIds[0])?.pinnedAt, standaloneAt);
  await unlinkGuardLocally((await getGuardTarget(standalone.entryIds[0]!))!);
  assert.equal((await getPcPinViews())(standaloneSid).pinnedAt, null);
});

test('a pin request queued behind an identity edit checks the newly committed target', async (t) => {
  const original = await createAccount('before-pin-identity-edit');
  const renaming = signal();
  const resume = signal();
  const rename = fs.rename;
  t.mock.method(fs, 'rename', async (from: string, to: string) => {
    renaming.resolve();
    await resume.promise;
    await rename(from, to);
  });
  const edit = upsertAccount({ id: original.id, login: 'after-pin-identity-edit', secret: 'different-password' });
  await renaming.promise;
  const pin = ipc('pins:set', {
    source: 'vault', id: original.id, expectedKey: `vault:${original.id}`, expectedLogin: original.login, pinned: true,
  });
  resume.resolve();
  assert.ok((await edit).ok);
  const result = await pin as AccountPinResult;
  assert.ok(!result.ok);
  assert.match(result.error, /changed or is no longer available/);
  assert.equal((await listAccounts()).find((row) => row.id === original.id)?.pinnedAt, null);
});

test('PC metadata failure reports successful row removal and keeps metadata atomic for retry', async (t) => {
  const steamPath = await setUpSteam();
  const sid = '76561198000001614';
  const login = 'partial-pc-remove';
  await writePcRow(steamPath, login, sid);
  const at = await pinViaIpc(pcPinRequest(sid));
  await savePcCheck(sid, { ...check, steamId: sid });
  const rename = fs.rename;
  const failure = t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (to.endsWith('steamdock-vault.dat')) throw new Error('test vault rename failure');
    await rename(from, to);
  });
  assert.deepEqual(await ipc('pc:remove', { steamId: sid, login }), {
    ok: false, removed: true, error: 'The account was removed from Steam, but SteamDock could not clear its saved metadata.',
  });
  assert.ok(!(await pcRows()).some((row) => row.steamId === sid));
  assert.equal((await getPcPinViews())(sid).pinnedAt, at);
  assert.ok((await getPcChecks())[sid]);
  failure.mock.restore();
  assert.deepEqual(await ipc('pc:remove', { steamId: sid, login }), { ok: true });
  assert.equal((await getPcPinViews())(sid).pinnedAt, null);
  assert.equal((await getPcChecks())[sid], undefined);
});

test('a late VDF failure requests a rescan after removing the loginusers row', async (t) => {
  const steamPath = await setUpSteam();
  const steamId = '76561198000001620';
  const login = 'vdf-partial-remove';
  await writePcRow(steamPath, login, steamId);
  const readFile = fs.readFile;
  t.mock.method(fs, 'readFile', async (...args: Parameters<typeof fs.readFile>) => {
    if (args[0] === join(steamPath, 'local.vdf')) throw new Error('test local VDF failure');
    return readFile(...args);
  });
  assert.deepEqual(await ipc('pc:remove', { steamId, login }), {
    ok: false, rescan: true, error: 'Failed to remove account: failed to read local.vdf: test local VDF failure',
  });
  assert.ok(!(await pcRows()).some((row) => row.steamId === steamId));
});

test('clearing absent PC metadata never rewrites a Vault-only pin', async (t) => {
  const sid = '76561198000001621';
  const account = await createAccount('pc-cleanup-no-op', maFile(sid));
  const pin = await setAccountPin({
    source: 'vault', id: account.id, expectedKey: `steam:${sid}`, expectedLogin: account.login, pinned: true,
  });
  assert.ok(pin.ok && pin.pinnedAt);
  const rename = t.mock.method(fs, 'rename', async () => { throw new Error('unexpected vault rewrite'); });
  await clearPcAccountMetadata(sid);
  await clearPcAccountMetadata('76561198000001622');
  assert.equal(rename.mock.callCount(), 0);
  assert.equal((await getPcPinViews())(sid).pinnedAt, pin.pinnedAt);
});

test('unlinking a standalone Guard on PC retains a previously Vault-only pin', async () => {
  const steamPath = await setUpSteam();
  const sid = '76561198000001623';
  const login = 'unlink-guard-on-pc';
  const { entryIds: [id] } = await importMafiles([{ content: maFile(sid, { account_name: login }), mode: 'standalone' }]);
  assert.ok(id);
  const at = await pinViaIpc({ source: 'guard', id, expectedKey: `steam:${sid}`, expectedLogin: login, pinned: true });
  await writePcRow(steamPath, login, sid);
  await ipc('guard:unlink-local', id);
  assert.equal(await getGuardTarget(id), null);
  assert.equal((await pcRows()).find((row) => row.steamId === sid)?.pinnedAt, at);
  assert.deepEqual(await ipc('pc:remove', { steamId: sid, login }), { ok: true });
  assert.equal((await getPcPinViews())(sid).pinnedAt, null);
});

test('Vault deletion holds PC presence stable until its pin change commits', async (t) => {
  const steamPath = await setUpSteam();
  const sid = '76561198000001624';
  const account = await createAccount('delete-during-pc-removal', maFile(sid));
  await pinViaIpc({
    source: 'vault', id: account.id, expectedKey: `steam:${sid}`, expectedLogin: account.login, pinned: true,
  });
  await writePcRow(steamPath, account.login, sid);
  const started = signal();
  const resume = signal();
  const readFile = fs.readFile;
  let scanned = false;
  t.mock.method(fs, 'readFile', async (...args: Parameters<typeof fs.readFile>) => {
    const raw = await readFile(...args);
    if (!scanned && args[0] === join(steamPath, 'config', 'loginusers.vdf')) {
      scanned = true;
      started.resolve();
      await resume.promise;
    }
    return raw;
  });
  const deletion = ipc('accounts:delete', account.id);
  await started.promise;
  const removal = ipc('pc:remove', { steamId: sid, login: account.login });
  try {
    await setImmediate();
    assert.deepEqual(steamProcessCalls, []);
  } finally {
    resume.resolve();
    await deletion;
    assert.deepEqual(await removal, { ok: true });
  }
  assert.equal(await getStoredAccount(account.id), null);
  assert.equal((await getPcPinViews())(sid).pinnedAt, null);
});

test('single and bulk Vault checks emit committed progress when the PC check write fails', async (t) => {
  await setUpSteam();
  const sid = '76561198000001625';
  const login = 'check-with-pc-write-failure';
  const created = await upsertAccount({ login, secret: token(sid, 'mobile') });
  assert.ok(created.ok);
  const { id, pinKey } = created.account;
  const pinnedAt = await pinViaIpc({ source: 'vault', id, expectedKey: pinKey, expectedLogin: login, pinned: true });
  const sent: CheckProgressEvent[] = [];
  t.mock.method(BrowserWindow.current.webContents, 'send', (channel: string, event: CheckProgressEvent) => {
    if (channel === 'steam:check-progress') sent.push(event);
  });
  const rename = fs.rename;
  let writes = 0;
  t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (to.endsWith('steamdock-vault.dat') && ++writes % 2 === 0) throw new Error('test PC check write failure');
    await rename(from, to);
  });
  const single = await ipc('steam:check-account', id) as AccountCheckResult;
  assert.equal(single.status, 'needs_guard');
  assert.deepEqual(await ipc('steam:check-all', [id]), { checked: 1, total: 1, canceled: false });
  assert.equal(writes, 4);
  assert.deepEqual(sent.map((event) => [event.bulk, event.state]), [
    [false, 'checking'], [false, 'error'], [true, 'checking'], [true, 'error'],
  ]);
  for (const event of [sent[1], sent[3]]) {
    assert.equal(event?.accountId, id);
    assert.equal(event?.result?.status, 'needs_guard');
    assert.equal(event?.pcResult, undefined);
    assert.deepEqual(event?.vaultAccount, { steamId: sid, pinKey, pinnedAt, pinKeyChanged: false });
  }
  assert.equal((await getPcChecks())[sid], undefined);
});

test('verified login and check migrate Vault record pins and retain newer PC pins', async () => {
  const steamPath = await setUpSteam();
  for (const [action, sid] of [['login', '76561198000001615'], ['check', '76561198000001616']] as const) {
    const account = await createAccount('learn-pin-' + action);
    const pin = await pinViaIpc({
      source: 'vault', id: account.id, expectedKey: `vault:${account.id}`, expectedLogin: account.login, pinned: true,
    });
    await writePcRow(steamPath, account.login, sid);
    const pcAt = action === 'check' ? await pinViaIpc(pcPinRequest(sid)) : pin;
    if (action === 'login') await markLastLogin(account, sid);
    else {
      const saved = await saveAccountCheck(account, { ...check, steamId: sid });
      assert.deepEqual(saved?.vaultAccount, { steamId: sid, pinKey: `steam:${sid}`, pinnedAt: pcAt, pinKeyChanged: true });
    }
    const row = (await listAccounts()).find((row) => row.id === account.id);
    assert.equal(row?.pinKey, 'steam:' + sid);
    assert.equal(row?.pinnedAt, pcAt);
    assert.equal((await pcRows()).find((pc) => pc.steamId === sid)?.pinnedAt, pcAt);
    await ipc('accounts:delete', account.id);
    assert.equal((await getPcPinViews())(sid).pinnedAt, pcAt);
    assert.deepEqual(await ipc('pc:remove', { steamId: sid, login: account.login }), { ok: true });
    assert.equal((await getPcPinViews())(sid).pinnedAt, null);
  }
});

for (const mode of ['token', 'password', 'pc'] as const) {
  for (const scenario of ['existing', 'missing', 'disabled'] as const) {
    test(`${mode} login applies Invisible preferences before launch with ${scenario} settings`, async (t) => {
      const steamPath = await setUpSteam();
      const login = await startLogin(mode, steamPath, t);
      if (scenario !== 'missing') await writeLocalConfig(steamPath, onlinePrefs);
      const invisible = scenario !== 'disabled';
      await updateSettings({ steamInvisible: invisible });
      t.mock.method(steamProcessHooks, 'beforeLaunch', async () => {
        const { friends, raw } = await readFriendsAtLaunch(steamPath);
        assert.equal(friends.SignIntoFriends, invisible ? '1' : '0');
        assert.equal(friends.ePersonaState, undefined);
        if (invisible) {
          assert.deepEqual(JSON.parse(raw!), scenario === 'missing'
            ? { ePersonaState: 7, strNonFriendsAllowedToMsg: '' }
            : { ePersonaState: 7, strNonFriendsAllowedToMsg: 'keep', extra: [1] });
        } else {
          assert.equal(raw, onlinePrefs);
        }
      });

      assert.deepEqual(await login(), { ok: true });
      await assertSingleLaunch();
    });
  }

  test(`${mode} login returns a structured error when Steam shutdown cannot be confirmed`, async (t) => {
    const steamPath = await setUpSteam();
    const login = await startLogin(mode, steamPath, t);
    await updateSettings({ steamInvisible: true });
    const path = await writeLocalConfig(steamPath, onlinePrefs);
    const original = await fs.readFile(path);
    t.mock.method(steamProcessHooks, 'afterShutdown', async () => false);

    assert.deepEqual(await login(), {
      ok: false,
      error: 'Failed to close Steam — click Exit Steam manually and try again',
    });
    assert.deepEqual(await fs.readFile(path), original);
    assert.deepEqual(steamProcessCalls, ['shutdown']);
    assert.deepEqual(steamLaunches, []);
  });
}

test('switching from account A to B keeps A\'s localconfig untouched', async (t) => {
  const steamPath = await setUpSteam();
  const loginA = await startLogin('pc', steamPath, t);
  await updateSettings({ steamInvisible: true });
  assert.deepEqual(await loginA(), { ok: true });
  const originalA = await fs.readFile(localConfigPath(steamPath));
  await writePcRow(steamPath, 'friends-other', otherSteamId);
  await writeLocalConfig(steamPath, onlinePrefs, otherSteamId);
  steamProcessCalls.length = 0;
  steamLaunches.length = 0;
  t.mock.timers.enable({ apis: ['setTimeout'] });

  assert.deepEqual(await ipc('pc:login', { steamId: otherSteamId, login: 'friends-other' }), { ok: true });
  t.mock.timers.tick(60_000);
  assert.deepEqual(await fs.readFile(localConfigPath(steamPath)), originalA);
  assert.equal(JSON.parse((await readFriendsAtLaunch(steamPath, otherSteamId)).raw!).ePersonaState, 7);
  await assertSingleLaunch();
});

test('the merge uses the localconfig Steam flushes during shutdown', async (t) => {
  const steamPath = await setUpSteam();
  const login = await startLogin('pc', steamPath, t);
  await updateSettings({ steamInvisible: true });
  await writeLocalConfig(steamPath, '{"ePersonaState":1,"old":true}');
  t.mock.method(steamProcessHooks, 'afterShutdown', async () => {
    await writeLocalConfig(steamPath, '{"ePersonaState":1,"fromShutdown":true}');
    return true;
  });
  t.mock.method(steamProcessHooks, 'beforeLaunch', async () => {
    const { raw } = await readFriendsAtLaunch(steamPath);
    assert.deepEqual(JSON.parse(raw!), { ePersonaState: 7, fromShutdown: true });
  });
  assert.deepEqual(await login(), { ok: true });
  await assertSingleLaunch();
});

test('malformed target preferences abort the transaction before launch', async (t) => {
  const steamPath = await setUpSteam();
  const login = await startLogin('token', steamPath, t);
  await updateSettings({ steamInvisible: true });
  const path = await writeLocalConfig(steamPath, '{invalid');
  const original = await fs.readFile(path);
  const result = await login();
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /Invalid JSON in FriendStoreLocalPrefs/);
  assert.deepEqual(await fs.readFile(path), original);
  assert.deepEqual(steamProcessCalls, ['shutdown']);
  assert.deepEqual(steamLaunches, []);
});

test('failure writing a later VDF restores the original localconfig', async (t) => {
  const steamPath = await setUpSteam();
  const login = await startLogin('token', steamPath, t);
  await updateSettings({ steamInvisible: true });
  const path = await writeLocalConfig(steamPath, onlinePrefs);
  const original = await fs.readFile(path);
  const rename = fs.rename;
  const configPath = join(steamPath, 'config', 'config.vdf');
  t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (to === configPath) {
      assert.equal(JSON.parse((await readFriendsAtLaunch(steamPath)).raw!).ePersonaState, 7);
      throw new Error('test config.vdf write failure');
    }
    await rename(from, to);
  });

  const result = await login();
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /test config.vdf write failure/);
  assert.deepEqual(await fs.readFile(path), original);
  assert.deepEqual(steamProcessCalls, ['shutdown']);
});

for (const existing of [true, false]) {
  test(`launch failure ${existing ? 'restores an existing' : 'removes a newly created'} localconfig`, async (t) => {
    const steamPath = await setUpSteam();
    const login = await startLogin('token', steamPath, t);
    await updateSettings({ steamInvisible: true });
    const path = localConfigPath(steamPath);
    const original = existing ? await fs.readFile(await writeLocalConfig(steamPath, onlinePrefs)) : null;
    t.mock.method(steamProcessHooks, 'beforeLaunch', async () => {
      assert.equal(JSON.parse((await readFriendsAtLaunch(steamPath)).raw!).ePersonaState, 7);
      throw new Error('test launch failure');
    });

    const result = await login();
    assert.equal(result.ok, false);
    assert.match(result.error ?? '', /test launch failure/);
    if (original) assert.deepEqual(await fs.readFile(path), original);
    else await assert.rejects(fs.access(path), { code: 'ENOENT' });
    await assertSingleLaunch();
  });
}

test('invalid Steam accounts are rejected before shutdown in the Vault and On PC', async () => {
  const steamPath = await setUpSteam();
  for (const id of ['76561197960265728', '76561202255233024']) {
    const added = await upsertAccount({ login: 'invalid-' + id, secret: token(id, 'client') });
    assert.ok(added.ok);
    assert.deepEqual(await ipc('steam:login', added.account.id), { ok: false, error: 'Invalid Steam account ID' });
    assert.deepEqual(await ipc('pc:login', { steamId: id, login: 'invalid' }), {
      ok: false, error: 'Invalid Steam account ID',
    });
  }
  assert.deepEqual(await ipc('pc:login', { steamId: 'abc', login: 'invalid' }), {
    ok: false, error: 'Invalid Steam account ID',
  });
  assert.deepEqual(steamProcessCalls, []);
  assert.deepEqual(await fs.readdir(steamPath), []);
});

for (const mode of ['token', 'pc'] as const) {
  for (const invisible of [true, false]) {
    test(`${mode} login waits for a pending Invisible save to ${invisible}`, async (t) => {
      const steamPath = await setUpSteam();
      const login = await startLogin(mode, steamPath, t);
      await updateSettings({ steamInvisible: !invisible });
      await writeLocalConfig(steamPath, onlinePrefs);
      const writing = signal();
      const release = signal();
      const vaultPath = join(app.getPath(), 'steamdock-vault.dat');
      const rename = fs.rename;
      t.mock.method(fs, 'rename', async (from: string, to: string) => {
        if (to === vaultPath) {
          writing.resolve();
          await release.promise;
        }
        await rename(from, to);
      });
      const save = ipc('settings:update', { steamInvisible: invisible });
      await writing.promise;
      const signingIn = login();
      try {
        await setImmediate();
        assert.deepEqual(steamProcessCalls, []);
      } finally {
        release.resolve();
        await save;
        await signingIn;
      }

      assert.deepEqual(await signingIn, { ok: true });
      const { friends, raw } = await readFriendsAtLaunch(steamPath);
      assert.equal(friends.SignIntoFriends, invisible ? '1' : '0');
      assert.equal(JSON.parse(raw!).ePersonaState, invisible ? 7 : 1);
      await assertSingleLaunch();
    });
  }
}

test('settings IPC rejects non-boolean Invisible values and retains settings after a failed write', async (t) => {
  await setUpSteam();
  const vaultPath = join(app.getPath(), 'steamdock-vault.dat');
  const original = await fs.readFile(vaultPath);
  const save = (steamInvisible: unknown) =>
    ipc('settings:update', { steamInvisible }) as Promise<AppSettings>;
  for (const value of ['false', 0, null, undefined, {}, []]) {
    await assert.rejects(save(value), /Invisible setting must be a boolean/);
  }
  const rename = fs.rename;
  const failure = t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (to === vaultPath) throw new Error('test settings rename failure');
    await rename(from, to);
  });
  await assert.rejects(save(true), /test settings rename failure/);
  assert.deepEqual(await fs.readFile(vaultPath), original);
  assert.equal((await ipc('settings:get') as AppSettings).steamInvisible, false);
  failure.mock.restore();
  assert.equal((await save(true)).steamInvisible, true);
});

test('Workshop cleanup accepts only an explicit boolean and persists the setting', async () => {
  await setUpSteam();
  for (const value of ['true', 'false', 1, null, undefined, {}, []]) {
    await assert.rejects(ipc('settings:update', { unsubscribeWorkshopOnLogin: value }) as Promise<unknown>,
      /Workshop setting must be a boolean/);
  }
  assert.equal((await ipc('settings:get') as AppSettings).unsubscribeWorkshopOnLogin, false);
  await ipc('settings:update', { unsubscribeWorkshopOnLogin: true });
  const vault = JSON.parse((await fs.readFile(join(app.getPath(), 'steamdock-vault.dat'))).subarray(4).toString());
  assert.equal(vault.settings.unsubscribeWorkshopOnLogin, true);
});

const mockWorkshopLogin = (t: TestContext, signedInId = steamId) => {
  const logOn = t.mock.method(SteamUser.prototype, 'logOn', function (this: SteamUser) {
    this.steamID = { accountid: Number(steam64ToSteam32(signedInId)), getSteamID64: () => signedInId, toString: () => signedInId };
    this.emit('loggedOn');
    void setImmediate().then(() => emitWebSession(this, signedInId));
  });
  const logOff = t.mock.method(SteamUser.prototype, 'logOff', () => {});
  const items = [{ publishedfileid: '456', consumer_appid: 4000 }];
  const post = t.mock.method(globalThis, 'fetch', async () => {
    items.length = 0;
    return Response.json({ success: 1 });
  });
  const reply: SteamUser['_send'] = (header, _, callback) => {
    assert.equal(header.proto.target_job_name, 'PublishedFile.GetUserFiles#1');
    const body = schema.CPublishedFile_GetUserFiles_Response.encode({
      total: items.length, publishedfiledetails: items,
    }).finish();
    callback(body, { proto: { eresult: 1 } });
  };
  const send = t.mock.method(SteamUser.prototype, '_send', reply);
  return { logOn, logOff, send, post };
};

for (const mode of ['token', 'password', 'pc'] as const) {
  test(`${mode} cleans only on an opted-in login and only after a successful launch`, async (t) => {
    const steamPath = await setUpSteam();
    const { logOn, logOff, send, post } = mockWorkshopLogin(t);
    const first = await startLogin(mode === 'pc' ? 'token' : mode, steamPath, t);
    // Populate the test Steam install with a saved session, including for the On PC switch.
    assert.deepEqual(await first(), { ok: true });
    assert.equal(logOn.mock.callCount(), 0);
    const login = mode === 'pc' ? () => ipc('pc:login', { steamId, login: 'friends-token' }) : first;
    await ipc('settings:update', { unsubscribeWorkshopOnLogin: true });
    const progress: Array<{ step: string; message?: string }> = [];
    t.mock.method(BrowserWindow.current.webContents, 'send', (name: string, event: { step: string }) => {
      if (name === 'steam:login-progress') progress.push(event);
    });
    t.mock.method(steamProcessHooks, 'beforeLaunch', async () => assert.equal(logOn.mock.callCount(), 0));
    assert.deepEqual(await login(), { ok: true, workshop: { status: 'done', removed: 1, remaining: 0 } });
    assert.equal(logOn.mock.callCount(), 1);
    assert.equal(logOn.mock.calls[0]?.arguments[0]?.logonID, process.pid);
    assert.equal(logOff.mock.callCount(), 1);
    assert.equal(send.mock.callCount(), 2);
    assert.equal(post.mock.callCount(), 1);
    assert.deepEqual(progress.slice(-5).map(({ step, message }) => [step, message]), [
      ['launching-steam', undefined], ['workshop', undefined], ['workshop', 'bulk'], ['workshop', 'verify'], ['done', undefined],
    ]);
  });
}

test('a failed Steam launch never starts Workshop cleanup', async (t) => {
  const login = await startLogin('token', await setUpSteam(), t);
  const { logOn } = mockWorkshopLogin(t);
  await updateSettings({ unsubscribeWorkshopOnLogin: true });
  t.mock.method(steamProcessHooks, 'beforeLaunch', async () => { throw new Error('test launch failure'); });
  assert.equal((await login()).ok, false);
  assert.equal(logOn.mock.callCount(), 0);
});

test('a PC account without a saved session opens Steam without touching subscriptions', async (t) => {
  const login = await startLogin('pc', await setUpSteam(), t);
  const { logOn } = mockWorkshopLogin(t);
  await updateSettings({ unsubscribeWorkshopOnLogin: true });
  assert.deepEqual(await login(), { ok: true, workshop: { status: 'no-session', removed: 0 } });
  assert.equal(logOn.mock.callCount(), 0);
  await assertSingleLaunch();
});

test('a different signed-in SteamID blocks all Workshop requests', async (t) => {
  const login = await startLogin('token', await setUpSteam(), t);
  const { send, logOff } = mockWorkshopLogin(t, otherSteamId);
  await updateSettings({ unsubscribeWorkshopOnLogin: true });
  const result = await login();
  assert.equal(result.ok, true);
  assert.notEqual(result.workshop?.status, 'done');
  assert.equal(send.mock.callCount(), 0);
  assert.equal(logOff.mock.callCount(), 1);
});

for (const action of ['cancel', 'disable'] as const) {
  test(`${action} during Workshop cleanup stops further requests without undoing login`, async (t) => {
    const login = await startLogin('token', await setUpSteam(), t);
    const { send, logOff } = mockWorkshopLogin(t);
    await updateSettings({ unsubscribeWorkshopOnLogin: true });
    const started = signal();
    send.mock.mockImplementation(() => { started.resolve(); });
    const pending = login();
    await Promise.race([started.promise, pending.then(() => assert.fail('No Workshop request'))]);
    if (action === 'cancel') await ipc('steam:cancel-login');
    else await ipc('settings:update', { unsubscribeWorkshopOnLogin: false });
    assert.deepEqual(await pending, { ok: true, workshop: { status: 'canceled', removed: 0 } });
    assert.equal(send.mock.callCount(), 1);
    assert.equal(logOff.mock.callCount(), 1);
    await assertSingleLaunch();
  });
}

const keptSubscriptions = { ok: true, workshop: { status: 'skipped', removed: 0 } };
const pcWorkshopPreference = (id: string, login: string, keep: boolean) => ipc('workshop:set-preference', {
  source: 'pc', id, expectedKey: `steam:${id}`, expectedLogin: login, keep,
});

for (const mode of ['token', 'password', 'pc'] as const) {
  test(`${mode} can skip Workshop for just one sign-in without changing any saved setting`, async (t) => {
    await setUpSteam();
    const login = 'one-time-' + mode;
    const { logOn, send } = mockWorkshopLogin(t);
    if (mode === 'password') mockPasswordSignIn(t);
    const created = await upsertAccount({ login, secret: mode === 'password' ? 'test-password' : token(steamId, 'client') });
    assert.ok(created.ok);
    if (mode === 'pc') assert.deepEqual(await ipc('steam:login', created.account.id), { ok: true });
    const signIn = (options?: { skipWorkshop: boolean }) => mode === 'pc'
      ? ipc('pc:login', { steamId, login }, options)
      : ipc('steam:login', created.account.id, options);
    await updateSettings({ unsubscribeWorkshopOnLogin: true });
    const progress = t.mock.method(BrowserWindow.current.webContents, 'send');
    assert.deepEqual(await signIn({ skipWorkshop: true }), keptSubscriptions);
    assert.equal(logOn.mock.callCount(), 0);
    assert.equal(send.mock.callCount(), 0);
    assert.ok(!progress.mock.calls.some(({ arguments: [channel, event] }) =>
      channel === 'steam:login-progress' && (event as { step: string }).step === 'workshop'));
    assert.equal((await ipc('settings:get') as AppSettings).unsubscribeWorkshopOnLogin, true);
    assert.deepEqual(await signIn(), { ok: true, workshop: { status: 'done', removed: 1, remaining: 0 } });
    assert.equal(logOn.mock.callCount(), 1);
  });
}

test('a saved Workshop exception follows the first password sign-in into On PC and can be removed there', async (t) => {
  await setUpSteam();
  const account = await createAccount('keep-first-login');
  mockPasswordSignIn(t);
  const { logOn } = mockWorkshopLogin(t);
  const key = `vault:${account.id}`;
  const preference = { source: 'vault', id: account.id, expectedKey: key, expectedLogin: account.login, keep: true };
  assert.deepEqual(await ipc('workshop:set-preference', preference), { ok: true, key, keep: true });
  await updateSettings({ unsubscribeWorkshopOnLogin: true });
  // A last-login write failure must not discard the provisional exception.
  const target = { steamId, login: account.login };
  const rename = fs.rename;
  const failSave = t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (to === join(app.getPath(), 'steamdock-vault.dat')) throw new Error('test last-login write failure');
    return rename(from, to);
  });
  t.mock.method(console, 'warn', () => {});
  assert.deepEqual(await ipc('steam:login', account.id), keptSubscriptions);
  assert.equal((await getStoredAccount(account.id))?.steamId, null);
  assert.equal((await pcRows()).find((row) => row.steamId === steamId)?.keepWorkshopSubscriptions, true);
  assert.deepEqual(await ipc('pc:login', target), keptSubscriptions);
  assert.equal((await getStoredAccount(account.id))?.steamId, null);
  assert.equal(logOn.mock.callCount(), 0);
  failSave.mock.restore();
  assert.deepEqual(await ipc('pc:login', target), keptSubscriptions);
  assert.equal((await getStoredAccount(account.id))?.steamId, steamId);
  assert.deepEqual(await ipc('steam:login', account.id), keptSubscriptions);
  assert.equal((await getStoredAccount(account.id))?.steamId, steamId);
  assert.equal((await pcRows()).find((row) => row.steamId === steamId)?.keepWorkshopSubscriptions, true);
  assert.deepEqual(await ipc('pc:login', target, { skipWorkshop: false }), keptSubscriptions);
  assert.equal(logOn.mock.callCount(), 0);
  assert.equal((await ipc('workshop:set-preference', { ...preference, keep: false }) as { ok: boolean }).ok, false);
  assert.deepEqual(await pcWorkshopPreference(steamId, account.login, false), { ok: true, key: `steam:${steamId}`, keep: false });
  assert.deepEqual(await ipc('steam:login', account.id), { ok: true, workshop: { status: 'done', removed: 1, remaining: 0 } });
  assert.equal(logOn.mock.callCount(), 1);
});

test('a PC exception applies on first password login by resolved SteamID and leaves other accounts alone', async (t) => {
  const path = await setUpSteam();
  const account = await createAccount('pc-excluded');
  await writePcRow(path, account.login, steamId);
  const protectedKey = `steam:${steamId}`;
  assert.deepEqual(await pcWorkshopPreference(steamId, account.login, true), { ok: true, key: protectedKey, keep: true });
  mockPasswordSignIn(t);
  const { logOn } = mockWorkshopLogin(t, otherSteamId);
  await updateSettings({ unsubscribeWorkshopOnLogin: true });
  assert.deepEqual(await ipc('steam:login', account.id), keptSubscriptions);
  assert.equal(logOn.mock.callCount(), 0);
  const second = await upsertAccount({ login: 'other-unprotected', secret: token(otherSteamId, 'client') });
  assert.ok(second.ok);
  assert.deepEqual(await ipc('steam:login', second.account.id), { ok: true, workshop: { status: 'done', removed: 1, remaining: 0 } });
  assert.equal(logOn.mock.callCount(), 1);
  await updateSettings({ unsubscribeWorkshopOnLogin: false });
  await updateSettings({ unsubscribeWorkshopOnLogin: true });
  assert.deepEqual(await ipc('steam:login', account.id), keptSubscriptions);
  assert.equal(logOn.mock.callCount(), 1);
  assert.deepEqual(await ipc('workshop:set-preference', {
    source: 'vault', id: account.id, expectedKey: protectedKey, expectedLogin: account.login, keep: false,
  }), { ok: true, key: protectedKey, keep: false });
});

test('invalid skip options and stale Workshop preference requests cannot start login or change protection', async () => {
  const path = await setUpSteam();
  const account = await createAccount('stale-preference');
  await writePcRow(path, account.login, steamId);
  const request = { source: 'vault', id: account.id, expectedKey: `vault:${account.id}`, expectedLogin: account.login, keep: true };
  const vault = join(app.getPath(), 'steamdock-vault.dat');
  const before = await fs.readFile(vault);
  for (const invalid of [null, [], { ...request, keep: 'false' }, { ...request, expectedLogin: 'different' },
    { ...request, expectedKey: `steam:${steamId}` }, { ...request, source: 'guard' }]) {
    assert.equal((await ipc('workshop:set-preference', invalid) as { ok: boolean }).ok, false);
  }
  assert.equal((await pcWorkshopPreference(steamId, 'different', true) as { ok: boolean }).ok, false);
  assert.equal((await pcWorkshopPreference(otherSteamId, account.login, true) as { ok: boolean }).ok, false);
  for (const options of [null, true, { skipWorkshop: 1 }, { skipWorkshop: 'true' }, { skipWorkshop: false, force: true }]) {
    assert.equal((await ipc('steam:login', account.id, options) as LoginResult).ok, false);
    assert.equal((await ipc('pc:login', { steamId, login: account.login }, options) as LoginResult).ok, false);
  }
  assert.deepEqual(steamProcessCalls, []);
  assert.deepEqual(await fs.readFile(vault), before);
});

test('a sign-in queued while a Workshop exception is being saved uses the committed preference', async (t) => {
  await setUpSteam();
  const { logOn } = mockWorkshopLogin(t);
  const login = 'save-before-launch';
  const result = await upsertAccount({ login, secret: token(steamId, 'client') });
  assert.ok(result.ok);
  await updateSettings({ unsubscribeWorkshopOnLogin: true });
  const { id, pinKey: expectedKey } = result.account;
  const writing = signal();
  const release = signal();
  const rename = fs.rename;
  t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (to === join(app.getPath(), 'steamdock-vault.dat')) {
      writing.resolve();
      await release.promise;
    }
    return rename(from, to);
  });
  const request = { source: 'vault', id, expectedKey, expectedLogin: login, keep: true };
  const save = ipc('workshop:set-preference', request);
  await writing.promise;
  const pending = ipc('steam:login', id);
  try {
    await setImmediate();
    assert.deepEqual(steamProcessCalls, []);
    assert.deepEqual(await ipc('workshop:set-preference', { ...request, keep: false }),
      { ok: false, error: 'Another Steam operation is in progress' });
  } finally {
    release.resolve();
  }
  assert.deepEqual(await save, { ok: true, key: expectedKey, keep: true });
  assert.deepEqual(await pending, keptSubscriptions);
  assert.equal(logOn.mock.callCount(), 0);
  await assertSingleLaunch();
  assert.deepEqual(await ipc('workshop:set-preference', { ...request, keep: false }), { ok: true, key: expectedKey, keep: false });
});
