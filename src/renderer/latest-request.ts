export const beginLatestRequest = (sequence: { current: number }): (() => boolean) => {
  const seq = ++sequence.current;
  return () => sequence.current === seq;
};
