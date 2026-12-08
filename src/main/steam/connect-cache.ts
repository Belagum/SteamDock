import { dpapiProtect, dpapiUnprotect } from './dpapi';
import type { SteamLayout } from './layout';
import { findSteamInstall } from './paths';
import { parseSteamTokenInput } from './token';
import { valveSymmetricDecrypt, valveSymmetricEncrypt } from './valve-crypto';
import { readExisting } from './vdf';
import type { VdfObject } from './vdf-parse';

// `local.vdf` holds one entry per account under `.../Steam/ConnectCache`, keyed
// by a checksum of the account name and holding the refresh token the client
// signs in with. Both halves differ per platform:
//
//   key         crc32(lowercase(accountName)) in hex, with "1" appended
//   value       Windows: DPAPI blob (CurrentUser scope, account name as entropy)
//               Linux:   Valve's AES-256 SymmetricEncrypt over the same name
//
// The key is shared; only the encryption differs.

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

const crc32 = (buf: Buffer): number => {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = (crc >>> 8) ^ CRC32_TABLE[(crc ^ buf[i]!) & 0xff]!;
  }
  return (crc ^ 0xffffffff) >>> 0;
};

// Steam lowercases the account name before hashing. For the all-lowercase names
// Steam hands back from a login this is a no-op; for anything else, skipping it
// would write an entry under a key the client never looks up.
export const computeConnectCacheHdr = (login: string): string => {
  const value = crc32(Buffer.from(login.toLowerCase(), 'utf8'));
  return `${value.toString(16)}1`;
};

export const connectCacheKeys = (login: string): string[] => {
  const base = computeConnectCacheHdr(login);
  const padded = base.slice(0, -1).padStart(8, '0') + '1';
  return base === padded ? [base] : [base, padded];
};

/** Encrypts `refreshToken` the way the client for `layout` expects, as hex. */
export const encryptConnectCacheToken = async (
  layout: SteamLayout,
  refreshToken: string,
  login: string,
): Promise<string> => {
  const plaintext = Buffer.from(refreshToken, 'utf8');
  if (layout.flavor === 'win32') {
    return dpapiProtect(plaintext, Buffer.from(login, 'utf8'));
  }
  return valveSymmetricEncrypt(plaintext, login).toString('hex');
};

/** Decrypts a `ConnectCache` hex blob from `local.vdf` into the raw refresh token. */
export const decryptConnectCacheToken = async (
  layout: SteamLayout,
  encryptedHex: string,
  login: string,
): Promise<string> => {
  const cleanHex = encryptedHex.trim();
  if (!cleanHex) {
    throw new Error('Empty ConnectCache entry');
  }
  if (layout.flavor === 'win32') {
    try {
      const plain = await dpapiUnprotect(cleanHex, Buffer.from(login, 'utf8'));
      return plain.toString('utf8').replace(/\0+$/, '');
    } catch (err) {
      const lower = login.toLowerCase();
      if (lower !== login) {
        const plain = await dpapiUnprotect(cleanHex, Buffer.from(lower, 'utf8'));
        return plain.toString('utf8').replace(/\0+$/, '');
      }
      throw err;
    }
  }
  const plain = valveSymmetricDecrypt(Buffer.from(cleanHex, 'hex'), login);
  return plain.toString('utf8').replace(/\0+$/, '');
};

const findVdfObjectCaseInsensitive = (
  obj: VdfObject | undefined,
  key: string,
): VdfObject | undefined => {
  if (!obj || typeof obj !== 'object') return undefined;
  const direct = obj[key];
  if (direct && typeof direct === 'object') return direct as VdfObject;
  const target = key.toLowerCase();
  for (const [k, v] of Object.entries(obj)) {
    if (k.toLowerCase() === target && v && typeof v === 'object') {
      return v as VdfObject;
    }
  }
  return undefined;
};

/**
 * Extracts and decrypts the refresh token for `login` from Steam's `local.vdf`
 * (`ConnectCache`), returning `null` if Steam is not found, `local.vdf` has no
 * valid JWT entry for this login, or decryption fails.
 */
export const readLocalRefreshToken = async (
  customSteamPath: string | null,
  login: string,
): Promise<string | null> => {
  const cleanLogin = login.trim();
  if (!cleanLogin) return null;

  const install = await findSteamInstall(customSteamPath);
  if (!install) return null;

  try {
    const root = await readExisting(install.layout.localVdfPath);
    if (!root) return null;
    const machine = findVdfObjectCaseInsensitive(root, 'MachineUserConfigStore');
    const software = findVdfObjectCaseInsensitive(machine, 'Software');
    const valve = findVdfObjectCaseInsensitive(software, 'Valve');
    const steamNode = findVdfObjectCaseInsensitive(valve, 'Steam');
    const cache = findVdfObjectCaseInsensitive(steamNode, 'ConnectCache');
    if (!cache) return null;

    const candidates = new Set(connectCacheKeys(cleanLogin));

    let entry: string | null = null;
    for (const [k, v] of Object.entries(cache)) {
      if (typeof v === 'string' && v.trim() && candidates.has(k.toLowerCase())) {
        entry = v.trim();
        break;
      }
    }
    if (!entry) return null;

    const raw = await decryptConnectCacheToken(install.layout, entry, cleanLogin);
    const parsed = parseSteamTokenInput(raw);
    return parsed?.token ?? null;
  } catch {
    return null;
  }
};
