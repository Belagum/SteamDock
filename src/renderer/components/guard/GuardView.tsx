import type {
  AuthorizedDeviceView,
  GuardEntryConfirmationsResult,
  GuardEntryView,
  GuardFetchError,
  PcSteamAccountView,
  PendingLoginApprovalView,
  PickedMafileItem,
  SteamAccountView,
  SteamConfirmationView,
  TwoFactorStatusView,
} from '@shared/types';
import {
  FileKey2,
  Inbox,
  KeyRound,
  Loader2,
  LogIn,
  Plus,
  RefreshCw,
  Shield,
  ShieldPlus,
  Upload,
} from 'lucide-react';
import { type RefObject, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useI18n } from '../../i18n';
import { GuardConfirmationDetailsModal } from './GuardConfirmationDetailsModal';
import { GuardConfirmationsPane } from './GuardConfirmationsPane';
import { GuardConnectSessionModal } from './GuardConnectSessionModal';
import { GuardDevicesPane } from './GuardDevicesPane';
import { GuardHeroCard } from './GuardHeroCard';
import { GuardImportModal } from './GuardImportModal';
import { GuardKeysPane } from './GuardKeysPane';
import { GuardLifecycleModal, type LifecycleModalMode } from './GuardLifecycleModal';
import { GuardPromoteModal } from './GuardPromoteModal';
import { GuardQrModal } from './GuardQrModal';
import {
  type GuardSelection,
  GuardSidebar,
  type UnlinkedGuardAccount,
} from './GuardSidebar';
import { guardAvatarStyleFor, guardInitialsFor } from './guardAvatar';
import type { GuardClockState } from './useGuardClock';

const withoutId = (ids: ReadonlySet<string>, id: string) => {
  const next = new Set(ids);
  next.delete(id);
  return next;
};

type DetailTab = 'confirmations' | 'devices' | 'keys';

interface GuardViewProps {
  accounts: SteamAccountView[];
  pcAccounts: PcSteamAccountView[];
  entries: GuardEntryView[];
  clock: GuardClockState;
  resultsMap: Record<string, GuardEntryConfirmationsResult>;
  skippedIds: ReadonlySet<string>;
  onFetchResult: (entryId: string) => Promise<GuardEntryConfirmationsResult | null>;
  onRemoveConfirmationLocal: (entryId: string, ids: string[]) => void;
  onRemoveLoginLocal: (entryId: string, clientId: string) => void;
  refreshingAll: { completed: number; total: number } | null;
  onRefreshAll: () => void;
  initialFocusEntryId: string | null;
  onConsumedFocus: () => void;
  importTriggerSeq: number;
  searchRef: RefObject<HTMLInputElement | null>;
  onReloadVault: () => Promise<void>;
  onLaunchAccount: (account: SteamAccountView) => void;
  onLaunchPcAccount: (account: PcSteamAccountView) => void;
  launchBusy: boolean;
  onToast: (kind: 'ok' | 'err', text: string) => void;
  appModalOpen: boolean;
  onModalStateChange: (open: boolean) => void;
}

export const GuardView = ({
  accounts,
  pcAccounts,
  entries,
  clock,
  resultsMap,
  skippedIds,
  onFetchResult,
  onRemoveConfirmationLocal,
  onRemoveLoginLocal,
  refreshingAll,
  onRefreshAll,
  initialFocusEntryId,
  onConsumedFocus,
  importTriggerSeq,
  searchRef,
  onReloadVault,
  onLaunchAccount,
  onLaunchPcAccount,
  launchBusy,
  onToast,
  appModalOpen,
  onModalStateChange,
}: GuardViewProps) => {
  const { l } = useI18n();
  const unlinkedAccounts = useMemo<UnlinkedGuardAccount[]>(() => {
    const out: UnlinkedGuardAccount[] = [];
    const coveredSids = new Set<string>();
    const coveredLogins = new Set<string>();

    for (const a of accounts) {
      if (a.steamId) coveredSids.add(a.steamId);
      if (a.login) coveredLogins.add(a.login.trim().toLowerCase());
      if (!a.hasGuard) {
        out.push({
          id: a.id,
          source: 'vault',
          label: a.label,
          login: a.login,
          steamId: a.steamId,
          note: a.note,
          hasSavedSession: true,
          authKind: a.authKind,
          vaultAccount: a,
        });
      }
    }

    for (const e of entries) {
      if (e.steamId) coveredSids.add(e.steamId);
      if (e.pcSteamId) coveredSids.add(e.pcSteamId);
      if (e.login) coveredLogins.add(e.login.trim().toLowerCase());
      if (e.pcLogin) coveredLogins.add(e.pcLogin.trim().toLowerCase());
    }

    for (const pc of pcAccounts) {
      const loginLower = pc.login.trim().toLowerCase();
      if (
        (pc.vaultAccountId && accounts.some((a) => a.id === pc.vaultAccountId)) ||
        coveredSids.has(pc.steamId) ||
        (loginLower && coveredLogins.has(loginLower))
      ) {
        continue;
      }
      out.push({
        id: `pc:${pc.steamId}`,
        source: 'pc',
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
  }, [accounts, entries, pcAccounts]);

  const [selection, setSelection] = useState<GuardSelection>(() =>
    entries.length > 0
      ? { kind: 'entry', id: entries[0]!.id }
      : unlinkedAccounts.length > 0
        ? { kind: 'unlinked', accountId: unlinkedAccounts[0]!.id }
        : { kind: 'inbox' },
  );
  const selectionGenRef = useRef(0);
  const [detailTab, setDetailTab] = useState<DetailTab>('confirmations');
  const [unlinkedTab, setUnlinkedTab] = useState<'setup' | 'devices'>('setup');
  const [search, setSearch] = useState('');

  const [refreshingIds, setRefreshingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());
  const busyKeysRef = useRef(new Set<string>());
  const [batchBusy, setBatchBusy] = useState(false);
  const batchBusyRef = useRef(false);

  const updateBusyKeys = (keys: string[], reserve: boolean) => {
    for (const key of keys) {
      if (reserve) busyKeysRef.current.add(key);
      else busyKeysRef.current.delete(key);
    }
    setBusyKeys(new Set(busyKeysRef.current));
  };

  const [devicesMap, setDevicesMap] = useState<Record<string, AuthorizedDeviceView[]>>({});
  const [devicesErrMap, setDevicesErrMap] = useState<Record<string, GuardFetchError | null>>({});
  const [devicesLoadingIds, setDevicesLoadingIds] = useState<ReadonlySet<string>>(() => new Set());
  const devicesGenRef = useRef(new Map<string, number>());
  const [revokingKeys, setRevokingKeys] = useState<ReadonlySet<string>>(() => new Set());
  const revokingKeysRef = useRef(new Set<string>());

  const [statusMap, setStatusMap] = useState<Record<string, TwoFactorStatusView>>({});
  const [statusErrMap, setStatusErrMap] = useState<Record<string, GuardFetchError | null>>({});
  const [statusLoadingIds, setStatusLoadingIds] = useState<ReadonlySet<string>>(() => new Set());
  const statusGenRef = useRef(new Map<string, number>());

  const [detailsItem, setDetailsItem] = useState<SteamConfirmationView | null>(null);
  const [importModal, setImportModal] = useState<{
    open: boolean;
    tab?: 'files' | 'paste';
    targetId?: string | null;
    targetLabel?: string | null;
    targetLogin?: string | null;
    targetSteamId?: string | null;
    initialFiles?: PickedMafileItem[];
  }>({ open: false });
  const [qrEntry, setQrEntry] = useState<GuardEntryView | null>(null);
  const [connectTarget, setConnectTarget] = useState<{
    id: string;
    label: string;
    login: string;
    hasGuardSecret: boolean;
    hasSavedPassword: boolean;
  } | null>(null);
  const [lifecycleModal, setLifecycleModal] = useState<{
    mode: LifecycleModalMode;
    entryId: string;
    entryLabel: string;
    hasStoredRcode: boolean;
  } | null>(null);
  const [promoteEntry, setPromoteEntry] = useState<GuardEntryView | null>(null);

  const [viewDragging, setViewDragging] = useState(false);
  const dragDepthRef = useRef(0);
  const lastImportSeqRef = useRef(importTriggerSeq);

  const anyModalOpen =
    detailsItem !== null ||
    importModal.open ||
    qrEntry !== null ||
    connectTarget !== null ||
    lifecycleModal !== null ||
    promoteEntry !== null;

  const modalOpenRef = useRef(false);
  useLayoutEffect(() => {
    modalOpenRef.current = anyModalOpen || appModalOpen;
  }, [anyModalOpen, appModalOpen]);

  useLayoutEffect(() => {
    onModalStateChange(anyModalOpen);
    return () => onModalStateChange(false);
  }, [anyModalOpen, onModalStateChange]);

  useEffect(() => {
    if (importTriggerSeq !== lastImportSeqRef.current) {
      lastImportSeqRef.current = importTriggerSeq;
      setImportModal({ open: true, tab: 'files' });
    }
  }, [importTriggerSeq]);

  // Focus specific entry when jumped to from Tokens tab
  useEffect(() => {
    if (!initialFocusEntryId) return;
    selectionGenRef.current++;
    if (entries.some((e) => e.id === initialFocusEntryId)) {
      setSelection({ kind: 'entry', id: initialFocusEntryId });
      setDetailTab('confirmations');
    } else if (unlinkedAccounts.some((a) => a.id === initialFocusEntryId)) {
      setSelection({ kind: 'unlinked', accountId: initialFocusEntryId });
      setUnlinkedTab('setup');
    }
    onConsumedFocus();
  }, [initialFocusEntryId, entries, unlinkedAccounts, onConsumedFocus]);

  // Keep selection valid after deletions / imports / promotions
  useEffect(() => {
    if (selection.kind === 'entry' && !entries.some((e) => e.id === selection.id)) {
      if (unlinkedAccounts.some((a) => a.id === selection.id)) {
        setSelection({ kind: 'unlinked', accountId: selection.id });
      } else if (entries.length > 0) {
        setSelection({ kind: 'entry', id: entries[0]!.id });
      } else if (unlinkedAccounts.length > 0) {
        setSelection({ kind: 'unlinked', accountId: unlinkedAccounts[0]!.id });
      } else {
        setSelection({ kind: 'inbox' });
      }
    } else if (
      selection.kind === 'unlinked' &&
      !unlinkedAccounts.some((a) => a.id === selection.accountId)
    ) {
      if (entries.some((e) => e.id === selection.accountId)) {
        setSelection({ kind: 'entry', id: selection.accountId });
      } else if (entries.length > 0) {
        setSelection({ kind: 'entry', id: entries[0]!.id });
      } else if (unlinkedAccounts.length > 0) {
        setSelection({ kind: 'unlinked', accountId: unlinkedAccounts[0]!.id });
      }
    } else if (selection.kind === 'inbox' && entries.length === 0 && unlinkedAccounts.length > 0) {
      setSelection({ kind: 'unlinked', accountId: unlinkedAccounts[0]!.id });
    }
  }, [entries, unlinkedAccounts, selection]);

  const selectedEntry = useMemo(
    () => (selection.kind === 'entry' ? entries.find((e) => e.id === selection.id) ?? null : null),
    [selection, entries],
  );
  const selectedUnlinked = useMemo(
    () =>
      selection.kind === 'unlinked'
        ? unlinkedAccounts.find((a) => a.id === selection.accountId) ?? null
        : null,
    [selection, unlinkedAccounts],
  );

  const pendingCounts = useMemo(() => {
    const out: Record<string, number> = {};
    for (const e of entries) {
      const r = resultsMap[e.id];
      if (!r) continue;
      const total = r.confirmations.length + r.loginApprovals.length;
      if (total > 0) out[e.id] = total;
    }
    return out;
  }, [entries, resultsMap]);

  const totalPendingCount = useMemo(
    () => Object.values(pendingCounts).reduce((a, b) => a + b, 0),
    [pendingCounts],
  );

  const inboxAggregated = useMemo(() => {
    const confs: SteamConfirmationView[] = [];
    const logins: PendingLoginApprovalView[] = [];
    let latestFetch: number | null = null;
    let failed = 0;
    let skipped = 0;
    for (const e of entries) {
      if (skippedIds.has(e.id)) skipped++;
      const r = resultsMap[e.id];
      if (!r) continue;
      if (r.confirmationsError || r.loginApprovalsError) failed++;
      if (latestFetch === null || r.fetchedAt > latestFetch) latestFetch = r.fetchedAt;
      confs.push(...r.confirmations);
      logins.push(...r.loginApprovals);
    }
    confs.sort((a, b) => b.creationTime - a.creationTime);
    return { confs, logins, latestFetch, failed, skipped };
  }, [entries, resultsMap, skippedIds]);

  const inboxWarningParts = [
    inboxAggregated.failed > 0
      ? l(`Аккаунтов с ошибками: ${inboxAggregated.failed}`, `Accounts with errors: ${inboxAggregated.failed}`)
      : null,
    inboxAggregated.skipped > 0
      ? l(`Пропущено: ${inboxAggregated.skipped}`, `Skipped: ${inboxAggregated.skipped}`)
      : null,
  ].filter(Boolean);
  const inboxWarning = inboxWarningParts.length ? inboxWarningParts.join(' · ') : null;

  const fetchOneConfirmations = useCallback(
    async (entryId: string, silent = false) => {
      setRefreshingIds((prev) => new Set(prev).add(entryId));
      try {
        const res = await onFetchResult(entryId);
        if (!silent && res?.confirmationsError?.code === 'RATE_LIMITED') {
          onToast('err', res.confirmationsError.message);
        }
      } catch (err) {
        if (!silent) {
          onToast('err', err instanceof Error ? err.message : String(err));
        }
      } finally {
        setRefreshingIds((prev) => {
          const next = new Set(prev);
          next.delete(entryId);
          return next;
        });
      }
    },
    [onToast, onFetchResult],
  );

  const fetchDevices = useCallback(async (targetId: string) => {
    const generations = devicesGenRef.current;
    const generation = (generations.get(targetId) ?? 0) + 1;
    generations.set(targetId, generation);
    setDevicesLoadingIds((prev) => new Set(prev).add(targetId));
    setDevicesErrMap((prev) => ({ ...prev, [targetId]: null }));
    try {
      const res = await window.steamDock.guard.devices(targetId);
      if (generations.get(targetId) !== generation) return;
      if (res.ok) {
        const generations = devicesGenRef.current;
        generations.set(targetId, (generations.get(targetId) ?? 0) + 1);
        setDevicesLoadingIds((prev) => withoutId(prev, targetId));
        setDevicesErrMap((prev) => ({ ...prev, [targetId]: null }));
        setDevicesMap((prev) => ({ ...prev, [targetId]: res.devices }));
      } else {
        setDevicesErrMap((prev) => ({ ...prev, [targetId]: res.error }));
      }
    } catch (err) {
      if (generations.get(targetId) !== generation) return;
      setDevicesErrMap((prev) => ({
        ...prev,
        [targetId]: { code: 'STEAM_ERROR', message: err instanceof Error ? err.message : String(err) },
      }));
    } finally {
      if (generations.get(targetId) === generation) {
        setDevicesLoadingIds((prev) => withoutId(prev, targetId));
      }
    }
  }, []);

  const fetchStatus = useCallback(async (targetId: string) => {
    const generations = statusGenRef.current;
    const generation = (generations.get(targetId) ?? 0) + 1;
    generations.set(targetId, generation);
    setStatusLoadingIds((prev) => new Set(prev).add(targetId));
    setStatusErrMap((prev) => ({ ...prev, [targetId]: null }));
    try {
      const res = await window.steamDock.guard.status(targetId);
      if (generations.get(targetId) !== generation) return;
      if (res.ok) {
        setStatusMap((prev) => ({ ...prev, [targetId]: res.status }));
      } else {
        setStatusErrMap((prev) => ({ ...prev, [targetId]: res.error }));
      }
    } catch (err) {
      if (generations.get(targetId) !== generation) return;
      setStatusErrMap((prev) => ({
        ...prev,
        [targetId]: { code: 'STEAM_ERROR', message: err instanceof Error ? err.message : String(err) },
      }));
    } finally {
      if (generations.get(targetId) === generation) {
        setStatusLoadingIds((prev) => withoutId(prev, targetId));
      }
    }
  }, []);

  const removeHandledConfirmations = (entryId: string, ids: string[]) => {
    onRemoveConfirmationLocal(entryId, ids);
    setDetailsItem((current) =>
      current?.entryId === entryId && ids.includes(current.id) ? null : current,
    );
  };

  const handleRespondConfirmation = async (
    item: SteamConfirmationView,
    op: 'allow' | 'cancel',
  ) => {
    const key = `${item.entryId}:${item.id}`;
    if (busyKeys.has(key) || busyKeysRef.current.has(key)) return;
    updateBusyKeys([key], true);
    try {
      const res = await window.steamDock.guard.respondConfirmation({
        entryId: item.entryId,
        id: item.id,
        nonce: item.nonce,
        op,
      });
      if (res.ok) {
        removeHandledConfirmations(item.entryId, [item.id]);
        onToast(
          'ok',
          op === 'allow'
            ? l(`Подтверждено: ${item.headline}`, `Confirmed: ${item.headline}`)
            : l(`Отклонено: ${item.headline}`, `Canceled: ${item.headline}`),
        );
      } else {
        onToast('err', res.error);
      }
    } catch (err) {
      onToast('err', err instanceof Error ? err.message : String(err));
    } finally {
      updateBusyKeys([key], false);
    }
  };

  const handleRespondBatch = async (
    items: SteamConfirmationView[],
    op: 'allow' | 'cancel',
  ) => {
    if (batchBusy || batchBusyRef.current) return;
    const keys = new Set<string>();
    const availableItems = items.filter((item) => {
      if (item.kind !== 'trade' && item.kind !== 'market') return false;
      const key = `${item.entryId}:${item.id}`;
      if (busyKeys.has(key) || busyKeysRef.current.has(key) || keys.has(key)) return false;
      keys.add(key);
      return true;
    });
    if (availableItems.length === 0) return;
    const reservedKeys = [...keys];
    batchBusyRef.current = true;
    updateBusyKeys(reservedKeys, true);
    setBatchBusy(true);
    try {
      // Group by entryId so cross-account selection in Inbox works cleanly!
      const grouped = new Map<string, SteamConfirmationView[]>();
      for (const item of availableItems) {
        const bucket = grouped.get(item.entryId) ?? [];
        bucket.push(item);
        grouped.set(item.entryId, bucket);
      }

      let totalDone = 0;
      let firstError: string | null = null;
      for (const [entryId, bucket] of grouped.entries()) {
        const res = await window.steamDock.guard.respondConfirmationsBatch({
          entryId,
          items: bucket.map((b) => ({ id: b.id, nonce: b.nonce })),
          op,
        });
        totalDone += res.processed;
        if (res.processed > 0) {
          removeHandledConfirmations(entryId, bucket.slice(0, res.processed).map((item) => item.id));
        }
        if (!res.ok) firstError ??= res.error;
      }

      if (firstError) {
        onToast(
          'err',
          totalDone > 0
            ? l(`Обработано ${totalDone}, ошибка: ${firstError}`, `Processed ${totalDone}, error: ${firstError}`)
            : firstError,
        );
      } else {
        onToast(
          'ok',
          op === 'allow'
            ? l(`Подтверждено: ${totalDone}`, `Accepted: ${totalDone}`)
            : l(`Отклонено: ${totalDone}`, `Canceled: ${totalDone}`),
        );
      }
    } catch (err) {
      onToast('err', err instanceof Error ? err.message : String(err));
    } finally {
      updateBusyKeys(reservedKeys, false);
      batchBusyRef.current = false;
      setBatchBusy(false);
    }
  };

  const handleRespondLogin = async (
    req: PendingLoginApprovalView,
    approve: boolean,
    persist: boolean,
  ) => {
    const key = `login:${req.entryId}:${req.clientId}`;
    if (busyKeys.has(key) || busyKeysRef.current.has(key)) return;
    updateBusyKeys([key], true);
    try {
      const res = await window.steamDock.guard.respondLoginApproval({
        entryId: req.entryId,
        clientId: req.clientId,
        version: req.version,
        approve,
        persist,
      });
      if (res.ok) {
        onRemoveLoginLocal(req.entryId, req.clientId);
        onToast(
          'ok',
          approve
            ? l(`Вход разрешён (${req.deviceFriendlyName})`, `Sign-in approved (${req.deviceFriendlyName})`)
            : l(`Вход отклонён (${req.deviceFriendlyName})`, `Sign-in denied (${req.deviceFriendlyName})`),
        );
      } else {
        onToast('err', res.error);
      }
    } catch (err) {
      onToast('err', err instanceof Error ? err.message : String(err));
    } finally {
      updateBusyKeys([key], false);
    }
  };

  const handleRevokeDevice = async (
    targetId: string,
    device: AuthorizedDeviceView,
    action: 'logout' | 'permanent',
  ) => {
    const key = `${targetId}:${device.tokenId}`;
    if (revokingKeysRef.current.has(key)) return;
    revokingKeysRef.current.add(key);
    setRevokingKeys(new Set(revokingKeysRef.current));
    try {
      const res = await window.steamDock.guard.revokeDevice(targetId, device.tokenId, action, device.isCurrent);
      if (res.ok) {
        setDevicesMap((prev) => ({
          ...prev,
          [targetId]: (prev[targetId] ?? []).filter((d) => d.tokenId !== device.tokenId),
        }));
        if (device.isCurrent) await onReloadVault();
        onToast('ok', l(`Сессия отозвана: ${device.description}`, `Revoked: ${device.description}`));
      } else {
        onToast('err', res.error);
      }
    } catch (err) {
      onToast('err', err instanceof Error ? err.message : String(err));
    } finally {
      revokingKeysRef.current.delete(key);
      setRevokingKeys(new Set(revokingKeysRef.current));
    }
  };

  const handleSyncTime = async () => {
    try {
      const res = await clock.syncTime();
      if (res.ok) {
        const fmt = res.offsetSec === 0 ? '±0s' : `${res.offsetSec > 0 ? '+' : ''}${res.offsetSec}s`;
        onToast('ok', l(`Время синхронизировано со Steam (${fmt})`, `Synced with Steam clock (${fmt})`));
      } else {
        onToast(
          'err',
          l('Не удалось синхронизировать время Steam', 'Could not sync Steam time') +
            (res.error ? `: ${res.error}` : ''),
        );
      }
    } catch (err) {
      onToast('err', err instanceof Error ? err.message : String(err));
    }
  };

  const handleViewDrop = async (e: React.DragEvent) => {
    e.preventDefault();
    dragDepthRef.current = 0;
    setViewDragging(false);
    if (anyModalOpen) return;
    const dropped = [...(e.dataTransfer.files ?? [])].filter(
      (f) => f.size <= 512 * 1024 && !f.type.startsWith('image/'),
    );
    if (dropped.length === 0) return;

    try {
      const loaded: PickedMafileItem[] = [];
      for (const f of dropped) {
        const content = await f.text().catch(() => '');
        const preview = await window.steamDock.guard.preview(content);
        loaded.push({ name: f.name, content, preview });
      }
      if (!modalOpenRef.current) setImportModal({ open: true, tab: 'files', initialFiles: loaded });
    } catch (err) {
      onToast('err', err instanceof Error ? err.message : String(err));
    }
  };

  const openConnectForEntry = (entry: GuardEntryView) => {
    setConnectTarget({
      id: entry.id,
      label: entry.label,
      login: entry.login,
      hasGuardSecret: entry.capabilities.hasTotp,
      hasSavedPassword: entry.authKind === 'password',
    });
  };

  const openConnectForUnlinked = (acc: UnlinkedGuardAccount) => {
    setConnectTarget({
      id: acc.id,
      label: acc.label,
      login: acc.login,
      hasGuardSecret: false,
      hasSavedPassword: acc.authKind === 'password',
    });
  };

  const completelyEmpty = entries.length === 0 && unlinkedAccounts.length === 0;

  const revokingIdsFor = (targetId: string) => {
    const prefix = `${targetId}:`;
    return new Set([...revokingKeys].filter((key) => key.startsWith(prefix)).map((key) => key.slice(prefix.length)));
  };

  const workspace = (
    <div
      className="guard-workspace"
      onDragEnter={(e) => {
        if (anyModalOpen || !e.dataTransfer.types.includes('Files')) return;
        dragDepthRef.current++;
        setViewDragging(true);
      }}
      onDragOver={(e) => {
        if (anyModalOpen || !e.dataTransfer.types.includes('Files')) return;
        e.preventDefault();
      }}
      onDragLeave={() => {
        if (dragDepthRef.current > 0) dragDepthRef.current--;
        if (dragDepthRef.current === 0) setViewDragging(false);
      }}
      onDrop={(e) => void handleViewDrop(e)}
    >
      {viewDragging && (
        <div className="guard-drag-overlay" aria-hidden="true">
          <div className="guard-drag-box">
            <Upload size={26} />
            <strong>{l('Отпустите файлы .maFile для импорта', 'Drop .maFile files to import')}</strong>
            <span>
              {l(
                'Совпадающие аккаунты привяжутся автоматически',
                'Matching accounts will link automatically',
              )}
            </span>
          </div>
        </div>
      )}

      {completelyEmpty ? (
        <div className="empty-state" style={{ flex: 1 }}>
          <div className="empty-emblem" aria-hidden="true">
            <Shield size={20} />
          </div>
          <h1 className="empty-title">
            {l('Мобильный аутентификатор Steam Guard', 'Steam Guard mobile authenticator')}
          </h1>
          <p className="empty-desc">
            {l(
              'Импортируйте .maFile для живых кодов 2FA, подтверждений трейдов и маркета, QR и push-входов и управления устройствами. Можно перетащить файлы прямо в это окно.',
              'Import .maFile files for live 2FA codes, trade & market confirmations, QR & push sign-ins, and device management. Drag files straight into this window.',
            )}
          </p>
          <div className="empty-grid" style={{ gridTemplateColumns: 'repeat(2, minmax(0, 1fr))', maxWidth: 460 }}>
            <button
              type="button"
              className="empty-action-card accent"
              onClick={() => setImportModal({ open: true, tab: 'files' })}
            >
              <span className="empty-action-icon">
                <FileKey2 size={15} />
              </span>
              <span className="empty-action-title">{l('Импорт .maFile', 'Import .maFile')}</span>
              <span className="empty-action-sub">
                {l('Один или сразу пачка файлов из SDA / ASF', 'Single or bulk files from SDA / ASF')}
              </span>
            </button>

            <button
              type="button"
              className="empty-action-card"
              onClick={() => setImportModal({ open: true, tab: 'paste' })}
            >
              <span className="empty-action-icon">
                <KeyRound size={15} />
              </span>
              <span className="empty-action-title">{l('Вставить секрет', 'Paste secret')}</span>
              <span className="empty-action-sub">
                {l('JSON, shared_secret или otpauth:// URI', 'JSON, shared_secret, or otpauth:// URI')}
              </span>
            </button>
          </div>
        </div>
      ) : (
        <>
          <GuardSidebar
            entries={entries}
            unlinkedAccounts={unlinkedAccounts}
            selection={selection}
            onSelect={(next) => {
              selectionGenRef.current++;
              setSelection(next);
              if (next.kind === 'entry') setDetailTab('confirmations');
            }}
            codes={clock.codes}
            remainingSeconds={clock.remainingSeconds}
            pendingCounts={pendingCounts}
            totalPendingCount={totalPendingCount}
            refreshingIds={refreshingIds}
            search={search}
            onSearchChange={setSearch}
            searchRef={searchRef}
            onCopyCode={(entry, code) => {
              if (clock.getCurrentCode(entry.id) !== code) return false;
              void window.steamDock.copyText(code);
              onToast('ok', l(`${entry.label}: код скопирован (${code})`, `${entry.label}: copied (${code})`));
              return true;
            }}
          />

          <div className="guard-detail">
            {selection.kind === 'inbox' ? (
              <>
                <div className="guard-inbox-header">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                    <div className="guard-inbox-emblem">
                      <Inbox size={16} />
                    </div>
                    <div>
                      <h2 className="guard-hero-name">{l('Входящие подтверждения', 'Pending inbox')}</h2>
                      <div className="guard-hero-sub">
                        {l(
                          `Общая очередь по ${entries.length} аутентификаторам`,
                          `Unified queue across ${entries.length} authenticators`,
                        )}
                      </div>
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-secondary guard-btn-sm"
                    disabled={refreshingAll !== null}
                    onClick={onRefreshAll}
                  >
                    {refreshingAll ? (
                      <Loader2 size={12.5} className="spin" />
                    ) : (
                      <RefreshCw size={12.5} />
                    )}
                    <span>
                      {refreshingAll
                        ? `${refreshingAll.completed}/${refreshingAll.total}`
                        : l('Обновить все', 'Refresh all')}
                    </span>
                  </button>
                </div>

                <div className="guard-detail-scroll">
                  <GuardConfirmationsPane
                    mode="inbox"
                    confirmations={inboxAggregated.confs}
                    loginApprovals={inboxAggregated.logins}
                    confirmationsError={null}
                    loginApprovalsError={null}
                    inboxWarning={inboxWarning}
                    loading={refreshingAll !== null}
                    fetchedAt={inboxAggregated.latestFetch}
                    busyKeys={busyKeys}
                    batchBusy={batchBusy}
                    onRefresh={onRefreshAll}
                    onInspectDetails={setDetailsItem}
                    onRespondConfirmation={(item, op) => void handleRespondConfirmation(item, op)}
                    onRespondBatch={(items, op) => void handleRespondBatch(items, op)}
                    onRespondLogin={(req, ok, p) => void handleRespondLogin(req, ok, p)}
                    onJumpToEntry={(id) => {
                      selectionGenRef.current++;
                      setSelection({ kind: 'entry', id });
                      setDetailTab('confirmations');
                    }}
                  />
                </div>
              </>
            ) : selectedEntry ? (
              (() => {
                const entryResult = resultsMap[selectedEntry.id] ?? null;
                const entryPending =
                  (entryResult?.confirmations.length ?? 0) +
                  (entryResult?.loginApprovals.length ?? 0);
                const linkedAcc = selectedEntry.accountId
                  ? accounts.find((a) => a.id === selectedEntry.accountId)
                  : undefined;
                const linkedPcAcc = !linkedAcc && selectedEntry.onPc
                  ? pcAccounts.find(
                      (p) =>
                        (selectedEntry.pcSteamId && p.steamId === selectedEntry.pcSteamId) ||
                        (selectedEntry.steamId && p.steamId === selectedEntry.steamId) ||
                        (selectedEntry.pcLogin &&
                          p.login.toLowerCase() === selectedEntry.pcLogin.toLowerCase()),
                    )
                  : undefined;
                const tabIndex =
                  detailTab === 'confirmations' ? 0 : detailTab === 'devices' ? 1 : 2;
                const isRefreshingThis = refreshingIds.has(selectedEntry.id);

                return (
                  <>
                    <GuardHeroCard
                      entry={selectedEntry}
                      code={clock.codes[selectedEntry.id] ?? null}
                      remainingSeconds={clock.remainingSeconds}
                      timeOffsetSec={clock.timeOffsetSec}
                      timeSyncedAt={clock.timeSyncedAt}
                      syncingTime={clock.syncingTime}
                      onSyncTime={() => void handleSyncTime()}
                      onCopyCode={(code) => {
                        if (clock.getCurrentCode(selectedEntry.id) !== code) return false;
                        void window.steamDock.copyText(code);
                        onToast('ok', l(`Код скопирован: ${code}`, `Copied code: ${code}`));
                        return true;
                      }}
                      onOpenQr={() => setQrEntry(selectedEntry)}
                      onOpenConnectSession={() => openConnectForEntry(selectedEntry)}
                      onOpenPromote={() => setPromoteEntry(selectedEntry)}
                      onOpenFinalize={() =>
                        setLifecycleModal({
                          mode: 'finalize',
                          entryId: selectedEntry.id,
                          entryLabel: selectedEntry.label,
                          hasStoredRcode: selectedEntry.capabilities.hasRevocationCode,
                        })
                      }
                      onLaunchSteam={
                        linkedAcc
                          ? () => onLaunchAccount(linkedAcc)
                          : linkedPcAcc
                            ? () => onLaunchPcAccount(linkedPcAcc)
                            : undefined
                      }
                      launchDisabled={launchBusy}
                    />

                    <div className="guard-subtabs-bar">
                      <div className="segment-group guard-subtabs" role="tablist">
                        <span
                          className="segment-thumb"
                          style={{ transform: `translateX(${tabIndex * 100}%)` }}
                          aria-hidden="true"
                        />
                        <button
                          type="button"
                          role="tab"
                          aria-selected={detailTab === 'confirmations'}
                          className={`segment-btn ${detailTab === 'confirmations' ? 'active' : ''}`}
                          onClick={() => setDetailTab('confirmations')}
                        >
                          <span>{l('Подтверждения', 'Confirmations')}</span>
                          {entryPending > 0 && (
                            <span className="guard-tab-count">{entryPending}</span>
                          )}
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={detailTab === 'devices'}
                          className={`segment-btn ${detailTab === 'devices' ? 'active' : ''}`}
                          onClick={() => {
                            setDetailTab('devices');
                            if (!devicesMap[selectedEntry.id] && !devicesLoadingIds.has(selectedEntry.id)) {
                              void fetchDevices(selectedEntry.id);
                            }
                          }}
                        >
                          {l('Устройства', 'Devices')}
                        </button>
                        <button
                          type="button"
                          role="tab"
                          aria-selected={detailTab === 'keys'}
                          className={`segment-btn ${detailTab === 'keys' ? 'active' : ''}`}
                          onClick={() => setDetailTab('keys')}
                        >
                          {l('Ключи и статус', 'Keys & status')}
                        </button>
                      </div>

                      {detailTab === 'confirmations' && (
                        <button
                          type="button"
                          className="btn btn-secondary guard-btn-sm"
                          disabled={isRefreshingThis || selectedEntry.capabilities.pendingFinalize}
                          onClick={() => void fetchOneConfirmations(selectedEntry.id)}
                        >
                          <RefreshCw size={12} className={isRefreshingThis ? 'spin' : ''} />
                          <span>{l('Обновить', 'Refresh')}</span>
                        </button>
                      )}
                      {detailTab === 'devices' && (
                        <button
                          type="button"
                          className="btn btn-secondary guard-btn-sm"
                          disabled={devicesLoadingIds.has(selectedEntry.id)}
                          onClick={() => void fetchDevices(selectedEntry.id)}
                        >
                          <RefreshCw
                            size={12}
                            className={devicesLoadingIds.has(selectedEntry.id) ? 'spin' : ''}
                          />
                          <span>{l('Обновить', 'Refresh')}</span>
                        </button>
                      )}
                    </div>

                    <div className="guard-detail-scroll">
                      {detailTab === 'confirmations' ? (
                        <GuardConfirmationsPane
                          key={selectedEntry.id}
                          mode="single"
                          confirmations={entryResult?.confirmations ?? []}
                          loginApprovals={entryResult?.loginApprovals ?? []}
                          confirmationsError={entryResult?.confirmationsError ?? null}
                          loginApprovalsError={entryResult?.loginApprovalsError ?? null}
                          loading={isRefreshingThis}
                          fetchedAt={entryResult?.fetchedAt ?? null}
                          busyKeys={busyKeys}
                          batchBusy={batchBusy}
                          onRefresh={() => void fetchOneConfirmations(selectedEntry.id)}
                          onInspectDetails={setDetailsItem}
                          onRespondConfirmation={(item, op) =>
                            void handleRespondConfirmation(item, op)
                          }
                          onRespondBatch={(items, op) => void handleRespondBatch(items, op)}
                          onRespondLogin={(req, ok, p) => void handleRespondLogin(req, ok, p)}
                          onConnectMobileSession={() => openConnectForEntry(selectedEntry)}
                          onReplaceMafile={() =>
                            setImportModal({
                              open: true,
                              tab: 'files',
                              targetId: selectedEntry.id,
                              targetLabel: selectedEntry.label,
                            })
                          }
                        />
                      ) : detailTab === 'devices' ? (
                        <GuardDevicesPane
                          key={selectedEntry.id}
                          devices={devicesMap[selectedEntry.id] ?? null}
                          loading={devicesLoadingIds.has(selectedEntry.id)}
                          error={devicesErrMap[selectedEntry.id] ?? null}
                          revokingIds={revokingIdsFor(selectedEntry.id)}
                          onRefresh={() => void fetchDevices(selectedEntry.id)}
                          onRevoke={(dev, act) =>
                            void handleRevokeDevice(selectedEntry.id, dev, act)
                          }
                          onConnectSession={() => openConnectForEntry(selectedEntry)}
                        />
                      ) : (
                        <GuardKeysPane
                          key={selectedEntry.id}
                          entry={selectedEntry}
                          status={statusMap[selectedEntry.id] ?? null}
                          statusLoading={statusLoadingIds.has(selectedEntry.id)}
                          statusError={statusErrMap[selectedEntry.id] ?? null}
                          totalGuardCount={entries.length}
                          onCheckStatus={() => void fetchStatus(selectedEntry.id)}
                          onConnectSession={() => openConnectForEntry(selectedEntry)}
                          onDisconnectSession={() => {
                            void window.steamDock.guard
                              .disconnectSession(selectedEntry.id)
                              .then(async () => {
                                await onReloadVault();
                                onToast(
                                  'ok',
                                  l('Кэш мобильной сессии очищен', 'Cached mobile session cleared'),
                                );
                              })
                              .catch((err) => onToast('err', err instanceof Error ? err.message : String(err)));
                          }}
                          onReplaceMafile={() =>
                            setImportModal({
                              open: true,
                              tab: 'files',
                              targetId: selectedEntry.id,
                              targetLabel: selectedEntry.label,
                            })
                          }
                          onUnlinkLocal={() => {
                            void window.steamDock.guard
                              .unlinkLocal(selectedEntry.id)
                              .then(async () => {
                                await onReloadVault();
                                onToast(
                                  'ok',
                                  l(
                                    'Guard отвязан локально (в Steam защита осталась)',
                                    'Guard unlinked locally (still active on Steam)',
                                  ),
                                );
                              })
                              .catch((err) => onToast('err', err instanceof Error ? err.message : String(err)));
                          }}
                          onOpenTransfer={() =>
                            setLifecycleModal({
                              mode: 'transfer',
                              entryId: selectedEntry.id,
                              entryLabel: selectedEntry.label,
                              hasStoredRcode: selectedEntry.capabilities.hasRevocationCode,
                            })
                          }
                          onOpenRemoveSteam={() =>
                            setLifecycleModal({
                              mode: 'remove',
                              entryId: selectedEntry.id,
                              entryLabel: selectedEntry.label,
                              hasStoredRcode: selectedEntry.capabilities.hasRevocationCode,
                            })
                          }
                          onRenamedStandalone={async (label, note) => {
                            await window.steamDock.guard.updateStandalone(selectedEntry.id, {
                              label,
                              note,
                            });
                            await onReloadVault();
                            onToast('ok', l('Сохранено', 'Saved'));
                          }}
                          onToast={onToast}
                        />
                      )}
                    </div>
                  </>
                );
              })()
            ) : selectedUnlinked ? (
              <div className="guard-unlinked-detail">
                <div className="guard-hero-head">
                  <div className="guard-hero-identity">
                    <div
                      className="guard-hero-avatar"
                      style={guardAvatarStyleFor(selectedUnlinked.login)}
                    >
                      {guardInitialsFor(selectedUnlinked.label, selectedUnlinked.login)}
                    </div>
                    <div className="guard-hero-titles">
                      <div className="guard-hero-title-row">
                        <h2 className="guard-hero-name">{selectedUnlinked.label}</h2>
                        <span className="guard-badge">{l('Без maFile', 'No maFile')}</span>
                        {selectedUnlinked.source === 'pc' && (
                          <span className={`guard-badge ${selectedUnlinked.hasSavedSession ? 'ok' : ''}`}>
                            {selectedUnlinked.hasSavedSession
                              ? l('На ПК · сессия', 'On PC · session')
                              : l('На ПК', 'On PC')}
                          </span>
                        )}
                      </div>
                      <div className="guard-hero-sub">
                        <span>{selectedUnlinked.login}</span>
                        {selectedUnlinked.steamId && (
                          <span className="mono">{selectedUnlinked.steamId}</span>
                        )}
                      </div>
                    </div>
                  </div>
                  <div className="guard-hero-actions">
                    {selectedUnlinked.vaultAccount ? (
                      <button
                        type="button"
                        className="btn btn-secondary guard-btn-sm"
                        disabled={launchBusy}
                        onClick={() => onLaunchAccount(selectedUnlinked.vaultAccount!)}
                      >
                        <LogIn size={12.5} />
                        <span>{l('Войти', 'Sign in')}</span>
                      </button>
                    ) : selectedUnlinked.pcAccount ? (
                      <button
                        type="button"
                        className="btn btn-secondary guard-btn-sm"
                        disabled={launchBusy}
                        onClick={() => onLaunchPcAccount(selectedUnlinked.pcAccount!)}
                      >
                        <LogIn size={12.5} />
                        <span>{l('Войти', 'Sign in')}</span>
                      </button>
                    ) : null}
                  </div>
                </div>

                <div className="guard-subtabs-bar">
                  <div className="segment-group cols-2 guard-subtabs-2" role="tablist">
                    <span
                      className="segment-thumb"
                      style={{ transform: `translateX(${unlinkedTab === 'setup' ? 0 : 100}%)` }}
                      aria-hidden="true"
                    />
                    <button
                      type="button"
                      role="tab"
                      aria-selected={unlinkedTab === 'setup'}
                      className={`segment-btn ${unlinkedTab === 'setup' ? 'active' : ''}`}
                      onClick={() => setUnlinkedTab('setup')}
                    >
                      {l('Подключение Guard', 'Setup Guard')}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={unlinkedTab === 'devices'}
                      className={`segment-btn ${unlinkedTab === 'devices' ? 'active' : ''}`}
                      onClick={() => {
                        setUnlinkedTab('devices');
                        if (!devicesMap[selectedUnlinked.id] && !devicesLoadingIds.has(selectedUnlinked.id)) {
                          void fetchDevices(selectedUnlinked.id);
                        }
                      }}
                    >
                      {l('Устройства', 'Devices')}
                    </button>
                  </div>
                  {unlinkedTab === 'devices' && (
                    <button
                      type="button"
                      className="btn btn-secondary guard-btn-sm"
                      disabled={devicesLoadingIds.has(selectedUnlinked.id)}
                      onClick={() => void fetchDevices(selectedUnlinked.id)}
                    >
                      <RefreshCw
                        size={12}
                        className={devicesLoadingIds.has(selectedUnlinked.id) ? 'spin' : ''}
                      />
                      <span>{l('Обновить', 'Refresh')}</span>
                    </button>
                  )}
                </div>

                <div className="guard-detail-scroll">
                  {unlinkedTab === 'setup' ? (
                    <div className="guard-pane">
                      <div className="guard-onboard-grid">
                        <button
                          type="button"
                          className="empty-action-card accent"
                          onClick={() =>
                            setImportModal({
                              open: true,
                              tab: 'files',
                              targetId: selectedUnlinked.id,
                              targetLabel: selectedUnlinked.label,
                              targetLogin: selectedUnlinked.login,
                              targetSteamId: selectedUnlinked.steamId,
                            })
                          }
                        >
                          <span className="empty-action-icon">
                            <Upload size={15} />
                          </span>
                          <span className="empty-action-title">
                            {l('Прикрепить .maFile', 'Attach .maFile')}
                          </span>
                          <span className="empty-action-sub">
                            {l(
                              'Импортировать готовый maFile, shared_secret или otpauth://',
                              'Import an existing maFile, shared_secret, or otpauth://',
                            )}
                          </span>
                        </button>

                        <button
                          type="button"
                          className="empty-action-card"
                          onClick={() =>
                            setLifecycleModal({
                              mode: 'add',
                              entryId: selectedUnlinked.id,
                              entryLabel: selectedUnlinked.label,
                              hasStoredRcode: false,
                            })
                          }
                        >
                          <span className="empty-action-icon">
                            <ShieldPlus size={15} />
                          </span>
                          <span className="empty-action-title">
                            {l('Включить новый Guard', 'Enable new Guard')}
                          </span>
                          <span className="empty-action-sub">
                            {l(
                              'Привязать мобильный 2FA прямо на серверах Steam (SMS / email)',
                              'Enroll a new mobile 2FA on Steam servers (SMS / email)',
                            )}
                          </span>
                        </button>
                      </div>

                      <div className="guard-info-card">
                        <div className="guard-info-card-head">
                          <div>
                            <div className="guard-info-title">
                              {l('Проверить статус 2FA на сервере', 'Check server 2FA status')}
                            </div>
                            <div className="guard-info-desc">
                              {statusMap[selectedUnlinked.id]
                                ? l(
                                    `Схема: ${
                                      statusMap[selectedUnlinked.id]!.steamguardScheme === 2
                                        ? 'Мобильный 2FA уже активен'
                                        : statusMap[selectedUnlinked.id]!.steamguardScheme === 1
                                          ? 'Email Guard'
                                          : 'Отключён'
                                    }`,
                                    `Scheme: ${
                                      statusMap[selectedUnlinked.id]!.steamguardScheme === 2
                                        ? 'Mobile 2FA already active'
                                        : statusMap[selectedUnlinked.id]!.steamguardScheme === 1
                                          ? 'Email Guard'
                                          : 'Disabled'
                                    }`,
                                  )
                                : l(
                                    'Узнайте, включён ли уже мобильный аутентификатор на этом аккаунте.',
                                    'Check if a mobile authenticator is already enabled on this account.',
                                  )}
                            </div>
                          </div>
                          <div style={{ display: 'flex', gap: 6 }}>
                            <button
                              type="button"
                              className="btn btn-secondary guard-btn-sm"
                              onClick={() => void fetchStatus(selectedUnlinked.id)}
                              disabled={statusLoadingIds.has(selectedUnlinked.id)}
                            >
                              {statusLoadingIds.has(selectedUnlinked.id) ? (
                                <Loader2 size={12} className="spin" />
                              ) : (
                                <RefreshCw size={12} />
                              )}
                              <span>{l('Проверить', 'Check')}</span>
                            </button>
                            {statusMap[selectedUnlinked.id]?.steamguardScheme === 2 && (
                              <button
                                type="button"
                                className="btn btn-ghost guard-btn-sm"
                                onClick={() =>
                                  setLifecycleModal({
                                    mode: 'transfer',
                                    entryId: selectedUnlinked.id,
                                    entryLabel: selectedUnlinked.label,
                                    hasStoredRcode: false,
                                  })
                                }
                              >
                                <Plus size={12} />
                                <span>{l('Перенести по SMS', 'Transfer via SMS')}</span>
                              </button>
                            )}
                          </div>
                        </div>
                        {statusErrMap[selectedUnlinked.id] && (
                          <div className="guard-status-err">
                            {statusErrMap[selectedUnlinked.id]!.message}
                          </div>
                        )}
                      </div>
                    </div>
                  ) : (
                    <GuardDevicesPane
                      key={selectedUnlinked.id}
                      devices={devicesMap[selectedUnlinked.id] ?? null}
                      loading={devicesLoadingIds.has(selectedUnlinked.id)}
                      error={devicesErrMap[selectedUnlinked.id] ?? null}
                      revokingIds={revokingIdsFor(selectedUnlinked.id)}
                      onRefresh={() => void fetchDevices(selectedUnlinked.id)}
                      onRevoke={(dev, act) =>
                        void handleRevokeDevice(selectedUnlinked.id, dev, act)
                      }
                      onConnectSession={() => openConnectForUnlinked(selectedUnlinked)}
                    />
                  )}
                </div>
              </div>
            ) : null}
          </div>
        </>
      )}

    </div>
  );

  const modals = anyModalOpen && createPortal(
    <div inert={appModalOpen}>
      {detailsItem && (
        <GuardConfirmationDetailsModal
          key={`${detailsItem.entryId}:${detailsItem.id}`}
          item={detailsItem}
          busy={busyKeys.has(`${detailsItem.entryId}:${detailsItem.id}`) || batchBusy}
          onRespond={(item, op) => void handleRespondConfirmation(item, op)}
          onClose={() => setDetailsItem(null)}
        />
      )}

      {importModal.open && (
        <GuardImportModal
          accounts={accounts}
          pcAccounts={pcAccounts}
          entries={entries}
          targetId={importModal.targetId}
          targetLabel={importModal.targetLabel}
          targetLogin={importModal.targetLogin}
          targetSteamId={importModal.targetSteamId}
          initialTab={importModal.tab}
          initialFiles={importModal.initialFiles}
          onClose={() => setImportModal({ open: false })}
          onImported={(msg, firstEntryId) => {
            setImportModal({ open: false });
            const generation = selectionGenRef.current;
            void onReloadVault().then(() => {
              void clock.refreshCodes();
              if (firstEntryId && selectionGenRef.current === generation) {
                setSelection({ kind: 'entry', id: firstEntryId });
                setDetailTab('confirmations');
              }
            }).catch((err) => onToast('err', err instanceof Error ? err.message : String(err)));
            onToast('ok', msg);
          }}
        />
      )}

      {qrEntry && (
        <GuardQrModal
          entry={qrEntry}
          onClose={() => setQrEntry(null)}
          onApproved={(approved) => {
            setQrEntry(null);
            onToast(
              'ok',
              approved
                ? l('QR-вход подтверждён', 'QR sign-in approved')
                : l('QR-вход отклонён', 'QR sign-in denied'),
            );
          }}
          onNeedMobileSession={() => openConnectForEntry(qrEntry)}
        />
      )}

      {connectTarget && (
        <GuardConnectSessionModal
          entryId={connectTarget.id}
          entryLabel={connectTarget.label}
          defaultLogin={connectTarget.login}
          hasGuardSecret={connectTarget.hasGuardSecret}
          hasSavedPassword={connectTarget.hasSavedPassword}
          onClose={() => setConnectTarget(null)}
          onConnected={(msg) => {
            const targetId = connectTarget.id;
            setConnectTarget(null);
            void onReloadVault().then(() => {
              if (entries.some((e) => e.id === targetId)) {
                void fetchOneConfirmations(targetId, true);
              }
            }).catch((err) => onToast('err', err instanceof Error ? err.message : String(err)));
            onToast('ok', msg);
          }}
        />
      )}

      {lifecycleModal && (
        <GuardLifecycleModal
          key={`${lifecycleModal.mode}:${lifecycleModal.entryId}`}
          mode={lifecycleModal.mode}
          entryId={lifecycleModal.entryId}
          entryLabel={lifecycleModal.entryLabel}
          hasStoredRcode={lifecycleModal.hasStoredRcode}
          onClose={() => {
            setLifecycleModal(null);
            void onReloadVault().catch((err) => onToast('err', err instanceof Error ? err.message : String(err)));
          }}
          onCompleted={(msg, resolvedEntryId) => {
            const id = resolvedEntryId ?? lifecycleModal.entryId;
            setLifecycleModal(null);
            const generation = selectionGenRef.current;
            void onReloadVault().then(() => {
              void clock.refreshCodes();
              if (selectionGenRef.current === generation && lifecycleModal.mode !== 'remove') {
                setSelection({ kind: 'entry', id });
              }
            }).catch((err) => onToast('err', err instanceof Error ? err.message : String(err)));
            onToast('ok', msg);
          }}
          onNeedMobileSession={() => {
            const e = entries.find((x) => x.id === lifecycleModal.entryId);
            if (e) openConnectForEntry(e);
            else {
              const u = unlinkedAccounts.find((x) => x.id === lifecycleModal.entryId);
              if (u) openConnectForUnlinked(u);
            }
          }}
          onToast={onToast}
        />
      )}

      {promoteEntry && (
        <GuardPromoteModal
          entry={promoteEntry}
          onClose={() => setPromoteEntry(null)}
          onPromoted={(newAccountId, label) => {
            setPromoteEntry(null);
            const generation = selectionGenRef.current;
            void onReloadVault().then(() => {
              if (selectionGenRef.current === generation) {
                setSelection({ kind: 'entry', id: newAccountId });
              }
            }).catch((err) => onToast('err', err instanceof Error ? err.message : String(err)));
            onToast('ok', l(`Аккаунт ${label} добавлен в «Токены»`, `Added ${label} to Tokens`));
          }}
        />
      )}
    </div>,
    document.body,
  );

  return (
    <>
      {workspace}
      {modals}
    </>
  );
};
