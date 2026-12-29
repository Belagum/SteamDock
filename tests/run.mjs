import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const requireFromVite = createRequire(require.resolve('vite/package.json'));
const { build } = requireFromVite('esbuild');
const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const testDir = join(root, 'tests');
const outDir = await mkdtemp(join(root, '.steamdock-test-'));

try {
  const tests = (await readdir(testDir)).filter((name) => name.endsWith('.test.ts'));
  if (!tests.length) throw new Error('No tests found');
  await build({
    absWorkingDir: root,
    entryPoints: tests.map((name) => './tests/' + name),
    outdir: outDir,
    outExtension: { '.js': '.mjs' },
    bundle: true,
    packages: 'external',
    platform: 'node',
    format: 'esm',
    target: 'node22',
    sourcemap: 'inline',
    tsconfig: join(root, 'tsconfig.node.json'),
    plugins: [{
      name: 'desktop-test-doubles',
      setup(build) {
        build.onResolve({ filter: /^electron$/ }, () => ({
          path: join(testDir, 'fixtures', 'electron.ts'),
        }));
        build.onResolve({ filter: /^\.\/(paths|control)$/ }, ({ importer, path }) => {
          const source = importer.replaceAll('\\', '/');
          if (source.endsWith('/steam/index.ts') ||
              source.endsWith('/steam/local-scanner.ts') ||
              (path === './paths' && source.endsWith('/steam/connect-cache.ts')) ||
              (path === './control' && source.endsWith('/steam/login-transaction.ts'))) {
            return { path: join(testDir, 'fixtures', 'steam-login.ts') };
          }
        });
      },
    }],
  });
  const env = { ...process.env, STEAMDOCK_TEST_DIR: outDir };
  delete env.ELECTRON_RENDERER_URL;
  const result = spawnSync(process.execPath, [
    '--enable-source-maps', '--test',
    ...tests.map((name) => join(outDir, name.replace(/\.ts$/, '.mjs'))),
  ], {
    cwd: root,
    env,
    stdio: 'inherit',
  });
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  if (dirname(outDir) === root) await rm(outDir, { recursive: true, force: true });
}
