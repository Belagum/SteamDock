import { promises as fs } from 'node:fs';
import { basename, dirname } from 'node:path';
import { m } from '../i18n';
import type { SteamFlavor } from './layout';
import { invalidSteamAccountIdMessage, isValidSteamId32 } from './steamid';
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
    throw new Error(m(
      `не удалось прочитать ${basename(path)}: ${(err as Error).message}`,
      `failed to read ${basename(path)}: ${(err as Error).message}`,
    ));
  }
  if (!strict && text.trim() === '') return null;
  try {
    const parsed = parseVdf(text, strict);
    if (Object.keys(parsed).length !== 0) return parsed;
  } catch (err) {
    throw new Error(m('Не удалось безопасно разобрать ', 'Could not safely parse ') + basename(path), { cause: err });
  }
  throw new Error(m(
    `не удалось разобрать ${basename(path)} — запись отменена, чтобы сохранить аккаунты в файле`,
    `could not parse ${basename(path)} — rewrite aborted to avoid losing the accounts saved in it`,
  ));
};

export const writeLocalConfigVdf = async (
  path: string,
  steamId32: string,
  invisible: boolean,
): Promise<void> => {
  if (!isValidSteamId32(steamId32)) throw new Error(invalidSteamAccountIdMessage());

  const existing = await readExisting(path, true);
  const doc = existing ?? emptyVdf();
  const rootName = 'UserLocalConfigStore';
  const root = existing ? findVdfObject(existing, rootName) : getObj(doc, rootName);
  if (!root) {
    throw new Error(m(
      'В localconfig.vdf отсутствует раздел UserLocalConfigStore',
      'Missing UserLocalConfigStore in localconfig.vdf',
    ));
  }
  const streaming = findVdfObject(root, 'streaming_v2') ?? getObj(root, 'streaming_v2');
  const friends = findVdfObject(root, 'friends') ?? getObj(root, 'friends');

  const signInKey = findVdfKey(friends, 'SignIntoFriends') ?? 'SignIntoFriends';
  const signIn = friends[signInKey];
  if (signIn !== undefined && typeof signIn !== 'string') {
    throw new Error(m(
      'Значение SignIntoFriends в localconfig.vdf должно быть строкой',
      'SignIntoFriends in localconfig.vdf must be a string',
    ));
  }
  const enableStreamingKey = findVdfKey(streaming, 'EnableStreaming') ?? 'EnableStreaming';
  const enableStreaming = streaming[enableStreamingKey];
  if (enableStreaming !== undefined && typeof enableStreaming !== 'string') {
    throw new Error(m(
      'Значение EnableStreaming в localconfig.vdf должно быть строкой',
      'EnableStreaming in localconfig.vdf must be a string',
    ));
  }
  streaming[enableStreamingKey] = '0';
  friends[signInKey] = invisible ? '1' : '0';

  if (invisible) {
    const storage = findVdfObject(root, 'WebStorage') ?? getObj(root, 'WebStorage');
    const expectedKey = `FriendStoreLocalPrefs_${steamId32}`;
    const key = findVdfKey(storage, expectedKey) ?? expectedKey;
    const raw = storage[key];
    let prefs: Record<string, unknown> = { ePersonaState: 7, strNonFriendsAllowedToMsg: '' };
    if (raw !== undefined) {
      if (typeof raw !== 'string') {
        throw new Error(m(
          `Значение ${key} в localconfig.vdf должно быть строкой`,
          `${key} in localconfig.vdf must be a string`,
        ));
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        throw new Error(m(
          `Некорректный JSON в ${key} в localconfig.vdf`,
          `Invalid JSON in ${key} in localconfig.vdf`,
        ));
      }
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new Error(m(
          `Значение ${key} в localconfig.vdf должно содержать объект JSON`,
          `${key} in localconfig.vdf must contain a JSON object`,
        ));
      }
      prefs = parsed as Record<string, unknown>;
    }
    prefs.ePersonaState = 7;
    storage[key] = JSON.stringify(prefs);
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
