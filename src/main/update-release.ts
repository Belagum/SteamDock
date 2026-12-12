import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { Readable, Transform, type Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { UpdatePackage, UpdatePreferences, UpdateRelease } from '@shared/updates';

export const releasePage = 'https://github.com/Belagum/SteamDock/releases';
export const latestRelease = 'https://api.github.com/repos/Belagum/SteamDock/releases/latest';
const stableTag = /^v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/;
const installedTag = /^([^+-]+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const stableVersionDifference = (version: string, previous: string) => {
  const parts = previous.split('.');
  return version.split('.').map((part, index) => BigInt(part) - BigInt(parts[index]))
    .find((part) => part !== 0n) ?? 0n;
};

interface Target {
  platform: string;
  arch: string;
  osRelease?: string;
  variant?: 'installed' | 'portable' | 'appimage';
}

export interface ReleaseAsset extends UpdatePackage {
  digest: string;
  url: string;
}

export function parseRelease(raw: unknown, current: string, target: Target) {
  if (!raw || typeof raw !== 'object' || !('tag_name' in raw) ||
      typeof raw.tag_name !== 'string' || !('assets' in raw) || !Array.isArray(raw.assets)) {
    throw new Error('Invalid release response');
  }
  const version = stableTag.exec(raw.tag_name)?.[1];
  if (!version || ('draft' in raw && raw.draft) || ('prerelease' in raw && raw.prerelease)) {
    return { status: 'no-release' } as const;
  }
  const parsedInstalled = installedTag.exec(current);
  const installed = parsedInstalled && stableTag.exec(parsedInstalled[1])?.[1];
  const installedPrerelease = parsedInstalled?.[2];
  if (!installed || installedPrerelease?.split('.').some((part) => /^0\d+$/.test(part))) {
    return { status: 'no-release' } as const;
  }
  const difference = stableVersionDifference(version, installed);
  if (difference < 0n || (difference === 0n && !installedPrerelease)) {
    return { status: 'current' } as const;
  }

  // SteamDock 1.3.1 switched to Electron 45, which requires macOS 13 (Darwin 22).
  if (target.platform === 'darwin' && target.osRelease !== undefined) {
    const kernelMajor = Number(/^(\d+)(?:\.|$)/.exec(target.osRelease)?.[1]);
    if (kernelMajor < 22 && stableVersionDifference(version, '1.3.1') >= 0n) {
      return { status: 'no-release' } as const;
    }
  }

  const setup = `SteamDock-Setup-${version}.exe`;
  const stem = `SteamDock-${version}`;
  let names: string[] = [];
  if (target.platform === 'win32' && target.arch === 'x64') {
    if (target.variant === 'installed') names = [setup];
    else if (target.variant === 'portable') names = [`SteamDock-Portable-${version}.exe`];
    else names = [`${stem}-win-x64.zip`];
  } else if (target.platform === 'darwin' && ['arm64', 'x64'].includes(target.arch)) {
    names = ['dmg', 'zip'].map((ext) => `${stem}-mac-${target.arch}.${ext}`);
  } else if (target.platform === 'linux' && target.arch === 'x64') {
    names = target.variant === 'appimage'
      ? [`${stem}-linux-x86_64.AppImage`]
      : [`${stem}-linux-amd64.deb`, `${stem}-linux-x64.tar.gz`];
  }

  const assets: ReleaseAsset[] = [];
  let missingDigest = false;
  for (const name of names) {
    const asset = raw.assets.find((entry) => entry?.name === name && entry.state === 'uploaded');
    if (!asset || !Number.isSafeInteger(asset.size) || asset.size <= 0) continue;
    if (typeof asset.digest !== 'string' || !/^sha256:[a-f0-9]{64}$/i.test(asset.digest)) {
      missingDigest = true;
      continue;
    }
    assets.push({
      name, size: asset.size, installable: name === setup,
      digest: asset.digest.slice(7).toLowerCase(),
      url: `${releasePage}/download/${raw.tag_name}/${name}`,
    });
  }
  const release: UpdateRelease = {
    version,
    notes: 'body' in raw && typeof raw.body === 'string' ? raw.body.slice(0, 40_000) : '',
    packages: assets.map(({ name, size, installable }) => ({ name, size, installable })),
    missingDigest,
  };
  return { status: 'available', release, assets, page: `${releasePage}/tag/${raw.tag_name}` } as const;
}

export const shouldNotify = (prefs: UpdatePreferences, version: string, now = Date.now()) =>
  prefs.automatic && prefs.skipped !== version &&
  !(prefs.remind?.version === version && prefs.remind.until > now);

const cdnHosts = new Set(['release-assets.githubusercontent.com', 'objects.githubusercontent.com']);
export async function fetchAsset(url: string, signal: AbortSignal, request: typeof fetch) {
  for (let redirects = 0; redirects < 4; redirects++) {
    const response = await request(url, { signal, redirect: 'manual', credentials: 'omit' });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get('location');
    await response.body?.cancel().catch(() => {});
    if (!location) break;
    const next = new URL(location, url);
    if (next.protocol !== 'https:' || next.port || next.username || next.password ||
        !cdnHosts.has(next.hostname)) break;
    url = next.href;
  }
  throw new Error('Unexpected release asset redirect');
}

export class UpdateIntegrityError extends Error {}

export async function writeVerifiedAsset(
  body: ReadableStream<Uint8Array>, destination: Writable, asset: ReleaseAsset,
  signal: AbortSignal, onProgress: (progress: number) => void,
) {
  const hash = createHash('sha256');
  let bytes = 0;
  const verify = new Transform({
    transform(chunk: Buffer, _encoding, callback) {
      bytes += chunk.length;
      if (bytes > asset.size) return callback(new UpdateIntegrityError('Unexpected file size'));
      hash.update(chunk);
      onProgress(Math.floor(bytes / asset.size * 100));
      callback(null, chunk);
    },
  });
  const source = Readable.fromWeb(body as Parameters<typeof Readable.fromWeb>[0]);
  await pipeline(source, verify, destination, { signal });
  if (bytes !== asset.size || hash.digest('hex') !== asset.digest) {
    throw new UpdateIntegrityError('Release file verification failed');
  }
}

export async function verifyInstaller(path: string, asset: ReleaseAsset) {
  const hash = createHash('sha256');
  let bytes = 0;
  for await (const chunk of createReadStream(path)) {
    bytes += chunk.length;
    if (bytes > asset.size) return false;
    hash.update(chunk);
  }
  return bytes === asset.size && hash.digest('hex') === asset.digest;
}
