import assert from 'node:assert/strict';
import test from 'node:test';
import { getUnlinkedAccounts } from '../src/renderer/components/guard/unlinkedAccounts';
import { beginLatestRequest } from '../src/renderer/latest-request';
import { encodeCs2FriendCode, matchesCs2FriendCode } from '../src/shared/cs2-friend-code';
import type { GuardEntryView, PcSteamAccountView, SteamAccountView } from '../src/shared/types';

test('the latest refresh keeps its snapshot when older refreshes resolve or reject afterward', async () => {
  const refreshSeq = { current: 0 };
  let state: { accounts: string[]; error: unknown } = { accounts: [], error: null };
  const start = () => {
    const isCurrent = beginLatestRequest(refreshSeq);
    let resolve!: (accounts: string[]) => void;
    let reject!: (error: Error) => void;
    const request = new Promise<string[]>((onResolve, onReject) => {
      resolve = onResolve;
      reject = onReject;
    });
    const done = request.then((accounts) => {
      if (isCurrent()) state = { accounts, error: null };
    }, (error) => {
      if (isCurrent()) state = { ...state, error };
    });
    return { resolve, reject, done };
  };

  const olderFailure = start();
  const olderSuccess = start();
  const latest = start();
  latest.resolve(['latest']);
  await latest.done;
  olderSuccess.resolve(['stale']);
  olderFailure.reject(new Error('stale failure'));
  await Promise.all([olderSuccess.done, olderFailure.done]);
  assert.deepEqual(state, { accounts: ['latest'], error: null });
});

const steamId = '76561199222784677';
const vault: SteamAccountView = {
  id: 'vault', login: ' Example ', label: 'Vault label', steamId: null, authKind: 'password',
  tokenPlatform: null, hasGuard: false, guardCapabilities: null, note: 'note', createdAt: 0,
  lastLoginAt: null, lastCheck: null,
};
const pc: PcSteamAccountView = {
  login: 'eXample', steamId, personaName: '', mostRecent: false, rememberPassword: true,
  hasSavedSession: true, lastUsedAt: null, vaultAccountId: null, lastCheck: null,
};

test('the unlinked Vault row inherits its unique PC SteamID for friend-code search and copy', () => {
  const rows = getUnlinkedAccounts([vault], [], [pc]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.id, vault.id);
  assert.equal(rows[0]?.vaultAccount, vault);
  assert.equal(encodeCs2FriendCode(rows[0]?.steamId), 'SLPBA-SJTN');
  assert.equal(matchesCs2FriendCode(rows[0]?.steamId, 'SLPBA-'), true);
  assert.equal(vault.steamId, null);
});

test('ambiguous and already claimed PC identities are excluded from unlinked Vault rows', () => {
  const otherPc = { ...pc, steamId: '76561197960287930' };
  const knownVault = { ...vault, id: 'other-vault', login: 'other', steamId };
  const guard = { id: 'guard', login: 'another', steamId: null, pcSteamId: steamId } as GuardEntryView;
  assert.equal(getUnlinkedAccounts([vault], [], [pc, otherPc])[0]?.steamId, null);
  assert.equal(getUnlinkedAccounts([vault, knownVault], [], [pc])[0]?.steamId, null);
  assert.equal(getUnlinkedAccounts([vault], [guard], [pc])[0]?.steamId, null);
  assert.equal(getUnlinkedAccounts([vault], [{ ...guard, steamId, pcSteamId: null }], [pc])[0]?.steamId, null);
});

test('unlinked PC rows stay visible when matching logins have distinct or ambiguous SteamIDs', () => {
  const otherPc = { ...pc, steamId: '76561197960287930' };
  const knownVault = { ...vault, steamId };
  const guard = { id: 'guard', login: vault.login, pcLogin: null, steamId, pcSteamId: null } as GuardEntryView;
  const visiblePcIds = (accounts: SteamAccountView[], entries: GuardEntryView[], rows = [pc, otherPc]) =>
    getUnlinkedAccounts(accounts, entries, rows).filter((row) => row.source === 'pc').map((row) => row.steamId);

  assert.deepEqual(visiblePcIds([knownVault], []), [otherPc.steamId]);
  assert.deepEqual(visiblePcIds([], [guard]), [otherPc.steamId]);
  assert.deepEqual(visiblePcIds([vault], []), [pc.steamId, otherPc.steamId]);
  assert.deepEqual(visiblePcIds([], [{ ...guard, steamId: null }]), []);
  assert.deepEqual(visiblePcIds([knownVault], [], [pc, { ...otherPc, vaultAccountId: 'deleted' }]), [otherPc.steamId]);
  assert.deepEqual(visiblePcIds([knownVault], [], [pc, { ...otherPc, vaultAccountId: vault.id }]), []);
});
