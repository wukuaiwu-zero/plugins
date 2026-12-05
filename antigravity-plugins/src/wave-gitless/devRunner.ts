import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawn, ChildProcess } from 'child_process';
import { loadState, saveState, openExternalUrl } from '../shared/workspace';

export type DevStatus = 'stopped' | 'starting' | 'running' | 'error';

export interface PackageScriptsInfo {
  hasPackageJson: boolean;
  scripts: string[];
  scriptMap: Record<string, string>;
  defaultScript: string | null;
}

export interface DevRunnerSnapshot {
  repoRoot: string;
  hasPackageJson: boolean;
  scripts: string[];
  defaultScript: string | null;
  activeScript: string;
  status: DevStatus;
  url: string | null;
  pid: number | null;
  startedAt: number | null;
  exitCode: number | null;
  errorSummary: string | null;
  autoOpenBrowser: boolean;
  logs: string;
  lastOutputLine: string | null;
  lastUpdatedAt: number | null;
  runningOtherRepos: Array<{ repoRoot: string; repoName: string; script: string; url: string | null }>;
}

interface DevRunnerEntry {
  repoRoot: string;
  proc?: ChildProcess;
  script: string;
  status: DevStatus;
  url?: string;
  hasLocalUrl: boolean;
  pid?: number;
  startedAt?: number;
  lastUpdatedAt?: number;
  lastOutputLine?: string;
  exitCode?: number | null;
  errorSummary?: string;
  manualStop: boolean;
  browserOpened: boolean;
  logs: string[];
  cleanupStreams?: () => void;
}

// eslint-disable-next-line no-control-regex
const ANSI_REGEX = /\u001b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\u0007\u001b]*(?:\u0007|\u001b\\))/g;
const LOCAL_URL_REGEX = /https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d+(?:\/[^\s"'<>)]*)?/gi;
const ANY_HOST_URL_REGEX = /https?:\/\/(?:\d{1,3}(?:\.\d{1,3}){3}):\d+(?:\/[^\s"'<>)]*)?/gi;

export function stripAnsi(s: string): string {
  return s.replace(ANSI_REGEX, '');
}

function normalizeUrl(raw: string): string {
  return raw
    .replace(/[.,;:'")\]}]+$/, '')
    .replace(/^(https?:\/\/)0\.0\.0\.0(?=:)/i, '$1localhost');
}

function extractDevUrlFromLine(line: string, alreadyHasLocalUrl: boolean): { url: string; isLocal: boolean } | null {
  const isBannerLine = /(?:local\s*:|running at|listening|started server|ready in|dev server|➜)/i.test(line);
  const localMatches = line.match(LOCAL_URL_REGEX);
  if (localMatches && localMatches.length > 0) {
    if (!alreadyHasLocalUrl || isBannerLine) {
      return { url: normalizeUrl(localMatches[0]), isLocal: true };
    }
  }
  if (!alreadyHasLocalUrl && /(?:network\s*:|running at|listening|server|ready|➜)/i.test(line)) {
    const ipMatches = line.match(ANY_HOST_URL_REGEX);
    if (ipMatches && ipMatches.length > 0) {
      return { url: normalizeUrl(ipMatches[0]), isLocal: false };
    }
  }
  return null;
}

const pkgScriptsCache = new Map<string, { exists: boolean; mtimeMs: number; info: PackageScriptsInfo }>();

export function readPackageScripts(repoRoot: string): PackageScriptsInfo {
  const resolved = path.resolve(repoRoot);
  const pkgPath = path.join(resolved, 'package.json');
  const cacheKey = `${resolved}\0${pkgPath}`;
  let stat: fs.Stats | null = null;
  try {
    stat = fs.statSync(pkgPath);
  } catch {
    stat = null;
  }

  const cached = pkgScriptsCache.get(cacheKey);
  if (!stat || !stat.isFile()) {
    if (cached && !cached.exists) return cached.info;
    const emptyInfo: PackageScriptsInfo = { hasPackageJson: false, scripts: [], scriptMap: {}, defaultScript: null };
    pkgScriptsCache.set(cacheKey, { exists: false, mtimeMs: 0, info: emptyInfo });
    return emptyInfo;
  }

  if (cached && cached.exists && cached.mtimeMs === stat.mtimeMs) {
    return cached.info;
  }

  try {
    const raw = JSON.parse(fs.readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, unknown> };
    const scriptMap: Record<string, string> = {};
    if (raw.scripts && typeof raw.scripts === 'object') {
      for (const [k, v] of Object.entries(raw.scripts)) {
        if (typeof v === 'string' && v.trim()) {
          scriptMap[k] = v.trim();
        }
      }
    }
    const preferred = ['dev', 'serve', 'dev:h5', 'start'];
    const allKeys = Object.keys(scriptMap);
    const defaultScript = preferred.find((k) => k in scriptMap) || null;
    const devPrefixed = allKeys.filter((k) => !preferred.includes(k) && /^dev[:_-]/i.test(k));
    const rest = allKeys.filter((k) => !preferred.includes(k) && !devPrefixed.includes(k));
    const ordered = [...preferred.filter((k) => k in scriptMap), ...devPrefixed, ...rest];
    const info: PackageScriptsInfo = {
      hasPackageJson: true,
      scripts: ordered,
      scriptMap,
      defaultScript,
    };
    pkgScriptsCache.set(cacheKey, { exists: true, mtimeMs: stat.mtimeMs, info });
    return info;
  } catch {
    const fallback: PackageScriptsInfo = { hasPackageJson: true, scripts: [], scriptMap: {}, defaultScript: null };
    pkgScriptsCache.set(cacheKey, { exists: true, mtimeMs: stat.mtimeMs, info: fallback });
    return fallback;
  }
}

function isExecutableFile(p: string): boolean {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function resolveNpmRuntime(repoRoot: string): { npmBin: string; env: NodeJS.ProcessEnv } {
  const dirs: string[] = [];
  const addDir = (d?: string) => {
    if (!d) return;
    const trimmed = d.trim();
    if (!trimmed || dirs.includes(trimmed)) return;
    if (fs.existsSync(trimmed)) dirs.push(trimmed);
  };

  for (const seg of (process.env.PATH || '').split(path.delimiter)) {
    addDir(seg);
  }
  addDir(path.dirname(process.execPath));
  try {
    addDir(path.dirname(fs.realpathSync(process.execPath)));
  } catch {
    // ignore
  }
  const home = os.homedir();
  addDir(path.join(home, '.local', 'bin'));
  const nvmDir = path.join(home, '.nvm', 'versions', 'node');
  if (fs.existsSync(nvmDir)) {
    try {
      const versions = fs
        .readdirSync(nvmDir)
        .filter((v) => !v.startsWith('.'))
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
      for (const v of versions) {
        addDir(path.join(nvmDir, v, 'bin'));
      }
    } catch {
      // ignore
    }
  }
  addDir('/opt/homebrew/bin');
  addDir('/usr/local/bin');
  addDir('/usr/bin');
  addDir('/bin');

  const npmName = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  let npmBin = npmName;
  for (const d of dirs) {
    const candidate = path.join(d, npmName);
    if (isExecutableFile(candidate)) {
      npmBin = candidate;
      break;
    }
  }

  const npmDir = npmBin !== npmName ? path.dirname(npmBin) : undefined;
  const finalDirs = [
    ...(npmDir ? [npmDir] : []),
    ...dirs.filter((d) => d !== npmDir),
    path.join(repoRoot, 'node_modules', '.bin'),
  ];

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    PATH: finalDirs.join(path.delimiter),
    FORCE_COLOR: '0',
    NO_COLOR: '1',
  };

  return { npmBin, env };
}

const MAX_LOG_LINE_LEN = 2000;

function pushDevLogLine(entry: DevRunnerEntry, rawLine: string): void {
  const segments = rawLine.split('\r');
  let line = segments[segments.length - 1];
  if (line.length > MAX_LOG_LINE_LEN) {
    line = `${line.slice(0, MAX_LOG_LINE_LEN)}... [truncated]`;
  }
  if (line.length === 0 && entry.logs[entry.logs.length - 1] === '') return;
  entry.logs.push(line);
  while (entry.logs.length > 320) {
    entry.logs.shift();
  }
}

function pushDevLog(entry: DevRunnerEntry, text: string): void {
  const clean = stripAnsi(text);
  for (const rawLine of clean.split('\n')) {
    pushDevLogLine(entry, rawLine);
  }
}

function extractDevErrorSummary(logs: string[]): string | undefined {
  const tail = logs.slice(-80).join('\n');
  if (/EADDRINUSE|address already in use|Port \d+ is already in use/i.test(tail)) {
    const m = tail.match(/(?:Port\s+(\d+)|:(\d+))/i);
    const port = m?.[1] || m?.[2];
    return port ? `端口 ${port} 已被占用，请先关闭占用进程或更换端口` : '开发服务端口已被占用 (EADDRINUSE)';
  }
  if (/Cannot find module|MODULE_NOT_FOUND|command not found|not recognized/i.test(tail)) {
    const line = logs
      .slice(-40)
      .find((l) => /Cannot find module|MODULE_NOT_FOUND|command not found/i.test(l));
    return line ? `缺少依赖或命令：${line.trim().slice(0, 120)}` : '缺少依赖或命令，请检查是否已安装 node_modules';
  }
  if (/ERR_OSSL_EVP_UNSUPPORTED/i.test(tail)) {
    return 'Node OpenSSL 兼容错误 (ERR_OSSL_EVP_UNSUPPORTED)，老项目可能需要 NODE_OPTIONS=--openssl-legacy-provider';
  }
  if (/Failed to compile|Build failed with errors|SyntaxError|TypeError|ReferenceError|ERROR\s+/i.test(tail)) {
    const line = logs
      .slice(-50)
      .find((l) => /(?:Failed to compile|Build failed|SyntaxError|Error:|ERROR\s+)/i.test(l));
    if (line) return line.trim().slice(0, 140);
  }
  return undefined;
}

function killProcessGroup(proc: ChildProcess | undefined, signal: NodeJS.Signals = 'SIGTERM'): void {
  if (!proc || !proc.pid) return;
  try {
    process.kill(-proc.pid, signal);
  } catch {
    try {
      proc.kill(signal);
    } catch {
      // ignore already-exited
    }
  }
}

function isProcAlive(proc: ChildProcess | undefined): boolean {
  return Boolean(proc && proc.exitCode === null && proc.signalCode === null && !proc.killed);
}

export class DevRunnerManager {
  private readonly runners = new Map<string, DevRunnerEntry>();
  private readonly repoLocks = new Map<string, Promise<unknown>>();
  private cachedPrefs: { autoOpenBrowser: boolean; lastScripts: Record<string, string> } | null = null;

  constructor(private readonly dataDir: string) {}

  private async withRepoLock<T>(resolvedRepo: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.repoLocks.get(resolvedRepo) || Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((r) => {
      release = r;
    });
    const chain = prev.then(() => next);
    this.repoLocks.set(resolvedRepo, chain);
    await prev;
    try {
      return await fn();
    } finally {
      release();
      if (this.repoLocks.get(resolvedRepo) === chain) {
        this.repoLocks.delete(resolvedRepo);
      }
    }
  }

  getPrefs(): { autoOpenBrowser: boolean; lastScripts: Record<string, string> } {
    if (this.cachedPrefs) return this.cachedPrefs;
    const st = loadState(this.dataDir);
    const raw = (st.extra?.devPrefs || {}) as { autoOpenBrowser?: boolean; lastScripts?: Record<string, string> };
    this.cachedPrefs = {
      autoOpenBrowser: Boolean(raw.autoOpenBrowser),
      lastScripts: raw.lastScripts && typeof raw.lastScripts === 'object' ? { ...raw.lastScripts } : {},
    };
    return this.cachedPrefs;
  }

  savePrefs(patch: { autoOpenBrowser?: boolean; repoScript?: { repoRoot: string; script: string } }): void {
    const st = loadState(this.dataDir);
    const cur = this.getPrefs();
    const next = {
      autoOpenBrowser: patch.autoOpenBrowser !== undefined ? patch.autoOpenBrowser : cur.autoOpenBrowser,
      lastScripts: patch.repoScript
        ? { ...cur.lastScripts, [patch.repoScript.repoRoot]: patch.repoScript.script }
        : { ...cur.lastScripts },
    };
    this.cachedPrefs = next;
    st.extra = { ...(st.extra || {}), devPrefs: next };
    saveState(this.dataDir, st);
  }

  buildSnapshot(repoRoot: string): DevRunnerSnapshot {
    const resolved = path.resolve(repoRoot);
    const pkg = readPackageScripts(resolved);
    const prefs = this.getPrefs();
    const entry = this.runners.get(resolved);
    const savedScript = prefs.lastScripts[resolved];
    const preferredScript =
      (entry?.script && pkg.scripts.includes(entry.script) ? entry.script : null) ||
      (savedScript && pkg.scripts.includes(savedScript) ? savedScript : null) ||
      pkg.defaultScript ||
      pkg.scripts[0] ||
      'dev';

    const runningOtherRepos: DevRunnerSnapshot['runningOtherRepos'] = [];
    for (const [otherRoot, otherEntry] of this.runners.entries()) {
      if (otherRoot !== resolved && (otherEntry.status === 'running' || otherEntry.status === 'starting')) {
        runningOtherRepos.push({
          repoRoot: otherRoot,
          repoName: path.basename(otherRoot),
          script: otherEntry.script,
          url: otherEntry.url || null,
        });
      }
    }

    return {
      repoRoot: resolved,
      hasPackageJson: pkg.hasPackageJson,
      scripts: pkg.scripts,
      defaultScript: pkg.defaultScript,
      activeScript: preferredScript,
      status: entry?.status || 'stopped',
      url: entry?.url || null,
      pid: entry?.pid ?? null,
      startedAt: entry?.startedAt ?? null,
      exitCode: entry?.exitCode ?? null,
      errorSummary: entry?.errorSummary || null,
      autoOpenBrowser: prefs.autoOpenBrowser,
      logs: entry ? entry.logs.slice(-240).join('\n') : '',
      lastOutputLine: entry?.lastOutputLine || null,
      lastUpdatedAt: entry?.lastUpdatedAt ?? null,
      runningOtherRepos,
    };
  }

  private async stopInternal(resolved: string, quiet = false): Promise<DevRunnerSnapshot> {
    const entry = this.runners.get(resolved);
    if (entry && entry.proc) {
      const proc = entry.proc;
      entry.manualStop = true;
      entry.proc = undefined;
      entry.cleanupStreams?.();
      entry.cleanupStreams = undefined;
      if (!quiet) {
        pushDevLog(entry, `[Wave GitLess] 正在停止 npm run ${entry.script} (PID ${proc.pid ?? '?'})…`);
      }
      killProcessGroup(proc, 'SIGTERM');

      if (isProcAlive(proc)) {
        await new Promise<void>((resolve) => {
          let settled = false;
          const done = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve();
          };
          proc.once('exit', done);
          const timer = setTimeout(() => {
            killProcessGroup(proc, 'SIGKILL');
            done();
          }, 2200);
        });
      }
      if (!quiet) {
        pushDevLog(entry, `[Wave GitLess] 已停止 npm run ${entry.script}。`);
      }
      entry.status = 'stopped';
      entry.url = undefined;
      entry.hasLocalUrl = false;
      entry.pid = undefined;
      entry.errorSummary = undefined;
    } else if (entry) {
      entry.cleanupStreams?.();
      entry.cleanupStreams = undefined;
      entry.status = 'stopped';
      entry.url = undefined;
      entry.hasLocalUrl = false;
      entry.pid = undefined;
    }
    return this.buildSnapshot(resolved);
  }

  async stop(repoRoot: string, quiet = false): Promise<DevRunnerSnapshot> {
    const resolved = path.resolve(repoRoot);
    return this.withRepoLock(resolved, () => this.stopInternal(resolved, quiet));
  }

  stopAllSync(): void {
    for (const entry of this.runners.values()) {
      entry.cleanupStreams?.();
      entry.cleanupStreams = undefined;
      if (entry.proc) {
        const proc = entry.proc;
        entry.manualStop = true;
        entry.proc = undefined;
        killProcessGroup(proc, 'SIGTERM');
        if (isProcAlive(proc)) {
          const t = setTimeout(() => {
            if (isProcAlive(proc)) {
              killProcessGroup(proc, 'SIGKILL');
            }
          }, 1200);
          t.unref?.();
        }
      }
    }
  }

  async stopAll(timeoutMs = 1500): Promise<void> {
    const aliveProcs: ChildProcess[] = [];
    for (const entry of this.runners.values()) {
      entry.cleanupStreams?.();
      entry.cleanupStreams = undefined;
      if (entry.proc) {
        const proc = entry.proc;
        entry.manualStop = true;
        entry.proc = undefined;
        killProcessGroup(proc, 'SIGTERM');
        if (isProcAlive(proc)) {
          aliveProcs.push(proc);
        }
      }
    }
    if (aliveProcs.length === 0) return;

    await Promise.all(
      aliveProcs.map(
        (proc) =>
          new Promise<void>((resolve) => {
            let settled = false;
            const done = () => {
              if (settled) return;
              settled = true;
              clearTimeout(timer);
              resolve();
            };
            proc.once('exit', done);
            const timer = setTimeout(() => {
              if (isProcAlive(proc)) {
                killProcessGroup(proc, 'SIGKILL');
              }
              done();
            }, timeoutMs);
          }),
      ),
    );
  }

  clearLogs(repoRoot: string): DevRunnerSnapshot {
    const resolved = path.resolve(repoRoot);
    const entry = this.runners.get(resolved);
    if (entry) {
      entry.logs.length = 0;
      entry.lastOutputLine = undefined;
      if (entry.status === 'error' && !entry.proc) {
        entry.errorSummary = undefined;
      }
    }
    return this.buildSnapshot(resolved);
  }

  async start(
    repoRoot: string,
    requestedScript?: string,
    autoOpenOverride?: boolean,
  ): Promise<DevRunnerSnapshot> {
    const resolved = path.resolve(repoRoot);
    return this.withRepoLock(resolved, async () => {
      if (!fs.existsSync(resolved)) {
        throw new Error(`仓库目录不存在：${resolved}`);
      }
      const pkg = readPackageScripts(resolved);
      if (!pkg.hasPackageJson) {
        throw new Error('当前仓库根目录未找到 package.json，无法运行 npm run dev');
      }
      const prefs = this.getPrefs();
      if (autoOpenOverride !== undefined) {
        this.savePrefs({ autoOpenBrowser: autoOpenOverride });
      }

      let script = requestedScript?.trim() || '';
      if (script) {
        if (!pkg.scripts.includes(script)) {
          throw new Error(`package.json 中不存在脚本 "${script}"`);
        }
        this.savePrefs({ repoScript: { repoRoot: resolved, script } });
      } else {
        const saved = prefs.lastScripts[resolved];
        script = (saved && pkg.scripts.includes(saved) ? saved : '') || pkg.defaultScript || '';
        if (!script) {
          throw new Error('package.json 中未检测到 dev / serve / start 脚本，请在下方下拉框选择要运行的脚本');
        }
      }

      await this.stopInternal(resolved, true);

      if (this.runners.size >= 8) {
        for (const [k, v] of this.runners.entries()) {
          if (k !== resolved && v.status === 'stopped') {
            this.runners.delete(k);
          }
        }
      }

      const entry: DevRunnerEntry = {
        repoRoot: resolved,
        script,
        status: 'starting',
        hasLocalUrl: false,
        startedAt: Date.now(),
        exitCode: null,
        manualStop: false,
        browserOpened: false,
        logs: [],
      };
      this.runners.set(resolved, entry);

      const { npmBin, env } = resolveNpmRuntime(resolved);
      pushDevLog(entry, `[Wave GitLess] 启动开发服务：npm run ${script}`);
      pushDevLog(entry, `[Wave GitLess] 仓库目录：${resolved}`);
      pushDevLog(entry, `[Wave GitLess] 对应命令：${pkg.scriptMap[script]}`);
      if (!fs.existsSync(path.join(resolved, 'node_modules'))) {
        pushDevLog(entry, '[Wave GitLess] 提示：当前目录未检测到 node_modules，如启动报错请先安装依赖。');
      }
      pushDevLog(entry, '--------------------------------------------------');

      const child = spawn(npmBin, ['run', script], {
        cwd: resolved,
        env,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      entry.proc = child;
      entry.pid = child.pid;

      const inspectLine = (line: string) => {
        const trimmed = line.trim();
        if (!trimmed) return;
        if (!trimmed.startsWith('[Wave GitLess]')) {
          entry.lastOutputLine = trimmed.slice(0, 180);
          entry.lastUpdatedAt = Date.now();
        }
        const found = extractDevUrlFromLine(trimmed, entry.hasLocalUrl);
        if (found) {
          entry.url = found.url;
          if (found.isLocal) entry.hasLocalUrl = true;
          entry.status = 'running';
          entry.errorSummary = undefined;
          if (!entry.browserOpened && this.getPrefs().autoOpenBrowser) {
            entry.browserOpened = true;
            void openExternalUrl(found.url).catch(() => undefined);
          }
          return;
        }
        if (
          /(?:ready in \d+|compiled successfully|DONE\s+Compiled|App running at|listening (?:on|at)|server (?:running|started)|started server|watching for file changes|built in \d+|启动成功|服务已启动)/i.test(
            trimmed,
          )
        ) {
          entry.status = 'running';
          entry.errorSummary = undefined;
          return;
        }
        if (
          /(?:Failed to compile|Build failed with errors|ERROR\s+Failed|EADDRINUSE|address already in use|Port \d+ is already in use|ERR_OSSL_EVP_UNSUPPORTED)/i.test(
            trimmed,
          )
        ) {
          entry.status = 'error';
          entry.errorSummary = extractDevErrorSummary(entry.logs) || trimmed.slice(0, 140);
        }
      };

      const streamControllers: Array<{ flush: () => void; cancel: () => void }> = [];

      const makeStreamHandler = () => {
        let partial = '';
        let flushTimer: ReturnType<typeof setTimeout> | null = null;

        const cancel = () => {
          if (flushTimer) {
            clearTimeout(flushTimer);
            flushTimer = null;
          }
        };

        const flush = () => {
          cancel();
          if (!partial) return;
          const p = partial;
          partial = '';
          pushDevLogLine(entry, p);
          inspectLine(p);
        };

        streamControllers.push({ flush, cancel });

        return (buf: Buffer) => {
          if (entry.proc !== child) return;
          cancel();
          const clean = stripAnsi(buf.toString('utf8'));
          const combined = partial + clean;
          const lines = combined.split(/\r?\n/);
          partial = lines.pop() || '';
          for (const l of lines) {
            pushDevLogLine(entry, l);
            inspectLine(l);
          }
          if (partial) {
            if (partial.length > MAX_LOG_LINE_LEN * 2) {
              flush();
            } else {
              flushTimer = setTimeout(() => {
                flushTimer = null;
                if (entry.proc !== child) return;
                flush();
              }, 150);
              flushTimer.unref?.();
            }
          }
        };
      };

      entry.cleanupStreams = () => {
        for (const ctrl of streamControllers) ctrl.cancel();
      };

      const flushAllStreams = () => {
        for (const ctrl of streamControllers) ctrl.flush();
      };

      child.stdout?.on('data', makeStreamHandler());
      child.stderr?.on('data', makeStreamHandler());

      child.on('error', (err) => {
        if (entry.proc !== child) return;
        entry.cleanupStreams?.();
        entry.cleanupStreams = undefined;
        pushDevLog(entry, `[Wave GitLess] 启动失败：${err.message}`);
        entry.proc = undefined;
        entry.pid = undefined;
        entry.status = 'error';
        entry.errorSummary = `无法启动 npm：${err.message}`;
        entry.url = undefined;
        entry.hasLocalUrl = false;
      });

      child.on('exit', (code, signal) => {
        if (entry.proc !== child) return;
        flushAllStreams();
        entry.cleanupStreams = undefined;
        entry.proc = undefined;
        entry.pid = undefined;
        entry.exitCode = code;
        if (entry.manualStop) return;
        if (code === 0) {
          pushDevLog(entry, '[Wave GitLess] 进程已正常退出 (code=0)');
          entry.status = 'stopped';
          entry.url = undefined;
          entry.hasLocalUrl = false;
        } else {
          pushDevLog(entry, `[Wave GitLess] 进程异常退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})`);
          entry.status = 'error';
          entry.url = undefined;
          entry.hasLocalUrl = false;
          entry.errorSummary = extractDevErrorSummary(entry.logs) || `npm run ${script} 异常退出 (code=${code ?? 'null'})`;
        }
      });

      return this.buildSnapshot(resolved);
    });
  }
}
