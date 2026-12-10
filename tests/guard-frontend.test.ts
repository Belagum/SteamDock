import assert from 'node:assert/strict';
import test from 'node:test';
import type { GuardPreviewInfo } from '../src/shared/types';
import { createClipboardWriter } from '../src/main/clipboard';
import { identifyMafiles, mergeMafiles, previewForText } from '../src/renderer/components/mafileInput';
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

test('clipboard clears an unchanged secret and preserves unrelated or newer content', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let text = '';
  const write = createClipboardWriter({
    readText: () => text,
    writeText: (value) => { text = value; },
    clear: () => { text = ''; },
  });

  write('R-CODE', 30_000);
  t.mock.timers.tick(29_999);
  assert.equal(text, 'R-CODE');
  t.mock.timers.tick(1);
  assert.equal(text, '');

  write('R-CODE', 30_000);
  text = 'copied in another app';
  t.mock.timers.tick(30_000);
  assert.equal(text, 'copied in another app');

  write('R-CODE', 30_000);
  t.mock.timers.tick(15_000);
  write('R-CODE', 30_000);
  t.mock.timers.tick(15_000);
  assert.equal(text, 'R-CODE');
  t.mock.timers.tick(15_000);
  assert.equal(text, '');

  write('R-CODE', 30_000);
  write('R-CODE');
  t.mock.timers.tick(30_000);
  assert.equal(text, 'R-CODE');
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

test('a pasted preview only applies to its exact trimmed input', () => {
  const cached = { raw: 'first input', info: preview };
  assert.equal(previewForText(cached, '  first input\n'), preview);
  assert.equal(previewForText(cached, 'second input'), null);
  assert.equal(previewForText(cached, ''), null);
});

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
