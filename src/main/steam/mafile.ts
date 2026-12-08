import { createHash, createHmac, randomUUID } from 'node:crypto';
import type { GuardPreviewInfo, SteamTimeSyncInfo, TokenPlatform } from '@shared/types';
import { inspectSteamJwt, parseSteamTokenInput } from './token';

const STEAM_ALPHABET = '23456789BCDFGHJKMNPQRTVWXY';
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const HEX_SECRET_RE = /^[0-9a-fA-F]{32,128}$/;
const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const STEAMID64_RE = /^\d{17}$/;

const TIME_SYNC_TTL_MS = 10 * 60 * 1000;
const TIME_SYNC_TIMEOUT_MS = 6_000;

let cachedTimeOffsetSec = 0;
let cachedTimeSyncedAt: number | null = null;
let inflightTimeSync: Promise<SteamTimeSyncInfo> | null = null;

export const getCachedTimeOffsetSec = (): number => cachedTimeOffsetSec;

export const getTimeSyncInfo = (): SteamTimeSyncInfo => ({
  offsetSec: cachedTimeOffsetSec,
  syncedAt: cachedTimeSyncedAt,
  ok: cachedTimeSyncedAt !== null,
});

export const getGuardEpochInfo = (
  nowMs = Date.now(),
  offsetSec = cachedTimeOffsetSec,
): { unixSec: number; epochSlot: number; remainingSeconds: number } => {
  const unixSec = Math.floor(nowMs / 1000) + offsetSec;
  const epochSlot = Math.floor(unixSec / 30);
  const mod = ((unixSec % 30) + 30) % 30;
  return {
    unixSec,
    epochSlot,
    remainingSeconds: 30 - mod,
  };
};

/** Synchronizes local clock offset against Steam's `ITwoFactorService/QueryTime/v1/`. */
export const syncSteamTimeOffset = async (force = false): Promise<SteamTimeSyncInfo> => {
  if (
    !force &&
    cachedTimeSyncedAt !== null &&
    Date.now() - cachedTimeSyncedAt < TIME_SYNC_TTL_MS
  ) {
    return getTimeSyncInfo();
  }
  if (inflightTimeSync) return inflightTimeSync;

  inflightTimeSync = (async (): Promise<SteamTimeSyncInfo> => {
    const startMs = Date.now();
    try {
      const res = await fetch('https://api.steampowered.com/ITwoFactorService/QueryTime/v1/', {
        method: 'POST',
        headers: { 'Content-Length': '0' },
        signal: AbortSignal.timeout(TIME_SYNC_TIMEOUT_MS),
      });
      if (!res.ok) {
        return {
          offsetSec: cachedTimeOffsetSec,
          syncedAt: cachedTimeSyncedAt,
          ok: false,
          error: `HTTP ${res.status}`,
        };
      }
      const json = (await res.json()) as { response?: { server_time?: string | number } };
      const rawServerTime = json?.response?.server_time;
      const serverTimeSec =
        typeof rawServerTime === 'number'
          ? rawServerTime
          : typeof rawServerTime === 'string'
            ? Number.parseInt(rawServerTime, 10)
            : Number.NaN;
      if (!Number.isFinite(serverTimeSec) || serverTimeSec <= 0) {
        return {
          offsetSec: cachedTimeOffsetSec,
          syncedAt: cachedTimeSyncedAt,
          ok: false,
          error: 'Malformed server_time response',
        };
      }
      const endMs = Date.now();
      const midLocalSec = Math.floor((startMs + endMs) / 2000);
      cachedTimeOffsetSec = Math.round(serverTimeSec - midLocalSec);
      cachedTimeSyncedAt = endMs;
      return {
        offsetSec: cachedTimeOffsetSec,
        syncedAt: cachedTimeSyncedAt,
        ok: true,
      };
    } catch (err) {
      return {
        offsetSec: cachedTimeOffsetSec,
        syncedAt: cachedTimeSyncedAt,
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      inflightTimeSync = null;
    }
  })();

  return inflightTimeSync;
};

export const decodeBase32ToBuffer = (raw: string): Buffer | null => {
  const cleaned = raw.toUpperCase().replace(/[\s=-]+/g, '');
  if (!cleaned) return null;
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (let i = 0; i < cleaned.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(cleaned[i]!);
    if (idx === -1) return null;
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return bytes.length > 0 ? Buffer.from(bytes) : null;
};

/** Normalizes a base64 or hex Steam secret (16..64 bytes) to canonical base64. */
export const normalizeSecretToBase64 = (raw: string): string | null => {
  const cleaned = raw.trim().replace(/\s+/g, '');
  if (!cleaned) return null;
  if (cleaned.length % 2 === 0 && HEX_SECRET_RE.test(cleaned)) {
    const buf = Buffer.from(cleaned, 'hex');
    if (buf.length >= 16 && buf.length <= 64) {
      return buf.toString('base64');
    }
  }
  if (BASE64_RE.test(cleaned)) {
    const pad = cleaned.length % 4 === 0 ? '' : '='.repeat(4 - (cleaned.length % 4));
    const buf = Buffer.from(cleaned + pad, 'base64');
    if (buf.length >= 16 && buf.length <= 64) {
      return buf.toString('base64');
    }
  }
  return null;
};

export const generateSteamGuardCode = (
  sharedSecretBase64: string,
  now = Date.now(),
  offsetSec = 0,
): string => {
  const normalized = normalizeSecretToBase64(sharedSecretBase64);
  const key = Buffer.from(normalized ?? sharedSecretBase64, 'base64');
  const unixSec = Math.floor(now / 1000) + offsetSec;
  const time = BigInt(Math.floor(unixSec / 30));

  const buf = Buffer.alloc(8);
  buf.writeBigUInt64BE(time);

  const hmac = createHmac('sha1', key).update(buf).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  let code =
    ((hmac[offset]! & 0x7f) << 24) |
    ((hmac[offset + 1]! & 0xff) << 16) |
    ((hmac[offset + 2]! & 0xff) << 8) |
    (hmac[offset + 3]! & 0xff);

  let out = '';
  for (let i = 0; i < 5; i++) {
    out += STEAM_ALPHABET[code % STEAM_ALPHABET.length];
    code = Math.floor(code / STEAM_ALPHABET.length);
  }
  return out;
};

/**
 * Generates base64 HMAC-SHA1 confirmation key for Steam `mobileconf` endpoints.
 * Layout matches `steam-totp`: uint64BE(unixTimeSec) + tag bytes (truncated to 32 bytes).
 */
export const generateConfirmationKey = (
  identitySecretBase64: string,
  unixTimeSec: number,
  tag: string,
): string => {
  const normalized = normalizeSecretToBase64(identitySecretBase64);
  const key = Buffer.from(normalized ?? identitySecretBase64, 'base64');
  const tagBuf = tag ? Buffer.from(tag, 'utf8').subarray(0, 32) : Buffer.alloc(0);
  const buf = Buffer.allocUnsafe(8 + tagBuf.length);
  buf.writeBigUInt64BE(BigInt(Math.floor(unixTimeSec)), 0);
  if (tagBuf.length > 0) tagBuf.copy(buf, 8);
  return createHmac('sha1', key).update(buf).digest('base64');
};

/**
 * Generates HMAC-SHA256 mobile confirmation signature for
 * `IAuthenticationService/UpdateAuthSessionWithMobileConfirmation`.
 */
export const generateMobileSessionSignature = (
  sharedSecretBase64: string,
  version: number,
  clientId: string,
  steamId: string,
): Buffer => {
  const normalized = normalizeSecretToBase64(sharedSecretBase64);
  const key = Buffer.from(normalized ?? sharedSecretBase64, 'base64');
  const payload = Buffer.alloc(2 + 8 + 8);
  payload.writeUInt16LE(version, 0);
  payload.writeBigUInt64LE(BigInt(clientId), 2);
  payload.writeBigUInt64LE(BigInt(steamId), 10);
  return createHmac('sha256', key).update(payload).digest();
};

/** Generates HMAC-SHA256 signature over `token_id` (uint64LE) for `RevokeRefreshToken`. */
export const generateTokenRevokeSignature = (
  sharedSecretBase64: string,
  tokenId: string,
): Buffer => {
  const normalized = normalizeSecretToBase64(sharedSecretBase64);
  const key = Buffer.from(normalized ?? sharedSecretBase64, 'base64');
  const payload = Buffer.alloc(8);
  payload.writeBigUInt64LE(BigInt(tokenId), 0);
  return createHmac('sha256', key).update(payload).digest();
};

/** Deterministic Android device ID derived from SteamID64 (matches `steam-totp.getDeviceID`). */
export const deriveDeviceId = (steamId: string): string => {
  const hex = createHash('sha1').update(steamId.trim()).digest('hex');
  return `android:${hex.replace(
    /^([0-9a-f]{8})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{4})([0-9a-f]{12}).*$/,
    '$1-$2-$3-$4-$5',
  )}`;
};

export const generateDeviceId = (): string => `android:${randomUUID()}`;

const SHARED_SECRET_KEYS = ['shared_secret', 'sharedSecret', 'SharedSecret'] as const;
const IDENTITY_SECRET_KEYS = ['identity_secret', 'identitySecret', 'IdentitySecret'] as const;
const DEVICE_ID_KEYS = ['device_id', 'deviceId', 'DeviceId', 'deviceid'] as const;
const ACCOUNT_NAME_KEYS = ['account_name', 'AccountName', 'accountName'] as const;
const REVOCATION_CODE_KEYS = ['revocation_code', 'RevocationCode', 'revocationCode'] as const;
const SERIAL_NUMBER_KEYS = ['serial_number', 'serialNumber', 'SerialNumber'] as const;
const TOKEN_GID_KEYS = ['token_gid', 'tokenGid', 'TokenGid', 'tokenGID'] as const;
const SECRET_1_KEYS = ['secret_1', 'secret1', 'Secret1'] as const;
const URI_KEYS = ['uri', 'URI', 'Uri'] as const;
const SERVER_TIME_KEYS = ['server_time', 'serverTime', 'ServerTime'] as const;
const STATUS_KEYS = ['status', 'Status'] as const;
const REFRESH_TOKEN_KEYS = ['RefreshToken', 'refresh_token', 'refreshToken'] as const;

const ENVELOPE_KEYS = ['maFile', 'mafile', 'MaFile'] as const;
const STEAM_ID_KEYS = ['steamid', 'SteamID', 'steamID', 'Steamid', 'steam_id', 'steamId'] as const;
const SESSION_KEYS = ['Session', 'session'] as const;
const STEAM_ID_IN_TEXT =
  /"(?:steamid|steam_id|steamID|SteamID|Steamid|steamId)"\s*:\s*"?(\d{17})"?/;

const MAX_DEPTH = 4;

const asObject = (raw: unknown): Record<string, unknown> | null => {
  if (!raw) return null;
  if (typeof raw === 'string') {
    const clean = raw.replace(/^\uFEFF/, '').trim();
    if (!clean.startsWith('{')) return null;
    try {
      return asObject(JSON.parse(clean));
    } catch {
      return null;
    }
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) return null;
  return raw as Record<string, unknown>;
};

const asText = (v: unknown): string | null => {
  if (typeof v === 'string') return v.trim() || null;
  if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  return null;
};

const asInt = (v: unknown): number | null => {
  if (typeof v === 'number' && Number.isFinite(v)) return Math.trunc(v);
  if (typeof v === 'string' && /^-?\d+$/.test(v.trim())) {
    const parsed = Number.parseInt(v.trim(), 10);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
};

const pick = (raw: unknown, keys: readonly string[], depth = 0): string | null => {
  const obj = asObject(raw);
  if (!obj || depth > MAX_DEPTH) return null;
  for (const key of keys) {
    const found = asText(obj[key]);
    if (found) return found;
  }
  for (const envelope of ENVELOPE_KEYS) {
    const found = pick(obj[envelope], keys, depth + 1);
    if (found) return found;
  }
  return null;
};

const pickInt = (raw: unknown, keys: readonly string[], depth = 0): number | null => {
  const obj = asObject(raw);
  if (!obj || depth > MAX_DEPTH) return null;
  for (const key of keys) {
    const found = asInt(obj[key]);
    if (found !== null) return found;
  }
  for (const envelope of ENVELOPE_KEYS) {
    const found = pickInt(obj[envelope], keys, depth + 1);
    if (found !== null) return found;
  }
  return null;
};

const pickEnrollment = (raw: unknown, depth = 0): boolean | undefined => {
  const obj = asObject(raw);
  if (!obj || depth > MAX_DEPTH) return undefined;
  if (typeof obj.fully_enrolled === 'boolean') return obj.fully_enrolled;
  for (const key of ENVELOPE_KEYS) {
    const found = pickEnrollment(obj[key], depth + 1);
    if (found !== undefined) return found;
  }
  return undefined;
};

const pickInSession = (raw: unknown, keys: readonly string[], depth = 0): string | null => {
  const obj = asObject(raw);
  if (!obj || depth > MAX_DEPTH) return null;
  for (const sKey of SESSION_KEYS) {
    const found = pick(obj[sKey], keys, depth + 1);
    if (found) return found;
  }
  for (const envelope of ENVELOPE_KEYS) {
    const found = pickInSession(obj[envelope], keys, depth + 1);
    if (found) return found;
  }
  return null;
};

export const extractSharedSecret = (raw: unknown): string | null => pick(raw, SHARED_SECRET_KEYS);
export const extractAccountName = (raw: unknown): string | null => pick(raw, ACCOUNT_NAME_KEYS);
export const extractIdentitySecret = (raw: unknown): string | null =>
  pick(raw, IDENTITY_SECRET_KEYS);
export const extractDeviceId = (raw: unknown): string | null => pick(raw, DEVICE_ID_KEYS);
export const extractRevocationCode = (raw: unknown): string | null =>
  pick(raw, REVOCATION_CODE_KEYS);

export const extractSteamId = (raw: unknown): string | null => {
  if (typeof raw === 'string') {
    const inText = raw.match(STEAM_ID_IN_TEXT);
    if (inText && STEAMID64_RE.test(inText[1]!)) return inText[1]!;
  }
  const direct = pick(raw, STEAM_ID_KEYS);
  if (direct && STEAMID64_RE.test(direct)) return direct;
  const fromSession = pickInSession(raw, STEAM_ID_KEYS);
  if (fromSession && STEAMID64_RE.test(fromSession)) return fromSession;
  return null;
};

export interface MafileData {
  readonly sharedSecret: string | null;
  readonly identitySecret: string | null;
  readonly deviceId: string | null;
  readonly steamId: string | null;
  readonly accountName: string | null;
  readonly revocationCode: string | null;
  readonly serialNumber: string | null;
  readonly tokenGid: string | null;
  readonly secret1: string | null;
  readonly uri: string | null;
  readonly serverTime: number | null;
  readonly status: number | null;
  readonly sessionRefreshToken: string | null;
  readonly sessionTokenMismatch?: boolean;
  readonly pendingFinalize?: boolean;
}

export const parseMafile = (raw: unknown): MafileData => {
  const rawRefresh = pickInSession(raw, REFRESH_TOKEN_KEYS) ?? pick(raw, REFRESH_TOKEN_KEYS);
  const parsedRefresh = rawRefresh ? parseSteamTokenInput(rawRefresh)?.token ?? null : null;
  const inspected = parsedRefresh ? inspectSteamJwt(parsedRefresh) : null;
  const steamId = extractSteamId(raw);
  const fullyEnrolled = pickEnrollment(raw);
  const sessionTokenMismatch = Boolean(steamId && inspected?.steamId && inspected.steamId !== steamId);
  const sessionRefreshToken = inspected?.isRefresh && !sessionTokenMismatch ? parsedRefresh : null;

  return {
    sharedSecret: extractSharedSecret(raw),
    identitySecret: extractIdentitySecret(raw),
    deviceId: extractDeviceId(raw),
    steamId: steamId ?? inspected?.steamId ?? null,
    accountName: extractAccountName(raw),
    revocationCode: extractRevocationCode(raw),
    serialNumber: pick(raw, SERIAL_NUMBER_KEYS),
    tokenGid: pick(raw, TOKEN_GID_KEYS),
    secret1: pick(raw, SECRET_1_KEYS),
    uri: pick(raw, URI_KEYS),
    serverTime: pickInt(raw, SERVER_TIME_KEYS),
    status: pickInt(raw, STATUS_KEYS),
    sessionRefreshToken,
    ...(sessionTokenMismatch ? { sessionTokenMismatch } : {}),
    ...(fullyEnrolled !== undefined ? { pendingFinalize: !fullyEnrolled } : {}),
  };
};

export interface ParsedGuardInput {
  format: 'mafile' | 'shared_secret' | 'otpauth';
  sharedSecret: string;
  identitySecret: string | null;
  deviceId: string | null;
  revocationCode: string | null;
  serialNumber: string | null;
  tokenGid: string | null;
  secret1: string | null;
  uri: string | null;
  accountName: string | null;
  steamId: string | null;
  serverTime: number | null;
  status: number | null;
  sessionRefreshToken: string | null;
  sessionTokenPlatform: TokenPlatform | null;
  sessionTokenMismatch?: boolean;
  pendingFinalize?: boolean;
}

const parseOtpAuthUri = (raw: string): ParsedGuardInput | null => {
  if (!/^otpauth:\/\/totp\//i.test(raw)) return null;
  try {
    const url = new URL(raw);
    const secretParam = url.searchParams.get('secret');
    if (!secretParam) return null;
    const decoded = decodeBase32ToBuffer(secretParam);
    if (!decoded || decoded.length < 16 || decoded.length > 64) return null;

    const labelPart = decodeURIComponent(url.pathname.replace(/^\/+/, ''));
    const colonIdx = labelPart.indexOf(':');
    const accountName = (colonIdx >= 0 ? labelPart.slice(colonIdx + 1) : labelPart).trim() || null;

    return {
      format: 'otpauth',
      sharedSecret: decoded.toString('base64'),
      identitySecret: null,
      deviceId: null,
      revocationCode: null,
      serialNumber: null,
      tokenGid: null,
      secret1: null,
      uri: raw,
      accountName,
      steamId: null,
      serverTime: null,
      status: null,
      sessionRefreshToken: null,
      sessionTokenPlatform: null,
    };
  } catch {
    return null;
  }
};

/** Parses maFile JSON, otpauth://totp URI, or bare base64/hex shared_secret. */
export const parseGuardInput = (raw: string): ParsedGuardInput | null => {
  const trimmed = raw.replace(/^\uFEFF/, '').trim();
  if (!trimmed) return null;

  if (trimmed.startsWith('{')) {
    const mf = parseMafile(trimmed);
    const sharedSecret = mf.sharedSecret ? normalizeSecretToBase64(mf.sharedSecret) : null;
    if (!sharedSecret) return null;
    const identitySecret = mf.identitySecret ? normalizeSecretToBase64(mf.identitySecret) : null;
    const secret1 = mf.secret1 ? normalizeSecretToBase64(mf.secret1) : null;
    const inspected = mf.sessionRefreshToken ? inspectSteamJwt(mf.sessionRefreshToken) : null;

    return {
      format: 'mafile',
      sharedSecret,
      identitySecret,
      deviceId: mf.deviceId,
      revocationCode: mf.revocationCode,
      serialNumber: mf.serialNumber,
      tokenGid: mf.tokenGid,
      secret1,
      uri: mf.uri,
      accountName: mf.accountName,
      steamId: mf.steamId,
      serverTime: mf.serverTime,
      status: mf.status,
      sessionRefreshToken: mf.sessionRefreshToken,
      sessionTokenPlatform: inspected?.platform ?? null,
      ...(mf.sessionTokenMismatch ? { sessionTokenMismatch: true } : {}),
      ...(mf.pendingFinalize !== undefined ? { pendingFinalize: mf.pendingFinalize } : {}),
    };
  }

  const otp = parseOtpAuthUri(trimmed);
  if (otp) return otp;

  const bare = normalizeSecretToBase64(trimmed);
  if (!bare) return null;

  return {
    format: 'shared_secret',
    sharedSecret: bare,
    identitySecret: null,
    deviceId: null,
    revocationCode: null,
    serialNumber: null,
    tokenGid: null,
    secret1: null,
    uri: null,
    accountName: null,
    steamId: null,
    serverTime: null,
    status: null,
    sessionRefreshToken: null,
    sessionTokenPlatform: null,
  };
};

export const parseGuardSecret = (raw: string): string | null =>
  parseGuardInput(raw)?.sharedSecret ?? null;

export const previewGuardInput = (raw: string): GuardPreviewInfo => {
  const parsed = parseGuardInput(raw);
  if (!parsed) {
    return {
      valid: false,
      format: null,
      accountName: null,
      steamId: null,
      hasTotp: false,
      hasConfirmations: false,
      hasRevocationCode: false,
      hasSessionToken: false,
      sessionTokenPlatform: null,
    };
  }
  return {
    valid: true,
    format: parsed.format,
    accountName: parsed.accountName,
    steamId: parsed.steamId,
    hasTotp: true,
    hasConfirmations: parsed.identitySecret !== null,
    hasRevocationCode: parsed.revocationCode !== null,
    hasSessionToken: parsed.sessionRefreshToken !== null,
    sessionTokenPlatform: parsed.sessionTokenPlatform,
    sessionTokenMismatch: parsed.sessionTokenMismatch,
  };
};

export interface MafileExportShape {
  sharedSecret: string;
  identitySecret: string | null;
  deviceId: string | null;
  revocationCode: string | null;
  serialNumber: string | null;
  tokenGid: string | null;
  secret1: string | null;
  uri: string | null;
  accountName: string | null;
  steamId: string | null;
  serverTime: number | null;
  status: number | null;
  mobileRefreshToken: string | null;
  pendingFinalize?: boolean;
}

/** Formats stored guard data into standard SDA-compatible `.maFile` JSON. */
export const formatMafileJson = (
  guard: MafileExportShape,
  opts: { includeSession: boolean; fallbackLogin?: string; fallbackSteamId?: string | null },
): string => {
  const steamId = guard.steamId ?? opts.fallbackSteamId ?? null;
  const accountName = guard.accountName ?? opts.fallbackLogin ?? '';
  const deviceId = guard.deviceId ?? (steamId ? deriveDeviceId(steamId) : generateDeviceId());

  const out: Record<string, unknown> = {
    shared_secret: guard.sharedSecret,
    ...(guard.serialNumber ? { serial_number: guard.serialNumber } : {}),
    ...(guard.revocationCode ? { revocation_code: guard.revocationCode } : {}),
    ...(guard.uri ? { uri: guard.uri } : {}),
    ...(guard.serverTime !== null ? { server_time: guard.serverTime } : {}),
    account_name: accountName,
    ...(guard.tokenGid ? { token_gid: guard.tokenGid } : {}),
    ...(guard.identitySecret ? { identity_secret: guard.identitySecret } : {}),
    ...(guard.secret1 ? { secret_1: guard.secret1 } : {}),
    status: guard.status ?? 1,
    device_id: deviceId,
    fully_enrolled: !guard.pendingFinalize,
    Session: {
      ...(steamId ? { SteamID: steamId } : {}),
      ...(opts.includeSession && guard.mobileRefreshToken
        ? { RefreshToken: guard.mobileRefreshToken }
        : {}),
    },
  };

  return JSON.stringify(out, null, 2);
};
