import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { UpdatePackage, UpdatePreferences, UpdateRelease } from '@shared/updates';

export const releasePage = 'https://github.com/Belagum/SteamDock/releases';
export const latestRelease = 'https://api.github.com/repos/Belagum/SteamDock/releases/latest';
const stableTag = /^v?((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*))$/;

interface Target {
  platform: string;
  arch: string;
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
  if (!version || ('draft' in raw && raw.draft) || ('prerelease' in raw && raw.prerelease)) return null;
  const installed = stableTag.exec(current.split(/[+-]/, 1)[0])?.[1];
  if (!installed) return null;
  const previous = installed.split('.');
  const difference = version.split('.').map((part, index) => BigInt(part) - BigInt(previous[index]))
    .find((part) => part !== 0n) ?? 0n;
  if (difference < 0n || (difference === 0n && !current.split('+', 1)[0].includes('-'))) return null;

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
    const extensions = target.variant === 'appimage' ? ['AppImage'] : ['deb', 'tar.gz'];
    names = extensions.map((ext) => `${stem}-linux-x64.${ext}`);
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
  return { release, assets, page: `${releasePage}/tag/${raw.tag_name}` };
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
    await response.body?.cancel();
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
  body: ReadableStream<Uint8Array>, path: string, asset: ReleaseAsset,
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
  await pipeline(body, verify, createWriteStream(path, { flags: 'wx' }), { signal });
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
