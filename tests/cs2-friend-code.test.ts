import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
  decodeCs2FriendCode,
  encodeCs2FriendCode,
  matchesCs2FriendCode,
} from '../src/shared/cs2-friend-code';

const steamIdBase = 76561197960265728n;
const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const vectors = [
  ['76561199222784677', 'SLPBA-SJTN'],
  ['76561197960287930', 'SUCVS-FADA'],
  ['76561197960265729', 'AJJJS-ABAA'],
  ['76561202255233023', 'S9ZZR-999P'],
] as const;

const referenceCode = (accountId: number): string => {
  const message = Buffer.alloc(8);
  message.writeUInt32LE(accountId);
  message.write('OGSC', 4, 'ascii');
  const hash = createHash('md5').update(message).digest()[0]!;

  const interleaved = Array.from({ length: 8 }, (_, i) =>
    ((((accountId >>> (i * 4)) & 15) * 2) + ((hash >>> i) & 1)).toString(2).padStart(5, '0'),
  ).join('');
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64LE(BigInt('0b' + interleaved));
  const packed = buffer.readBigUInt64BE() >> 20n;
  const digits = Array.from({ length: 9 }, (_, i) => alphabet[Number((packed >> BigInt(i * 5)) & 31n)]);
  digits.splice(5, 0, '-');
  return digits.join('');
};

test('CS2 friend codes match the verified Valve vectors in both directions', () => {
  for (const [steamId, code] of vectors) {
    assert.equal(encodeCs2FriendCode(steamId), code);
    assert.equal(decodeCs2FriendCode(code), steamId);
    assert.equal(decodeCs2FriendCode(` \t${code.toLowerCase()}\n `), steamId);
  }
});

test('CS2 friend code encoding agrees with Node MD5 across unsigned 32-bit account IDs', () => {
  const accountIds = new Set([1, 0xffffffff]);
  for (let bit = 1; bit < 32; bit++) {
    const boundary = 2 ** bit;
    for (const offset of [-1, 0, 1]) accountIds.add(boundary + offset);
  }
  let state = 0x6dae8b27;
  for (let i = 0; i < 256; i++) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    if (state !== 0) accountIds.add(state);
  }
  for (const accountId of accountIds) {
    const steamId = (steamIdBase + BigInt(accountId)).toString();
    const expected = referenceCode(accountId);
    assert.equal(encodeCs2FriendCode(steamId), expected, steamId);
    assert.equal(decodeCs2FriendCode(expected), steamId, expected);
  }
});

test('CS2 encoding rejects SteamIDs outside the exact public individual range and format', () => {
  const [steamId] = vectors[0];
  const invalid = [
    null, undefined, '', '76561197960265728', '76561197960265727', '76561202255233024',
    '103582791429521413', // Public clan
    '76561193665298433', // Public individual, instance zero
    '81101697584545793', // Public chat
    '148618791998193665', // Non-public universe
    ` ${steamId}`, `${steamId} `, `${steamId}\n`, `+${steamId}`, `-${steamId}`,
    '0x11000014b4082a5', steamId.slice(1), steamId + '0', '７' + steamId.slice(1),
  ];
  for (const id of invalid) assert.equal(encodeCs2FriendCode(id), null, JSON.stringify(id));
  assert.equal(encodeCs2FriendCode(Number(steamId) as unknown as string), null);
});

test('CS2 decoding rejects noncanonical codes and verifies the checksum and nonzero account ID', () => {
  const invalid = [
    null, undefined, '', '  ', 'SLPBA', 'SLPBASJTN', 'SLPB-ASJTN', 'SLPBA-SJTNX',
    'AAAA-SLPBA-SJTN', 'SLPBA- SJTN', 'SLPBA–SJTN', 'SLPBA-ſJTN',
    'ALPBA-SJTN', // Changes a hash bit while leaving the account ID intact
    'TLPBA-SJTN', // Nonzero padding
    referenceCode(0), // Valid checksum for the reserved account ID
    ...Array.from('0O1I', (ch) => `SLPB${ch}-SJTN`),
  ];
  for (const code of invalid) assert.equal(decodeCs2FriendCode(code), null, JSON.stringify(code));
});

test('CS2 friend code search accepts exact codes and canonical hyphenated prefixes', () => {
  const [id] = vectors[0];
  for (const query of ['SLPBA-SJTN', 'slpba-sjtn', 'slpbasjtn', 'SLPBA-', 'SLPBA-SJ', '  slpba-sj  ']) {
    assert.equal(matchesCs2FriendCode(id, query), true, JSON.stringify(query));
  }
  for (const query of [
    '', '   ', '-', '---', ' - - ', 's', 'a', 'ba', 'vac', 'steam', 'smurf', 'slpba', 'sjtn',
    'slpb-asjtn', 'slpba--sjtn', 'slpba sjtn', 'slpba0', 'O', 'ſLPBA', 'ZZ', 'SLPBASJTNN',
    'SLPBA-SJTA', 'SLPBASJTA', 'SLPBA-ST', 'ALPBA-',
  ]) {
    assert.equal(matchesCs2FriendCode(id, query), false, JSON.stringify(query));
  }
  for (const invalidId of [null, undefined, '', steamIdBase.toString()]) {
    assert.equal(matchesCs2FriendCode(invalidId, 'SLPBA-SJTN'), false);
  }
});
