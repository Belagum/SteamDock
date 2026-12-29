import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import test from 'node:test';
import SteamUser from 'steam-user';
import schema from 'steam-user/protobufs/generated/_load.js';
import { unsubscribeWorkshopItems } from '../src/main/steam/workshop';

const steamId = '76561198000000000';
const list = schema.CPublishedFile_GetUserFiles_Request;
const page = schema.CPublishedFile_GetUserFiles_Response;
const unsubscribe = schema.CPublishedFile_Unsubscribe_Request;
type Item = NonNullable<ReturnType<typeof page.toObject>['publishedfiledetails']>[number];

const setup = (subscriptions: Item[]) => {
  const client = new SteamUser({ dataDirectory: null, autoRelogin: false });
  client.steamID = { accountid: 39734272, toString: () => steamId, getSteamID64: () => steamId };
  const controller = new AbortController();
  const calls: string[] = [];
  const progress: number[][] = [];
  const failures = new Map<string, number>();
  const remaining = subscriptions.slice();
  client._send = (header, bytes, callback) => {
    if (header.proto.target_job_name === 'PublishedFile.GetUserFiles#1') {
      const request = list.toObject(list.decode(bytes), { longs: String });
      calls.push('page ' + request.page);
      const offset = (request.page - 1) * request.numperpage;
      callback(page.encode({
        total: remaining.length, startindex: offset,
        publishedfiledetails: remaining.slice(offset, offset + request.numperpage),
      }).finish(), { proto: { eresult: 1 } });
      return;
    }
    const { publishedfileid } = unsubscribe.toObject(unsubscribe.decode(bytes), { longs: String });
    calls.push(publishedfileid);
    const eresult = failures.get(publishedfileid) ?? SteamUser.EResult.OK;
    if (eresult === 1) {
      for (let i = remaining.length - 1; i >= 0; i--) {
        if (remaining[i].publishedfileid === publishedfileid) remaining.splice(i, 1);
      }
    }
    callback(Buffer.alloc(0), { proto: { eresult } });
  };
  const run = (afterItem?: () => void) => unsubscribeWorkshopItems(client, steamId, controller.signal,
    (done, total) => { progress.push([done, total]); afterItem?.(); });
  return { client, calls, progress, failures, controller, run };
};

const items = [{ publishedfileid: '11', consumer_appid: 730 }, { publishedfileid: '12', consumer_appid: 4000 }];

test('Workshop snapshots all pages before mutations, including duplicate IDs and inaccessible details', async () => {
  const many = Array.from({ length: 112 }, (_, i) => ({ publishedfileid: String(i + 1), consumer_appid: i + 1 }));
  const { calls, progress, run } = setup([...many, many[0]!, { publishedfileid: '999', result: 15 }]);
  assert.deepEqual(await run(), { status: 'done', removed: 113, remaining: 0 });
  assert.deepEqual(calls, ['page 1', 'page 2', 'page 3', ...many.map((item) => item.publishedfileid), '999', 'page 1']);
  assert.deepEqual(progress.at(-1), [113, 113]);
});

test('Workshop still checks later pages after a whole page with no usable file IDs', async () => {
  const { calls, run } = setup([...Array.from({ length: 50 }, () => ({ result: 15 })), ...items]);
  assert.deepEqual(await run(), { status: 'incomplete', removed: 2, remaining: 50 });
  assert.deepEqual(calls, ['page 1', 'page 2', '11', '12', 'page 1']);
});

test('Workshop revalidates the login after pagination and before the first removal', async () => {
  const { client, calls, controller } = setup(items);
  const result = await unsubscribeWorkshopItems(client, steamId, controller.signal, () => {}, async () => false);
  assert.deepEqual(result, { status: 'canceled', removed: 0 });
  assert.deepEqual(calls, ['page 1']);
});

test('Workshop needs a valid EResult and explicit zero total to report no subscriptions', async () => {
  const { calls, client, run } = setup([]);
  assert.deepEqual(await run(), { status: 'done', removed: 0, remaining: 0 });
  assert.deepEqual(calls, ['page 1']);
  for (const [body, code] of [
    [page.encode({}).finish(), 1], [Buffer.from([0xff]), 1],
    [page.encode({ total: 0 }).finish(), undefined], [page.encode({ total: 0 }).finish(), 15],
  ] as const) {
    client._send = (_, __, reply) => reply(body, { proto: { eresult: code } });
    assert.deepEqual(await run(), { status: 'incomplete', removed: 0 });
  }
});

test('Workshop skips invalid IDs, continues past a rejected item and reports verified remaining count', async () => {
  const { failures, calls, run } = setup([{ result: 9 }, { publishedfileid: '0' }, ...items]);
  failures.set('11', SteamUser.EResult.AccessDenied);
  assert.deepEqual(await run(), { status: 'incomplete', removed: 1, remaining: 3 });
  assert.deepEqual(calls, ['page 1', '11', '12', 'page 1']);
});

test('Workshop does not claim success if final verification fails', async () => {
  const { client, run } = setup(items);
  let processed = 0;
  assert.deepEqual(await run(() => {
    if (++processed === 2) client._send = () => { throw new Error('test failure'); };
  }), { status: 'incomplete', removed: 2 });
});

test('Workshop stops at a Steam rate limit without submitting more changes', async () => {
  const { failures, calls, run } = setup(items);
  failures.set('11', SteamUser.EResult.RateLimitExceeded);
  assert.deepEqual(await run(), { status: 'rate-limited', removed: 0 });
  assert.deepEqual(calls, ['page 1', '11']);
});

test('Workshop rechecks session identity and cancellation between individual removals', async () => {
  for (const canceled of [true, false]) {
    const { client, calls, controller, run } = setup(items);
    const result = await run(() => {
      if (canceled) controller.abort();
      else client.steamID = null;
    });
    assert.deepEqual(result, { status: canceled ? 'canceled' : 'no-session', removed: 1 });
    assert.deepEqual(calls, ['page 1', '11']);
  }
});

test('Workshop releases pending requests on timeout or disconnect and ignores late replies', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const disconnect of [true, false]) {
    const { client, controller, run } = setup(items);
    let reply!: Parameters<SteamUser['_send']>[2];
    let count = 0;
    client._send = (_, __, callback) => { reply = callback; count++; };
    const pending = run();
    if (disconnect) client.emit('disconnected');
    else t.mock.timers.tick(20_000);
    assert.deepEqual(await pending, { status: 'incomplete', removed: 0 });
    reply(page.encode({ total: 2, publishedfiledetails: items }).finish(), { proto: { eresult: 1 } });
    assert.equal(count, 1);
    assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
    assert.equal(client.listenerCount('disconnected'), 0);
  }
});
