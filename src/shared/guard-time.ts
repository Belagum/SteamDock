export const getGuardTime = (nowMs: number, offsetSec: number) => {
  const unixSec = Math.floor(nowMs / 1000) + offsetSec;
  const epochSlot = Math.floor(unixSec / 30);
  return {
    unixSec,
    epochSlot,
    remainingSeconds: (epochSlot + 1) * 30 - unixSec,
  };
};

export const guardSlotEndMs = (epochSlot: number, offsetSec: number): number =>
  ((epochSlot + 1) * 30 - offsetSec) * 1000;
