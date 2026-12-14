import type { AppLanguage, LoginStep } from '@shared/types';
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

export const getLoginStepLabel = (
  step: LoginStep,
  lang: AppLanguage,
  variant: 'vault' | 'pc' = 'vault',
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
    case 'done':
      return ru ? 'Готово' : 'Done';
  }
};
