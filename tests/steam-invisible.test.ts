import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { writeLocalConfigVdf } from '../src/main/steam/vdf';
import { findVdfKey, findVdfObject, parseVdf, writeVdfString, type VdfObject } from '../src/main/steam/vdf-parse';
import { app } from './fixtures/electron';

const steamId32 = '1262518949';
const prefsKey = 'FriendStoreLocalPrefs_' + steamId32;

const localConfigPath = async (t: TestContext) => {
  const root = app.getPath();
  await fs.mkdir(root, { recursive: true });
  const directory = await fs.mkdtemp(join(root, 'invisible-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return join(directory, 'localconfig.vdf');
};

const documentWith = (root: VdfObject) => writeVdfString({ UserLocalConfigStore: root });
const readConfig = async (path: string) => parseVdf(await fs.readFile(path, 'utf8'), true);

test('a missing localconfig.vdf is created with the FriendsUI preference and streaming disabled', async (t) => {
  const path = await localConfigPath(t);
  await writeLocalConfigVdf(path, steamId32, true);

  const doc = await readConfig(path);
  const friends = findVdfObject(doc, 'UserLocalConfigStore', 'friends')!;
  const storage = findVdfObject(doc, 'UserLocalConfigStore', 'WebStorage')!;
  assert.equal(friends.SignIntoFriends, '1');
  assert.equal(findVdfKey(friends, 'ePersonaState'), undefined);
  assert.equal(findVdfObject(doc, 'UserLocalConfigStore', 'streaming_v2')?.EnableStreaming, '0');
  assert.deepEqual(JSON.parse(storage[prefsKey] as string), {
    ePersonaState: 7, strNonFriendsAllowedToMsg: '',
  });
});

for (const state of [1, 7, undefined]) {
  test('merges FriendsUI preferences with ePersonaState ' + state, async (t) => {
    const path = await localConfigPath(t);
    const mixedKey = prefsKey.toUpperCase();
    const otherKey = 'FriendStoreLocalPrefs_55';
    const otherPrefs = '{ "ePersonaState": 1 }';
    const metadata = { name: 'Друг', avatar: 'example' };
    const prefs = {
      ...(state === undefined ? {} : { ePersonaState: state }),
      strNonFriendsAllowedToMsg: 'allowed',
      extra: { values: [3, 'hi'] },
    };
    const original = {
      userlocalconfigstore: {
        FrIeNdS: { SiGnInToFrIeNdS: '0', ePersonaState: '1', [steamId32]: metadata },
        WEBstorage: { [mixedKey]: JSON.stringify(prefs), [otherKey]: otherPrefs, Broken: '{bad', Other: 'value' },
        Streaming_v2: { enablestreaming: '1', Keep: 'yes' },
        Other: 'unrelated',
      },
    };
    await fs.writeFile(path, writeVdfString(original));
    await writeLocalConfigVdf(path, steamId32, true);
    const expected = structuredClone(original);
    expected.userlocalconfigstore.FrIeNdS.SiGnInToFrIeNdS = '1';
    expected.userlocalconfigstore.Streaming_v2.enablestreaming = '0';
    expected.userlocalconfigstore.WEBstorage[mixedKey] = JSON.stringify({ ...prefs, ePersonaState: 7 });

    const doc = await readConfig(path);
    const storage = findVdfObject(doc, 'UserLocalConfigStore', 'WebStorage')!;
    assert.deepEqual(JSON.parse(storage[mixedKey] as string), { ...prefs, ePersonaState: 7 });
    assert.equal(writeVdfString(doc), writeVdfString(expected));
  });
}

test('turning Invisible off preserves the raw preference and ignores malformed or absent WebStorage', async (t) => {
  const path = await localConfigPath(t);
  const raw = '{ "ePersonaState": 7, "unknown": "keep spacing" }';
  const cases: (string | VdfObject | undefined)[] = [{ [prefsKey]: raw }, { Other: 'value' }, 'malformed', undefined];
  for (const storage of cases) {
    const root: VdfObject = { friends: { SignIntoFriends: '1' } };
    if (storage !== undefined) root.WebStorage = storage;
    await fs.writeFile(path, documentWith(root));
    await writeLocalConfigVdf(path, steamId32, false);
    const expected = { ...root, friends: { SignIntoFriends: '0' }, streaming_v2: { EnableStreaming: '0' } };
    assert.deepEqual(await readConfig(path), parseVdf(documentWith(expected), true));
  }
});

test('ON → OFF → ON preserves preferences and repeated ON is idempotent', async (t) => {
  const path = await localConfigPath(t);
  await writeLocalConfigVdf(path, steamId32, true);
  const enabled = await fs.readFile(path);
  await writeLocalConfigVdf(path, steamId32, true);
  assert.deepEqual(await fs.readFile(path), enabled);
  await writeLocalConfigVdf(path, steamId32, false);
  assert.equal(findVdfObject(await readConfig(path), 'UserLocalConfigStore', 'friends')?.SignIntoFriends, '0');
  await writeLocalConfigVdf(path, steamId32, true);
  assert.deepEqual(await fs.readFile(path), enabled);
});

test('malformed or ambiguous localconfig values abort without changing the original bytes', async (t) => {
  const path = await localConfigPath(t);
  const cases: [string, RegExp][] = [
    ...['{broken', '[]', 'null', 'true', '42', '"online"'].map((raw): [string, RegExp] => [
      documentWith({ WebStorage: { [prefsKey]: raw } }), /Invalid JSON|must contain a JSON object/,
    ]),
    [documentWith({ friends: { SignIntoFriends: {} } }), /SignIntoFriends.*must be a string/],
    [documentWith({ WebStorage: { [prefsKey]: {} } }), /FriendStoreLocalPrefs.*must be a string/],
    [documentWith({ WebStorage: 'not an object' }), /WebStorage/],
    [documentWith({ friends: 'not an object' }), /friends/],
    [documentWith({ streaming_v2: 'not an object' }), /streaming_v2/],
    [documentWith({ FRIENDS: {}, friends: {} }), /Ambiguous VDF key: friends/],
    [documentWith({ friends: { SignIntoFriends: '1', signintofriends: '0' } }), /Ambiguous VDF key: SignIntoFriends/],
    [documentWith({ WebStorage: { [prefsKey]: '{}', [prefsKey.toLowerCase()]: '{}' } }), /Ambiguous VDF key: FriendStoreLocalPrefs/],
    ['"UserLocalConfigStore" { "friends" {} "friends" {} }', /Could not safely parse/],
    ['"UserLocalConfigStore" "wrong section type"', /Could not safely parse/],
    ['"UserLocalConfigStore" {} "userlocalconfigstore" {}', /Could not safely parse/],
    ['"UnexpectedRoot" {}', /Missing UserLocalConfigStore/],
    ['', /Could not safely parse/],
  ];
  for (const [original, error] of cases) {
    await fs.writeFile(path, original);
    await assert.rejects(writeLocalConfigVdf(path, steamId32, true), error);
    assert.deepEqual(await fs.readFile(path), Buffer.from(original));
  }
});

test('a non-string EnableStreaming fails validation without changing localconfig.vdf', async (t) => {
  const path = await localConfigPath(t);
  const original = Buffer.from(documentWith({
    streaming_v2: { enablestreaming: { Keep: 'yes' } },
    friends: { SignIntoFriends: '0' },
  }));
  await fs.writeFile(path, original);
  for (const invisible of [true, false]) {
    await assert.rejects(writeLocalConfigVdf(path, steamId32, invisible), /EnableStreaming.*must be a string/);
    assert.deepEqual(await fs.readFile(path), original);
  }
});

test('invalid Steam account IDs are rejected before creating or editing localconfig.vdf', async (t) => {
  const path = await localConfigPath(t);
  for (const invalid of ['0', '-1', 'abc', '4294967296', '', '01', '1.0', '1\n']) {
    await assert.rejects(writeLocalConfigVdf(path, invalid, true), /Invalid Steam account ID/);
    await assert.rejects(fs.access(path), { code: 'ENOENT' });
  }
  const original = documentWith({ friends: {} });
  await fs.writeFile(path, original);
  await assert.rejects(writeLocalConfigVdf(path, '0', false), /Invalid Steam account ID/);
  assert.deepEqual(await fs.readFile(path), Buffer.from(original));

  for (const id of ['1', '4294967295']) await writeLocalConfigVdf(path, id, true);
  const storage = findVdfObject(await readConfig(path), 'UserLocalConfigStore', 'WebStorage')!;
  assert.deepEqual(Object.keys(storage), ['FriendStoreLocalPrefs_1', 'FriendStoreLocalPrefs_4294967295']);
});

test('strict VDF round-trip preserves handwritten escaping and FriendsUI JSON', () => {
  const input = String.raw`
    "UserLocalConfigStore"
    {
      "WebStorage"
      {
        "${prefsKey}" "{\"ePersonaState\":7,\"quote\":\"say \\\"hi\\\"\",\"path\":\"C:\\\\Steam\\\\userdata\",\"items\":[\"Юникод\",\"line\\n\\t\\r\\u0001\"]}"
        "literal" "quotes: \"hi\"; path: C:\\Steam; escapes: \n\t\r"
      }
    }`;
  const doc = parseVdf(input, true);
  const roundTrip = parseVdf(writeVdfString(doc), true);
  assert.deepEqual(roundTrip, doc);
  const storage = findVdfObject(roundTrip, 'UserLocalConfigStore', 'WebStorage')!;
  assert.deepEqual(JSON.parse(storage[prefsKey] as string), {
    ePersonaState: 7, quote: 'say "hi"', path: 'C:\\Steam\\userdata', items: ['Юникод', 'line\n\t\r\u0001'],
  });
  assert.equal(storage.literal, 'quotes: "hi"; path: C:\\Steam; escapes: \n\t\r');
});
