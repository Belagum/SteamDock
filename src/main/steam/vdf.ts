import { promises as fs } from 'node:fs';
import { basename, dirname } from 'node:path';
import type { SteamFlavor } from './layout';
import { type VdfObject, emptyVdf, getObj, parseVdf, writeVdfString } from './vdf-parse';

let tmpSeq = 0;

export const writeVdfFile = async (path: string, content: string): Promise<void> => {
  await fs.mkdir(dirname(path), { recursive: true });
  tmpSeq += 1;
  const tmp = `${path}.${process.pid}.${tmpSeq}.tmp`;
  try {
    await fs.writeFile(tmp, content, { encoding: 'utf8' });
    await fs.rename(tmp, path);
  } catch (err) {
    await fs.unlink(tmp).catch(() => {});
    throw err;
  }
};

const writeFile = writeVdfFile;

export const readExisting = async (path: string): Promise<VdfObject | null> => {
  let text: string;
  try {
    text = await fs.readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw new Error(`failed to read ${basename(path)}: ${(err as Error).message}`);
  }
  if (text.trim() === '') return null;
  const parsed = parseVdf(text);
  if (Object.keys(parsed).length === 0) {
    throw new Error(
      `could not parse ${basename(path)} — rewrite aborted to avoid losing the accounts saved in it`,
    );
  }
  return parsed;
};

// Steam persona states: 0 = offline, 1 = online, 7 = invisible. To show as
// invisible the client must sign into friends, so we flip SignIntoFriends on
// and set the persona state; otherwise we keep friends sign-in off as before.
const PERSONA_INVISIBLE = '7';

export const writeLocalConfigVdf = async (path: string, invisible = false): Promise<void> => {
  const friendsLines = invisible
    ? ['\t\t"SignIntoFriends"\t\t"1"', `\t\t"ePersonaState"\t\t"${PERSONA_INVISIBLE}"`]
    : ['\t\t"SignIntoFriends"\t\t"0"'];
  await writeFile(
    path,
    [
      '"UserLocalConfigStore"',
      '{',
      '\t"streaming_v2"',
      '\t{',
      '\t\t"EnableStreaming"\t\t"0"',
      '\t}',
      '\t"friends"',
      '\t{',
      ...friendsLines,
      '\t}',
      '}',
      '',
    ].join('\n'),
  );
};

export const mergeConfigVdf = async (
  path: string,
  login: string,
  steamId64: string,
): Promise<void> => {
  const existing = (await readExisting(path)) ?? emptyVdf();
  const root = getObj(existing, 'InstallConfigStore');
  const software = getObj(root, 'Software');
  const valve = getObj(software, 'Valve');
  const steam = getObj(valve, 'Steam');
  const accounts = getObj(steam, 'Accounts');
  const account = getObj(accounts, login);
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
  const existing = (await readExisting(path)) ?? emptyVdf();
  const users = getObj(existing, 'users');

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
  const existing = (await readExisting(path)) ?? emptyVdf();
  const root = getObj(existing, 'MachineUserConfigStore');
  const software = getObj(root, 'Software');
  const valve = getObj(software, 'Valve');
  const steam = getObj(valve, 'Steam');
  const cache = getObj(steam, 'ConnectCache');
  cache[hdr] = encryptedHex;
  await writeFile(path, writeVdfString(existing));
};
