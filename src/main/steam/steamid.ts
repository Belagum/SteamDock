import { m } from '../i18n';

const STEAM64_BASE = 76561197960265728n;

export const isDecimalSteamId64 = (steamId64: string): boolean =>
  typeof steamId64 === 'string' && /^\d{17}$/.test(steamId64);

export const isValidSteamId32 = (steamId32: string): boolean =>
  typeof steamId32 === 'string' && /^[1-9]\d{0,9}$/.test(steamId32) && Number(steamId32) <= 4294967295;

export const invalidSteamAccountIdMessage = (): string =>
  m('Недопустимый идентификатор аккаунта Steam', 'Invalid Steam account ID');

export const steam64ToSteam32 = (steamId64: string): string => {
  const big = BigInt(steamId64);
  return (big - STEAM64_BASE).toString();
};
