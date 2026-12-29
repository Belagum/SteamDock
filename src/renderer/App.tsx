import { sortByPinnedOrder } from '@shared/account-order';
import { encodeCs2FriendCode, matchesCs2FriendCode } from '@shared/cs2-friend-code';
import {
  describeCooldownReason,
  detectLanguageFromLocale,
  isCheckCanceledError,
  localizeCheckError,
} from '@shared/i18n';
import type {
  AccountCheckResult,
  AccountPinKey,
  AccountPinRequest,
  AppMode,
  AppSettings,
  GuardEntryConfirmationsResult,
  GuardEntryView,
  GuardPromptRequest,
  LoginProgressEvent,
  PcSteamAccountView,
  SteamAccountView,
  SteamStatus,
  WorkshopPreferenceRequest,
  WorkshopResult,
} from '@shared/types';
import {
  AlertCircle,
  CheckCircle2,
  Copy,
  EyeOff,
  Fingerprint,
  KeyRound,
  ListMinus,
  ListPlus,
  Lock,
  LogIn,
  Monitor,
  Pencil,
  Pin,
  PinOff,
  RefreshCw,
  Search,
  Shield,
  ShieldCheck,
  ShieldOff,
  Trash2,
  UserRoundPlus,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { applyCommittedPin, newerProgressCheck, selectedRowIndex } from './account-list-state';
import { AccountRow } from './components/AccountRow';
import { AddAccountModal } from './components/AddAccountModal';
import { hasActiveBanOrCooldown, isCompleteCs2Check, isCs2Banned, isInvalidCheck } from './components/BanBadge';
import { ContextMenu, type ContextMenuEntry, isContextMenuShortcut } from './components/ContextMenu';
import { GuardCodePrompt } from './components/GuardCodePrompt';
import { GuardView } from './components/guard/GuardView';
import type { GuardPinTarget } from './components/guard/GuardSidebar';
import { useGuardClock } from './components/guard/useGuardClock';
import { useNextBanExpiry } from './components/sharedClock';
import { ModeRail } from './components/ModeRail';
import { PcAccountRow } from './components/PcAccountRow';
import { getUnlinkedAccounts } from './components/guard/unlinkedAccounts';
import { type LoginSetting, SettingsModal } from './components/SettingsModal';
import { UpdateDialog, useUpdates } from './components/UpdateDialog';
import { SteamPathPopover } from './components/SteamPathPopover';
import { TitleBar } from './components/TitleBar';
import { Tooltip } from './components/Tooltip';
import {
  getCancelLoginLabel, getLoginStepLabel, getWorkshopLoginLabel, guardCodeCopiedMessage, I18nProvider,
  pluralAccounts, pluralConfirmations, pluralGuards, steamInvisibleDescription, workshopResultMessage,
} from './i18n';
import { beginLatestRequest } from './latest-request';

type FilterKind = 'all' | 'token' | 'password';

const loginSettings = ({ steamInvisible, unsubscribeWorkshopOnLogin }: AppSettings) =>
  ({ steamInvisible, unsubscribeWorkshopOnLogin });

interface ToastState {
  id: number;
  kind: 'ok' | 'err';
  text: string;
}

type MenuTarget = {
  seq: number; id: string; pinKey: AccountPinKey; x: number; y: number;
} & (
  | { kind: 'vault' }
  | { kind: 'pc' }
  | { kind: 'guard'; source: GuardPinTarget['source'] }
);

const handleSpotlightMove = (e: React.MouseEvent<HTMLElement>) => {
  const rect = e.currentTarget.getBoundingClientRect();
  e.currentTarget.style.setProperty('--mx', `${e.clientX - rect.left}px`);
  e.currentTarget.style.setProperty('--my', `${e.clientY - rect.top}px`);
};

export const App = () => {
  const [mode, setMode] = useState<AppMode>('vault');
  const [accounts, setAccounts] = useState<SteamAccountView[]>([]);
  const [pcAccounts, setPcAccounts] = useState<PcSteamAccountView[]>([]);
  const [pcAccountsPathRevision, setPcAccountsPathRevision] = useState(0);
  const [guardEntries, setGuardEntries] = useState<GuardEntryView[]>([]);
  const [guardResults, setGuardResults] = useState<Record<string, GuardEntryConfirmationsResult>>(
    {},
  );
  const guardResultVersions = useRef(new Map<string, number>());
  const guardLanguageVersion = useRef(0);
  const guardRefreshRun = useRef<{
    versions: ReadonlyMap<string, number>;
    languageVersion: number;
    received: Set<string>;
  } | null>(null);
  const [guardSkippedIds, setGuardSkippedIds] = useState<ReadonlySet<string>>(() => new Set());
  const [guardRefresh, setGuardRefresh] = useState<{ completed: number; total: number } | null>(
    null,
  );
  const [guardFocusId, setGuardFocusId] = useState<string | null>(null);
  const [guardImportSeq, setGuardImportSeq] = useState(0);
  const [guardModalOpen, setGuardModalOpen] = useState(false);
  const [confirmDeleteVault, setConfirmDeleteVault] = useState<SteamAccountView | null>(null);
  const [scanningPc, setScanningPc] = useState(false);

  const guardClock = useGuardClock(guardEntries);

  const [settings, setSettings] = useState<AppSettings>(() => ({
    steamPath: null,
    steamPaths: [],
    steamInvisible: false,
    unsubscribeWorkshopOnLogin: false,
    minimizeToTray: false,
    language: detectLanguageFromLocale(typeof navigator !== 'undefined' ? navigator.language : 'en'),
  }));
  const [savingLoginSetting, setSavingLoginSetting] = useState(false);
  const loginSettingSavePending = useRef(false);
  const loginSettingsRevision = useRef(0);
  const pendingSettingsSaves = useRef(new Set<Promise<boolean>>());
  const pendingSteamPathSaves = useRef(0);
  const steamPathRevision = useRef(0);
  const loginPending = useRef(false);
  const lang = settings.language;
  const l = useCallback((ruText: string, enText: string) => (lang === 'ru' ? ruText : enText), [lang]);

  useEffect(() => {
    document.documentElement.lang = lang;
  }, [lang]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [pcLoadError, setPcLoadError] = useState<string | null>(null);
  const [steamStatus, setSteamStatus] = useState<SteamStatus | null>(null);
  const [search, setSearch] = useState('');
  const [filterKind, setFilterKind] = useState<FilterKind>('all');
  const [onlyBanned, setOnlyBanned] = useState(false);
  const [onlyInvalid, setOnlyInvalid] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const previousSelectedIndex = useRef(0);
  const scrollToSelection = useRef(false);

  const [addModal, setAddModal] = useState<{
    open: boolean;
    tab: 'token' | 'password' | 'bulk';
    initialLogin?: string;
  }>({ open: false, tab: 'token' });
  const [editing, setEditing] = useState<SteamAccountView | null>(null);
  const [confirmRemovePc, setConfirmRemovePc] = useState<PcSteamAccountView | null>(null);
  const [removingPcBusy, setRemovingPcBusy] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [updatesOpen, setUpdatesOpen] = useState(false);
  const updatesOpenedFromSettings = useRef(false);
  const updates = useUpdates();

  const [loginProgress, setLoginProgress] = useState<LoginProgressEvent | null>(null);
  const loggingInId = loginProgress?.accountId ?? null;
  const unsubscribing = loginProgress?.step === 'workshop';
  const cancelLabel = getCancelLoginLabel(loginProgress, lang);
  const workshopStatus = unsubscribing
    ? getLoginStepLabel('workshop', lang, 'vault', loginProgress.message)
    : l('Автоотписка', 'Auto-unsubscribe');
  const workshopAction = unsubscribing
    ? cancelLabel ?? l(
        'Запрос отправлен в Steam. Отменить отписку уже нельзя.',
        'The request has been sent to Steam and can no longer be canceled.',
      )
    : l('Автоотписка от Мастерской включена. Открыть настройки', 'Workshop auto-unsubscribe is on. Open Settings');
  const [checkingIds, setCheckingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [bulkCheck, setBulkCheck] = useState<{
    scope: AppMode;
    completed: number;
    total: number;
  } | null>(null);
  const [deletingIds, setDeletingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [guardPrompts, setGuardPrompts] = useState<GuardPromptRequest[]>([]);
  const guardPrompt = guardPrompts[0] ?? null;
  const [toast, setToast] = useState<ToastState | null>(null);
  const [searchPulseSeq, setSearchPulseSeq] = useState(0);
  const [searchPulsing, setSearchPulsing] = useState(false);
  const [menuTarget, setContextMenu] = useState<MenuTarget | null>(null);
  const unlinkedAccounts = useMemo(
    () => mode === 'guard' ? getUnlinkedAccounts(accounts, guardEntries, pcAccounts) : [],
    [mode, accounts, guardEntries, pcAccounts],
  );
  const contextMenu = useMemo(() => {
    if (!menuTarget) return null;
    const { id, kind, pinKey } = menuTarget;
    if (kind === 'vault') {
      const account = accounts.find((row) => row.id === id);
      return account?.pinKey === pinKey ? { ...menuTarget, kind, account } : null;
    }
    if (kind === 'pc') {
      const account = pcAccounts.find((row) => row.steamId === id);
      return account?.pinKey === pinKey ? { ...menuTarget, kind, account } : null;
    }
    const { source } = menuTarget;
    const rows = source === 'vault' || source === 'pc' ? unlinkedAccounts : guardEntries;
    const account = rows.find((row) => row.id === id && row.source === source);
    return account?.pinKey === pinKey ? { ...menuTarget, kind, account } : null;
  }, [menuTarget, accounts, pcAccounts, guardEntries, unlinkedAccounts]);
  useLayoutEffect(() => {
    if (menuTarget && !contextMenu) setContextMenu(null);
  }, [menuTarget, contextMenu]);
  const pendingPinKeys = useRef(new Set<AccountPinKey>());
  const [pendingPins, setPendingPins] = useState<ReadonlySet<AccountPinKey>>(() => new Set());
  const [savingWorkshopPreference, setSavingWorkshopPreference] = useState(false);

  const searchRef = useRef<HTMLInputElement | null>(null);
  const guardSearchRef = useRef<HTMLInputElement | null>(null);
  const searchPulseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const contextMenuSeq = useRef(0);
  const refreshSeq = useRef(0);
  const checksDuringRefresh = useRef<Set<AccountCheckResult> | null>(null);
  const pcRefreshSeq = useRef(0);
  const pcChecksDuringRefresh = useRef<Set<AccountCheckResult> | null>(null);
  const scanSeq = useRef(0);
  const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastSeq = useRef(0);

  const focusSearchWithAnimation = useCallback(() => {
    setContextMenu(null);
    if (mode === 'guard') {
      const gInput = guardSearchRef.current;
      if (gInput) {
        gInput.focus();
        if (gInput.value) gInput.select();
      }
      return;
    }
    const input = searchRef.current;
    if (!input) return;
    input.focus();
    if (input.value) input.select();
    setSearchPulseSeq((s) => s + 1);
    setSearchPulsing(true);
    if (searchPulseTimer.current) clearTimeout(searchPulseTimer.current);
    searchPulseTimer.current = setTimeout(() => setSearchPulsing(false), 540);
  }, [mode]);

  const showToast = useCallback((kind: 'ok' | 'err', text: string) => {
    if (toastTimer.current) clearTimeout(toastTimer.current);
    setToast({ id: ++toastSeq.current, kind, text });
    toastTimer.current = setTimeout(() => setToast(null), 3400);
  }, []);

  const showLoginResult = useCallback((message: string, workshop?: WorkshopResult) => {
    if (!workshop) return showToast('ok', message);
    const success = workshop.status === 'done' || workshop.status === 'skipped';
    showToast(success ? 'ok' : 'err', `${message} · ${workshopResultMessage(workshop, lang)}`);
  }, [lang, showToast]);

  const applySettingsSnapshot = useCallback((snapshot: AppSettings, revision: number) => {
    if (revision === loginSettingsRevision.current) setSettings(snapshot);
    else setSettings((current) => ({ ...snapshot, ...loginSettings(current) }));
  }, []);

  const trackSettingsSave = (save: () => Promise<void>, mayChangeSteamPath = false) => {
    if (mayChangeSteamPath) pendingSteamPathSaves.current++;
    const pending = (async () => {
      try {
        await save();
        if (mayChangeSteamPath) {
          steamPathRevision.current++;
          pcRefreshSeq.current++;
          pcChecksDuringRefresh.current = null;
        }
        return true;
      } catch (err) {
        showToast('err', err instanceof Error ? err.message : l('Не удалось обновить настройки', 'Could not update settings'));
        return false;
      } finally {
        if (mayChangeSteamPath) pendingSteamPathSaves.current--;
      }
    })();
    pendingSettingsSaves.current.add(pending);
    void pending.then(() => pendingSettingsSaves.current.delete(pending));
    return pending;
  };

  const waitForSettingsSaves = useCallback(async () => {
    while (pendingSettingsSaves.current.size > 0) {
      const results = await Promise.all(pendingSettingsSaves.current);
      if (results.includes(false)) return false;
    }
    return true;
  }, []);

  const applyGuardRefreshResult = useCallback((result: GuardEntryConfirmationsResult) => {
    const run = guardRefreshRun.current;
    const id = result.entryId;
    if (!run || run.languageVersion !== guardLanguageVersion.current || run.received.has(id)) return;
    run.received.add(id);
    if (run.versions.get(id) !== guardResultVersions.current.get(id)) return;
    setGuardResults((prev) => ({ ...prev, [id]: result }));
  }, []);

  const refreshPcList = useCallback(async () => {
    const isCurrentPc = beginLatestRequest(pcRefreshSeq);
    const pathRevision = steamPathRevision.current;
    const progressChecks = new Set<AccountCheckResult>();
    pcChecksDuringRefresh.current = progressChecks;
    try {
      const [list, status] = await Promise.all([
        window.steamDock.pc.list(),
        window.steamDock.steam.status(),
      ]);
      if (!isCurrentPc()) return;
      setPcAccounts((prev) => {
        const byId = new Map(prev.map((item) => [item.steamId, item]));
        return list.map((item) => {
          const previous = byId.get(item.steamId);
          const check = previous?.login === item.login
            ? newerProgressCheck(progressChecks, previous.lastCheck, item.lastCheck) : null;
          return check ? { ...item, lastCheck: check } : item;
        });
      });
      setPcAccountsPathRevision(pathRevision);
      setSteamStatus(status);
      setPcLoadError(null);
      return list;
    } catch (err) {
      if (!isCurrentPc()) return;
      setPcLoadError(err instanceof Error ? err.message : String(err));
      throw err;
    } finally {
      if (isCurrentPc()) pcChecksDuringRefresh.current = null;
    }
  }, []);

  const refreshAll = useCallback(async (reportLoadError = false) => {
    const isCurrent = beginLatestRequest(refreshSeq);
    const settingsRevision = loginSettingsRevision.current;
    const progressChecks = new Set<AccountCheckResult>();
    checksDuringRefresh.current = progressChecks;
    const pcRequest = refreshPcList().catch(() => undefined);
    const pcSeq = pcRefreshSeq.current;
    try {
      const [list, gList, cfg] = await Promise.all([
        window.steamDock.accounts.list(),
        window.steamDock.guard.list(),
        window.steamDock.settings.get(),
      ]);
      if (!isCurrent()) return;
      checksDuringRefresh.current = null;
      setAccounts((prev) => {
        const byId = new Map(prev.map((item) => [item.id, item]));
        return list.map((item) => {
          const previous = byId.get(item.id);
          if (!previous ||
              previous.login.toLowerCase() !== item.login.toLowerCase() ||
              previous.authKind !== item.authKind ||
              (item.steamId !== null && previous.steamId !== null && item.steamId !== previous.steamId)) return item;
          const check = newerProgressCheck(progressChecks, previous.lastCheck, item.lastCheck);
          return check ? {
            ...item,
            lastCheck: check,
            steamId: previous.steamId,
            pinKey: previous.pinKey,
            pinnedAt: previous.pinnedAt,
            keepWorkshopSubscriptions: previous.keepWorkshopSubscriptions,
          } : item;
        });
      });
      setGuardEntries(gList);
      applySettingsSnapshot(cfg, settingsRevision);
      setLoadError(null);

      const pcList = await pcRequest;
      if (!isCurrent()) return;
      return {
        accounts: list,
        pcAccounts: pcSeq === pcRefreshSeq.current ? pcList : undefined,
      };
    } catch (err) {
      if (!isCurrent()) return;
      if (!reportLoadError) throw err;
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      if (isCurrent()) checksDuringRefresh.current = null;
    }
  }, [applySettingsSnapshot, refreshPcList]);

  const handleWorkshopPreference = async (request: WorkshopPreferenceRequest) => {
    if (savingWorkshopPreference || loginPending.current) return;
    setSavingWorkshopPreference(true);
    try {
      await trackSettingsSave(async () => {
        const result = await window.steamDock.workshop.setPreference(request);
        if (!result.ok) throw new Error(result.error);

        // A scan started before this write may still contain the old preference.
        const refreshing = checksDuringRefresh.current !== null || pcChecksDuringRefresh.current !== null;
        refreshSeq.current++;
        pcRefreshSeq.current++;
        const apply = <T extends SteamAccountView | PcSteamAccountView>(rows: T[]) =>
          rows.map((row) => row.pinKey === result.key ? { ...row, keepWorkshopSubscriptions: result.keep } : row);
        setAccounts(apply);
        setPcAccounts(apply);
        showToast('ok', result.keep
          ? l(`${request.expectedLogin} · Всегда без отписки`, `${request.expectedLogin} · Always keep subscriptions`)
          : l(`${request.expectedLogin} · Исключение снято`, `${request.expectedLogin} · Workshop exception removed`));
        if (refreshing) void refreshAll().catch(() => {});
      });
    } finally {
      setSavingWorkshopPreference(false);
    }
  };

  const handleSetPin = async (request: AccountPinRequest) => {
    const key = request.expectedKey;
    if (pendingPinKeys.current.has(key)) return;
    pendingPinKeys.current.add(key);
    setPendingPins(new Set(pendingPinKeys.current));
    try {
      const result = await window.steamDock.pins.set(request);
      if (!result.ok) {
        showToast('err', result.error);
        return;
      }
      // Discard snapshots started before the pin committed, including independent PC scans.
      refreshSeq.current++;
      pcRefreshSeq.current++;
      setAccounts((rows) => applyCommittedPin(rows, result));
      setPcAccounts((rows) => applyCommittedPin(rows, result));
      setGuardEntries((rows) => applyCommittedPin(rows, result));
    } catch {
      showToast('err', l('Не удалось сохранить закрепление аккаунта', 'Could not save the account pin'));
      return;
    } finally {
      pendingPinKeys.current.delete(key);
      setPendingPins(new Set(pendingPinKeys.current));
    }
    try {
      await refreshAll();
    } catch {
      showToast('err', l('Закрепление сохранено, но не удалось обновить списки', 'Pin change saved, but the account lists could not be refreshed'));
    }
  };

  const rescanPc = useCallback(async (announce = false) => {
    const isCurrentScan = beginLatestRequest(scanSeq);
    setScanningPc(true);
    const request = refreshPcList();
    const pcSeq = pcRefreshSeq.current;
    try {
      const pcList = await request;
      if (pcList && announce && isCurrentScan() && pcSeq === pcRefreshSeq.current) {
        showToast(
          'ok',
          l(
            `Найдено на ПК: ${pluralAccounts(pcList.length, lang)}`,
            `Found on PC: ${pluralAccounts(pcList.length, lang)}`,
          ),
        );
      }
    } catch (err) {
      if (pcSeq === pcRefreshSeq.current) {
        showToast('err', err instanceof Error ? err.message : l('Не удалось обновить список ПК', 'Could not refresh the PC accounts'));
      }
    } finally {
      setTimeout(() => {
        if (isCurrentScan()) setScanningPc(false);
      }, 260);
    }
  }, [lang, l, refreshPcList, showToast]);

  const loadAccounts = useCallback(() => refreshAll(true), [refreshAll]);

  useEffect(() => {
    void loadAccounts();
  }, [loadAccounts]);

  useEffect(() => {
    const offProgress = window.steamDock.steam.onLoginProgress(setLoginProgress);
    const offGuard = window.steamDock.steam.onGuardPrompt((req) => {
      setGuardPrompts((prompts) => [...prompts, req]);
    });
    const offGuardDismiss = window.steamDock.steam.onGuardPromptDismiss((requestId) => {
      setGuardPrompts((prompts) => prompts.filter((prompt) => prompt.requestId !== requestId));
    });
    const offCheck = window.steamDock.steam.onCheckProgress((evt) => {
      setCheckingIds((prev) => {
        const next = new Set(prev);
        if (evt.state === 'checking') next.add(evt.accountId);
        else next.delete(evt.accountId);
        return next;
      });
      if (evt.bulk) {
        setBulkCheck({ scope: evt.scope, completed: evt.completed, total: evt.total });
      }
      if (evt.result) {
        const res = evt.result;
        if (evt.scope === 'vault') {
          const projection = evt.vaultAccount;
          checksDuringRefresh.current?.add(res);
          setAccounts((prev) =>
            prev.map((a) => {
              if (a.id === evt.accountId) {
                if ((a.lastCheck?.checkedAt ?? 0) > res.checkedAt) return a;
                return projection ? {
                  ...a, steamId: projection.steamId, pinKey: projection.pinKey, pinnedAt: projection.pinnedAt,
                  keepWorkshopSubscriptions: projection.keepWorkshopSubscriptions, lastCheck: res,
                } : { ...a, lastCheck: res };
              }
              return projection?.pinKeyChanged && a.pinKey === projection.pinKey
                ? { ...a, pinnedAt: projection.pinnedAt, keepWorkshopSubscriptions: projection.keepWorkshopSubscriptions } : a;
            }),
          );
          if (projection?.pinKeyChanged) {
            setPcAccounts((rows) => rows.map((row) => row.pinKey === projection.pinKey
              ? { ...row, pinnedAt: projection.pinnedAt, keepWorkshopSubscriptions: projection.keepWorkshopSubscriptions } : row));
            setGuardEntries((rows) => applyCommittedPin(rows, projection).map((row) =>
              row.accountId === evt.accountId
                ? { ...row, steamId: projection.steamId, pinKey: projection.pinKey, pinnedAt: projection.pinnedAt } : row,
            ));
            void refreshAll().catch(() => {});
          }
          const pcResult = evt.pcResult;
          if (pcResult?.steamId) {
            pcChecksDuringRefresh.current?.add(pcResult);
            setPcAccounts((prev) =>
              prev.map((p) => (p.steamId === pcResult.steamId ? { ...p, lastCheck: pcResult } : p)),
            );
          }
        } else {
          pcChecksDuringRefresh.current?.add(res);
          setPcAccounts((prev) =>
            prev.map((p) => (p.steamId === evt.accountId ? { ...p, lastCheck: res } : p)),
          );
        }
      }
    });
    const offGuardRefresh = window.steamDock.guard.onRefreshProgress((evt) => {
      if (!guardRefreshRun.current) return;
      setGuardRefresh({ completed: evt.completed, total: evt.total });
      if (evt.result) applyGuardRefreshResult(evt.result);
    });
    return () => {
      offProgress();
      offGuard();
      offGuardDismiss();
      offCheck();
      offGuardRefresh();
    };
  }, [applyGuardRefreshResult, refreshAll]);

  const banExpiries = useMemo(() => {
    const now = Date.now();
    const expiries = new Set<number>();
    for (const { lastCheck } of [...accounts, ...pcAccounts]) {
      const cooldown = lastCheck?.cooldown;
      if (lastCheck?.status === 'ok' && cooldown && !cooldown.isCalibration &&
          cooldown.expiresAt > now && !lastCheck.accountLocked && !isCs2Banned(lastCheck)) {
        expiries.add(cooldown.expiresAt);
      }
    }
    return [...expiries].sort((a, b) => a - b);
  }, [accounts, pcAccounts]);
  const nextBanExpiry = useNextBanExpiry(banExpiries);
  const vaultBannedCount = useMemo(
    () => accounts.filter((a) => hasActiveBanOrCooldown(a.lastCheck)).length,
    [accounts, nextBanExpiry],
  );
  const pcBannedCount = useMemo(
    () => pcAccounts.filter((p) => hasActiveBanOrCooldown(p.lastCheck)).length,
    [pcAccounts, nextBanExpiry],
  );
  const vaultInvalidCount = useMemo(
    () => accounts.filter((a) => isInvalidCheck(a.lastCheck)).length,
    [accounts],
  );
  const pcInvalidCount = useMemo(
    () => pcAccounts.filter((p) => isInvalidCheck(p.lastCheck)).length,
    [pcAccounts],
  );
  const activeBannedCount = mode === 'vault' ? vaultBannedCount : mode === 'pc' ? pcBannedCount : 0;
  const activeInvalidCount = mode === 'vault' ? vaultInvalidCount : mode === 'pc' ? pcInvalidCount : 0;

  const standaloneGuards = useMemo(
    () => guardEntries.filter((e) => e.source === 'standalone'),
    [guardEntries],
  );

  const guardPendingById = useMemo(() => {
    const out: Record<string, number> = {};
    for (const e of guardEntries) {
      const r = guardResults[e.id];
      if (!r) continue;
      const n = r.confirmations.length + r.loginApprovals.length;
      if (n > 0) out[e.id] = n;
    }
    return out;
  }, [guardEntries, guardResults]);

  const guardTotalPending = useMemo(
    () => Object.values(guardPendingById).reduce((a, b) => a + b, 0),
    [guardPendingById],
  );

  const bumpGuardResultVersion = useCallback((entryId: string) => {
    const versions = guardResultVersions.current;
    const version = (versions.get(entryId) ?? 0) + 1;
    versions.set(entryId, version);
    return version;
  }, []);

  const handleFetchGuardResult = useCallback(async (entryId: string) => {
    const version = bumpGuardResultVersion(entryId);
    const languageVersion = guardLanguageVersion.current;
    const result = await window.steamDock.guard.fetchConfirmations(entryId);
    if (version !== guardResultVersions.current.get(entryId) ||
        languageVersion !== guardLanguageVersion.current) return null;
    if (result) {
      // Also invalidate a bulk refresh started while this request was in flight.
      bumpGuardResultVersion(entryId);
      setGuardResults((prev) => ({ ...prev, [entryId]: result }));
      setGuardSkippedIds((prev) => {
        if (!prev.has(entryId)) return prev;
        const next = new Set(prev);
        next.delete(entryId);
        return next;
      });
    }
    return result;
  }, [bumpGuardResultVersion]);

  const handleRemoveGuardConfirmations = useCallback((entryId: string, ids: string[]) => {
    bumpGuardResultVersion(entryId);
    const drop = new Set(ids);
    setGuardResults((prev) => {
      const cur = prev[entryId];
      if (!cur) return prev;
      return {
        ...prev,
        [entryId]: {
          ...cur,
          confirmations: cur.confirmations.filter((c) => !drop.has(c.id)),
        },
      };
    });
  }, [bumpGuardResultVersion]);

  const handleRemoveGuardLogin = useCallback((entryId: string, clientId: string) => {
    bumpGuardResultVersion(entryId);
    setGuardResults((prev) => {
      const cur = prev[entryId];
      if (!cur) return prev;
      return {
        ...prev,
        [entryId]: {
          ...cur,
          loginApprovals: cur.loginApprovals.filter((r) => r.clientId !== clientId),
        },
      };
    });
  }, [bumpGuardResultVersion]);

  const handleGuardRefreshAll = useCallback(async () => {
    if (guardRefreshRun.current || guardEntries.length === 0) return;
    const run = {
      versions: new Map(guardResultVersions.current),
      languageVersion: guardLanguageVersion.current,
      received: new Set<string>(),
    };
    guardRefreshRun.current = run;
    setGuardRefresh({ completed: 0, total: guardEntries.length });
    try {
      const res = await window.steamDock.guard.fetchAllConfirmations();
      const checkedIds = new Set<string>();
      let totalFound = 0;
      let failedAccounts = 0;
      for (const item of res.results) {
        applyGuardRefreshResult(item);
        checkedIds.add(item.entryId);
        totalFound += item.confirmations.length + item.loginApprovals.length;
        if (item.confirmationsError || item.loginApprovalsError) failedAccounts++;
      }
      const skipped = guardEntries.filter((entry) => !checkedIds.has(entry.id));
      if (run.languageVersion !== guardLanguageVersion.current) return;
      setGuardSkippedIds(new Set(skipped.map((entry) => entry.id)));
      if (res.canceled || failedAccounts > 0 || skipped.length > 0 || checkedIds.size === 0) {
        const counts = l(
          `Проверено: ${checkedIds.size}, с ошибками: ${failedAccounts}, пропущено: ${skipped.length}, найдено: ${totalFound}`,
          `Checked: ${checkedIds.size}, with errors: ${failedAccounts}, skipped: ${skipped.length}, found: ${totalFound}`,
        );
        showToast(
          failedAccounts > 0 || checkedIds.size === 0 ? 'err' : 'ok',
          res.canceled ? l(`Обновление остановлено. ${counts}`, `Refresh stopped. ${counts}`) : counts,
        );
      } else {
        showToast('ok', totalFound > 0
          ? l(`Найдено подтверждений: ${totalFound}`, `Found ${totalFound} pending confirmations`)
          : l('Ожидающих подтверждений нет', 'No pending confirmations'));
      }
    } catch (err) {
      if (run.languageVersion === guardLanguageVersion.current) {
        setGuardSkippedIds(new Set(guardEntries
          .filter((entry) => !run.received.has(entry.id))
          .map((entry) => entry.id)));
      }
      showToast('err', err instanceof Error ? err.message : String(err));
    } finally {
      guardRefreshRun.current = null;
      setGuardRefresh(null);
    }
  }, [applyGuardRefreshResult, guardEntries, l, showToast]);

  const handleCancelGuardRefresh = useCallback(() => {
    void window.steamDock.guard.cancelRefresh();
  }, []);

  const openAccountInGuard = useCallback((accountId: string) => {
    setContextMenu(null);
    setGuardFocusId(accountId);
    setMode('guard');
  }, []);

  useEffect(() => {
    if (activeBannedCount === 0 && onlyBanned) setOnlyBanned(false);
  }, [activeBannedCount, onlyBanned]);

  useEffect(() => {
    if (activeInvalidCount === 0 && onlyInvalid) setOnlyInvalid(false);
  }, [activeInvalidCount, onlyInvalid]);

  const switchMode = (next: AppMode) => {
    if (next === mode) return;
    setContextMenu(null);
    setMode(next);
    setSelectedId(null);
    setOnlyBanned(false);
    setOnlyInvalid(false);
    if (next === 'pc') {
      void rescanPc(false);
    }
  };

  const changeSearch = (value: string) => {
    setContextMenu(null);
    setSearch(value);
    setSelectedId(null);
  };

  const filteredVault = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sortByPinnedOrder(accounts.filter((a) => {
      if (filterKind !== 'all' && a.authKind !== filterKind) return false;
      if (onlyBanned && !hasActiveBanOrCooldown(a.lastCheck)) return false;
      if (onlyInvalid && !isInvalidCheck(a.lastCheck)) return false;
      if (!q) return true;
      return (
        a.label.toLowerCase().includes(q) ||
        a.login.toLowerCase().includes(q) ||
        a.note.toLowerCase().includes(q) ||
        (a.lastCheck?.nickname?.toLowerCase().includes(q) ?? false) ||
        (a.steamId?.includes(q) ?? false) ||
        matchesCs2FriendCode(a.steamId, search)
      );
    }));
  }, [accounts, search, filterKind, onlyBanned, onlyInvalid, onlyBanned ? nextBanExpiry : undefined]);

  const filteredPc = useMemo(() => {
    const q = search.trim().toLowerCase();
    return sortByPinnedOrder(pcAccounts.filter((p) => {
      if (onlyBanned && !hasActiveBanOrCooldown(p.lastCheck)) return false;
      if (onlyInvalid && !isInvalidCheck(p.lastCheck)) return false;
      if (!q) return true;
      return (
        p.personaName.toLowerCase().includes(q) ||
        p.login.toLowerCase().includes(q) ||
        p.steamId.includes(q) ||
        (p.lastCheck?.nickname?.toLowerCase().includes(q) ?? false) ||
        matchesCs2FriendCode(p.steamId, search)
      );
    }));
  }, [pcAccounts, search, onlyBanned, onlyInvalid, onlyBanned ? nextBanExpiry : undefined]);

  const displayedIds = useMemo(() =>
    mode === 'vault' ? filteredVault.map((row) => row.id) :
      mode === 'pc' ? filteredPc.map((row) => row.steamId) : [],
  [mode, filteredVault, filteredPc]);
  const currentListLen = displayedIds.length;
  const selectedIndex = selectedRowIndex(displayedIds, selectedId, previousSelectedIndex.current);
  const displayedSelectedId = displayedIds[selectedIndex] ?? null;

  useLayoutEffect(() => {
    previousSelectedIndex.current = Math.max(0, selectedIndex);
    if (selectedId !== displayedSelectedId) setSelectedId(displayedSelectedId);
    if (scrollToSelection.current) {
      scrollToSelection.current = false;
      const row = document.querySelector('.account-row.is-selected');
      row?.scrollIntoView({ block: 'nearest' });
      const active = document.activeElement;
      if (active instanceof HTMLButtonElement) {
        const focusedRow = active.closest('.account-row');
        if (focusedRow && focusedRow !== row) active.blur();
      }
    }
  }, [displayedSelectedId, selectedId, selectedIndex]);

  const openRowMenu = useCallback((account: SteamAccountView | PcSteamAccountView, x: number, y: number) => {
    const position = { seq: ++contextMenuSeq.current, x, y };
    setContextMenu('authKind' in account
      ? { ...position, kind: 'vault', id: account.id, pinKey: account.pinKey }
      : { ...position, kind: 'pc', id: account.steamId, pinKey: account.pinKey });
  }, []);

  const handleLoginVault = useCallback(
    async (account: SteamAccountView, skipWorkshop = false) => {
      if (loginPending.current) return;
      loginPending.current = true;
      try {
        if (pendingSettingsSaves.current.size > 0 && !(await waitForSettingsSaves())) return;
        setToast(null);
        setLoginProgress({ accountId: account.id, step: account.authKind === 'token' ? 'killing-steam' : 'acquiring-token' });
        const res = skipWorkshop
          ? await window.steamDock.steam.login(account.id, { skipWorkshop: true })
          : await window.steamDock.steam.login(account.id);
        if (res.ok) {
          showLoginResult(l(`Steam запущен для ${account.login}`, `Started Steam for ${account.login}`), res.workshop);
          await refreshAll();
        } else {
          showToast('err', res.error ?? l('Не удалось войти в аккаунт', 'Failed to sign in'));
        }
      } catch (err) {
        showToast('err', err instanceof Error ? err.message : l('Ошибка входа', 'Sign-in error'));
      } finally {
        loginPending.current = false;
        setLoginProgress(null);
      }
    },
    [l, refreshAll, showLoginResult, showToast, waitForSettingsSaves],
  );

  const handleLoginPc = useCallback(
    async (account: PcSteamAccountView, skipWorkshop = false) => {
      if (loginPending.current) return;
      loginPending.current = true;
      try {
        if (pendingSettingsSaves.current.size > 0 && !(await waitForSettingsSaves())) return;
        // The clicked row belongs to the revision captured by this render.
        if (pcAccountsPathRevision !== steamPathRevision.current || pendingSteamPathSaves.current > 0) return;
        setToast(null);
        setLoginProgress({ accountId: account.steamId, step: 'killing-steam' });
        const res = skipWorkshop
          ? await window.steamDock.pc.login(account.steamId, account.login, { skipWorkshop: true })
          : await window.steamDock.pc.login(account.steamId, account.login);
        if (res.ok) {
          showLoginResult(
            account.hasSavedSession
              ? l(`Переключено на ${account.login}`, `Switched to ${account.login}`)
              : l(`Открыт Steam для ${account.login}`, `Opened Steam for ${account.login}`),
            res.workshop,
          );
          await refreshAll();
        } else {
          showToast('err', res.error ?? l('Не удалось переключить Steam', 'Failed to switch Steam'));
        }
      } catch (err) {
        showToast('err', err instanceof Error ? err.message : l('Ошибка переключения', 'Switch error'));
      } finally {
        loginPending.current = false;
        setLoginProgress(null);
      }
    },
    [l, pcAccountsPathRevision, refreshAll, showLoginResult, showToast, waitForSettingsSaves],
  );

  // Global keyboard shortcuts (layout-independent via KeyboardEvent.code)
  const appModalOpen =
    addModal.open ||
    settingsOpen ||
    updatesOpen ||
    guardPrompt !== null ||
    confirmRemovePc !== null ||
    confirmDeleteVault !== null;
  const modalOpen = appModalOpen || guardModalOpen;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && confirmDeleteVault && !guardPrompt) {
        setConfirmDeleteVault(null);
        return;
      }
      if (modalOpen) return;

      const mod = (e.ctrlKey || e.metaKey) && !e.altKey;
      if (mod && (e.code === 'KeyK' || e.code === 'KeyF')) {
        e.preventDefault();
        focusSearchWithAnimation();
        return;
      }
      if (mod && e.code === 'KeyN') {
        e.preventDefault();
        setContextMenu(null);
        if (mode === 'guard') {
          setGuardImportSeq((s) => s + 1);
        } else {
          setEditing(null);
          setAddModal({ open: true, tab: 'token' });
        }
        return;
      }
      if (mod && (e.code === 'Digit1' || e.code === 'Numpad1')) {
        e.preventDefault();
        switchMode('vault');
        return;
      }
      if (mod && (e.code === 'Digit2' || e.code === 'Numpad2')) {
        e.preventDefault();
        switchMode('pc');
        return;
      }
      if (mod && (e.code === 'Digit3' || e.code === 'Numpad3')) {
        e.preventDefault();
        switchMode('guard');
        return;
      }
      if (e.defaultPrevented || mode === 'guard' || contextMenu !== null || currentListLen === 0) return;

      if (isContextMenuShortcut(e)) {
        if (document.activeElement?.matches('input, textarea')) return;
        const account = mode === 'vault' ? filteredVault[selectedIndex] : filteredPc[selectedIndex];
        const row = document.querySelector<HTMLElement>('.account-row.is-selected');
        if (!account || !row) return;
        e.preventDefault();
        row.scrollIntoView({ block: 'nearest' });
        const rect = row.getBoundingClientRect();
        openRowMenu(account, rect.left + 18, rect.bottom);
      } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 1 : -1;
        const nextId = displayedIds[(selectedIndex + step + currentListLen) % currentListLen]!;
        if (nextId === displayedSelectedId) {
          document.querySelector('.account-row.is-selected')?.scrollIntoView({ block: 'nearest' });
        } else {
          scrollToSelection.current = true;
          setSelectedId(nextId);
        }
      } else if (e.key === 'Enter' && !loggingInId) {
        // Releasing Shift while holding Enter must not start a second, ordinary sign-in.
        if (e.repeat) {
          if (document.activeElement?.matches('.login-btn')) e.preventDefault();
          return;
        }
        const active = document.activeElement;
        if (active && active.tagName === 'BUTTON') return;
        e.preventDefault();
        if (mode === 'vault') {
          const target = filteredVault[selectedIndex];
          if (target) void handleLoginVault(target, e.shiftKey);
        } else {
          const target = filteredPc[selectedIndex];
          if (target) void handleLoginPc(target, e.shiftKey);
        }
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    modalOpen,
    confirmDeleteVault,
    guardPrompt,
    contextMenu,
    mode,
    currentListLen,
    displayedIds,
    displayedSelectedId,
    filteredVault,
    filteredPc,
    selectedIndex,
    openRowMenu,
    loggingInId,
    focusSearchWithAnimation,
    handleLoginVault,
    handleLoginPc,
  ]);

  const handleCancelLogin = () => {
    if (!cancelLabel) return;
    void window.steamDock.steam.cancelLogin();
  };

  const handleCheckVaultOne = async (account: SteamAccountView) => {
    if (checkingIds.has(account.id)) return;
    try {
      const res = await window.steamDock.steam.checkAccount(account.id);
      if (!res) return;
      if (res.status !== 'ok') {
        showToast(
          'err',
          `${account.label}: ${localizeCheckError(lang, res.error) ?? l('ошибка проверки', 'check failed')}`,
        );
      } else if (res.cooldown && !res.cooldown.isCalibration && res.cooldown.expiresAt > Date.now()) {
        const reason = describeCooldownReason(
          lang,
          res.cooldown.reasonCode,
          res.cooldown.cheatingPenaltyLevel,
        ).label;
        showToast('err', `${account.label}: ${reason}`);
      } else if (isCs2Banned(res)) {
        showToast(
          'err',
          `${account.label}: ${l('перманентный бан в CS2', 'permanent CS2 ban')}`,
        );
      } else if (res.accountLocked) {
        showToast(
          'err',
          `${account.label}: ${l('красная табличка (КТ)', 'account locked')}`,
        );
      } else if (!isCompleteCs2Check(res)) {
        showToast('err', account.label + ': ' + l('неполная проверка CS2', 'incomplete CS2 check'));
      } else {
        showToast(
          'ok',
          `${account.label}: ${l('в CS2 активных банов нет', 'no active CS2 bans')}`,
        );
      }
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : l('Ошибка проверки', 'Check error'));
    }
  };

  const handleCheckPcOne = async (account: PcSteamAccountView) => {
    if (checkingIds.has(account.steamId) || bulkCheck) return;
    try {
      const res = await window.steamDock.pc.check(account.steamId, account.login);
      if (isInvalidCheck(res)) {
        const errText =
          localizeCheckError(lang, res.error) ?? l('сессия истекла', 'session expired');
        showToast('err', `${account.login}: ${l('невалид', 'invalid')} (${errText})`);
      } else if (res.status !== 'ok') {
        if (isCheckCanceledError(res.error)) {
          showToast(
            'ok',
            l(`Проверка ${account.login} отменена`, `Check canceled for ${account.login}`),
          );
        } else {
          showToast(
            'err',
            `${account.login}: ${localizeCheckError(lang, res.error) ?? l('ошибка проверки', 'check failed')}`,
          );
        }
      } else if (res.cooldown && !res.cooldown.isCalibration && res.cooldown.expiresAt > Date.now()) {
        const reason = describeCooldownReason(
          lang,
          res.cooldown.reasonCode,
          res.cooldown.cheatingPenaltyLevel,
        ).label;
        showToast('err', `${account.login}: ${reason}`);
      } else if (isCs2Banned(res)) {
        showToast(
          'err',
          `${account.login}: ${l('перманентный бан в CS2', 'permanent CS2 ban')}`,
        );
      } else if (res.accountLocked) {
        showToast('err', account.login + ': ' + l('красная табличка (КТ)', 'account locked'));
      } else if (!isCompleteCs2Check(res)) {
        showToast(
          'err',
          `${account.login}: ${l('неполная проверка CS2', 'incomplete CS2 check')}`,
        );
      } else {
        showToast(
          'ok',
          `${account.login}: ${l('в CS2 активных банов нет', 'no active CS2 bans')}`,
        );
      }
      await refreshAll();
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : l('Ошибка проверки', 'Check error'));
    }
  };

  const showBulkCheckResult = (checked: number, results: Array<AccountCheckResult | null>) => {
    const flagged = results.filter((result) => hasActiveBanOrCooldown(result)).length;
    const invalid = results.filter(isInvalidCheck).length;
    const incomplete = results.filter((result) => !isInvalidCheck(result) && !isCompleteCs2Check(result)).length;
    const parts: string[] = [];
    if (flagged) parts.push(l('ограничений CS2 — ' + flagged, 'CS2 flagged: ' + flagged));
    if (invalid) parts.push(l('невалидных — ' + invalid, 'invalid: ' + invalid));
    if (incomplete) parts.push(l('неполных проверок — ' + incomplete, 'incomplete: ' + incomplete));
    const details = parts.length ? parts.join(', ') : l('в CS2 все чистые', 'all clean in CS2');
    showToast(parts.length ? 'err' : 'ok', l('Проверено ', 'Checked ') + checked + ' · ' + details);
  };

  const handleCheckAll = async () => {
    if (bulkCheck) return;
    if (mode === 'vault') {
      if (accounts.length === 0) return;
      setBulkCheck({ scope: 'vault', completed: 0, total: accounts.length });
      try {
        const summary = await window.steamDock.steam.checkAll();
        const fresh = (await refreshAll())?.accounts;
        if (summary.canceled) {
          showToast(
            'ok',
            l(
              `Проверка остановлена (${summary.checked}/${summary.total})`,
              `Check stopped (${summary.checked}/${summary.total})`,
            ),
          );
        } else if (fresh) {
          showBulkCheckResult(summary.checked, fresh.map((account) => account.lastCheck));
        }
      } catch (err) {
        showToast('err', err instanceof Error ? err.message : l('Ошибка проверки', 'Check error'));
      } finally {
        setBulkCheck(null);
        setCheckingIds(new Set());
      }
      return;
    }

    if (pcAccounts.length === 0) return;
    setBulkCheck({ scope: 'pc', completed: 0, total: pcAccounts.length });
    try {
      const summary = await window.steamDock.pc.checkAll();
      const freshPc = (await refreshAll())?.pcAccounts;
      if (summary.canceled) {
        showToast(
          'ok',
          l(
            `Проверка остановлена (${summary.checked}/${summary.total})`,
            `Check stopped (${summary.checked}/${summary.total})`,
          ),
        );
      } else if (freshPc) {
        showBulkCheckResult(summary.checked, freshPc.map((account) => account.lastCheck));
      }
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : l('Ошибка проверки', 'Check error'));
    } finally {
      setBulkCheck(null);
      setCheckingIds(new Set());
    }
  };

  const handleCancelCheck = () => {
    void window.steamDock.steam.cancelCheck();
  };

  const executeDeleteVault = async (account: SteamAccountView, keepGuard: boolean) => {
    setConfirmDeleteVault(null);
    setDeletingIds((prev) => new Set(prev).add(account.id));
    try {
      await new Promise((r) => setTimeout(r, 195));
      await window.steamDock.accounts.delete(account.id, { keepGuard });
      await refreshAll();
      void guardClock.refreshCodes();
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : l('Не удалось удалить аккаунт', 'Could not delete the account'));
      return;
    } finally {
      setDeletingIds((prev) => {
        const next = new Set(prev);
        next.delete(account.id);
        return next;
      });
    }
    showToast(
      'ok',
      keepGuard
        ? l(`Аккаунт удалён, maFile оставлен в Guard: ${account.label}`, `Account deleted, maFile kept in Guard: ${account.label}`)
        : l(`Удалён: ${account.label}`, `Deleted: ${account.label}`),
    );
  };

  const handleDeleteVault = (account: SteamAccountView) => {
    if (account.hasGuard) {
      setConfirmDeleteVault(account);
      return;
    }
    void executeDeleteVault(account, false);
  };

  const executeRemovePc = async () => {
    if (!confirmRemovePc || removingPcBusy) return;
    const target = confirmRemovePc;
    setRemovingPcBusy(true);
    try {
      const res = await window.steamDock.pc.remove(target.steamId, target.login);
      if (!res.ok && !res.removed) {
        if (res.rescan) {
          setConfirmRemovePc(null);
          await refreshPcList().catch(() => undefined);
        }
        showToast('err', res.error);
        return;
      }
      setConfirmRemovePc(null);
      setDeletingIds((prev) => new Set(prev).add(target.steamId));
      await new Promise((r) => setTimeout(r, 195));
      pcRefreshSeq.current++;
      setPcAccounts((prev) => prev.filter((row) => row.steamId !== target.steamId));
      setDeletingIds((prev) => {
        const next = new Set(prev);
        next.delete(target.steamId);
        return next;
      });
      const partialError = res.ok ? undefined : res.error;
      try {
        await refreshAll();
      } catch {
        const refreshError = l('Не удалось обновить список ПК', 'Could not refresh the PC accounts');
        showToast('err', partialError ? `${partialError} ${refreshError}` : refreshError);
        return;
      }
      if (partialError) showToast('err', partialError);
      else showToast('ok', l(`Убран из Steam: ${target.login}`, `Removed from Steam: ${target.login}`));
    } catch (err) {
      await refreshPcList().catch(() => undefined);
      showToast('err', err instanceof Error ? err.message : l('Не удалось удалить аккаунт с ПК', 'Failed to remove account from PC'));
    } finally {
      setRemovingPcBusy(false);
    }
  };

  const copyText = async (text: string, success: string, failure: string, expiresAt?: number): Promise<boolean> => {
    try {
      await window.steamDock.copyText(text, expiresAt === undefined ? undefined : { expiresAt });
      showToast('ok', success);
      return true;
    } catch {
      showToast('err', failure);
      return false;
    }
  };

  const handleCopyLogin = (login: string) => copyText(login,
    l(`Логин скопирован: ${login}`, `Copied login: ${login}`),
    l('Не удалось скопировать логин', 'Could not copy login'));

  const handleCopySteamId = (steamId: string) => copyText(steamId,
    l(`SteamID64 скопирован: ${steamId}`, `Copied SteamID64: ${steamId}`),
    l('Не удалось скопировать SteamID64', 'Could not copy SteamID64'));

  const handleCopyCs2Code = (code: string) => copyText(code,
    l(`Код CS2 скопирован: ${code}`, `Copied CS2 friend code: ${code}`),
    l('Не удалось скопировать код CS2', 'Could not copy CS2 friend code'));

  const copyGuardCode = (info: { code: string; expiresAt: number }) => copyText(info.code, guardCodeCopiedMessage(lang),
    l('Не удалось скопировать код Steam Guard. Попробуйте ещё раз.', 'Could not copy Steam Guard code. Try again.'),
    info.expiresAt);

  const copyDisplayedGuardCode = async (entryId: string, displayedCode: string): Promise<boolean> => {
    const info = guardClock.getCurrentCode(entryId);
    if (info?.code === displayedCode) return copyGuardCode(info);
    showToast('err', l('Код Steam Guard обновился. Попробуйте ещё раз.', 'The Steam Guard code changed. Try again.'));
    return false;
  };

  const handleCopyGuardCode = async (account: SteamAccountView): Promise<boolean> => {
    try {
      const info = await window.steamDock.accounts.guardCode(account.id);
      if (info) return copyGuardCode(info);
    } catch {
      // Report failures to obtain a fresh code below.
    }
    showToast('err', l('Не удалось получить код Guard', 'Could not get Steam Guard code'));
    return false;
  };

  const handleUpdateSettings = async (patch: Partial<AppSettings>) => {
    const settingsRevision = loginSettingsRevision.current;
    const saved = await trackSettingsSave(async () => {
      const next = await window.steamDock.settings.update(patch);
      if (next.language !== lang) {
        guardLanguageVersion.current++;
        setGuardResults({});
        setGuardSkippedIds(new Set());
      }
      applySettingsSnapshot(next, settingsRevision);
    }, patch.steamPath !== undefined);
    if (!saved) return false;
    try {
      await refreshAll();
      return true;
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : l('Не удалось обновить настройки', 'Could not update settings'));
      return false;
    }
  };

  const handleToggleLoginSetting = async (setting: LoginSetting) => {
    if (loginSettingSavePending.current) return;
    loginSettingSavePending.current = true;
    setSavingLoginSetting(true);
    try {
      await trackSettingsSave(async () => {
        const next = await window.steamDock.settings.update({ [setting]: !settings[setting] });
        loginSettingsRevision.current++;
        setSettings((current) => ({ ...current, ...loginSettings(next) }));
      });
    } finally {
      loginSettingSavePending.current = false;
      setSavingLoginSetting(false);
    }
  };

  const handleSelectSteamPath = async (path: string | null) => {
    if (!(await handleUpdateSettings({ steamPath: path }))) return;
    showToast(
      'ok',
      path
        ? l(`Папка Steam: ${path}`, `Steam folder: ${path}`)
        : l('Включён автопоиск папки Steam', 'Steam folder auto-detect enabled'),
    );
  };

  const handlePickSteamFolder = async () => {
    const res = await window.steamDock.steam.pickDir();
    if (res.canceled || !res.path) return;
    if (!res.valid) {
      showToast('err', l('В выбранной папке не найден Steam.exe', 'Steam.exe not found in selected folder'));
      return;
    }
    if (!(await handleUpdateSettings({ steamPath: res.path }))) return;
    showToast('ok', l(`Выбрана папка Steam: ${res.path}`, `Selected Steam folder: ${res.path}`));
  };

  const handleRemoveSavedSteamPath = async (dir: string) => {
    const settingsRevision = loginSettingsRevision.current;
    const saved = await trackSettingsSave(async () => {
      const next = await window.steamDock.steam.removeSavedDir(dir);
      applySettingsSnapshot(next, settingsRevision);
    }, true);
    if (!saved) return;
    try {
      await refreshAll();
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : l('Не удалось обновить папки Steam', 'Could not refresh Steam folders'));
    }
  };

  const handleClearSession = async () => {
    try {
      const res = await window.steamDock.steam.clearSession();
      if (!res.ok) {
        showToast('err', res.message ?? l('Не удалось сбросить сессию', 'Failed to clear session'));
        return;
      }
      await refreshAll();
      showToast('ok', l('Сессия Steam сброшена', 'Steam session cleared'));
    } catch (err) {
      showToast('err', err instanceof Error ? err.message : l('Не удалось сбросить сессию', 'Failed to clear session'));
    }
  };

  const activeUserLower = steamStatus?.activeUser?.toLowerCase() ?? null;
  const hasBothKinds = useMemo(() => {
    let tok = false;
    let pwd = false;
    for (const a of accounts) {
      if (a.authKind === 'token') tok = true;
      else pwd = true;
    }
    return tok && pwd;
  }, [accounts]);

  const activeCount = mode === 'vault' ? accounts.length : mode === 'pc' ? pcAccounts.length : guardEntries.length;

  return (
    <I18nProvider lang={lang}>
    <div className="app-shell">
      <TitleBar
        inert={modalOpen}
        mode={mode}
        showCheckAll={mode !== 'guard' && activeCount > 0}
        bulkCheck={bulkCheck}
        checkDisabled={loggingInId !== null}
        onCheckAll={() => void handleCheckAll()}
        onCancelCheck={handleCancelCheck}
        guardRefresh={guardRefresh}
        showGuardRefresh={guardEntries.length > 0}
        onGuardRefreshAll={() => void handleGuardRefreshAll()}
        onCancelGuardRefresh={handleCancelGuardRefresh}
        onImportGuard={() => setGuardImportSeq((s) => s + 1)}
        onAdd={() => {
          setEditing(null);
          setAddModal({ open: true, tab: 'token' });
        }}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      <div className="workspace-body" inert={modalOpen}>
        <ModeRail
          mode={mode}
          vaultCount={accounts.length}
          pcCount={pcAccounts.length}
          guardCount={guardEntries.length}
          vaultBannedCount={vaultBannedCount}
          pcBannedCount={pcBannedCount}
          guardPendingCount={guardTotalPending}
          onChange={switchMode}
        />

        <main key={mode} className={`main-content mode-pane-anim ${mode === 'guard' ? 'is-guard' : ''}`}>
          {loadError ? (
            <div className="empty-state" role="alert">
              <AlertCircle size={24} aria-hidden="true" />
              <h1 className="empty-title">{l('Не удалось загрузить аккаунты', 'Could not load accounts')}</h1>
              <p className="empty-desc">{loadError}</p>
              <button type="button" className="btn btn-secondary" onClick={() => void loadAccounts()}>
                {l('Повторить', 'Retry')}
              </button>
            </div>
          ) : mode === 'pc' && pcLoadError ? (
            <div className="empty-state" role="alert">
              <AlertCircle size={24} aria-hidden="true" />
              <h1 className="empty-title">{l('Не удалось обновить список ПК', 'Could not refresh the PC accounts')}</h1>
              <p className="empty-desc">{pcLoadError}</p>
              <button type="button" className="btn btn-secondary" onClick={() => void rescanPc()}>
                {l('Повторить', 'Retry')}
              </button>
            </div>
          ) : mode === 'guard' ? (
            <GuardView
              accounts={accounts}
              pcAccounts={pcAccounts}
              entries={guardEntries}
              unlinkedAccounts={unlinkedAccounts}
              clock={guardClock}
              resultsMap={guardResults}
              skippedIds={guardSkippedIds}
              onFetchResult={handleFetchGuardResult}
              onRemoveConfirmationLocal={handleRemoveGuardConfirmations}
              onRemoveLoginLocal={handleRemoveGuardLogin}
              refreshingAll={guardRefresh}
              onRefreshAll={() => void handleGuardRefreshAll()}
              initialFocusEntryId={guardFocusId}
              onConsumedFocus={() => setGuardFocusId(null)}
              importTriggerSeq={guardImportSeq}
              searchRef={guardSearchRef}
              onReloadVault={async () => { await refreshAll(); }}
              onLaunchAccount={handleLoginVault}
              onLaunchPcAccount={handleLoginPc}
              workshopEnabled={settings.unsubscribeWorkshopOnLogin}
              launchBusy={loggingInId !== null}
              onToast={showToast}
              onCopyCs2Code={handleCopyCs2Code}
              onCopyGuardCode={copyDisplayedGuardCode}
              onSearchChange={() => setContextMenu(null)}
              onPinMenu={(account, x, y) => setContextMenu({
                seq: ++contextMenuSeq.current, kind: 'guard', source: account.source,
                id: account.id, pinKey: account.pinKey, x, y,
              })}
              appModalOpen={appModalOpen}
              onModalStateChange={setGuardModalOpen}
            />
          ) : mode === 'vault' ? (
            accounts.length === 0 ? (
              <div className="empty-state">
                <div className="empty-emblem" aria-hidden="true">
                  <svg width="20" height="20" viewBox="0 0 16 16" fill="none">
                    <circle cx="8" cy="8" r="5.5" stroke="currentColor" strokeWidth="1.4" />
                    <circle cx="8" cy="8" r="2" fill="currentColor" />
                    <path
                      d="M2.6 11.4L6.3 9.2"
                      stroke="currentColor"
                      strokeWidth="1.4"
                      strokeLinecap="round"
                    />
                  </svg>
                </div>
                <h1 className="empty-title">
                  {l('Добавьте первый аккаунт Steam', 'Add your first Steam account')}
                </h1>
                <p className="empty-desc">
                  {l(
                    'Вход в один клик и проверка CS2 на VAC Live и временные блокировки. Все секреты шифруются локально через Windows DPAPI.',
                    'One-click Steam switching and CS2 VAC Live / cooldown checks. Credentials are encrypted locally with Windows DPAPI.',
                  )}
                </p>
                <div className="empty-grid">
                  <button
                    type="button"
                    className="empty-action-card accent"
                    style={{ '--card-i': 0 } as React.CSSProperties}
                    onMouseMove={handleSpotlightMove}
                    onClick={() => {
                      setEditing(null);
                      setAddModal({ open: true, tab: 'token' });
                    }}
                  >
                    <span className="empty-action-icon">
                      <KeyRound size={15} />
                    </span>
                    <span className="empty-action-title">{l('По токену', 'Token')}</span>
                    <span className="empty-action-sub">
                      {l(
                        'Вход по JWT без пароля и Steam Guard',
                        'Sign in via JWT without password or Steam Guard',
                      )}
                    </span>
                  </button>

                  <button
                    type="button"
                    className="empty-action-card"
                    style={{ '--card-i': 1 } as React.CSSProperties}
                    onMouseMove={handleSpotlightMove}
                    onClick={() => {
                      setEditing(null);
                      setAddModal({ open: true, tab: 'password' });
                    }}
                  >
                    <span className="empty-action-icon">
                      <Lock size={15} />
                    </span>
                    <span className="empty-action-title">{l('Логин и пароль', 'Password')}</span>
                    <span className="empty-action-sub">
                      {l(
                        'Поддержка maFile и живых кодов 2FA',
                        'maFile support with live 2FA codes',
                      )}
                    </span>
                  </button>

                  <button
                    type="button"
                    className="empty-action-card"
                    style={{ '--card-i': 2 } as React.CSSProperties}
                    onMouseMove={handleSpotlightMove}
                    onClick={() => {
                      setEditing(null);
                      setAddModal({ open: true, tab: 'bulk' });
                    }}
                  >
                    <span className="empty-action-icon">
                      <ListPlus size={15} />
                    </span>
                    <span className="empty-action-title">{l('Списком', 'Bulk import')}</span>
                    <span className="empty-action-sub">
                      {l(
                        'Импорт строк login:token и login:pass',
                        'Import login:token and login:pass lines',
                      )}
                    </span>
                  </button>
                </div>
                <div className="empty-hint-row">
                  <span>{l('Быстрое добавление', 'Quick add')}</span>
                  <kbd className="kbd">Ctrl N</kbd>
                  {pcAccounts.length > 0 && (
                    <>
                      <span style={{ opacity: 0.4 }}>·</span>
                      <button
                        type="button"
                        className="inline-link"
                        onClick={() => switchMode('pc')}
                      >
                        {l(`Найдено на ПК: ${pcAccounts.length}`, `Found on PC: ${pcAccounts.length}`)}
                      </button>
                    </>
                  )}
                </div>
              </div>
            ) : (
              <>
                <div className={`command-bar ${searchPulsing ? 'search-pulsing' : ''}`}>
                  {searchPulsing && (
                    <span key={searchPulseSeq} className="command-bar-sweep" aria-hidden="true" />
                  )}
                  <Search size={15} className="command-search-icon" />
                  <input
                    ref={searchRef}
                    type="text"
                    className="command-input"
                    value={search}
                    onChange={(e) => changeSearch(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === 'Escape') {
                        e.preventDefault();
                        if (search) changeSearch('');
                        else e.currentTarget.blur();
                      }
                    }}
                    placeholder={l(
                      'Поиск по логину, нику, заметке или SteamID…',
                      'Search by login, nickname, note, or SteamID…',
                    )}
                    aria-label={l('Поиск аккаунта', 'Search accounts')}
                  />
                  {search && (
                    <button
                      type="button"
                      className="icon-btn"
                      style={{ width: 24, height: 24 }}
                      onClick={() => changeSearch('')}
                      aria-label={l('Очистить поиск', 'Clear search')}
                    >
                      <X size={13} />
                    </button>
                  )}
                  {vaultBannedCount > 0 && (
                    <button
                      type="button"
                      className={`ban-filter-pill ${onlyBanned ? 'active' : ''}`}
                      onClick={() => {
                        setOnlyBanned((v) => !v);
                        setOnlyInvalid(false);
                        setSelectedId(null);
                      }}
                    >
                      <span className="ban-filter-dot" />
                      <span>
                        {l('С баном', 'Banned')} {vaultBannedCount}
                      </span>
                    </button>
                  )}
                  {vaultInvalidCount > 0 && (
                    <button
                      type="button"
                      className={`ban-filter-pill invalid-pill ${onlyInvalid ? 'active' : ''}`}
                      onClick={() => {
                        setOnlyInvalid((v) => !v);
                        setOnlyBanned(false);
                        setSelectedId(null);
                      }}
                    >
                      <span className="ban-filter-dot" />
                      <span>
                        {l('Невалид', 'Invalid')} {vaultInvalidCount}
                      </span>
                    </button>
                  )}
                  {hasBothKinds && (
                    <div
                      className="segment-group"
                      role="tablist"
                      aria-label={l('Фильтр типа входа', 'Auth type filter')}
                    >
                      <span
                        className="segment-thumb"
                        style={{
                          transform: `translateX(${
                            (filterKind === 'all' ? 0 : filterKind === 'token' ? 1 : 2) * 100
                          }%)`,
                        }}
                        aria-hidden="true"
                      />
                      {(
                        [
                          ['all', l('Все', 'All')],
                          ['token', l('Токен', 'Token')],
                          ['password', l('Пароль', 'Password')],
                        ] as const
                      ).map(([id, label]) => (
                        <button
                          key={id}
                          type="button"
                          role="tab"
                          aria-selected={filterKind === id}
                          className={`segment-btn ${filterKind === id ? 'active' : ''}`}
                          onClick={() => {
                            setFilterKind(id);
                            setSelectedId(null);
                          }}
                        >
                          {label}
                        </button>
                      ))}
                    </div>
                  )}
                  {!search && <kbd className="kbd">Ctrl F</kbd>}
                </div>

                {filteredVault.length === 0 ? (
                  <div className="empty-state">
                    <h2 className="empty-title" style={{ fontSize: 16 }}>
                      {l('Ничего не найдено', 'Nothing found')}
                    </h2>
                    <p className="empty-desc" style={{ marginBottom: 16 }}>
                      {l(
                        'По текущему фильтру аккаунтов нет.',
                        'No accounts match the current filter.',
                      )}
                    </p>
                    <button
                      type="button"
                      className="btn btn-secondary"
                      onClick={() => {
                        changeSearch('');
                        setFilterKind('all');
                        setOnlyBanned(false);
                        setOnlyInvalid(false);
                      }}
                    >
                      {l('Сбросить фильтр', 'Reset filter')}
                    </button>
                  </div>
                ) : (
                  <div className="account-list">
                    {filteredVault.map((acc, idx) => (
                      <AccountRow
                        key={acc.id}
                        index={idx}
                        account={acc}
                        isActiveSteamUser={activeUserLower === acc.login.toLowerCase()}
                        isSelected={idx === selectedIndex}
                        isDeleting={deletingIds.has(acc.id)}
                        isChecking={checkingIds.has(acc.id)}
                        guardCode={guardClock.codes[acc.id] ?? null}
                        guardTimeOffsetSec={guardClock.timeOffsetSec}
                        onCopyGuardCode={(code) => copyDisplayedGuardCode(acc.id, code)}
                        pendingConfirmations={guardPendingById[acc.id] ?? 0}
                        loginProgress={loggingInId === acc.id ? loginProgress : null}
                        anyBusy={loggingInId !== null}
                        onSelect={() => setSelectedId(acc.id)}
                        workshopEnabled={settings.unsubscribeWorkshopOnLogin}
                        onLogin={handleLoginVault}
                        onCancelLogin={handleCancelLogin}
                        onCheck={(a) => void handleCheckVaultOne(a)}
                        onOpenGuard={(a) => openAccountInGuard(a.id)}
                        onEdit={(a) => {
                          setEditing(a);
                          setAddModal({ open: true, tab: a.authKind });
                        }}
                        onDelete={(a) => handleDeleteVault(a)}
                        onCopyLogin={handleCopyLogin}
                        onContextMenu={(e, a) => openRowMenu(a, e.clientX, e.clientY)}
                      />
                    ))}
                  </div>
                )}
              </>
            )
          ) : pcAccounts.length === 0 ? (
            <div className="empty-state">
              <div className="empty-emblem" aria-hidden="true">
                <Monitor size={20} />
              </div>
              <h1 className="empty-title">
                {steamStatus?.found
                  ? l('На этом ПК аккаунтов Steam нет', 'No Steam accounts on this PC')
                  : l('Папка Steam не найдена', 'Steam folder not found')}
              </h1>
              <p className="empty-desc">
                {steamStatus?.found
                  ? l(
                      'Файл loginusers.vdf пуст. Войдите в любой аккаунт в Steam и нажмите «Обновить».',
                      'loginusers.vdf is empty. Sign in to any account in Steam and click Rescan.',
                    )
                  : l(
                      'Выберите папку, где установлен Steam.exe, через нижнюю панель слева.',
                      'Select the folder containing Steam.exe using the bottom-left bar.',
                    )}
              </p>
              <div style={{ display: 'flex', gap: 8 }}>
                {steamStatus?.found ? (
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => void rescanPc(true)}
                  >
                    <RefreshCw size={13.5} className={scanningPc ? 'spin' : ''} />
                    <span>{l('Пересканировать', 'Rescan')}</span>
                  </button>
                ) : (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void handlePickSteamFolder()}
                  >
                    {l('Выбрать папку Steam', 'Select Steam folder')}
                  </button>
                )}
              </div>
            </div>
          ) : (
            <>
              <div className={`command-bar ${searchPulsing ? 'search-pulsing' : ''}`}>
                {searchPulsing && (
                  <span key={searchPulseSeq} className="command-bar-sweep" aria-hidden="true" />
                )}
                <Search size={15} className="command-search-icon" />
                <input
                  ref={searchRef}
                  type="text"
                  className="command-input"
                  value={search}
                  onChange={(e) => changeSearch(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') {
                      e.preventDefault();
                      if (search) changeSearch('');
                      else e.currentTarget.blur();
                    }
                  }}
                  placeholder={l(
                    'Поиск среди аккаунтов Steam на этом ПК…',
                    'Search Steam accounts on this PC…',
                  )}
                  aria-label={l('Поиск аккаунта на ПК', 'Search PC accounts')}
                />
                {search && (
                  <button
                    type="button"
                    className="icon-btn"
                    style={{ width: 24, height: 24 }}
                    onClick={() => changeSearch('')}
                    aria-label={l('Очистить поиск', 'Clear search')}
                  >
                    <X size={13} />
                  </button>
                )}
                {pcBannedCount > 0 && (
                  <button
                    type="button"
                    className={`ban-filter-pill ${onlyBanned ? 'active' : ''}`}
                    onClick={() => {
                      setOnlyBanned((v) => !v);
                      setOnlyInvalid(false);
                      setSelectedId(null);
                    }}
                  >
                    <span className="ban-filter-dot" />
                    <span>
                      {l('С баном', 'Banned')} {pcBannedCount}
                    </span>
                  </button>
                )}
                {pcInvalidCount > 0 && (
                  <button
                    type="button"
                    className={`ban-filter-pill invalid-pill ${onlyInvalid ? 'active' : ''}`}
                    onClick={() => {
                      setOnlyInvalid((v) => !v);
                      setOnlyBanned(false);
                      setSelectedId(null);
                    }}
                  >
                    <span className="ban-filter-dot" />
                    <span>
                      {l('Невалид', 'Invalid')} {pcInvalidCount}
                    </span>
                  </button>
                )}
                <Tooltip
                  title={l('Пересканировать папку Steam', 'Rescan Steam folder')}
                  placement="bottom"
                  align="right"
                >
                  <button
                    type="button"
                    className="icon-btn"
                    style={{ width: 26, height: 26 }}
                    onClick={() => void rescanPc(true)}
                    aria-label={l('Пересканировать папку Steam', 'Rescan Steam folder')}
                  >
                    <RefreshCw size={13.5} className={scanningPc ? 'spin' : ''} />
                  </button>
                </Tooltip>
                {!search && <kbd className="kbd">Ctrl F</kbd>}
              </div>

              {filteredPc.length === 0 ? (
                <div className="empty-state">
                  <h2 className="empty-title" style={{ fontSize: 16 }}>
                    {l('Ничего не найдено', 'Nothing found')}
                  </h2>
                  <p className="empty-desc" style={{ marginBottom: 16 }}>
                    {l(
                      'По текущему фильтру аккаунтов на ПК нет.',
                      'No PC accounts match the current filter.',
                    )}
                  </p>
                  <button
                    type="button"
                    className="btn btn-secondary"
                    onClick={() => {
                      changeSearch('');
                      setOnlyBanned(false);
                      setOnlyInvalid(false);
                    }}
                  >
                    {l('Сбросить фильтр', 'Reset filter')}
                  </button>
                </div>
              ) : (
                <div className="account-list">
                  {filteredPc.map((acc, idx) => (
                    <PcAccountRow
                      key={acc.steamId}
                      index={idx}
                      account={acc}
                      isActiveSteamUser={
                        activeUserLower !== null
                          ? activeUserLower === acc.login.toLowerCase()
                          : acc.mostRecent
                      }
                      isSelected={idx === selectedIndex}
                      isDeleting={deletingIds.has(acc.steamId)}
                      isChecking={checkingIds.has(acc.steamId)}
                      showCancelCheck={!bulkCheck}
                      loginProgress={loggingInId === acc.steamId ? loginProgress : null}
                      anyBusy={loggingInId !== null}
                      onSelect={() => setSelectedId(acc.steamId)}
                      workshopEnabled={settings.unsubscribeWorkshopOnLogin}
                      onLogin={handleLoginPc}
                      onCancelLogin={handleCancelLogin}
                      onCheck={(a) => void handleCheckPcOne(a)}
                      onCancelCheck={handleCancelCheck}
                      onLinkToken={(a) => {
                        setEditing(null);
                        setAddModal({ open: true, tab: 'token', initialLogin: a.login });
                      }}
                      onDelete={(a) => setConfirmRemovePc(a)}
                      onCopyLogin={handleCopyLogin}
                      onContextMenu={(e, a) => openRowMenu(a, e.clientX, e.clientY)}
                    />
                  ))}
                </div>
              )}
            </>
          )}
        </main>
      </div>

      <footer className="statusbar">
        <SteamPathPopover
          settings={settings}
          status={steamStatus}
          onSelectPath={handleSelectSteamPath}
          onPickFolder={handlePickSteamFolder}
          onRemoveSaved={handleRemoveSavedSteamPath}
        />

        <div className="status-right">
          {updates && (updates.notify || updates.status === 'downloading' || updates.status === 'ready') && (
            <button type="button" className="status-chip update-chip" disabled={modalOpen}
              onClick={() => {
                updatesOpenedFromSettings.current = false;
                setUpdatesOpen(true);
              }}>
              {updates.status === 'downloading' ? l('Загрузка обновления', 'Downloading update')
                : updates.status === 'ready' ? l('Готово к установке', 'Ready to install')
                : l('Доступно обновление', 'Update available')}
            </button>
          )}
          {(settings.unsubscribeWorkshopOnLogin || unsubscribing) && (
            <Tooltip
              title={workshopAction}
              description={unsubscribing ? undefined : l(
                'Shift+Enter или Shift+клик по «Войти» — без отписки. Чтобы сохранить исключение, нажмите на аккаунт правой кнопкой.',
                'Use Shift+Enter or Shift+click Sign in to keep subscriptions once. Right-click an account to save an exception.',
              )}
              placement="top"
              align="right"
            >
              <button
                type="button"
                className="status-chip workshop-chip"
                disabled={modalOpen || !cancelLabel}
                aria-label={workshopAction}
                onClick={unsubscribing ? handleCancelLogin : () => setSettingsOpen(true)}
              >
                {unsubscribing && cancelLabel ? <X size={13} /> : <ListMinus size={13} />}
                <span aria-live="polite">{workshopStatus}</span>
              </button>
            </Tooltip>
          )}
          <Tooltip
            title={
              settings.steamInvisible
                ? l('Невидимка: включена', 'Invisible: on')
                : l('Невидимка: выключена', 'Invisible: off')
            }
            description={steamInvisibleDescription(settings.steamInvisible, lang)}
            placement="top"
            align="right"
          >
            <button
              type="button"
              className={`status-chip ${settings.steamInvisible ? 'on' : ''}`}
              disabled={savingLoginSetting}
              onClick={() => void handleToggleLoginSetting('steamInvisible')}
              aria-pressed={settings.steamInvisible}
            >
              <EyeOff size={12.5} />
              <span>{l('Невидимка', 'Invisible')}</span>
            </button>
          </Tooltip>
          <span className="status-count">
            {mode === 'vault'
              ? pluralAccounts(accounts.length, lang)
              : mode === 'pc'
                ? l(
                    `На ПК: ${pluralAccounts(pcAccounts.length, lang)}`,
                    `On PC: ${pluralAccounts(pcAccounts.length, lang)}`,
                  )
                : guardTotalPending > 0
                  ? `${pluralGuards(guardEntries.length, lang)} · ${pluralConfirmations(guardTotalPending, lang)}`
                  : pluralGuards(guardEntries.length, lang)}
          </span>
        </div>
      </footer>

      {addModal.open && (
        <AddAccountModal
          initialTab={addModal.tab}
          initialLogin={addModal.initialLogin}
          editing={editing}
          standaloneGuards={standaloneGuards}
          onClose={() => {
            setAddModal((s) => ({ ...s, open: false, initialLogin: undefined }));
            setEditing(null);
          }}
          onSaved={(msg, keepOpen) => {
            if (!keepOpen) {
              setAddModal((s) => ({ ...s, open: false, initialLogin: undefined }));
              setEditing(null);
            }
            void guardClock.refreshCodes();
            void refreshAll().catch(() => showToast('err', l(
              'Изменения сохранены, но не удалось обновить списки',
              'Changes saved, but the account lists could not be refreshed',
            )));
            showToast('ok', msg);
          }}
        />
      )}

      {confirmDeleteVault && (
        <div
          className="modal-backdrop"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget) setConfirmDeleteVault(null);
          }}
        >
          <div className="modal" style={{ maxWidth: 430 }}>
            <div className="modal-header">
              <h2 className="modal-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Shield size={15} style={{ color: 'var(--amber)' }} />
                <span>{l('Сохранить .maFile в Guard?', 'Keep .maFile in Guard?')}</span>
              </h2>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setConfirmDeleteVault(null)}
              >
                <X size={15} />
              </button>
            </div>
            <div className="modal-body">
              <p style={{ fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
                {lang === 'ru' ? (
                  <>
                    К аккаунту <strong style={{ color: 'var(--text-primary)' }}>{confirmDeleteVault.label}</strong>{' '}
                    привязан Steam Guard (<code className="mono">.maFile</code>). Можно удалить только данные входа,
                    оставив аутентификатор как standalone в разделе <strong>Guard</strong>.
                  </>
                ) : (
                  <>
                    Account <strong style={{ color: 'var(--text-primary)' }}>{confirmDeleteVault.label}</strong>{' '}
                    has a linked Steam Guard (<code className="mono">.maFile</code>). You can remove only the
                    sign-in credentials and keep the authenticator as standalone in <strong>Guard</strong>.
                  </>
                )}
              </p>
              <p className="field-hint">
                {l(
                  'Защита Steam Guard на серверах Steam в обоих случаях не отключается.',
                  'Steam Guard on Valve servers is not disabled in either case.',
                )}
              </p>
            </div>
            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setConfirmDeleteVault(null)}
              >
                {l('Отмена', 'Cancel')}
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => void executeDeleteVault(confirmDeleteVault, false)}
              >
                {l('Удалить всё', 'Delete all')}
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void executeDeleteVault(confirmDeleteVault, true)}
              >
                {l('Оставить maFile', 'Keep maFile')}
              </button>
            </div>
          </div>
        </div>
      )}

      {confirmRemovePc && (
        <div
          className="modal-backdrop"
          onMouseDown={(e) => {
            if (e.target === e.currentTarget && !removingPcBusy) setConfirmRemovePc(null);
          }}
        >
          <div className="modal" style={{ maxWidth: 410 }}>
            <div className="modal-header">
              <h2 className="modal-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                <Trash2 size={15} style={{ color: 'var(--danger)' }} />
                <span>{l('Удалить из Steam на ПК?', 'Remove from Steam on PC?')}</span>
              </h2>
              <button
                type="button"
                className="icon-btn"
                onClick={() => setConfirmRemovePc(null)}
                disabled={removingPcBusy}
              >
                <X size={15} />
              </button>
            </div>
            <div className="modal-body">
              <p style={{ fontSize: 13, color: 'var(--text-secondary)', lineHeight: 1.5 }}>
                {lang === 'ru' ? (
                  <>
                    Аккаунт <strong style={{ color: 'var(--text-primary)' }}>{confirmRemovePc.login}</strong>{' '}
                    будет удалён из списка входа Steam (
                    <code className="mono">loginusers.vdf</code>,{' '}
                    <code className="mono">config.vdf</code>) вместе с его сохранённой сессией. Steam
                    при этом закроется.
                  </>
                ) : (
                  <>
                    Account <strong style={{ color: 'var(--text-primary)' }}>{confirmRemovePc.login}</strong>{' '}
                    will be removed from Steam&apos;s login list (
                    <code className="mono">loginusers.vdf</code>,{' '}
                    <code className="mono">config.vdf</code>) along with its cached session. Steam
                    will be closed.
                  </>
                )}
              </p>
              <p className="field-hint">
                {lang === 'ru' ? (
                  <>
                    Конфиги игр (<code className="mono">userdata</code>) и сохранённая запись во вкладке
                    «Токены» (если она есть) останутся нетронутыми.
                  </>
                ) : (
                  <>
                    Game configs (<code className="mono">userdata</code>) and any entry in the
                    Tokens tab stay untouched.
                  </>
                )}
              </p>
            </div>
            <div className="modal-footer">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => setConfirmRemovePc(null)}
                disabled={removingPcBusy}
              >
                {l('Отмена', 'Cancel')}
              </button>
              <button
                type="button"
                className="btn btn-danger"
                onClick={() => void executeRemovePc()}
                disabled={removingPcBusy}
              >
                {removingPcBusy
                  ? l('Удаление…', 'Removing…')
                  : l('Удалить с ПК', 'Remove from PC')}
              </button>
            </div>
          </div>
        </div>
      )}

      {settingsOpen && (
        <SettingsModal
          version={updates?.currentVersion}
          onOpenUpdates={() => {
            updatesOpenedFromSettings.current = true;
            setSettingsOpen(false);
            setUpdatesOpen(true);
          }}
          settings={settings}
          steamStatus={steamStatus}
          savingLoginSetting={savingLoginSetting}
          onToggleLoginSetting={handleToggleLoginSetting}
          onUpdate={handleUpdateSettings}
          onPickFolder={handlePickSteamFolder}
          onClearSession={handleClearSession}
          onClose={() => setSettingsOpen(false)}
        />
      )}

      {updatesOpen && !guardPrompt && (
        <UpdateDialog state={updates} onClose={() => {
          setUpdatesOpen(false);
          if (updatesOpenedFromSettings.current) setSettingsOpen(true);
        }} />
      )}

      {guardPrompt && (
        <GuardCodePrompt
          key={guardPrompt.requestId}
          request={guardPrompt}
          onSubmit={(code) => {
            void window.steamDock.steam.replyGuard({ requestId: guardPrompt.requestId, code })
              .catch((err) => showToast('err', err instanceof Error ? err.message : String(err)));
          }}
          onCancel={() => {
            void window.steamDock.steam.replyGuard({ requestId: guardPrompt.requestId, code: null })
              .catch((err) => showToast('err', err instanceof Error ? err.message : String(err)));
          }}
        />
      )}

      {contextMenu &&
        (() => {
          const menuSeq = contextMenu.seq;
          const closeMenu = () => setContextMenu((cur) => (cur?.seq === menuSeq ? null : cur));
          const target = contextMenu.account;
          const pinned = target.pinnedAt !== null;
          const pinAction = (request: AccountPinRequest): ContextMenuEntry => ({
            kind: 'item',
            id: 'pin-account',
            label: pinned ? l('Открепить аккаунт', 'Unpin account') : l('Закрепить аккаунт', 'Pin account'),
            icon: pinned ? <PinOff size={14} /> : <Pin size={14} />,
            disabled: pendingPins.has(request.expectedKey),
            onClick: () => void handleSetPin(request),
          });
          const pin = { expectedKey: target.pinKey, pinned: !pinned };
          if (contextMenu.kind === 'guard') {
            const acc = contextMenu.account;
            const request: AccountPinRequest = acc.source === 'pc'
              ? { ...pin, source: 'pc', id: acc.id.slice(3) }
              : { ...pin, source: acc.source === 'vault' ? 'vault' : 'guard', id: acc.id, expectedLogin: acc.login };
            return (
              <ContextMenu
                key={`context-menu-${menuSeq}`}
                x={contextMenu.x}
                y={contextMenu.y}
                headerTitle={acc.label}
                headerSubtitle={acc.label !== acc.login ? acc.login : undefined}
                items={[pinAction(request)]}
                onClose={closeMenu}
              />
            );
          }
          const loginTarget = contextMenu.account;
          const loginId = 'id' in loginTarget ? loginTarget.id : loginTarget.steamId;
          const isLogging = loggingInId === loginId;
          const anyBusy = loggingInId !== null;
          const isChecking = checkingIds.has(loginId);
          const keep = settings.unsubscribeWorkshopOnLogin && loginTarget.keepWorkshopSubscriptions;
          const signIn = (skipWorkshop = false) => {
            if (contextMenu.kind === 'vault') void handleLoginVault(contextMenu.account, skipWorkshop);
            else void handleLoginPc(contextMenu.account, skipWorkshop);
          };
          const loginItems: ContextMenuEntry[] = isLogging ? [{
            kind: 'item',
            id: 'cancel-login',
            label: cancelLabel ?? workshopStatus,
            icon: cancelLabel ? <X size={14} /> : <ListMinus size={14} />,
            disabled: !cancelLabel,
            onClick: handleCancelLogin,
          }] : [{
            kind: 'item',
            id: 'login',
            label: settings.unsubscribeWorkshopOnLogin
              ? getWorkshopLoginLabel(keep, lang)
              : l('Войти в Steam', 'Sign in to Steam'),
            icon: <LogIn size={14} />,
            accent: true,
            disabled: anyBusy,
            hint: 'Enter',
            onClick: signIn,
          }];
          if (settings.unsubscribeWorkshopOnLogin && !isLogging) {
            if (!keep) loginItems.push({
              kind: 'item',
              id: 'skip-workshop',
              label: getWorkshopLoginLabel(true, lang),
              icon: <Shield size={14} />,
              hint: 'Shift+Enter',
              disabled: anyBusy,
              onClick: () => signIn(true),
            });
            loginItems.push({
              kind: 'item',
              id: 'workshop-preference',
              label: keep
                ? l('Убрать из исключений', 'Remove Workshop exception')
                : l('Всегда без отписки', 'Always keep subscriptions'),
              icon: keep ? <ShieldOff size={14} /> : <ShieldCheck size={14} />,
              disabled: anyBusy || savingWorkshopPreference,
              onClick: () => void handleWorkshopPreference({
                source: contextMenu.kind,
                id: loginId,
                expectedKey: loginTarget.pinKey,
                expectedLogin: loginTarget.login,
                keep: !keep,
              }),
            });
          }
          const cs2FriendCode = encodeCs2FriendCode(loginTarget.steamId);
          const copyCs2Code: ContextMenuEntry | null = cs2FriendCode ? {
            kind: 'item',
            id: 'copy-cs2-code',
            label: l('Скопировать код CS2', 'Copy CS2 friend code'),
            icon: <UserRoundPlus size={14} />,
            hint: cs2FriendCode,
            onClick: () => void handleCopyCs2Code(cs2FriendCode),
          } : null;

          if (contextMenu.kind === 'vault') {
            const acc = contextMenu.account;
            const items: ContextMenuEntry[] = [
              ...loginItems,
              pinAction({ ...pin, source: 'vault', id: acc.id, expectedLogin: acc.login }),
              {
                kind: 'item',
                id: 'check',
                label: isChecking
                  ? l('Проверка…', 'Checking…')
                  : l('Проверить баны CS2', 'Check CS2 bans'),
                icon: <ShieldCheck size={14} />,
                disabled: isChecking || isLogging,
                onClick: () => void handleCheckVaultOne(acc),
              },
              { kind: 'divider', id: 'div-copy' },
              {
                kind: 'item',
                id: 'copy-login',
                label: l('Скопировать логин', 'Copy login'),
                icon: <Copy size={14} />,
                onClick: () => handleCopyLogin(acc.login),
              },
              ...(acc.steamId
                ? [
                    {
                      kind: 'item' as const,
                      id: 'copy-sid',
                      label: l('Скопировать SteamID64', 'Copy SteamID64'),
                      icon: <Fingerprint size={14} />,
                      onClick: () => handleCopySteamId(acc.steamId!),
                    },
                  ]
                : []),
              ...(copyCs2Code ? [copyCs2Code] : []),
              ...(acc.hasGuard
                ? [
                    {
                      kind: 'item' as const,
                      id: 'copy-guard',
                      label: l('Скопировать код Guard', 'Copy Guard code'),
                      icon: <Shield size={14} />,
                      onClick: () => void handleCopyGuardCode(acc),
                    },
                  ]
                : []),
              {
                kind: 'item',
                id: 'open-guard',
                label: acc.hasGuard
                  ? (guardPendingById[acc.id] ?? 0) > 0
                    ? l(
                        `Открыть в Guard (${guardPendingById[acc.id]})`,
                        `Open in Guard (${guardPendingById[acc.id]})`,
                      )
                    : l('Открыть в Guard', 'Open in Guard')
                  : l('Прикрепить Guard / .maFile', 'Attach Guard / .maFile'),
                icon: <Shield size={14} />,
                onClick: () => openAccountInGuard(acc.id),
              },
              { kind: 'divider', id: 'div-edit' },
              {
                kind: 'item',
                id: 'edit',
                label: l('Редактировать', 'Edit account'),
                icon: <Pencil size={14} />,
                disabled: anyBusy,
                onClick: () => {
                  setEditing(acc);
                  setAddModal({ open: true, tab: acc.authKind });
                },
              },
              { kind: 'divider', id: 'div-del' },
              {
                kind: 'item',
                id: 'delete',
                label: l('Удалить аккаунт', 'Delete account'),
                icon: <Trash2 size={14} />,
                danger: true,
                disabled: anyBusy,
                onClick: () => handleDeleteVault(acc),
              },
            ];
            return (
              <ContextMenu
                key={`context-menu-${menuSeq}`}
                x={contextMenu.x}
                y={contextMenu.y}
                headerTitle={acc.label}
                headerSubtitle={acc.label !== acc.login ? acc.login : acc.steamId ?? undefined}
                items={items}
                onClose={closeMenu}
              />
            );
          }

          const acc = contextMenu.account;
          const items: ContextMenuEntry[] = [
            ...loginItems,
            pinAction({ ...pin, source: 'pc', id: acc.steamId }),
            isChecking && !bulkCheck
              ? {
                  kind: 'item',
                  id: 'cancel-check',
                  label: l('Остановить проверку', 'Stop check'),
                  icon: <X size={14} />,
                  onClick: handleCancelCheck,
                }
              : {
                  kind: 'item',
                  id: 'check',
                  label: isChecking
                    ? l('Проверка…', 'Checking…')
                    : l('Проверить баны CS2', 'Check CS2 bans'),
                  icon: <ShieldCheck size={14} />,
                  disabled: isChecking || isLogging || bulkCheck !== null,
                  onClick: () => void handleCheckPcOne(acc),
                },
            ...(!acc.vaultAccountId
              ? [
                  {
                    kind: 'item' as const,
                    id: 'link-token',
                    label: l('Добавить токен в базу', 'Add to vault'),
                    icon: <KeyRound size={14} />,
                    disabled: anyBusy,
                    onClick: () => {
                      setEditing(null);
                      setAddModal({ open: true, tab: 'token', initialLogin: acc.login });
                    },
                  },
                ]
              : []),
            (() => {
              const matchedGuard = guardEntries.find(
                (e) =>
                  (acc.vaultAccountId && e.id === acc.vaultAccountId) ||
                  e.steamId === acc.steamId ||
                  e.pcSteamId === acc.steamId ||
                  e.login.toLowerCase() === acc.login.toLowerCase(),
              );
              const targetId = matchedGuard
                ? matchedGuard.id
                : acc.vaultAccountId ?? `pc:${acc.steamId}`;
              return {
                kind: 'item' as const,
                id: 'pc-open-guard',
                label: matchedGuard
                  ? l('Открыть в Guard', 'Open in Guard')
                  : l('Прикрепить Guard / .maFile', 'Attach Guard / .maFile'),
                icon: <Shield size={14} />,
                onClick: () => openAccountInGuard(targetId),
              };
            })(),
            { kind: 'divider', id: 'div-copy' },
            {
              kind: 'item',
              id: 'copy-login',
              label: l('Скопировать логин', 'Copy login'),
              icon: <Copy size={14} />,
              onClick: () => handleCopyLogin(acc.login),
            },
            {
              kind: 'item',
              id: 'copy-sid',
              label: l('Скопировать SteamID64', 'Copy SteamID64'),
              icon: <Fingerprint size={14} />,
              onClick: () => handleCopySteamId(acc.steamId),
            },
            ...(copyCs2Code ? [copyCs2Code] : []),
            { kind: 'divider', id: 'div-del' },
            {
              kind: 'item',
              id: 'remove-pc',
              label: l('Удалить из Steam на ПК', 'Remove from Steam on PC'),
              icon: <Trash2 size={14} />,
              danger: true,
              disabled: anyBusy,
              onClick: () => setConfirmRemovePc(acc),
            },
          ];
          const title = acc.personaName || acc.login;
          return (
            <ContextMenu
              key={`context-menu-${menuSeq}`}
              x={contextMenu.x}
              y={contextMenu.y}
              headerTitle={title}
              headerSubtitle={title.toLowerCase() !== acc.login.toLowerCase() ? acc.login : acc.steamId}
              items={items}
              onClose={closeMenu}
            />
          );
        })()}

      {toast && (
        <div key={`toast-${toast.id}`} className={`toast ${toast.kind}`} role="status">
          {toast.kind === 'ok' ? (
            <CheckCircle2 size={14.5} style={{ color: 'var(--ok)', flexShrink: 0 }} />
          ) : (
            <AlertCircle size={14.5} style={{ color: 'var(--danger)', flexShrink: 0 }} />
          )}
          <span>{toast.text}</span>
          <span className="toast-progress" aria-hidden="true" />
        </div>
      )}
    </div>
    </I18nProvider>
  );
};
