import { useLayoutEffect, useRef, useState } from 'react';

const REVEAL_MS = 30_000;

export const useTimedSecret = (entryId: string) => {
  const [value, setValue] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const version = useRef(0);

  const cancel = () => {
    version.current++;
    clearTimeout(timer.current);
  };

  useLayoutEffect(() => {
    setValue(null);
    return cancel;
  }, [entryId]);

  const toggle = async (load: () => Promise<string | null>) => {
    cancel();
    if (value !== null) {
      setValue(null);
      return;
    }
    const request = version.current;
    const secret = await load();
    if (!secret || request !== version.current) return;
    setValue(secret);
    timer.current = setTimeout(() => setValue(null), REVEAL_MS);
  };

  return { value, toggle };
};
