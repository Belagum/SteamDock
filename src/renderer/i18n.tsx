import type { AppLanguage, LoginProgressEvent, LoginStep, WorkshopResult } from '@shared/types';
import { createContext, useContext } from 'react';

interface I18nContextValue {
  lang: AppLanguage;
  ru: boolean;
  l: (ruText: string, enText: string) => string;
}

const I18nContext = createContext<I18nContextValue>({
  lang: 'en',
  ru: false,
  l: (_ru, en) => en,
});

export const I18nProvider = ({
  lang,
  children,
}: {
  lang: AppLanguage;
  children: React.ReactNode;
}) => {
  const ru = lang === 'ru';
  const value: I18nContextValue = {
    lang,
    ru,
    l: (ruText, enText) => (ru ? ruText : enText),
  };
  return <I18nContext.Provider value={value}>{children}</I18nContext.Provider>;
};

export const useI18n = () => useContext(I18nContext);

export const steamInvisibleDescription = (invisible: boolean, lang: AppLanguage): string => {
  if (lang === 'ru') {
    return invisible
      ? 'При следующем входе Steam подключится к сети друзей в режиме «Невидимка».'
      : 'При следующем входе Steam не будет автоматически подключаться к сети друзей.';
  }
  return invisible
    ? 'On your next sign-in, Steam will connect to Friends as Invisible.'
    : 'On your next sign-in, Steam will keep Friends signed out.';
};

export const guardCodeCopiedMessage = (lang: AppLanguage): string =>
  lang === 'ru' ? 'Код Guard скопирован' : 'Guard code copied';

export const pluralAccounts = (count: number, lang: AppLanguage): string => {
  if (lang === 'en') {
    return count === 1 ? '1 account' : `${count} accounts`;
  }
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return `${count} аккаунт`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${count} аккаунта`;
  return `${count} аккаунтов`;
};

export const pluralGuards = (count: number, lang: AppLanguage): string => {
  if (lang === 'en') {
    return count === 1 ? '1 authenticator' : `${count} authenticators`;
  }
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return `${count} аутентификатор`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${count} аутентификатора`;
  return `${count} аутентификаторов`;
};

export const pluralConfirmations = (count: number, lang: AppLanguage): string => {
  if (lang === 'en') {
    return count === 1 ? '1 pending' : `${count} pending`;
  }
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return `${count} ожидает`;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return `${count} ожидают`;
  return `${count} ожидают`;
};

export const getWorkshopLoginLabel = (keep: boolean | undefined, lang: AppLanguage): string => {
  if (keep) return lang === 'ru' ? 'Войти без отписки' : 'Sign in, keep subscriptions';
  return lang === 'ru' ? 'Войти и отписаться от всего' : 'Sign in and unsubscribe from all';
};

export const getLoginStepLabel = (
  step: LoginStep,
  lang: AppLanguage,
  variant: 'vault' | 'pc' = 'vault',
  progress?: string,
): string => {
  const ru = lang === 'ru';
  switch (step) {
    case 'acquiring-token':
      return ru ? 'Авторизация…' : 'Signing in…';
    case 'waiting-guard':
      return ru ? 'Код Guard…' : 'Guard code…';
    case 'approving-guard':
      return ru ? 'Подтверждение…' : 'Approving…';
    case 'killing-steam':
      return ru ? 'Закрытие Steam…' : 'Closing Steam…';
    case 'writing-vdf':
      if (variant === 'pc') return ru ? 'Переключение…' : 'Switching…';
      return ru ? 'Запись сессии…' : 'Writing session…';
    case 'encrypting-token':
      return ru ? 'Шифрование…' : 'Encrypting…';
    case 'launching-steam':
      return ru ? 'Запуск Steam…' : 'Starting Steam…';
    case 'workshop':
      if (progress === 'bulk') return ru ? 'Отписка от всего…' : 'Unsubscribing…';
      if (progress === 'verify') return ru ? 'Проверка…' : 'Verifying…';
      return ru ? 'Поиск подписок…' : 'Loading items…';
    case 'done':
      return ru ? 'Готово' : 'Done';
  }
};

export const getCancelLoginLabel = (progress: LoginProgressEvent | null, lang: AppLanguage): string | null => {
  if (progress?.step === 'workshop') {
    if (progress.message === 'bulk' || progress.message === 'verify') return null;
    return lang === 'ru' ? 'Остановить отписку' : 'Stop unsubscribing';
  }
  return lang === 'ru' ? 'Отменить вход' : 'Cancel sign-in';
};

export const workshopResultMessage = ({ status, removed, remaining }: WorkshopResult, lang: AppLanguage): string => {
  const ru = lang === 'ru';
  const count = removed ? (ru ? ` (снято ${removed})` : ` (${removed} removed)`) : '';
  switch (status) {
    case 'skipped':
      return ru ? 'Подписки в Мастерской сохранены' : 'Workshop subscriptions kept';
    case 'done':
      if (!removed) return ru ? 'Нет подписок в Мастерской' : 'No Workshop subscriptions';
      return ru
        ? `В Мастерской сняты все подписки (${removed})`
        : `Unsubscribed from ${removed} Workshop ${removed === 1 ? 'item' : 'items'}`;
    case 'incomplete':
      if (remaining !== undefined) {
        return ru
          ? `Мастерская — снято ${removed}, осталось ${remaining}`
          : `Workshop — ${removed} removed, ${remaining} remaining`;
      }
      return (ru ? 'Не удалось завершить отписку в Мастерской' : 'Couldn’t remove all Workshop subscriptions') + count;
    case 'canceled':
      return (ru ? 'Отписка в Мастерской остановлена' : 'Stopped unsubscribing from Workshop items') + count;
    case 'no-session':
      return (ru ? 'Нет сессии Steam для отписки в Мастерской' : 'Workshop unavailable — no Steam session') + count;
    case 'rate-limited':
      return (ru ? 'Steam ограничил запросы к Мастерской' : 'Workshop rate limit reached') + count;
  }
};
