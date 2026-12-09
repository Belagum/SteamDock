const STEAM_ID_BASE = 0x110000100000000n;
const STEAM_ID_MIN = STEAM_ID_BASE + 1n;
const STEAM_ID_MAX = STEAM_ID_BASE + 0xffffffffn;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

const MD5_SHIFTS = [
  7, 12, 17, 22,
  5, 9, 14, 20,
  4, 11, 16, 23,
  6, 10, 15, 21,
] as const;

const MD5_CONSTANTS = [
  0xd76aa478, 0xe8c7b756, 0x242070db, 0xc1bdceee, 0xf57c0faf, 0x4787c62a, 0xa8304613, 0xfd469501,
  0x698098d8, 0x8b44f7af, 0xffff5bb1, 0x895cd7be, 0x6b901122, 0xfd987193, 0xa679438e, 0x49b40821,
  0xf61e2562, 0xc040b340, 0x265e5a51, 0xe9b6c7aa, 0xd62f105d, 0x02441453, 0xd8a1e681, 0xe7d3fbc8,
  0x21e1cde6, 0xc33707d6, 0xf4d50d87, 0x455a14ed, 0xa9e3e905, 0xfcefa3f8, 0x676f02d9, 0x8d2a4c8a,
  0xfffa3942, 0x8771f681, 0x6d9d6122, 0xfde5380c, 0xa4beea44, 0x4bdecfa9, 0xf6bb4b60, 0xbebfbc70,
  0x289b7ec6, 0xeaa127fa, 0xd4ef3085, 0x04881d05, 0xd9d4d039, 0xe6db99e5, 0x1fa27cf8, 0xc4ac5665,
  0xf4292244, 0x432aff97, 0xab9423a7, 0xfc93a039, 0x655b59c3, 0x8f0ccc92, 0xffeff47d, 0x85845dd1,
  0x6fa87e4f, 0xfe2ce6e0, 0xa3014314, 0x4e0811a1, 0xf7537e82, 0xbd3af235, 0x2ad7d2bb, 0xeb86d391,
] as const;

/** Byte 0 of RFC 1321 MD5 for the fixed 8-byte CS2 message. */
const md5FirstByte = (accountId: number): number => {
  const words = new Uint32Array(16);
  words[0] = accountId;
  words[1] = 0x4353474f; // "OGSC" as a little-endian word
  words[2] = 0x80;
  words[14] = 64; // Original message length in bits

  const initialA = 0x67452301;
  let a = initialA;
  let b = 0xefcdab89;
  let c = 0x98badcfe;
  let d = 0x10325476;

  for (let i = 0; i < 64; i++) {
    let mix: number;
    let word: number;
    if (i < 16) {
      mix = (b & c) | (~b & d);
      word = i;
    } else if (i < 32) {
      mix = (d & b) | (~d & c);
      word = (5 * i + 1) & 15;
    } else if (i < 48) {
      mix = b ^ c ^ d;
      word = (3 * i + 5) & 15;
    } else {
      mix = c ^ (b | ~d);
      word = (7 * i) & 15;
    }

    const sum = (a + mix + MD5_CONSTANTS[i]! + words[word]!) | 0;
    const shift = MD5_SHIFTS[((i >> 4) * 4) + (i & 3)]!;
    a = d;
    d = c;
    c = b;
    b = (b + ((sum << shift) | (sum >>> (32 - shift)))) | 0;
  }

  // Only the low byte of the first word is needed after feed-forward.
  return (a + initialA) & 0xff;
};

const swapBytes64 = (value: bigint): bigint => {
  let swapped = 0n;
  for (let i = 0; i < 8; i++) {
    swapped = (swapped << 8n) | (value & 0xffn);
    value >>= 8n;
  }
  return swapped;
};

export const encodeCs2FriendCode = (steamId64: string | null | undefined): string | null => {
  if (typeof steamId64 !== 'string' || steamId64.length !== 17 || !/^\d{17}$/.test(steamId64)) return null;
  const id = BigInt(steamId64);
  if (id < STEAM_ID_MIN || id > STEAM_ID_MAX) return null;

  let accountId = id - STEAM_ID_BASE;
  let hash = BigInt(md5FirstByte(Number(accountId)));
  let interleaved = 0n;
  for (let i = 0; i < 8; i++) {
    interleaved = (interleaved << 5n) | ((accountId & 0xfn) << 1n) | (hash & 1n);
    accountId >>= 4n;
    hash >>= 1n;
  }

  let packed = swapBytes64(interleaved) >> 20n;
  let digits = '';
  for (let i = 0; i < 9; i++) {
    digits += ALPHABET[Number(packed & 31n)];
    packed >>= 5n;
  }
  return digits.slice(0, 5) + '-' + digits.slice(5);
};

export const decodeCs2FriendCode = (code: string | null | undefined): string | null => {
  const trimmed = code?.trim();
  if (!trimmed || !/^[a-hj-np-z2-9]{5}-[a-hj-np-z2-9]{4}$/i.test(trimmed)) return null;
  const canonical = trimmed.toUpperCase();
  const digits = canonical.replace('-', '');

  let packed = 0n;
  for (let i = digits.length - 1; i >= 0; i--) {
    packed = (packed << 5n) | BigInt(ALPHABET.indexOf(digits[i]!));
  }

  let interleaved = swapBytes64(packed << 20n);
  let accountId = 0n;
  for (let i = 0; i < 8; i++) {
    accountId = (accountId << 4n) | ((interleaved >> 1n) & 0xfn);
    interleaved >>= 5n;
  }
  if (accountId === 0n) return null;

  const steamId64 = (STEAM_ID_BASE + accountId).toString();
  return encodeCs2FriendCode(steamId64) === canonical ? steamId64 : null;
};

export const matchesCs2FriendCode = (steamId64: string | null | undefined, query: string): boolean => {
  const trimmed = query.trim();
  if (/^[a-hj-np-z2-9]{5}-[a-hj-np-z2-9]{0,4}$/i.test(trimmed)) {
    return encodeCs2FriendCode(steamId64)?.startsWith(trimmed.toUpperCase()) ?? false;
  }
  if (/^[a-hj-np-z2-9]{9}$/i.test(trimmed)) {
    return encodeCs2FriendCode(steamId64)?.replace('-', '') === trimmed.toUpperCase();
  }
  return false;
};
