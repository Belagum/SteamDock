import type { AppLanguage } from '@shared/types';
import { initialsFor } from '../accountAvatar';

export { avatarStyleFor as guardAvatarStyleFor } from '../accountAvatar';
export const guardInitialsFor = (label: string, login: string) => initialsFor(label, login, 'SG');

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
