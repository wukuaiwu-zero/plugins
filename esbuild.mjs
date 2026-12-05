import * as esbuild from 'esbuild';

const watch = process.argv.includes('--watch');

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
  console.log('[wave-uniapp] watching...');
} else {
  await ctx.rebuild();
  await ctx.dispose();
  console.log('[wave-uniapp] built dist/extension.js');
}
