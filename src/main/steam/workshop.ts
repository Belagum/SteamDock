import type { WorkshopResult } from '@shared/types';
import SteamUser from 'steam-user';
import schema from 'steam-user/protobufs/generated/_load.js';
import { resolveGuardTarget, withCmClient } from './guard-session';

const PAGE_SIZE = 50;
const REQUEST_TIMEOUT_MS = 12_000;
const SUBSCRIPTIONS = 1; // EUCMListType.Subscribed
const LIST = 'PublishedFile.GetUserFiles#1';
const UNSUBSCRIBE = 'PublishedFile.Unsubscribe#1';

class WorkshopError extends Error {
  constructor(readonly status: 'no-session' | 'rate-limited' | 'incomplete') {
    super(status);
  }
}

// steam-user 5.3 ships these schemas but does not register either method in _sendUnified.
// Its raw job callback receives the undecoded ByteBuffer and the protobuf response header.
const request = (
  client: SteamUser,
  steamId: string,
  signal: AbortSignal,
  method: typeof LIST | typeof UNSUBSCRIBE,
  data: Buffer,
) => new Promise<{ ok: boolean; bytes: Buffer }>((resolve, reject) => {
  signal.throwIfAborted();
  if (client.steamID?.getSteamID64() !== steamId) throw new WorkshopError('no-session');

  const finish = () => {
    clearTimeout(timer);
    signal.removeEventListener('abort', fail);
    client.off('disconnected', fail);
    client.off('error', fail);
  };
  const fail = () => {
    finish();
    reject(new WorkshopError('incomplete'));
  };
  const timer = setTimeout(fail, REQUEST_TIMEOUT_MS);
  signal.addEventListener('abort', fail, { once: true });
  client.once('disconnected', fail);
  client.once('error', fail);
  try {
    client._send({
      msg: SteamUser.EMsg.ServiceMethodCallFromClient,
      proto: { target_job_name: method },
    }, data, (body, header) => {
      finish();
      const code = header?.proto?.eresult ?? header?.eresult;
      const result = SteamUser.EResult;
      if (code === result.RateLimitExceeded || code === result.LimitExceeded || code === result.AccountLoginDeniedThrottle) {
        return reject(new WorkshopError('rate-limited'));
      }
      if (client.steamID?.getSteamID64() !== steamId || code === result.NotLoggedOn || code === result.LogonSessionReplaced) {
        return reject(new WorkshopError('no-session'));
      }
      if (!code || (method === LIST && code !== result.OK)) return reject(new WorkshopError('incomplete'));
      try {
        resolve({ ok: code === result.OK, bytes: Buffer.isBuffer(body) ? body : body.toBuffer() });
      } catch {
        reject(new WorkshopError('incomplete'));
      }
    });
  } catch {
    fail();
  }
});

export async function unsubscribeWorkshopItems(
  client: SteamUser,
  steamId: string,
  signal: AbortSignal,
  onProgress: (done: number, total: number) => void,
  isCurrent?: () => Promise<boolean>,
): Promise<WorkshopResult> {
  const getPage = async (page: number) => {
    // Omit appid and filetype to include subscriptions across all games.
    const data = schema.CPublishedFile_GetUserFiles_Request.encode({
      steamid: steamId,
      type: 'mysubscriptions',
      sortmethod: 'subscriptiondate',
      page,
      numperpage: PAGE_SIZE,
      cache_max_age_seconds: 0,
      return_vote_data: false,
      return_kv_tags: false,
    }).finish();
    const { bytes } = await request(client, steamId, signal, LIST, data);
    const files = schema.CPublishedFile_GetUserFiles_Response;
    const { total, publishedfiledetails = [] } = files.toObject(files.decode(bytes), { longs: String });
    if (total === undefined || total < publishedfiledetails.length) throw new WorkshopError('incomplete');
    return { total, details: publishedfiledetails };
  };

  let removed = 0;
  try {
    // Removing an item shifts subsequent pages. Take one snapshot before changing the list.
    const first = await getPage(1);
    if (first.total === 0) return { status: 'done', removed: 0, remaining: 0 };
    const items = new Map<string, number | undefined>();
    // A whole page may be unavailable or duplicated. Its position still counts.
    const pages = Math.ceil(first.total / PAGE_SIZE);
    for (let page = 1; page <= pages; page++) {
      const response = page === 1 ? first : await getPage(page);
      for (const { publishedfileid, consumer_appid } of response.details) {
        if (!publishedfileid || publishedfileid === '0') continue;
        // A removed/private item can still have a subscription ID but no game metadata.
        if (!items.has(publishedfileid) || consumer_appid) items.set(publishedfileid, consumer_appid);
      }
    }

    let done = 0;
    for (const [publishedfileid, appid] of items) {
      if (isCurrent && done % PAGE_SIZE === 0 && !await isCurrent()) return { status: 'canceled', removed };
      const data = schema.CPublishedFile_Unsubscribe_Request.encode({
        publishedfileid, appid, list_type: SUBSCRIPTIONS, notify_client: true,
      }).finish();
      const result = await request(client, steamId, signal, UNSUBSCRIBE, data);
      if (result.ok) removed++;
      onProgress(++done, items.size);
    }

    const { total: remaining } = await getPage(1);
    return { status: remaining === 0 ? 'done' : 'incomplete', removed, remaining };
  } catch (error) {
    const status = signal.aborted ? 'canceled' : error instanceof WorkshopError ? error.status : 'incomplete';
    return { status, removed };
  }
}

/** Use only the selected account's Steam client session, never a password or Guard fallback. */
export async function unsubscribeWorkshopOnLogin(
  { steamId, login }: { steamId: string; login: string },
  signal: AbortSignal,
  isCurrent: () => Promise<boolean>,
  onProgress: (done: number, total: number) => void,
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
