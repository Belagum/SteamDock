import { useEffect, useState } from 'react';
import { type MafilePreview, previewForText } from './mafileInput';

export const useMafilePreview = (raw: string, onError: (message: string) => void) => {
  const trimmed = raw.trim();
  const [preview, setPreview] = useState<MafilePreview | null>(null);
  const info = previewForText(preview, trimmed);

  useEffect(() => {
    if (!trimmed || info) return;

    let current = true;
    const timer = setTimeout(() => {
      void window.steamDock.guard.preview(trimmed).then((result) => {
        if (current) setPreview({ raw: trimmed, info: result });
      }).catch((err) => {
        if (current) onError(err instanceof Error ? err.message : String(err));
      });
    }, 90);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [trimmed, info, onError]);

  return { info, setPreview };
};
