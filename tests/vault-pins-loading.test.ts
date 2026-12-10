import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test, { mock } from 'node:test';
import { getPcPinViews, listAccounts, listGuardEntries, setAccountPin } from '../src/main/store';
import { app } from './fixtures/electron';

const steamId = '76561199222784677';
const pcOnly = '76561197960287930';
const account = {
  id: 'legacy', label: 'Legacy', login: 'example', steamId: null, authKind: 'password',
  secret: 'example-password', sharedSecret: null, note: '', createdAt: 0, lastLoginAt: null,
};
const standalone = {
  id: 'guard', login: 'guard', steamId: null, guard: { sharedSecret: Buffer.alloc(20, 7).toString('base64') },
};
const request = { source: 'vault', id: account.id, expectedKey: 'vault:legacy', expectedLogin: account.login } as const;
const encode = (data: object) => Buffer.from('SDV1' + JSON.stringify(data));
const initial = { version: 1, settings: { language: 'en' }, accounts: [account], guards: [standalone] };
const reloadPath = process.env.STEAMDOCK_PIN_RELOAD_PATH;

if (reloadPath) {
  mock.method(app, 'getPath', () => dirname(reloadPath));
  if (process.env.STEAMDOCK_PIN_RETRY_LOAD === '1') {
    const raw = await fs.readFile(reloadPath);
    await fs.writeFile(reloadPath, 'SDV1{broken');
    await assert.rejects(listAccounts(), /Could not open the SteamDock vault/);
    await fs.writeFile(reloadPath, raw);
  }
  const views = await listAccounts();
  const guards = await listGuardEntries();
  const pcPinView = await getPcPinViews();
  const addedPin = process.env.STEAMDOCK_PIN_ADD_AFTER_LOAD === '1' ? await setAccountPin({
    source: 'pc', id: pcOnly, expectedKey: `steam:${pcOnly}`, pinned: true,
  }, async () => true) : undefined;
  process.stdout.write(JSON.stringify({
    accounts: views.map(({ pinKey, pinnedAt }) => ({ pinKey, pinnedAt })),
    guards: guards.map(({ pinKey, pinnedAt }) => ({ pinKey, pinnedAt })),
    pc: [pcPinView(steamId), pcPinView(pcOnly)],
    addedPin,
  }));
} else {
  const seed = async (data: object = initial) => {
    const base = app.getPath();
    await fs.mkdir(base, { recursive: true });
    const root = await fs.mkdtemp(join(base, 'pins-'));
    const path = join(root, 'steamdock-vault.dat');
    await fs.writeFile(path, encode(data));
    return { root, path };
  };
  const coldSnapshot = (path: string, mode?: 'retry' | 'pin') => JSON.parse(execFileSync(process.execPath, [fileURLToPath(import.meta.url)], {
    env: {
      ...process.env, STEAMDOCK_PIN_RELOAD_PATH: path,
      STEAMDOCK_PIN_RETRY_LOAD: mode === 'retry' ? '1' : '0',
      STEAMDOCK_PIN_ADD_AFTER_LOAD: mode === 'pin' ? '1' : '0',
    },
    encoding: 'utf8',
  }));

  test('a pre-pinning encrypted vault loads without rewriting and retries a previous decode failure', async () => {
    const { path } = await seed();
    const snapshot = coldSnapshot(path, 'retry');
    assert.deepEqual(snapshot.accounts, [{ pinKey: request.expectedKey, pinnedAt: null }]);
    assert.deepEqual(snapshot.guards, [{ pinKey: 'guard:guard', pinnedAt: null }]);
    assert.deepEqual(await fs.readFile(path), encode(initial));
  });

  test('pin writes are atomic across write and rename failures, retryable, and strictly ordered', async (t) => {
    const { root, path } = await seed();
    t.mock.method(app, 'getPath', () => root);
    t.mock.method(Date, 'now', () => 1000);
    const pin = { ...request, pinned: true };
    const original = await fs.readFile(path);
    for (const method of ['writeFile', 'rename'] as const) {
      const failure = t.mock.method(fs, method, async () => { throw new Error(method + ' failed'); });
      await assert.rejects(setAccountPin(pin), new RegExp(method + ' failed'));
      assert.equal((await listAccounts())[0]?.pinnedAt, null);
      assert.deepEqual(await fs.readFile(path), original);
      failure.mock.restore();
      assert.deepEqual(await fs.readdir(root), ['steamdock-vault.dat']);
    }

    const saved = await setAccountPin(pin);
    assert.deepEqual(saved, { ok: true, pinKey: request.expectedKey, pinnedAt: 1000 });
    assert.deepEqual(await setAccountPin(pin), saved);
    assert.deepEqual(await setAccountPin({ ...pin, pinned: false }), { ...saved, pinnedAt: null });
    assert.deepEqual(await setAccountPin(pin), { ...saved, pinnedAt: 1001 });
    const pcRequest = { source: 'pc', id: pcOnly, expectedKey: `steam:${pcOnly}`, pinned: true } as const;
    assert.deepEqual(await setAccountPin(pcRequest, async () => true), {
      ok: true, pinKey: pcRequest.expectedKey, pinnedAt: 1002,
    });
    assert.deepEqual(coldSnapshot(path), {
      accounts: [{ pinKey: request.expectedKey, pinnedAt: 1001 }],
      guards: [{ pinKey: 'guard:guard', pinnedAt: null }],
      pc: [{ pinKey: 'steam:' + steamId, pinnedAt: null }, { pinKey: pcRequest.expectedKey, pinnedAt: 1002 }],
    });
  });

  test('mixed malformed pin maps preserve vault rows and valid own entries on cold read', async () => {
    const data = {
      ...initial,
      accounts: [account, { ...account, id: 'constructor' }, { ...account, id: '__proto__' }],
      pins: {
        bySteamId: {
          [steamId]: { pinnedAt: 11, retainForPc: true },
          [pcOnly]: { pinnedAt: 12, retainForPc: 'true' },
          invalid: { pinnedAt: 99, retainForPc: true },
        },
        byVaultId: { legacy: 7, constructor: 0, ['__proto__']: 8, missing: 10 },
        byGuardId: [13],
      },
    };
    const { path } = await seed(data);
    assert.deepEqual(coldSnapshot(path), {
      accounts: [
        { pinKey: 'vault:legacy', pinnedAt: 7 },
        { pinKey: 'vault:constructor', pinnedAt: null },
        { pinKey: 'vault:__proto__', pinnedAt: 8 },
      ],
      guards: [{ pinKey: 'guard:guard', pinnedAt: null }],
      pc: [{ pinKey: 'steam:' + steamId, pinnedAt: 11 }, { pinKey: 'steam:' + pcOnly, pinnedAt: null }],
    });
    assert.deepEqual(await fs.readFile(path), encode(data));
  });

  test('vault loading compacts extreme timestamps and prunes Steam pins without an owner', async () => {
    const otherPc = '76561198000001339';
    const data = {
      ...initial,
      guards: [{ ...standalone, steamId }],
      pins: {
        bySteamId: {
          [steamId]: { pinnedAt: Number.MAX_SAFE_INTEGER, retainForPc: false },
          [pcOnly]: { pinnedAt: 2, retainForPc: false },
          [otherPc]: { pinnedAt: 3, retainForPc: true },
        },
        byVaultId: { legacy: Number.MAX_SAFE_INTEGER - 1 },
        byGuardId: {},
      },
    };
    const { path } = await seed(data);
    const snapshot = coldSnapshot(path);
    assert.deepEqual(snapshot.accounts, [{ pinKey: request.expectedKey, pinnedAt: 2 }]);
    assert.deepEqual(snapshot.guards, [{ pinKey: `steam:${steamId}`, pinnedAt: 3 }]);
    assert.deepEqual(snapshot.pc, [
      { pinKey: `steam:${steamId}`, pinnedAt: 3 },
      { pinKey: `steam:${pcOnly}`, pinnedAt: null },
    ]);
    assert.deepEqual(await fs.readFile(path), encode(data));
    const { addedPin } = coldSnapshot(path, 'pin');
    assert.ok(addedPin.ok && addedPin.pinnedAt > 3 && Number.isSafeInteger(addedPin.pinnedAt));
    assert.deepEqual(coldSnapshot(path).pc[1], { pinKey: addedPin.pinKey, pinnedAt: addedPin.pinnedAt });
  });
}
