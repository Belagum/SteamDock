import type { GuardPreviewInfo } from '@shared/types';
import { useEffect, useMemo, useState } from 'react';

export const useMafilePreview = (raw: string, onError: (message: string) => void) => {
  const trimmed = raw.trim();
  const request = useMemo(() => ({}), [trimmed]);
  const [preview, setPreview] = useState<{ request: object; info: GuardPreviewInfo } | null>(null);

  useEffect(() => {
    setPreview(null);
    if (!trimmed) return;

    let current = true;
    const timer = setTimeout(() => {
      void window.steamDock.guard.preview(trimmed).then((result) => {
        if (current) setPreview({ request, info: result });
      }).catch((err) => {
        if (current) onError(err instanceof Error ? err.message : String(err));
      });
    }, 90);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  }, [trimmed, request, onError]);

  return { info: preview?.request === request ? preview.info : null };
};
