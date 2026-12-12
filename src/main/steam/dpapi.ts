import { spawn } from 'node:child_process';

const PS_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$dataB64 = [Console]::In.ReadLine()
$entropyB64 = [Console]::In.ReadLine()
$data = [Convert]::FromBase64String($dataB64)
$entropy = [Convert]::FromBase64String($entropyB64)
$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser
$result = [System.Security.Cryptography.ProtectedData]::Protect($data, $entropy, $scope)
[Console]::Out.WriteLine([BitConverter]::ToString($result).Replace('-','').ToLower())
`;

const PS_UNPROTECT_SCRIPT = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
$dataB64 = [Console]::In.ReadLine()
$entropyB64 = [Console]::In.ReadLine()
$data = [Convert]::FromBase64String($dataB64)
$entropy = [Convert]::FromBase64String($entropyB64)
$scope = [System.Security.Cryptography.DataProtectionScope]::CurrentUser
$result = [System.Security.Cryptography.ProtectedData]::Unprotect($data, $entropy, $scope)
[Console]::Out.WriteLine([Convert]::ToBase64String($result))
`;

const encodeForPowerShell = (script: string): string =>
  Buffer.from(script, 'utf16le').toString('base64');

const runDpapi = (script: string, operation: string, data: Buffer, entropy: Buffer): Promise<string> =>
  new Promise((resolve, reject) => {
    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodeForPowerShell(script)],
      { windowsHide: true },
    );

    let stdout = '';
    let stderr = '';
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill();
    }, 30_000);

    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (timedOut) {
        reject(new Error(`${operation} timed out after 30s`));
        return;
      }
      if (code !== 0) {
        reject(new Error(`${operation} exited with ${code}: ${stderr.trim()}`));
        return;
      }
      resolve(stdout.trim());
    });

    child.stdin.on('error', (err) => {
      console.warn('[dpapi] helper stdin closed early', err);
    });

    child.stdin.write(`${data.toString('base64')}\n`);
    child.stdin.write(`${entropy.toString('base64')}\n`);
    child.stdin.end();
  });

export const dpapiProtect = async (data: Buffer, entropy: Buffer): Promise<string> => {
  if (process.platform !== 'win32') throw new Error('DPAPI is only available on Windows');
  const hex = await runDpapi(PS_SCRIPT, 'DPAPI helper', data, entropy);
  if (!/^([0-9a-f]{2})+$/.test(hex)) {
    throw new Error(`DPAPI helper returned invalid output: ${hex.slice(0, 80)}`);
  }
  return hex;
};

export const dpapiUnprotect = async (encryptedHex: string, entropy: Buffer): Promise<Buffer> => {
  if (process.platform !== 'win32') throw new Error('DPAPI is only available on Windows');
  const cleanHex = encryptedHex.trim();
  if (!/^([0-9a-fA-F]{2})+$/.test(cleanHex)) throw new Error('Invalid DPAPI hex payload');

  const b64 = await runDpapi(PS_UNPROTECT_SCRIPT, 'DPAPI unprotect helper', Buffer.from(cleanHex, 'hex'), entropy);
  if (!b64) throw new Error('DPAPI unprotect helper returned empty output');
  return Buffer.from(b64, 'base64');
};
