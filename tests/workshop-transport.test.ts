import assert from 'node:assert/strict';
import test from 'node:test';
import SteamUser from 'steam-user';
import Schema from 'steam-user/protobufs/generated/_load.js';
import { unsubscribeWorkshopItems } from '../src/main/steam/workshop';

test('Workshop cleanup round-trips real Steam packets across games and verifies the empty list', async (t) => {
  const steamId = '76561197960265729';
  const items = [
    { publishedfileid: '10000000000000000001', consumer_appid: 730, result: 1 },
    { publishedfileid: '10000000000000000002', consumer_appid: 4000, result: 1 },
  ];
  const client = new SteamUser({ dataDirectory: null, autoRelogin: false }) as SteamUser & {
    _connection: { send(packet: Buffer): void };
    _handleNetMessage(packet: Buffer): void;
  };
  t.mock.method(client, 'logOn', () => assert.fail('Unexpected sign-in'));
  client.steamID = { accountid: 1, getSteamID64: () => steamId, toString: () => steamId };

  const header = Schema.CMsgProtoBufHeader;
  const list = Schema.CPublishedFile_GetUserFiles_Request;
  const unsubscribe = Schema.CPublishedFile_Unsubscribe_Request;
  const queries: ReturnType<typeof list.toObject>[] = [];
  const removals: ReturnType<typeof unsubscribe.toObject>[] = [];
  const methods: string[] = [];

  // Replace only the socket so steam-user still frames, routes and decodes each reply.
  client._connection = {
    send(packet) {
      assert.equal(packet.readUInt32LE(0), 0x80000000 + SteamUser.EMsg.ServiceMethodCallFromClient);
      const offset = 8 + packet.readUInt32LE(4);
      const request = header.toObject(header.decode(packet.subarray(8, offset)), { longs: String });
      assert.ok(request.target_job_name && request.jobid_source);
      methods.push(request.target_job_name);
      const payload = packet.subarray(offset);
      let response: Buffer;
      if (request.target_job_name === 'PublishedFile.GetUserFiles#1') {
        queries.push(list.toObject(list.decode(payload), { longs: String }));
        const remaining = items.filter((item) => !removals.some((r) => r.publishedfileid === item.publishedfileid));
        response = Schema.CPublishedFile_GetUserFiles_Response.encode({
          total: remaining.length, startindex: 0, publishedfiledetails: remaining,
        }).finish();
      } else {
        assert.equal(request.target_job_name, 'PublishedFile.Unsubscribe#1');
        removals.push(unsubscribe.toObject(unsubscribe.decode(payload), { longs: String }));
        response = Schema.CPublishedFile_Unsubscribe_Response.encode({}).finish();
      }

      const reply = header.encode({
        target_job_name: request.target_job_name, jobid_target: request.jobid_source, eresult: 1,
      }).finish();
      const prefix = Buffer.alloc(8);
      prefix.writeUInt32LE(0x80000000 + SteamUser.EMsg.ServiceMethodResponse, 0);
      prefix.writeUInt32LE(reply.length, 4);
      queueMicrotask(() => client._handleNetMessage(Buffer.concat([prefix, reply, response])));
    },
  };

  const result = await unsubscribeWorkshopItems(client, steamId, new AbortController().signal, () => {});
  assert.deepEqual(methods, [
    'PublishedFile.GetUserFiles#1', 'PublishedFile.Unsubscribe#1',
    'PublishedFile.Unsubscribe#1', 'PublishedFile.GetUserFiles#1',
  ]);
  for (const query of queries) {
    assert.equal(query.steamid, steamId);
    assert.equal(query.type, 'mysubscriptions');
    assert.equal(query.appid ?? 0, 0);
    assert.equal(query.page, 1);
    assert.equal(query.cache_max_age_seconds, 0);
  }
  assert.deepEqual(removals, items.map(({ publishedfileid, consumer_appid }) => ({
    publishedfileid, appid: consumer_appid, list_type: 1, notify_client: true,
  })));
  assert.equal(result.status, 'done');
  assert.equal(result.removed, 2);
  assert.equal(result.remaining, 0);
});
