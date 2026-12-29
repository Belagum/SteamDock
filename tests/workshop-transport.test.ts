import assert from 'node:assert/strict';
import test from 'node:test';
import SteamUser from 'steam-user';
import Schema from 'steam-user/protobufs/generated/_load.js';
import { unsubscribeWorkshopItems } from '../src/main/steam/workshop';
import { emitWebSession, webCookies } from './fixtures/workshop';

for (const games of [[730], [730, 4000]]) {
  test(`Workshop sends one bulk request for 476 subscriptions across ${games.length} game(s) and verifies via CM`, async (t) => {
    const steamId = '76561197960265729';
    const client = new SteamUser({ dataDirectory: null, autoRelogin: false }) as SteamUser & {
      _connection: { send(packet: Buffer): void };
      _handleNetMessage(packet: Buffer): void;
    };
    t.mock.method(client, 'logOn', () => assert.fail('Unexpected sign-in'));
    t.mock.method(client, 'webLogOn', () => assert.fail('Unexpected second web sign-in'));
    client.steamID = { accountid: 1, getSteamID64: () => steamId, toString: () => steamId };

    const header = Schema.CMsgProtoBufHeader;
    const list = Schema.CPublishedFile_GetUserFiles_Request;
    const queries: ReturnType<typeof list.toObject>[] = [];
    const calls: string[] = [];
    const progress: string[] = [];
    let total = 476;
    // Replace only the socket so steam-user still frames, routes and decodes each reply.
    client._connection = {
      send(packet) {
        assert.equal(packet.readUInt32LE(0), 0x80000000 + SteamUser.EMsg.ServiceMethodCallFromClient);
        const offset = 8 + packet.readUInt32LE(4);
        const request = header.toObject(header.decode(packet.subarray(8, offset)), { longs: String });
        assert.ok(request.target_job_name && request.jobid_source);
        calls.push(request.target_job_name);
        queries.push(list.toObject(list.decode(packet.subarray(offset)), { longs: String }));
        const response = Schema.CPublishedFile_GetUserFiles_Response.encode({
          total, startindex: 0, apps: total ? games.map((appid) => ({ appid })) : [],
          publishedfiledetails: total ? [{ publishedfileid: '10000000000000000001', consumer_appid: 730 }] : [],
        }).finish();
        const reply = header.encode({
          target_job_name: request.target_job_name, jobid_target: request.jobid_source, eresult: 1,
        }).finish();
        const prefix = Buffer.alloc(8);
        prefix.writeUInt32LE(0x80000000 + SteamUser.EMsg.ServiceMethodResponse, 0);
        prefix.writeUInt32LE(reply.length, 4);
        queueMicrotask(() => client._handleNetMessage(Buffer.concat([prefix, reply, response])));
      },
    };
    const fetch = t.mock.method(globalThis, 'fetch', async () => {
      calls.push('bulk');
      total = 0;
      return Response.json({ success: '1' });
    });
    const pending = unsubscribeWorkshopItems(client, steamId, new AbortController().signal, (step) => progress.push(step));
    emitWebSession(client, steamId); // Can arrive while the first CM request is still in flight.
    assert.deepEqual(await pending, { status: 'done', removed: 476, remaining: 0 });
    assert.deepEqual(calls, ['PublishedFile.GetUserFiles#1', 'bulk', 'PublishedFile.GetUserFiles#1']);
    assert.deepEqual(progress, ['bulk', 'verify']);
    for (const query of queries) {
      assert.equal(query.steamid, steamId);
      assert.equal(query.type, 'mysubscriptions');
      assert.equal(query.appid ?? 0, 0);
      assert.equal(query.return_apps, true);
      assert.equal(query.page, 1);
      assert.equal(query.numperpage, 1);
      assert.equal(query.cache_max_age_seconds, 0);
    }
    const [url, options] = fetch.mock.calls[0].arguments;
    assert.equal(url, 'https://steamcommunity.com/sharedfiles/unsubscribeall/');
    assert.equal(options?.method, 'POST');
    assert.equal(options.redirect, 'manual');
    const headers = new Headers(options.headers);
    assert.equal(headers.get('cookie'), webCookies(steamId).slice(0, 2).join('; '));
    assert.equal(headers.get('origin'), 'https://steamcommunity.com');
    assert.equal(headers.get('x-requested-with'), 'XMLHttpRequest');
    assert.match(headers.get('content-type')!, /^application\/x-www-form-urlencoded/);
    const appid = games.length === 1 ? '730' : '0';
    assert.deepEqual(Object.fromEntries(new URLSearchParams(String(options.body))), {
      sessionid: 'testSession', appid, filetype: '18',
    });
  });
}
