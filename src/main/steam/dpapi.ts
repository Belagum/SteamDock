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

export const dpapiProtect = (data: Buffer, entropy: Buffer): Promise<string> =>
  new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      reject(new Error('DPAPI is only available on Windows'));
      return;
    }

    const child = spawn(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-EncodedCommand', encodeForPowerShell(PS_SCRIPT)],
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
        reject(new Error('DPAPI helper timed out after 30s'));
        return;
      }
      if (code !== 0) {
        reject(new Error(`DPAPI helper exited with ${code}: ${stderr.trim()}`));
        return;
      }
      const hex = stdout.trim();
      if (!/^([0-9a-f]{2})+$/.test(hex)) {
        reject(new Error(`DPAPI helper returned invalid output: ${hex.slice(0, 80)}`));
        return;
      }
      resolve(hex);
    });

    child.stdin.on('error', (err) => {
      console.warn('[dpapi] helper stdin closed early', err);
    });

    child.stdin.write(`${data.toString('base64')}\n`);
    child.stdin.write(`${entropy.toString('base64')}\n`);
    child.stdin.end();
  });

export const dpapiUnprotect = (encryptedHex: string, entropy: Buffer): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    if (process.platform !== 'win32') {
      reject(new Error('DPAPI is only available on Windows'));
      return;
    }

    const cleanHex = encryptedHex.trim();
    if (!/^([0-9a-fA-F]{2})+$/.test(cleanHex)) {
      reject(new Error('Invalid DPAPI hex payload'));
      return;
    }

    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-EncodedCommand',
        encodeForPowerShell(PS_UNPROTECT_SCRIPT),
      ],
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
        reject(new Error('DPAPI unprotect helper timed out after 30s'));
        return;
      }
      if (code !== 0) {
        reject(new Error(`DPAPI unprotect helper exited with ${code}: ${stderr.trim()}`));
        return;
      }
      const b64 = stdout.trim();
      if (!b64) {
        reject(new Error('DPAPI unprotect helper returned empty output'));
        return;
      }
      resolve(Buffer.from(b64, 'base64'));
    });

    child.stdin.on('error', (err) => {
      console.warn('[dpapi] helper stdin closed early', err);
    });

    const data = Buffer.from(cleanHex, 'hex');
    child.stdin.write(`${data.toString('base64')}\n`);
    child.stdin.write(`${entropy.toString('base64')}\n`);
    child.stdin.end();
  });
