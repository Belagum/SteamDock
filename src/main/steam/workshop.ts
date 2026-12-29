import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import type { WorkshopResult } from '@shared/types';
import SteamUser from 'steam-user';
import schema from 'steam-user/protobufs/generated/_load.js';
import { resolveGuardTarget, withCmClient } from './guard-session';
import { extractSteamIdFromJwt } from './token';

const REQUEST_TIMEOUT_MS = 12_000;
const CLEANUP_TIMEOUT_MS = 60_000;
const COMMUNITY = 'https://steamcommunity.com';
const WORKSHOP_ITEMS = '18'; // k_PFI_MatchingFileType_Items_ReadyToUse
const ALL_GAMES = 0;
type Progress = (phase: 'bulk' | 'verify') => void;

class WorkshopError extends Error {
  constructor(readonly status: 'no-session' | 'rate-limited' | 'incomplete' | 'canceled') {
    super(status);
  }
}

const ensureAccount = (client: SteamUser, steamId: string, signal: AbortSignal) => {
  signal.throwIfAborted();
  if (client.steamID?.getSteamID64() !== steamId) throw new WorkshopError('no-session');
};

const checkResult = (code: number | undefined) => {
  const result = SteamUser.EResult;
  if (code === result.RateLimitExceeded || code === result.LimitExceeded || code === result.AccountLoginDeniedThrottle) {
    throw new WorkshopError('rate-limited');
  }
  if (code === result.NotLoggedOn || code === result.LogonSessionReplaced || code === result.Expired || code === result.AccessDenied) {
    throw new WorkshopError('no-session');
  }
  if (code !== result.OK) throw new WorkshopError('incomplete');
};

// steam-user ships the schema but does not register GetUserFiles in _sendUnified.
// Request the account-wide total and app list, without downloading every page of items.
const subscriptions = (client: SteamUser, steamId: string, signal: AbortSignal) =>
  new Promise<{ total: number; apps: number[]; scope: number }>((resolve, reject) => {
    ensureAccount(client, steamId, signal);
    const data = schema.CPublishedFile_GetUserFiles_Request.encode({
      steamid: steamId,
      type: 'mysubscriptions',
      sortmethod: 'subscriptiondate',
      page: 1,
      numperpage: 1,
      return_apps: true,
      cache_max_age_seconds: 0,
      return_vote_data: false,
      return_kv_tags: false,
    }).finish();
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', fail);
    };
    const fail = () => {
      finish();
      reject(new WorkshopError('incomplete'));
    };
    const timer = setTimeout(fail, REQUEST_TIMEOUT_MS);
    signal.addEventListener('abort', fail, { once: true });
    try {
      client._send({
        msg: SteamUser.EMsg.ServiceMethodCallFromClient,
        proto: { target_job_name: 'PublishedFile.GetUserFiles#1' },
      }, data, (body, header) => {
        finish();
        try {
          ensureAccount(client, steamId, signal);
          checkResult(header?.proto?.eresult ?? header?.eresult);
          const files = schema.CPublishedFile_GetUserFiles_Response;
          const bytes = Buffer.isBuffer(body) ? body : body.toBuffer();
          const { total, apps = [], publishedfiledetails = [] } = files.toObject(files.decode(bytes), { longs: String });
          if (total === undefined || total < publishedfiledetails.length) throw new WorkshopError('incomplete');
          const ids = new Set<number>();
          for (const { appid } of apps) if (appid) ids.add(appid);
          const hasAppList = ids.size > 0;
          for (const { consumer_appid } of publishedfiledetails) if (consumer_appid) ids.add(consumer_appid);
          // A single visible item's appid alone cannot identify the scope of a larger list.
          const games = [...ids];
          const scope = games.length === 1 && (hasAppList || total === 1) ? games[0] : ALL_GAMES;
          resolve({ total, apps: games, scope });
        } catch (error) {
          reject(error);
        }
      });
    } catch {
      fail();
    }
  });

// Only forward this fresh CM connection's two required cookies to Steam Community.
// Check the account in both the cookie and its Steam access token before any mutation.
function communitySession(event: unknown[] | null, steamId: string) {
  const [sessionId, cookies] = event ?? [];
  if (typeof sessionId !== 'string' || !/^[a-zA-Z0-9]+$/.test(sessionId) || !Array.isArray(cookies)) {
    throw new WorkshopError('no-session');
  }
  const login = cookies.filter((c): c is string => typeof c === 'string' && c.startsWith('steamLoginSecure='));
  const secure = login.length === 1 ? login[0].split(';')[0] : '';
  const [id, token] = secure.slice('steamLoginSecure='.length).split(/%7c%7c|\|\|/i);
  if (id !== steamId || !token || extractSteamIdFromJwt(token) !== steamId ||
      !cookies.some((c) => typeof c === 'string' && c.split(';')[0] === `sessionid=${sessionId}`)) {
    throw new WorkshopError('no-session');
  }
  return { sessionId, cookie: `${secure}; sessionid=${sessionId}` };
}

async function unsubscribeAll(
  session: ReturnType<typeof communitySession>, steamId: string, appId: number, signal: AbortSignal,
) {
  const appid = String(appId);
  const response = await fetch(`${COMMUNITY}/sharedfiles/unsubscribeall/`, {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    headers: {
      Cookie: session.cookie,
      Origin: COMMUNITY,
      Referer: `${COMMUNITY}/profiles/${steamId}/myworkshopfiles/?appid=${appid}&browsefilter=mysubscriptions`,
      Accept: 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
    },
    body: new URLSearchParams({ sessionid: session.sessionId, appid, filetype: WORKSHOP_ITEMS }).toString(),
  });
  if (response.status === 429) throw new WorkshopError('rate-limited');
  if (response.status === 401 || response.status === 403 || (response.status >= 300 && response.status < 400)) {
    throw new WorkshopError('no-session');
  }
  if (!response.ok) throw new WorkshopError('incomplete');
  const data = await response.json() as { success?: unknown };
  const code = typeof data?.success === 'string' && /^\d+$/.test(data.success) ? Number(data.success) : data?.success;
  // An explicit rejection of one scope doesn't imply the others are unavailable.
  if (code === 0 || code === SteamUser.EResult.InvalidParam || code === SteamUser.EResult.Fail) return false;
  checkResult(typeof code === 'number' ? code : undefined);
  return true;
}

/** Called immediately after loggedOn, before steam-user emits its automatic webSession. */
export async function unsubscribeWorkshopItems(
  client: SteamUser,
  steamId: string,
  signal: AbortSignal,
  onProgress: Progress,
  isCurrent?: () => Promise<boolean>,
): Promise<WorkshopResult> {
  const lifetime = new AbortController();
  const stop = () => lifetime.abort();
  // Bound the entire post-login operation even if Steam requires one request per game.
  const active = AbortSignal.any([signal, lifetime.signal, AbortSignal.timeout(CLEANUP_TIMEOUT_MS)]);
  client.once('disconnected', stop);
  client.once('error', stop);
  let submitted = false;
  let removed = 0;
  try {
    // Listen before the first read so a fast web session cannot race the CM response.
    const web = once(client, 'webSession', {
      signal: AbortSignal.any([active, AbortSignal.timeout(REQUEST_TIMEOUT_MS)]),
    }).catch(() => null);
    const first = await subscriptions(client, steamId, active);
    if (!first.total) return { status: 'done', removed: 0, remaining: 0 };
    const event = await web;
    ensureAccount(client, steamId, active);
    const session = communitySession(event, steamId);
    const submit = async (appid: number) => {
      ensureAccount(client, steamId, active);
      if (isCurrent && !await isCurrent()) throw new WorkshopError(submitted ? 'incomplete' : 'canceled');
      ensureAccount(client, steamId, active);
      onProgress('bulk');
      ensureAccount(client, steamId, active);
      submitted = true;
      return unsubscribeAll(session, steamId, appid, active);
    };
    const readCount = async () => {
      const snapshot = await subscriptions(client, steamId, active);
      removed = Math.max(0, first.total - snapshot.total);
      return snapshot;
    };
    const verify = async () => {
      onProgress('verify');
      // The CM count may trail a successful web request by a moment. Retry only the read.
      const snapshot = await readCount();
      if (!snapshot.total) return snapshot;
      await delay(600, undefined, { signal: active });
      return readCount();
    };

    const accepted = await submit(first.scope);
    let remaining = accepted ? await verify() : first;
    // If Steam requires a game filter or omits apps from the initial list, use each
    // remaining game's bulk action at most once. Never enqueue individual files.
    const attempted = new Set([first.scope]);
    while (remaining.total) {
      const games = remaining.apps.filter((id) => !attempted.has(id));
      if (!games.length) break;
      for (const appid of games) {
        await submit(appid);
        attempted.add(appid);
      }
      remaining = await verify();
    }
    return { status: remaining.total === 0 ? 'done' : 'incomplete', removed, remaining: remaining.total };
  } catch (error) {
    // Stopping the wait cannot undo a request Steam has already received.
    const status = signal.aborted && !submitted ? 'canceled' : error instanceof WorkshopError ? error.status : 'incomplete';
    return { status, removed };
  } finally {
    stop();
    client.off('disconnected', stop);
    client.off('error', stop);
  }
}

/** Use only the selected account's Steam client session, never a password or Guard fallback. */
export async function unsubscribeWorkshopOnLogin(
  { steamId, login }: { steamId: string; login: string },
  signal: AbortSignal,
  isCurrent: () => Promise<boolean>,
  onProgress: Progress,
): Promise<WorkshopResult> {
  const canceled: WorkshopResult = { status: 'canceled', removed: 0 };
  const noSession: WorkshopResult = { status: 'no-session', removed: 0 };
  try {
    if (signal.aborted || !await isCurrent()) return canceled;
    const target = await resolveGuardTarget(`pc:${steamId}`);
    if (target?.source !== 'pc' || !target.hasSavedSession ||
        target.steamId !== steamId || target.login.toLowerCase() !== login.toLowerCase()) return noSession;

    // A separate logon ID prevents a simultaneous check or Guard operation replacing this session.
    const session = await withCmClient(target, async (client, signedInId) => {
      if (signedInId !== steamId) return noSession;
      return unsubscribeWorkshopItems(client, steamId, signal, onProgress, isCurrent);
    }, signal, { logonID: process.pid });
    if (session.ok) return session.value;
    if (signal.aborted) return canceled;
    if (session.error.code === 'RATE_LIMITED') return { status: 'rate-limited', removed: 0 };
    if (session.error.code !== 'STEAM_ERROR') return noSession;
  } catch {
    if (signal.aborted) return canceled;
  }
  return { status: 'incomplete', removed: 0 };
}
