import type { AppLanguage } from '@shared/types';

let currentLanguage: AppLanguage = 'en';

export const getMainLanguage = (): AppLanguage => currentLanguage;

export const setMainLanguage = (lang: AppLanguage): void => {
  currentLanguage = lang;
};

export const m = (ru: string, en: string): string => (currentLanguage === 'ru' ? ru : en);
