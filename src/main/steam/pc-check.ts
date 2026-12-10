import { isCheckCanceledError } from '@shared/i18n';
import type { AccountCheckResult } from '@shared/types';
import { saveAccountCheck, savePcCheck } from '../store';
import { checkLocalPcSteamAccount, checkSteamAccount } from './checker';
import type { StoredSteamAccount } from './index';

const credentialFailures = new Set<AccountCheckResult['status']>([
  'needs_guard', 'token_expired', 'invalid_session', 'bad_credentials',
]);

export async function checkPcSteamAccount(
  target: Parameters<typeof checkLocalPcSteamAccount>[0],
  matched?: StoredSteamAccount,
  checkLocal = checkLocalPcSteamAccount,
  onVaultCheckSaved?: (accountId: string, saved: NonNullable<Awaited<ReturnType<typeof saveAccountCheck>>>) => void,
): Promise<AccountCheckResult> {
  const { steamId, customSteamPath, signal } = target;
  if (matched) {
    const result = await checkSteamAccount(matched, customSteamPath, signal);
    if (signal.aborted || isCheckCanceledError(result.error)) return result;
    const saved = await saveAccountCheck(matched, result);
    if (saved) onVaultCheckSaved?.(matched.id, saved);
    if (signal.aborted) return saved?.result ?? result;

    const wrongAccount = result.steamId !== steamId && (result.steamId !== null || result.status === 'ok');
    const retryLocal = target.hasSavedSession && credentialFailures.has(result.status);
    if (result.status === 'rate_limited' || (saved && !wrongAccount && !retryLocal)) {
      if (saved && result.steamId === steamId) return savePcCheck(steamId, result);
      return saved?.result ?? result;
    }
  }

  const result = await checkLocal(target);
  if (!signal.aborted && result.steamId === steamId) return savePcCheck(steamId, result);
  return result;
}
