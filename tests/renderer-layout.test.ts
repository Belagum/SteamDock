import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const requireBrowser = process.env.STEAMDOCK_REQUIRE_BROWSER === '1' || process.env.STEAMDOCK_REQUIRE_BROWSER === 'true';
const browserHint = 'Chromium, Chrome or Edge not found. Set STEAMDOCK_TEST_BROWSER to the browser executable.';
const browser = [
  process.env.STEAMDOCK_TEST_BROWSER,
  process.env.CHROME_BIN,
  ...[process.env['ProgramFiles(x86)'], process.env.ProgramFiles].flatMap((base) => base ? [
    join(base, 'Microsoft/Edge/Application/msedge.exe'),
    join(base, 'Google/Chrome/Application/chrome.exe'),
  ] : []),
  '/usr/bin/google-chrome', '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ...(process.env.PATH ?? '').split(delimiter).filter(Boolean).flatMap((directory) =>
    ['google-chrome', 'chromium', 'chromium-browser', 'msedge', 'chrome'].map((name) =>
      join(directory.replace(/^"|"$/g, ''), name + (process.platform === 'win32' ? '.exe' : '')),
    ),
  ),
].find((path) => path && existsSync(path));

test('Chromium renders the 780×460 layout and handles pinning, refresh, and context menu races', {
  skip: !browser && !requireBrowser && browserHint,
}, async () => {
  assert.ok(browser, browserHint);
  assert.ok(process.env.STEAMDOCK_TEST_DIR);
  const directory = join(process.env.STEAMDOCK_TEST_DIR, 'renderer-layout');
  await mkdir(directory);

  const { build } = await import('vite');
  const root = realpathSync.native('.');
  await build({
    configFile: false,
    root,
    logLevel: 'error',
    resolve: { alias: { '@shared': join(root, 'src/shared') } },
    esbuild: { jsx: 'automatic' },
    define: { 'process.env.NODE_ENV': '"production"' },
    build: {
      outDir: directory,
      emptyOutDir: false,
      lib: {
        entry: join(root, 'tests/fixtures/renderer-layout.jsx'),
        name: 'RendererLayoutTest',
        formats: ['iife'],
        fileName: () => 'fixture.js',
        cssFileName: 'fixture',
      },
    },
  });
  const html = join(directory, 'fixture.html');
  const [css, script] = await Promise.all([
    readFile(join(directory, 'fixture.css'), 'utf8'),
    readFile(join(directory, 'fixture.js'), 'utf8'),
  ]);
  const fixture = `<!doctype html><meta charset="utf-8"><style>${css}</style><div id="root"></div>` +
    "<script>addEventListener('error', event => parent.postMessage(event.message, '*'));" +
    "addEventListener('unhandledrejection', event => parent.postMessage(String(event.reason), '*'));</script>" +
    `<script>${script.replace(/<\/script/gi, '<\\/script')}</script>`;
  // An iframe fixes the CSS viewport independently of the browser's native window decorations.
  await writeFile(html, `<!doctype html><meta charset="utf-8"><output id="result">PENDING</output>
    <iframe width="780" height="460" style="border:0"></iframe>
    <script>
      const frame = document.querySelector('iframe');
      addEventListener('message', event => {
        const output = document.querySelector('#result');
        if (event.source === frame.contentWindow && (output.textContent === 'PENDING' || output.textContent === 'PASS')) {
          output.textContent = event.data;
        }
      });
      frame.srcdoc = ${JSON.stringify(fixture).replace(/</g, '\\u003c')};
    </script>`);
  const result = spawnSync(browser, [
    '--headless', '--disable-gpu', '--no-sandbox', '--no-first-run', '--disable-background-networking',
    '--window-size=1000,800', '--virtual-time-budget=8000',
    `--user-data-dir=${join(directory, 'profile')}`, '--dump-dom', pathToFileURL(realpathSync.native(html)).href,
  ], { encoding: 'utf8', maxBuffer: 8 * 1024 * 1024, timeout: 20_000, windowsHide: true });

  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  const outcome = result.stdout.match(/<output id="result">(.*?)<\/output>/s)?.[1];
  assert.equal(outcome, 'PASS', outcome === 'PENDING' ? result.stderr : outcome);
});
