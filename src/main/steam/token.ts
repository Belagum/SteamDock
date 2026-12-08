import { parseMafile } from './mafile';

// Matches any 3-segment JWT (base64url) regardless of JSON whitespace in header
// (Steam's header `{ "typ": "JWT", "alg": "EdDSA" }` starts with `eyAidHlwIjog`, not `eyJ`).
const JWT_RE = /[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g;
const STEAM_JWT_PREFIX = 'eyAidHlwIjog';
const STEAMID64_RE = /^\d{17}$/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

export interface ParsedSteamToken {
  token: string;
  steamId: string | null;
  login: string | null;
}

const decodeBase64UrlJson = (segment: string): Record<string, unknown> | null => {
  try {
    const normalized = segment.replace(/-/g, '+').replace(/_/g, '/');
    const pad = normalized.length % 4 === 0 ? '' : '='.repeat(4 - (normalized.length % 4));
    const parsed: unknown = JSON.parse(Buffer.from(normalized + pad, 'base64').toString('utf8'));
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
};

export const extractSteamIdFromJwt = (jwt: string): string | null => {
  const parts = jwt.split('.');
  if (parts.length !== 3 || !parts[1]) return null;
  const payload = decodeBase64UrlJson(parts[1]);
  const sub = typeof payload?.sub === 'string' ? payload.sub.trim() : '';
  return STEAMID64_RE.test(sub) ? sub : null;
};

const isValidJwtHeader = (jwt: string): boolean => {
  const head = jwt.split('.')[0];
  if (!head) return false;
  const header = decodeBase64UrlJson(head);
  return header !== null && (typeof header.typ === 'string' || typeof header.alg === 'string');
};

export const looksLikeSteamJwt = (raw: string): boolean => parseSteamTokenInput(raw) !== null;

/** Parses either a bare JWT or `<login>:<jwt>` / `<login>----<jwt>` / `<login>;<jwt>`. */
export const parseSteamTokenInput = (raw: string): ParsedSteamToken | null => {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const matches = [...trimmed.matchAll(JWT_RE)];
  if (matches.length === 0) return null;

  // Prefer a Steam refresh token prefix or any JWT carrying a valid 17-digit SteamID64 `sub`.
  let best: { token: string; index: number; steamId: string | null } | null = null;
  for (const m of matches) {
    const candidate = m[0];
    const index = m.index ?? 0;
    if (!candidate.startsWith(STEAM_JWT_PREFIX) && !isValidJwtHeader(candidate)) continue;
    const steamId = extractSteamIdFromJwt(candidate);
    if (candidate.startsWith(STEAM_JWT_PREFIX) && steamId) {
      best = { token: candidate, index, steamId };
      break;
    }
    if (!best || (steamId && !best.steamId)) {
      best = { token: candidate, index, steamId };
    }
  }

  if (!best) return null;

  const prefix = trimmed.slice(0, best.index);
  const cleanedPrefix = prefix.replace(/[:;|\-\s]+$/g, '').trim();
  const login =
    cleanedPrefix && !/\s/.test(cleanedPrefix) && cleanedPrefix.length <= 64 ? cleanedPrefix : null;

  return {
    token: best.token,
    steamId: best.steamId,
    login,
  };
};

export const parseGuardSecret = (raw: string): string | null => {
  const trimmed = raw.trim();
  if (!trimmed) return null;

  const mafile = parseMafile(trimmed);
  if (mafile.sharedSecret) {
    const s = mafile.sharedSecret.trim();
    if (BASE64_RE.test(s)) {
      const len = Buffer.from(s, 'base64').length;
      if (len >= 16 && len <= 64) return s;
    }
  }

  const bare = trimmed.replace(/\s+/g, '');
  if (BASE64_RE.test(bare)) {
    const len = Buffer.from(bare, 'base64').length;
    if (len >= 16 && len <= 64) return bare;
  }

  return null;
};
