import '@fontsource-variable/onest';
import '@fontsource-variable/jetbrains-mono';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { App } from '../../src/renderer/App';
import { AccountRow } from '../../src/renderer/components/AccountRow';
import { AddAccountModal } from '../../src/renderer/components/AddAccountModal';
import { ContextMenu } from '../../src/renderer/components/ContextMenu';
import { PcAccountRow } from '../../src/renderer/components/PcAccountRow';
import { GuardHeroCard } from '../../src/renderer/components/guard/GuardHeroCard';
import { GuardImportModal } from '../../src/renderer/components/guard/GuardImportModal';
import { GuardKeysPane } from '../../src/renderer/components/guard/GuardKeysPane';
import { useGuardClock } from '../../src/renderer/components/guard/useGuardClock';
import { useGuardRemainingSeconds } from '../../src/renderer/components/guard/useGuardRemainingSeconds';
import { useMafilePreview } from '../../src/renderer/components/useMafilePreview';
import { I18nProvider } from '../../src/renderer/i18n';
import { getGuardTime } from '../../src/shared/guard-time';
import '../../src/renderer/styles/global.css';
import '../../src/renderer/styles/guard.css';

const root = createRoot(document.querySelector('#root'));
const noop = () => {};
const steamId = '76561199222784677';
const account = {
  id: 'vault', login: 'example', label: 'Competitive Steam account', steamId,
  pinKey: `steam:${steamId}`, pinnedAt: null,
  authKind: 'password', hasGuard: true, note: 'Example note', lastCheck: null,
};
const pcAccount = {
  steamId, login: 'example', personaName: 'Competitive Steam account',
  pinKey: account.pinKey, pinnedAt: null,
  mostRecent: true, rememberPassword: true, hasSavedSession: true,
  lastUsedAt: Date.now() - 60_000, vaultAccountId: null, lastCheck: null,
};

const render = (element) => flushSync(() => root.render(element));
const find = (selector) => document.querySelector(selector);
const bounds = (selector) => find(selector).getBoundingClientRect();
const settleAnimations = () => {
  for (const animation of document.getAnimations()) {
    if (Number.isFinite(animation.effect.getComputedTiming().endTime)) animation.finish();
  }
};
const check = (condition, message) => {
  if (!condition) throw new Error(message);
};
const realSetTimeout = window.setTimeout.bind(window);
const delay = (ms) => new Promise((resolve) => realSetTimeout(resolve, ms));
const waitFor = async (condition, message) => {
  for (let attempt = 0; attempt < 30; attempt++) {
    if (condition()) return;
    await delay(16);
  }
  check(false, message);
};
const deferred = () => {
  let resolve;
  let reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const press = (key, target = document.activeElement, shiftKey = false) => flushSync(() =>
  target.dispatchEvent(new KeyboardEvent('keydown', { key, shiftKey, bubbles: true, cancelable: true })));
const click = (node) => flushSync(() => node.click());
const rightClick = (row) => row.dispatchEvent(new MouseEvent('contextmenu', {
  bubbles: true, cancelable: true, button: 2, clientX: 24, clientY: 28,
}));
const action = (label) => [...document.querySelectorAll('.context-menu-item')]
  .find((item) => item.querySelector('.context-menu-label').textContent === label);
const switchTab = (index) => click(document.querySelectorAll('.mode-rail-btn')[index]);
const changeInput = (input, value) => flushSync(() => {
  input.focus();
  Object.getOwnPropertyDescriptor(Object.getPrototypeOf(input), 'value').set.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
});

const testAppRaces = async () => {
  const firstVault = deferred();
  const oldPc = deferred();
  const staleVault = deferred();
  const renamedVault = deferred();
  const removedVault = deferred();
  const first = { ...account, login: 'refreshed-vault', steamId: null, pinKey: 'vault:vault', note: '', hasGuard: false };
  const second = { ...first, id: 'second', login: 'other', pinKey: 'vault:second', label: 'Second Vault row' };
  const guard = { id: 'guard', source: 'standalone', label: 'Loaded Guard entry' };
  const subscribe = () => noop;
  let onCheckProgress;
  let vaultRequests = 0;
  let pcRequests = 0;
  window.steamDock = {
    accounts: {
      list: () => {
        vaultRequests++;
        return [firstVault, staleVault, renamedVault, removedVault][vaultRequests - 1].promise;
      },
    },
    pc: { list: () => (++pcRequests === 1 ? oldPc.promise : Promise.resolve([pcAccount])) },
    guard: {
      list: async () => [guard], onTimeSynced: subscribe, onRefreshProgress: subscribe,
      codesSnapshot: async () => ({ codes: {}, timeOffsetSec: 0, epochSlot: Math.floor(Date.now() / 30_000) }),
    },
    settings: { get: async () => ({ language: 'en', steamPaths: [] }) },
    steam: {
      status: async () => ({ found: true, detectedPaths: [] }), login: async () => ({ ok: true }),
      onLoginProgress: subscribe, onGuardPrompt: subscribe, onGuardPromptDismiss: subscribe,
      onCheckProgress: (listener) => { onCheckProgress = listener; return noop; },
    },
    updates: { onState: subscribe, get: async () => undefined },
    window: { onMaximizedChanged: subscribe, isMaximized: async () => false },
  };

  render(<App />);
  switchTab(1);
  await waitFor(() => find('.account-row')?.textContent.includes(pcAccount.personaName || pcAccount.login),
    'The newer PC scan did not render');
  oldPc.reject(new Error('Superseded PC scan'));
  firstVault.resolve([first, second]);
  await waitFor(() => find('.mode-rail-badge')?.textContent.trim() === '2',
    'Superseded PC rejection discarded the Vault load');
  check(document.querySelectorAll('.mode-rail-badge')[2]?.textContent.trim() === '1',
    'Superseded PC rejection discarded the Guard load');
  check(!find('main [role="alert"]') && find('.account-row'), 'Superseded PC rejection replaced the current PC view');

  switchTab(0);
  flushSync(() => find('.account-row .login-btn').click());
  await waitFor(() => vaultRequests === 2, 'The login did not start a Vault refresh');
  const result = { status: 'ok', steamId, checkedAt: 2, cs2Banned: true, gcOk: true, gcpdOk: true };
  const vaultAccount = { steamId, pinKey: account.pinKey, pinnedAt: null, pinKeyChanged: false };
  flushSync(() => onCheckProgress({ scope: 'vault', accountId: first.id, state: 'done', result, vaultAccount }));
  const refreshed = { ...first, label: first.login, lastCheck: { ...result, checkedAt: 1, cs2Banned: false } };
  staleVault.resolve([refreshed, second]);
  await waitFor(() => find('.account-row .acc-label')?.textContent === refreshed.label, 'The refreshed Vault did not render');
  check(find('.account-row .acc-mono')?.textContent === steamId, 'Refresh erased the SteamID from check progress');
  check(find('.account-row .ban-badge.perm'), 'Refresh erased the newer CS2 check');

  flushSync(() => find('.account-row .login-btn').click());
  await waitFor(() => vaultRequests === 3, 'The second login did not start a Vault refresh');
  const staleCheck = { status: 'ok', steamId, checkedAt: 3, cs2Banned: true, gcOk: true, gcpdOk: true };
  flushSync(() => onCheckProgress({ scope: 'vault', accountId: first.id, state: 'done', result: staleCheck, vaultAccount }));
  const renamed = { ...first, login: 'renamed-vault', label: 'renamed-vault', steamId: null, lastCheck: null };
  renamedVault.resolve([renamed, second]);
  await waitFor(() => find('.account-row .acc-label')?.textContent === 'renamed-vault', 'The renamed Vault row did not render');
  check(!find('.account-row .acc-mono'), 'Delayed check restored the old account SteamID onto a renamed row');
  check(!find('.account-row .ban-badge.perm'), 'Delayed check restored the old ban badge onto a renamed row');

  const [firstRow, secondRow] = document.querySelectorAll('.account-row');
  flushSync(() => rightClick(firstRow));
  const setTimer = window.setTimeout;
  const clearTimer = window.clearTimeout;
  const closeTimerId = -1;
  let staleClose;
  let canceled = false;
  window.setTimeout = (callback, ms, ...args) => {
    if (ms !== 110) return setTimer(callback, ms, ...args);
    staleClose = callback;
    return closeTimerId;
  };
  window.clearTimeout = (id) => {
    if (id === closeTimerId) canceled = true;
    else clearTimer(id);
  };
  try {
    flushSync(() => secondRow.dispatchEvent(new MouseEvent('mousedown', { bubbles: true, button: 2 })));
    check(staleClose && find('.context-menu.closing'), 'Replacement did not start closing the first menu');
    flushSync(() => rightClick(secondRow));
  } finally {
    window.setTimeout = setTimer;
    window.clearTimeout = clearTimer;
  }
  check(find('.context-menu-title')?.textContent === second.label, 'The second right-click did not replace the first menu');
  check(canceled, 'The first menu left its close timer scheduled after unmount');
  flushSync(staleClose);
  check(find('.context-menu-title')?.textContent === second.label, 'The first menu closed its replacement');
  flushSync(() => onCheckProgress({
    scope: 'vault', accountId: renamed.id, state: 'done', result,
    vaultAccount: { ...vaultAccount, pinKeyChanged: true },
  }));
  removedVault.resolve([renamed]);
  await waitFor(() => document.querySelectorAll('.account-row').length === 1, 'Refresh did not remove the Vault row');
  check(!find('.context-menu'), 'Removing the target row left the context menu open');
  render(null);
};

const testInvisibleSettings = async () => {
  const enable = deferred();
  const disable = deferred();
  const rejectedSave = deferred();
  const staleSettings = deferred();
  const subscribe = () => noop;
  const savedValues = [];
  const launches = [];
  let invisible = false;
  let vaultRequests = 0;
  let settingsRequests = 0;
  const snapshot = () => ({ language: 'en', steamPaths: [], steamInvisible: invisible, unsubscribeWorkshopOnLogin: false });
  window.steamDock = {
    accounts: { list: async () => { vaultRequests++; return [account]; } },
    pc: {
      list: async () => [pcAccount],
      login: async (id) => { launches.push(id); return { ok: false }; },
    },
    guard: {
      list: async () => [], onTimeSynced: subscribe, onRefreshProgress: subscribe,
      codesSnapshot: async () => ({ codes: {}, timeOffsetSec: 0, epochSlot: Math.floor(Date.now() / 30_000) }),
    },
    settings: {
      get: () => (++settingsRequests === 2 ? staleSettings.promise : Promise.resolve(snapshot())),
      update: async ({ steamInvisible }) => {
        savedValues.push(steamInvisible);
        await [enable, disable, rejectedSave][savedValues.length - 1].promise;
        invisible = steamInvisible;
        return snapshot();
      },
    },
    steam: {
      status: async () => ({ found: true, detectedPaths: [] }),
      login: async (id) => {
        launches.push(id);
        return { ok: launches.length > 1 };
      },
      onLoginProgress: subscribe, onGuardPrompt: subscribe, onGuardPromptDismiss: subscribe,
      onCheckProgress: subscribe,
    },
    updates: { onState: subscribe, get: async () => undefined },
    window: { onMaximizedChanged: subscribe, isMaximized: async () => false },
  };
  const chip = () => find('.status-chip[aria-pressed]');
  render(<App />);
  await waitFor(() => find('.account-row .login-btn'), 'Invisible fixture did not load the Vault row');
  click(find('.settings-gear-btn'));
  const toggle = find('.modal [role="switch"]');
  check(toggle.closest('.setting-row').textContent.includes('On your next sign-in, Steam will keep Friends signed out.'),
    'Settings showed the wrong disabled description');
  flushSync(() => {
    toggle.click();
    toggle.click();
    chip().click();
  });
  check(toggle.disabled && chip().disabled && savedValues.join() === 'true',
    'The Invisible controls submitted more than one save or stayed enabled');
  click(find('.modal-footer button'));
  await waitFor(() => !find('.modal'), 'Settings did not close');
  click(find('.account-row .login-btn'));
  check(launches.length === 0, 'Vault login started before the settings save completed');
  enable.resolve();
  await waitFor(() => launches[0] === account.id && chip().getAttribute('aria-pressed') === 'true' && !chip().disabled,
    'Vault login did not resume after the Invisible save');
  check(vaultRequests === 1, 'An Invisible-only save reloaded accounts');
  click(find('.settings-gear-btn'));
  check(find('.modal [role="switch"]').closest('.setting-row').textContent.includes('On your next sign-in, Steam will connect to Friends as Invisible.'),
    'Settings showed the wrong enabled description');
  click(find('.modal-footer button'));
  await waitFor(() => !find('.modal'), 'Settings did not close after checking the enabled description');

  click(find('.account-row .login-btn'));
  await waitFor(() => settingsRequests === 2, 'The fixture did not start a refresh with old settings');
  const oldSnapshot = snapshot();
  click(chip());
  check(chip().disabled && savedValues.join() === 'true,false', 'The status chip did not save the reversed value');
  disable.resolve();
  await waitFor(() => chip().getAttribute('aria-pressed') === 'false' && !chip().disabled,
    'The second Invisible save did not update the status chip');
  staleSettings.resolve(oldSnapshot);
  await waitFor(() => find('.account-row .login-btn:not(.busy)'),
    'The account refresh did not finish');
  check(chip().getAttribute('aria-pressed') === 'false' && vaultRequests === 2, 'An old refresh overwrote Invisible');

  switchTab(1);
  await waitFor(() => find('.account-row .login-btn'), 'Invisible fixture did not load the On PC row');
  click(chip());
  document.activeElement?.blur();
  press('Enter', document.body);
  check(launches.length === 2, 'On PC keyboard login started before the settings save completed');
  rejectedSave.reject(new Error('test Invisible save failed'));
  await waitFor(() => !chip().disabled, 'Rejected settings save did not release the Invisible controls');
  check(launches.length === 2 && chip().getAttribute('aria-pressed') === 'false',
    'A failed Invisible save changed settings or allowed the queued On PC login');
  press('Enter', document.body);
  check(launches[2] === steamId, 'The failed save blocked a later explicit On PC login');
  render(null);
};

const testWorkshopSettings = async (language) => {
  const ru = language === 'ru';
  const subscribe = () => noop;
  const save = deferred();
  const vault = deferred();
  const pc = deferred();
  const launches = [];
  const patches = [];
  let cancelCalls = 0;
  const results = [
    { status: 'incomplete', removed: 7, remaining: 3 },
    { status: 'no-session', removed: 0 },
    { status: 'rate-limited', removed: 2 },
    { status: 'done', removed: 0 },
  ];
  let onProgress;
  let settings = { language, steamPaths: [], steamInvisible: true, unsubscribeWorkshopOnLogin: false };
  const login = async (id) => {
    launches.push(id);
    onProgress({ accountId: id, step: 'workshop' });
    if (id === account.id) return vault.promise;
    if (launches.length === 2) return pc.promise;
    return { ok: true, workshop: results.shift() };
  };
  window.steamDock = {
    accounts: { list: async () => [account] },
    pc: { list: async () => [pcAccount], login },
    guard: { list: async () => [], onTimeSynced: subscribe, onRefreshProgress: subscribe },
    settings: {
      get: async () => settings,
      update: async (patch) => {
        patches.push(patch);
        await save.promise;
        settings = { ...settings, ...patch };
        return settings;
      },
    },
    steam: {
      login, status: async () => ({ found: true, detectedPaths: [] }),
      cancelLogin: () => {
        cancelCalls++;
        pc.resolve({ ok: true, workshop: { status: 'canceled', removed: 0 } });
      },
      onLoginProgress: (listener) => { onProgress = listener; return noop; },
      onGuardPrompt: subscribe, onGuardPromptDismiss: subscribe, onCheckProgress: subscribe,
    },
    updates: { onState: subscribe, get: async () => undefined },
    window: { onMaximizedChanged: subscribe, isMaximized: async () => false },
  };
  render(<App />);
  const button = () => find('.account-row .login-btn:not(.busy)');
  await waitFor(button, 'Workshop test account did not load');
  check(!find('.workshop-chip'), 'Workshop warning is showing while disabled');
  click(find('.settings-gear-btn'));
  const toggle = find('.modal [role="switch"][aria-describedby="workshop-description"]');
  const warning = find('#workshop-description');
  check(toggle?.getAttribute('aria-checked') === 'false' &&
    toggle.getAttribute('aria-label').includes(ru ? 'Мастерской' : 'Workshop'), 'Workshop must be opt-in');
  check(warning.textContent.includes(ru ? 'во всех играх' : 'across all games') &&
    warning.textContent.includes(ru ? 'сразу во всех играх' : 'bulk removal') &&
    warning.textContent.includes(ru ? 'После отправки отменить отписку нельзя' : 'Once sent, it can’t be canceled') &&
    warning.scrollWidth <= warning.clientWidth + 1 && warning.scrollHeight <= warning.clientHeight + 1,
    `${language} Workshop warning is missing or clipped`);
  flushSync(() => { toggle.click(); toggle.click(); });
  check(toggle.disabled && patches.length === 1 && patches[0].unsubscribeWorkshopOnLogin === true &&
    Object.keys(patches[0]).length === 1, 'Workshop toggle duplicated the save or changed unrelated settings');
  click(find('.modal-footer button'));
  await waitFor(() => !find('.modal'), 'Workshop settings failed to close');
  click(button());
  check(!launches.length, 'Login ignored a pending Workshop save');
  save.resolve();
  const preparing = ru ? 'Поиск подписок…' : 'Loading items…';
  await waitFor(() => find('.login-btn.busy')?.textContent.includes(preparing),
    'Workshop progress did not start after saving');
  const stop = ru ? 'Остановить отписку' : 'Stop unsubscribing';
  check(find('.workshop-chip')?.getAttribute('aria-label') === stop && find('.workshop-chip').textContent.includes(preparing),
    'Workshop progress should remain accessible across tabs');
  const stopButton = () => find(`.account-row button[aria-label="${stop}"]`);
  check(launches[0] === account.id && find('.login-btn.busy')?.textContent.includes(preparing) &&
    stopButton() && !stopButton().disabled, 'Vault Workshop progress or cancellation is unavailable');
  check(find('.login-btn.busy').scrollWidth <= find('.login-btn.busy').clientWidth + 1 &&
    stopButton().getBoundingClientRect().right <= innerWidth, 'Workshop progress or cancel button is clipped');
  flushSync(() => rightClick(find('.account-row')));
  check(action(stop), 'The Workshop request should still be cancelable while preparing');
  for (const [message, status] of [
    ['bulk', ru ? 'Отписка от всего…' : 'Unsubscribing…'],
    ['verify', ru ? 'Проверка…' : 'Verifying…'],
  ]) {
    flushSync(() => onProgress({ accountId: account.id, step: 'workshop', message }));
    const chip = find('.workshop-chip');
    const busy = find('.login-btn.busy');
    check(busy.textContent === status && chip.textContent === status &&
      busy.scrollWidth <= busy.clientWidth + 1 && chip.scrollWidth <= chip.clientWidth + 1,
      `${language} Workshop ${message} status missing or clipped`);
    check(!stopButton() && !action(stop) && action(status)?.disabled && chip.disabled &&
      chip.getAttribute('aria-label').includes(ru ? 'Отменить отписку уже нельзя' : 'can no longer be canceled'),
      'A submitted Workshop request still offered cancellation');
    click(chip);
    click(action(status));
  }
  press('Escape');
  await waitFor(() => !find('.context-menu'), 'Submitted Workshop status menu did not close');
  press('Escape', document.body);
  check(cancelCalls === 0 && !find('.modal'), 'Submitted Workshop request accepted a cancellation or opened settings');
  vault.resolve({ ok: true, workshop: { status: 'done', removed: 10000 } });
  await waitFor(() => button() && find('.toast.ok')?.textContent.includes(ru ? 'сняты все подписки (10000)' : '10000 Workshop items'),
    'Workshop success was not reported');
  check(find('.toast.ok').textContent.includes(account.login), 'Workshop result hid the account launch');
  check(find('.workshop-chip')?.textContent.includes(ru ? 'Автоотписка' : 'Auto-unsubscribe'),
    'The global setting must stay visible between logins');

  switchTab(1);
  await waitFor(button, 'Workshop On PC account did not load');
  click(button());
  await waitFor(stopButton, 'On PC Workshop stop button is missing');
  check(!find('.toast.ok'), 'A previous Workshop result remained visible during the next sign-in');
  flushSync(() => rightClick(find('.account-row')));
  check(action(stop), 'Context menu would incorrectly offer to cancel the completed login');
  click(action(stop));
  await waitFor(() => button() && find('.toast.err')?.textContent.includes(ru ? 'остановлена' : 'Stopped unsubscribing'),
    'Workshop cancellation was not reported');
  check(cancelCalls === 1 && launches[1] === steamId && find('.toast.err').textContent.includes(pcAccount.login),
    'Canceling Workshop preparation hid the account switch');
  for (const [kind, message] of [
    ['err', ru ? 'снято 7, осталось 3' : '7 removed, 3 remaining'],
    ['err', ru ? 'Нет сессии Steam' : 'no Steam session'],
    ['err', ru ? 'ограничил запросы' : 'rate limit'],
    ['ok', ru ? 'Нет подписок в Мастерской' : 'No Workshop subscriptions'],
  ]) {
    click(button());
    await waitFor(() => button() && find(`.toast.${kind}`)?.textContent.includes(message),
      `Missing ${language} Workshop result: ${message}`);
  }
  await testWorkshopExceptions(ru, button);
  click(find('.workshop-chip'));
  const disable = find('.modal [aria-describedby="workshop-description"]');
  check(disable?.getAttribute('aria-checked') === 'true', 'Workshop shortcut did not reopen the saved setting');
  click(disable);
  await waitFor(() => !find('.workshop-chip'), 'Workshop warning persisted after disabling the feature');
  render(null);
};

// Continue with auto-unsubscribe enabled on the On PC tab.
const testWorkshopExceptions = async (ru, button) => {
  const dock = window.steamDock;
  const all = ru ? 'Войти и отписаться от всего' : 'Sign in and unsubscribe from all';
  const once = ru ? 'Войти без отписки' : 'Sign in, keep subscriptions';
  const always = ru ? 'Всегда без отписки' : 'Always keep subscriptions';
  const undo = ru ? 'Убрать из исключений' : 'Remove Workshop exception';
  const openMenu = () => flushSync(() => rightClick(find('.account-row')));
  const checkBulkLogin = () => {
    const label = action(all)?.querySelector('.context-menu-label');
    check(label && label.scrollWidth <= label.clientWidth + 1 &&
      action(all).querySelector('.context-menu-hint')?.textContent === 'Enter' &&
      button().getAttribute('aria-label') === all && button().title === all,
      'Missing or clipped Workshop unsubscribe-all sign-in label');
  };
  const shiftClick = (node) => flushSync(() =>
    node.dispatchEvent(new MouseEvent('click', { bubbles: true, shiftKey: true })));
  const badge = () => find('.acc-workshop-badge');
  const save = deferred();
  const failed = deferred();
  let keep = false;
  const requests = [];
  const launches = [];
  dock.workshop = {
    setPreference: async (request) => {
      requests.push(request);
      if (requests.length === 1) await save.promise;
      if (requests.length === 2) return failed.promise;
      keep = request.keep;
      return { ok: true, key: request.expectedKey, keep };
    },
  };
  dock.accounts.list = async () => [
    { ...account, keepWorkshopSubscriptions: keep },
    { ...account, id: 'other', steamId: null, pinKey: 'vault:other' },
  ];
  dock.pc.list = async () => [{ ...pcAccount, keepWorkshopSubscriptions: keep }];
  dock.pc.login = dock.steam.login = async (...args) => {
    launches.push(args);
    const status = keep || args.at(-1)?.skipWorkshop ? 'skipped' : 'done';
    return { ok: true, workshop: { status, removed: 0 } };
  };
  const expectLogin = async (run, args) => {
    const count = launches.length;
    run();
    await waitFor(() => launches.length > count && !find('.login-btn.busy'), 'Workshop login did not finish');
    check(launches.length === count + 1 && JSON.stringify(launches.at(-1)) === JSON.stringify(args),
      `Unexpected login arguments ${JSON.stringify(launches.at(-1))}`);
  };
  const skip = { skipWorkshop: true };
  document.activeElement?.blur();
  await expectLogin(() => press('Enter', document.body, true), [steamId, pcAccount.login, skip]);
  check(find('.toast.ok')?.textContent.includes(ru ? 'Подписки в Мастерской сохранены' : 'Workshop subscriptions kept'),
    'Shift+Enter should confirm Workshop subscriptions were kept');
  document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, repeat: true }));
  check(launches.length === 1, 'Releasing Shift while still holding Enter triggered ordinary cleanup');
  openMenu();
  checkBulkLogin();
  await expectLogin(() => click(action(all)), [steamId, pcAccount.login]);
  switchTab(0);
  await expectLogin(() => shiftClick(button()), [account.id, skip]);
  openMenu();
  checkBulkLogin();
  const label = action(once)?.querySelector('.context-menu-label');
  check(label && label.scrollWidth <= label.clientWidth + 1 &&
    action(once).querySelector('.context-menu-hint')?.textContent === 'Shift+Enter', 'Missing or clipped one-time sign-in');
  await expectLogin(() => click(action(once)), [account.id, skip]);
  check(!badge() && !requests.length, 'One-time login changed a saved preference');

  openMenu();
  click(action(always));
  check(!badge() && requests[0]?.source === 'vault' && requests[0].id === account.id &&
    requests[0].expectedLogin === account.login && requests[0].expectedKey === account.pinKey && requests[0].keep,
    'Saving a Workshop exception changed the wrong account or committed early');
  await expectLogin(() => {
    click(button());
    check(launches.length === 4, 'Sign-in did not wait for a pending exception');
    save.resolve();
  }, [account.id]);
  check(document.querySelectorAll('.acc-workshop-badge').length === 1 &&
    badge().getAttribute('aria-label').includes(ru ? 'Мастерской' : 'Workshop'),
    'Workshop exception badge missing or inherited by a same-login row with a different key');

  const stale = deferred();
  const listPc = dock.pc.list;
  dock.pc.list = () => { dock.pc.list = listPc; return stale.promise; };
  switchTab(1);
  check(badge(), 'Saved exception was not shared with the On PC row');
  openMenu();
  check(action(once)?.querySelector('.context-menu-hint')?.textContent === 'Enter' &&
    !action(all) && button().getAttribute('aria-label') === once, 'Protected login was not the default');
  click(action(undo));
  click(button());
  failed.resolve({ ok: false, error: 'Workshop save failed' });
  await waitFor(() => find('.toast.err')?.textContent === 'Workshop save failed', 'Failed exception save was hidden');
  check(badge() && launches.length === 5, 'Failed exception save changed the row or started a queued login');
  openMenu();
  click(action(undo));
  await waitFor(() => !badge(), 'Removing the Workshop exception did not update On PC');
  check(requests[2]?.source === 'pc' && requests[2].id === steamId && requests[2].expectedLogin === pcAccount.login &&
    requests[2].expectedKey === pcAccount.pinKey && requests[2].keep === false, 'Incorrect On PC exception request');
  stale.resolve([{ ...pcAccount, keepWorkshopSubscriptions: true }]);
  await delay(16);
  check(!badge(), 'An old On PC scan restored a removed exception');
  switchTab(0);
  check(!badge(), 'Removing an exception on PC did not update Vault');

  // A Guard entry with a known SteamID must not pick the first PC row with the same login.
  const otherId = '76561197960287930';
  dock.pc.list = async () => [{ ...pcAccount, steamId: otherId, pinKey: `steam:${otherId}` }, pcAccount];
  dock.guard.list = async () => [{
    id: 'guard', source: 'standalone', accountId: null, steamId, onPc: true, pcSteamId: steamId,
    login: account.login, pcLogin: account.login, label: 'Workshop guard', note: '', capabilities: {},
    pinKey: account.pinKey, pinnedAt: null,
  }];
  dock.guard.codesSnapshot = async () => ({ codes: {}, timeOffsetSec: 0, epochSlot: Math.floor(Date.now() / 30_000) });
  await expectLogin(() => click(button()), [account.id]);
  switchTab(2);
  const guardLaunch = () => find('.guard-hero-actions .guard-btn-sm');
  await waitFor(guardLaunch, 'Guard launch shortcut missing');
  check(guardLaunch().getAttribute('aria-label') === all, 'Guard shortcut hid the unsubscribe-all action');
  await expectLogin(() => shiftClick(guardLaunch()), [steamId, account.login, skip]);
  await waitFor(() => !guardLaunch()?.disabled, 'Guard launch did not finish');
};

const testPcLoginAfterPathChange = async (operation) => {
  const firstPath = 'Steam A';
  const secondPath = 'Steam B';
  const secondId = '76561197960287930';
  const freshAccount = { ...pcAccount, steamId: secondId, login: 'other', personaName: 'Steam B account', pinKey: `steam:${secondId}` };
  const save = deferred();
  const scan = deferred();
  const subscribe = () => noop;
  const launches = [];
  let settings = { language: 'en', steamPath: firstPath, steamPaths: [firstPath, secondPath] };
  let savingPath = false;
  let scanningNewPath = false;
  const loginButton = () => find('.account-row .login-btn');
  window.steamDock = {
    accounts: { list: async () => [] },
    pc: {
      list: async () => {
        if (settings.steamPath === firstPath) return [pcAccount];
        scanningNewPath = true;
        return scan.promise;
      },
      login: async (id, login) => {
        launches.push([id, login, settings.steamPath ?? secondPath]);
        return { ok: false };
      },
    },
    guard: { list: async () => [], onTimeSynced: subscribe, onRefreshProgress: subscribe },
    settings: {
      get: async () => settings,
      update: async ({ steamPath }) => {
        savingPath = true;
        await save.promise;
        settings = { ...settings, steamPath };
        return settings;
      },
    },
    steam: {
      status: async () => ({
        found: true, path: settings.steamPath ?? secondPath, detectedPaths: [secondPath],
      }),
      removeSavedDir: async (path) => {
        savingPath = true;
        await save.promise;
        settings = { ...settings, steamPath: null, steamPaths: settings.steamPaths.filter((saved) => saved !== path) };
        return settings;
      },
      onLoginProgress: subscribe, onGuardPrompt: subscribe, onGuardPromptDismiss: subscribe, onCheckProgress: subscribe,
    },
    updates: { onState: subscribe, get: async () => undefined },
    window: { onMaximizedChanged: subscribe, isMaximized: async () => false },
  };
  render(<App />);
  switchTab(1);
  await waitFor(() => loginButton() && find('.status-path')?.textContent === firstPath, 'Steam A accounts did not load');
  click(find('.steam-trigger'));
  click(operation === 'select'
    ? find(`.popover-path[title="${secondPath}"]`).closest('button')
    : find(`button[aria-label="Remove path ${firstPath}"]`));
  check(savingPath, `${operation} did not start saving the Steam path`);
  click(loginButton());
  check(launches.length === 0, `${operation} let the stale account launch before the save`);

  save.resolve();
  await waitFor(() => scanningNewPath, `${operation} did not start scanning Steam B`);
  await delay(16);
  check(launches.length === 0, `${operation} let the queued stale account launch after the save`);
  check(loginButton(), 'The fixture lost the old row before the new scan completed');
  click(loginButton());
  await delay(16);
  check(launches.length === 0, `${operation} let the old row launch before the new scan completed`);

  scan.resolve([freshAccount]);
  await waitFor(() => find('main').textContent.includes(freshAccount.personaName), 'Steam B account did not load');
  click(loginButton());
  check(launches.length === 1 && launches[0].join() === [secondId, freshAccount.login, secondPath].join(),
    `${operation} did not allow the refreshed account to launch on Steam B`);
  render(null);
};

const testAppPins = async (lang) => {
  const isRu = lang === 'ru';
  const pin = isRu ? 'Закрепить аккаунт' : 'Pin account';
  const unpin = isRu ? 'Открепить аккаунт' : 'Unpin account';
  const pendingWrite = deferred();
  const staleVault = deferred();
  const stalePc = deferred();
  const learnedVault = deferred();
  const subscribe = () => noop;
  const steamId2 = '76561197960287930';
  const other = { ...account, id: 'other', label: 'unlinked-other', login: 'unlinked-other', note: '', hasGuard: false, steamId: null, pinKey: 'vault:other' };
  const last = { ...other, id: 'last', label: 'Unlinked last', login: 'last', pinKey: 'vault:last', pinnedAt: 12 };
  const ban = { status: 'ok', steamId, checkedAt: 1, cs2Banned: true, gcOk: true, gcpdOk: true };
  const linked = { ...account, label: 'LongUnbrokenAccountTitle'.repeat(12), lastCheck: ban };
  const secondGuard = {
    id: 'standalone', source: 'standalone', accountId: null, label: 'Other Guard', login: 'standalone',
    steamId: null, note: '', capabilities: { hasTotp: true }, pinKey: 'guard:standalone', pinnedAt: 10,
  };
  const linkedGuard = {
    ...secondGuard, id: linked.id, source: 'account', accountId: linked.id, label: linked.label,
    login: linked.login, steamId, pinKey: linked.pinKey, pinnedAt: null,
  };
  const pcOther = { ...pcAccount, steamId: steamId2, pinKey: `steam:${steamId2}`, login: 'pc-other', personaName: 'PC other' };
  let vaultRows = [other, linked, last];
  let localRows = [pcOther, { ...pcAccount, personaName: linked.label, lastCheck: ban }];
  let guardRows = [linkedGuard, secondGuard];
  let stallVault = false;
  let stallPc = false;
  let wrote = false;
  let onCheckProgress;
  let learning = false;
  const requests = [];
  const assertRequest = (expected, number) => check(
    requests.length === number &&
      JSON.stringify(Object.entries(requests.at(-1)).sort()) === JSON.stringify(Object.entries(expected).sort()),
    `Unexpected pin request ${JSON.stringify(requests.at(-1))} (expected ${JSON.stringify(expected)})`,
  );
  const assertNoRowPinButton = () => check(
    ![...document.querySelectorAll('.row-tools button')].some((button) =>
      [pin, unpin].some((label) => [button.textContent, button.title, button.getAttribute('aria-label')]
        .some((value) => value?.includes(label))) ||
      button.querySelector('svg.lucide-pin, svg.lucide-pin-off')),
    'Pin or unpin appeared in the row action buttons',
  );
  let firstWrite = true;
  let launched;
  let copied;
  let copyOptions;
  let copyGate;
  const toast = () => find('.toast')?.textContent;
  const guardCopyError = isRu ? 'Не удалось скопировать код Steam Guard. Попробуйте ещё раз.'
    : 'Could not copy Steam Guard code. Try again.';
  const rejectCopy = async (button, value, message, copiedSelector) => {
    copied = undefined;
    const pending = copyGate = deferred();
    click(button);
    await waitFor(() => copied === value, 'Copy did not reach the clipboard');
    check(!find('.toast.ok') && (!copiedSelector || !find(copiedSelector)), 'Pending clipboard write appeared successful');
    pending.reject(new Error('Sensitive clipboard failure details'));
    await waitFor(() => toast() === message, 'Clipboard rejection did not show a safe localized error');
    check(!copiedSelector || !find(copiedSelector), 'Failed clipboard write set the copied state');
  };
  window.steamDock = {
    accounts: {
      list: () => learning ? learnedVault.promise : stallVault ? (stallVault = false, staleVault.promise) : Promise.resolve(vaultRows),
    },
    pc: {
      list: () => stallPc ? (stallPc = false, stalePc.promise) : Promise.resolve(localRows),
      login: async (id) => { launched = id; return { ok: false }; },
    },
    pins: {
      set: async (request) => {
        requests.push(request);
        const { expectedKey, pinned } = request;
        wrote = true;
        if (firstWrite) {
          firstWrite = false;
          await pendingWrite.promise;
        }
        const pinnedAt = pinned ? 100 : null;
        const update = (rows) => rows.map((row) => row.pinKey === expectedKey ? { ...row, pinnedAt } : row);
        vaultRows = update(vaultRows);
        localRows = update(localRows);
        guardRows = update(guardRows);
        return { ok: true, pinKey: expectedKey, pinnedAt };
      },
    },
    guard: {
      list: async () => guardRows, onTimeSynced: subscribe, onRefreshProgress: subscribe,
      codesSnapshot: async () => ({
        codes: { [linkedGuard.id]: 'ABCDE', [secondGuard.id]: 'FGHIJ' },
        timeOffsetSec: 0, epochSlot: Math.floor(Date.now() / 30_000),
      }),
      status: async () => ({ ok: false }),
    },
    settings: { get: async () => ({ language: lang, steamPaths: [] }) },
    steam: {
      status: async () => ({ found: true, activeUser: linked.login, detectedPaths: [] }),
      login: async (id) => { launched = id; return { ok: false }; },
      checkAll: async () => {
        stallVault = stallPc = true;
        return { checked: 0, total: vaultRows.length, canceled: true };
      },
      onLoginProgress: subscribe, onGuardPrompt: subscribe, onGuardPromptDismiss: subscribe,
      onCheckProgress: (listener) => { onCheckProgress = listener; return noop; },
    },
    updates: { onState: subscribe, get: async () => undefined },
    window: { onMaximizedChanged: subscribe, isMaximized: async () => false },
    copyText: async (value, options) => {
      copied = value;
      copyOptions = options;
      const pending = copyGate;
      copyGate = undefined;
      await pending?.promise;
    },
  };

  render(<App />);
  await waitFor(() => document.querySelectorAll('.account-row').length === 3, 'Vault pin fixture did not load');
  assertNoRowPinButton();
  check(find('.account-row .acc-label').textContent === last.label, 'Vault pins did not sort first');
  const vaultSearch = find('main input[type="text"], main input[type="search"]');
  vaultSearch.focus();
  press('F10', vaultSearch, true);
  check(!find('.context-menu'), 'Shift+F10 in Vault search opened a row menu');
  vaultSearch.blur();
  click([...document.querySelectorAll('button')].find((button) => button.textContent.trim() === (isRu ? 'Проверить все' : 'Check all')));
  await delay(32);
  press('ArrowUp');
  check(find('.account-row.is-selected .acc-label').textContent === linked.label, 'Keyboard did not select the Vault target');
  const opener = find('.account-row.is-selected .row-tools button');
  opener.focus();
  press('F10', opener, true);
  check(action(pin), 'Shift+F10 did not show pin action for Vault');
  press('ArrowDown');
  press('Tab');
  check(document.activeElement === action(pin), 'Tab moved focus outside the menu');
  press('Escape');
  check(find('.context-menu.closing'), 'Escape did not start menu close');
  press('Enter');
  click(action(pin));
  check(requests.length === 0, 'A menu item activated while closing');
  await waitFor(() => !find('.context-menu'), 'Escape did not finish closing the menu');
  check(document.activeElement === opener, 'Menu close did not restore focus to the opener');
  press('F10', opener, true);
  press('ArrowDown');
  press('ArrowDown');
  press('Enter');
  assertRequest({ source: 'vault', id: linked.id, expectedKey: linked.pinKey, expectedLogin: linked.login, pinned: true }, 1);
  check(wrote && find('.account-row .acc-label').textContent === last.label, 'Pin changed before the vault write committed');
  press('F10', document.body, true);
  check(action(pin)?.disabled, 'Pin action remained enabled during a write');
  press('Escape');
  const oldVaultRows = vaultRows;
  const oldPcRows = localRows;
  pendingWrite.resolve();
  await waitFor(() => find('.account-row .acc-label')?.textContent === linked.label, 'Committed pin did not reorder Vault');
  check(find('.account-row .acc-pin-badge')?.getAttribute('aria-label') === (isRu ? 'Аккаунт закреплён' : 'Account pinned'),
    'Vault pin badge has no localized accessible label');
  check(bounds('.acc-pin-badge').right <= bounds('.acc-active-pill').left && find('.account-row .ban-badge.perm'),
    'Vault badge overlaps the active pill or hides the ban');
  staleVault.resolve(oldVaultRows);
  stalePc.resolve(oldPcRows);
  await delay(125);
  check(find('.account-row.is-selected .acc-label')?.textContent === linked.label, 'Pinning changed Vault selection or the stale check reverted it');
  document.activeElement.blur();
  press('Enter');
  check(launched === linked.id, 'Enter targeted the wrong Vault account after reorder');
  await delay(16);
  const firstRow = find('.account-row');
  const focusedTool = firstRow.querySelector('.row-tools button');
  focusedTool.focus();
  const scrollIntoView = HTMLElement.prototype.scrollIntoView;
  let scrolled;
  HTMLElement.prototype.scrollIntoView = function (options) {
    if (this.classList.contains('account-row')) scrolled = [this, options?.block];
    return scrollIntoView.call(this, options);
  };
  try {
    press('ArrowDown', focusedTool);
    flushSync(() => firstRow.dispatchEvent(new MouseEvent('mousemove', { bubbles: true })));
    check(find('.account-row.is-selected .acc-label').textContent === last.label, 'A parked pointer stole keyboard selection');
    check(document.activeElement !== focusedTool, 'ArrowDown left focus on the prior row tool');
    check(scrolled?.[0] === find('.account-row.is-selected') && scrolled[1] === 'nearest', 'ArrowDown did not scroll the selected row into view');
    press('Enter');
    check(launched === last.id, 'Enter did not launch the newly selected row');
  } finally {
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
  }
  await delay(16);
  flushSync(() => rightClick(firstRow));
  changeInput(vaultSearch, 'other');
  check(!find('.context-menu') && document.activeElement === vaultSearch, 'Vault search left the menu open or stole input focus');
  changeInput(vaultSearch, '');
  vaultSearch.blur();

  const vaultRow = find('.account-row');
  flushSync(() => rightClick(vaultRow));
  await rejectCopy(action(isRu ? 'Скопировать логин' : 'Copy login'), linked.login,
    isRu ? 'Не удалось скопировать логин' : 'Could not copy login');
  flushSync(() => rightClick(vaultRow));
  await rejectCopy(action(isRu ? 'Скопировать SteamID64' : 'Copy SteamID64'), steamId,
    isRu ? 'Не удалось скопировать SteamID64' : 'Could not copy SteamID64');
  await waitFor(() => !find('.context-menu'), 'Copy context menu did not close');
  await rejectCopy(vaultRow.querySelector('.guard-pill'), 'ABCDE', guardCopyError, '.guard-pill.copied');
  check(Number.isFinite(copyOptions?.expiresAt), 'Vault Guard copy did not pass its deadline');

  switchTab(1);
  await waitFor(() => find('.account-row .acc-label')?.textContent === linked.label, 'PC did not show the shared pin');
  assertNoRowPinButton();
  check(bounds('.acc-pin-badge').right <= bounds('.acc-active-pill').left && find('.account-row .ban-badge.perm'),
    'PC badge overlaps the active pill or hides the ban');
  press('ContextMenu');
  check(action(unpin), 'Context menu key did not show unpin for PC');
  press('ArrowDown');
  press('ArrowDown');
  press('Enter');
  assertRequest({ source: 'pc', id: steamId, expectedKey: linked.pinKey, pinned: false }, 2);
  await waitFor(() => find('.account-row .acc-label')?.textContent === pcOther.personaName, 'PC did not reorder after unpin');
  check(find('.account-row.is-selected .acc-label')?.textContent === linked.label, 'Unpinning changed PC selection');
  press('Enter');
  check(launched === steamId, 'Enter targeted the wrong PC account after reorder');
  await delay(16);
  const pcSearch = find('main input[type="text"], main input[type="search"]');
  flushSync(() => rightClick(find('.account-row')));
  changeInput(pcSearch, 'example');
  check(!find('.context-menu'), 'PC search left the menu open');
  changeInput(pcSearch, '');
  pcSearch.blur();

  switchTab(2);
  await waitFor(() => document.querySelectorAll('.guard-list-item').length === 2, 'Guard pin fixture did not load');
  check(find('.guard-sidebar-inbox') && find('.guard-list-item .guard-item-name').textContent === secondGuard.label,
    'Guard Inbox or authenticator pin ordering is wrong');
  flushSync(() => rightClick(find('.guard-inbox-btn')));
  check(!find('.context-menu'), 'Inbox has a pin menu');
  click(find('.guard-unlinked-toggle'));
  check(find('.guard-list-item.muted .guard-item-name').textContent === last.label, 'Unlinked accounts did not sort independently');
  const linkedItem = [...document.querySelectorAll('.guard-list-item')].find((row) => row.textContent.includes(linked.label));
  click(linkedItem);
  const keysTab = [...document.querySelectorAll('.guard-detail .segment-btn')].find((button) =>
    button.textContent === (isRu ? 'Ключи и статус' : 'Keys & status'));
  click(keysTab);
  linkedItem.focus();
  press('F10', linkedItem, true);
  press('ArrowDown');
  press('Enter');
  assertRequest({ source: 'guard', id: linkedGuard.id, expectedKey: linkedGuard.pinKey, expectedLogin: linkedGuard.login, pinned: true }, 3);
  await waitFor(() => find('.guard-list-item .guard-item-name')?.textContent === linked.label, 'Guard pin did not reorder authenticator rows');
  check(linkedItem.classList.contains('active') && keysTab.classList.contains('active'), 'Guard reorder changed selected entry or tab');
  const guardCode = linkedItem.querySelector('.guard-item-code');
  check(guardCode && linkedItem.querySelector('.guard-pin-badge').getBoundingClientRect().right <= guardCode.getBoundingClientRect().left,
    'Guard pin badge overlaps or hides the code');
  const otherCode = [...document.querySelectorAll('.guard-item-code')].find((button) => button !== guardCode);
  await rejectCopy(otherCode, 'FGHIJ', guardCopyError, '.guard-item-code.copied');
  await rejectCopy(find('.guard-totp-copy-area'), 'ABCDE', guardCopyError, '.guard-totp-stage.is-copied');
  click(otherCode);
  const copiedMessage = lang === 'ru' ? 'Код Guard скопирован' : 'Guard code copied';
  await waitFor(() => copied === 'FGHIJ' && otherCode.classList.contains('copied') && toast() === copiedMessage,
    'Guard sidebar did not confirm the async clipboard write safely');
  check(linkedItem.classList.contains('active'), 'Copying a Guard code changed the current selection');
  click(find('.guard-totp-copy-area'));
  await waitFor(() => copied === 'ABCDE' && find('.guard-totp-stage.is-copied') && toast() === copiedMessage,
    'Guard detail did not confirm the async clipboard write safely');
  const standaloneItem = otherCode.closest('.guard-list-item');
  flushSync(() => rightClick(standaloneItem));
  click(action(unpin));
  assertRequest({ source: 'guard', id: secondGuard.id, expectedKey: secondGuard.pinKey, expectedLogin: secondGuard.login, pinned: false }, 4);
  await waitFor(() => !standaloneItem.querySelector('.guard-pin-badge'), 'Standalone Guard did not unpin');
  // The menu and toast sequence numbers coincide here. Both siblings must survive reconciliation independently.
  const pinToast = find('.toast');
  flushSync(() => rightClick(standaloneItem));
  check(pinToast && find('.toast') === pinToast && action(pin), 'Guard menu replaced the pin notification');
  const guardSearch = find('.guard-sidebar-search input');
  changeInput(guardSearch, 'example');
  check(!find('.context-menu') && document.activeElement === guardSearch,
    `Guard search left the menu open (${!!find('.context-menu')}) or stole input focus (${document.activeElement?.className})`);
  check(find('.toast') === pinToast && !standaloneItem.isConnected, 'Guard search lost the toast or failed to filter the menu target');
  changeInput(guardSearch, '');
  guardSearch.blur();
  const unlinked = [...document.querySelectorAll('.guard-list-item.muted')]
    .find((row) => row.querySelector('.guard-item-name').textContent === other.label);
  flushSync(() => rightClick(unlinked));
  click(action(pin));
  assertRequest({ source: 'vault', id: other.id, expectedKey: other.pinKey, expectedLogin: other.login, pinned: true }, 5);
  await waitFor(() => find('.guard-list-item.muted .guard-item-name')?.textContent === other.label, 'Without Guard pin did not reorder unlinked accounts');
  check(find('.guard-list-item .guard-item-name').textContent === linked.label, 'Without Guard pin reordered the authenticator group');
  const unlinkedPc = [...document.querySelectorAll('.guard-list-item.muted')]
    .find((row) => row.querySelector('.guard-item-name').textContent === pcOther.personaName);
  flushSync(() => rightClick(unlinkedPc));
  click(action(pin));
  assertRequest({ source: 'pc', id: steamId2, expectedKey: pcOther.pinKey, pinned: true }, 6);
  await waitFor(() => unlinkedPc.querySelector('.guard-pin-badge'), 'Unlinked PC row did not pin');

  switchTab(0);
  const rowFor = (label) => [...document.querySelectorAll('.account-row')]
    .find((row) => row.querySelector('.acc-label').textContent === label);
  flushSync(() => rightClick(rowFor(other.label)));
  check(action(unpin), 'Pinned Vault row did not open an unpin menu');
  vaultRows = vaultRows.map((row) => row.id === other.id ? { ...row, pinnedAt: null } : row);
  flushSync(() => onCheckProgress({
    scope: 'vault', accountId: other.id, state: 'done',
    result: { ...ban, steamId: null, checkedAt: 2 },
    vaultAccount: { steamId: null, pinKey: other.pinKey, pinnedAt: null, pinKeyChanged: false },
  }));
  check(action(pin), 'An open menu did not reflect the live pin state for its target');
  const learned = { steamId: steamId2, pinKey: pcOther.pinKey, pinnedAt: 124, pinKeyChanged: true };
  const result = { ...ban, steamId: steamId2, checkedAt: 3 };
  learning = true;
  vaultRows = vaultRows.map((row) => row.id === other.id ? { ...row, ...learned, lastCheck: result } : row);
  localRows = localRows.map((row) => row.steamId === steamId2 ? { ...row, pinnedAt: learned.pinnedAt } : row);
  flushSync(() => onCheckProgress({ scope: 'vault', accountId: other.id, state: 'done', result, vaultAccount: learned }));
  check(!find('.context-menu'), 'A changed pin key left a stale menu open');
  check(find('.account-row') === rowFor(other.label) && find('.account-row .acc-pin-badge') &&
    find('.account-row .acc-mono')?.textContent === steamId2 && find('.account-row .ban-badge.perm'),
  'Check progress did not immediately update the SteamID, pin timestamp, and check result');
  flushSync(() => rightClick(rowFor(other.label)));
  click(action(unpin));
  assertRequest({ source: 'vault', id: other.id, expectedKey: learned.pinKey, expectedLogin: other.login, pinned: false }, 7);
  learning = false;
  learnedVault.resolve(vaultRows);
  await delay(16);
  render(null);
};

const testPcRefreshAndRemoval = async () => {
  const subscribe = () => noop;
  const secondId = '76561197960287930';
  const second = { ...pcAccount, steamId: secondId, pinKey: `steam:${secondId}`, login: 'second', personaName: 'Second PC row' };
  const guard = {
    id: 'guard', source: 'standalone', label: 'Loaded Guard entry', pinKey: 'guard:guard', pinnedAt: null,
    login: 'guard', steamId: null, note: '', capabilities: {},
  };
  let settings = { language: 'en', steamPaths: ['Saved Steam folder'] };
  let pcRows = [pcAccount, second];
  let statusFails = true;
  let pcRequests = 0;
  let vaultRequests = 0;
  let nextPc;
  let nextVault;
  const summary = async () => ({ checked: 1, total: 1, canceled: false });
  const toast = () => find('.toast')?.textContent ?? '';
  const checkAll = () => click([...document.querySelectorAll('button')].find((button) => button.textContent.trim() === 'Check all'));
  window.steamDock = {
    accounts: {
      list: async () => {
        vaultRequests++;
        const request = nextVault;
        nextVault = undefined;
        return request?.promise ?? [account];
      },
    },
    pc: {
      list: async () => {
        pcRequests++;
        const request = nextPc;
        nextPc = undefined;
        return request?.promise ?? pcRows;
      },
      login: async () => ({ ok: true }),
      checkAll: summary,
      remove: async (id) => {
        pcRows = pcRows.filter((row) => row.steamId !== id);
        return id === secondId
          ? { ok: false, removed: true, error: 'SteamDock could not clear its saved metadata.' }
          : { ok: false, rescan: true, error: 'Failed to read local.vdf' };
      },
    },
    guard: {
      list: async () => [guard], onTimeSynced: subscribe, onRefreshProgress: subscribe,
      codesSnapshot: async () => ({ codes: {}, timeOffsetSec: 0, epochSlot: Math.floor(Date.now() / 30_000) }),
    },
    settings: { get: async () => settings },
    steam: {
      status: async () => {
        if (statusFails) throw new Error('PC status failed');
        return { found: true, detectedPaths: [] };
      },
      removeSavedDir: async (dir) => {
        settings = { ...settings, steamPaths: settings.steamPaths.filter((saved) => saved !== dir) };
        return settings;
      },
      login: async () => ({ ok: true }),
      checkAll: summary,
      onLoginProgress: subscribe, onGuardPrompt: subscribe, onGuardPromptDismiss: subscribe, onCheckProgress: subscribe,
    },
    updates: { onState: subscribe, get: async () => undefined },
    window: { onMaximizedChanged: subscribe, isMaximized: async () => false },
  };

  render(<App />);
  await waitFor(() => find('.account-row'), 'Initial PC status failure prevented Vault from loading');
  check(!find('main [role="alert"]'), 'Initial PC status failure replaced Vault with an error');
  switchTab(2);
  check(find('.guard-list-item .guard-item-name')?.textContent === guard.label, 'Initial PC failure prevented Guard from loading');
  switchTab(1);
  await waitFor(() => find('main [role="alert"]')?.textContent.includes('PC status failed'), 'PC error was not scoped to the PC view');
  statusFails = false;
  click(find('main [role="alert"] button'));
  await waitFor(() => document.querySelectorAll('.account-row').length === 2, 'PC rescan did not recover');

  const staleScan = nextPc = deferred();
  click(find('button[aria-label="Rescan Steam folder"]'));
  const stalledRefresh = nextVault = deferred();
  click(find('.steam-trigger'));
  click(find('.popover-remove'));
  await waitFor(() => !find('.popover-remove'), 'Removing a saved folder did not commit settings before refreshing');
  staleScan.resolve([{ ...second, personaName: 'Stale scan result' }]);
  await delay(32);
  check(!toast().includes('Found on PC') && !find('main').textContent.includes('Stale scan result'),
    'A superseded scan provided stale rows or a rescan toast');
  stalledRefresh.resolve([account]);
  await delay(16);
  click(find('.steam-trigger'));

  switchTab(0);
  const outdatedVault = nextVault = deferred();
  const vaultBeforeCheck = vaultRequests;
  checkAll();
  await waitFor(() => vaultRequests > vaultBeforeCheck, 'Vault check did not start refreshing');
  click(find('.account-row .login-btn'));
  await waitFor(() => vaultRequests > vaultBeforeCheck + 1, 'Vault login did not supersede the check refresh');
  outdatedVault.resolve([account]);
  await delay(32);
  check(!toast().includes('Checked '), 'A superseded Vault refresh showed a bulk check summary');

  switchTab(1);
  await delay(16);
  const outdatedPc = nextPc = deferred();
  const pcBeforeCheck = pcRequests;
  checkAll();
  await waitFor(() => pcRequests > pcBeforeCheck, 'PC check did not start refreshing');
  click(find('.account-row .login-btn'));
  await waitFor(() => pcRequests > pcBeforeCheck + 1, 'PC login did not supersede the check refresh');
  outdatedPc.resolve(pcRows);
  await delay(32);
  check(!toast().includes('Checked '), 'A superseded PC refresh showed a bulk check summary');

  const remove = (login) => {
    click(find(`button[aria-label="Remove ${login} from PC"]`));
    click(find('.modal-footer .btn-danger'));
  };
  remove(second.login);
  await waitFor(() => !find(`button[aria-label="Remove ${second.login} from PC"]`) &&
    toast() === 'SteamDock could not clear its saved metadata.', 'PC metadata failure left a stale row or hid the partial error');
  const pcBeforeRemoval = pcRequests;
  remove(pcAccount.login);
  await waitFor(() => !find('.account-row') && toast() === 'Failed to read local.vdf', 'VDF failure did not refresh the changed PC list');
  check(pcRequests > pcBeforeRemoval, 'VDF failure did not rescan the PC list');
  render(null);
};

const testGuardTiming = async () => {
  render(null);
  const originalNow = Date.now;
  const originalSetTimeout = window.setTimeout;
  const originalClearTimeout = window.clearTimeout;
  const previousSteamDock = window.steamDock;
  let now = Math.floor(originalNow() / 30_000) * 30_000 + 1000;
  let visibility = 'visible';
  let nextTimerId = 0;
  const timers = new Map();
  Date.now = () => now;
  window.setTimeout = (callback, ms, ...args) => {
    const id = ++nextTimerId;
    timers.set(id, { at: now + Math.max(1, ms || 0), run: () => callback(...args) });
    return id;
  };
  window.clearTimeout = (id) => timers.delete(id);
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => visibility });
  const setVisibility = (state) => {
    visibility = state;
    flushSync(() => document.dispatchEvent(new Event('visibilitychange')));
  };
  const advance = (ms) => flushSync(() => {
    const stop = now + ms;
    for (;;) {
      const next = [...timers].filter(([, timer]) => timer.at <= stop).sort((a, b) => a[1].at - b[1].at)[0];
      if (!next) break;
      const [id, timer] = next;
      now = Math.max(now, timer.at);
      timers.delete(id);
      timer.run();
    }
    now = stop;
  });

  try {
    let requests = 0;
    let parentRenders = 0;
    let clock;
    let timeSynced;
    let offset = 0;
    let ids = ['first'];
    const countdown = () => find('.test-countdown')?.textContent;
    window.steamDock = {
      guard: {
        codesSnapshot: async () => {
          requests++;
          return {
            ...getGuardTime(Date.now(), offset),
            timeOffsetSec: offset, timeSyncedAt: offset ? Date.now() : null,
            codes: Object.fromEntries(ids.map((id) => [id, 'ABCDE'])),
          };
        },
        onTimeSynced: (listener) => { timeSynced = listener; return noop; },
      },
    };
    const Countdown = ({ offset }) => <span className="test-countdown">{useGuardRemainingSeconds(offset)}</span>;
    const ClockProbe = ({ entries }) => {
      parentRenders++;
      clock = useGuardClock(entries);
      return <Countdown offset={clock.timeOffsetSec} />;
    };
    render(<ClockProbe entries={[{ id: 'first' }]} />);
    await waitFor(() => clock.codes.first === 'ABCDE', 'Initial Guard slot did not load');
    const initialRenders = parentRenders;
    advance(1000);
    check(countdown() === '28' && requests === 1 && parentRenders === initialRenders,
      'Guard countdown rerendered its parent or refetched within the same slot');

    setVisibility('hidden');
    advance(59_000);
    check(countdown() === '28' && requests === 1, 'Guard countdown or snapshot kept ticking in a hidden document');
    check(clock.getCurrentCode('first') === null, 'A stale Guard code could still be copied');
    setVisibility('visible');
    await waitFor(() => clock.codes.first === 'ABCDE', 'Guard slot did not reload on visibility change');
    check(countdown() === '29' && requests === 2, 'Guard countdown did not resync on visibility change');

    ids = ['second'];
    render(<ClockProbe entries={[{ id: 'second' }]} />);
    await waitFor(() => clock.codes.second === 'ABCDE', 'Guard IDs changed without refreshing the codes');
    check(requests === 3 && clock.getCurrentCode('first') === null, 'Replaced Guard IDs retained a previous code');
    offset = 5;
    flushSync(() => timeSynced({ ok: true, offsetSec: offset, syncedAt: now }));
    await waitFor(() => clock.timeOffsetSec === 5 && countdown() === '24', 'Steam offset did not reach the countdown');
    check(requests === 4, 'Steam time sync did not fetch exactly one snapshot');
    advance(24_000);
    await waitFor(() => clock.codes.second === 'ABCDE', 'New Guard slot did not load at the offset boundary');
    check(requests === 5 && countdown() === '30', 'Guard codes did not follow the offset slot boundary');

    const beforeJump = clock.getCurrentCode('second').expiresAt;
    now += 60_000;
    check(clock.getCurrentCode('second') === null, 'Copy returned a code from before the wall-clock jump');
    advance(0);
    await waitFor(() => clock.getCurrentCode('second')?.expiresAt === beforeJump + 60_000,
      'Guard slot did not refresh on the next visible tick after the wall-clock jump');
    check(requests === 6 && clock.codes.second === 'ABCDE', 'Visible clock jump did not update displayed Guard codes');
    now += 60_000;
    flushSync(() => window.dispatchEvent(new Event('focus')));
    await waitFor(() => clock.getCurrentCode('second')?.expiresAt === beforeJump + 120_000,
      'Window focus did not refresh the Guard slot before another tick');
    check(requests === 7 && visibility === 'visible', 'Focus refresh depended on a visibility transition');

    const snapshot = window.steamDock.guard.codesSnapshot;
    const oldSnapshot = deferred();
    window.steamDock.guard.codesSnapshot = () => oldSnapshot.promise;
    let refreshing;
    flushSync(() => { refreshing = clock.refreshCodes(); });
    check(!clock.codes.second && !clock.getCurrentCode('second'), 'Replacing a Guard retained the old code during reload');
    setVisibility('hidden');
    await clock.refreshCodes();
    oldSnapshot.resolve(await snapshot());
    await refreshing;
    check(!clock.getCurrentCode('second'), 'An older request restored a replaced code while hidden');
    window.steamDock.guard.codesSnapshot = async () => ({ ...await snapshot(), codes: { second: 'FGHIJ' } });
    setVisibility('visible');
    await waitFor(() => clock.codes.second === 'FGHIJ', 'Same-ID replacement did not load when visible again');

    const pendingCopy = deferred();
    const hero = (id, code) => <GuardHeroCard
      entry={{ id, label: id, login: id, source: 'standalone', capabilities: {} }}
      code={code} timeOffsetSec={0} timeSyncedAt={null} onCopyCode={() => pendingCopy.promise}
    />;
    render(hero('first', 'ABCDE'));
    click(find('.guard-totp-copy-area'));
    render(hero('second', 'ABCDE'));
    pendingCopy.resolve(true);
    await delay(16);
    check(!find('.guard-totp-stage.is-copied'), 'A delayed copy marked a different account as copied');
    click(find('.guard-totp-copy-area'));
    await waitFor(() => find('.guard-totp-stage.is-copied'), 'The current account did not show copy feedback');
    render(hero('second', 'FGHIJ'));
    check(!find('.guard-totp-stage.is-copied'), 'A new code inherited feedback for the previous time slot');

    const rcode = 'R12345';
    const uri = 'otpauth://totp/Steam:example';
    const slow = deferred();
    let rcodeReads = 0;
    window.steamDock.guard.revealSecret = async (id, field) => {
      if (id === 'slow') return slow.promise;
      if (field === 'uri') return uri;
      rcodeReads++;
      return rcode;
    };
    const messages = [];
    const pane = (id) => (
      <GuardKeysPane entry={{
        id, source: 'standalone', label: id, login: id, note: '', hasUri: true,
        capabilities: { hasRevocationCode: true, hasTotp: true },
      }} totalGuardCount={2} onToast={(kind, message) => messages.push([kind, message])} />
    );
    const rcodeText = () => find('.guard-rcode-val')?.textContent;
    const uriText = () => find('.guard-uri-box code')?.textContent;
    render(pane('first'));
    click(find('[aria-label="Reveal R-code"]'));
    click(find('.guard-uri-row button'));
    await waitFor(() => rcodeText() === rcode && uriText() === uri, 'Guard secrets did not reveal');
    for (const [label, expected] of [['R-code', rcode], ['otpauth URI', uri]]) {
      const write = deferred();
      let args;
      window.steamDock.copyText = (...values) => { args = values; return write.promise; };
      click(find(`[aria-label="Copy ${label}"]`));
      check(args?.[0] === expected && args[1] === 30_000 && !messages.length, 'Secret copy bypassed the timer or confirmed too early');
      write.reject(new Error(expected));
      await waitFor(() => messages.length === 1, 'Secret clipboard failure was not reported');
      const [kind, message] = messages.pop();
      check(kind === 'err' && !message.includes(expected), 'Secret clipboard failure leaked the value or reported success');
    }
    advance(29_999);
    check(rcodeText() === rcode && uriText() === uri, 'Guard secrets hid before 30 seconds');
    advance(1);
    check(rcodeText() !== rcode && !uriText(), 'Guard secrets remained visible after 30 seconds');

    click(find('[aria-label="Reveal R-code"]'));
    await waitFor(() => rcodeText() === rcode, 'R-code did not reveal again after expiry');
    check(rcodeReads === 2, 'The expired R-code remained in React state');
    click(find('[aria-label="Hide R-code"]'));
    click(find('[aria-label="Reveal R-code"]'));
    await waitFor(() => rcodeText() === rcode, 'R-code did not reveal again after manually hiding');
    check(rcodeReads === 3, 'Manual hide retained the R-code in React state');

    render(pane('slow'));
    check(rcodeText() !== rcode && !uriText(), 'Switching Guard entries retained a revealed secret');
    click(find('[aria-label="Reveal R-code"]'));
    render(pane('second'));
    slow.resolve(rcode);
    await delay(16);
    check(rcodeText() !== rcode, 'A delayed reveal leaked a secret after switching entries');
    click(find('[aria-label="Reveal R-code"]'));
    await waitFor(() => rcodeText() === rcode, 'The selected entry did not reveal its R-code');
    render(null);
    check(![...timers.values()].some((timer) => timer.at === now + 30_000), 'Unmount left a Guard secret timer running');

    const expiresIn = 1350;
    const permanentCheck = { status: 'ok', checkedAt: now, cs2Banned: true, gcOk: true, gcpdOk: true };
    const coolingCheck = {
      ...permanentCheck, cs2Banned: false,
      cooldown: { expiresAt: now + expiresIn, sources: [], isCalibration: false, isVacLive: false },
    };
    const vaultRows = [
      { ...account, hasGuard: false, lastCheck: permanentCheck },
      { ...account, id: 'cooldown', label: 'Temporary cooldown', hasGuard: false, lastCheck: coolingCheck },
    ];
    window.steamDock = {
      ...previousSteamDock,
      accounts: { ...previousSteamDock.accounts, list: async () => vaultRows },
      guard: { ...previousSteamDock.guard, list: async () => [] },
    };
    render(<App />);
    const count = () => find('.ban-filter-pill')?.textContent.trim();
    await waitFor(() => count()?.endsWith('2') && find('.ban-badge.cooldown'), 'Initial cooldown filter was not populated');
    click(find('.ban-filter-pill'));
    advance(expiresIn - 1);
    check(count()?.endsWith('2'), 'Cooldown left the active filter before expiry');
    advance(1);
    check(count()?.endsWith('1') && !find('.ban-badge.cooldown') && find('.ban-filter-pill.active'),
      'Expired cooldown left the active badge count or filter stale');
  } finally {
    render(null);
    Date.now = originalNow;
    window.setTimeout = originalSetTimeout;
    window.clearTimeout = originalClearTimeout;
    window.steamDock = previousSteamDock;
    delete document.visibilityState;
  }
};

const testMafilePreviewReset = async () => {
  const pending = deferred();
  const reads = [];
  window.steamDock = {
    guard: { preview: async (text) => {
      reads.push(text);
      return text === 'slow' ? pending.promise : { accountName: text };
    } },
  };
  const Probe = ({ text, picked }) => {
    const { info } = useMafilePreview(picked ? '' : text, noop);
    return <output>{(picked ?? info)?.accountName}</output>;
  };
  const output = () => find('output').textContent;
  render(<Probe text="  pasted  " />);
  await waitFor(() => output() === 'pasted', 'Mafile preview did not load');
  render(<Probe text="" />);
  check(output() === '', 'Clearing the field retained the preview');
  render(<Probe text="pasted" />);
  check(output() === '', 'Reentering the same text reused its old preview');
  await waitFor(() => output() === 'pasted', 'Reentered input was not previewed');
  render(<Probe text="slow" />);
  await waitFor(() => reads.includes('slow'), 'The pending pasted preview never started');
  render(<Probe text="slow" picked={{ accountName: 'picked' }} />);
  pending.resolve({ accountName: 'wrong' });
  await delay(16);
  check(output() === 'picked', 'A delayed pasted preview overrode the native selection');
  render(<Probe text="" />);
  check(output() === '', 'Clearing the native selection restored the pasted preview');
  check(reads.filter((value) => value === 'pasted').length === 2, 'The hook retained a pasted preview after clearing');
  render(null);
};

const testPartialMafileImport = async () => {
  const files = ['accepted', 'rejected'].map((name) => ({
    name: `${name}.maFile`, stagedId: name, preview: { valid: true, accountName: name },
  }));
  const conflict = 'The rejected file belongs to a different Steam account';
  const firstResults = [{ ok: true }, { ok: false, error: conflict }];
  const pendingPicker = deferred();
  let bulkCalls = 0;
  let guardCalls = 0;
  const checkRetry = (items) => check(items.length === 1 && items[0].stagedId === 'rejected', 'Retry included an imported file');
  window.steamDock = {
    accounts: { bulkImport: async (input, { mafiles }) => {
      if (++bulkCalls === 1) {
        check(mafiles.length === 2, 'Bulk import did not receive both files');
        return { added: 1, addedStandalone: 1, skipped: 2, errors: [conflict], mafileResults: firstResults, importedLineIndices: [0] };
      }
      if (bulkCalls === 2) {
        checkRetry(mafiles);
        check(input === 'invalid line', 'Bulk retry included an imported account or lost an invalid line');
        return { added: 0, addedStandalone: 1, skipped: 1, errors: ['Invalid line'], mafileResults: [{ ok: true }], importedLineIndices: [] };
      }
      check(!mafiles && input === 'fixed:password', 'Corrected retry resubmitted a file or lost the corrected line');
      return { added: 1, skipped: 0, errors: [], mafileResults: [], importedLineIndices: [0] };
    } },
    guard: {
      pickFiles: () => pendingPicker.promise,
      discardFiles: async () => {},
      import: async (items) => {
        if (++guardCalls === 1) {
          check(items.length === 2, 'Guard import did not receive both files');
          return { linked: 0, replaced: 0, addedStandalone: 1, skipped: 1, errors: [conflict], mafileResults: firstResults, entryIds: ['first'] };
        }
        checkRetry(items);
        return { linked: 0, replaced: 1, addedStandalone: 0, skipped: 0, errors: [], mafileResults: [{ ok: true }], entryIds: ['second'] };
      },
    },
  };
  const modal = (child) => <I18nProvider lang="en">{child}</I18nProvider>;
  const submit = () => find('.modal button[type="submit"]');
  const confirmPartial = async (rows) => await waitFor(() => {
    const remaining = [...document.querySelectorAll(rows)];
    return remaining.length === 1 && remaining[0].textContent.includes('rejected') &&
      find('.form-error')?.textContent === conflict && !submit().disabled;
  }, 'Partial import did not keep only the rejected file and show its reason');

  let keepOpen;
  render(modal(<AddAccountModal initialTab="bulk" onClose={noop} onSaved={(_message, keep) => { keepOpen = keep; }} />));
  changeInput(find('#bulk-input'), 'new-account:password\ninvalid line');
  click(find('label[for="bulk-input"] button'));
  click(submit());
  check(submit().disabled && !bulkCalls, 'Bulk import ran before the picker returned its staged files');
  pendingPicker.resolve({ canceled: false, files, errors: [] });
  await waitFor(() => document.querySelectorAll('.guard-bulk-chips .guard-cap-chip').length === 2, 'Bulk files did not load');
  click(submit());
  await confirmPartial('.guard-bulk-chips .guard-cap-chip');
  check(keepOpen === true, 'Bulk import requested modal close after partial success');
  click(submit());
  await waitFor(() => keepOpen && !submit().disabled && !find('.guard-bulk-chips') &&
    find('#bulk-input').value === 'invalid line' && find('.form-error')?.textContent === 'Invalid line',
  'Bulk import lost the rejected account after all files succeeded');
  changeInput(find('#bulk-input'), 'fixed:password');
  click(submit());
  await waitFor(() => keepOpen === false, 'Bulk import did not complete on retry');

  keepOpen = undefined;
  render(modal(<GuardImportModal accounts={[]} entries={[]} initialFiles={files} onClose={noop}
    onImported={(_message, _id, keep) => { keepOpen = keep; }} />));
  click(submit());
  await confirmPartial('.guard-import-row');
  check(keepOpen === true, 'Guard import requested modal close after partial success');
  click(submit());
  await waitFor(() => keepOpen === false, 'Guard import did not complete on retry');
  render(null);

  const read = deferred();
  const preview = deferred();
  const file = new File(['dropped'], 'dropped.maFile');
  let readCalls = 0;
  Object.defineProperty(file, 'text', {
    value: () => {
      readCalls++;
      return read.promise;
    },
  });
  let previewCalls = 0;
  let previewContent;
  window.steamDock.guard.preview = (content) => {
    previewCalls++;
    previewContent = content;
    return preview.promise;
  };

  render(modal(<GuardImportModal accounts={[]} entries={[]} onClose={noop} onImported={noop} />));
  check(!submit().disabled && !find('.guard-import-row'),
    'Before drop, guard import should have an enabled submit button and no rows');

  const dataTransfer = new DataTransfer();
  dataTransfer.items.add(file);
  flushSync(() => find('.guard-dropzone').dispatchEvent(new DragEvent('drop', { bubbles: true, dataTransfer })));
  check(readCalls === 1 && previewCalls === 0 && submit().disabled,
    'After drop, guard import should read the file once, defer preview, and disable submit');

  read.resolve('dropped');
  await waitFor(() => previewCalls === 1 && previewContent === 'dropped',
    'After file read, guard import should preview the dropped content exactly once');
  check(submit().disabled && !find('.guard-import-row'),
    'While preview is pending, guard import should keep submit disabled and show no rows');

  preview.resolve({ valid: true, accountName: 'dropped' });
  await waitFor(() => {
    const rows = document.querySelectorAll('.guard-import-row');
    return !submit().disabled && rows.length === 1 && rows[0].textContent.includes('dropped.maFile') &&
      !find('.form-error');
  }, 'After preview, guard import should enable submit and show one dropped.maFile row without errors');
  render(null);
};

const run = async () => {
  check(window.innerWidth === 780, `Expected 780px viewport, got ${window.innerWidth}px`);
  check(window.innerHeight === 460, `Expected 460px viewport, got ${window.innerHeight}px`);
  await document.fonts.ready;

  render(
    <I18nProvider lang="ru">
      <div style={{ width: 676, marginLeft: 104 }}>
        <AccountRow account={account} index={0} isActiveSteamUser isSelected
          isDeleting={false} isChecking={false} guardCode="WWWWW" guardTimeOffsetSec={0}
          onCopyGuardCode={async () => true} pendingConfirmations={0} loginProgress={null}
          anyBusy={false} onSelect={noop} onLogin={noop} onCancelLogin={noop}
          onCheck={noop} onOpenGuard={noop} onEdit={noop} onDelete={noop} onCopyLogin={noop}
          onContextMenu={noop}
        />
      </div>
    </I18nProvider>,
  );
  check(document.querySelectorAll('.row-tools button').length === 4, 'Vault row should keep only 4 action buttons');
  check(!find('.row-tools [aria-label*="CS2"]'), 'Vault row should not render a CS2 code button');

  render(
    <I18nProvider lang="ru">
      <div style={{ width: 676, marginLeft: 104 }}>
        <PcAccountRow account={pcAccount} index={0} isActiveSteamUser isSelected
          isDeleting={false} isChecking={false} loginProgress={null} anyBusy={false}
          onSelect={noop} onLogin={noop} onCancelLogin={noop} onCheck={noop}
          onLinkToken={noop} onDelete={noop} onCopyLogin={noop} onContextMenu={noop}
        />
      </div>
    </I18nProvider>,
  );
  check(document.querySelectorAll('.row-tools button').length === 4, 'PC row should keep only 4 action buttons');
  check(!find('.row-tools [aria-label*="CS2"]'), 'PC row should not render a CS2 code button');

  for (const lang of ['en', 'ru']) {
    render(
      <I18nProvider lang={lang}>
        <div style={{ width: 490 }}>
          <GuardHeroCard entry={{
            label: 'LongUnbrokenGuardTitle'.repeat(12), login: 'example', source: 'standalone', steamId,
            capabilities: { hasConfirmations: true, hasMobileSession: true },
          }} code={null} timeOffsetSec={0} timeSyncedAt={null} syncingTime={false}
            onSyncTime={noop} onCopyCode={noop} onCopyCs2Code={async () => true} onOpenQr={noop}
            onOpenConnectSession={noop} onOpenPromote={noop} onOpenFinalize={noop} onLaunchSteam={noop}
          />
        </div>
      </I18nProvider>,
    );
    const title = find('.guard-hero-name');
    check(title.scrollWidth <= title.clientWidth + 1 &&
      title.getBoundingClientRect().right <= bounds('.guard-hero-actions').left &&
      bounds('.guard-hero-actions').right <= bounds('.guard-hero-head').right + 0.1,
      `${lang} long Guard title overlaps header actions`);
    const copyBtn = find('.guard-cs2-code');
    check(copyBtn?.getAttribute('aria-label')?.endsWith(': SLPBA-SJTN'),
      `${lang} Guard CS2 copy button name is missing the friend code`);

    const label = lang === 'ru' ? 'Скопировать код CS2' : 'Copy CS2 friend code';
    const items = [
      { kind: 'item', id: 'copy-cs2', label, icon: null, hint: 'SLPBA-SJTN', onClick: noop },
          ...Array.from({ length: 18 }, (_, index) => ({
        kind: 'item', id: String(index), label: 'Long context menu action '.repeat(5), icon: null, onClick: noop,
      })),
    ];
    const renderMenu = (key, x, y) => render(<ContextMenu key={key} x={x} y={y} items={items} onClose={noop} />);
    renderMenu(`measure-${lang}`, 8, 8);
    const initialMenu = find('.context-menu');
    check(initialMenu.offsetWidth === 292, `Expected a 292px menu, got ${initialMenu.offsetWidth}px`);
    const cs2Label = find('.context-menu-item .context-menu-label');
    check(cs2Label.scrollWidth <= cs2Label.clientWidth + 1, `${lang} CS2 menu label was truncated`);
    renderMenu(`edge-${lang}`, innerWidth - initialMenu.offsetWidth + 2, innerHeight - initialMenu.offsetHeight + 2);
    settleAnimations();
    const menu = bounds('.context-menu');
    check(menu.right <= innerWidth - 8 + 0.1 && menu.bottom <= innerHeight - 8 + 0.1,
      `${lang} settled context menu exceeds the viewport margin at ${menu.right}, ${menu.bottom}`);
    const scrollMenu = find('.context-menu');
    check(scrollMenu.scrollHeight > scrollMenu.clientHeight, 'Tall menu was not scrollable');
    press('ArrowUp');
    check(document.activeElement?.matches('.context-menu-item'), 'ArrowUp did not focus a real menu item');
    const focused = document.activeElement.getBoundingClientRect();
    check(focused.bottom <= menu.bottom + 0.1 && scrollMenu.scrollTop > 0, 'Keyboard focus was clipped in the tall menu');
    scrollMenu.dispatchEvent(new WheelEvent('wheel', { bubbles: true, deltaY: 45 }));
    check(!find('.context-menu.closing'), 'Scrolling within the menu closed it');
    await testAppPins(lang);
    await testWorkshopSettings(lang);
  }
  await testAppRaces();
  await testInvisibleSettings();
  await testPcLoginAfterPathChange('select');
  await testPcLoginAfterPathChange('remove');
  await testPcRefreshAndRemoval();
  await testGuardTiming();
  await testMafilePreviewReset();
  await testPartialMafileImport();
};

run().then(
  () => parent.postMessage('PASS', '*'),
  (error) => parent.postMessage(error.message, '*'),
);
