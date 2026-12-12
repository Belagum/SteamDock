import assert from 'node:assert/strict';
import test from 'node:test';
import { applyCommittedPin, selectedRowIndex } from '../src/renderer/account-list-state';
import { getUnlinkedAccounts } from '../src/renderer/components/guard/unlinkedAccounts';
import { beginLatestRequest } from '../src/renderer/latest-request';
import { encodeCs2FriendCode, matchesCs2FriendCode } from '../src/shared/cs2-friend-code';
import { sortByPinnedOrder } from '../src/shared/account-order';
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
  pinKey: 'vault:vault', pinnedAt: null,
  id: 'vault', login: ' Example ', label: 'Vault label', steamId: null, authKind: 'password',
  tokenPlatform: null, hasGuard: false, guardCapabilities: null, note: 'note', createdAt: 0,
  lastLoginAt: null, lastCheck: null,
};
const pc: PcSteamAccountView = {
  pinKey: `steam:${steamId}`, pinnedAt: null,
  login: 'eXample', steamId, personaName: '', mostRecent: false, rememberPassword: true,
  hasSavedSession: true, lastUsedAt: null, vaultAccountId: null, lastCheck: null,
};

test('the unlinked Vault row inherits its unique PC SteamID for friend-code search and copy', () => {
  const rows = getUnlinkedAccounts([vault], [], [{ ...pc, pinnedAt: 123 }]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.id, vault.id);
  assert.equal(rows[0]?.vaultAccount, vault);
  assert.equal(encodeCs2FriendCode(rows[0]?.steamId), 'SLPBA-SJTN');
  assert.equal(matchesCs2FriendCode(rows[0]?.steamId, 'SLPBA-'), true);
  assert.equal(vault.steamId, null);
  assert.equal(rows[0]?.pinKey, vault.pinKey);
  assert.equal(rows[0]?.pinnedAt, null);
  assert.equal(getUnlinkedAccounts([], [], [{ ...pc, pinnedAt: 123 }])[0]?.pinnedAt, 123);
});

test('pinned ordering is newest first, stable for ties and unpinned rows, and leaves the input intact', () => {
  const items = [
    { id: 'a', pinnedAt: null }, { id: 'b', pinnedAt: 9 }, { id: 'c', pinnedAt: 9 },
    { id: 'd', pinnedAt: null }, { id: 'e', pinnedAt: 20 },
  ];
  assert.deepEqual(sortByPinnedOrder(items).map((item) => item.id), ['e', 'b', 'c', 'a', 'd']);
  assert.deepEqual(sortByPinnedOrder(items.filter((item) => item.id !== 'c')).map((item) => item.id), ['e', 'b', 'a', 'd']);
  assert.deepEqual(items.map((item) => item.id), ['a', 'b', 'c', 'd', 'e']);
});

test('selection follows identity on reorder and picks a neighboring row after removal', () => {
  assert.equal(selectedRowIndex(['third', 'first', 'second'], 'second', 1), 2);
  assert.equal(selectedRowIndex(['third', 'first'], 'second', 2), 1);
  assert.equal(selectedRowIndex(['first', 'second'], 'third', 0), 0);
  assert.equal(selectedRowIndex(['first', 'second'], null, 1), 0);
  assert.equal(selectedRowIndex([], 'second', 1), -1);
});

test('a pin commit invalidates previous snapshots and updates only matching aliases', () => {
  const sequence = { current: 0 };
  const isCurrent = beginLatestRequest(sequence);
  const alias = { ...vault, pinKey: pc.pinKey, id: 'alias' };
  const before = [vault, alias];
  const pin = { ok: true, pinKey: pc.pinKey, pinnedAt: 123 } as const;
  sequence.current++;
  let state = applyCommittedPin(before, pin);
  if (isCurrent()) state = before;
  assert.deepEqual(state.map((row) => row.pinnedAt), [null, 123]);
  assert.equal(applyCommittedPin([pc], pin)[0]?.pinnedAt, 123);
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

test('unlinked rows preserve order and duplicates while hiding PC links to any existing Vault ID', () => {
  const protectedVault = { ...vault, id: 'guarded', login: 'guarded', hasGuard: true };
  const linkedToVault = { ...pc, login: 'other', vaultAccountId: vault.id };
  const linkedToGuard = { ...pc, login: 'guarded', vaultAccountId: protectedVault.id };
  const danglingLink = { ...pc, login: 'orphan', vaultAccountId: 'deleted' };
  const duplicate = { ...danglingLink, personaName: 'Duplicate PC projection' };
  const unlinkedPc = { ...pc, login: 'unlinked', steamId: '76561197960287930' };
  const rows = getUnlinkedAccounts(
    [vault, { ...vault, label: 'Duplicate Vault projection' }, protectedVault],
    [],
    [linkedToVault, linkedToGuard, danglingLink, duplicate, unlinkedPc],
  );
  assert.deepEqual(rows.map((row) => row.vaultAccount ?? row.pcAccount), [
    vault, { ...vault, label: 'Duplicate Vault projection' }, danglingLink, duplicate, unlinkedPc,
  ]);
});
