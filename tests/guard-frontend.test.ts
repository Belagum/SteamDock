import assert from 'node:assert/strict';
import test from 'node:test';
import type { GuardPreviewInfo } from '../src/shared/types';
import { createClipboardWriter } from '../src/main/clipboard';
import { identifyMafiles, mergeMafiles } from '../src/renderer/components/mafileInput';
import { extractSteamQrUrl } from '../src/renderer/components/guard/qrDecode';
import { getUnlinkedAccounts } from '../src/renderer/components/guard/unlinkedAccounts';
import { sortByPinnedOrder } from '../src/shared/account-order';
import type { GuardEntryView, PcSteamAccountView, SteamAccountView } from '../src/shared/types';

test('Guard sorts authenticators and backing account pins inside their own sections', () => {
  const entries = [
    { id: 'authenticator', pinnedAt: null },
    { id: 'pinned-authenticator', pinnedAt: 3 },
  ] as GuardEntryView[];
  const vault: SteamAccountView[] = ['vault', 'pinned-vault'].map((id, index) => ({
    id, login: id, label: id, pinKey: `vault:${id}`, pinnedAt: index ? 5 : null, steamId: null,
    authKind: 'password', tokenPlatform: null, hasGuard: false, guardCapabilities: null,
    note: '', createdAt: 0, lastLoginAt: null, lastCheck: null,
  }));
  const pcs: PcSteamAccountView[] = ['76561199222784677', '76561199222784678'].map((steamId, index) => ({
    steamId, login: index ? 'pc' : 'vault', pinKey: `steam:${steamId}`, pinnedAt: index ? 7 : 15,
    personaName: '', mostRecent: false, rememberPassword: false, hasSavedSession: false,
    lastUsedAt: null, vaultAccountId: null, lastCheck: null,
  }));
  const unlinked = getUnlinkedAccounts(vault, [], pcs);
  assert.deepEqual(sortByPinnedOrder(entries).map((row) => row.id), ['pinned-authenticator', 'authenticator']);
  assert.deepEqual(sortByPinnedOrder(unlinked).map((row) => [row.pinKey, row.pinnedAt]),
    [['steam:76561199222784678', 7], ['vault:pinned-vault', 5], ['vault:vault', null]]);
  assert.equal(unlinked[0]?.steamId, pcs[0]?.steamId);
});

test('extracts standalone Steam QR URLs with either supported protocol', () => {
  assert.equal(extractSteamQrUrl('https://s.team/q/1/123'), 'https://s.team/q/1/123');
  assert.equal(extractSteamQrUrl('https://s.team/q/1/123#fragment'), 'https://s.team/q/1/123');
  assert.equal(extractSteamQrUrl('http://S.TEAM/q/2/456?ignored=yes'), 'http://s.team/q/2/456?ignored=yes');
  assert.equal(extractSteamQrUrl('Steam sign-in:\n  https://s.team/q/1/123\t open on phone'), 'https://s.team/q/1/123');
});

test('rejects foreign, embedded, and malformed Steam QR URLs', () => {
  for (const text of [
    '',
    'https://evil.com/?u=https://s.team/q/1/123',
    'https://s.team.example/q/1/123',
    'https://s.team@evil.com/q/1/123',
    'https://s.team/q/1/123/extra',
    'https://s.team/extra/../q/1/123',
    'https://s.team/q/1/123extra',
    'https://s.team/q/1/123/',
    'https://s.team/q/1/no-id',
    'ftp://s.team/q/1/123',
  ]) {
    assert.equal(extractSteamQrUrl(text), null, text);
  }
});

const settleClipboard = () => new Promise<void>((resolve) => setImmediate(resolve));

test('clipboard clears an unchanged secret and preserves unrelated or newer content', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let text = '';
  const write = createClipboardWriter({
    readText: () => text,
    writeText: (value) => { text = value; },
    clear: () => { text = ''; },
  });

  await write('R-CODE', 30_000);
  t.mock.timers.tick(29_999);
  assert.equal(text, 'R-CODE');
  t.mock.timers.tick(1);
  await settleClipboard();
  assert.equal(text, '');

  await write('R-CODE', 30_000);
  text = 'copied in another app';
  t.mock.timers.tick(30_000);
  await settleClipboard();
  assert.equal(text, 'copied in another app');

  await write('R-CODE', 30_000);
  t.mock.timers.tick(15_000);
  await write('R-CODE', 30_000);
  t.mock.timers.tick(15_000);
  await settleClipboard();
  assert.equal(text, 'R-CODE');
  t.mock.timers.tick(15_000);
  await settleClipboard();
  assert.equal(text, '');

  await write('R-CODE', 30_000);
  await write('R-CODE');
  t.mock.timers.tick(30_000);
  await settleClipboard();
  assert.equal(text, 'R-CODE');
});

test('clipboard finishes an in-progress auto-clear before writing the next value', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let text = '';
  let resolveFirstRead!: (value: string) => void;
  const firstRead = new Promise<string>((resolve) => { resolveFirstRead = resolve; });
  const clipboard = {
    readText: t.mock.fn(() => firstRead),
    writeText: async (value: string) => { text = value; },
    clear: () => { text = ''; },
  };
  const write = createClipboardWriter(clipboard);

  await write('old code', 30_000);
  t.mock.timers.tick(30_000);
  await settleClipboard();
  assert.equal(clipboard.readText.mock.callCount(), 1);

  const next = write('new code', 30_000);
  await settleClipboard();
  assert.equal(text, 'old code');
  resolveFirstRead('old code');
  await next;
  assert.equal(text, 'new code');

  clipboard.readText.mock.mockImplementation(async () => text);
  t.mock.timers.tick(30_000);
  await settleClipboard();
  assert.equal(text, '');
});

test('clipboard waits for an asynchronous clear and bounds retries on permanent read failure', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  let text = '';
  let failures = 0;
  const write = createClipboardWriter({
    readText: () => {
      if (text === 'second') {
        failures++;
        throw new Error('unavailable');
      }
      return text;
    },
    writeText: (value) => { text = value; },
    clear: async () => { await pending; text = ''; },
  });
  await write('first', 10);
  t.mock.timers.tick(10);
  const second = write('second', 10);
  await settleClipboard();
  assert.equal(text, 'first');
  release();
  await second;
  assert.equal(text, 'second');
  for (let i = 0; i < 5; i++) {
    t.mock.timers.tick(100);
    await settleClipboard();
  }
  assert.equal(failures, 3);
});

test('clipboard serializes async writes and starts the timer after the latest write commits', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let text = '';
  let commitFirstWrite!: () => void;
  const firstWrite = new Promise<void>((resolve) => { commitFirstWrite = resolve; });
  const clipboard = {
    readText: async () => text,
    writeText: t.mock.fn(async (value: string) => {
      if (value === 'old code') await firstWrite;
      text = value;
    }),
    clear: () => { text = ''; },
  };
  const write = createClipboardWriter(clipboard);

  const older = write('old code', 30_000);
  const newer = write('new code', 30_000);
  t.mock.timers.tick(30_000);
  await settleClipboard();
  assert.equal(clipboard.writeText.mock.callCount(), 1);

  commitFirstWrite();
  await Promise.all([older, newer]);
  assert.equal(text, 'new code');
  t.mock.timers.tick(30_000);
  await settleClipboard();
  assert.equal(text, '');
});

for (const parallel of [false, true]) {
  test(`a failed ${parallel ? 'parallel' : 'subsequent'} write preserves the previous R-code timer`, async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let text = '';
    const write = createClipboardWriter({
      readText: () => text,
      writeText: async (value) => {
        if (value === 'rejected') throw new Error('Clipboard busy');
        text = value;
      },
      clear: () => { text = ''; },
    });

    const first = write('R-CODE', 30_000);
    if (!parallel) await first;
    await assert.rejects(write('rejected'), /Clipboard busy/);
    await first;
    t.mock.timers.tick(29_999);
    assert.equal(text, 'R-CODE');
    t.mock.timers.tick(1);
    await settleClipboard();
    assert.equal(text, '');
  });
}

test('clipboard retries a transient auto-clear read failure', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let text = '';
  let reads = 0;
  const write = createClipboardWriter({
    readText: async () => {
      if (++reads === 1) throw new Error('Clipboard busy');
      return text;
    },
    writeText: (value) => { text = value; },
    clear: () => { text = ''; },
  });
  await write('R-CODE', 30_000);
  t.mock.timers.tick(30_000);
  await settleClipboard();
  assert.equal(text, 'R-CODE');
  t.mock.timers.tick(100);
  await settleClipboard();
  assert.equal(text, '');
  assert.equal(reads, 2);
});

test('a Guard code that expires in the clipboard queue is never written', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: 29_999 });
  let commit!: () => void;
  const blocked = new Promise<void>((resolve) => { commit = resolve; });
  const writeText = t.mock.fn(async (value: string) => {
    if (value === 'previous') await blocked;
  });
  const write = createClipboardWriter({ readText: () => '', writeText, clear: () => {} });
  const first = write('previous');
  const expired = assert.rejects(write('ABCDE', { expiresAt: 30_000 }), /expired/);
  await settleClipboard();
  t.mock.timers.setTime(30_002);
  commit();
  await Promise.all([first, expired]);
  assert.deepEqual(writeText.mock.calls.map((call) => call.arguments), [['previous']]);
});

const preview: GuardPreviewInfo = {
  valid: true,
  format: 'mafile',
  accountName: 'example',
  steamId: null,
  hasTotp: true,
  hasConfirmations: false,
  hasRevocationCode: false,
  hasSessionToken: false,
  sessionTokenPlatform: null,
};

test('file merging keeps the same name with distinct content and deduplicates exact pairs', () => {
  const first = { name: 'example.maFile', content: 'first', preview };
  const existing = identifyMafiles([first]);
  const incoming = identifyMafiles([
    first,
    { ...first, content: 'second' },
    { ...first, name: 'different.maFile' },
    { ...first, content: 'second' },
  ]);
  const result = mergeMafiles(existing, incoming);
  assert.deepEqual(result, [existing[0], incoming[1], incoming[2]]);
  assert.equal(new Set(result.map((file) => file.id)).size, 3);
});
