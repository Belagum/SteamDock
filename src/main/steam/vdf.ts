import { promises as fs } from 'node:fs';
import { basename, dirname } from 'node:path';
import type { SteamFlavor } from './layout';
import { type VdfObject, emptyVdf, findVdfKey, findVdfObject, getObj, parseVdf, writeVdfString } from './vdf-parse';

let tmpSeq = 0;

export const writeVdfFile = async (path: string, content: string | Buffer): Promise<void> => {
  let mode = 0o600;
  try {
    mode = (await fs.stat(path)).mode & 0o777;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  await fs.mkdir(dirname(path), { recursive: true });
  tmpSeq += 1;
  const tmp = `${path}.${process.pid}.${tmpSeq}.tmp`;
  try {
    await fs.writeFile(tmp, content, { encoding: 'utf8', mode });
    await fs.rename(tmp, path);
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
};

const writeFile = writeVdfFile;

export const readExisting = async (path: string, strict = false): Promise<VdfObject | null> => {
  let text: string;
  try {
    text = strict
      ? new TextDecoder('utf-8', { fatal: true }).decode(await fs.readFile(path))
      : await fs.readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`failed to read ${basename(path)}: ${(err as Error).message}`);
  }
  if (!strict && text.trim() === '') return null;
  try {
    const parsed = parseVdf(text, strict);
    if (Object.keys(parsed).length !== 0) return parsed;
  } catch (err) {
    throw new Error('Could not safely parse ' + basename(path), { cause: err });
  }
  throw new Error(
    `could not parse ${basename(path)} — rewrite aborted to avoid losing the accounts saved in it`,
  );
};

// Steam persona states: 0 = offline, 1 = online, 7 = invisible. To show as
// invisible the client must sign into friends, so we flip SignIntoFriends on
// and set the persona state; otherwise we keep friends sign-in off as before.
const PERSONA_INVISIBLE = '7';

export const writeLocalConfigVdf = async (path: string, invisible = false): Promise<void> => {
  const existing = await readExisting(path, true);
  const doc = existing ?? emptyVdf();
  const rootName = 'UserLocalConfigStore';
  if (existing && !findVdfObject(existing, rootName)) {
    throw new Error('Missing UserLocalConfigStore in localconfig.vdf');
  }
  const root = findVdfObject(doc, rootName) ?? getObj(doc, rootName);
  const streaming = findVdfObject(root, 'streaming_v2') ?? getObj(root, 'streaming_v2');
  const friends = findVdfObject(root, 'friends') ?? getObj(root, 'friends');

  streaming[findVdfKey(streaming, 'EnableStreaming') ?? 'EnableStreaming'] = '0';
  friends[findVdfKey(friends, 'SignIntoFriends') ?? 'SignIntoFriends'] = invisible ? '1' : '0';
  if (invisible) {
    friends[findVdfKey(friends, 'ePersonaState') ?? 'ePersonaState'] = PERSONA_INVISIBLE;
  }
  await writeFile(path, writeVdfString(doc));
};

const editRoot = (doc: VdfObject, name: string): VdfObject => {
  const root = findVdfObject(doc, name);
  if (!root && Object.keys(doc).length > 0) throw new Error('Unexpected VDF root: ' + name);
  return root ?? getObj(doc, name);
};

const editSection = (doc: VdfObject, root: string, ...path: string[]): VdfObject =>
  path.reduce((parent, name) => findVdfObject(parent, name) ?? getObj(parent, name), editRoot(doc, root));

export const mergeConfigVdf = async (
  path: string,
  login: string,
  steamId64: string,
): Promise<void> => {
  const existing = (await readExisting(path, true)) ?? emptyVdf();
  const accounts = editSection(existing, 'InstallConfigStore', 'Software', 'Valve', 'Steam', 'Accounts');
  const account = findVdfObject(accounts, login) ?? getObj(accounts, login);
  account.SteamID = steamId64;
  await writeFile(path, writeVdfString(existing));
};

export const mergeLoginUsersVdf = async (
  path: string,
  login: string,
  steamId64: string,
  flavor: SteamFlavor = 'win32',
  preserveTimestamp = false,
): Promise<void> => {
  const ts = Math.round(Date.now() / 1000);
  const linux = flavor !== 'win32';
  const existing = (await readExisting(path, true)) ?? emptyVdf();
  const users = editSection(existing, 'users');

  for (const [otherSteamId, value] of Object.entries(users)) {
    if (otherSteamId === steamId64) continue;
    if (!value || typeof value !== 'object') continue;
    value.AutoLogin = '0';
    if (!linux) value.MostRecent = '0';
  }

  const me = getObj(users, steamId64);
  me.AccountName = login;
  me.PersonaName = typeof me.PersonaName === 'string' && me.PersonaName ? me.PersonaName : login;
  me.RememberPassword = '1';
  me.WantsOfflineMode = '0';
  me.SkipOfflineModeWarning = '0';
  me.AutoLogin = '1';
  if (!linux) {
    me.AllowAutoLogin = '1';
    me.MostRecent = '1';
  }
  const tsKey = 'timestamp' in me ? 'timestamp' : 'Timestamp';
  const existingTs = me[tsKey];
  if (!preserveTimestamp || typeof existingTs !== 'string' || !existingTs) {
    me[tsKey] = String(ts);
  }
  if (tsKey === 'timestamp' && 'Timestamp' in me) {
    delete me.Timestamp;
  }

  await writeFile(path, writeVdfString(existing));
};

export const mergeLocalVdf = async (
  path: string,
  hdr: string,
  encryptedHex: string,
): Promise<void> => {
  const existing = (await readExisting(path, true)) ?? emptyVdf();
  const cache = editSection(existing, 'MachineUserConfigStore', 'Software', 'Valve', 'Steam', 'ConnectCache');
  cache[findVdfKey(cache, hdr) ?? hdr] = encryptedHex;
  await writeFile(path, writeVdfString(existing));
};

export const prepareVdfUndo = async (path: string): Promise<() => Promise<void>> => {
  try {
    const original = await fs.readFile(path);
    return () => writeVdfFile(path, original);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    return () => fs.unlink(path).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err;
    });
  }
};
