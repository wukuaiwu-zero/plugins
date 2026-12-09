import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { spawn, execFile, ChildProcess } from 'child_process';
import { promisify } from 'util';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { RootsListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
  getDataDir,
  loadState,
  saveState,
  atomicWriteFileSync,
  rememberPath,
  readLatestHostWorkspace,
  fileUriToLocalPath,
  discoverCandidateFolders,
  pickMacFolder,
  revealInFinder,
  openExternalUrl,
  copyTextToSystemClipboard,
  parseArgValue,
} from '../shared/workspace';
import {
  BuildEnvProfile,
  EnvProfileSettings,
  inspectProjectEnv,
  getEnvConfigPath,
  getBackupFilePath,
  parseConfigContent,
  transformConfigContent,
  validateBranchName,
  ensureTargetBranch,
  writeBackupRecord,
  restoreFromBackup,
  restoreConfigSyncOnExit,
} from './envConfig';
import { parseJsonc, bumpManifestVersion } from './manifestVersion';
import {
  inspectWgtArchive,
} from './wgtHealth';
import {
  DevRunnerManager,
  isRunnableNodeDir,
  readPackageScripts,
} from './devRunner';
import {
  BuildDiagnostic,
  DEFAULT_WGT_FILENAME_TEMPLATE,
  EnvHealthIssue,
  EnvHealthReport,
  PackageManager,
  PanelTabMode,
  RunnerPanelState,
  RunnerProjectSummary,
  UniAppMode,
  UniAppProject,
  UniAppSettings,
  WgtRecord,
  WgtStage,
  formatBytes,
  formatDeltaBytes,
} from './types';

const execFileAsync = promisify(execFile);

const APP_URI = 'ui://wave-uniapp/app.html';
const DATA_DIR = getDataDir('wave-uniapp');
const UI_HTML_PATH = parseArgValue('--ui_html=') || path.resolve(__dirname, '..', 'ui', 'app.html');
const WECHAT_DEVTOOLS_CLI = '/Applications/wechatwebdevtools.app/Contents/MacOS/cli';
const BUILD_TIMEOUT_MS = 10 * 60 * 1000; // 10 minutes
const ZIP_TIMEOUT_MS = 2 * 60 * 1000; // 2 minutes

// eslint-disable-next-line no-control-regex
const ANSI_REGEX = /\u001b\[[0-9;]*[a-zA-Z]/g;
const URL_REGEX = /https?:\/\/(?:localhost|127\.0\.0\.1|\d{1,3}(?:\.\d{1,3}){3}):\d+[^\s"'<>)]*/gi;

interface WgtSizeBaseline {
  sizeBytes: number;
  versionName?: string;
  versionCode?: string;
  builtAt: string;
}

class WgtCancelledError extends Error {
  constructor() {
    super('已取消 WGT 打包');
    this.name = 'WgtCancelledError';
  }
}

const DEFAULT_SETTINGS: UniAppSettings = {
  hbxPluginsPath: '/Applications/HBuilderX.app/Contents/HBuilderX/plugins',
  h5Port: 0,
  autoOpenBrowser: true,
  wgtOutputDir: 'unpackage/release',
  wgtFileNameTemplate: DEFAULT_WGT_FILENAME_TEMPLATE,
  autoRevealFinder: true,
  testBranch: 'master',
  prodBranch: 'base',
  testBaseUrl: '',
  prodBaseUrl: '',
  restoreBranchAfterBuild: true,
};

function stripAnsi(s: string): string {
  return s.replace(ANSI_REGEX, '');
}

function readJsonSafe(filePath: string): Record<string, unknown> | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  try {
    return parseJsonc(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return undefined;
  }
}

function isUniAppDir(dir: string): boolean {
  return (
    fs.existsSync(path.join(dir, 'manifest.json')) ||
    fs.existsSync(path.join(dir, 'pages.json')) ||
    fs.existsSync(path.join(dir, 'src', 'manifest.json')) ||
    fs.existsSync(path.join(dir, 'src', 'pages.json'))
  );
}

function formatModeLabel(mode: UniAppMode): string {
  switch (mode) {
    case 'cli-vite':
      return 'CLI · Vue 3 / Vite';
    case 'cli-webpack':
      return 'CLI · Vue 2 / Webpack';
    case 'hbx-vue3':
      return '免 HBuilderX · Vue 3';
    case 'hbx-vue2':
      return '免 HBuilderX · Vue 2';
  }
}

function inspectUniAppDir(rootDir: string): UniAppProject | undefined {
  if (!isUniAppDir(rootDir)) return undefined;
  const srcDir = path.join(rootDir, 'src');
  const hasSrc = fs.existsSync(path.join(srcDir, 'manifest.json')) || fs.existsSync(path.join(srcDir, 'pages.json'));
  const sourceDir = hasSrc ? srcDir : rootDir;
  const manifestPath = fs.existsSync(path.join(sourceDir, 'manifest.json'))
    ? path.join(sourceDir, 'manifest.json')
    : fs.existsSync(path.join(rootDir, 'manifest.json'))
      ? path.join(rootDir, 'manifest.json')
      : undefined;
  const rawManifest = manifestPath ? readJsonSafe(manifestPath) : undefined;
  const folderName = path.basename(rootDir);

  const appid = typeof rawManifest?.appid === 'string' && rawManifest.appid.trim() ? rawManifest.appid.trim() : folderName;
  const name = typeof rawManifest?.name === 'string' && rawManifest.name.trim() ? rawManifest.name.trim() : folderName;
  const versionName =
    typeof rawManifest?.versionName === 'string' && rawManifest.versionName.trim() ? rawManifest.versionName.trim() : '1.0.0';
  const versionCode =
    rawManifest?.versionCode !== undefined && String(rawManifest.versionCode).trim()
      ? String(rawManifest.versionCode).trim()
      : '100';
  const vueVersion: '2' | '3' | undefined =
    String(rawManifest?.vueVersion || '').trim() === '3'
      ? '3'
      : String(rawManifest?.vueVersion || '').trim() === '2'
        ? '2'
        : undefined;

  const pkg = readJsonSafe(path.join(rootDir, 'package.json'));
  const scripts = (pkg?.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {}) as Record<string, string>;
  const deps: Record<string, unknown> = {
    ...((pkg?.dependencies && typeof pkg.dependencies === 'object' ? pkg.dependencies : {}) as Record<string, unknown>),
    ...((pkg?.devDependencies && typeof pkg.devDependencies === 'object' ? pkg.devDependencies : {}) as Record<string, unknown>),
  };

  const pickScript = (keys: string[]) => keys.find((k) => typeof scripts[k] === 'string' && scripts[k].trim());
  const h5DevScript = pickScript(['dev:h5', 'serve', 'dev']);
  const appBuildScript = pickScript(['build:app', 'build:app-plus', 'build:app-android']);
  const mpWeixinBuildScript = pickScript(['build:mp-weixin']);

  let mode: UniAppMode;
  if ('@dcloudio/vite-plugin-uni' in deps && (h5DevScript || appBuildScript)) {
    mode = 'cli-vite';
  } else if (('@dcloudio/vue-cli-plugin-uni' in deps || '@dcloudio/uni-cli-shared' in deps) && (h5DevScript || appBuildScript)) {
    mode = 'cli-webpack';
  } else {
    const hasViteConfig =
      fs.existsSync(path.join(rootDir, 'vite.config.js')) || fs.existsSync(path.join(rootDir, 'vite.config.ts'));
    mode = vueVersion === '3' || (!vueVersion && hasViteConfig) ? 'hbx-vue3' : 'hbx-vue2';
  }

  const packageManager: PackageManager = fs.existsSync(path.join(rootDir, 'pnpm-lock.yaml'))
    ? 'pnpm'
    : fs.existsSync(path.join(rootDir, 'yarn.lock'))
      ? 'yarn'
      : 'npm';

  return {
    rootDir,
    sourceDir,
    displayName: name,
    mode,
    modeLabel: formatModeLabel(mode),
    packageManager,
    h5DevScript: mode === 'cli-vite' || mode === 'cli-webpack' ? h5DevScript : undefined,
    appBuildScript: mode === 'cli-vite' || mode === 'cli-webpack' ? appBuildScript : undefined,
    mpWeixinBuildScript: mode === 'cli-vite' || mode === 'cli-webpack' ? mpWeixinBuildScript : undefined,
    manifest: { appid, name, versionName, versionCode, vueVersion },
  };
}

function getSettings(): UniAppSettings {
  const st = loadState(DATA_DIR);
  const raw = (st.extra?.settings || {}) as Partial<UniAppSettings>;
  return { ...DEFAULT_SETTINGS, ...raw };
}

function updateSettings(patch: Partial<UniAppSettings>): UniAppSettings {
  const sanitized: Partial<UniAppSettings> = { ...patch };
  if (sanitized.testBranch !== undefined) {
    sanitized.testBranch = validateBranchName(sanitized.testBranch, '测试环境分支');
  }
  if (sanitized.prodBranch !== undefined) {
    sanitized.prodBranch = validateBranchName(sanitized.prodBranch, '正式环境分支');
  }
  const st = loadState(DATA_DIR);
  const next: UniAppSettings = { ...getSettings(), ...sanitized };
  st.extra = { ...(st.extra || {}), settings: next };
  saveState(DATA_DIR, st);
  return next;
}

function getRecentWgts(): WgtRecord[] {
  const st = loadState(DATA_DIR);
  const list = Array.isArray(st.extra?.recentWgts) ? (st.extra.recentWgts as WgtRecord[]) : [];
  return list.filter((w) => w && typeof w.filePath === 'string' && fs.existsSync(w.filePath)).slice(0, 8);
}

function recordWgt(rec: WgtRecord): void {
  const st = loadState(DATA_DIR);
  const prev = getRecentWgts().filter((w) => w.filePath !== rec.filePath);
  st.extra = { ...(st.extra || {}), recentWgts: [rec, ...prev].slice(0, 8) };
  saveState(DATA_DIR, st);
}

function buildProjectEnvKey(projectDir: string, envProfile: BuildEnvProfile): string {
  return `${path.resolve(projectDir)}::${envProfile}`;
}

function getPrevWgtSizeInfo(projectDir: string, envProfile: BuildEnvProfile): WgtSizeBaseline | null {
  const st = loadState(DATA_DIR);
  const map = (st.extra?.wgtLastSizes || {}) as Record<string, WgtSizeBaseline>;
  const key = buildProjectEnvKey(projectDir, envProfile);
  if (map[key] && typeof map[key].sizeBytes === 'number') {
    return map[key];
  }
  const rawList = Array.isArray(st.extra?.recentWgts) ? (st.extra.recentWgts as WgtRecord[]) : [];
  const resolved = path.resolve(projectDir);
  const match = rawList.find(
    (w) =>
      w &&
      w.envProfile === envProfile &&
      (w.projectRootDir ? path.resolve(w.projectRootDir) === resolved : w.projectName === path.basename(resolved)),
  );
  if (match && typeof match.sizeBytes === 'number') {
    return {
      sizeBytes: match.sizeBytes,
      versionName: match.versionName,
      versionCode: match.versionCode,
      builtAt: match.builtAt,
    };
  }
  return null;
}

function recordWgtSizeBaseline(projectDir: string, envProfile: BuildEnvProfile, baseline: WgtSizeBaseline): void {
  const st = loadState(DATA_DIR);
  const map = { ...((st.extra?.wgtLastSizes || {}) as Record<string, WgtSizeBaseline>) };
  map[buildProjectEnvKey(projectDir, envProfile)] = baseline;
  st.extra = { ...(st.extra || {}), wgtLastSizes: map };
  saveState(DATA_DIR, st);
}

function getAvgWgtDurationMs(projectDir?: string, envProfile?: BuildEnvProfile): number | null {
  if (!projectDir) return null;
  const st = loadState(DATA_DIR);
  const map = (st.extra?.wgtDurations || {}) as Record<string, number[]>;
  if (envProfile) {
    const arr = map[buildProjectEnvKey(projectDir, envProfile)];
    if (Array.isArray(arr) && arr.length > 0) {
      return Math.round(arr.reduce((sum, n) => sum + n, 0) / arr.length);
    }
  }
  const prefix = `${path.resolve(projectDir)}::`;
  const all: number[] = [];
  for (const [k, v] of Object.entries(map)) {
    if (k.startsWith(prefix) && Array.isArray(v)) {
      all.push(...v);
    }
  }
  if (all.length === 0) return null;
  return Math.round(all.reduce((sum, n) => sum + n, 0) / all.length);
}

function recordWgtDuration(projectDir: string, envProfile: BuildEnvProfile, durationMs: number): void {
  const st = loadState(DATA_DIR);
  const map = { ...((st.extra?.wgtDurations || {}) as Record<string, number[]>) };
  const key = buildProjectEnvKey(projectDir, envProfile);
  const prev = Array.isArray(map[key]) ? map[key] : [];
  map[key] = [...prev, Math.max(200, Math.round(durationMs))].slice(-6);
  st.extra = { ...(st.extra || {}), wgtDurations: map };
  saveState(DATA_DIR, st);
}

function sanitizeFilename(input: string): string {
  return input.replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^_+|_+$/g, '') || 'app';
}

function normalizeWgtFileName(input: string): string {
  const cleaned = path
    .basename(input.trim())
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/^\.+/, '')
    .trim();
  const base = cleaned || 'app.wgt';
  return base.toLowerCase().endsWith('.wgt') ? base : `${base}.wgt`;
}

function renameWgtFile(oldFilePath: string, newFileName: string): WgtRecord {
  const rawNewName = newFileName.trim();
  if (!rawNewName || rawNewName.includes('..') || rawNewName.includes('/') || rawNewName.includes('\\')) {
    throw new Error('新文件名不能包含路径分隔符或 ".."');
  }

  const resolvedOld = path.resolve(oldFilePath);
  if (!fs.existsSync(resolvedOld)) {
    throw new Error(`找不到 WGT 文件：${resolvedOld}`);
  }
  const realOld = fs.realpathSync(resolvedOld);
  if (!realOld.toLowerCase().endsWith('.wgt')) {
    throw new Error('仅支持重命名 .wgt 文件');
  }

  const st = loadState(DATA_DIR);
  const prevList = Array.isArray(st.extra?.recentWgts) ? (st.extra.recentWgts as WgtRecord[]) : [];
  const inRecent = prevList.some((w) => {
    if (!w || typeof w.filePath !== 'string') return false;
    try {
      return fs.realpathSync(w.filePath) === realOld;
    } catch {
      return path.resolve(w.filePath) === resolvedOld;
    }
  });

  let inOutputDir = false;
  const cfg = getSettings();
  const activeRoot = st.activePath && fs.existsSync(st.activePath) ? st.activePath : undefined;
  if (activeRoot || path.isAbsolute(cfg.wgtOutputDir)) {
    const outDir = path.isAbsolute(cfg.wgtOutputDir)
      ? cfg.wgtOutputDir
      : path.join(activeRoot!, cfg.wgtOutputDir);
    if (fs.existsSync(outDir)) {
      try {
        const realOutDir = fs.realpathSync(outDir);
        const rel = path.relative(realOutDir, realOld);
        inOutputDir = Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
      } catch {
        inOutputDir = false;
      }
    }
  }

  if (!inRecent && !inOutputDir) {
    throw new Error('安全限制：仅允许重命名近期构建记录或当前项目 WGT 输出目录内的 .wgt 文件');
  }

  const nextName = normalizeWgtFileName(rawNewName);
  const dir = path.dirname(realOld);
  const resolvedNew = path.join(dir, nextName);

  if (realOld !== resolvedNew) {
    if (fs.existsSync(resolvedNew)) {
      fs.rmSync(resolvedNew, { force: true });
    }
    fs.renameSync(realOld, resolvedNew);
  }

  const stat = fs.statSync(resolvedNew);
  const existing = prevList.find((w) => w.filePath === resolvedOld || w.filePath === realOld);
  const updatedRec: WgtRecord = {
    ...(existing || {}),
    filePath: resolvedNew,
    fileName: nextName,
    sizeBytes: stat.size,
    sizeLabel: formatBytes(stat.size),
    builtAt: existing?.builtAt || new Date().toISOString(),
    projectName: existing?.projectName || path.basename(path.dirname(path.dirname(dir))),
    envProfile: existing?.envProfile || 'default',
  };

  const nextList = [
    updatedRec,
    ...prevList.filter((w) => w.filePath !== resolvedOld && w.filePath !== realOld && w.filePath !== resolvedNew),
  ].slice(0, 8);
  st.extra = { ...(st.extra || {}), recentWgts: nextList };
  saveState(DATA_DIR, st);

  if (
    wgtLastSuccess &&
    (wgtLastSuccess.filePath === resolvedOld || wgtLastSuccess.filePath === realOld || wgtLastSuccess.filePath === resolvedNew)
  ) {
    wgtLastSuccess = updatedRec;
  }
  pushLog(`[Wave UniApp] 已重命名 WGT: ${path.basename(realOld)} → ${nextName}`);
  return updatedRec;
}

function formatDateStamp(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}`;
}

function appendNodeOption(existing: string | undefined, opt: string): string {
  if (!existing) return opt;
  return existing.includes(opt) ? existing : `${existing} ${opt}`;
}

function killGroup(proc: ChildProcess | undefined, escalateKill = false): void {
  if (!proc || !proc.pid) return;
  const pid = proc.pid;
  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      proc.kill('SIGTERM');
    } catch {
      // ignore
    }
  }
  if (escalateKill) {
    const timer = setTimeout(() => {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch {
        try {
          proc.kill('SIGKILL');
        } catch {
          // ignore
        }
      }
    }, 1200);
    timer.unref();
    proc.once('exit', () => clearTimeout(timer));
  }
}

function isPrivateLanIpv4(ip: string): boolean {
  const parts = ip.split('.').map((n) => Number.parseInt(n, 10));
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return false;
  if (parts[0] === 192 && parts[1] === 168) return true;
  if (parts[0] === 10) return true;
  if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
  return false;
}

function isVirtualOrTunnelInterface(name: string): boolean {
  return /^(utun|tun|tap|awdl|llw|bridge|veth|docker|vmnet|anpi|lo|gif|stf|ipsec)/i.test(name);
}

function isFakeOrCgnatIpv4(ip: string): boolean {
  if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(ip)) return true; // CGNAT / Tailscale
  if (/^198\.1[89]\./.test(ip)) return true; // RFC2544 / Clash TUN fake-ip
  return false;
}

function scoreLanInterface(name: string, ip: string): number {
  let score = 0;
  if (/^en\d+$/.test(name)) score += 100;
  if (name === 'en0') score += 15;
  if (ip.startsWith('192.168.')) score += 60;
  else if (ip.startsWith('10.')) score += 55;
  else if (isPrivateLanIpv4(ip)) score += 50;

  if (isVirtualOrTunnelInterface(name)) score -= 120;
  if (isFakeOrCgnatIpv4(ip)) score -= 80;
  return score;
}

function getAllLocalIpv4Set(): Set<string> {
  const nets = os.networkInterfaces();
  const ips = new Set<string>(['localhost', '127.0.0.1', '0.0.0.0']);
  for (const addrs of Object.values(nets)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      const fam = addr.family as unknown;
      if (fam !== 'IPv4' && fam !== 4) continue;
      if (addr.address) ips.add(addr.address);
    }
  }
  return ips;
}

function getLanIpv4Addresses(): string[] {
  const nets = os.networkInterfaces();
  const candidates: Array<{ ip: string; score: number; isRealLan: boolean }> = [];
  const seen = new Set<string>();

  for (const [ifaceName, addrs] of Object.entries(nets)) {
    if (!addrs) continue;
    for (const addr of addrs) {
      const fam = addr.family as unknown;
      if (fam !== 'IPv4' && fam !== 4) continue;
      if (addr.internal) continue;
      const ip = addr.address;
      if (!ip || ip.startsWith('127.') || ip.startsWith('169.254.')) continue;
      if (seen.has(ip)) continue;
      seen.add(ip);
      const isRealLan =
        isPrivateLanIpv4(ip) && !isVirtualOrTunnelInterface(ifaceName) && !isFakeOrCgnatIpv4(ip);
      candidates.push({ ip, score: scoreLanInterface(ifaceName, ip), isRealLan });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  const realLan = candidates.filter((c) => c.isRealLan);
  if (realLan.length > 0) {
    return realLan.map((c) => c.ip);
  }
  return candidates.filter((c) => c.score > -100).map((c) => c.ip);
}

function buildLanUrl(localUrl: string | undefined, lanIp: string | undefined): string | null {
  if (!localUrl || !lanIp) return null;
  try {
    const parsed = new URL(localUrl);
    parsed.hostname = lanIp;
    return parsed.toString();
  } catch {
    return localUrl.replace(/\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)/i, `//${lanIp}`);
  }
}

function findExecutable(names: string[], extraCandidates: string[]): string | null {
  for (const candidate of extraCandidates) {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // continue
    }
  }
  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const name of names) {
      const full = path.join(dir, name);
      try {
        fs.accessSync(full, fs.constants.X_OK);
        return full;
      } catch {
        // continue
      }
    }
  }
  return null;
}

async function detectGitConflicts(projectDir: string): Promise<BuildDiagnostic[]> {
  if (!fs.existsSync(path.join(projectDir, '.git'))) return [];
  try {
    const { stdout } = await execFileAsync('git', ['diff', '--name-only', '--diff-filter=U'], {
      cwd: projectDir,
      maxBuffer: 2 * 1024 * 1024,
    });
    const files = stdout
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean);
    return files.map((rel) => {
      const abs = path.join(projectDir, rel);
      let firstLine: number | undefined;
      try {
        const lines = fs.readFileSync(abs, 'utf8').split(/\r?\n/);
        const idx = lines.findIndex((l) => l.startsWith('<<<<<<< '));
        if (idx >= 0) firstLine = idx + 1;
      } catch {
        // ignore
      }
      return {
        kind: 'git-conflict',
        filePath: rel,
        absPath: abs,
        line: firstLine,
        summary: `存在未解决的 Git 合并冲突标记${firstLine ? `（首处第 ${firstLine} 行）` : ''}`,
      };
    });
  } catch {
    return [];
  }
}

function extractDiagnosticsFromLogs(logs: string[], projectDir?: string): BuildDiagnostic[] {
  const joined = logs.join('\n');
  const results: BuildDiagnostic[] = [];
  const seen = new Set<string>();

  const pushUnique = (d: BuildDiagnostic) => {
    const key = `${d.kind}|${d.filePath || ''}|${d.line || ''}|${d.summary}`;
    if (seen.has(key)) return;
    seen.add(key);
    results.push(d);
  };

  if (/<<<<<<< |>>>>>>> /m.test(joined)) {
    const atMatch = joined.match(/at\s+([^\s:()]+?\.(?:vue|js|ts|scss|css|json)):(\d+)/);
    const absMatch = joined.match(/(\/[^\s:]+?\.(?:vue|js|ts|scss|css|json))[:\s]+(\d+)/);
    const rawFile = atMatch?.[1] || absMatch?.[1];
    const line = Number(atMatch?.[2] || absMatch?.[2]) || undefined;
    const rel = rawFile && projectDir && rawFile.startsWith(projectDir) ? path.relative(projectDir, rawFile) : rawFile;
    const abs = rawFile
      ? path.isAbsolute(rawFile)
        ? rawFile
        : projectDir
          ? path.join(projectDir, rawFile)
          : undefined
      : undefined;
    pushUnique({
      kind: 'git-conflict',
      filePath: rel,
      absPath: abs,
      line,
      summary: '源码中存在未解决的 Git 合并冲突标记（<<<<<<< / >>>>>>>）。',
    });
  }

  const syntaxRegex = /(?:语法错误|SyntaxError|Module parse failed)[:：]\s*([^\n]+)/g;
  let m: RegExpExecArray | null;
  while ((m = syntaxRegex.exec(joined)) !== null && results.length < 6) {
    const detail = m[1].trim();
    const loc = detail.match(/([^\s:()]+?\.(?:vue|js|ts|jsx|tsx)):?\s*(?:\((\d+):\d+\)|:(\d+))?/);
    const rawFile = loc?.[1];
    const line = Number(loc?.[2] || loc?.[3]) || undefined;
    const rel = rawFile && projectDir && rawFile.startsWith(projectDir) ? path.relative(projectDir, rawFile) : rawFile;
    const abs = rawFile
      ? path.isAbsolute(rawFile)
        ? rawFile
        : projectDir
          ? path.join(projectDir, rawFile)
          : undefined
      : undefined;
    pushUnique({ kind: 'syntax', filePath: rel, absPath: abs, line, summary: detail.slice(0, 140) });
  }

  const sassRegex = /SassError:\s*([^\n]+)[\s\S]{0,240}?(\/[^\s]+?\.(?:vue|scss|sass))\s+(\d+):\d+/g;
  while ((m = sassRegex.exec(joined)) !== null && results.length < 6) {
    const abs = m[2];
    const line = Number(m[3]) || undefined;
    const rel = projectDir && abs.startsWith(projectDir) ? path.relative(projectDir, abs) : abs;
    pushUnique({ kind: 'sass', filePath: rel, absPath: abs, line, summary: `Sass 语法错误: ${m[1].trim()}` });
  }

  return results;
}

// Runtime singleton state
let h5Proc: ChildProcess | undefined;
let h5Status: 'stopped' | 'starting' | 'running' | 'error' = 'stopped';
let h5Url: string | undefined;
let h5ProjectDir: string | undefined;
let h5ErrorSummary: string | undefined;

let wgtProc: ChildProcess | undefined;
let wgtBuilding = false;
let wgtBuildingEnv: BuildEnvProfile | null = null;
let wgtStage: WgtStage = 'idle';
let wgtStartedAt: number | null = null;
let wgtCancelRequested = false;
let wgtLastCancelled = false;
let wgtActivePromise: Promise<void> | null = null;
let wgtLastError: string | undefined;
let wgtLastSuccess: WgtRecord | undefined;

let mpWeixinProc: ChildProcess | undefined;
let mpWeixinBuilding = false;
let mpWeixinLastError: string | undefined;
let mpWeixinLastOutDir: string | undefined;
let mpWeixinLastProjectDir: string | undefined;
let mpWeixinLastBuiltAt: string | undefined;

let lastDiagnostics: BuildDiagnostic[] = [];
const logLines: string[] = [];
let restoreInFlight: Promise<boolean> | null = null;

const devRunner = new DevRunnerManager(DATA_DIR, {
  getLanIps: getLanIpv4Addresses,
  buildLanUrl,
});

interface RunnerPersistedPaths {
  activePath?: string;
  activeUpdatedAt?: number;
  recentPaths: string[];
}

function loadRunnerPaths(): RunnerPersistedPaths {
  const st = loadState(DATA_DIR);
  const raw = (st.extra?.runnerPaths || {}) as Partial<RunnerPersistedPaths>;
  return {
    activePath:
      typeof raw.activePath === 'string' && fs.existsSync(raw.activePath)
        ? path.resolve(raw.activePath)
        : undefined,
    activeUpdatedAt: typeof raw.activeUpdatedAt === 'number' ? raw.activeUpdatedAt : undefined,
    recentPaths: Array.isArray(raw.recentPaths)
      ? raw.recentPaths
          .filter((p): p is string => typeof p === 'string' && fs.existsSync(p))
          .map((p) => path.resolve(p))
      : [],
  };
}

function rememberRunnerPath(targetPath: string, opts?: { updatedAt?: number }): RunnerPersistedPaths {
  const resolved = path.resolve(targetPath);
  const st = loadState(DATA_DIR);
  const cur = loadRunnerPaths();
  const nextTs = typeof opts?.updatedAt === 'number' ? opts.updatedAt : Date.now();
  const next: RunnerPersistedPaths = {
    activePath: resolved,
    activeUpdatedAt: Math.max(cur.activeUpdatedAt || 0, nextTs),
    recentPaths: [resolved, ...cur.recentPaths.filter((p) => p !== resolved)].slice(0, 16),
  };
  st.extra = { ...(st.extra || {}), runnerPaths: next };
  saveState(DATA_DIR, st);
  return next;
}

function findRunnableNodeRootSync(dir?: string): string | undefined {
  if (!dir || !fs.existsSync(dir)) return undefined;
  let cur = path.resolve(dir);
  try {
    if (!fs.statSync(cur).isDirectory()) cur = path.dirname(cur);
  } catch {
    return undefined;
  }
  const homeDir = path.resolve(os.homedir());
  for (let i = 0; i < 8; i += 1) {
    if (isRunnableNodeDir(cur)) return cur;
    if (cur === homeDir) break;
    const parent = path.dirname(cur);
    if (parent === cur || parent === homeDir) break;
    cur = parent;
  }
  return undefined;
}

function getDiscoveredRunnerProjects(
  preferredPath?: string,
  opts?: { remember?: boolean },
): {
  projects: RunnerProjectSummary[];
  activeProjectRoot?: string;
} {
  const runnerState = loadRunnerPaths();
  const hostWs = readLatestHostWorkspace(DATA_DIR);
  const candidates = new Set<string>();

  const resolvedPreferred = findRunnableNodeRootSync(preferredPath);
  if (resolvedPreferred) candidates.add(resolvedPreferred);

  for (const running of devRunner.getRunningProjects()) {
    if (fs.existsSync(running.projectRoot)) candidates.add(path.resolve(running.projectRoot));
  }

  let hostNodeRoot: string | undefined;
  if (hostWs) {
    for (const p of hostWs.workspacePaths) {
      const root = findRunnableNodeRootSync(p);
      if (root) {
        if (!hostNodeRoot) hostNodeRoot = root;
        candidates.add(root);
      }
    }
  }

  let mcpNodeRoot: string | undefined;
  for (const p of cachedMcpRootPaths) {
    const root = findRunnableNodeRootSync(p);
    if (root) {
      if (!mcpNodeRoot) mcpNodeRoot = root;
      candidates.add(root);
    }
  }

  const savedActive =
    runnerState.activePath && isRunnableNodeDir(runnerState.activePath) ? runnerState.activePath : undefined;
  if (savedActive) candidates.add(savedActive);
  for (const r of runnerState.recentPaths) {
    if (isRunnableNodeDir(r)) candidates.add(r);
  }
  for (const d of discoverCandidateFolders(isRunnableNodeDir)) {
    candidates.add(d);
  }

  const projects: RunnerProjectSummary[] = [];
  for (const dir of candidates) {
    if (!isRunnableNodeDir(dir)) continue;
    const pkg = readPackageScripts(dir);
    const runtime = devRunner.getEntrySummary(dir);
    projects.push({
      rootDir: dir,
      name: pkg.name || path.basename(dir),
      dirName: path.basename(dir),
      packageManager: pkg.packageManager,
      scriptsCount: pkg.scripts.length,
      defaultScript: pkg.defaultScript,
      status: runtime.status,
      activeScript: runtime.script,
      url: runtime.url,
    });
  }

  const recentOrder = new Map<string, number>();
  runnerState.recentPaths.forEach((p, i) => recentOrder.set(p, i));

  projects.sort((a, b) => {
    const aRunning = a.status === 'running' || a.status === 'starting' ? 0 : 1;
    const bRunning = b.status === 'running' || b.status === 'starting' ? 0 : 1;
    if (aRunning !== bRunning) return aRunning - bRunning;
    const aRec = recentOrder.has(a.rootDir) ? recentOrder.get(a.rootDir)! : 9999;
    const bRec = recentOrder.has(b.rootDir) ? recentOrder.get(b.rootDir)! : 9999;
    if (aRec !== bRec) return aRec - bRec;
    return a.dirName.localeCompare(b.dirName);
  });

  let activeProjectRoot: string | undefined;
  if (resolvedPreferred && candidates.has(resolvedPreferred)) {
    activeProjectRoot = resolvedPreferred;
    if (opts?.remember !== false) {
      rememberRunnerPath(resolvedPreferred);
    }
    return { projects, activeProjectRoot };
  }

  const savedTs = savedActive ? runnerState.activeUpdatedAt || 0 : 0;
  const hostTs = hostNodeRoot ? hostWs?.updatedAt || 0 : 0;
  const mcpTs = mcpNodeRoot ? cachedMcpRootsUpdatedAt : 0;

  if (mcpNodeRoot && mcpTs > savedTs && mcpTs >= hostTs) {
    activeProjectRoot = mcpNodeRoot;
    if (opts?.remember !== false) {
      rememberRunnerPath(mcpNodeRoot, { updatedAt: mcpTs });
    }
  } else if (hostNodeRoot && (!savedActive || hostTs > savedTs)) {
    activeProjectRoot = hostNodeRoot;
    if (opts?.remember !== false) {
      rememberRunnerPath(hostNodeRoot, { updatedAt: hostTs });
    }
  } else if (savedActive) {
    activeProjectRoot = savedActive;
  } else {
    activeProjectRoot = projects[0]?.rootDir;
    if (activeProjectRoot && opts?.remember !== false) {
      rememberRunnerPath(activeProjectRoot);
    }
  }

  return { projects, activeProjectRoot };
}

function buildRunnerPanelState(
  preferredPath?: string,
  opts?: { remember?: boolean },
): RunnerPanelState {
  const { projects, activeProjectRoot } = getDiscoveredRunnerProjects(preferredPath, opts);
  return {
    projects,
    activeProjectRoot: activeProjectRoot || null,
    dev: activeProjectRoot ? devRunner.buildSnapshot(activeProjectRoot) : null,
    runningCount: devRunner.getRunningCount(),
  };
}

function restoreBackupSerialized(restoreBranch: boolean): Promise<boolean> {
  if (restoreInFlight) return restoreInFlight;
  restoreInFlight = restoreFromBackup(DATA_DIR, restoreBranch, pushLog).finally(() => {
    restoreInFlight = null;
  });
  return restoreInFlight;
}

function pushLog(text: string): void {
  const clean = stripAnsi(text);
  for (const line of clean.split(/\r?\n/)) {
    if (line.length === 0 && logLines[logLines.length - 1] === '') continue;
    logLines.push(line);
  }
  while (logLines.length > 420) logLines.shift();
}

function buildSpawnSpec(
  project: UniAppProject,
  target: 'h5-dev' | 'app-build' | 'mp-weixin-build',
  portOverride?: number,
) {
  const cfg = getSettings();
  const port = portOverride !== undefined ? portOverride : cfg.h5Port;
  const baseEnv: NodeJS.ProcessEnv = { ...process.env, FORCE_COLOR: '0' };

  if (project.mode === 'cli-vite' || project.mode === 'cli-webpack') {
    const pm = project.packageManager;
    if (target === 'h5-dev') {
      const script = project.h5DevScript || 'dev:h5';
      const extraArgs: string[] = [];
      if (project.mode === 'cli-vite') {
        extraArgs.push('--host');
        if (port > 0) extraArgs.push('--port', String(port));
      } else if (port > 0) {
        baseEnv.PORT = String(port);
      }
      const args =
        extraArgs.length > 0
          ? pm === 'yarn'
            ? ['run', script, ...extraArgs]
            : ['run', script, '--', ...extraArgs]
          : ['run', script];
      return { command: pm, args, cwd: project.rootDir, env: baseEnv, expectedOutDir: undefined as string | undefined };
    }
    if (target === 'mp-weixin-build') {
      if (!project.mpWeixinBuildScript) {
        throw new Error('CLI 项目 package.json 中未找到 build:mp-weixin 脚本，无法编译微信小程序。');
      }
      return {
        command: pm,
        args: ['run', project.mpWeixinBuildScript],
        cwd: project.rootDir,
        env: baseEnv,
        expectedOutDir: path.join(project.rootDir, 'dist', 'build', 'mp-weixin'),
      };
    }
    const script = project.appBuildScript || (project.mode === 'cli-vite' ? 'build:app' : 'build:app-plus');
    return { command: pm, args: ['run', script], cwd: project.rootDir, env: baseEnv, expectedOutDir: undefined as string | undefined };
  }

  const pluginsRoot = cfg.hbxPluginsPath.trim();
  const nodeBin = path.join(pluginsRoot, 'node', 'node');
  if (!fs.existsSync(nodeBin)) throw new Error(`未找到 HBuilderX 内置 Node：${nodeBin}`);
  const enrichedPath = `${path.dirname(nodeBin)}:${process.env.PATH || ''}`;

  if (project.mode === 'hbx-vue3') {
    const ctx = path.join(pluginsRoot, 'uniapp-cli-vite');
    const entry = path.join(ctx, 'node_modules', '@dcloudio', 'vite-plugin-uni', 'bin', 'uni.js');
    if (!fs.existsSync(entry)) throw new Error(`未找到 Vue 3 编译器：${entry}`);

    const outDir =
      target === 'h5-dev'
        ? path.join(project.rootDir, 'unpackage', 'dist', 'dev', 'h5')
        : target === 'mp-weixin-build'
          ? path.join(project.rootDir, 'unpackage', 'dist', 'build', 'mp-weixin')
          : path.join(project.rootDir, 'unpackage', 'dist', 'build', 'app');

    const platform = target === 'h5-dev' ? 'h5' : target === 'mp-weixin-build' ? 'mp-weixin' : 'app';
    const args =
      target === 'h5-dev'
        ? [entry, '--platform', 'h5', '--host', ...(port > 0 ? ['--port', String(port)] : [])]
        : [entry, 'build', '--platform', platform, '--outDir', outDir];

    return {
      command: nodeBin,
      args,
      cwd: ctx,
      expectedOutDir: outDir,
      env: {
        ...baseEnv,
        PATH: enrichedPath,
        UNI_INPUT_DIR: project.sourceDir,
        UNI_OUTPUT_DIR: outDir,
        UNI_PLATFORM: platform,
        UNI_CLI_CONTEXT: ctx,
        UNI_HBUILDERX_PLUGINS: pluginsRoot,
        NODE_ENV: target === 'h5-dev' ? 'development' : 'production',
      },
    };
  }

  // hbx-vue2
  const ctx = path.join(pluginsRoot, 'uniapp-cli');
  const entry = path.join(ctx, 'bin', 'uniapp-cli.js');
  if (!fs.existsSync(entry)) throw new Error(`未找到 Vue 2 编译器：${entry}`);
  const outDir =
    target === 'h5-dev'
      ? path.join(project.rootDir, 'unpackage', 'dist', 'dev', 'h5')
      : target === 'mp-weixin-build'
        ? path.join(project.rootDir, 'unpackage', 'dist', 'build', 'mp-weixin')
        : path.join(project.rootDir, 'unpackage', 'dist', 'build', 'app-plus');
  const platform = target === 'h5-dev' ? 'h5' : target === 'mp-weixin-build' ? 'mp-weixin' : 'app-plus';
  const env: NodeJS.ProcessEnv = {
    ...baseEnv,
    PATH: enrichedPath,
    UNI_INPUT_DIR: project.sourceDir,
    UNI_OUTPUT_DIR: outDir,
    UNI_PLATFORM: platform,
    UNI_CLI_CONTEXT: ctx,
    VUE_CLI_CONTEXT: ctx,
    UNI_HBUILDERX_PLUGINS: pluginsRoot,
    NODE_ENV: target === 'h5-dev' ? 'development' : 'production',
    UNI_MINIMIZE: target === 'h5-dev' ? 'false' : 'true',
    NODE_OPTIONS: appendNodeOption(baseEnv.NODE_OPTIONS, '--openssl-legacy-provider'),
  };
  if (target === 'h5-dev' && port > 0) env.PORT = String(port);
  return { command: nodeBin, args: [entry], cwd: ctx, expectedOutDir: outDir, env };
}

let cachedMcpRootPaths: string[] = [];
let cachedMcpRootsUpdatedAt = 0;

function findUniAppRootSync(dir?: string): string | undefined {
  if (!dir || !fs.existsSync(dir)) return undefined;
  let cur = path.resolve(dir);
  try {
    if (!fs.statSync(cur).isDirectory()) cur = path.dirname(cur);
  } catch {
    return undefined;
  }
  for (let i = 0; i < 12; i += 1) {
    if (isUniAppDir(cur)) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return undefined;
}

function getDiscoveredProjects(
  preferredPath?: string,
  opts?: { remember?: boolean; syncShared?: boolean },
): {
  projects: UniAppProject[];
  activeProject?: UniAppProject;
} {
  const st = loadState(DATA_DIR);
  const hostWs = readLatestHostWorkspace(DATA_DIR);
  const candidates = new Set<string>();

  const resolvedPreferred = findUniAppRootSync(preferredPath);
  if (resolvedPreferred) candidates.add(resolvedPreferred);

  let hostUniRoot: string | undefined;
  if (hostWs) {
    for (const p of hostWs.workspacePaths) {
      const root = findUniAppRootSync(p);
      if (root) {
        if (!hostUniRoot) hostUniRoot = root;
        candidates.add(root);
      }
    }
  }

  let mcpUniRoot: string | undefined;
  for (const p of cachedMcpRootPaths) {
    const root = findUniAppRootSync(p);
    if (root) {
      if (!mcpUniRoot) mcpUniRoot = root;
      candidates.add(root);
    }
  }

  const stateActive = st.activePath && isUniAppDir(st.activePath) ? path.resolve(st.activePath) : undefined;
  if (stateActive) candidates.add(stateActive);
  for (const r of st.recentPaths) {
    if (fs.existsSync(r)) candidates.add(path.resolve(r));
  }
  for (const d of discoverCandidateFolders(isUniAppDir)) candidates.add(d);

  const projects: UniAppProject[] = [];
  for (const dir of candidates) {
    const p = inspectUniAppDir(dir);
    if (p) projects.push(p);
  }

  let activeProject: UniAppProject | undefined;
  if (resolvedPreferred) {
    activeProject = projects.find((p) => p.rootDir === resolvedPreferred);
    if (activeProject && opts?.remember !== false) {
      rememberPath(DATA_DIR, activeProject.rootDir, { syncShared: Boolean(opts?.syncShared) });
    }
    return { projects, activeProject };
  }

  const stateTs = stateActive ? st.activeUpdatedAt || 0 : 0;
  const hostTs = hostUniRoot ? hostWs?.updatedAt || 0 : 0;
  const mcpTs = mcpUniRoot ? cachedMcpRootsUpdatedAt : 0;

  if (mcpUniRoot && mcpTs > stateTs && mcpTs >= hostTs) {
    activeProject = projects.find((p) => p.rootDir === mcpUniRoot);
    if (activeProject && opts?.remember !== false) {
      rememberPath(DATA_DIR, activeProject.rootDir, { updatedAt: mcpTs });
    }
  } else if (hostUniRoot && (!stateActive || hostTs > stateTs)) {
    activeProject = projects.find((p) => p.rootDir === hostUniRoot);
    if (activeProject && opts?.remember !== false) {
      rememberPath(DATA_DIR, activeProject.rootDir, { updatedAt: hostTs });
    }
  } else if (stateActive) {
    activeProject = projects.find((p) => p.rootDir === stateActive);
  }

  if (!activeProject) {
    activeProject = projects[0];
    if (activeProject && opts?.remember !== false) {
      rememberPath(DATA_DIR, activeProject.rootDir);
    }
  }

  return { projects, activeProject };
}

async function stopH5Internal(): Promise<void> {
  const p = h5Proc;
  h5Proc = undefined;
  if (p) {
    const exited =
      p.exitCode !== null || p.signalCode !== null
        ? Promise.resolve()
        : new Promise<void>((resolve) => {
            let settled = false;
            const done = () => {
              if (settled) return;
              settled = true;
              clearTimeout(waitTimer);
              resolve();
            };
            const waitTimer = setTimeout(done, 2500);
            waitTimer.unref();
            p.once('exit', done);
            p.once('close', done);
          });
    killGroup(p, true);
    await exited;
    pushLog('[Wave UniApp] 已停止 H5 预览服务。');
  }
  h5Status = 'stopped';
  h5Url = undefined;
  h5ProjectDir = undefined;
  h5ErrorSummary = undefined;
}

async function startH5Internal(project: UniAppProject, portOverride?: number): Promise<void> {
  if (wgtBuilding) {
    throw new Error('正在打包 WGT，请等待结束或取消后再操作');
  }
  await stopH5Internal();
  lastDiagnostics = [];
  logLines.length = 0;

  const conflicts = await detectGitConflicts(project.rootDir);
  if (conflicts.length > 0) {
    lastDiagnostics = conflicts;
    h5Status = 'error';
    h5ErrorSummary = `项目存在 ${conflicts.length} 个未解决的 Git 合并冲突文件，请先解决冲突。`;
    pushLog(`[Wave UniApp] 预检拦截：${h5ErrorSummary}`);
    return;
  }

  const cfg = getSettings();

  // For daily H5 dev: ensure config/index.js is testBaseUrl (or current baseUrl) + isWgt: false
  const configPath = getEnvConfigPath(project.rootDir);
  if (configPath) {
    try {
      const raw = fs.readFileSync(configPath, 'utf8');
      const parsed = parseConfigContent(raw);
      const targetBaseUrl = cfg.testBaseUrl.trim() || parsed.baseUrl || '';
      if (!targetBaseUrl) {
        pushLog('[Wave UniApp] 提示：未配置测试环境 baseUrl 且未从 config/index.js 识别到地址，继续按当前配置启动 H5。');
      } else if (parsed.baseUrl !== targetBaseUrl || parsed.isWgt !== false) {
        const updated = transformConfigContent(raw, {
          targetBaseUrl,
          isWgt: false,
        });
        atomicWriteFileSync(configPath, updated);
        pushLog(`[Wave UniApp] 已自动切换 config/index.js → 测试环境 (${targetBaseUrl}, isWgt: false)`);
      } else {
        pushLog(`[Wave UniApp] config/index.js 已就绪：测试环境 (${targetBaseUrl}, isWgt: false)`);
      }
    } catch (err) {
      pushLog(`[Wave UniApp] 提示：未能自动校验 config/index.js（${err instanceof Error ? err.message : String(err)}），继续按当前配置启动 H5。`);
    }
  }

  const spec = buildSpawnSpec(project, 'h5-dev', portOverride);
  pushLog(`[Wave UniApp] 启动 H5 预览 — ${project.displayName} (${project.modeLabel})`);
  pushLog(`[Wave UniApp] 命令: ${spec.command} ${spec.args.join(' ')}`);
  pushLog('--------------------------------------------------');

  const child = spawn(spec.command, spec.args, {
    cwd: spec.cwd,
    env: spec.env,
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  h5Proc = child;
  h5Status = 'starting';
  h5Url = undefined;
  h5ProjectDir = project.rootDir;
  h5ErrorSummary = undefined;

  let opened = false;
  const localHosts = getAllLocalIpv4Set();
  const ignoredApiHosts = new Set<string>();
  for (const apiUrl of [cfg.testBaseUrl, cfg.prodBaseUrl]) {
    try {
      if (apiUrl) ignoredApiHosts.add(new URL(apiUrl).host.toLowerCase());
    } catch {
      // ignore invalid URL
    }
  }

  const onChunk = (buf: Buffer) => {
    const text = stripAnsi(buf.toString('utf8'));
    pushLog(text);

    const hasCompileError = /Failed to compile|Build failed with errors|ERROR\s+Failed/i.test(text);
    if (hasCompileError) {
      h5Status = 'error';
      lastDiagnostics = extractDiagnosticsFromLogs(logLines, project.rootDir);
      h5ErrorSummary = lastDiagnostics[0]?.summary || 'H5 编译出错，请查看诊断信息或日志';
    }

    const matches = hasCompileError ? null : text.match(URL_REGEX);
    const validMatches = matches
      ? matches
          .map((u) => u.replace(/[.,;]+$/, ''))
          .filter((u) => {
            try {
              const parsed = new URL(u);
              if (ignoredApiHosts.has(parsed.host.toLowerCase())) return false;
              return localHosts.has(parsed.hostname.toLowerCase());
            } catch {
              return false;
            }
          })
      : [];

    if (validMatches.length > 0) {
      const localMatch = validMatches.find((u) => u.includes('localhost') || u.includes('127.0.0.1'));
      const currentIsLocal = Boolean(h5Url && (h5Url.includes('localhost') || h5Url.includes('127.0.0.1')));
      if (localMatch || !currentIsLocal) {
        h5Url = localMatch || validMatches[0];
      }
      h5Status = 'running';
      h5ErrorSummary = undefined;
      lastDiagnostics = [];
      if (!opened && cfg.autoOpenBrowser && h5Url) {
        opened = true;
        void openExternalUrl(h5Url).catch(() => undefined);
      }
    } else if (!hasCompileError && /Compiled successfully|DONE\s+Compiled/i.test(text) && h5Url) {
      h5Status = 'running';
      h5ErrorSummary = undefined;
      lastDiagnostics = [];
    }
  };
  child.stdout?.on('data', onChunk);
  child.stderr?.on('data', onChunk);

  child.on('error', (err) => {
    pushLog(`[Wave UniApp] 启动失败: ${err.message}`);
    if (h5Proc === child) {
      h5Proc = undefined;
      h5Status = 'error';
      h5ErrorSummary = err.message;
      h5Url = undefined;
    }
  });

  child.on('exit', (code, signal) => {
    pushLog(`[Wave UniApp] H5 进程退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})`);
    if (h5Proc === child) {
      h5Proc = undefined;
      if (code && code !== 0) {
        h5Status = 'error';
        lastDiagnostics = extractDiagnosticsFromLogs(logLines, project.rootDir);
        h5ErrorSummary = lastDiagnostics[0]?.summary || `H5 进程异常退出 (code=${code})`;
      } else {
        h5Status = 'stopped';
      }
      h5Url = undefined;
    }
  });
}

function runWgtBuild(
  project: UniAppProject,
  envProfile: BuildEnvProfile = 'default',
  fileNameTemplateOverride?: string,
): Promise<WgtRecord> {
  if (wgtBuilding) {
    return Promise.reject(new Error('当前已有 WGT 打包任务在运行，请稍候。'));
  }

  wgtBuilding = true;
  wgtBuildingEnv = envProfile;
  wgtStage = envProfile === 'test' || envProfile === 'prod' ? 'switching_branch' : 'compiling';
  wgtStartedAt = Date.now();
  wgtCancelRequested = false;
  wgtLastCancelled = false;
  wgtLastError = undefined;
  lastDiagnostics = [];

  const cfg = getSettings();

  const taskPromise = (async (): Promise<WgtRecord> => {
    let backupCreated = false;
    let partialWgtPath: string | undefined;

    try {
      const conflicts = await detectGitConflicts(project.rootDir);
      if (conflicts.length > 0) {
        lastDiagnostics = conflicts;
        const errMsg = `检测到 ${conflicts.length} 个未解决的 Git 冲突文件（${conflicts[0].filePath}），请先解决冲突再打包。`;
        pushLog(`[Wave UniApp] 预检拦截：${errMsg}`);
        throw new Error(errMsg);
      }

      if (wgtCancelRequested) throw new WgtCancelledError();

      const envLabel =
        envProfile === 'test'
          ? `测试环境 (${cfg.testBranch})`
          : envProfile === 'prod'
            ? `正式环境 (${cfg.prodBranch})`
            : '通用模式';
      pushLog('\n==================================================');
      pushLog(`[Wave UniApp] 开始打包 WGT [${envLabel}] — ${project.displayName} (${project.modeLabel})`);

      // 1. Switch branch if test/prod profile requested
      let switchedFromBranch: string | undefined;
      if (envProfile === 'test') {
        wgtStage = 'switching_branch';
        const res = await ensureTargetBranch(project.rootDir, cfg.testBranch, pushLog);
        switchedFromBranch = res.switchedFromBranch;
      } else if (envProfile === 'prod') {
        wgtStage = 'switching_branch';
        const res = await ensureTargetBranch(project.rootDir, cfg.prodBranch, pushLog);
        switchedFromBranch = res.switchedFromBranch;
      }

      if (wgtCancelRequested) {
        // Ensure branch switch gets rolled back via finally if switched
        if (switchedFromBranch) {
          writeBackupRecord(DATA_DIR, {
            configPath: '',
            originalContent: '',
            projectDir: project.rootDir,
            switchedFromBranch,
            createdAt: new Date().toISOString(),
          });
          backupCreated = true;
        }
        throw new WgtCancelledError();
      }

      // 2. Backup and rewrite config/index.js if test/prod profile & file exists
      const configPath = getEnvConfigPath(project.rootDir);
      if ((envProfile === 'test' || envProfile === 'prod') && configPath) {
        const targetBaseUrl = (envProfile === 'prod' ? cfg.prodBaseUrl : cfg.testBaseUrl).trim();
        if (!targetBaseUrl) {
          if (switchedFromBranch) {
            writeBackupRecord(DATA_DIR, {
              configPath: '',
              originalContent: '',
              projectDir: project.rootDir,
              switchedFromBranch,
              createdAt: new Date().toISOString(),
            });
            backupCreated = true;
          }
          const envName = envProfile === 'prod' ? '正式环境' : '测试环境';
          throw new Error(`未配置${envName} baseUrl，请先在面板「设置」中填写${envName} baseUrl 后再打包。`);
        }

        const originalContent = fs.readFileSync(configPath, 'utf8');
        writeBackupRecord(DATA_DIR, {
          configPath,
          originalContent,
          projectDir: project.rootDir,
          switchedFromBranch,
          createdAt: new Date().toISOString(),
        });
        backupCreated = true;

        const rewritten = transformConfigContent(originalContent, {
          targetBaseUrl,
          isWgt: true,
        });
        atomicWriteFileSync(configPath, rewritten);
        pushLog(`[Wave UniApp] 已临时修改 config/index.js → baseUrl=${targetBaseUrl}, isWgt=true（打包结束自动还原）`);
      } else if (switchedFromBranch) {
        // Still record branch switch so finally switches back cleanly
        writeBackupRecord(DATA_DIR, {
          configPath: '',
          originalContent: '',
          projectDir: project.rootDir,
          switchedFromBranch,
          createdAt: new Date().toISOString(),
        });
        backupCreated = true;
      }

      if (wgtCancelRequested) throw new WgtCancelledError();

      // Re-read manifest after branch switch (versionName may differ between master and base!)
      const freshProject = inspectUniAppDir(project.rootDir) || project;
      const spec = buildSpawnSpec(freshProject, 'app-build');
      pushLog(`[Wave UniApp] 编译命令: ${spec.command} ${spec.args.join(' ')}`);

      if (spec.expectedOutDir) {
        if (fs.existsSync(spec.expectedOutDir)) {
          fs.rmSync(spec.expectedOutDir, { recursive: true, force: true });
        }
      } else {
        const staleDirs = [
          path.join(freshProject.rootDir, 'unpackage', 'dist', 'build', 'app-plus'),
          path.join(freshProject.rootDir, 'unpackage', 'dist', 'build', 'app'),
          path.join(freshProject.rootDir, 'dist', 'build', 'app'),
          path.join(freshProject.rootDir, 'dist', 'build', 'app-plus'),
        ];
        for (const dir of staleDirs) {
          if (fs.existsSync(dir)) {
            fs.rmSync(dir, { recursive: true, force: true });
          }
        }
      }

      wgtStage = 'compiling';
      await new Promise<void>((resolve, reject) => {
        if (wgtCancelRequested) {
          reject(new WgtCancelledError());
          return;
        }
        const child = spawn(spec.command, spec.args, {
          cwd: spec.cwd,
          env: spec.env,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        wgtProc = child;
        let timedOut = false;
        const buildTimer = setTimeout(() => {
          timedOut = true;
          pushLog('[Wave UniApp] App 编译超时（超过 10 分钟），正在终止子进程…');
          killGroup(child, true);
        }, BUILD_TIMEOUT_MS);
        buildTimer.unref();

        const onData = (buf: Buffer) => pushLog(buf.toString('utf8'));
        child.stdout?.on('data', onData);
        child.stderr?.on('data', onData);
        child.on('error', (err) => {
          clearTimeout(buildTimer);
          if (wgtProc === child) wgtProc = undefined;
          if (timedOut) reject(new Error('App 编译超时（超过 10 分钟），已终止子进程。'));
          else reject(wgtCancelRequested ? new WgtCancelledError() : err);
        });
        child.on('exit', (code) => {
          clearTimeout(buildTimer);
          if (wgtProc === child) wgtProc = undefined;
          if (timedOut) {
            reject(new Error('App 编译超时（超过 10 分钟），已终止子进程。'));
            return;
          }
          if (wgtCancelRequested) {
            reject(new WgtCancelledError());
            return;
          }
          if (code === 0) resolve();
          else {
            lastDiagnostics = extractDiagnosticsFromLogs(logLines, freshProject.rootDir);
            const reason = lastDiagnostics[0]
              ? `${lastDiagnostics[0].filePath ? `${lastDiagnostics[0].filePath}${lastDiagnostics[0].line ? `:${lastDiagnostics[0].line}` : ''} — ` : ''}${lastDiagnostics[0].summary}`
              : `编译失败（退出码 ${code ?? 'unknown'}），请查看下方日志。`;
            reject(new Error(reason));
          }
        });
      });

      if (wgtCancelRequested) throw new WgtCancelledError();

      const candidates = [
        ...(spec.expectedOutDir ? [spec.expectedOutDir] : []),
        path.join(freshProject.rootDir, 'dist', 'build', 'app'),
        path.join(freshProject.rootDir, 'dist', 'build', 'app-plus'),
        path.join(freshProject.rootDir, 'unpackage', 'dist', 'build', 'app'),
        path.join(freshProject.rootDir, 'unpackage', 'dist', 'build', 'app-plus'),
      ];
      const buildDir = candidates.find((d) => fs.existsSync(d) && fs.readdirSync(d).length > 0);
      if (!buildDir) {
        throw new Error(`未找到编译产物目录（检查了 ${candidates.join(', ')}）`);
      }

      const releaseDir = path.isAbsolute(cfg.wgtOutputDir)
        ? cfg.wgtOutputDir
        : path.join(freshProject.rootDir, cfg.wgtOutputDir);
      fs.mkdirSync(releaseDir, { recursive: true });

      const tpl = (fileNameTemplateOverride || cfg.wgtFileNameTemplate || DEFAULT_SETTINGS.wgtFileNameTemplate).trim();
      const envSlug = envProfile === 'default' ? 'app' : envProfile;
      const rawName = tpl
        .replace(/\$\{appid\}/g, sanitizeFilename(freshProject.manifest.appid))
        .replace(/\$\{name\}/g, sanitizeFilename(freshProject.manifest.name))
        .replace(/\$\{version\}/g, sanitizeFilename(freshProject.manifest.versionName))
        .replace(/\$\{env\}/g, envSlug)
        .replace(/\$\{date\}/g, formatDateStamp(new Date()));
      const fileName = normalizeWgtFileName(rawName);
      const targetPath = path.join(releaseDir, fileName);

      // Capture previous size baseline BEFORE removing/overwriting targetPath
      const prevBaseline = getPrevWgtSizeInfo(freshProject.rootDir, envProfile);

      if (fs.existsSync(targetPath)) fs.rmSync(targetPath, { force: true });
      partialWgtPath = targetPath;

      const zipBin = findExecutable(['zip'], ['/usr/bin/zip', '/opt/homebrew/bin/zip', '/usr/local/bin/zip']);
      if (!zipBin) {
        throw new Error('系统缺少 zip 命令行工具，无法封装 .wgt 资源包。');
      }

      wgtStage = 'zipping';
      await new Promise<void>((resolve, reject) => {
        if (wgtCancelRequested) {
          reject(new WgtCancelledError());
          return;
        }
        const zipChild = spawn(zipBin, ['-q', '-r', targetPath, '.'], {
          cwd: buildDir,
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
        });
        wgtProc = zipChild;
        let zipTimedOut = false;
        const zipTimer = setTimeout(() => {
          zipTimedOut = true;
          pushLog('[Wave UniApp] WGT 压缩超时（超过 2 分钟），正在终止 zip 进程…');
          killGroup(zipChild, true);
        }, ZIP_TIMEOUT_MS);
        zipTimer.unref();

        let errBuf = '';
        zipChild.stderr?.on('data', (d: Buffer) => {
          errBuf += d.toString('utf8');
        });
        zipChild.on('error', (err) => {
          clearTimeout(zipTimer);
          if (wgtProc === zipChild) wgtProc = undefined;
          if (zipTimedOut) reject(new Error('WGT 压缩超时（超过 2 分钟），已终止 zip 进程。'));
          else reject(wgtCancelRequested ? new WgtCancelledError() : err);
        });
        zipChild.on('exit', (code) => {
          clearTimeout(zipTimer);
          if (wgtProc === zipChild) wgtProc = undefined;
          if (zipTimedOut) {
            reject(new Error('WGT 压缩超时（超过 2 分钟），已终止 zip 进程。'));
            return;
          }
          if (wgtCancelRequested) {
            reject(new WgtCancelledError());
            return;
          }
          if (code === 0) resolve();
          else reject(new Error(`zip 封装失败 (code=${code ?? 'unknown'}): ${errBuf.trim() || '未知错误'}`));
        });
      });

      if (wgtCancelRequested) throw new WgtCancelledError();

      const health = await inspectWgtArchive(targetPath, prevBaseline?.sizeBytes ?? null);
      partialWgtPath = undefined;
      const deltaText =
        health.sizeDeltaBytes !== null ? `，较上次 ${formatDeltaBytes(health.sizeDeltaBytes)}` : '';
      pushLog(
        `[Wave UniApp] WGT 体检：共 ${health.fileCount} 个文件，总大小 ${formatBytes(health.sizeBytes)}${deltaText}，根目录 manifest.json=${health.hasRootManifest ? '正常' : '缺失！'}`,
      );
      for (const warn of health.warnings) {
        pushLog(`[Wave UniApp] ⚠ ${warn}`);
      }
      if (health.sizeSurgeWarning && health.topFiles.length > 0) {
        pushLog('[Wave UniApp] 包内体积 Top 5 文件：');
        for (const f of health.topFiles) {
          pushLog(`  - ${f.path} (${f.sizeLabel} / 压缩 ${f.compressedLabel})`);
        }
      }

      const builtAt = new Date().toISOString();
      const rec: WgtRecord = {
        filePath: targetPath,
        fileName,
        sizeBytes: health.sizeBytes,
        sizeLabel: formatBytes(health.sizeBytes),
        builtAt,
        projectName: freshProject.displayName,
        projectRootDir: freshProject.rootDir,
        envProfile,
        versionName: freshProject.manifest.versionName,
        versionCode: freshProject.manifest.versionCode,
        fileCount: health.fileCount,
        sizeDeltaBytes: health.sizeDeltaBytes,
        sizeSurgeWarning: health.sizeSurgeWarning,
        healthOk: health.hasRootManifest && health.manifestValid,
        healthWarnings: health.warnings,
        topFiles: health.topFiles,
      };
      wgtLastSuccess = rec;
      recordWgt(rec);
      recordWgtSizeBaseline(freshProject.rootDir, envProfile, {
        sizeBytes: health.sizeBytes,
        versionName: freshProject.manifest.versionName,
        versionCode: freshProject.manifest.versionCode,
        builtAt,
      });

      if (wgtStartedAt) {
        recordWgtDuration(freshProject.rootDir, envProfile, Date.now() - wgtStartedAt);
      }

      pushLog(`[Wave UniApp] WGT 打包成功 [${envLabel}]: ${targetPath} (${rec.sizeLabel})`);

      if (cfg.autoRevealFinder) {
        void revealInFinder(targetPath).catch(() => undefined);
      }
      return rec;
    } catch (err) {
      if (partialWgtPath && fs.existsSync(partialWgtPath)) {
        fs.rmSync(partialWgtPath, { force: true });
      }
      if (err instanceof WgtCancelledError || wgtCancelRequested) {
        wgtLastCancelled = true;
        wgtLastError = undefined;
        pushLog('[Wave UniApp] 已取消 WGT 打包，正在确保 config/index.js 与分支还原…');
        throw new WgtCancelledError();
      }
      const msg = err instanceof Error ? err.message : String(err);
      wgtLastError = msg;
      pushLog(`[Wave UniApp] WGT 打包失败: ${msg}`);
      throw err;
    } finally {
      if (backupCreated) {
        wgtStage = 'restoring';
        await restoreBackupSerialized(cfg.restoreBranchAfterBuild);
      }
      wgtProc = undefined;
      wgtBuilding = false;
      wgtBuildingEnv = null;
      wgtStage = 'idle';
      wgtStartedAt = null;
      wgtCancelRequested = false;
      wgtActivePromise = null;
    }
  })();

  wgtActivePromise = taskPromise.then(
    () => undefined,
    () => undefined,
  );
  return taskPromise;
}

async function cancelWgtBuild(): Promise<{ cancelled: boolean; message: string }> {
  if (!wgtBuilding && !wgtActivePromise) {
    return { cancelled: false, message: '当前没有正在进行的 WGT 打包任务。' };
  }
  wgtCancelRequested = true;
  pushLog('[Wave UniApp] 收到取消打包请求，正在终止子进程树…');
  killGroup(wgtProc, true);

  if (wgtActivePromise) {
    await Promise.race([
      wgtActivePromise,
      new Promise<void>((resolve) => setTimeout(resolve, 8000)),
    ]);
  }

  // Fallback safeguard in case backup record still lingers
  if (fs.existsSync(getBackupFilePath(DATA_DIR))) {
    const cfg = getSettings();
    await restoreBackupSerialized(cfg.restoreBranchAfterBuild);
  }
  return { cancelled: true, message: '已取消 WGT 打包，config/index.js 与原分支已还原。' };
}

async function runMpWeixinBuild(project: UniAppProject): Promise<string> {
  if (wgtBuilding) {
    throw new Error('正在打包 WGT，请等待结束或取消后再操作');
  }
  if (mpWeixinBuilding) {
    throw new Error('当前已有微信小程序编译任务在运行，请稍候。');
  }
  mpWeixinBuilding = true;
  mpWeixinLastError = undefined;
  lastDiagnostics = [];

  try {
    const conflicts = await detectGitConflicts(project.rootDir);
    if (conflicts.length > 0) {
      lastDiagnostics = conflicts;
      const errMsg = `检测到 ${conflicts.length} 个未解决的 Git 冲突文件（${conflicts[0].filePath}），请先解决冲突再编译微信小程序。`;
      pushLog(`[Wave UniApp] 预检拦截：${errMsg}`);
      throw new Error(errMsg);
    }

    const spec = buildSpawnSpec(project, 'mp-weixin-build');
    pushLog('\n--------------------------------------------------');
    pushLog(`[Wave UniApp] 开始编译微信小程序 (mp-weixin) — ${project.displayName} (${project.modeLabel})`);
    pushLog(`[Wave UniApp] 编译命令: ${spec.command} ${spec.args.join(' ')}`);

    if (spec.expectedOutDir && fs.existsSync(spec.expectedOutDir)) {
      fs.rmSync(spec.expectedOutDir, { recursive: true, force: true });
    }

    await new Promise<void>((resolve, reject) => {
      const child = spawn(spec.command, spec.args, {
        cwd: spec.cwd,
        env: spec.env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      mpWeixinProc = child;
      let timedOut = false;
      const buildTimer = setTimeout(() => {
        timedOut = true;
        pushLog('[Wave UniApp] 微信小程序编译超时（超过 10 分钟），正在终止子进程…');
        killGroup(child, true);
      }, BUILD_TIMEOUT_MS);
      buildTimer.unref();

      const onData = (buf: Buffer) => pushLog(buf.toString('utf8'));
      child.stdout?.on('data', onData);
      child.stderr?.on('data', onData);
      child.on('error', (err) => {
        clearTimeout(buildTimer);
        if (mpWeixinProc === child) mpWeixinProc = undefined;
        if (timedOut) reject(new Error('微信小程序编译超时（超过 10 分钟），已终止子进程。'));
        else reject(err);
      });
      child.on('exit', (code) => {
        clearTimeout(buildTimer);
        if (mpWeixinProc === child) mpWeixinProc = undefined;
        if (timedOut) {
          reject(new Error('微信小程序编译超时（超过 10 分钟），已终止子进程。'));
          return;
        }
        if (code === 0) resolve();
        else {
          lastDiagnostics = extractDiagnosticsFromLogs(logLines, project.rootDir);
          const reason = lastDiagnostics[0]?.summary || `微信小程序编译失败（退出码 ${code ?? 'unknown'}）`;
          reject(new Error(reason));
        }
      });
    });

    const candidates = [
      ...(spec.expectedOutDir ? [spec.expectedOutDir] : []),
      path.join(project.rootDir, 'dist', 'build', 'mp-weixin'),
      path.join(project.rootDir, 'unpackage', 'dist', 'build', 'mp-weixin'),
    ];
    const outDir = candidates.find((d) => fs.existsSync(d) && fs.readdirSync(d).length > 0);
    if (!outDir) {
      throw new Error(`未找到微信小程序编译产物目录（检查了 ${candidates.join(', ')}）`);
    }

    mpWeixinLastOutDir = outDir;
    mpWeixinLastProjectDir = project.rootDir;
    mpWeixinLastBuiltAt = new Date().toISOString();
    pushLog(`[Wave UniApp] 微信小程序编译完成：${outDir}`);
    return outDir;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    mpWeixinLastError = msg;
    pushLog(`[Wave UniApp] 微信小程序编译失败: ${msg}`);
    throw err;
  } finally {
    mpWeixinProc = undefined;
    mpWeixinBuilding = false;
  }
}

async function openWechatDevTools(outDir: string): Promise<void> {
  const resolved = path.resolve(outDir);
  if (!fs.existsSync(resolved)) {
    throw new Error(`找不到微信小程序产物目录：${resolved}`);
  }
  if (!fs.existsSync(WECHAT_DEVTOOLS_CLI)) {
    throw new Error('未检测到本机微信开发者工具 CLI，请使用「Finder 定位」手动导入产物目录。');
  }
  try {
    await execFileAsync(WECHAT_DEVTOOLS_CLI, ['open', '--project', resolved], {
      timeout: 15000,
    });
    pushLog(`[Wave UniApp] 已通过微信开发者工具打开：${resolved}`);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`调用微信开发者工具 CLI 失败（请确认工具内「设置 → 安全设置 → 服务端口」已开启）：${detail}`);
  }
}

function buildEnvHealth(
  activeProject: UniAppProject | undefined,
  liveConflicts: BuildDiagnostic[],
  cfg: UniAppSettings,
): EnvHealthReport {
  const pluginsRoot = cfg.hbxPluginsPath.trim();
  const nodeBinPath = path.join(pluginsRoot, 'node', 'node');
  const uniappCliPath = path.join(pluginsRoot, 'uniapp-cli', 'bin', 'uniapp-cli.js');
  const uniappCliVitePath = path.join(
    pluginsRoot,
    'uniapp-cli-vite',
    'node_modules',
    '@dcloudio',
    'vite-plugin-uni',
    'bin',
    'uni.js',
  );

  const hasNodeBin = fs.existsSync(nodeBinPath);
  const hasUniappCli = fs.existsSync(uniappCliPath);
  const hasUniappCliVite = fs.existsSync(uniappCliVitePath);
  const zipPath = findExecutable(['zip'], ['/usr/bin/zip', '/opt/homebrew/bin/zip', '/usr/local/bin/zip']);
  const hasPendingBackup = fs.existsSync(getBackupFilePath(DATA_DIR));

  const issues: EnvHealthIssue[] = [];
  const needsHbx = !activeProject || activeProject.mode === 'hbx-vue2' || activeProject.mode === 'hbx-vue3';

  if (needsHbx && !hasNodeBin) {
    issues.push({
      code: 'missing_node',
      severity: 'error',
      message: `未找到 HBuilderX 内置 Node（${nodeBinPath}），请在设置中检查插件目录`,
      action: 'open_settings',
    });
  }
  if (activeProject?.mode === 'hbx-vue2' && !hasUniappCli) {
    issues.push({
      code: 'missing_cli_vue2',
      severity: 'error',
      message: `未找到 Vue 2 编译器 uniapp-cli（${uniappCliPath}）`,
      action: 'open_settings',
    });
  } else if (activeProject?.mode === 'hbx-vue3' && !hasUniappCliVite) {
    issues.push({
      code: 'missing_cli_vite',
      severity: 'error',
      message: `未找到 Vue 3 编译器 uniapp-cli-vite（${uniappCliVitePath}）`,
      action: 'open_settings',
    });
  } else if (!activeProject && !hasUniappCli && !hasUniappCliVite) {
    issues.push({
      code: 'missing_cli_vue2',
      severity: 'warning',
      message: `未在 ${pluginsRoot} 找到 uniapp-cli 或 uniapp-cli-vite，请检查 HBuilderX 插件目录`,
      action: 'open_settings',
    });
  }

  if (!zipPath) {
    issues.push({
      code: 'missing_zip',
      severity: 'error',
      message: '系统缺少 zip 命令行工具，无法封装 .wgt 资源包',
    });
  }
  if (liveConflicts.length > 0) {
    issues.push({
      code: 'git_conflict',
      severity: 'error',
      message: `当前项目存在 ${liveConflicts.length} 个未解决的 Git 冲突文件`,
      action: 'view_diagnostics',
    });
  }
  if (hasPendingBackup && !wgtBuilding) {
    issues.push({
      code: 'pending_backup',
      severity: 'warning',
      message: '检测到上次未还原的 config/index.js 备份，建议立即还原',
      action: 'restore_backup',
    });
  }

  return {
    ok: issues.length === 0,
    checks: {
      nodeBin: { ok: hasNodeBin, path: nodeBinPath },
      uniappCli: { ok: hasUniappCli, path: uniappCliPath },
      uniappCliVite: { ok: hasUniappCliVite, path: uniappCliVitePath },
      zipTool: { ok: Boolean(zipPath), path: zipPath },
      gitConflicts: { ok: liveConflicts.length === 0, count: liveConflicts.length },
      pendingBackup: { ok: !hasPendingBackup },
    },
    issues,
  };
}

function canCreateAntigravityConversation(): boolean {
  return Boolean(process.env.ANTIGRAVITY_LS_ADDRESS?.trim() && process.env.ANTIGRAVITY_CSRF_TOKEN?.trim());
}

async function createAntigravityConversation(promptText: string, title?: string): Promise<string> {
  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (!lsAddress || !csrfToken) {
    throw new Error('当前环境未提供 Antigravity 对话创建通道');
  }

  const body: Record<string, unknown> = {
    title: title || 'Wave UniApp 编译报错修复',
    tags: ['wave-uniapp'],
    prompt: [{ text: promptText }],
  };
  if (process.env.ANTIGRAVITY_PROJECT_ID?.trim()) {
    body.projectId = process.env.ANTIGRAVITY_PROJECT_ID.trim();
  }

  const resp = await fetch(`http://${lsAddress}/product.v1.ConversationService/CreateConversation`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'Connect-Protocol-Version': '1',
      'x-antigravity-csrf-token': csrfToken,
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  });

  if (!resp.ok) {
    const errBody = await resp.text().catch(() => '');
    throw new Error(`创建 AI 对话失败 (${resp.status})${errBody ? `: ${errBody.slice(0, 160)}` : ''}`);
  }

  const data = (await resp.json().catch(() => ({}))) as { conversation?: { id?: string } };
  return data.conversation?.id || '';
}

async function refreshMcpRootsIfSupported(): Promise<void> {
  try {
    const caps = server.server.getClientCapabilities();
    if (!caps?.roots) return;
    const res = await Promise.race([
      server.server.listRoots(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 600)),
    ]);
    if (!res || !Array.isArray(res.roots)) return;
    const nextPaths = res.roots
      .map((r) => fileUriToLocalPath(r.uri))
      .filter((p): p is string => Boolean(p));
    const prevKey = cachedMcpRootPaths.join('|');
    const nextKey = nextPaths.join('|');
    if (nextKey !== prevKey) {
      cachedMcpRootPaths = nextPaths;
      if (nextPaths.length > 0) {
        cachedMcpRootsUpdatedAt = Date.now();
      }
    }
  } catch {
    // ignore
  }
}

async function buildSnapshot(
  preferredPath?: string,
  opts?: { remember?: boolean; syncShared?: boolean; initialTab?: PanelTabMode; runnerPath?: string },
) {
  if (!preferredPath && !opts?.runnerPath) {
    await refreshMcpRootsIfSupported();
  }
  const { projects, activeProject } = getDiscoveredProjects(preferredPath, opts);
  const runnerPreferred = opts?.runnerPath || preferredPath;
  const runner = buildRunnerPanelState(runnerPreferred, { remember: opts?.remember });
  let initialTab: PanelTabMode | undefined = opts?.initialTab;
  if (!initialTab && preferredPath && !findUniAppRootSync(preferredPath) && findRunnableNodeRootSync(preferredPath)) {
    initialTab = 'runner';
  }
  const liveConflicts = activeProject ? await detectGitConflicts(activeProject.rootDir) : [];
  const diagnostics = lastDiagnostics.length > 0 ? lastDiagnostics : liveConflicts;
  const envStatus = activeProject ? await inspectProjectEnv(activeProject.rootDir, DATA_DIR) : null;
  const cfg = getSettings();
  const envHealth = buildEnvHealth(activeProject, liveConflicts, cfg);

  const lanIps = getLanIpv4Addresses();
  const lanUrl = buildLanUrl(h5Url, lanIps[0]);

  let sameVersionAsLast = false;
  let lastVersionProfile: BuildEnvProfile | null = null;
  let lastBuiltVersion: { versionName?: string; versionCode?: string } | null = null;
  if (activeProject) {
    if (envStatus?.hasEnvConfig) {
      if (envStatus.gitBranch === cfg.testBranch) lastVersionProfile = 'test';
      else if (envStatus.gitBranch === cfg.prodBranch) lastVersionProfile = 'prod';
    } else {
      lastVersionProfile = 'default';
    }
    if (lastVersionProfile) {
      const prev = getPrevWgtSizeInfo(activeProject.rootDir, lastVersionProfile);
      if (prev?.versionName && prev?.versionCode) {
        lastBuiltVersion = { versionName: prev.versionName, versionCode: prev.versionCode };
        sameVersionAsLast =
          prev.versionName === activeProject.manifest.versionName &&
          prev.versionCode === activeProject.manifest.versionCode;
      }
    }
  }

  const scopedWgtLastSuccess =
    wgtLastSuccess &&
    (!wgtLastSuccess.projectRootDir ||
      !activeProject ||
      path.resolve(wgtLastSuccess.projectRootDir) === path.resolve(activeProject.rootDir))
      ? wgtLastSuccess
      : null;

  const scopedMpOutDir =
    mpWeixinLastOutDir &&
    (!mpWeixinLastProjectDir ||
      !activeProject ||
      path.resolve(mpWeixinLastProjectDir) === path.resolve(activeProject.rootDir))
      ? mpWeixinLastOutDir
      : null;

  return {
    projects,
    activeProject: activeProject || null,
    envStatus,
    envHealth,
    h5: {
      status: h5Status,
      url: h5Url || null,
      lanUrl,
      lanIps,
      projectDir: h5ProjectDir || null,
      errorSummary: h5ErrorSummary || null,
    },
    wgt: {
      building: wgtBuilding,
      buildingEnv: wgtBuildingEnv,
      stage: wgtStage,
      startedAt: wgtStartedAt,
      avgDurationMs: getAvgWgtDurationMs(activeProject?.rootDir, wgtBuildingEnv || undefined),
      cancelRequested: wgtCancelRequested,
      lastCancelled: wgtLastCancelled,
      lastError: wgtLastError || null,
      lastSuccess: scopedWgtLastSuccess,
      recent: getRecentWgts(),
      sameVersionAsLast,
      lastVersionProfile,
      lastBuiltVersion,
    },
    mpWeixin: {
      building: mpWeixinBuilding,
      lastError: mpWeixinLastError || null,
      lastOutDir: scopedMpOutDir,
      lastBuiltAt: scopedMpOutDir ? mpWeixinLastBuiltAt || null : null,
      devtoolsInstalled: fs.existsSync(WECHAT_DEVTOOLS_CLI),
    },
    diagnostics,
    hostBridge: {
      canCreateConversation: canCreateAntigravityConversation(),
    },
    settings: cfg,
    logs: logLines.slice(-260).join('\n'),
    runner,
    initialTab,
  };
}

function buildRuntimePollSnapshot() {
  const lanIps = h5Status === 'running' ? getLanIpv4Addresses() : [];
  const lanUrl = buildLanUrl(h5Url, lanIps[0]);
  const pendingBackup = fs.existsSync(getBackupFilePath(DATA_DIR));

  return {
    h5: {
      status: h5Status,
      url: h5Url || null,
      lanUrl,
      lanIps,
      projectDir: h5ProjectDir || null,
      errorSummary: h5ErrorSummary || null,
    },
    wgt: {
      building: wgtBuilding,
      buildingEnv: wgtBuildingEnv,
      stage: wgtStage,
      startedAt: wgtStartedAt,
      cancelRequested: wgtCancelRequested,
      lastCancelled: wgtLastCancelled,
      lastError: wgtLastError || null,
      lastSuccess: wgtLastSuccess || null,
    },
    mpWeixin: {
      building: mpWeixinBuilding,
      lastError: mpWeixinLastError || null,
      lastOutDir: mpWeixinLastOutDir || null,
      lastBuiltAt: mpWeixinLastOutDir ? mpWeixinLastBuiltAt || null : null,
    },
    diagnostics: lastDiagnostics,
    pendingBackup,
    logs: logLines.slice(-260).join('\n'),
    runnerRunningCount: devRunner.getRunningCount(),
  };
}

// Crash-safe cleanup on exit
let cleanedUp = false;
function cleanupOnExit(): void {
  if (cleanedUp) return;
  cleanedUp = true;
  if (h5Proc) {
    const p = h5Proc;
    h5Proc = undefined;
    killGroup(p, false);
  }
  killGroup(wgtProc, false);
  killGroup(mpWeixinProc, false);
  devRunner.stopAllSync();
  let restoreBranch = true;
  try {
    restoreBranch = getSettings().restoreBranchAfterBuild;
  } catch {
    // default true
  }
  restoreConfigSyncOnExit(DATA_DIR, restoreBranch);
}

let shuttingDown = false;
function exitCleanly(): void {
  if (shuttingDown) return;
  shuttingDown = true;
  cleanupOnExit();
  void devRunner.stopAll(1000).finally(() => {
    process.exit(0);
  });
}

process.on('exit', cleanupOnExit);
process.on('SIGTERM', exitCleanly);
process.on('SIGINT', exitCleanly);
process.on('SIGHUP', exitCleanly);
process.stdin.on('end', exitCleanly);
process.stdin.on('close', exitCleanly);

const server = new McpServer(
  { name: 'wave-uniapp', version: '1.0.0' },
  { capabilities: { resources: {}, tools: {} } },
);

server.server.setNotificationHandler(RootsListChangedNotificationSchema, async () => {
  await refreshMcpRootsIfSupported();
});

server.registerResource(
  'Wave UniApp UI',
  APP_URI,
  {
    description: 'Wave UniApp 交互式控制面板（UniApp 构建与 WGT 打包 + 通用项目一键运行 DevRunner）',
    mimeType: 'text/html;profile=mcp-app',
    _meta: { ui: { prefersBorder: false } },
  },
  async () => {
    const html = fs.readFileSync(UI_HTML_PATH, 'utf8');
    return { contents: [{ uri: APP_URI, mimeType: 'text/html;profile=mcp-app', text: html }] };
  },
);

const PANE_META = {
  ui: { resourceUri: APP_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'Wave UniApp' },
      { type: 'global', title: 'Wave UniApp' },
    ],
  },
};
const INLINE_META = { ui: { resourceUri: APP_URI } };
const APP_ONLY_META = { ui: { visibility: ['app'] } };

server.registerTool(
  'open_uniapp_panel',
  {
    title: 'Wave UniApp',
    description:
      '打开 Wave UniApp 控制面板：包含「UniApp 构建」（H5 预览、局域网扫码、测试/正式 WGT 打包、微信小程序编译）与「项目运行」（不限 Git / 不限 uni-app，一键运行任意含 package.json 项目的 npm/pnpm/yarn 脚本）。',
    inputSchema: {
      projectPath: z.string().optional().describe('可选：uni-app 或任意含 package.json 的项目根目录绝对路径'),
      initialTab: z.enum(['uniapp', 'runner']).optional().describe('可选：打开后默认切换到的标签页（uniapp 或 runner）'),
      startDev: z.boolean().optional().describe('可选：打开面板后在「项目运行」页签立即一键启动开发服务'),
      devScript: z.string().optional().describe('可选：配合 startDev 指定要运行的 package.json 脚本名（默认自动识别 dev/serve/start）'),
    },
    _meta: PANE_META,
  },
  async ({ projectPath, initialTab, startDev, devScript }) => {
    const hasExplicit = Boolean(projectPath && projectPath.trim());
    const targetTab: PanelTabMode | undefined = startDev ? 'runner' : initialTab;
    const snap = await buildSnapshot(projectPath, {
      remember: true,
      syncShared: hasExplicit,
      initialTab: targetTab,
    });
    let devNotice = '';
    if (startDev && snap.runner?.activeProjectRoot) {
      try {
        const started = await devRunner.start(snap.runner.activeProjectRoot, devScript);
        snap.runner = buildRunnerPanelState(snap.runner.activeProjectRoot, { remember: false });
        devNotice = `，已启动 ${started.packageManager} run ${started.activeScript}`;
      } catch (err) {
        devNotice = `，启动服务失败：${err instanceof Error ? err.message : String(err)}`;
      }
    }
    const summary =
      snap.initialTab === 'runner'
        ? snap.runner?.dev
          ? `已打开 Wave UniApp（项目运行）：${snap.runner.dev.projectName}${devNotice}`
          : '已打开 Wave UniApp（项目运行，暂未检测到含 package.json 的项目）。'
        : snap.activeProject
          ? `已打开 Wave UniApp 面板：${snap.activeProject.displayName} (${snap.activeProject.modeLabel}，分支=${snap.envStatus?.gitBranch || '未知'})`
          : '已打开 Wave UniApp 面板（尚未选定 uni-app 工程）。';
    return { content: [{ type: 'text', text: summary }], structuredContent: snap };
  },
);

server.registerTool(
  'start_uniapp_h5',
  {
    title: '启动 uni-app H5 预览',
    description: '确保测试环境且 isWgt=false，免开 HBuilderX 编译并在浏览器预览 H5。',
    inputSchema: {
      projectPath: z.string().optional().describe('可选：uni-app 工程根目录绝对路径'),
      port: z
        .number()
        .int()
        .min(1024)
        .max(65535)
        .optional()
        .describe('可选：指定 H5 监听端口（1024-65535），省略则按设置自动分配'),
    },
    _meta: INLINE_META,
  },
  async ({ projectPath, port }) => {
    const { activeProject } = getDiscoveredProjects(projectPath);
    if (!activeProject) return { isError: true, content: [{ type: 'text', text: '未检测到 uni-app 工程。' }] };
    await startH5Internal(activeProject, port);
    const snap = await buildSnapshot(activeProject.rootDir);
    return {
      content: [{ type: 'text', text: snap.h5.errorSummary || `已启动 ${activeProject.displayName} 的测试环境 H5 预览。` }],
      structuredContent: snap,
    };
  },
);

server.registerTool(
  'stop_uniapp_h5',
  {
    title: '停止 uni-app H5 预览',
    description: '停止当前正在运行的 uni-app H5 本地开发服务器。',
    inputSchema: {},
  },
  async () => {
    const wasActive = Boolean(h5Proc || h5Status === 'running' || h5Status === 'starting');
    await stopH5Internal();
    return {
      content: [
        {
          type: 'text',
          text: wasActive ? '已停止 uni-app H5 预览服务。' : '当前没有运行中的 uni-app H5 预览服务。',
        },
      ],
    };
  },
);

server.registerTool(
  'get_uniapp_diagnostics',
  {
    title: '获取 uni-app 状态与编译诊断',
    description:
      '只读获取当前 uni-app 项目的 H5 / WGT / 微信小程序状态、编译报错与 Git 冲突诊断，以及最近约 40 行日志，用于排查并修复编译问题。',
    inputSchema: {
      projectPath: z.string().optional().describe('可选：uni-app 工程根目录绝对路径'),
    },
  },
  async ({ projectPath }) => {
    const snap = await buildSnapshot(projectPath);
    const recentLogs = logLines.slice(-40);
    const lines: string[] = [];

    if (snap.activeProject) {
      lines.push(
        `项目：${snap.activeProject.displayName} (${snap.activeProject.modeLabel})`,
        `路径：${snap.activeProject.rootDir}`,
        `版本：v${snap.activeProject.manifest.versionName} (${snap.activeProject.manifest.versionCode}) / appid=${snap.activeProject.manifest.appid}`,
      );
      if (snap.envStatus) {
        lines.push(
          `Git 分支：${snap.envStatus.gitBranch || '非 Git 仓库'}${snap.envStatus.gitDirtyCount > 0 ? `（${snap.envStatus.gitDirtyCount} 处未提交改动）` : ''}`,
        );
        if (snap.envStatus.hasEnvConfig) {
          lines.push(
            `环境配置：baseUrl=${snap.envStatus.currentBaseUrl || '未识别'}, isWgt=${String(snap.envStatus.currentIsWgt)}`,
          );
        }
      }
    } else {
      lines.push('项目：尚未检测到 uni-app 工程');
    }

    lines.push(
      `H5 状态：${snap.h5.status}${snap.h5.url ? ` (${snap.h5.url})` : ''}${snap.h5.errorSummary ? ` — ${snap.h5.errorSummary}` : ''}`,
    );
    lines.push(
      `WGT 状态：${
        snap.wgt.building
          ? `打包中 (${snap.wgt.stage})`
          : snap.wgt.lastError
            ? `失败 — ${snap.wgt.lastError}`
            : snap.wgt.lastSuccess
              ? `成功 — ${snap.wgt.lastSuccess.fileName} (${snap.wgt.lastSuccess.sizeLabel})`
              : '待命'
      }`,
    );
    lines.push(
      `微信小程序状态：${
        snap.mpWeixin.building
          ? '编译中'
          : snap.mpWeixin.lastError
            ? `失败 — ${snap.mpWeixin.lastError}`
            : snap.mpWeixin.lastOutDir
              ? `已就绪 (${snap.mpWeixin.lastOutDir})`
              : '未编译'
      }`,
    );

    if (snap.envHealth && !snap.envHealth.ok) {
      lines.push(
        '\n环境体检问题：',
        ...snap.envHealth.issues.map((i) => `- [${i.severity}] ${i.message}`),
      );
    }

    if (snap.diagnostics.length > 0) {
      lines.push(
        '\n编译诊断摘要：',
        ...snap.diagnostics.map(
          (d) => `- [${d.kind}] ${d.filePath || ''}${d.line ? `:${d.line}` : ''}${d.filePath ? ' — ' : ''}${d.summary}`,
        ),
      );
    } else {
      lines.push('\n编译诊断摘要：当前未检测到阻断编译的报错或 Git 冲突。');
    }

    if (recentLogs.length > 0) {
      lines.push(`\n最近 ${recentLogs.length} 行日志：\n\`\`\`\n${recentLogs.join('\n')}\n\`\`\``);
    } else {
      lines.push('\n最近日志：暂无构建日志。');
    }

    return {
      content: [{ type: 'text', text: lines.join('\n') }],
    };
  },
);

server.registerTool(
  'build_uniapp_wgt',
  {
    title: '打包 uni-app WGT',
    description: '打包 WGT 资源包（支持 envProfile: "test" / "prod" / "default"），自动校验产物并还原 config/index.js。',
    inputSchema: {
      projectPath: z.string().optional().describe('可选：uni-app 工程根目录绝对路径'),
      envProfile: z
        .enum(['default', 'test', 'prod'])
        .optional()
        .describe('打包环境：test（测试分支）/ prod（正式分支）/ default（当前分支通用模式）'),
      fileNameTemplate: z
        .string()
        .min(1)
        .optional()
        .describe('可选：覆盖 WGT 输出文件名模板，支持 ${appid} ${name} ${version} ${env} ${date}'),
    },
    _meta: INLINE_META,
  },
  async ({ projectPath, envProfile, fileNameTemplate }) => {
    const { activeProject } = getDiscoveredProjects(projectPath);
    if (!activeProject) return { isError: true, content: [{ type: 'text', text: '未检测到 uni-app 工程。' }] };
    const rec = await runWgtBuild(activeProject, envProfile || 'default', fileNameTemplate);
    const snap = await buildSnapshot(activeProject.rootDir);
    const warnSuffix = rec.healthWarnings && rec.healthWarnings.length > 0 ? `（提醒：${rec.healthWarnings.join('；')}）` : '';
    return {
      content: [{ type: 'text', text: `WGT 打包成功：${rec.filePath} (${rec.sizeLabel})，config/index.js 已自动还原。${warnSuffix}` }],
      structuredContent: snap,
    };
  },
);

server.registerTool(
  'app_get_state',
  {
    title: 'Get state',
    inputSchema: { projectPath: z.string().optional().describe('可选：uni-app 工程根目录路径') },
    _meta: APP_ONLY_META,
  },
  async ({ projectPath }) => {
    const snap = await buildSnapshot(projectPath, { remember: false });
    return { content: [{ type: 'text', text: 'ok' }], structuredContent: snap };
  },
);

server.registerTool(
  'app_get_active_project',
  { title: 'Get active linked uni-app project', inputSchema: {}, _meta: APP_ONLY_META },
  async () => {
    await refreshMcpRootsIfSupported();
    const { activeProject } = getDiscoveredProjects(undefined, { remember: false });
    return {
      content: [{ type: 'text', text: activeProject?.rootDir || '' }],
      structuredContent: { activeRoot: activeProject?.rootDir || null },
    };
  },
);

server.registerTool('app_poll_runtime', { title: 'Poll runtime state', inputSchema: {}, _meta: APP_ONLY_META }, async () => {
  const runtime = buildRuntimePollSnapshot();
  return { content: [{ type: 'text', text: 'ok' }], structuredContent: runtime };
});

server.registerTool(
  'app_select_project',
  {
    title: 'Select project',
    inputSchema: { projectPath: z.string().min(1).describe('uni-app 工程根目录路径') },
    _meta: APP_ONLY_META,
  },
  async ({ projectPath }) => {
    const resolved = path.resolve(projectPath.trim());
    if (!isUniAppDir(resolved)) return { isError: true, content: [{ type: 'text', text: `所选目录不是 uni-app 工程：${resolved}` }] };
    lastDiagnostics = [];
    wgtLastError = undefined;
    wgtLastCancelled = false;
    rememberPath(DATA_DIR, resolved, { syncShared: true });
    const snap = await buildSnapshot(resolved, { remember: false });
    return { content: [{ type: 'text', text: 'ok' }], structuredContent: snap };
  },
);

server.registerTool('app_pick_project', { title: 'Pick project', inputSchema: {}, _meta: APP_ONLY_META }, async () => {
  const picked = await pickMacFolder('请选择 uni-app 项目根目录');
  if (picked) {
    if (!isUniAppDir(picked)) return { isError: true, content: [{ type: 'text', text: `所选目录不是 uni-app 工程：${picked}` }] };
    lastDiagnostics = [];
    wgtLastError = undefined;
    wgtLastCancelled = false;
    rememberPath(DATA_DIR, picked, { syncShared: true });
  }
  const snap = await buildSnapshot(picked, { remember: false });
  return { content: [{ type: 'text', text: picked || 'cancelled' }], structuredContent: snap };
});

server.registerTool(
  'app_start_h5',
  {
    title: 'Start H5',
    inputSchema: {
      projectPath: z.string().optional().describe('可选：uni-app 工程根目录路径'),
      port: z.number().int().min(1024).max(65535).optional().describe('可选：H5 监听端口（1024-65535）'),
    },
    _meta: APP_ONLY_META,
  },
  async ({ projectPath, port }) => {
    const { activeProject } = getDiscoveredProjects(projectPath);
    if (!activeProject) return { isError: true, content: [{ type: 'text', text: '请先选择一个 uni-app 工程目录。' }] };
    await startH5Internal(activeProject, port);
    const snap = await buildSnapshot(activeProject.rootDir);
    return { content: [{ type: 'text', text: 'ok' }], structuredContent: snap };
  },
);

server.registerTool('app_stop_h5', { title: 'Stop H5', inputSchema: {}, _meta: APP_ONLY_META }, async () => {
  await stopH5Internal();
  const snap = await buildSnapshot();
  return { content: [{ type: 'text', text: 'stopped' }], structuredContent: snap };
});

server.registerTool(
  'app_build_wgt',
  {
    title: 'Start async WGT build',
    inputSchema: {
      projectPath: z.string().optional().describe('可选：uni-app 工程根目录路径'),
      envProfile: z.enum(['default', 'test', 'prod']).optional().describe('打包环境配置'),
    },
    _meta: APP_ONLY_META,
  },
  async ({ projectPath, envProfile }) => {
    const { activeProject } = getDiscoveredProjects(projectPath);
    if (!activeProject) return { isError: true, content: [{ type: 'text', text: '请先选择一个 uni-app 工程目录。' }] };
    if (wgtBuilding) return { content: [{ type: 'text', text: 'already_building' }], structuredContent: await buildSnapshot(activeProject.rootDir) };
    void runWgtBuild(activeProject, envProfile || 'default').catch(() => undefined);
    const snap = await buildSnapshot(activeProject.rootDir);
    return { content: [{ type: 'text', text: 'building' }], structuredContent: snap };
  },
);

server.registerTool(
  'app_cancel_wgt',
  {
    title: 'Cancel WGT build',
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => {
    const res = await cancelWgtBuild();
    const snap = await buildSnapshot();
    return { content: [{ type: 'text', text: res.message }], structuredContent: snap };
  },
);

server.registerTool(
  'app_bump_version',
  {
    title: 'Bump manifest version',
    inputSchema: {
      projectPath: z.string().optional().describe('可选：uni-app 工程根目录路径'),
      part: z.enum(['patch', 'minor']).default('patch').describe('递增位：patch (+0.0.1) 或 minor (+0.1.0)'),
    },
    _meta: APP_ONLY_META,
  },
  async ({ projectPath, part }) => {
    if (wgtBuilding) {
      return { isError: true, content: [{ type: 'text', text: '正在打包 WGT，请等待打包结束或取消后再修改版本号。' }] };
    }
    const { activeProject } = getDiscoveredProjects(projectPath);
    if (!activeProject) return { isError: true, content: [{ type: 'text', text: '请先选择一个 uni-app 工程目录。' }] };
    const bumped = bumpManifestVersion(activeProject.rootDir, part);
    pushLog(
      `[Wave UniApp] 已递增 manifest.json 版本号：v${bumped.prevVersionName} (${bumped.prevVersionCode}) → v${bumped.nextVersionName} (${bumped.nextVersionCode})`,
    );
    const snap = await buildSnapshot(activeProject.rootDir);
    return {
      content: [
        {
          type: 'text',
          text: `已递增版本号：v${bumped.prevVersionName} (${bumped.prevVersionCode}) → v${bumped.nextVersionName} (${bumped.nextVersionCode})`,
        },
      ],
      structuredContent: snap,
    };
  },
);

server.registerTool(
  'app_build_mp_weixin',
  {
    title: 'Build WeChat Mini Program',
    inputSchema: {
      projectPath: z.string().optional().describe('可选：uni-app 工程根目录路径'),
    },
    _meta: APP_ONLY_META,
  },
  async ({ projectPath }) => {
    if (wgtBuilding) {
      return { isError: true, content: [{ type: 'text', text: '正在打包 WGT，请等待结束或取消后再操作' }] };
    }
    const { activeProject } = getDiscoveredProjects(projectPath);
    if (!activeProject) return { isError: true, content: [{ type: 'text', text: '请先选择一个 uni-app 工程目录。' }] };
    if (mpWeixinBuilding) {
      return { content: [{ type: 'text', text: 'already_building' }], structuredContent: await buildSnapshot(activeProject.rootDir) };
    }
    void runMpWeixinBuild(activeProject).catch(() => undefined);
    const snap = await buildSnapshot(activeProject.rootDir);
    return { content: [{ type: 'text', text: 'building_mp_weixin' }], structuredContent: snap };
  },
);

server.registerTool(
  'app_open_mp_weixin',
  {
    title: 'Open WeChat DevTools',
    inputSchema: {
      outDir: z.string().optional().describe('可选：微信小程序编译产物目录路径'),
    },
    _meta: APP_ONLY_META,
  },
  async ({ outDir }) => {
    const target = outDir || mpWeixinLastOutDir;
    if (!target) {
      return { isError: true, content: [{ type: 'text', text: '尚未找到已编译的微信小程序产物目录，请先执行编译。' }] };
    }
    await openWechatDevTools(target);
    const snap = await buildSnapshot();
    return { content: [{ type: 'text', text: `已调用微信开发者工具打开：${target}` }], structuredContent: snap };
  },
);

server.registerTool('app_restore_backup', { title: 'Restore config backup', inputSchema: {}, _meta: APP_ONLY_META }, async () => {
  const cfg = getSettings();
  await restoreBackupSerialized(cfg.restoreBranchAfterBuild);
  const snap = await buildSnapshot();
  return { content: [{ type: 'text', text: 'restored' }], structuredContent: snap };
});

server.registerTool(
  'app_open_url',
  {
    title: 'Open URL',
    inputSchema: { url: z.string().min(1).describe('要在系统默认浏览器中打开的 URL') },
    _meta: APP_ONLY_META,
  },
  async ({ url }) => {
    await openExternalUrl(url);
    return { content: [{ type: 'text', text: 'opened' }] };
  },
);

server.registerTool(
  'app_reveal_file',
  {
    title: 'Reveal file',
    inputSchema: { filePath: z.string().min(1).describe('要在 Finder 中定位的文件或目录路径') },
    _meta: APP_ONLY_META,
  },
  async ({ filePath }) => {
    await revealInFinder(filePath);
    return { content: [{ type: 'text', text: 'revealed' }] };
  },
);

server.registerTool(
  'app_copy_text',
  {
    title: 'Copy text to system clipboard',
    inputSchema: { text: z.string().describe('要复制到系统剪贴板的文本') },
    _meta: APP_ONLY_META,
  },
  async ({ text }) => {
    try {
      await copyTextToSystemClipboard(text);
      return { content: [{ type: 'text', text: 'copied' }] };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { isError: true, content: [{ type: 'text', text: msg }] };
    }
  },
);

server.registerTool(
  'app_create_ai_fix_conversation',
  {
    title: 'Create AI fix conversation',
    inputSchema: {
      prompt: z.string().min(1).describe('发送给 AI 的编译报错修复提示词'),
      title: z.string().optional().describe('可选：新建对话标题'),
    },
    _meta: APP_ONLY_META,
  },
  async ({ prompt, title }) => {
    try {
      const conversationId = await createAntigravityConversation(prompt, title);
      return {
        content: [{ type: 'text', text: conversationId ? `created:${conversationId}` : 'created' }],
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { isError: true, content: [{ type: 'text', text: msg }] };
    }
  },
);

server.registerTool(
  'app_rename_wgt',
  {
    title: 'Rename WGT file',
    inputSchema: {
      filePath: z.string().min(1).describe('原 .wgt 文件绝对路径'),
      newFileName: z.string().min(1).describe('新的 .wgt 文件名（不含路径分隔符）'),
    },
    _meta: APP_ONLY_META,
  },
  async ({ filePath, newFileName }) => {
    const rec = renameWgtFile(filePath, newFileName);
    const snap = await buildSnapshot();
    return { content: [{ type: 'text', text: `已重命名为 ${rec.fileName}` }], structuredContent: snap };
  },
);

server.registerTool(
  'app_update_settings',
  {
    title: 'Update settings',
    inputSchema: {
      hbxPluginsPath: z.string().optional().describe('HBuilderX plugins 目录绝对路径'),
      h5Port: z
        .union([z.literal(0), z.number().int().min(1024).max(65535)])
        .optional()
        .describe('H5 预览端口：0 表示自动分配，或 1024-65535'),
      autoOpenBrowser: z.boolean().optional().describe('H5 就绪后是否自动打开默认浏览器'),
      wgtOutputDir: z.string().optional().describe('WGT 产物输出目录（相对或绝对路径）'),
      wgtFileNameTemplate: z
        .string()
        .optional()
        .describe('WGT 输出文件名模板，支持 ${appid} ${name} ${version} ${env} ${date}'),
      autoRevealFinder: z.boolean().optional().describe('WGT 打包完成后是否在 Finder 中定位'),
      testBranch: z.string().optional().describe('测试环境打包分支名'),
      prodBranch: z.string().optional().describe('正式环境打包分支名'),
      testBaseUrl: z.string().optional().describe('测试环境接口 baseUrl'),
      prodBaseUrl: z.string().optional().describe('正式环境接口 baseUrl'),
      restoreBranchAfterBuild: z.boolean().optional().describe('打包还原配置后是否自动切回原分支'),
    },
    _meta: APP_ONLY_META,
  },
  async (patch) => {
    updateSettings(patch);
    const snap = await buildSnapshot();
    return { content: [{ type: 'text', text: 'saved' }], structuredContent: snap };
  },
);

server.registerTool('app_clear_logs', { title: 'Clear logs', inputSchema: {}, _meta: APP_ONLY_META }, async () => {
  logLines.length = 0;
  lastDiagnostics = [];
  const snap = await buildSnapshot();
  return { content: [{ type: 'text', text: 'cleared' }], structuredContent: snap };
});

server.registerTool(
  'app_runner_state',
  {
    title: 'Get project runner state',
    inputSchema: { projectPath: z.string().optional().describe('可选：含 package.json 的项目根目录路径') },
    _meta: APP_ONLY_META,
  },
  async ({ projectPath }) => {
    if (!projectPath) {
      await refreshMcpRootsIfSupported();
    }
    const runner = buildRunnerPanelState(projectPath, { remember: false });
    return { content: [{ type: 'text', text: 'ok' }], structuredContent: { runner } };
  },
);

server.registerTool(
  'app_runner_select',
  {
    title: 'Select runner project',
    inputSchema: { projectPath: z.string().min(1).describe('含 package.json 的项目根目录路径') },
    _meta: APP_ONLY_META,
  },
  async ({ projectPath }) => {
    const resolved = path.resolve(projectPath.trim());
    if (!isRunnableNodeDir(resolved)) {
      return { isError: true, content: [{ type: 'text', text: `所选目录未找到 package.json：${resolved}` }] };
    }
    rememberRunnerPath(resolved);
    const runner = buildRunnerPanelState(resolved, { remember: false });
    return { content: [{ type: 'text', text: 'ok' }], structuredContent: { runner } };
  },
);

server.registerTool(
  'app_runner_pick',
  {
    title: 'Pick runner project folder',
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => {
    const picked = await pickMacFolder('请选择包含 package.json 的项目目录（不限 Git / uni-app）');
    if (picked) {
      const resolved = path.resolve(picked);
      if (!isRunnableNodeDir(resolved)) {
        return { isError: true, content: [{ type: 'text', text: `所选目录未找到 package.json：${resolved}` }] };
      }
      rememberRunnerPath(resolved);
      const runner = buildRunnerPanelState(resolved, { remember: false });
      return { content: [{ type: 'text', text: resolved }], structuredContent: { runner } };
    }
    const runner = buildRunnerPanelState(undefined, { remember: false });
    return { content: [{ type: 'text', text: 'cancelled' }], structuredContent: { runner } };
  },
);

server.registerTool(
  'app_runner_start',
  {
    title: 'Start project dev script',
    inputSchema: {
      projectPath: z.string().min(1).describe('含 package.json 的项目根目录路径'),
      script: z.string().optional().describe('可选：要执行的 package.json 脚本名称'),
      autoOpenBrowser: z.boolean().optional().describe('可选：就绪后是否自动在浏览器打开'),
    },
    _meta: APP_ONLY_META,
  },
  async ({ projectPath, script, autoOpenBrowser }) => {
    try {
      const resolved = path.resolve(projectPath.trim());
      rememberRunnerPath(resolved);
      const dev = await devRunner.start(resolved, script, autoOpenBrowser);
      const runner = buildRunnerPanelState(resolved, { remember: false });
      const notice = `已启动 ${dev.packageManager} run ${dev.activeScript}`;
      return { content: [{ type: 'text', text: notice }], structuredContent: { runner, notice } };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { isError: true, content: [{ type: 'text', text: msg }] };
    }
  },
);

server.registerTool(
  'app_runner_stop',
  {
    title: 'Stop project dev script',
    inputSchema: {
      projectPath: z.string().min(1).describe('要停止的项目根目录路径'),
      activeProjectPath: z.string().optional().describe('可选：当前面板选中的项目路径，用于保持当前视图聚焦'),
    },
    _meta: APP_ONLY_META,
  },
  async ({ projectPath, activeProjectPath }) => {
    const resolvedTarget = path.resolve(projectPath.trim());
    const stopped = await devRunner.stop(resolvedTarget);
    const viewRoot = activeProjectPath?.trim() ? path.resolve(activeProjectPath.trim()) : resolvedTarget;
    const runner = buildRunnerPanelState(viewRoot, { remember: false });
    const notice = `已停止 ${stopped.projectName} (${stopped.packageManager} run ${stopped.activeScript})`;
    return { content: [{ type: 'text', text: notice }], structuredContent: { runner, notice } };
  },
);

server.registerTool(
  'app_runner_clear_logs',
  {
    title: 'Clear project runner logs',
    inputSchema: { projectPath: z.string().min(1) },
    _meta: APP_ONLY_META,
  },
  async ({ projectPath }) => {
    const resolved = path.resolve(projectPath.trim());
    devRunner.clearLogs(resolved);
    const runner = buildRunnerPanelState(resolved, { remember: false });
    return { content: [{ type: 'text', text: 'cleared' }], structuredContent: { runner } };
  },
);

server.registerTool(
  'app_runner_prefs',
  {
    title: 'Update project runner preferences',
    inputSchema: {
      projectPath: z.string().min(1),
      autoOpenBrowser: z.boolean().optional(),
      script: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ projectPath, autoOpenBrowser, script }) => {
    const resolved = path.resolve(projectPath.trim());
    devRunner.savePrefs({
      autoOpenBrowser,
      projectScript: script ? { projectRoot: resolved, script } : undefined,
    });
    const runner = buildRunnerPanelState(resolved, { remember: false });
    return { content: [{ type: 'text', text: 'saved' }], structuredContent: { runner } };
  },
);

async function main() {
  // Recover any stale backup left by an unexpected process kill
  const cfg = getSettings();
  await restoreBackupSerialized(cfg.restoreBranchAfterBuild);
  const transport = new StdioServerTransport();
  transport.onclose = exitCleanly;
  await server.connect(transport);
}

main().catch((err) => {
  console.error('[wave-uniapp] fatal:', err);
  process.exit(1);
});
