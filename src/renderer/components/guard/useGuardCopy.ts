import { useLayoutEffect, useRef, useState } from 'react';

export const useGuardCopy = (code: string | null, onCopy: (code: string) => Promise<boolean>) => {
  const [copied, setCopied] = useState(false);
  const sequence = useRef(0);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useLayoutEffect(() => {
    setCopied(false);
    return () => {
      sequence.current++;
      clearTimeout(timer.current);
    };
  }, [code]);

  const copy = async () => {
    if (!code) return;
    const request = ++sequence.current;
    clearTimeout(timer.current);
    setCopied(false);
    if (!(await onCopy(code)) || request !== sequence.current) return;
    setCopied(true);
    timer.current = setTimeout(() => setCopied(false), 1400);
  };

  return { copied, copy };
};
