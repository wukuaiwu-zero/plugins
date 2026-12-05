import * as fs from 'fs';
import * as path from 'path';

export type UniAppMode = 'cli-vite' | 'cli-webpack' | 'hbx-vue3' | 'hbx-vue2';
export type PackageManager = 'pnpm' | 'yarn' | 'npm';

export interface UniManifestInfo {
  appid: string;
  name: string;
  versionName: string;
  versionCode: string;
  vueVersion?: '2' | '3';
}

export interface UniAppProject {
  rootDir: string;
  sourceDir: string;
  displayName: string;
  mode: UniAppMode;
  packageManager: PackageManager;
  h5DevScript?: string;
  appBuildScript?: string;
  manifestPath?: string;
  manifest: UniManifestInfo;
}

/**
 * Strip BOM, JSONC comments (// and /* *\/), and trailing commas while preserving string literals.
 */
export function parseJsonc(raw: string): Record<string, unknown> {
  const input = raw.replace(/^\uFEFF/, '');
  let result = '';
  let inString = false;
  let escaped = false;
  let i = 0;

  while (i < input.length) {
    const ch = input[i];
    const next = input[i + 1];

    if (inString) {
      result += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }

    if (ch === '"') {
      inString = true;
      result += ch;
      i += 1;
      continue;
    }

    // Single-line comment
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < input.length && input[i] !== '\n') {
        i += 1;
      }
      continue;
    }

    // Multi-line comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < input.length && !(input[i] === '*' && input[i + 1] === '/')) {
        i += 1;
      }
      i += 2;
      continue;
    }

    result += ch;
    i += 1;
  }

  // Remove trailing commas outside of strings
  const cleaned = removeTrailingCommas(result);
  return JSON.parse(cleaned) as Record<string, unknown>;
}

function removeTrailingCommas(json: string): string {
  let out = '';
  let inString = false;
  let escaped = false;

  for (let i = 0; i < json.length; i += 1) {
    const ch = json[i];
    if (inString) {
      out += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }

    if (ch === ',') {
      let j = i + 1;
      while (j < json.length && /\s/.test(json[j])) {
        j += 1;
      }
      if (json[j] === '}' || json[j] === ']') {
        continue;
      }
    }

    out += ch;
  }
  return out;
}

function readJsonSafe(filePath: string): Record<string, unknown> | undefined {
  if (!fs.existsSync(filePath)) {
    return undefined;
  }
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    return parseJsonc(raw);
  } catch {
    return undefined;
  }
}

function detectPackageManager(rootDir: string): PackageManager {
  if (fs.existsSync(path.join(rootDir, 'pnpm-lock.yaml'))) {
    return 'pnpm';
  }
  if (fs.existsSync(path.join(rootDir, 'yarn.lock'))) {
    return 'yarn';
  }
  return 'npm';
}

function findManifestAndSourceDir(rootDir: string): { sourceDir: string; manifestPath?: string } | undefined {
  const srcDir = path.join(rootDir, 'src');
  const srcManifest = path.join(srcDir, 'manifest.json');
  const srcPages = path.join(srcDir, 'pages.json');
  if (fs.existsSync(srcManifest) || fs.existsSync(srcPages)) {
    return {
      sourceDir: srcDir,
      manifestPath: fs.existsSync(srcManifest) ? srcManifest : undefined,
    };
  }

  const rootManifest = path.join(rootDir, 'manifest.json');
  const rootPages = path.join(rootDir, 'pages.json');
  if (fs.existsSync(rootManifest) || fs.existsSync(rootPages)) {
    return {
      sourceDir: rootDir,
      manifestPath: fs.existsSync(rootManifest) ? rootManifest : undefined,
    };
  }

  return undefined;
}

function extractManifestInfo(manifestPath: string | undefined, fallbackName: string): UniManifestInfo {
  const raw = manifestPath ? readJsonSafe(manifestPath) : undefined;
  const appid = typeof raw?.appid === 'string' && raw.appid.trim() ? raw.appid.trim() : fallbackName;
  const name = typeof raw?.name === 'string' && raw.name.trim() ? raw.name.trim() : fallbackName;
  const versionName =
    typeof raw?.versionName === 'string' && raw.versionName.trim() ? raw.versionName.trim() : '1.0.0';
  const versionCode =
    raw?.versionCode !== undefined && String(raw.versionCode).trim() ? String(raw.versionCode).trim() : '100';

  let vueVersion: '2' | '3' | undefined;
  if (raw?.vueVersion !== undefined) {
    const v = String(raw.vueVersion).trim();
    if (v === '3') {
      vueVersion = '3';
    } else if (v === '2') {
      vueVersion = '2';
    }
  }

  return { appid, name, versionName, versionCode, vueVersion };
}

function pickScript(scripts: Record<string, string>, preferred: string[]): string | undefined {
  for (const key of preferred) {
    if (typeof scripts[key] === 'string' && scripts[key].trim()) {
      return key;
    }
  }
  return undefined;
}

export function inspectUniAppDir(rootDir: string): UniAppProject | undefined {
  const found = findManifestAndSourceDir(rootDir);
  if (!found) {
    return undefined;
  }

  const folderName = path.basename(rootDir);
  const manifest = extractManifestInfo(found.manifestPath, folderName);
  const pkg = readJsonSafe(path.join(rootDir, 'package.json'));
  const scripts = (pkg?.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {}) as Record<string, string>;
  const deps: Record<string, unknown> = {
    ...((pkg?.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}) as Record<string, unknown>),
    ...((pkg?.devDependencies && typeof pkg.devDependencies === 'object' ? pkg.devDependencies : {}) as Record<
      string,
      unknown
    >),
  };

  const hasViteUni = '@dcloudio/vite-plugin-uni' in deps;
  const hasWebpackUni = '@dcloudio/vue-cli-plugin-uni' in deps || '@dcloudio/uni-cli-shared' in deps;

  const h5DevScript = pickScript(scripts, ['dev:h5', 'serve', 'dev']);
  const appBuildScript = pickScript(scripts, ['build:app', 'build:app-plus', 'build:app-android']);

  let mode: UniAppMode;
  if (hasViteUni && (h5DevScript || appBuildScript)) {
    mode = 'cli-vite';
  } else if (hasWebpackUni && (h5DevScript || appBuildScript)) {
    mode = 'cli-webpack';
  } else {
    const hasViteConfig =
      fs.existsSync(path.join(rootDir, 'vite.config.js')) || fs.existsSync(path.join(rootDir, 'vite.config.ts'));
    if (manifest.vueVersion === '3' || (!manifest.vueVersion && hasViteConfig)) {
      mode = 'hbx-vue3';
    } else {
      mode = 'hbx-vue2';
    }
  }

  return {
    rootDir,
    sourceDir: found.sourceDir,
    displayName: manifest.name || folderName,
    mode,
    packageManager: detectPackageManager(rootDir),
    h5DevScript: mode === 'cli-vite' || mode === 'cli-webpack' ? h5DevScript : undefined,
    appBuildScript: mode === 'cli-vite' || mode === 'cli-webpack' ? appBuildScript : undefined,
    manifestPath: found.manifestPath,
    manifest,
  };
}

export function detectUniAppProjects(workspaceFolders: string[]): UniAppProject[] {
  const projects: UniAppProject[] = [];
  const seen = new Set<string>();

  for (const folder of workspaceFolders) {
    const direct = inspectUniAppDir(folder);
    if (direct && !seen.has(direct.rootDir)) {
      seen.add(direct.rootDir);
      projects.push(direct);
      continue;
    }

    // Check immediate subdirectories (useful for monorepos / multi-project folders)
    try {
      const entries = fs.readdirSync(folder, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name === 'node_modules') {
          continue;
        }
        const subDir = path.join(folder, entry.name);
        const subProject = inspectUniAppDir(subDir);
        if (subProject && !seen.has(subProject.rootDir)) {
          seen.add(subProject.rootDir);
          projects.push(subProject);
        }
      }
    } catch {
      // Ignore unreadable directories
    }
  }

  return projects;
}

export function formatModeLabel(mode: UniAppMode): string {
  switch (mode) {
    case 'cli-vite':
      return 'CLI (Vue 3 / Vite)';
    case 'cli-webpack':
      return 'CLI (Vue 2 / Webpack)';
    case 'hbx-vue3':
      return '免 HBuilderX (内置 Vue 3 / Vite)';
    case 'hbx-vue2':
      return '免 HBuilderX (内置 Vue 2 / Webpack)';
  }
}

export interface HbxCompilerPaths {
  nodeBin: string;
  vue2Entry: string;
  vue2Context: string;
  vue3Entry: string;
  vue3Context: string;
  pluginsRoot: string;
}

export function resolveHbxCompilerPaths(pluginsRoot: string): HbxCompilerPaths {
  const root = pluginsRoot.trim();
  const vue2Context = path.join(root, 'uniapp-cli');
  const vue3Context = path.join(root, 'uniapp-cli-vite');
  return {
    pluginsRoot: root,
    nodeBin: path.join(root, 'node', 'node'),
    vue2Context,
    vue2Entry: path.join(vue2Context, 'bin', 'uniapp-cli.js'),
    vue3Context,
    vue3Entry: path.join(vue3Context, 'node_modules', '@dcloudio', 'vite-plugin-uni', 'bin', 'uni.js'),
  };
}

export function validateHbxCompiler(mode: UniAppMode, pluginsRoot: string): string | undefined {
  if (mode === 'cli-vite' || mode === 'cli-webpack') {
    return undefined;
  }
  const paths = resolveHbxCompilerPaths(pluginsRoot);
  if (!fs.existsSync(paths.nodeBin)) {
    return `未找到 HBuilderX 内置 Node：${paths.nodeBin}。请在设置 waveUniApp.hbuilderxPluginsPath 中确认 HBuilderX 插件目录。`;
  }
  if (mode === 'hbx-vue3' && !fs.existsSync(paths.vue3Entry)) {
    return `未找到 Vue 3 编译器：${paths.vue3Entry}。`;
  }
  if (mode === 'hbx-vue2' && !fs.existsSync(paths.vue2Entry)) {
    return `未找到 Vue 2 编译器：${paths.vue2Entry}。`;
  }
  return undefined;
}
