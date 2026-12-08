import {
  AlertTriangle,
  Check,
  Copy,
  Download,
  Loader2,
  Mail,
  Shield,
  ShieldAlert,
  Smartphone,
  X,
} from 'lucide-react';
import { useEffect, useState } from 'react';
import { useI18n } from '../../i18n';

export type LifecycleModalMode = 'add' | 'finalize' | 'transfer' | 'remove';

interface GuardLifecycleModalProps {
  mode: LifecycleModalMode;
  entryId: string;
  entryLabel: string;
  hasStoredRcode?: boolean;
  onClose: () => void;
  onCompleted: (message: string, resolvedEntryId?: string) => void;
  onNeedMobileSession: () => void;
  onToast: (kind: 'ok' | 'err', text: string) => void;
}

export const GuardLifecycleModal = ({
  mode,
  entryId,
  entryLabel,
  hasStoredRcode = false,
  onClose,
  onCompleted,
  onNeedMobileSession,
  onToast,
}: GuardLifecycleModalProps) => {
  const { l } = useI18n();
  const [activeEntryId, setActiveEntryId] = useState(entryId);
  const [step, setStep] = useState<'intro' | 'code' | 'done'>(
    mode === 'finalize' ? 'code' : 'intro',
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [needsMobile, setNeedsMobile] = useState(false);

  // Add / Finalize state
  const [rcode, setRcode] = useState<string | null>(null);
  const [phoneHint, setPhoneHint] = useState<string | null>(null);
  const [activationCode, setActivationCode] = useState('');
  const [validateSms, setValidateSms] = useState(true);
  const [sendingEmail, setSendingEmail] = useState(false);

  // Remove state
  const [removeMethod, setRemoveMethod] = useState<'rcode' | 'sms'>('rcode');
  const [inputRcode, setInputRcode] = useState('');
  const [targetScheme, setTargetScheme] = useState<'email' | 'none'>('email');
  const [removeCookies, setRemoveCookies] = useState(false);
  const [confirmAck, setConfirmAck] = useState(false);
  const [smsCode, setSmsCode] = useState('');

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  useEffect(() => {
    if (mode === 'finalize') {
      void window.steamDock.guard.revealSecret(entryId, 'revocationCode').then((val) => {
        if (val) setRcode(val);
      });
    } else if (mode === 'remove' && hasStoredRcode) {
      void window.steamDock.guard.revealSecret(entryId, 'revocationCode').then((val) => {
        if (val) setInputRcode(val);
      });
    }
  }, [mode, entryId, hasStoredRcode]);

  const exportBackup = async () => {
    const res = await window.steamDock.guard.exportOne(activeEntryId, false);
    if (res.ok) onToast('ok', l('Резервная копия .maFile сохранена', 'Backup .maFile saved'));
    else if (!res.canceled && res.error) onToast('err', res.error);
  };

  const startAdd = async () => {
    setBusy(true);
    setError(null);
    setNeedsMobile(false);
    try {
      const res = await window.steamDock.guard.lifecycleAddStart(activeEntryId);
      if (!res.ok) {
        setError(res.error ?? l('Не удалось начать привязку', 'Failed to start enrollment'));
        if (res.errorCode === 'NEEDS_MOBILE_SESSION' || res.errorCode === 'NO_SESSION') {
          setNeedsMobile(true);
        }
        return;
      }
      if (res.entryId) setActiveEntryId(res.entryId);
      setRcode(res.revocationCode ?? null);
      setPhoneHint(res.phoneNumberHint ?? null);
      setStep('code');
      onToast(
        'ok',
        l('Секреты и R-код сохранены в хранилище', 'Secrets and R-code saved to vault'),
      );
    } finally {
      setBusy(false);
    }
  };

  const resendEmail = async () => {
    setSendingEmail(true);
    setError(null);
    try {
      const res = await window.steamDock.guard.lifecycleSendEmail(activeEntryId);
      if (res.ok) {
        setValidateSms(false);
        onToast('ok', l('Письмо с кодом активации отправлено', 'Activation email sent'));
      } else {
        setError(res.error);
      }
    } finally {
      setSendingEmail(false);
    }
  };

  const finishAdd = async () => {
    if (!activationCode.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const res = await window.steamDock.guard.lifecycleAddFinalize({
        entryId: activeEntryId,
        activationCode: activationCode.trim(),
        validateSmsCode: validateSms,
      });
      if (!res.ok) {
        setError(res.error);
        return;
      }
      onCompleted(
        l('Мобильный Steam Guard активирован!', 'Steam Guard mobile authenticator enabled!'),
        activeEntryId,
      );
    } finally {
      setBusy(false);
    }
  };

  const discardPending = async () => {
    setBusy(true);
    try {
      await window.steamDock.guard.lifecycleAddCancelPending(activeEntryId);
      onCompleted(l('Незавершённая привязка удалена локально', 'Pending enrollment discarded locally'));
    } finally {
      setBusy(false);
    }
  };

  const startChallenge = async () => {
    setBusy(true);
    setError(null);
    setNeedsMobile(false);
    try {
      const res = await window.steamDock.guard.lifecycleChallengeStart(activeEntryId);
      if (!res.ok) {
        setError(res.error);
        if (res.errorCode === 'NEEDS_MOBILE_SESSION' || res.errorCode === 'NO_SESSION') {
          setNeedsMobile(true);
        }
        return;
      }
      setStep('code');
    } finally {
      setBusy(false);
    }
  };

  const finishChallenge = async (generateNewToken: boolean) => {
    if (!smsCode.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const res = await window.steamDock.guard.lifecycleChallengeContinue({
        entryId: activeEntryId,
        smsCode: smsCode.trim(),
        generateNewToken,
      });
      if (!res.ok) {
        setError(res.error ?? l('Ошибка SMS-подтверждения', 'SMS challenge failed'));
        return;
      }
      if (generateNewToken) {
        if (res.entryId) setActiveEntryId(res.entryId);
        setRcode(res.revocationCode ?? null);
        setStep('done');
      } else {
        onCompleted(l('Мобильный Guard отключён в Steam', 'Mobile Guard removed from Steam'));
      }
    } finally {
      setBusy(false);
    }
  };

  const submitRemoveRcode = async () => {
    if (!inputRcode.trim() || !confirmAck) return;
    setBusy(true);
    setError(null);
    setNeedsMobile(false);
    try {
      const res = await window.steamDock.guard.lifecycleRemoveRcode({
        entryId,
        revocationCode: inputRcode.trim(),
        targetScheme,
        removeAllCookies: removeCookies,
      });
      if (!res.ok) {
        setError(res.error ?? l('Не удалось отключить Guard', 'Failed to remove Guard'));
        if (res.errorCode === 'NEEDS_MOBILE_SESSION' || res.errorCode === 'NO_SESSION') {
          setNeedsMobile(true);
        }
        return;
      }
      onCompleted(l('Мобильный Guard отключён в Steam', 'Mobile Guard removed from Steam'));
    } finally {
      setBusy(false);
    }
  };

  const title =
    mode === 'add' || mode === 'finalize'
      ? l(`Подключить Guard: ${entryLabel}`, `Enable Guard: ${entryLabel}`)
      : mode === 'transfer'
        ? l(`Перевыпуск Guard: ${entryLabel}`, `Reissue Guard: ${entryLabel}`)
        : l(`Отключить Guard в Steam: ${entryLabel}`, `Remove Guard from Steam: ${entryLabel}`);

  return (
    <div
      className="modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div className="modal" style={{ maxWidth: 465 }}>
        <div className="modal-header">
          <h2 className="modal-title" style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {mode === 'remove' ? (
              <ShieldAlert size={16} style={{ color: 'var(--danger)' }} />
            ) : (
              <Shield size={16} style={{ color: 'var(--ok)' }} />
            )}
            <span className="truncate">{title}</span>
          </h2>
          <button type="button" className="icon-btn" onClick={onClose} disabled={busy}>
            <X size={16} />
          </button>
        </div>

        <div className="modal-body">
          {/* ADD / FINALIZE */}
          {(mode === 'add' || mode === 'finalize') && step === 'intro' && (
            <>
              <p className="guard-modal-text">
                {l(
                  'SteamDock зарегистрирует новый мобильный аутентификатор на серверах Steam (ITwoFactorService/AddAuthenticator). К аккаунту должен быть привязан подтверждённый телефон или email.',
                  'SteamDock will register a new mobile authenticator with Steam (ITwoFactorService/AddAuthenticator). Your account needs a verified phone number or email.',
                )}
              </p>
              <div className="guard-pending-banner">
                <Check size={14} style={{ color: 'var(--ok)', flexShrink: 0 }} />
                <span>
                  {l(
                    'Полученные shared_secret и R-код сразу сохраняются в зашифрованный vault до ввода SMS-кода, чтобы вы не потеряли доступ при закрытии окна.',
                    'The generated shared_secret and R-code are saved to your encrypted vault immediately before SMS finalization so you never lose access.',
                  )}
                </span>
              </div>
            </>
          )}

          {(mode === 'add' || mode === 'finalize') && step === 'code' && (
            <>
              {rcode && (
                <div className="guard-rcode-callout">
                  <div className="guard-rcode-callout-label">
                    {l('Запишите ваш код восстановления (R-код):', 'Save your revocation code (R-code):')}
                  </div>
                  <div className="guard-rcode-callout-row">
                    <code className="mono">{rcode}</code>
                    <button
                      type="button"
                      className="btn btn-secondary guard-btn-sm"
                      onClick={() => {
                        void window.steamDock.copyText(rcode);
                        onToast('ok', l('R-код скопирован', 'R-code copied'));
                      }}
                    >
                      <Copy size={12} />
                      <span>{l('Копировать', 'Copy')}</span>
                    </button>
                    <button
                      type="button"
                      className="btn btn-secondary guard-btn-sm"
                      onClick={() => void exportBackup()}
                    >
                      <Download size={12} />
                      <span>.maFile</span>
                    </button>
                  </div>
                </div>
              )}

              <div className="field">
                <label className="field-label" htmlFor="guard-act-code">
                  <span>
                    {phoneHint
                      ? l(`Код из SMS (${phoneHint})`, `SMS activation code (${phoneHint})`)
                      : l('Код активации (SMS или email)', 'Activation code (SMS or email)')}
                  </span>
                  <button
                    type="button"
                    className="btn-ghost guard-picker-link"
                    disabled={sendingEmail || busy}
                    onClick={() => void resendEmail()}
                  >
                    <Mail size={11.5} />
                    <span>{l('Отправить на email', 'Send email code')}</span>
                  </button>
                </label>
                <input
                  id="guard-act-code"
                  className="input mono"
                  style={{ fontSize: 16, letterSpacing: '0.16em', textAlign: 'center' }}
                  value={activationCode}
                  onChange={(e) => setActivationCode(e.target.value)}
                  placeholder="XXXXX"
                  autoFocus
                  spellCheck={false}
                />
              </div>

              <label className="guard-checkbox-row">
                <input
                  type="checkbox"
                  checked={validateSms}
                  onChange={(e) => setValidateSms(e.target.checked)}
                />
                <span>{l('Подтвердить как SMS-код телефона', 'Validate as phone SMS code')}</span>
              </label>
            </>
          )}

          {/* TRANSFER / REISSUE */}
          {mode === 'transfer' && step === 'intro' && (
            <>
              <p className="guard-modal-text">
                {l(
                  'Steam отправит SMS-код на привязанный номер телефона и выпустит новый токен аутентификатора (RemoveAuthenticatorViaChallenge). Прежнее устройство перестанет принимать подтверждения.',
                  'Steam will send an SMS code to your linked phone and issue a fresh authenticator token. The previous device will be deactivated.',
                )}
              </p>
              <div className="guard-pending-banner">
                <AlertTriangle size={14} style={{ color: 'var(--amber)', flexShrink: 0 }} />
                <span>
                  {l(
                    'После переноса аутентификатора Steam может временно ограничить трейды и маркет на 2 дня.',
                    'Transferring an authenticator may trigger a short trade/market cooldown on Steam (typically 2 days).',
                  )}
                </span>
              </div>
            </>
          )}

          {mode === 'transfer' && step === 'code' && (
            <div className="field">
              <label className="field-label" htmlFor="guard-transfer-sms">
                <span>{l('Код из SMS', 'SMS verification code')}</span>
              </label>
              <input
                id="guard-transfer-sms"
                className="input mono"
                style={{ fontSize: 16, letterSpacing: '0.16em', textAlign: 'center' }}
                value={smsCode}
                onChange={(e) => setSmsCode(e.target.value)}
                placeholder="XXXXX"
                autoFocus
                spellCheck={false}
              />
            </div>
          )}

          {mode === 'transfer' && step === 'done' && (
            <div className="guard-rcode-callout">
              <div className="guard-rcode-callout-label">
                {l(
                  'Новый аутентификатор активирован и сохранён! Сохраните новый R-код и резервную копию:',
                  'Replacement authenticator saved! Back up your new R-code and .maFile:',
                )}
              </div>
              <div className="guard-rcode-callout-row">
                <code className="mono">{rcode ?? '—'}</code>
                {rcode && (
                  <button
                    type="button"
                    className="btn btn-secondary guard-btn-sm"
                    onClick={() => {
                      void window.steamDock.copyText(rcode);
                      onToast('ok', l('R-код скопирован', 'R-code copied'));
                    }}
                  >
                    <Copy size={12} />
                    <span>{l('Копировать', 'Copy')}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="btn btn-primary guard-btn-sm"
                  onClick={() => void exportBackup()}
                >
                  <Download size={12} />
                  <span>{l('Сохранить .maFile', 'Save .maFile')}</span>
                </button>
              </div>
            </div>
          )}

          {/* REMOVE FROM STEAM */}
          {mode === 'remove' && (
            <>
              <div className="guard-danger-banner">
                <AlertTriangle size={15} style={{ flexShrink: 0 }} />
                <span>
                  {l(
                    'Внимание: это реально отключит мобильный Steam Guard на серверах Steam и включит 15-дневный холд на трейды и Торговую площадку. Если нужно убрать файл только из SteamDock, используйте «Отвязать локально».',
                    'Warning: this permanently disables mobile Steam Guard on Valve servers and triggers a 15-day trade & market hold. To remove only from SteamDock, use "Unlink locally".',
                  )}
                </span>
              </div>

              {step === 'intro' && (
                <>
                  <div className="modal-tabs cols-2" style={{ margin: 0 }} role="tablist">
                    <span
                      className="modal-tab-thumb"
                      style={{ transform: `translateX(${removeMethod === 'rcode' ? 0 : 100}%)` }}
                      aria-hidden="true"
                    />
                    <button
                      type="button"
                      role="tab"
                      aria-selected={removeMethod === 'rcode'}
                      className={`modal-tab ${removeMethod === 'rcode' ? 'active' : ''}`}
                      onClick={() => {
                        setRemoveMethod('rcode');
                        setError(null);
                      }}
                    >
                      {l('По R-коду', 'Via R-code')}
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={removeMethod === 'sms'}
                      className={`modal-tab ${removeMethod === 'sms' ? 'active' : ''}`}
                      onClick={() => {
                        setRemoveMethod('sms');
                        setError(null);
                      }}
                    >
                      {l('По SMS', 'Via SMS')}
                    </button>
                  </div>

                  {removeMethod === 'rcode' ? (
                    <>
                      <div className="field">
                        <label className="field-label" htmlFor="remove-rcode">
                          <span>{l('Код восстановления (R-код)', 'Revocation code (R-code)')}</span>
                        </label>
                        <input
                          id="remove-rcode"
                          className="input mono"
                          value={inputRcode}
                          onChange={(e) => setInputRcode(e.target.value.toUpperCase())}
                          placeholder="R12345"
                          spellCheck={false}
                        />
                      </div>

                      <div className="field">
                        <label className="field-label">
                          <span>{l('Защита после отключения', 'Guard scheme after removal')}</span>
                        </label>
                        <div className="guard-radio-row">
                          <label className={`guard-radio-card ${targetScheme === 'email' ? 'active' : ''}`}>
                            <input
                              type="radio"
                              name="scheme"
                              checked={targetScheme === 'email'}
                              onChange={() => setTargetScheme('email')}
                            />
                            <span>{l('Коды на Email (рекомендуется)', 'Email codes (recommended)')}</span>
                          </label>
                          <label className={`guard-radio-card ${targetScheme === 'none' ? 'active' : ''}`}>
                            <input
                              type="radio"
                              name="scheme"
                              checked={targetScheme === 'none'}
                              onChange={() => setTargetScheme('none')}
                            />
                            <span>{l('Полностью выключить', 'Disable completely')}</span>
                          </label>
                        </div>
                      </div>

                      <label className="guard-checkbox-row">
                        <input
                          type="checkbox"
                          checked={removeCookies}
                          onChange={(e) => setRemoveCookies(e.target.checked)}
                        />
                        <span>{l('Сбросить доверенные устройства (cookies)', 'Clear trusted device cookies')}</span>
                      </label>
                    </>
                  ) : (
                    <p className="guard-modal-text">
                      {l(
                        'Steam отправит SMS-код на привязанный телефон аккаунта для подтверждения отключения мобильного Guard.',
                        'Steam will send an SMS code to your linked phone number to confirm authenticator removal.',
                      )}
                    </p>
                  )}

                  <label className="guard-checkbox-row">
                    <input
                      type="checkbox"
                      checked={confirmAck}
                      onChange={(e) => setConfirmAck(e.target.checked)}
                    />
                    <span>
                      {l(
                        'Понимаю про 15-дневный холд трейдов и маркета',
                        'I understand the 15-day trade & market hold',
                      )}
                    </span>
                  </label>
                </>
              )}

              {step === 'code' && (
                <div className="field">
                  <label className="field-label" htmlFor="remove-sms">
                    <span>{l('Код из SMS для отключения', 'SMS code to disable Guard')}</span>
                  </label>
                  <input
                    id="remove-sms"
                    className="input mono"
                    style={{ fontSize: 16, letterSpacing: '0.16em', textAlign: 'center' }}
                    value={smsCode}
                    onChange={(e) => setSmsCode(e.target.value)}
                    placeholder="XXXXX"
                    autoFocus
                    spellCheck={false}
                  />
                </div>
              )}
            </>
          )}

          {error && (
            <div className="form-error" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10 }}>
              <span>{error}</span>
              {needsMobile && (
                <button
                  type="button"
                  className="btn btn-secondary guard-btn-sm"
                  onClick={() => {
                    onClose();
                    onNeedMobileSession();
                  }}
                >
                  <Smartphone size={12} />
                  <span>{l('Подключить', 'Connect')}</span>
                </button>
              )}
            </div>
          )}
        </div>

        <div className="modal-footer">
          {mode === 'transfer' && step === 'done' ? (
            <button
              type="button"
              className="btn btn-primary"
              onClick={() =>
                onCompleted(
                  l('Аутентификатор успешно перевыпущен', 'Authenticator reissued successfully'),
                  activeEntryId,
                )
              }
            >
              {l('Готово', 'Done')}
            </button>
          ) : (
            <>
              {(mode === 'finalize' || (mode === 'add' && step === 'code')) && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  style={{ marginRight: 'auto', color: 'var(--danger)' }}
                  disabled={busy}
                  onClick={() => void discardPending()}
                >
                  {l('Отменить черновик', 'Discard draft')}
                </button>
              )}
              <button type="button" className="btn btn-ghost" onClick={onClose} disabled={busy}>
                {l('Закрыть', 'Cancel')}
              </button>

              {(mode === 'add' || mode === 'finalize') && step === 'intro' && (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy}
                  onClick={() => void startAdd()}
                >
                  {busy && <Loader2 size={13} className="spin" />}
                  <span>{l('Запросить код', 'Start enrollment')}</span>
                </button>
              )}

              {(mode === 'add' || mode === 'finalize') && step === 'code' && (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy || !activationCode.trim()}
                  onClick={() => void finishAdd()}
                >
                  {busy && <Loader2 size={13} className="spin" />}
                  <span>{l('Активировать Guard', 'Finalize Guard')}</span>
                </button>
              )}

              {mode === 'transfer' && step === 'intro' && (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy}
                  onClick={() => void startChallenge()}
                >
                  {busy && <Loader2 size={13} className="spin" />}
                  <span>{l('Отправить SMS', 'Send SMS')}</span>
                </button>
              )}

              {mode === 'transfer' && step === 'code' && (
                <button
                  type="button"
                  className="btn btn-primary"
                  disabled={busy || !smsCode.trim()}
                  onClick={() => void finishChallenge(true)}
                >
                  {busy && <Loader2 size={13} className="spin" />}
                  <span>{l('Перевыпустить токен', 'Issue new token')}</span>
                </button>
              )}

              {mode === 'remove' && step === 'intro' && removeMethod === 'rcode' && (
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={busy || !inputRcode.trim() || !confirmAck}
                  onClick={() => void submitRemoveRcode()}
                >
                  {busy && <Loader2 size={13} className="spin" />}
                  <span>{l('Отключить в Steam', 'Remove from Steam')}</span>
                </button>
              )}

              {mode === 'remove' && step === 'intro' && removeMethod === 'sms' && (
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={busy || !confirmAck}
                  onClick={() => void startChallenge()}
                >
                  {busy && <Loader2 size={13} className="spin" />}
                  <span>{l('Отправить SMS', 'Send SMS')}</span>
                </button>
              )}

              {mode === 'remove' && step === 'code' && (
                <button
                  type="button"
                  className="btn btn-danger"
                  disabled={busy || !smsCode.trim()}
                  onClick={() => void finishChallenge(false)}
                >
                  {busy && <Loader2 size={13} className="spin" />}
                  <span>{l('Подтвердить отключение', 'Confirm removal')}</span>
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
};
