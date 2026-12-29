import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test, { type TestContext } from 'node:test';
import SteamUser from 'steam-user';
import schema from 'steam-user/protobufs/generated/_load.js';
import { unsubscribeWorkshopItems } from '../src/main/steam/workshop';
import { webCookies } from './fixtures/workshop';

const steamId = '76561198000000000';
const otherId = '76561198000000001';
const page = schema.CPublishedFile_GetUserFiles_Response;
const done = (removed: number) => ({ status: 'done', removed, remaining: 0 });

const setup = (t: TestContext, games = [730, 730, 4000]) => {
  const client = new SteamUser({ dataDirectory: null, autoRelogin: false });
  client.steamID = { accountid: 39734272, toString: () => steamId, getSteamID64: () => steamId };
  const controller = new AbortController();
  const calls: string[] = [];
  const progress: string[] = [];
  const state = {
    remaining: games.slice(),
    includeApps: true,
    cookies: webCookies(steamId) as string[] | null,
    respond: null as null | ((id: number, signal: AbortSignal) => Response | Promise<Response> | undefined),
  };
  client._send = (header, _, callback) => {
    assert.equal(header.proto.target_job_name, 'PublishedFile.GetUserFiles#1');
    calls.push('count');
    const apps = state.includeApps ? [...new Set(state.remaining)].map((appid) => ({ appid })) : [];
    const publishedfiledetails = state.remaining.length ? [{ consumer_appid: state.remaining[0] }] : [];
    callback(page.encode({ total: state.remaining.length, apps, publishedfiledetails }).finish(), { proto: { eresult: 1 } });
  };
  t.mock.method(globalThis, 'fetch', async (_url: unknown, init?: RequestInit) => {
    const id = Number(new URLSearchParams(String(init?.body)).get('appid'));
    calls.push('bulk ' + id);
    const reply = state.respond?.(id, init!.signal!);
    if (reply) return reply;
    state.remaining = state.remaining.filter((appid) => id !== 0 && appid !== id);
    return Response.json({ success: 1 });
  });
  const run = (isCurrent?: () => Promise<boolean>) => {
    const pending = unsubscribeWorkshopItems(client, steamId, controller.signal, (phase) => progress.push(phase), isCurrent);
    if (state.cookies) client.emit('webSession', 'testSession', state.cookies);
    return pending;
  };
  return { client, calls, progress, state, controller, run };
};

test('Workshop removes inaccessible items in bulk even without item IDs or app details', async (t) => {
  const { calls, run } = setup(t, Array(476).fill(0));
  assert.deepEqual(await run(), done(476));
  assert.deepEqual(calls, ['count', 'bulk 0', 'count']);
});

test('Workshop never assumes an entire list belongs to the first game when apps is absent', async (t) => {
  const { calls, run, state } = setup(t);
  state.includeApps = false;
  assert.deepEqual(await run(), done(3));
  assert.deepEqual(calls, ['count', 'bulk 0', 'count']);
});

test('Workshop uses one action per game if Steam requires an app filter, regardless of item count', async (t) => {
  const { calls, run, state } = setup(t, [...Array(475).fill(730), 4000]);
  state.respond = (id) => !id ? Response.json({ success: SteamUser.EResult.InvalidParam }) : undefined;
  assert.deepEqual(await run(), done(476));
  assert.deepEqual(calls, ['count', 'bulk 0', 'bulk 730', 'bulk 4000', 'count']);
});

test('Workshop rechecks the account before an irreversible action and before each additional game', async (t) => {
  const { calls, state, run } = setup(t);
  assert.deepEqual(await run(async () => false), { status: 'canceled', removed: 0 });
  assert.deepEqual(calls, ['count']);
  calls.length = 0;
  state.respond = (id) => !id ? Response.json({ success: 0 }) : undefined;
  let checks = 0;
  assert.deepEqual(await run(async () => ++checks === 1), { status: 'incomplete', removed: 0 });
  assert.deepEqual(calls, ['count', 'bulk 0']);
});

test('Workshop continues past a rejected game and reports only verified removals', async (t) => {
  const { calls, run, state } = setup(t, [730, 730, 4000, 440]);
  state.respond = (id) => !id || id === 4000 ? Response.json({ success: SteamUser.EResult.Fail }) : undefined;
  assert.deepEqual(await run(), { status: 'incomplete', removed: 3, remaining: 1 });
  assert.deepEqual(calls, ['count', 'bulk 0', 'bulk 730', 'bulk 4000', 'bulk 440', 'count', 'count']);
});

test('Workshop retains a verified partial count if a later read fails', async (t) => {
  const { client, run, state } = setup(t, [730, 730, 730]);
  const read = client._send;
  state.respond = () => {
    state.remaining = [730];
    client._send = (...args) => {
      read(...args);
      client._send = () => { throw new Error('test failure'); };
    };
    return Response.json({ success: 1 });
  };
  assert.deepEqual(await run(), { status: 'incomplete', removed: 2 });
});

test('Workshop refuses missing, conflicting or mismatched Steam web sessions before posting', async (t) => {
  const { calls, state, run } = setup(t);
  for (const cookies of [
    [], webCookies(otherId), webCookies(steamId, otherId), [...webCookies(steamId), ...webCookies(otherId)],
    [webCookies(steamId)[0], 'sessionid=different'], ['steamLoginSecure=invalid', 'sessionid=testSession'],
  ]) {
    state.cookies = cookies;
    assert.deepEqual(await run(), { status: 'no-session', removed: 0 });
    assert.deepEqual(calls.splice(0), ['count']);
  }
});

test('Workshop checks for cancellation and changed CM identity after awaiting preferences', async (t) => {
  const { client, calls, controller, run } = setup(t);
  assert.deepEqual(await run(async () => { client.steamID = null; return true; }), { status: 'no-session', removed: 0 });
  client.steamID = { accountid: 39734272, toString: () => steamId, getSteamID64: () => steamId };
  assert.deepEqual(await run(async () => { controller.abort(); return true; }), { status: 'canceled', removed: 0 });
  assert.deepEqual(calls, ['count', 'count']);
});

test('Workshop needs a valid EResult and explicit zero total to report no subscriptions', async (t) => {
  const { calls, client, state, run } = setup(t, []);
  state.cookies = null;
  assert.deepEqual(await run(), done(0));
  assert.deepEqual(calls, ['count']);
  assert.equal(client.listenerCount('webSession'), 0);
  for (const [body, code] of [
    [page.encode({}).finish(), 1], [Buffer.from([0xff]), 1],
    [page.encode({ total: 0 }).finish(), undefined], [page.encode({ total: 0, publishedfiledetails: [{}] }).finish(), 1],
  ] as const) {
    client._send = (_, __, reply) => reply(body, { proto: { eresult: code } });
    assert.deepEqual(await run(), { status: 'incomplete', removed: 0 });
  }
});

test('Workshop stops at a Steam limit, expired session, redirect, or ambiguous HTTP error without replay', async (t) => {
  const { state, calls, run } = setup(t);
  for (const [response, status] of [
    [new Response(null, { status: 429 }), 'rate-limited'],
    [Response.json({ success: SteamUser.EResult.RateLimitExceeded }), 'rate-limited'],
    [new Response(null, { status: 302, headers: { Location: 'https://example.invalid/' } }), 'no-session'],
    [new Response(null, { status: 403 }), 'no-session'],
    [Response.json({ success: SteamUser.EResult.NotLoggedOn }), 'no-session'],
    [new Response(null, { status: 503 }), 'incomplete'],
    [new Response('<html>not JSON</html>'), 'incomplete'],
    [Response.json({}), 'incomplete'],
    [Response.json({ success: true }), 'incomplete'],
  ] as const) {
    state.respond = () => response;
    assert.deepEqual(await run(), { status, removed: 0 });
    assert.deepEqual(calls.splice(0), ['count', 'bulk 0']);
  }
});

test('Workshop does not claim success if final verification fails', async (t) => {
  const { state, calls, client, run } = setup(t);
  state.respond = () => {
    client._send = () => { throw new Error('test failure'); };
    return Response.json({ success: 1 });
  };
  assert.deepEqual(await run(), { status: 'incomplete', removed: 0 });
  assert.deepEqual(calls, ['count', 'bulk 0']);
});

test('Workshop verifies a partial result and does not repeat the same game request', async (t) => {
  const { state, calls, run } = setup(t, [730, 730, 730]);
  state.respond = () => {
    state.remaining = [730];
    return Response.json({ success: 1 });
  };
  assert.deepEqual(await run(), { status: 'incomplete', removed: 2, remaining: 1 });
  assert.deepEqual(calls, ['count', 'bulk 730', 'count', 'count']);
});

test('Workshop waits for a delayed count update without repeating the bulk action', async (t) => {
  const { state, calls, run, client } = setup(t);
  const read = client._send;
  state.respond = () => {
    client._send = (...args) => { read(...args); state.remaining = []; };
    return Response.json({ success: 1 });
  };
  assert.deepEqual(await run(), done(3));
  assert.deepEqual(calls, ['count', 'bulk 0', 'count', 'count']);
});

test('Workshop cancels the pending web session and releases all listeners without posting', async (t) => {
  const { state, controller, calls, run, client } = setup(t);
  state.cookies = null;
  const pending = run();
  await Promise.resolve();
  controller.abort();
  assert.deepEqual(await pending, { status: 'canceled', removed: 0 });
  assert.equal(client.listenerCount('webSession'), 0);
  assert.equal(client.listenerCount('disconnected'), 0);
  assert.deepEqual(calls, ['count']);
});

test('Workshop abort after dispatch never promises to undo the request or launches another one', async (t) => {
  const { state, calls, controller, run } = setup(t);
  let interrupted = false;
  state.respond = (_, signal) => new Promise((_resolve, reject) => {
    signal.addEventListener('abort', () => { interrupted = true; reject(signal.reason); }, { once: true });
    controller.abort();
  });
  assert.deepEqual(await run(), { status: 'incomplete', removed: 0 });
  assert.ok(interrupted);
  assert.deepEqual(calls, ['count', 'bulk 0']);
});

test('Workshop releases pending requests on timeout or disconnect and ignores late replies', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { client, controller, run } = setup(t);
  for (const disconnect of [true, false]) {
    let reply!: Parameters<SteamUser['_send']>[2];
    let count = 0;
    client._send = (_, __, callback) => { reply = callback; count++; };
    const pending = run();
    if (disconnect) client.emit('disconnected');
    else t.mock.timers.tick(20_000);
    assert.deepEqual(await pending, { status: 'incomplete', removed: 0 });
    reply(page.encode({ total: 2 }).finish(), { proto: { eresult: 1 } });
    assert.equal(count, 1);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    assert.equal(client.listenerCount('disconnected'), 0);
  }
});
