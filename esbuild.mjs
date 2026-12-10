import * as esbuild from 'esbuild';
import * as path from 'path';
import { execFileSync } from 'child_process';

const ROOT = path.resolve(import.meta.dirname);
const DIST_DIR = path.join(ROOT, 'dist');
const watch = process.argv.includes('--watch');

function buildSharedPluginAssets() {
  const buildScript = path.join(ROOT, 'antigravity-plugins', 'build.mjs');
  execFileSync(
    process.execPath,
    [buildScript, '--vscode-only', `--vscode-out=${DIST_DIR}`],
    {
      cwd: path.join(ROOT, 'antigravity-plugins'),
      stdio: 'inherit',
    },
  );
}

buildSharedPluginAssets();

const ctx = await esbuild.context({
  entryPoints: ['src/extension.ts'],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node20',
  outfile: 'dist/extension.js',
  external: ['vscode'],
  sourcemap: true,
  minify: !watch,
});

if (watch) {
  await ctx.watch();
  console.log('[wave-ide] watching extension...');
} else {
  await ctx.rebuild();
  await ctx.dispose();
  console.log('[wave-ide] built dist/extension.js + dist/servers/* + dist/ui/*');
}
