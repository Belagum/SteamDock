import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { EAuthTokenPlatformType, LoginSession } from 'steam-session';
import type { BrowserWindow } from 'electron';
import {
  type GuardTarget,
  buildStoredGuardFromParsed,
  bulkImportAccounts,
  deleteAccount,
  getGuardTarget,
  getStoredAccount,
  importMafiles,
  promoteStandaloneGuard,
  saveGuardForEntry,
  upsertAccount,
} from '../src/main/store';
import {
  listAuthorizedDevices,
  listPendingLoginApprovals,
  parseSteamQrUrl,
  respondLoginApproval,
  revokeAuthorizedDevice,
} from '../src/main/steam/guard-auth-sessions';
import {
  fetchConfirmationDetails,
  fetchConfirmations,
  respondConfirmation,
  respondConfirmationsBatch,
} from '../src/main/steam/guard-confirmations';
import { registerGuardIpc } from '../src/main/steam/guard-ipc';
import {
  beginAddAuthenticator,
  cancelPendingAuthenticator,
  finalizeAddAuthenticator,
  finishRemoveOrTransferChallenge,
  getGuardRecovery,
  queryTwoFactorStatus,
  retryGuardRecovery,
} from '../src/main/steam/guard-lifecycle';
import {
  connectMobileSessionWithToken,
  disconnectMobileSession,
  invalidateGuardSession,
  resolveMobileAccessToken,
  sendUnifiedRpc,
  withCmClient,
} from '../src/main/steam/guard-session';
import {
  formatMafileJson,
  generateMobileSessionSignature,
  generateSteamGuardCode,
  parseGuardInput,
  syncSteamTimeOffset,
} from '../src/main/steam/mafile';
import { acquireRefreshToken } from '../src/main/steam/session';
import { app, dialog, handlers, safeStorage } from './fixtures/electron';

const steamId = '76561198000001337';
const otherSteamId = '76561198000001338';
const secret = Buffer.alloc(20, 7).toString('base64');
const identitySecret = Buffer.alloc(20, 8).toString('base64');
const jwt = (fields: Record<string, unknown>) => {
  const part = (data: unknown) => Buffer.from(JSON.stringify(data)).toString('base64url');
  return part({ typ: 'JWT', alg: 'EdDSA' }) + '.' +
    part({ iss: 'steam', sub: steamId, ...fields }) + '.fake_signature_for_test_only';
};
const mobileRefresh = jwt({ aud: ['mobile', 'derive'], jti: '12345' });
const mobileAccess = jwt({ aud: ['mobile', 'web'] });

const mobileTarget = (id: string, pendingFinalize = false): GuardTarget => {
  const guard = buildStoredGuardFromParsed(parseGuardInput(JSON.stringify({
    shared_secret: secret, identity_secret: identitySecret, account_name: id,
    revocation_code: 'R12345', fully_enrolled: !pendingFinalize,
    Session: { SteamID: steamId, RefreshToken: mobileRefresh },
  }))!);
  const standalone = { id, label: id, login: id, steamId, note: '', createdAt: 0, guard };
  return { ...standalone, source: 'standalone', account: null, standalone };
};

const mockMobileAccess = (t: TestContext) => {
  t.mock.method(LoginSession.prototype, 'refreshAccessToken', async function (this: LoginSession) {
    this.accessToken = mobileAccess;
  });
};

const inputJson = (init?: RequestInit): Record<string, unknown> =>
  JSON.parse(new URLSearchParams(String(init?.body)).get('input_json') ?? '{}') as Record<string, unknown>;

const newAccount = async (login: string, opts: { guard?: string; steamId?: string } = {}) => {
  const result = await upsertAccount({
    login,
    secret: opts.steamId ? jwt({ sub: opts.steamId, aud: ['client', 'derive'] }) : 'example_password',
    guard: opts.guard,
  });
  if (!result.ok) assert.fail(result.error);
  return result.account;
};

const storedTarget = async (id: string): Promise<GuardTarget> => {
  const target = await getGuardTarget(id);
  assert.ok(target);
  return target;
};

test('auth approvals use GET for listing and POST with a signed persistence of zero', async (t) => {
  mockMobileAccess(t);
  const target = mobileTarget('approvals');
  const requests: { url: URL; init?: RequestInit }[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    requests.push({ url: new URL(url), init });
    return Response.json({ response: {} });
  });

  assert.deepEqual(await listPendingLoginApprovals(target), { ok: true, items: [] });
  assert.equal(requests[0]?.url.pathname, '/IAuthenticationService/GetAuthSessionsForAccount/v1/');
  assert.equal(requests[0]?.init?.method, 'GET');
  assert.equal(new Headers(requests[0]?.init?.headers).get('Content-Length'), null);
  assert.equal(requests[0]?.init?.body, undefined);
  assert.equal(requests[0]?.url.searchParams.get('access_token'), mobileAccess);

  const clientId = '429496729600';
  assert.deepEqual(await respondLoginApproval(target, { clientId, approve: true, persist: false }), { ok: true });
  assert.equal(requests[1]?.url.pathname, '/IAuthenticationService/UpdateAuthSessionWithMobileConfirmation/v1/');
  assert.equal(requests[1]?.init?.method, 'POST');
  assert.deepEqual(inputJson(requests[1]?.init), {
    version: 1, client_id: clientId, steamid: steamId,
    signature: generateMobileSessionSignature(secret, 1, clientId, steamId).toString('base64'),
    confirm: true, persistence: 0,
  });

  for (const version of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '1' as unknown as number]) {
    assert.equal((await respondLoginApproval(target, { clientId, version, approve: true })).ok, false);
  }
  assert.equal((await respondLoginApproval(target, { clientId: 'abc', approve: true })).ok, false);
  assert.equal((await respondLoginApproval({ ...target, steamId: otherSteamId }, { clientId, approve: true })).ok, false);
  assert.equal(parseSteamQrUrl('https://s.team/q/0/123'), null);
  assert.equal(parseSteamQrUrl('https://s.team/q/9007199254740992/123'), null);
  assert.equal(requests.length, 2);
});

test('missing CM protobufs return a mobile-session error and MobileApp tokens never go to CM', async () => {
  const noMobile = mobileTarget('no-rpcs');
  assert.ok(noMobile.guard);
  noMobile.guard.mobileRefreshToken = null;
  const listed = await listAuthorizedDevices(noMobile);
  const status = await queryTwoFactorStatus(noMobile);
  assert.equal(!listed.ok && listed.error.code, 'NEEDS_MOBILE_SESSION');
  assert.equal(!status.ok && status.error.code, 'NEEDS_MOBILE_SESSION');

  const result = await withCmClient(mobileTarget('mobile-only'), async () => assert.fail('Unexpected CM login'));
  assert.equal(!result.ok && result.error.code, 'NEEDS_MOBILE_SESSION');
});

test('unified RPC reads protobuf header metadata and treats missing EResult as an error', async () => {
  const withProto = await sendUnifiedRpc({
    _sendUnified: (_name, _data, callback) => callback?.({ ok: 1 }, {
      proto: { eresult: 15, error_message: 'Access denied' },
      eresult: 1,
    }),
  }, 'TwoFactor.RemoveAuthenticator#1', {});
  assert.equal(withProto.eresult, 15);
  assert.equal(withProto.errorMessage, 'Access denied');
  const missing = await sendUnifiedRpc({
    _sendUnified: (_name, _data, callback) => callback?.({}, { proto: {} }),
  }, 'TwoFactor.RemoveAuthenticator#1', {});
  assert.equal(missing.eresult, 2);
  assert.match(missing.errorMessage!, /EResult/);
});

test('LoginSession _doPoll completes refresh-only sign-in even when refreshing the access token rejects', async (t) => {
  let poll: Promise<void> | undefined;
  t.mock.method(LoginSession.prototype, 'startWithCredentials', async function (this: LoginSession) {
    const internal = this as unknown as {
      _startSessionResponse: { steamId: string; clientId: string };
      _handler: { pollLoginStatus: () => Promise<object> };
      _doPoll: () => Promise<void>;
    };
    internal._startSessionResponse = { steamId, clientId: '1' };
    internal._handler.pollLoginStatus = async () => ({ refreshToken: mobileRefresh, accountName: 'poll-test' });
    poll = internal._doPoll();
    return { actionRequired: false };
  });
  t.mock.method(LoginSession.prototype, 'refreshAccessToken', async () => {
    throw new Error('test access refresh rejection');
  });
  const result = await acquireRefreshToken({
    login: 'poll-test',
    password: 'example',
    sharedSecret: null,
    platformType: EAuthTokenPlatformType.MobileApp,
    signal: AbortSignal.timeout(2000),
  });
  await poll;
  assert.deepEqual(result, {
    ok: true, data: { refreshToken: mobileRefresh, steamId, accountName: 'poll-test' },
  });
});

test('bulk maFile attachment leaves all cached accounts intact after a disk write failure', async (t) => {
  const account = await newAccount('bulk-write-failure');
  const vault = join(app.getPath(), 'steamdock-vault.dat');
  const before = await fs.readFile(vault);
  const rename = fs.rename.bind(fs);
  t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (to === vault) throw Object.assign(new Error('simulated vault write failure'), { code: 'EACCES' });
    await rename(from, to);
  });

  await assert.rejects(bulkImportAccounts('new-bulk-user:password', {
    mafiles: [{
      name: 'bulk-write-failure.maFile', content: JSON.stringify({ shared_secret: secret, account_name: account.login }),
    }],
  }), /simulated vault write failure/);
  const cached = await getStoredAccount(account.id);
  assert.equal(cached?.guard, null);
  assert.equal(cached?.sharedSecret, null);
  assert.deepEqual(await fs.readFile(vault), before);
});

test('maFile account mismatches are rejected for explicit targets, PC targets, bulk links, and promotion', async () => {
  const account = await newAccount('identity-check', { steamId });
  const foreignMafile = JSON.stringify({ shared_secret: secret, account_name: account.login, steamid: otherSteamId });
  const wrongTokenMafile = JSON.stringify({
    shared_secret: secret,
    Session: { SteamID: otherSteamId, RefreshToken: mobileRefresh },
  });
  assert.equal(parseGuardInput(wrongTokenMafile)?.sessionTokenMismatch, true);
  assert.equal(parseGuardInput(wrongTokenMafile)?.sessionRefreshToken, null);

  for (const target of [account.id, 'pc:' + steamId]) {
    const result = await importMafiles([{ name: 'foreign.maFile', content: foreignMafile, targetAccountId: target }]);
    assert.equal(result.skipped, 1);
    assert.match(result.errors[0]!, /SteamID mismatch/);
  }
  const spoofedPc = await importMafiles([{
    targetAccountId: 'pc:' + steamId, targetSteamId: otherSteamId, content: foreignMafile,
  }]);
  assert.equal(spoofedPc.skipped, 1);
  assert.equal((await upsertAccount({ id: account.id, login: account.login, secret: '', guard: foreignMafile })).ok, false);
  assert.equal((await upsertAccount({
    id: account.id, login: account.login, secret: jwt({ sub: otherSteamId, aud: ['client', 'derive'] }),
  })).ok, false);
  const bulk = await bulkImportAccounts('', {
    mafiles: [{ name: account.login + '.maFile', content: foreignMafile }],
  });
  assert.equal(bulk.linkedMafiles, 0);
  assert.match(bulk.errors[0]!, /SteamID mismatch/);

  const imported = await importMafiles([{ content: foreignMafile, mode: 'standalone' }]);
  assert.equal(imported.addedStandalone, 1);
  const promoted = await promoteStandaloneGuard(imported.entryIds[0]!, { login: account.login, secret: mobileRefresh });
  assert.equal(promoted.ok, false);
  assert.equal((await getStoredAccount(account.id))?.guard, null);
});

test('pending status round-trips and an account rename preserves its old guard as standalone', async () => {
  const pending = parseGuardInput(JSON.stringify({
    shared_secret: secret, steamid: steamId, fully_enrolled: false,
  }));
  assert.ok(pending);
  const built = buildStoredGuardFromParsed(pending);
  assert.equal(built.pendingFinalize, true);
  assert.equal(parseGuardInput(formatMafileJson(built, { includeSession: false }))?.pendingFinalize, true);
  assert.equal(buildStoredGuardFromParsed(parseGuardInput(secret)!, { existing: built }).pendingFinalize, true);
  const enrolled = parseGuardInput(JSON.stringify({ shared_secret: secret, fully_enrolled: true }));
  assert.equal(buildStoredGuardFromParsed(enrolled!, { existing: built }).pendingFinalize, undefined);

  const account = await newAccount('old-guard-login', { guard: JSON.stringify({
    shared_secret: secret, account_name: 'old-guard-login', fully_enrolled: false,
  }) });
  const edited = await upsertAccount({ id: account.id, login: 'new-guard-login', secret: 'new_password' });
  assert.equal(edited.ok && edited.preservedOldGuardAsStandalone, true);
  assert.equal((await getStoredAccount(account.id))?.guard, null);

  // The standalone entry remains linkable and retains its pending state.
  const relinked = await upsertAccount({ login: 'old-guard-login', secret: 'example_password' });
  assert.equal(relinked.ok && relinked.linkedStandaloneGuard, true);
  assert.equal(relinked.ok && relinked.account.guardCapabilities?.pendingFinalize, true);
});

test('saving issued credentials creates a standalone entry if the account was deleted', async () => {
  const account = await newAccount('deleted-before-enrollment-save');
  await deleteAccount(account.id);
  const guard = mobileTarget('deleted-entry').guard!;
  const id = await saveGuardForEntry(account.id, guard, guard.steamId, { login: account.login });
  assert.notEqual(id, account.id);
  const saved = await storedTarget(id);
  assert.equal(saved.source, 'standalone');
  assert.equal(saved.guard?.revocationCode, guard.revocationCode);
});

test('time sync floors the local midpoint to a whole second', async (t) => {
  let calls = 0;
  t.mock.method(Date, 'now', () => [1_700_000_000_800, 1_700_000_001_000][Math.min(calls++, 1)]!);
  t.mock.method(globalThis, 'fetch', async () => Response.json({ response: { server_time: '1700000003' } }));
  assert.deepEqual(await syncSteamTimeOffset(true), { ok: true, offsetSec: 3, syncedAt: 1_700_000_001_000 });
});

test('finalization advances TOTP slots across rejected codes and updated server times', async (t) => {
  const guard = mobileTarget('finalization', true).guard!;
  const account = await newAccount('finalization-account', { guard: formatMafileJson(guard, { includeSession: true }) });
  mockMobileAccess(t);
  const nowMs = 1_700_000_010_000;
  const now = Math.floor(nowMs / 1000);
  t.mock.method(Date, 'now', () => nowMs);
  const submitted: Record<string, unknown>[] = [];
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    if (url.includes('/QueryTime/')) return Response.json({ response: { server_time: now } });
    assert.match(url, /FinalizeAddAuthenticator/);
    submitted.push(inputJson(init));
    const reply = submitted.length === 1 ? { status: 88, server_time: now + 1 }
      : submitted.length === 2 ? { status: 1, success: true, want_more: true, server_time: now + 2 }
      : { status: 1, success: true };
    return Response.json({ response: reply });
  });

  assert.deepEqual(await finalizeAddAuthenticator(await storedTarget(account.id), '11111'), { ok: true });
  assert.deepEqual(submitted.map((payload) => payload.authenticator_time), [now, now + 31, now + 62]);
  assert.equal(new Set(submitted.map((payload) => payload.authenticator_code)).size, 3);
  for (const payload of submitted) {
    assert.equal(payload.authenticator_code, generateSteamGuardCode(secret, Number(payload.authenticator_time) * 1000, 0));
  }
  assert.equal((await storedTarget(account.id)).guard?.pendingFinalize, undefined);
});

test('pending discard checks Steam and serializes against an in-progress transfer', async (t) => {
  const account = await newAccount('pending-cancel', {
    guard: formatMafileJson(mobileTarget('pending', true).guard!, { includeSession: true }),
  });
  const target = await storedTarget(account.id);
  mockMobileAccess(t);
  let onRequest!: () => void;
  let reply!: (response: Response) => void;
  const entered = new Promise<void>((resolve) => { onRequest = resolve; });
  const pendingResponse = new Promise<Response>((resolve) => { reply = resolve; });
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.includes('/RemoveAuthenticatorViaChallengeContinue/')) {
      onRequest();
      return pendingResponse;
    }
    assert.match(url, /QueryStatus/);
    return Response.json({ response: { state: 1 } });
  });

  const transfer = finishRemoveOrTransferChallenge(target, { smsCode: '12345', generateNewToken: true });
  await entered;
  const busy = await cancelPendingAuthenticator(target, true);
  assert.equal(!busy.ok && busy.reason, 'STATUS_UNKNOWN');
  reply(Response.json({ response: { success: false } }));
  assert.equal((await transfer).ok, false);
  const active = await cancelPendingAuthenticator(target, false);
  assert.equal(!active.ok && active.reason, 'ACTIVE_ON_STEAM');
  assert.equal((await storedTarget(account.id)).guard?.pendingFinalize, true);
  assert.deepEqual(await cancelPendingAuthenticator(target, true), { ok: true });
  assert.equal((await storedTarget(account.id)).guard, null);
});

test('enrollment and transfer retain issued maFile and R-code when vault persistence fails', async (t) => {
  const account = await newAccount('emergency-recovery', {
    guard: formatMafileJson(mobileTarget('emergency').guard!, { includeSession: true }),
  });
  mockMobileAccess(t);
  const target = await storedTarget(account.id);
  const diskWritable = t.mock.method(safeStorage, 'isEncryptionAvailable', () => false);
  const newSharedSecret = Buffer.alloc(20, 1).toString('base64');
  const vault = join(app.getPath(), 'steamdock-vault.dat');
  const rename = fs.rename.bind(fs);
  const writeFailure = t.mock.method(fs, 'rename', async (from: string, to: string) => {
    if (to === vault) throw new Error('test vault became read-only');
    await rename(from, to);
  });
  const steam = t.mock.method(globalThis, 'fetch', async (url: string) => {
    if (url.includes('/QueryTime/')) return Response.json({ response: { server_time: Math.floor(Date.now() / 1000) } });
    const issued = { status: 1, shared_secret: newSharedSecret, revocation_code: 'R98765', steamid: steamId };
    if (url.includes('/AddAuthenticator/')) return Response.json({ response: issued });
    assert.match(url, /RemoveAuthenticatorViaChallengeContinue/);
    return Response.json({ response: { success: true, replacement_token: issued } });
  });

  assert.equal((await beginAddAuthenticator(target)).ok, false);
  assert.equal((await finishRemoveOrTransferChallenge(target, { smsCode: '12345', generateNewToken: true })).ok, false);
  assert.equal(steam.mock.callCount(), 0);
  diskWritable.mock.restore();
  const add = await beginAddAuthenticator(target);
  const transfer = await finishRemoveOrTransferChallenge(target, { smsCode: '12345', generateNewToken: true });
  for (const result of [add, transfer]) {
    assert.equal(result.ok, false);
    assert.equal(result.persistError, true);
    assert.equal(result.revocationCode, 'R98765');
    assert.equal(result.recoveryAvailable, true);
    assert.ok(result.recoveryToken);
    assert.equal(getGuardRecovery(result.recoveryToken)?.guard.sharedSecret, newSharedSecret);
  }
  assert.equal(getGuardRecovery(add.recoveryToken!)?.guard.pendingFinalize, true);
  assert.equal((await storedTarget(account.id)).guard?.sharedSecret, secret);

  writeFailure.mock.restore();
  assert.deepEqual(await retryGuardRecovery(transfer.recoveryToken!), { ok: true, entryId: account.id });
  assert.equal((await storedTarget(account.id)).guard?.sharedSecret, newSharedSecret);
  assert.equal(getGuardRecovery(transfer.recoveryToken!), undefined);
});

test('confirmation requests retry redirects and needauth with fresh cookies and unique mutation keys', async (t) => {
  const target = mobileTarget('confirmations');
  let sessionCount = 0;
  t.mock.method(LoginSession.prototype, 'getWebCookies', async () => {
    sessionCount++;
    return ['steamLoginSecure=test-web-session', 'sessionid=' + sessionCount];
  });
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  const mutations: URLSearchParams[] = [];
  const failures = new Map([
    ['getlist', 'redirect'], ['details', 'needauth'], ['multiajaxop', 'redirect'], ['ajaxop', 'needauth'],
  ]);
  t.mock.method(globalThis, 'fetch', async (raw: string, init?: RequestInit) => {
    if (raw.includes('/QueryTime/')) {
      return Response.json({ response: { server_time: Math.floor(now / 1000) } });
    }
    assert.equal(init?.redirect, 'manual');
    const url = new URL(raw);
    const operation = url.pathname.split('/')[2]!;
    if (operation === 'multiajaxop' || operation === 'ajaxop') {
      mutations.push(init?.method === 'POST' ? new URLSearchParams(String(init.body)) : url.searchParams);
      // Advance the clock behind a real short wait so the test exercises the timestamp gate.
      setTimeout(() => { now += 1000; }, 5);
    }
    const fail = failures.get(operation);
    failures.delete(operation);
    if (fail === 'redirect') return new Response(null, { status: 302 });
    if (fail === 'needauth') return Response.json({ needauth: true });
    return Response.json({ success: true, conf: [], html: '<div>Details</div>' });
  });

  assert.equal((await fetchConfirmations(target, 'en')).ok, true);
  assert.equal((await fetchConfirmationDetails(target, '1', 'en')).ok, true);
  assert.equal(sessionCount, 3);

  const items = Array.from({ length: 28 }, (_, index) => ({ id: String(index + 1), nonce: '2' }));
  const [batch, single] = await Promise.all([
    respondConfirmationsBatch(target, items, 'allow', 'en'),
    respondConfirmation(target, { id: '90', nonce: '3' }, 'allow', 'en'),
  ]);
  assert.deepEqual(batch, { ok: true, processed: 28 });
  assert.deepEqual(single, { ok: true });
  assert.equal(sessionCount, 5);
  assert.deepEqual(mutations.map((qs) => qs.getAll('cid[]').length), [25, 25, 3, 0, 0]);
  const times = mutations.map((qs) => Number(qs.get('t')));
  assert.ok(times.every((time, index) => index === 0 || time > times[index - 1]!));
  assert.equal(new Set(mutations.map((qs) => qs.get('k'))).size, mutations.length);
});

test('session invalidation fences old refreshes without removing the current in-flight request', async (t) => {
  const target = mobileTarget('invalidate-in-flight');
  const pending: (() => void)[] = [];
  t.mock.method(LoginSession.prototype, 'refreshAccessToken', function (this: LoginSession) {
    return new Promise<void>((resolve) => pending.push(() => {
      this.accessToken = mobileAccess;
      resolve();
    }));
  });
  const stale = resolveMobileAccessToken(target);
  await setImmediate();
  invalidateGuardSession(target.id);
  const fresh = resolveMobileAccessToken(target);
  await setImmediate();
  pending[0]!();
  assert.equal((await stale).ok, false);

  const shared = resolveMobileAccessToken(target);
  assert.equal(pending.length, 2);
  pending[1]!();
  assert.equal((await fresh).ok, true);
  assert.equal((await shared).ok, true);
  assert.equal((await resolveMobileAccessToken(target)).ok, true);
  assert.equal(pending.length, 2);
});

test('cancelled connect cannot persist a token and revoking the current jti clears its cached token', async (t) => {
  const account = await newAccount('session-write', { guard: secret });
  const cancelled = await connectMobileSessionWithToken(account.id, mobileRefresh, () => false);
  assert.equal(cancelled.ok, false);
  assert.equal((await storedTarget(account.id)).guard?.mobileRefreshToken, null);
  let current = true;
  const rename = fs.rename.bind(fs);
  const renameMock = t.mock.method(fs, 'rename', async (from: string, to: string) => {
    await rename(from, to);
    current = false;
  });
  const cancelledDuringSave = await connectMobileSessionWithToken(account.id, mobileRefresh, () => current);
  assert.equal(cancelledDuringSave.ok, false);
  assert.equal((await storedTarget(account.id)).guard?.mobileRefreshToken, null);
  const vault = await fs.readFile(join(app.getPath(), 'steamdock-vault.dat'));
  const written: { accounts: Array<{ id: string; guard?: { mobileRefreshToken: string | null } }> } =
    JSON.parse(vault.subarray(4).toString('utf8'));
  assert.equal(written.accounts.find((entry) => entry.id === account.id)?.guard?.mobileRefreshToken, null);
  renameMock.mock.restore();

  const result = await connectMobileSessionWithToken(account.id, mobileRefresh);
  assert.equal(result.ok && result.persisted, true);
  mockMobileAccess(t);
  t.mock.method(globalThis, 'fetch', async (url: string, init?: RequestInit) => {
    assert.match(url, /RevokeRefreshToken/);
    assert.equal(init?.method, 'POST');
    return Response.json({ response: {} });
  });
  const target = await storedTarget(account.id);
  assert.deepEqual(await revokeAuthorizedDevice(target, '12345', 'permanent'), { ok: true });
  assert.equal((await storedTarget(account.id)).guard?.mobileRefreshToken, null);
  await disconnectMobileSession(account.id);
});

test('bulk export cannot overwrite backups, reports partial writes, and rejects foreign IPC senders', async (t) => {
  await newAccount('export-subject', { guard: secret, steamId });
  const dir = join(process.env.STEAMDOCK_TEST_DIR!, 'export');
  await fs.mkdir(dir);
  const existing = join(dir, steamId + '.maFile');
  await fs.writeFile(existing, 'original backup');
  const mainFrame = {};
  const webContents = { mainFrame, send: () => {} };
  const window = { webContents, isDestroyed: () => false } as unknown as BrowserWindow;
  registerGuardIpc({
    getWindow: () => window,
    askGuardCode: async () => null,
    dismissGuardPrompts: () => {},
  });
  t.mock.method(dialog, 'showOpenDialog', async () => ({ canceled: false, filePaths: [dir] }));
  const event = { sender: webContents, senderFrame: mainFrame };
  const exportAll = handlers.get('guard:export-all')!;
  assert.throws(() => exportAll({ sender: {}, senderFrame: mainFrame }), /Unauthorized IPC sender/);
  assert.throws(() => exportAll({ sender: webContents, senderFrame: {} }), /Unauthorized IPC sender/);
  const invalidReveal = await handlers.get('guard:reveal-secret')!(event, { entryId: 'absent', field: 'sharedSecret' });
  assert.equal(invalidReveal, null);

  const result = await exportAll(event) as { ok: boolean; count: number };
  assert.equal(result.ok, true);
  assert.ok(result.count > 0);
  assert.equal(await fs.readFile(existing, 'utf8'), 'original backup');
  assert.ok(parseGuardInput(await fs.readFile(join(dir, steamId + '_2.maFile'), 'utf8')));

  const writeFile = fs.writeFile.bind(fs);
  let newFiles = 0;
  t.mock.method(fs, 'writeFile', async (...args: Parameters<typeof fs.writeFile>) => {
    if (newFiles === 1) throw new Error('disk full');
    await writeFile(...args);
    newFiles++;
  });
  const partial = await exportAll(event) as { ok: boolean; count: number; dir: string; error: string };
  assert.deepEqual(partial, { ok: false, count: 1, dir, error: 'disk full' });
  assert.equal(await fs.readFile(existing, 'utf8'), 'original backup');
});
