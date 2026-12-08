import jsQR from 'jsqr';

const STEAM_QR_PATH = /^\/q\/\d+\/\d+$/;

export const extractSteamQrUrl = (text: string): string | null => {
  for (const token of text.trim().split(/\s+/)) {
    const rawPath = token.match(/^https?:\/\/[^/?#\\]+(\/[^?#\\]*)/i)?.[1];
    if (!rawPath || !STEAM_QR_PATH.test(rawPath)) continue;
    try {
      const url = new URL(token);
      if ((url.protocol === 'http:' || url.protocol === 'https:') &&
          url.hostname === 's.team' && !url.username && !url.password && !url.port &&
          url.pathname === rawPath) {
        url.hash = '';
        return url.href;
      }
    } catch {
      // Continue looking for a standalone Steam URL.
    }
  }
  return null;
};

const scanBitmapAtScale = (
  bitmap: ImageBitmap,
  width: number,
  height: number,
): string | null => {
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return null;
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, width, height);
  ctx.drawImage(bitmap, 0, 0, width, height);
  const imgData = ctx.getImageData(0, 0, width, height);
  const found = jsQR(imgData.data, width, height, {
    inversionAttempts: 'attemptBoth',
  });
  return found?.data?.trim() || null;
};

/**
 * Decodes a QR code from an image `Blob`/`File` fully offline via `jsqr`.
 * Tries a downscaled pass first for speed on large screenshots, then full resolution for small QR codes.
 */
export const decodeQrFromImageBlob = async (
  blob: Blob,
): Promise<{ raw: string; steamUrl: string | null } | null> => {
  const bitmap = await createImageBitmap(blob);
  try {
    const maxDim = Math.max(bitmap.width, bitmap.height);
    if (maxDim > 1400) {
      const scale = 1400 / maxDim;
      const w = Math.max(1, Math.round(bitmap.width * scale));
      const h = Math.max(1, Math.round(bitmap.height * scale));
      const fast = scanBitmapAtScale(bitmap, w, h);
      if (fast) return { raw: fast, steamUrl: extractSteamQrUrl(fast) };
    }
    const clampedMax = 3840;
    const scale = maxDim > clampedMax ? clampedMax / maxDim : 1;
    const w = Math.max(1, Math.round(bitmap.width * scale));
    const h = Math.max(1, Math.round(bitmap.height * scale));
    const full = scanBitmapAtScale(bitmap, w, h);
    if (full) return { raw: full, steamUrl: extractSteamQrUrl(full) };
    return null;
  } finally {
    bitmap.close();
  }
};
