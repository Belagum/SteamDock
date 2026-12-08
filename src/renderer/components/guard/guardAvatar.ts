import type { AppLanguage } from '@shared/types';

const AVATAR_TONES = [
  { bg: 'rgba(129, 140, 248, 0.14)', fg: '#c7d2fe' },
  { bg: 'rgba(56, 189, 248, 0.13)', fg: '#bae6fd' },
  { bg: 'rgba(52, 211, 153, 0.13)', fg: '#a7f3d0' },
  { bg: 'rgba(251, 191, 36, 0.12)', fg: '#fde68a' },
  { bg: 'rgba(244, 114, 182, 0.13)', fg: '#fbcfe8' },
  { bg: 'rgba(161, 161, 170, 0.14)', fg: '#e4e4e7' },
] as const;

export const guardAvatarStyleFor = (seed: string) => {
  let hash = 0;
  for (let i = 0; i < seed.length; i++) {
    hash = (hash * 31 + seed.charCodeAt(i)) >>> 0;
  }
  const tone = AVATAR_TONES[hash % AVATAR_TONES.length]!;
  return { background: tone.bg, color: tone.fg };
};

export const guardInitialsFor = (label: string, login: string): string => {
  const clean = (label || login).replace(/[^a-zA-Zа-яА-ЯёЁ0-9\s_-]/g, '').trim();
  if (!clean) return 'SG';
  const words = clean.split(/[\s_-]+/).filter(Boolean);
  if (words.length >= 2) {
    return `${words[0]![0]}${words[1]![0]}`.toUpperCase();
  }
  return clean.slice(0, 2).toUpperCase();
};

export const formatRelativeTime = (timestampMs: number, lang: AppLanguage): string => {
  const diffSec = Math.max(0, Math.floor((Date.now() - timestampMs) / 1000));
  if (diffSec < 45) return lang === 'ru' ? 'только что' : 'just now';
  const min = Math.floor(diffSec / 60);
  if (min < 60) return lang === 'ru' ? `${min} мин` : `${min}m ago`;
  const hrs = Math.floor(min / 60);
  if (hrs < 24) return lang === 'ru' ? `${hrs} ч` : `${hrs}h ago`;
  const days = Math.floor(hrs / 24);
  if (days < 30) return lang === 'ru' ? `${days} д` : `${days}d ago`;
  return new Date(timestampMs).toLocaleDateString(lang === 'ru' ? 'ru-RU' : 'en-US', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
  });
};

export const formatDateTime = (timestampMs: number | null, lang: AppLanguage): string => {
  if (!timestampMs) return '—';
  return new Date(timestampMs).toLocaleString(lang === 'ru' ? 'ru-RU' : 'en-US', {
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
};
