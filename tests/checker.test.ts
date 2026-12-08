import assert from 'node:assert/strict';
import test from 'node:test';
import SteamUser from 'steam-user';
import { checkSteamAccount } from '../src/main/steam/checker';
import type { StoredSteamAccount } from '../src/main/steam';

const steamId = '76561198000000000';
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

test('rejects unusable tokens before contacting Steam or checking bans', async (t) => {
  const logOn = t.mock.method(SteamUser.prototype, 'logOn', () => {});
  const fetch = t.mock.method(globalThis, 'fetch', async () => new Response(null));
  const signal = new AbortController().signal;

  const expired = await checkSteamAccount({ ...account, secret: refreshToken(1) }, null, signal);
  const malformed = await checkSteamAccount({ ...account, secret: 'invalid' }, null, signal);
  const mobile = await checkSteamAccount({
    ...account,
    secret: refreshToken(Math.floor(Date.now() / 1000) + 3600, 'mobile'),
  }, null, signal);

  assert.equal(expired.status, 'token_expired');
  assert.equal(malformed.status, 'invalid_session');
  assert.equal(mobile.status, 'needs_guard');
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

  assert.equal((await checkSteamAccount(account, null, signal)).status, 'token_expired');
  eresult = SteamUser.EResult.InvalidSignature;
  assert.equal((await checkSteamAccount(account, null, signal)).status, 'invalid_session');
  eresult = SteamUser.EResult.InvalidPassword;
  const passwordAccount = { ...account, authKind: 'password' as const, secret: 'test-password' };
  assert.equal((await checkSteamAccount(passwordAccount, null, signal)).status, 'bad_credentials');
  eresult = SteamUser.EResult.RateLimitExceeded;
  assert.equal((await checkSteamAccount(account, null, signal)).status, 'rate_limited');

  assert.equal(fetch.mock.callCount(), 0);
  assert.ok(gamesPlayed.mock.calls.every(({ arguments: [apps] }) => apps?.length === 0));
});
