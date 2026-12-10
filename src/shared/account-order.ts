export const sortByPinnedOrder = <T extends { pinnedAt: number | null }>(items: readonly T[]): T[] =>
  [...items].sort((a, b) => {
    if (a.pinnedAt === b.pinnedAt) return 0;
    if (a.pinnedAt === null) return 1;
    if (b.pinnedAt === null) return -1;
    return b.pinnedAt - a.pinnedAt;
  });
