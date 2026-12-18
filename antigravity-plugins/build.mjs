import * as esbuild from 'esbuild';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';

const ROOT = path.resolve(import.meta.dirname);
const PLUGINS_OUT_DIR = path.join(os.homedir(), '.gemini', 'config', 'plugins');

const cliArgs = process.argv.slice(2);
const vscodeOutArg = cliArgs.find((a) => a.startsWith('--vscode-out='));
const VSCODE_OUT_DIR = vscodeOutArg ? path.resolve(vscodeOutArg.slice('--vscode-out='.length)) : null;
const SKIP_ANTIGRAVITY = cliArgs.includes('--vscode-only');

const LAUNCHER_SH = `#!/usr/bin/env bash
set -euo pipefail
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

find_node() {
  if command -v node >/dev/null 2>&1; then
    command -v node
    return 0
  fi
  for candidate in \\
    "$HOME/.local/bin/node" \\
    "/opt/homebrew/bin/node" \\
    "/usr/local/bin/node" \\
    "/Applications/HBuilderX.app/Contents/HBuilderX/plugins/node/node"; do
    if [ -x "$candidate" ]; then
      echo "$candidate"
      return 0
    fi
  done
  if [ -d "$HOME/.nvm/versions/node" ]; then
    local nvm_node
    nvm_node="$(ls -1d "$HOME/.nvm/versions/node/"*/bin/node 2>/dev/null | sort -V | tail -n 1 || true)"
    if [ -n "$nvm_node" ] && [ -x "$nvm_node" ]; then
      echo "$nvm_node"
      return 0
    fi
  fi
  echo "Wave plugin error: node binary not found" >&2
  return 1
}

NODE_BIN="$(find_node)"
export PATH="$(dirname "$NODE_BIN"):/opt/homebrew/bin:/usr/local/bin:$PATH"
exec "$NODE_BIN" "$SCRIPT_DIR/server.cjs" "$@"
`;

function wrapSingleFileHtml(title, css, js, bodyHtml) {
  const safeJs = js.replace(/<\/script>/gi, '<\\/script>');
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title}</title>
  <style>${css}</style>
</head>
<body>
${bodyHtml}
  <script>${safeJs}</script>
</body>
</html>`;
}

async function buildPlugin(opts) {
  // 1. Bundle browser UI client (dual-mode: VS Code Webview + MCP App) into single inline IIFE
  const uiBuild = await esbuild.build({
    entryPoints: [opts.uiEntry],
    bundle: true,
    platform: 'browser',
    format: 'iife',
    target: 'es2022',
    write: false,
    minify: true,
  });
  const jsCode = uiBuild.outputFiles[0].text;
  const cssCode = fs.readFileSync(opts.uiCssPath, 'utf8');
  const bodyHtml = fs.readFileSync(opts.uiBodyPath, 'utf8');
  const singleHtml = wrapSingleFileHtml(opts.uiTitle, cssCode, jsCode, bodyHtml);

  // 2. Bundle Node MCP server into single CJS file (zero runtime node_modules needed)
  const serverBuild = await esbuild.build({
    entryPoints: [opts.serverEntry],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node20',
    write: false,
    minify: false,
    sourcemap: false,
  });
  const serverCode = serverBuild.outputFiles[0].text;

  if (!SKIP_ANTIGRAVITY) {
    const outPluginDir = path.join(PLUGINS_OUT_DIR, opts.pluginName);
    const binDir = path.join(outPluginDir, 'bin');
    const uiDir = path.join(outPluginDir, 'ui');
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(uiDir, { recursive: true });

    fs.writeFileSync(path.join(binDir, 'server.cjs'), serverCode, 'utf8');
    fs.writeFileSync(path.join(uiDir, 'app.html'), singleHtml, 'utf8');

    const launcherPath = path.join(binDir, 'run-server.sh');
    fs.writeFileSync(launcherPath, LAUNCHER_SH, { encoding: 'utf8', mode: 0o755 });
    fs.chmodSync(launcherPath, 0o755);

    for (const staleName of ['hooks.json', 'hooks']) {
      const srcHook = path.join(opts.pluginMetaDir, staleName);
      const outHook = path.join(outPluginDir, staleName);
      if (!fs.existsSync(srcHook) && fs.existsSync(outHook)) {
        fs.rmSync(outHook, { recursive: true, force: true });
      }
    }
    copyRecursive(opts.pluginMetaDir, outPluginDir);

    console.log(
      `[built] ${opts.pluginName} -> ${outPluginDir} (ui=${(Buffer.byteLength(singleHtml) / 1024).toFixed(1)} KB)`,
    );
  }

  if (VSCODE_OUT_DIR) {
    const vsServersDir = path.join(VSCODE_OUT_DIR, 'servers');
    const vsUiDir = path.join(VSCODE_OUT_DIR, 'ui', opts.pluginName);
    fs.mkdirSync(vsServersDir, { recursive: true });
    fs.mkdirSync(vsUiDir, { recursive: true });

    fs.writeFileSync(path.join(vsServersDir, `${opts.pluginName}-server.cjs`), serverCode, 'utf8');
    fs.writeFileSync(path.join(vsUiDir, 'app.html'), singleHtml, 'utf8');
    console.log(
      `[vscode] ${opts.pluginName} -> ${VSCODE_OUT_DIR} (server=${(Buffer.byteLength(serverCode) / 1024).toFixed(1)} KB, ui=${(Buffer.byteLength(singleHtml) / 1024).toFixed(1)} KB)`,
    );
  }
}

function copyRecursive(src, dest) {
  if (!fs.existsSync(src)) {
    return;
  }
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const srcPath = path.join(src, entry.name);
    const destPath = path.join(dest, entry.name);
    if (entry.isDirectory()) {
      fs.mkdirSync(destPath, { recursive: true });
      copyRecursive(srcPath, destPath);
    } else {
      fs.copyFileSync(srcPath, destPath);
      if (entry.name.endsWith('.sh')) {
        fs.chmodSync(destPath, 0o755);
      }
    }
  }
}

const targets = new Set(cliArgs.filter((a) => !a.startsWith('--')));
const shouldBuild = (name) => targets.size === 0 || targets.has(name);

if (shouldBuild('wave-uniapp')) {
  await buildPlugin({
    pluginName: 'wave-uniapp',
    serverEntry: path.join(ROOT, 'src/wave-uniapp/server.ts'),
    uiEntry: path.join(ROOT, 'src/wave-uniapp/ui/app.ts'),
    uiCssPath: path.join(ROOT, 'src/wave-uniapp/ui/styles.css'),
    uiBodyPath: path.join(ROOT, 'src/wave-uniapp/ui/body.html'),
    uiTitle: 'Wave UniApp',
    pluginMetaDir: path.join(ROOT, 'plugins/wave-uniapp'),
  });
}

if (shouldBuild('wave-gitless')) {
  await buildPlugin({
    pluginName: 'wave-gitless',
    serverEntry: path.join(ROOT, 'src/wave-gitless/server.ts'),
    uiEntry: path.join(ROOT, 'src/wave-gitless/ui/app.ts'),
    uiCssPath: path.join(ROOT, 'src/wave-gitless/ui/styles.css'),
    uiBodyPath: path.join(ROOT, 'src/wave-gitless/ui/body.html'),
    uiTitle: 'Wave GitLess',
    pluginMetaDir: path.join(ROOT, 'plugins/wave-gitless'),
  });
}

if (shouldBuild('wave-ops')) {
  await buildPlugin({
    pluginName: 'wave-ops',
    serverEntry: path.join(ROOT, 'src/wave-ops/server.ts'),
    uiEntry: path.join(ROOT, 'src/wave-ops/ui/app.ts'),
    uiCssPath: path.join(ROOT, 'src/wave-ops/ui/styles.css'),
    uiBodyPath: path.join(ROOT, 'src/wave-ops/ui/body.html'),
    uiTitle: 'Wave Ops',
    pluginMetaDir: path.join(ROOT, 'plugins/wave-ops'),
  });
}
