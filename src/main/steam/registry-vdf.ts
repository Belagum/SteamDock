import { readExisting, writeVdfFile } from './vdf';
import { emptyVdf, findVdfKey, findVdfObject, getObj, writeVdfString } from './vdf-parse';

// Linux has no registry, so the Steam client keeps what lives under
// `HKCU\Software\Valve\Steam` on Windows in `~/.steam/registry.vdf` instead:
//
//   "Registry" { "HKCU" { "Software" { "Valve" { "Steam" { "AutoLoginUser" ... } } } } }
//
// The client loads this file at startup and rewrites it wholesale on exit, so a
// patch only survives if Steam is already stopped when we write. Callers are
// responsible for that ordering; `control.ts` provides the shutdown.

const steamPath = ['Registry', 'HKCU', 'Software', 'Valve', 'Steam'];

export const readRegistryVdfAutoLoginUser = async (path: string): Promise<string | null> => {
  const steam = findVdfObject(await readExisting(path, true), ...steamPath);
  if (!steam) return null;
  const key = findVdfKey(steam, 'AutoLoginUser');
  const value = key === undefined ? undefined : steam[key];
  if (value !== undefined && typeof value !== 'string') throw new Error('Invalid AutoLoginUser');
  return value?.trim() || null;
};

/**
 * Applies `patch` to the HKCU Steam node. A `null` value deletes the key.
 * Every other key in the file — language, install paths, other users' settings —
 * is read back and written out untouched.
 */
export const patchSteamRegistryVdf = async (
  path: string,
  patch: Readonly<Record<string, string | null>>,
): Promise<void> => {
  const existing = await readExisting(path, true);
  const root = existing ?? emptyVdf();
  let steam = findVdfObject(root, ...steamPath);
  if (!steam && Object.values(patch).every((value) => value === null)) return;
  if (existing && !findVdfObject(root, 'Registry')) throw new Error('Invalid registry.vdf root');
  steam ??= steamPath.reduce((parent, name) => findVdfObject(parent, name) ?? getObj(parent, name), root);
  for (const [key, value] of Object.entries(patch)) {
    const actualKey = findVdfKey(steam, key) ?? key;
    if (value === null) delete steam[actualKey];
    else steam[actualKey] = value;
  }
  await writeVdfFile(path, writeVdfString(root));
};
