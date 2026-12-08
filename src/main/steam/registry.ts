import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { SteamLayout } from './layout';
import { readActiveSteamUser } from './paths';
import { resolveWin32SystemExe } from './processes';
import { patchSteamRegistryVdf, readRegistryVdfAutoLoginUser } from './registry-vdf';
import { applySteamEdits, prepareVdfEdit, type SteamEdit } from './steam-edits';

const execFileAsync = promisify(execFile);

const STEAM_KEY = 'HKCU\\Software\\Valve\\Steam';

const writeValue = async (
  name: string,
  type: 'REG_SZ' | 'REG_DWORD',
  data: string,
): Promise<void> => {
  await execFileAsync(resolveWin32SystemExe('reg.exe'), ['add', STEAM_KEY, '/v', name, '/t', type, '/d', data, '/f'], {
    windowsHide: true,
  });
};

const deleteValue = async (name: string): Promise<void> => {
  await execFileAsync(resolveWin32SystemExe('reg.exe'), ['delete', STEAM_KEY, '/v', name, '/f'], { windowsHide: true });
};

export const readAutoLoginUser = async (layout: SteamLayout): Promise<string | null> =>
  layout.registryVdfPath ? readRegistryVdfAutoLoginUser(layout.registryVdfPath) : readActiveSteamUser();

const rememberNames = ['AutoLoginUser', 'RememberPassword'] as const;
type RememberName = typeof rememberNames[number];
type WindowsValue = { kind: 'String' | 'DWord'; value: string };

const readWindowsAutoLogin = async (): Promise<Partial<Record<RememberName, WindowsValue>>> => {
  const script = [
    "$ErrorActionPreference = 'Stop'",
    "$key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Software\\Valve\\Steam')",
    '$result = @{}',
    'if ($null -ne $key) {',
    "  foreach ($name in @('AutoLoginUser', 'RememberPassword')) {",
    '    if ($key.GetValueNames() -contains $name) {',
    '      $result[$name] = @{ kind = [string]$key.GetValueKind($name); value = [string]$key.GetValue($name) }',
    '    }',
    '  }',
    '  $key.Dispose()',
    '}',
    'ConvertTo-Json -Compress -InputObject $result',
  ].join('\n');
  const { stdout } = await execFileAsync(
    resolveWin32SystemExe('WindowsPowerShell\\v1.0\\powershell.exe'),
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { windowsHide: true, timeout: 5000 },
  );
  const values = JSON.parse(stdout) as Partial<Record<RememberName, WindowsValue>>;
  for (const found of Object.values(values)) {
    if (found.kind !== 'String' && found.kind !== 'DWord') throw new Error('Unsupported Steam registry value type');
  }
  return values;
};

export const prepareAutoLoginUser = async (layout: SteamLayout, login: string | null): Promise<SteamEdit[]> => {
  if (layout.registryVdfPath) {
    const path = layout.registryVdfPath;
    const patch = { AutoLoginUser: login, RememberPassword: login === null ? null : '1' };
    return [await prepareVdfEdit(path, () => patchSteamRegistryVdf(path, patch))];
  }
  if (process.platform !== 'win32') return [];
  const original = await readWindowsAutoLogin();
  const edits: SteamEdit[] = [];
  for (const name of rememberNames) {
    const previous = original[name];
    if (login === null && !previous) continue;
    edits.push({
      write: () => {
        if (login === null) return deleteValue(name);
        return name === 'AutoLoginUser' ? writeValue(name, 'REG_SZ', login) : writeValue(name, 'REG_DWORD', '1');
      },
      undo: () => previous
        ? writeValue(name, previous.kind === 'String' ? 'REG_SZ' : 'REG_DWORD', previous.value)
        : deleteValue(name),
    });
  }
  return edits;
};

export const clearAutoLoginUser = async (layout: SteamLayout): Promise<void> => {
  await applySteamEdits(await prepareAutoLoginUser(layout, null));
};
