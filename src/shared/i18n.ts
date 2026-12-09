import type { AppLanguage } from './types';

export const normalizeLanguage = (value: unknown): AppLanguage | null => {
  if (value === 'en' || value === 'ru') return value;
  return null;
};

/** Detects app language from a BCP-47 locale string (`ru*` -> `'ru'`, everything else -> `'en'`). */
export const detectLanguageFromLocale = (locale: string | null | undefined): AppLanguage => {
  const clean = (locale ?? '').trim().toLowerCase();
  if (clean === 'ru' || clean.startsWith('ru-') || clean.startsWith('ru_')) {
    return 'ru';
  }
  return 'en';
};

/** Maps CS2 `penalty_reason` + `cheating_penalty_level` to a localized label. */
export const describeCooldownReason = (
  lang: AppLanguage,
  reasonCode: number | null,
  cheatingPenaltyLevel: number,
): { label: string; isVacLive: boolean; isCalibration: boolean } => {
  const ru = lang === 'ru';
  if (cheatingPenaltyLevel > 0) {
    return {
      label: ru
        ? `VAC Live (ур. ${cheatingPenaltyLevel})`
        : `VAC Live (lvl ${cheatingPenaltyLevel})`,
      isVacLive: true,
      isCalibration: false,
    };
  }

  if (reasonCode === null) {
    return {
      label: ru ? 'Временный бан CS2' : 'CS2 temporary cooldown',
      isVacLive: false,
      isCalibration: false,
    };
  }

  switch (reasonCode) {
    case 0:
      return { label: ru ? 'Кик из матча' : 'Kicked from match', isVacLive: false, isCalibration: false };
    case 1:
      return { label: ru ? 'Тимкилл на старте раунда' : 'Teamkill at round start', isVacLive: false, isCalibration: false };
    case 2:
      return { label: ru ? 'Много тимкиллов' : 'Too many teamkills', isVacLive: false, isCalibration: false };
    case 3:
      return { label: ru ? 'Не переподключился к матчу' : 'Failed to reconnect', isVacLive: false, isCalibration: false };
    case 4:
      return { label: ru ? 'Покинул матч' : 'Abandoned match', isVacLive: false, isCalibration: false };
    case 5:
      return { label: ru ? 'Не подключился к матчу' : 'Failed to connect', isVacLive: false, isCalibration: false };
    case 6:
      return { label: ru ? 'Много урона тиммейтам' : 'Excessive team damage', isVacLive: false, isCalibration: false };
    case 7:
      return { label: ru ? 'Урон тиммейтам на старте' : 'Team damage at round start', isVacLive: false, isCalibration: false };
    case 8:
      return { label: ru ? 'Патруль (читы)' : 'Overwatch (cheating)', isVacLive: true, isCalibration: false };
    case 9:
      return { label: ru ? 'Патруль (поведение)' : 'Overwatch (griefing)', isVacLive: false, isCalibration: false };
    case 10:
      return { label: ru ? 'Калибровка звания' : 'Skill calibration', isVacLive: false, isCalibration: true };
    case 11:
      return { label: ru ? 'Частые кики' : 'Kicked too frequently', isVacLive: false, isCalibration: false };
    case 12:
      return { label: ru ? 'Много киков тиммейтов' : 'Too many vote kicks', isVacLive: false, isCalibration: false };
    case 13:
      return { label: ru ? 'Блокировка Untrusted' : 'Untrusted ban', isVacLive: true, isCalibration: false };
    case 14:
      return { label: ru ? 'Блокировка Untrusted / Патруль' : 'Untrusted / Overwatch ban', isVacLive: true, isCalibration: false };
    case 15:
      return { label: ru ? 'Осуждён за поведение' : 'Convicted for griefing', isVacLive: false, isCalibration: false };
    case 16:
      return { label: ru ? 'Нарушение GSLT-токена' : 'GSLT violation', isVacLive: false, isCalibration: false };
    case 17:
    case 18:
      return { label: ru ? 'Репорты за грифинг' : 'Griefing reports', isVacLive: false, isCalibration: false };
    case 19:
    case 20:
      return { label: ru ? 'VAC Live (нерегулярная игра)' : 'VAC Live (irregular gameplay)', isVacLive: true, isCalibration: false };
    case 21:
      return { label: ru ? 'VAC Live (пати с нарушителем)' : 'VAC Live (party member flagged)', isVacLive: true, isCalibration: false };
    default:
      return {
        label: ru ? `Временный бан (код #${reasonCode})` : `Temporary cooldown (code #${reasonCode})`,
        isVacLive: false,
        isCalibration: false,
      };
  }
};

const KNOWN_ERROR_PAIRS: readonly [string, string][] = [
  ['Проверка отменена', 'Check canceled'],
  ['Лимит запросов Steam — попробуйте позже', 'Steam rate limit — try again later'],
  ['Для проверки нужен токен или привязанный maFile', 'A token or linked maFile is required for checking'],
  ['Токен истёк или отозван', 'Token expired or revoked'],
  ['Сохранённый токен Steam невалиден', 'Saved Steam token is invalid'],
  ['Сохранённая сессия принадлежит другому аккаунту', 'Saved session belongs to another account'],
  ['Сохранённый секрет Steam Guard невалиден', 'Saved Steam Guard secret is invalid'],
  ['Для проверки нужен токен клиента Steam', 'Checking requires a Steam Client refresh token'],
  ['Steam отказал во входе', 'Steam denied sign-in'],
  ['Аккаунт Steam не найден', 'Steam account not found'],
  ['Неверный логин или пароль Steam', 'Invalid Steam login or password'],
  [
    'Не удалось извлечь токен из local.vdf — требуется повторный вход',
    'Could not extract token from local.vdf — sign in again',
  ],
  ['Нет сохранённой сессии Steam — требуется вход', 'No saved Steam session — sign in required'],
  ['Сессия Steam невалидна или истекла — требуется повторный вход', 'Steam session is invalid or expired — sign in again'],
  ['Таймаут подключения к Steam', 'Steam connection timed out'],
  ['Соединение со Steam разорвано', 'Disconnected from Steam'],
];

/** Translates known cached check error messages between RU and EN when switching languages. */
export const localizeCheckError = (
  lang: AppLanguage,
  message: string | undefined,
): string | undefined => {
  if (!message) return undefined;
  for (const [ru, en] of KNOWN_ERROR_PAIRS) {
    if (message === ru || message === en) {
      return lang === 'ru' ? ru : en;
    }
  }
  return message;
};

export const isCheckCanceledError = (message: string | undefined): boolean =>
  message === 'Проверка отменена' || message === 'Check canceled';
