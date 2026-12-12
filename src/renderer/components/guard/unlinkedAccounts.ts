import type { AccountPinKey, GuardEntryView, PcSteamAccountView, SteamAccountView } from '@shared/types';

export interface UnlinkedGuardAccount {
  id: string;
  source: 'vault' | 'pc';
  pinKey: AccountPinKey;
  pinnedAt: number | null;
  label: string;
  login: string;
  steamId: string | null;
  note: string;
  hasSavedSession: boolean;
  authKind: 'token' | 'password' | null;
  vaultAccount?: SteamAccountView;
  pcAccount?: PcSteamAccountView;
}

const normalizeLogin = (login: string) => login.trim().toLowerCase();

export const getUnlinkedAccounts = (
  accounts: SteamAccountView[],
  entries: GuardEntryView[],
  pcAccounts: PcSteamAccountView[],
): UnlinkedGuardAccount[] => {
  const out: UnlinkedGuardAccount[] = [];
  const accountIds = new Set(accounts.map((account) => account.id));
  const coveredSids = new Set(accounts.flatMap((a) => a.steamId ? [a.steamId] : []));
  const guardLoginsWithoutSteamId = new Set<string>();
  const pcByLogin = new Map<string, PcSteamAccountView | null>();

  for (const e of entries) {
    if (e.steamId) coveredSids.add(e.steamId);
    if (e.pcSteamId) coveredSids.add(e.pcSteamId);
    if (e.steamId === null && e.pcSteamId === null && e.login) {
      guardLoginsWithoutSteamId.add(normalizeLogin(e.login));
    }
  }

  for (const pc of pcAccounts) {
    const login = normalizeLogin(pc.login);
    if (login) pcByLogin.set(login, pcByLogin.has(login) ? null : pc);
  }

  for (const a of accounts) {
    if (a.hasGuard) continue;
    const match = a.steamId === null ? pcByLogin.get(normalizeLogin(a.login)) : null;
    const inheritedSteamId = match && !coveredSids.has(match.steamId) &&
      (!match.vaultAccountId || match.vaultAccountId === a.id) ? match.steamId : null;
    if (inheritedSteamId) coveredSids.add(inheritedSteamId);
    out.push({
      id: a.id,
      source: 'vault',
      pinKey: a.pinKey,
      pinnedAt: a.pinnedAt,
      label: a.label,
      login: a.login,
      steamId: a.steamId ?? inheritedSteamId,
      note: a.note,
      hasSavedSession: true,
      authKind: a.authKind,
      vaultAccount: a,
    });
  }

  for (const pc of pcAccounts) {
    if (
      (pc.vaultAccountId && accountIds.has(pc.vaultAccountId)) ||
      coveredSids.has(pc.steamId) ||
      guardLoginsWithoutSteamId.has(normalizeLogin(pc.login))
    ) {
      continue;
    }
    out.push({
      id: `pc:${pc.steamId}`,
      source: 'pc',
      pinKey: pc.pinKey,
      pinnedAt: pc.pinnedAt,
      label: pc.personaName || pc.login,
      login: pc.login,
      steamId: pc.steamId,
      note: '',
      hasSavedSession: pc.hasSavedSession,
      authKind: null,
      pcAccount: pc,
    });
  }

  return out;
};
