import '@fontsource-variable/onest';
import '@fontsource-variable/jetbrains-mono';
import { flushSync } from 'react-dom';
import { createRoot } from 'react-dom/client';
import { App } from '../../src/renderer/App';
import { AccountRow } from '../../src/renderer/components/AccountRow';
import { ContextMenu } from '../../src/renderer/components/ContextMenu';
import { PcAccountRow } from '../../src/renderer/components/PcAccountRow';
import { GuardHeroCard } from '../../src/renderer/components/guard/GuardHeroCard';
import { I18nProvider } from '../../src/renderer/i18n';
import '../../src/renderer/styles/global.css';
import '../../src/renderer/styles/guard.css';

const root = createRoot(document.querySelector('#root'));
const noop = () => {};
const steamId = '76561199222784677';
const account = {
  id: 'vault', login: 'example', label: 'Competitive Steam account', steamId,
  authKind: 'password', hasGuard: true, note: 'Example note', lastCheck: null,
};
const pcAccount = {
  steamId, login: 'example', personaName: 'Competitive Steam account',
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
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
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

const testAppRaces = async () => {
  const firstVault = deferred();
  const oldPc = deferred();
  const staleVault = deferred();
  const renamedVault = deferred();
  const first = { ...account, login: 'refreshed-vault', steamId: null, note: '', hasGuard: false };
  const second = { ...first, id: 'second', login: 'other', label: 'Second Vault row' };
  const guard = { id: 'guard', source: 'standalone', label: 'Loaded Guard entry' };
  const subscribe = () => noop;
  let onCheckProgress;
  let vaultRequests = 0;
  let pcRequests = 0;
  window.steamDock = {
    accounts: {
      list: () => {
        vaultRequests++;
        return vaultRequests === 1 ? firstVault.promise : vaultRequests === 2 ? staleVault.promise : renamedVault.promise;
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
  const switchTab = (index) => flushSync(() => document.querySelectorAll('.mode-rail-btn')[index].click());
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
  flushSync(() => onCheckProgress({ scope: 'vault', accountId: first.id, state: 'done', result }));
  const refreshed = { ...first, label: first.login, lastCheck: { ...result, checkedAt: 1, cs2Banned: false } };
  staleVault.resolve([refreshed, second]);
  await waitFor(() => find('.account-row .acc-label')?.textContent === refreshed.label, 'The refreshed Vault did not render');
  check(find('.account-row .acc-mono')?.textContent === steamId, 'Refresh erased the SteamID from check progress');
  check(find('.account-row .ban-badge.perm'), 'Refresh erased the newer CS2 check');

  flushSync(() => find('.account-row .login-btn').click());
  await waitFor(() => vaultRequests === 3, 'The second login did not start a Vault refresh');
  const staleCheck = { status: 'ok', steamId, checkedAt: 3, cs2Banned: true, gcOk: true, gcpdOk: true };
  flushSync(() => onCheckProgress({ scope: 'vault', accountId: first.id, state: 'done', result: staleCheck }));
  const renamed = { ...first, login: 'renamed-vault', label: 'renamed-vault', steamId: null, lastCheck: null };
  renamedVault.resolve([renamed, second]);
  await waitFor(() => find('.account-row .acc-label')?.textContent === 'renamed-vault', 'The renamed Vault row did not render');
  check(!find('.account-row .acc-mono'), 'Delayed check restored the old account SteamID onto a renamed row');
  check(!find('.account-row .ban-badge.perm'), 'Delayed check restored the old ban badge onto a renamed row');

  const rightClick = (row) => row.dispatchEvent(new MouseEvent('contextmenu', {
    bubbles: true, cancelable: true, button: 2, clientX: 24, clientY: 28,
  }));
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
  render(null);
};

const run = async () => {
  check(window.innerWidth === 780, `Expected 780px viewport, got ${window.innerWidth}px`);
  await document.fonts.ready;

  render(
    <I18nProvider lang="ru">
      <div style={{ width: 676, marginLeft: 104 }}>
        <AccountRow account={account} index={0} isActiveSteamUser isSelected
          isDeleting={false} isChecking={false} guardCode="WWWWW" guardRemainingSeconds={29}
          getCurrentGuardCode={() => 'WWWWW'} pendingConfirmations={0} loginStep={null}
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
          isDeleting={false} isChecking={false} loginStep={null} anyBusy={false}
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
          }} code={null} remainingSeconds={29} timeOffsetSec={0} timeSyncedAt={null} syncingTime={false}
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
      ...Array.from({ length: 8 }, (_, index) => ({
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
  }
  await testAppRaces();
};

run().then(
  () => parent.postMessage('PASS', '*'),
  (error) => parent.postMessage(error.message, '*'),
);
