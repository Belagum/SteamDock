import type { ClipboardWriteOptions } from '@shared/types';

interface TextClipboard {
  readText: () => Promise<string> | string;
  writeText: (text: string) => Promise<void> | void;
  clear: () => Promise<void> | void;
}

export const createClipboardWriter = (clipboard: TextClipboard) => {
  let clearTimer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let pendingWrite = Promise.resolve();

  const enqueue = (operation: () => Promise<void>) => {
    const result = pendingWrite.then(operation);
    pendingWrite = result.catch(() => {});
    return result;
  };

  const scheduleClear = (text: string, token: number, delay: number, retries: number) => {
    clearTimer = setTimeout(() => {
      clearTimer = undefined;
      void enqueue(async () => {
        if (token !== generation) return;
        try {
          if (await clipboard.readText() === text) await clipboard.clear();
        } catch {
          if (retries > 0) scheduleClear(text, token, 100, retries - 1);
        }
      });
    }, delay);
    clearTimer.unref();
  };

  return (text: string, options?: number | ClipboardWriteOptions): Promise<void> => enqueue(async () => {
    const clearAfterMs = typeof options === 'number' ? options : options?.clearAfterMs;
    const expiresAt = typeof options === 'number' ? undefined : options?.expiresAt;
    if (expiresAt !== undefined && (!Number.isFinite(expiresAt) || Date.now() >= expiresAt)) {
      throw new Error('The clipboard text expired before it could be copied');
    }
    await clipboard.writeText(text);

    const token = ++generation;
    clearTimeout(clearTimer);
    clearTimer = undefined;
    if (clearAfterMs && Number.isFinite(clearAfterMs) && clearAfterMs > 0 && clearAfterMs <= 2_147_483_647) {
      scheduleClear(text, token, clearAfterMs, 2);
    }
  });
};
