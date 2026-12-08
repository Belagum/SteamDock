import type { TokenPlatform } from '@shared/types';

// Matches any 3-segment JWT (base64url) regardless of JSON whitespace in header
// (Steam's header `{ "typ": "JWT", "alg": "EdDSA" }` starts with `eyAidHlwIjog`, not `eyJ`).
const JWT_RE = /[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{16,}\.[A-Za-z0-9_-]{16,}/g;
const STEAM_JWT_PREFIX = 'eyAidHlwIjog';
const STEAMID64_RE = /^\d{17}$/;

export interface ParsedSteamToken {
  token: string;
  steamId: string | null;
  login: string | null;
}

export interface InspectedSteamJwt {
  steamId: string | null;
  aud: string[];
  iss: string | null;
  jti: string | null;
  /** Expiration unix timestamp in milliseconds, if present. */
  expMs: number | null;
  isRefresh: boolean;
  platform: TokenPlatform;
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

export const inspectSteamJwt = (jwt: string): InspectedSteamJwt | null => {
  const trimmed = jwt.trim();
  const parts = trimmed.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1]) return null;
  const header = decodeBase64UrlJson(parts[0]);
  if (!header || (typeof header.typ !== 'string' && typeof header.alg !== 'string')) return null;
  const payload = decodeBase64UrlJson(parts[1]);
  if (!payload) return null;

  const sub = typeof payload.sub === 'string' ? payload.sub.trim() : '';
  const steamId = STEAMID64_RE.test(sub) ? sub : null;

  const rawAud = payload.aud;
  const aud = Array.isArray(rawAud)
    ? rawAud.filter((v): v is string => typeof v === 'string')
    : typeof rawAud === 'string'
      ? [rawAud]
      : [];

  const expMs =
    typeof payload.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp * 1000 : null;
  const isRefresh = aud.includes('derive');

  let platform: TokenPlatform = 'unknown';
  if (aud.includes('mobile')) platform = 'mobile';
  else if (aud.includes('client')) platform = 'client';
  else if (aud.includes('web')) platform = 'web';

  return {
    steamId, aud, expMs, isRefresh, platform,
    iss: typeof payload.iss === 'string' ? payload.iss : null,
    jti: typeof payload.jti === 'string' ? payload.jti : null,
  };
};

export const isCmClientRefreshToken = (jwt: string): boolean => {
  const info = inspectSteamJwt(jwt);
  return info?.iss === 'steam' && info.isRefresh && info.aud.includes('client');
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
