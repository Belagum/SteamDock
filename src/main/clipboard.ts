interface TextClipboard {
  readText: () => Promise<string> | string;
  writeText: (text: string) => Promise<void> | void;
  clear: () => void;
}

export const createClipboardWriter = (clipboard: TextClipboard) => {
  let clearTimer: ReturnType<typeof setTimeout> | undefined;
  let generation = 0;
  let pendingWrite = Promise.resolve();

  return async (text: string, clearAfterMs?: number): Promise<void> => {
    const token = ++generation;
    clearTimeout(clearTimer);
    clearTimer = undefined;

    const write = pendingWrite.then(() => clipboard.writeText(text));
    pendingWrite = write.catch(() => {});
    await write;
    if (token !== generation) return;
    if (!clearAfterMs || !Number.isFinite(clearAfterMs) || clearAfterMs < 0 || clearAfterMs > 2_147_483_647) return;

    clearTimer = setTimeout(async () => {
      clearTimer = undefined;
      try {
        const currentText = await clipboard.readText();
        if (token === generation && currentText === text) clipboard.clear();
      } catch {
        // Auto-clear is best effort when the system clipboard is unavailable.
      }
    }, clearAfterMs);
    clearTimer.unref();
  };
};
