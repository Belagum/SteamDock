import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import type { SteamLayout } from './layout';
import { readActiveSteamUser } from './paths';
import { resolveWin32SystemExe } from './processes';
import { prepareVdfUndo } from './vdf';
import { patchSteamRegistryVdf, readRegistryVdfAutoLoginUser } from './registry-vdf';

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

interface RegistryEdit {
  write: () => Promise<void>;
  undo: () => Promise<void>;
}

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

export const prepareAutoLoginUser = async (layout: SteamLayout, login: string): Promise<RegistryEdit[]> => {
  if (layout.registryVdfPath) {
    const path = layout.registryVdfPath;
    return [{
      undo: await prepareVdfUndo(path),
      write: () => patchSteamRegistryVdf(path, { AutoLoginUser: login, RememberPassword: '1' }),
    }];
  }
  if (process.platform !== 'win32') return [];
  const original = await readWindowsAutoLogin();
  return rememberNames.map((name) => {
    const previous = original[name];
    return {
      write: () => name === 'AutoLoginUser'
        ? writeValue(name, 'REG_SZ', login)
        : writeValue(name, 'REG_DWORD', '1'),
      undo: () => previous
        ? writeValue(name, previous.kind === 'String' ? 'REG_SZ' : 'REG_DWORD', previous.value)
        : deleteValue(name),
    };
  });
};

export const clearAutoLoginUser = async (layout: SteamLayout): Promise<void> => {
  if (layout.registryVdfPath) {
    await patchSteamRegistryVdf(layout.registryVdfPath, {
      AutoLoginUser: null,
      RememberPassword: null,
    });
    return;
  }
  if (process.platform !== 'win32') return;
  const original = await readWindowsAutoLogin();
  for (const name of rememberNames) {
    if (original[name]) await deleteValue(name);
  }
};
