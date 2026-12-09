import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { LoginSession } from 'steam-session';
import '../src/main/index';
import { loginSteamAccount, type StoredSteamAccount } from '../src/main/steam/index';
import { parseGuardInput } from '../src/main/steam/mafile';
import { cancelPendingAuthenticator, unlinkGuardLocally } from '../src/main/steam/guard-lifecycle';
import { mergeLoginUsersVdf } from '../src/main/steam/vdf';
import type { AccountCheckResult, PcSteamAccountView } from '../src/shared/types';
import {
  buildStoredGuardFromParsed,
  bulkImportAccounts,
  deleteAccount,
  getAllStoredAccounts,
  getGuardTarget,
  getStoredAccount,
  importMafiles,
  markLastLogin,
  promoteStandaloneGuard,
  saveAccountCheck,
  saveMobileRefreshToken,
  updateSettings,
  upsertAccount,
} from '../src/main/store';
import { app, BrowserWindow, handlers } from './fixtures/electron';
import { steamProcessCalls, steamProcessHooks } from './fixtures/steam-login';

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
  await updateSettings({ steamPath, language: 'en' });
  steamProcessCalls.length = 0;
  return steamPath;
};

const createAccount = async (login: string, guardInput?: string): Promise<StoredSteamAccount> => {
  const result = await upsertAccount({ login, secret: 'example-password', guard: guardInput });
  if (!result.ok) assert.fail(result.error);
  const stored = await getStoredAccount(result.account.id);
  assert.ok(stored);
  return stored;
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
      assert.deepEqual(await saveAccountCheck(account, failed), failed);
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
  const registry = join(steamPath, 'registry.vdf');
  const original = '"Registry"\n{\n}\n';
  await fs.writeFile(registry, original);
  t.mock.method(BrowserWindow.current.webContents, 'send', (_name: string, event: { step?: string }) => {
    if (event.step === 'launching-steam') ipc('steam:cancel-login');
  });

  assert.deepEqual(await ipc('steam:login', account.id), { ok: false, error: 'Sign-in canceled' });
  assert.deepEqual(await getStoredAccount(account.id), account);
  assert.deepEqual(steamProcessCalls, ['shutdown']);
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
