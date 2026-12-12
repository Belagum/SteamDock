import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const main = new URL('../out/main/index.js', import.meta.url);
const renderer = new URL('../out/renderer/index.html', import.meta.url);
const profilePrefix = 'steamdock-smoke-';
const success = '[electron-smoke] passed';

async function launch() {
  for (const file of [main, renderer, new URL('../out/preload/index.cjs', import.meta.url)]) {
    await access(file).catch(() => {
      throw new Error(`Missing ${fileURLToPath(file)}. Run pnpm run build first.`);
    });
  }
  if (process.platform === 'linux' && !process.env.DISPLAY && !process.env.WAYLAND_DISPLAY) {
    throw new Error('Electron smoke needs a display. Run xvfb-run -a pnpm run test:smoke on headless Linux.');
  }

  const executable = process.env.ELECTRON_EXEC_PATH || createRequire(import.meta.url)('electron');
  const profile = await mkdtemp(join(tmpdir(), profilePrefix));
  try {
    const env = { ...process.env, STEAMDOCK_SMOKE_PROFILE: profile };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.ELECTRON_NO_SANDBOX;
    delete env.ELECTRON_RENDERER_URL;
    const child = spawn(executable, [fileURLToPath(import.meta.url), `--user-data-dir=${profile}`], {
      env,
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let output = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      output += chunk;
      process.stdout.write(chunk);
    });

    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, 30_000);
    try {
      const [code, signal] = await once(child, 'close');
      assert(!timedOut, 'Electron smoke exceeded 30 seconds');
      assert.equal(code, 0, `Electron exited with ${signal ?? code}`);
      assert(output.split(/\r?\n/).includes(success), 'Electron exited before smoke checks completed');
    } finally {
      clearTimeout(timer);
    }
  } finally {
    // mkdtemp created this directory exclusively for this run.
    await rm(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function runInElectron() {
  const { app, ipcMain, safeStorage } = await import('electron');
  const fail = (error) => {
    console.error('[electron-smoke]', error);
    app.exit(1);
  };
  process.on('uncaughtException', fail);
  process.on('unhandledRejection', fail);

  const profile = process.env.STEAMDOCK_SMOKE_PROFILE;
  assert(profile && isAbsolute(profile) && basename(profile).startsWith(profilePrefix), 'Missing smoke profile');
  assert.equal(app.commandLine.getSwitchValue('user-data-dir'), profile);
  app.setPath('userData', profile);
  app.setPath('sessionData', profile);
  app.setAppLogsPath(join(profile, 'logs'));

  const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(process.versions.electron, manifest.devDependencies.electron, 'Unexpected Electron version');

  // Keep the actual startup and preload, with only read-only local or window IPC enabled.
  const localChannels = new Set(['accounts:list', 'settings:get', 'updates:get', 'window:is-maximized']);
  const steamReplies = new Map([
    ['guard:list', []],
    ['pc:list', []],
    ['steam:status', { found: false, path: null, autoPath: null, isCustom: false, detectedPaths: [], activeUser: null }],
  ]);
  const handle = ipcMain.handle.bind(ipcMain);
  ipcMain.handle = (channel, handler) => {
    if (localChannels.has(channel)) handle(channel, handler);
    else if (steamReplies.has(channel)) handle(channel, () => steamReplies.get(channel));
  };

  app.once('browser-window-created', (_event, window) => {
    const contents = window.webContents;
    contents.on('preload-error', (_event, _path, error) => fail(error));
    contents.on('render-process-gone', (_event, details) => fail(`Renderer exited: ${details.reason}`));
    contents.on('did-fail-load', (_event, code, description, url, isMainFrame) => {
      if (isMainFrame) fail(`Could not load ${url}: ${description} (${code})`);
    });
    contents.session.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*'] }, (_details, reply) => {
      reply({ cancel: true });
    });

    contents.debugger.attach();
    contents.debugger.on('message', (_event, method, params) => {
      if (method === 'Runtime.exceptionThrown') {
        const { exception, text } = params.exceptionDetails;
        fail(`Renderer exception: ${exception?.description ?? text}`);
      }
    });
    const monitorReady = contents.debugger.sendCommand('Runtime.enable');

    contents.once('did-finish-load', async () => {
      await monitorReady;
      assert.equal(fileURLToPath(contents.getURL()), fileURLToPath(renderer));
      const mounted = await contents.executeJavaScript(`(async () => {
        if (typeof require !== 'undefined' || typeof process !== 'undefined') return false;
        if (typeof window.steamDock?.window.isMaximized !== 'function') return false;
        while (!document.getElementById('root')?.firstElementChild) {
          await new Promise(requestAnimationFrame);
        }
        return typeof await window.steamDock.window.isMaximized() === 'boolean';
      })()`);
      assert(mounted, 'Built renderer or window.steamDock failed to initialize');

      if (safeStorage.isEncryptionAvailable() &&
          (process.platform !== 'linux' || safeStorage.getSelectedStorageBackend() !== 'basic_text')) {
        const sample = randomUUID();
        assert.equal(safeStorage.decryptString(safeStorage.encryptString(sample)), sample);
        console.log('[electron-smoke] safeStorage round-trip passed');
      } else {
        console.log('[electron-smoke] safeStorage skipped: secure OS key store unavailable');
      }

      window.once('closed', () => console.log(success));
      window.close();
    });
  });

  if (process.platform === 'darwin') app.on('window-all-closed', () => app.quit());
  await import(main.href);
}

try {
  if (process.versions.electron) await runInElectron();
  else await launch();
} catch (error) {
  console.error('[electron-smoke]', error);
  if (process.versions.electron) {
    const { app } = await import('electron');
    app.exit(1);
  } else {
    process.exitCode = 1;
  }
}
