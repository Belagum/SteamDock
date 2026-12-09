import type { UpdateState } from '@shared/updates';
import { ArrowUpRight, Download, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n';

const api = () => window.steamDock.updates;

export function useUpdates() {
  const [state, setState] = useState<UpdateState>();
  useEffect(() => {
    let active = true;
    let received = false;
    const unsubscribe = api().onState((next) => {
      received = true;
      setState(next);
    });
    void api().get().then((next) => { if (active && !received) setState(next); }).catch(() => {});
    return () => {
      active = false;
      unsubscribe();
    };
  }, []);
  return state;
}

function ReleaseNotes({ text }: { text: string }) {
  return text.trim().split(/\r?\n/).map((line, index) => {
    const heading = /^#{1,6}\s+(.+)$/.exec(line);
    if (heading) return <h4 key={index}>{heading[1]}</h4>;
    const item = /^\s*[-*+]\s+(.+)$/.exec(line);
    if (item) return <div key={index} className="update-note-item">{item[1]}</div>;
    if (line.trim()) return <p key={index}>{line}</p>;
    return null;
  });
}

export function UpdateDialog({ state, onClose }: { state?: UpdateState; onClose: () => void }) {
  const { l, lang } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const [selected, setSelected] = useState('');
  const [localError, setLocalError] = useState(false);
  const [changingPreference, setChangingPreference] = useState(false);
  const release = state?.release;
  const packageName = state?.activePackage || selected || state?.savedPackage;
  const asset = release?.packages.find((entry) => entry.name === packageName) ?? release?.packages[0];
  const status = state?.status;
  const working = status === 'downloading' || status === 'installing';
  const downloadFailed = state?.error === 'download' || state?.error === 'integrity';
  const errors = {
    check: l('Не удалось связаться с GitHub. Проверьте подключение и повторите проверку.', 'Could not reach GitHub. Check your connection and try again.'),
    'rate-limit': l('GitHub временно ограничил запросы. Повторите проверку позже.', 'GitHub temporarily limited requests. Try again later.'),
    download: l('Не удалось загрузить или сохранить файл. Повторите загрузку.', 'Could not download or save the file. Try downloading it again.'),
    integrity: l('Файл не прошёл проверку SHA‑256. Загрузите его заново.', 'The file failed SHA-256 verification. Download it again.'),
    install: l('Не удалось запустить установщик. Повторите попытку.', 'Could not launch the installer. Try again.'),
    busy: l('Дождитесь завершения текущей операции в SteamDock и повторите попытку.', 'Let the current SteamDock operation finish and try again.'),
    preferences: l('Не удалось сохранить настройки обновлений.', 'Could not save your update preferences.'),
  };

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    element.showModal();
    return () => element.close();
  }, []);

  const run = (action: () => Promise<void>) => {
    setLocalError(false);
    void action().catch(() => setLocalError(true));
  };
  const preference = (choice: 'later' | 'skip' | 'enable' | 'disable') => run(async () => {
    setChangingPreference(true);
    try {
      await api().preference(choice, release?.version);
      if (choice === 'later' || choice === 'skip') {
        const next = await api().get();
        if (!next.error) onClose();
      }
    } finally {
      setChangingPreference(false);
    }
  });

  return (
    <dialog ref={dialog} className="modal update-dialog" aria-labelledby="updates-title"
      onCancel={(event) => { event.preventDefault(); onClose(); }}>
      <header className="modal-header">
        <h2 className="modal-title" id="updates-title">{l('Обновления', 'Updates')}</h2>
        <button type="button" className="icon-btn" onClick={onClose} autoFocus aria-label={l('Закрыть', 'Close')}>
          <X size={15} />
        </button>
      </header>
      <div className="modal-body update-body">
        <div className="update-controls">
          <label className="update-auto">
            <input type="checkbox" checked={state?.automatic ?? true} disabled={!state?.enabled || changingPreference}
              onChange={(event) => preference(event.target.checked ? 'enable' : 'disable')} />
            {l('Проверять автоматически', 'Check automatically')}
          </label>
          <button type="button" className="btn btn-secondary" disabled={!state?.enabled || working || status === 'checking'}
            onClick={() => run(api().check)}>
            {status === 'checking' ? l('Проверяем…', 'Checking…') : l('Проверить сейчас', 'Check now')}
          </button>
        </div>
        <div role="status" className="update-status">
          {!state ? l('Загрузка…', 'Loading…') : !state.enabled
            ? l('Проверка доступна в упакованной сборке.', 'Update checks are available in packaged builds.')
            : status === 'current' ? l('У вас последняя версия.', 'You have the latest version.')
            : status === 'no-release' ? l('Стабильный релиз пока отсутствует.', 'No stable release is available yet.')
            : status === 'ready' ? l('Файл проверен. SteamDock закроется и запустит установщик.', 'File verified. SteamDock will close and start the installer.')
            : status === 'saved' && !downloadFailed ? l(`Пакет ${state.savedPackage} проверен и сохранён.`, `Package ${state.savedPackage} verified and saved.`)
            : status === 'installing' ? l('Запускаем установщик…', 'Starting the installer…')
            : null}
        </div>
        {(state?.error || localError) && (
          <div className="update-error" role="alert">
            {state?.error ? errors[state.error] : l('Не удалось выполнить действие. Повторите попытку.', 'Could not complete the action. Try again.')}
          </div>
        )}
        {state && (
          <div className="update-versions">
            <span>{l('Текущая', 'Current')} <strong>{state.currentVersion}</strong></span>
            {release && <span className="update-new">{l('Доступна', 'Available')} <strong>{release.version}</strong></span>}
          </div>
        )}
        {release && (
          <>
            <div className="update-notes-header">
              <h3>{l('Что нового', 'What’s new')}</h3>
              <button type="button" className="btn btn-ghost" onClick={() => run(api().openRelease)}>
                GitHub <ArrowUpRight size={14} />
              </button>
            </div>
            <div className="update-notes" tabIndex={0} role="region" aria-label={l('Список изменений', 'Release notes')}>
              {release.notes.trim() ? <ReleaseNotes text={release.notes} />
                : <p>{l('Автор не добавил описание релиза.', 'The publisher did not add release notes.')}</p>}
            </div>
            {release.packages.length > 1 && (
              <label className="update-package">
                {l('Формат', 'Package')}
                <select value={asset?.name} disabled={working} onChange={(event) => setSelected(event.target.value)}>
                  {release.packages.map((file) => <option key={file.name}>{file.name}</option>)}
                </select>
              </label>
            )}
            {release.missingDigest && <p className="setting-desc">
              {l('У части пакетов нет SHA‑256 на GitHub. Их нельзя скачать через SteamDock.', 'GitHub did not provide SHA-256 for some packages. They are unavailable for in-app download.')}
            </p>}
            {!asset && !release.missingDigest && <p className="setting-desc">
              {l('В этом релизе нет пакета для вашей сборки.', 'This release has no package for your build.')}
            </p>}
            {asset && <span className="setting-desc">
              {new Intl.NumberFormat(lang, { maximumFractionDigits: 1 }).format(asset.size / 1024 / 1024)} {l('МБ', 'MB')}
            </span>}
            {status === 'downloading' && (
              <div className="update-progress">
                <progress aria-label={l(`Загрузка ${state?.activePackage}`, `Downloading ${state?.activePackage}`)} value={state?.progress} max={100} />
                <span>{state?.progress === undefined ? l('Подготовка…', 'Preparing…') : `${state.progress}%`}</span>
              </div>
            )}
          </>
        )}
      </div>
      {release && (
        <footer className="modal-footer update-actions">
          {status === 'available' && (
            <>
              <button type="button" className="btn btn-ghost" disabled={changingPreference} onClick={() => preference('skip')}>{l('Пропустить эту версию', 'Skip this version')}</button>
              <button type="button" className="btn btn-secondary" disabled={changingPreference} onClick={() => preference('later')}>{l('Напомнить завтра', 'Remind me tomorrow')}</button>
            </>
          )}
          {status === 'downloading' && <button type="button" className="btn btn-secondary" onClick={() => run(api().cancel)}>{l('Отменить загрузку', 'Cancel download')}</button>}
          {status === 'ready' && (
            <>
              <button type="button" className="btn btn-secondary" onClick={() => run(api().cancel)}>{l('Удалить установщик', 'Discard installer')}</button>
              <button type="button" className="btn btn-primary" onClick={() => run(api().install)}>{l('Закрыть и установить', 'Close and install')}</button>
            </>
          )}
          {state?.savedPackage && (status === 'saved' || status === 'available') && <button type="button" className="btn btn-secondary" onClick={() => run(api().showFile)}>{l('Показать в папке', 'Show in folder')}</button>}
          {asset && (status === 'available' || status === 'saved') && (
            <button type="button" className="btn btn-primary" onClick={() => run(() => api().download(asset.name))}>
              <Download size={15} />{asset.installable ? l('Обновить', 'Update') : l('Скачать пакет', 'Download package')}
            </button>
          )}
        </footer>
      )}
    </dialog>
  );
}
