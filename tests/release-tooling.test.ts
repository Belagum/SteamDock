import assert from 'node:assert/strict';
import { spawn, spawnSync, type SpawnSyncReturns } from 'node:child_process';
import { once } from 'node:events';
import { access, copyFile, mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';

const testDir = process.env.STEAMDOCK_TEST_DIR!;

test('release workflow sets the tag version and supplies pnpm only for older manifests', async () => {
  const workflow = await readFile('.github/workflows/release.yml', 'utf8');
  const command = /- name: Set version from release tag\r?\n(?:[ \t]+[^\r\n]*\r?\n)*?[ \t]+run: node -e "([^\r\n]*)"/.exec(workflow)?.[1];
  assert.ok(command);
  const cwd = await mkdtemp(join(testDir, 'release-workflow-'));
  const manifest = join(cwd, 'package.json');
  for (const packageManager of [undefined, 'pnpm@10.40.0']) {
    await writeFile(manifest, JSON.stringify({ version: '0.0.0', packageManager }));
    const result: SpawnSyncReturns<string> = spawnSync(process.execPath, ['-e', command], {
      cwd, env: { ...process.env, RELEASE_TAG: 'v1.3.0' }, encoding: 'utf8', windowsHide: true,
    });
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(await readFile(manifest, 'utf8')), {
      version: '1.3.0', packageManager: packageManager ?? 'pnpm@10.33.0',
    });
  }
});

for (const [mode, exitCode] of [['timeout', 1], ['SIGINT', 130], ['SIGTERM', 143]] as const) {
  test(`smoke launcher terminates the process tree and removes its profile on ${mode}`, { timeout: 12_000 }, async () => {
    const cwd = await mkdtemp(join(testDir, 'smoke-tooling-'));
    const script = join(cwd, 'scripts', 'electron-smoke.mjs');
    const preload = join(cwd, 'simulate-electron.mjs');
    const temp = join(cwd, 'temp');
    for (const dir of ['scripts', 'out/main', 'out/preload', 'out/renderer', 'temp']) {
      await mkdir(join(cwd, dir), { recursive: true });
    }
    await Promise.all([
      copyFile('scripts/electron-smoke.mjs', script),
      ...['out/main/index.js', 'out/preload/index.cjs', 'out/renderer/index.html'].map((file) => writeFile(join(cwd, file), '')),
      writeFile(preload, `
        import { spawn } from 'node:child_process';
        import { once } from 'node:events';
        import { writeFileSync } from 'node:fs';
        import { join } from 'node:path';
        const { STEAMDOCK_SMOKE_PROFILE: profile, TEST_SMOKE_STOP: mode } = process.env;
        if (profile) {
          writeFileSync(join(profile, 'active'), 'smoke test profile');
          const descendant = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 8000)'], {
            env: { ...process.env, NODE_OPTIONS: '' }, stdio: ['ignore', 'inherit', 'inherit'],
          });
          await once(descendant, 'spawn');
          console.log(JSON.stringify({ profile, descendant: descendant.pid }));
          await new Promise((resolve) => setTimeout(resolve, 8000));
          process.exit(0);
        }
        if (mode === 'timeout') {
          const schedule = globalThis.setTimeout;
          globalThis.setTimeout = (fn, delay, ...args) => schedule(fn, delay === 30000 ? 1500 : delay, ...args);
        } else {
          // Windows does not deliver catchable SIGINT/SIGTERM through ChildProcess.kill().
          process.stdin.once('data', () => { process.stdin.pause(); process.emit(mode); });
        }
      `),
    ]);

    const env = {
      ...process.env, ELECTRON_EXEC_PATH: process.execPath, DISPLAY: 'test', TEST_SMOKE_STOP: mode,
      STEAMDOCK_SMOKE_PROFILE: '', TMP: temp, TEMP: temp, TMPDIR: temp,
      NODE_OPTIONS: `--import=${pathToFileURL(preload).href}`,
    };
    const launcher = spawn(process.execPath, [script], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    let signaled = false;
    launcher.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
      if (mode !== 'timeout' && !signaled && stdout.includes('\n')) {
        signaled = true;
        launcher.stdin.end('stop');
      }
    });
    launcher.stderr.setEncoding('utf8').on('data', (chunk) => { stderr += chunk; });
    const [code] = await once(launcher, 'close');
    assert.equal(code, exitCode, stderr);
    if (mode === 'timeout') assert.match(stderr, /Electron smoke exceeded 30 seconds/);
    const { profile, descendant } = JSON.parse(stdout.trim());
    await assert.rejects(access(profile), { code: 'ENOENT' });
    if (process.platform === 'win32') {
      assert.throws(() => process.kill(descendant, 0), { code: 'ESRCH' });
    } else {
      const state = spawnSync('ps', ['-o', 'stat=', '-p', String(descendant)], { encoding: 'utf8' }).stdout.trim();
      assert.match(state, /^(?:Z.*)?$/);
    }
  });
}
