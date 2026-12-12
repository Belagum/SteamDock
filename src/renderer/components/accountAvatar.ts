const AVATAR_TONES = [
  { bg: 'rgba(129, 140, 248, 0.14)', fg: '#c7d2fe' },
  { bg: 'rgba(56, 189, 248, 0.13)', fg: '#bae6fd' },
  { bg: 'rgba(52, 211, 153, 0.13)', fg: '#a7f3d0' },
  { bg: 'rgba(251, 191, 36, 0.12)', fg: '#fde68a' },
  { bg: 'rgba(244, 114, 182, 0.13)', fg: '#fbcfe8' },
  { bg: 'rgba(161, 161, 170, 0.14)', fg: '#e4e4e7' },
] as const;

export const avatarStyleFor = (seed: string) => {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  const tone = AVATAR_TONES[hash % AVATAR_TONES.length]!;
  return { background: tone.bg, color: tone.fg };
};

export const initialsFor = (label: string, login: string, fallback = 'ST'): string => {
  const clean = (label || login).replace(/[^a-zA-Zа-яА-ЯёЁ0-9\s_-]/g, '').trim();
  if (!clean) return fallback;
  const words = clean.split(/[\s_-]+/).filter(Boolean);
  if (words.length >= 2) {
    return `${words[0]![0]}${words[1]![0]}`.toUpperCase();
  }
  return clean.slice(0, 2).toUpperCase();
};
