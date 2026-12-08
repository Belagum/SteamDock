interface TextClipboard {
  readText: () => string;
  writeText: (text: string) => void;
  clear: () => void;
}

export const createClipboardWriter = (clipboard: TextClipboard) => {
  let clearTimer: ReturnType<typeof setTimeout> | undefined;

  return (text: string, clearAfterMs?: number): void => {
    clipboard.writeText(text);
    clearTimeout(clearTimer);
    clearTimer = undefined;

    if (!clearAfterMs || !Number.isFinite(clearAfterMs) || clearAfterMs < 0 || clearAfterMs > 2_147_483_647) return;

    clearTimer = setTimeout(() => {
      clearTimer = undefined;
      if (clipboard.readText() === text) clipboard.clear();
    }, clearAfterMs);
    clearTimer.unref();
  };
};
