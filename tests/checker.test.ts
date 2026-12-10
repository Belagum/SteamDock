import assert from 'node:assert/strict';
import { join } from 'node:path';
import test from 'node:test';
import SteamUser from 'steam-user';
import { checkSteamAccount } from '../src/main/steam/checker';
import type { StoredSteamAccount } from '../src/main/steam';
import { syncSteamTimeOffset } from '../src/main/steam/mafile';
import { checkPcSteamAccount } from '../src/main/steam/pc-check';
import { encodeVarintField } from '../src/main/steam/proto-wire';
import { deleteAccount, getPcChecks, getStoredAccount, saveAccountCheck, savePcCheck, upsertAccount } from '../src/main/store';
import { isCheckCanceledError, localizeCheckError } from '../src/shared/i18n';
import type { AccountCheckResult } from '../src/shared/types';

const steamId = '76561198000000000';
const noSteamInstall = join(process.env.STEAMDOCK_TEST_DIR!, 'missing-steam-install');
const jwtPart = (value: object) => Buffer.from(JSON.stringify(value)).toString('base64url');
const refreshToken = (exp: number, platform = 'client') => [
  jwtPart({ typ: 'JWT', alg: 'EdDSA' }),
  jwtPart({ sub: steamId, iss: 'steam', aud: [platform, 'derive'], exp }),
  'synthetic-signature',
].join('.');

const account: StoredSteamAccount = {
  id: 'check-test',
  label: 'Test',
  login: 'test',
  steamId,
  authKind: 'token',
  secret: refreshToken(Math.floor(Date.now() / 1000) + 3600),
  sharedSecret: null,
  note: '',
  createdAt: 0,
  lastLoginAt: null,
};
const passwordAccount = { ...account, authKind: 'password' as const, secret: 'test-password' };

test('rejects unusable tokens before contacting Steam or checking bans', async (t) => {
  const logOn = t.mock.method(SteamUser.prototype, 'logOn', () => {});
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null));
  const signal = new AbortController().signal;

  const expired = await checkSteamAccount({ ...account, secret: refreshToken(1) }, null, signal);
  const malformed = await checkSteamAccount({ ...account, secret: 'invalid' }, null, signal);
  assert.equal(expired.status, 'token_expired');
  assert.equal(malformed.status, 'invalid_session');
  for (const audience of ['mobile', 'web']) {
    const wrongAudience = await checkSteamAccount({
      ...account,
      secret: refreshToken(Math.floor(Date.now() / 1000) + 3600, audience),
    }, null, signal);
    assert.equal(wrongAudience.status, 'needs_guard');
    assert.equal(localizeCheckError('en', wrongAudience.error), 'Checking requires a Steam Client refresh token');
  }
  assert.equal(logOn.mock.callCount(), 0);
  assert.equal(fetch.mock.callCount(), 0);
});

test('reports Steam sign-in failures without checking bans', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null));
  const gamesPlayed = t.mock.method(SteamUser.prototype, 'gamesPlayed', () => {});
  t.mock.method(SteamUser.prototype, 'logOff', () => {});
  let eresult = SteamUser.EResult.Revoked;
  t.mock.method(SteamUser.prototype, 'logOn', function (this: SteamUser) {
    this.emit('error', Object.assign(new Error('Sign-in failed'), { eresult }));
  });
  const signal = new AbortController().signal;

  for (const code of [SteamUser.EResult.Revoked, SteamUser.EResult.Expired, SteamUser.EResult.InvalidPassword]) {
    eresult = code;
    assert.equal((await checkSteamAccount(account, null, signal)).status, 'token_expired');
  }
  eresult = SteamUser.EResult.InvalidSignature;
  assert.equal((await checkSteamAccount(account, null, signal)).status, 'invalid_session');
  for (const [code, message] of [
    [SteamUser.EResult.AccessDenied, 'Steam denied sign-in'],
    [SteamUser.EResult.AccountNotFound, 'Steam account not found'],
  ] as const) {
    eresult = code;
    const denied = await checkSteamAccount(account, null, signal);
    assert.equal(denied.status, 'invalid_session');
    assert.equal(localizeCheckError('en', denied.error), message);
  }
  eresult = SteamUser.EResult.InvalidPassword;
  assert.equal((await checkSteamAccount(passwordAccount, null, signal)).status, 'bad_credentials');
  eresult = SteamUser.EResult.RateLimitExceeded;
  assert.equal((await checkSteamAccount(account, null, signal)).status, 'rate_limited');

  assert.equal(fetch.mock.callCount(), 0);
  assert.ok(gamesPlayed.mock.calls.every(({ arguments: [apps] }) => apps?.length === 0));
});

test('synchronous logOn and corrupt Guard secret failures clean up the logon wait', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null));
  const logOn = t.mock.method(SteamUser.prototype, 'logOn', () => { throw new Error('Synchronous logOn failure'); });
  const logOff = t.mock.method(SteamUser.prototype, 'logOff', () => {});
  const setTimeout = t.mock.method(globalThis, 'setTimeout');
  const clearTimeout = t.mock.method(globalThis, 'clearTimeout');
  const signal = new AbortController().signal;
  const addListener = t.mock.method(signal, 'addEventListener');
  const removeListener = t.mock.method(signal, 'removeEventListener');

  const failed = await checkSteamAccount(account, null, signal);
  assert.equal(failed.status, 'error');
  assert.equal(failed.error, 'Synchronous logOn failure');
  const brokenGuard = await checkSteamAccount({ ...passwordAccount, sharedSecret: '!!!' }, null, signal);
  assert.equal(brokenGuard.status, 'needs_guard');
  assert.equal(localizeCheckError('en', brokenGuard.error), 'Saved Steam Guard secret is invalid');
  assert.equal(logOn.mock.callCount(), 1);
  assert.equal(logOff.mock.callCount(), 2);
  assert.equal(fetch.mock.callCount(), 0);
  assert.equal(addListener.mock.callCount(), 2);
  for (const { arguments: [type, listener] } of addListener.mock.calls) {
    assert.ok(removeListener.mock.calls.some(({ arguments: [event, removed] }) => type === event && listener === removed));
  }
  const deadlines = setTimeout.mock.calls.filter(({ arguments: [, delay] }) => delay === 16_000);
  assert.equal(deadlines.length, 2);
  for (const { result } of deadlines) {
    assert.ok(clearTimeout.mock.calls.some(({ arguments: [cleared] }) => result === cleared));
  }
});

test('cancellation during the CS2 version fetch leaves GC and profile checks untouched', async (t) => {
  const controller = new AbortController();
  const gamesPlayed = t.mock.method(SteamUser.prototype, 'gamesPlayed', () => {});
  const logOff = t.mock.method(SteamUser.prototype, 'logOff', () => {});
  t.mock.method(SteamUser.prototype, 'logOn', function (this: SteamUser) {
    this.emit('loggedOn');
  });
  let versionSignal: AbortSignal | undefined;
  let versionStarted!: () => void;
  const started = new Promise<void>((resolve) => { versionStarted = resolve; });
  const fetch = t.mock.method(globalThis, 'fetch', (input: string, options?: RequestInit) => {
    assert.match(input, /GameTracking-CS2/);
    versionSignal = options?.signal ?? undefined;
    versionStarted();
    return new Promise<Response>((_resolve, reject) => {
      versionSignal?.addEventListener('abort', () => reject(versionSignal?.reason), { once: true });
    });
  });
  const pending = checkSteamAccount(account, noSteamInstall, controller.signal);
  await started;
  assert.ok(versionSignal);
  assert.equal(versionSignal.aborted, false);
  controller.abort();
  const result = await pending;
  assert.equal(versionSignal.aborted, true);
  assert.equal(result.status, 'error');
  assert.equal(isCheckCanceledError(result.error), true);
  assert.equal(logOff.mock.callCount(), 1);
  assert.equal(fetch.mock.callCount(), 1);
  assert.ok(gamesPlayed.mock.calls.every(({ arguments: [apps] }) => apps?.length === 0));
});

test('successful sign-in starts GC, personal data and public profile checks', async (t) => {
  let signedIn = false;
  t.mock.method(SteamUser.prototype, 'logOff', () => {});
  t.mock.method(SteamUser.prototype, 'logOn', function (this: SteamUser) {
    assert.equal(signedIn, false);
    signedIn = true;
    this.emit('loggedOn');
    this.emit('webSession', 'session', ['sessionid=test']);
  });
  const gamesPlayed = t.mock.method(SteamUser.prototype, 'gamesPlayed', function (this: SteamUser, apps: number[]) {
    assert.equal(signedIn, true);
    if (apps.includes(730)) queueMicrotask(() => this.emit('receivedFromGC', 730, 4004, Buffer.alloc(0)));
  });
  const send = t.mock.method(SteamUser.prototype, 'sendToGC', function (this: SteamUser, appId: number, messageId: number) {
    if (messageId === 9109) {
      const payload = Buffer.concat([encodeVarintField(6, 1), encodeVarintField(17, 22)]);
      queueMicrotask(() => this.emit('receivedFromGC', appId, 9110, payload));
    }
  });
  const urls: string[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, options?: RequestInit) => {
    assert.equal(signedIn, true);
    urls.push(url);
    if (url.includes('GameTracking-CS2')) return new Response('ClientVersion=2000952');
    if (url.includes('gcpd')) {
      assert.equal(new Headers(options?.headers).get('Cookie'), 'sessionid=test');
      return new Response('<table class="generic_kv_table"></table>');
    }
    return new Response(url.includes('xml=1') ? '<steamID>Known nickname</steamID>' : '');
  });
  const result = await checkSteamAccount(account, noSteamInstall, new AbortController().signal);
  assert.equal(result.status, 'ok');
  assert.equal(result.gcOk, true);
  assert.equal(result.gcpdOk, true);
  assert.equal(result.cs2Level, 22);
  assert.equal(result.cs2Banned, true);
  assert.equal(result.nickname, 'Known nickname');
  assert.deepEqual(gamesPlayed.mock.calls[0].arguments, [[730]]);
  assert.deepEqual(send.mock.calls.map(({ arguments: [app, message] }) => [app, message]), [[730, 9109], [730, 9127]]);
  assert.equal(urls.length, 4);
});

async function storeToken(login: string, secret: string) {
  const saved = await upsertAccount({ login, secret });
  if (!saved.ok) assert.fail(saved.error);
  const stored = await getStoredAccount(saved.account.id);
  assert.ok(stored);
  return stored;
}

test('PC checks retry unusable vault credentials with the saved local session', async (t) => {
  const signal = new AbortController().signal;
  const target = { steamId, login: account.login, hasSavedSession: true, customSteamPath: noSteamInstall, signal };
  const baseline = await checkSteamAccount({ ...account, secret: 'malformed' }, null, signal);
  const localResult = { ...baseline, status: 'ok' as const, error: undefined, nickname: 'Local nickname' };
  const localCheck = t.mock.fn(async () => localResult);
  const onVaultCheckSaved = t.mock.fn<NonNullable<Parameters<typeof checkPcSteamAccount>[3]>>();
  const logOn = t.mock.method(SteamUser.prototype, 'logOn', () => {});
  for (const [secret, status] of [
    [refreshToken(Math.floor(Date.now() / 1000) + 3600, 'mobile'), 'needs_guard'],
    [refreshToken(1), 'token_expired'],
  ] as const) {
    const matched = await storeToken(`fallback-${status}`, secret);
    const pcTarget = { ...target, login: matched.login };
    await saveAccountCheck(matched, { ...baseline, nickname: 'Vault nickname' });
    const callbacksBeforeCheck = onVaultCheckSaved.mock.callCount();
    assert.equal(await checkPcSteamAccount(pcTarget, matched, localCheck, onVaultCheckSaved), localResult);
    assert.deepEqual(localCheck.mock.calls.at(-1)?.arguments, [pcTarget]);
    const savedVault = (await getStoredAccount(matched.id))?.lastCheck;
    assert.equal(savedVault?.status, status);
    assert.equal(savedVault?.nickname, 'Vault nickname');
    assert.equal(onVaultCheckSaved.mock.callCount(), callbacksBeforeCheck + 1);
    assert.deepEqual(onVaultCheckSaved.mock.calls.at(-1)?.arguments, [matched.id, {
      result: savedVault, vaultAccount: { steamId, pinKey: `steam:${steamId}`, pinnedAt: null, pinKeyChanged: false },
    }]);
    assert.equal((await getPcChecks())[steamId]?.nickname, 'Local nickname');
    assert.equal((await checkPcSteamAccount({ ...pcTarget, hasSavedSession: false }, matched, localCheck)).status, status);
  }
  assert.equal(logOn.mock.callCount(), 0);
  assert.equal(localCheck.mock.callCount(), 2);
});

test('PC checks preserve Steam rate limiting and cancellation without a second sign-in', async (t) => {
  const controller = new AbortController();
  const target = { steamId, login: account.login, hasSavedSession: true, customSteamPath: noSteamInstall, signal: controller.signal };
  const matched = await storeToken('no-second-sign-in', account.secret);
  let cancel = false;
  t.mock.method(SteamUser.prototype, 'logOff', () => {});
  t.mock.method(SteamUser.prototype, 'gamesPlayed', () => {});
  t.mock.method(SteamUser.prototype, 'logOn', function (this: SteamUser) {
    if (cancel) controller.abort();
    else this.emit('error', Object.assign(new Error('Rate limited'), { eresult: SteamUser.EResult.RateLimitExceeded }));
  });
  const localCheck = t.mock.fn(async () => assert.fail('Unexpected local sign-in'));
  assert.equal((await checkPcSteamAccount(target, matched, localCheck)).status, 'rate_limited');
  cancel = true;
  const canceled = await checkPcSteamAccount(target, matched, localCheck);
  assert.equal(isCheckCanceledError(canceled.error), true);
  assert.equal(localCheck.mock.callCount(), 0);
  assert.equal((await getStoredAccount(matched.id))?.lastCheck?.status, 'rate_limited');
});

test('failed sign-in keeps cached nicknames in the vault and PC checks while clearing bans', async () => {
  const stored = await storeToken('cached-nickname', refreshToken(1));
  const failed = await checkSteamAccount(stored, null, new AbortController().signal);
  assert.equal(failed.status, 'token_expired');
  assert.equal(failed.nickname, null);
  const previous = {
    ...failed, error: undefined, status: 'ok' as const, nickname: 'Cached vault nickname',
    vacBanned: true, gameBanned: true, cs2Banned: true, gcOk: true, gcpdOk: true,
  };
  await saveAccountCheck(stored, previous);
  await savePcCheck(steamId, { ...previous, nickname: 'Cached PC nickname' });
  const savedVault = (await saveAccountCheck(stored, failed))?.result;
  const savedPc = await savePcCheck(steamId, failed);
  assert.deepEqual(savedVault, { ...failed, nickname: 'Cached vault nickname' });
  assert.deepEqual(savedPc, { ...failed, nickname: 'Cached PC nickname' });
  assert.deepEqual((await getStoredAccount(stored.id))?.lastCheck, savedVault);
  assert.deepEqual((await getPcChecks())[steamId], savedPc);
  assert.deepEqual(await checkPcSteamAccount({
    steamId, login: stored.login, hasSavedSession: true, customSteamPath: null, signal: new AbortController().signal,
  }, undefined, async () => ({ ...failed, steamId })), { ...savedPc, steamId });
  assert.equal(await saveAccountCheck({ ...stored, secret: 'outdated' }, failed), null);
  await deleteAccount(stored.id);
  assert.equal(await saveAccountCheck(stored, failed), null);
});

test('stored Steam check errors can switch between Russian and English', () => {
  for (const [en, ru] of [
    ['Saved session belongs to another account', 'Сохранённая сессия принадлежит другому аккаунту'],
    ['Checking requires a Steam Client refresh token', 'Для проверки нужен токен клиента Steam'],
    ['Saved Steam Guard secret is invalid', 'Сохранённый секрет Steam Guard невалиден'],
    ['Steam denied sign-in', 'Steam отказал во входе'],
    ['Steam account not found', 'Аккаунт Steam не найден'],
  ]) {
    assert.equal(localizeCheckError('ru', en), ru);
    assert.equal(localizeCheckError('en', ru), en);
  }
});

test('local token expiration uses the cached Steam clock offset', async (t) => {
  let offset = 60;
  t.mock.method(Date, 'now', () => 1_800_000_000_000);
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    response: { server_time: Math.floor(Date.now() / 1000) + offset },
  }));
  t.after(async () => {
    offset = 0;
    await syncSteamTimeOffset(true);
  });
  assert.equal((await syncSteamTimeOffset(true)).offsetSec, offset);
  const logOn = t.mock.method(SteamUser.prototype, 'logOn', () => {});
  const token = refreshToken(Math.floor(Date.now() / 1000) + 30);
  const result = await checkSteamAccount({ ...account, secret: token }, null, new AbortController().signal);
  assert.equal(result.status, 'token_expired');
  assert.equal(logOn.mock.callCount(), 0);
});
