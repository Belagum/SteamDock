import assert from 'node:assert/strict';
import test from 'node:test';
import type { GuardPreviewInfo } from '../src/shared/types';
import { createClipboardWriter } from '../src/main/clipboard';
import { identifyMafiles, mergeMafiles, previewForText } from '../src/renderer/components/mafileInput';
import { extractSteamQrUrl } from '../src/renderer/components/guard/qrDecode';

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
