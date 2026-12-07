import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

export interface PersistedState {
  activePath?: string;
  activeUpdatedAt?: number;
  recentPaths: string[];
  extra?: Record<string, unknown>;
}

export interface HostWorkspaceRecord {
  workspacePath: string;
  workspacePaths: string[];
  conversationId?: string;
  updatedAt: number;
}

export const SHARED_HOST_WORKSPACE_FILE = path.join(os.homedir(), '.gemini', 'data', 'wave-host-workspace.json');

export function parseArgValue(prefix: string): string | undefined {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith(prefix)) {
      return arg.slice(prefix.length);
    }
  }
  return undefined;
}

export function getDataDir(defaultName: string): string {
  const fromArg = parseArgValue('--data_dir=');
  const dir = fromArg && fromArg.trim() ? fromArg.trim() : path.join(os.homedir(), '.gemini', 'data', defaultName);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function loadState(dataDir: string): PersistedState {
  const statePath = path.join(dataDir, 'state.json');
  try {
    if (fs.existsSync(statePath)) {
      const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8')) as Partial<PersistedState>;
      return {
        activePath: typeof parsed.activePath === 'string' ? parsed.activePath : undefined,
        activeUpdatedAt: typeof parsed.activeUpdatedAt === 'number' ? parsed.activeUpdatedAt : undefined,
        recentPaths: Array.isArray(parsed.recentPaths)
          ? parsed.recentPaths.filter((p): p is string => typeof p === 'string' && fs.existsSync(p))
          : [],
        extra: parsed.extra && typeof parsed.extra === 'object' ? parsed.extra : {},
      };
    }
  } catch {
    // Ignore corrupt state
  }
  return { recentPaths: [], extra: {} };
}

export function atomicWriteFileSync(targetPath: string, content: string): void {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(targetPath)}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

export function saveState(dataDir: string, state: PersistedState): void {
  const statePath = path.join(dataDir, 'state.json');
  const cleanRecent = Array.from(new Set(state.recentPaths.filter((p) => fs.existsSync(p)))).slice(0, 12);
  atomicWriteFileSync(
    statePath,
    JSON.stringify({ ...state, recentPaths: cleanRecent }, null, 2),
  );
}

export function rememberPath(
  dataDir: string,
  targetPath: string,
  opts?: { updatedAt?: number; syncShared?: boolean },
): PersistedState {
  const resolved = path.resolve(targetPath);
  const state = loadState(dataDir);
  const nextTs = typeof opts?.updatedAt === 'number' ? opts.updatedAt : Date.now();
  const changed =
    state.activePath !== resolved ||
    state.recentPaths[0] !== resolved ||
    (state.activeUpdatedAt || 0) < nextTs;
  if (!changed) {
    return state;
  }
  state.activePath = resolved;
  state.activeUpdatedAt = Math.max(state.activeUpdatedAt || 0, nextTs);
  state.recentPaths = [resolved, ...state.recentPaths.filter((p) => p !== resolved)].slice(0, 12);
  saveState(dataDir, state);
  if (opts?.syncShared) {
    writeHostWorkspace(dataDir, {
      workspacePath: resolved,
      workspacePaths: [resolved],
      updatedAt: state.activeUpdatedAt,
    });
  }
  return state;
}

function readWorkspaceJson(filePath: string): HostWorkspaceRecord | undefined {
  try {
    if (!fs.existsSync(filePath)) return undefined;
    const raw = JSON.parse(fs.readFileSync(filePath, 'utf8')) as Partial<HostWorkspaceRecord>;
    const list = Array.isArray(raw.workspacePaths)
      ? raw.workspacePaths.filter((p): p is string => typeof p === 'string' && p.trim().length > 0 && fs.existsSync(p))
      : [];
    const primary =
      typeof raw.workspacePath === 'string' && raw.workspacePath.trim() && fs.existsSync(raw.workspacePath)
        ? path.resolve(raw.workspacePath)
        : list[0]
          ? path.resolve(list[0])
          : undefined;
    if (!primary) return undefined;
    const updatedAt = typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt) ? raw.updatedAt : 0;
    return {
      workspacePath: primary,
      workspacePaths: Array.from(new Set([primary, ...list.map((p) => path.resolve(p))])),
      conversationId: typeof raw.conversationId === 'string' ? raw.conversationId : undefined,
      updatedAt,
    };
  } catch {
    return undefined;
  }
}

export function writeHostWorkspace(dataDir: string, rec: HostWorkspaceRecord): void {
  const payload = JSON.stringify(rec, null, 2);
  try {
    atomicWriteFileSync(path.join(dataDir, 'host-workspace.json'), payload);
  } catch {
    // ignore
  }
  try {
    atomicWriteFileSync(SHARED_HOST_WORKSPACE_FILE, payload);
  } catch {
    // ignore
  }
}

export function readLatestHostWorkspace(dataDir: string): HostWorkspaceRecord | undefined {
  const localRec = readWorkspaceJson(path.join(dataDir, 'host-workspace.json'));
  const sharedRec = readWorkspaceJson(SHARED_HOST_WORKSPACE_FILE);
  if (!localRec) return sharedRec;
  if (!sharedRec) return localRec;
  return sharedRec.updatedAt > localRec.updatedAt ? sharedRec : localRec;
}

export function fileUriToLocalPath(uri: string): string | undefined {
  const raw = (uri || '').trim();
  if (!raw) return undefined;
  if (!raw.startsWith('file://')) {
    return fs.existsSync(raw) ? path.resolve(raw) : undefined;
  }
  try {
    const parsed = new URL(raw);
    let p = decodeURIComponent(parsed.pathname);
    if (process.platform === 'win32' && /^\/[A-Za-z]:/.test(p)) {
      p = p.slice(1);
    }
    return p && fs.existsSync(p) ? path.resolve(p) : undefined;
  } catch {
    return undefined;
  }
}

export function discoverCandidateFolders(predicate: (dir: string) => boolean): string[] {
  const results: string[] = [];
  const seen = new Set<string>();
  const addIfMatch = (dir: string) => {
    const resolved = path.resolve(dir);
    if (seen.has(resolved) || !fs.existsSync(resolved)) {
      return;
    }
    try {
      if (fs.statSync(resolved).isDirectory() && predicate(resolved)) {
        seen.add(resolved);
        results.push(resolved);
      }
    } catch {
      // ignore
    }
  };

  addIfMatch(process.cwd());

  const roots = [
    path.join(os.homedir(), 'repository'),
    path.join(os.homedir(), 'Projects'),
    path.join(os.homedir(), 'Workspace'),
    path.join(os.homedir(), 'workspace'),
    path.join(os.homedir(), 'code'),
    path.join(os.homedir(), 'Desktop'),
  ];

  for (const root of roots) {
    if (!fs.existsSync(root)) {
      continue;
    }
    try {
      const entries = fs.readdirSync(root, { withFileTypes: true });
      for (const e of entries) {
        if (!e.isDirectory() || e.name.startsWith('.') || e.name === 'node_modules') {
          continue;
        }
        addIfMatch(path.join(root, e.name));
      }
    } catch {
      // ignore
    }
  }

  return results;
}

export async function pickMacFolder(promptText: string): Promise<string | undefined> {
  if (process.platform !== 'darwin') {
    return undefined;
  }
  const safePrompt = promptText.replace(/"/g, '\\"');
  try {
    const { stdout } = await execFileAsync('osascript', [
      '-e',
      `POSIX path of (choose folder with prompt "${safePrompt}")`,
    ]);
    const picked = stdout.trim().replace(/\/+$/, '');
    return picked || undefined;
  } catch {
    return undefined;
  }
}

export async function revealInFinder(targetPath: string): Promise<void> {
  const resolved = path.resolve(targetPath);
  if (process.platform === 'darwin') {
    await execFileAsync('open', ['-R', resolved]);
    return;
  }
  if (process.platform === 'win32') {
    await execFileAsync('explorer', [`/select,${resolved}`]);
    return;
  }
  if (process.platform === 'linux') {
    await execFileAsync('xdg-open', [path.dirname(resolved)]);
    return;
  }
  throw new Error(`当前系统 (${process.platform}) 不支持在文件管理器中定位`);
}

export async function openExternalUrl(url: string): Promise<void> {
  if (!/^https?:\/\//i.test(url)) {
    throw new Error('仅允许打开 http/https 地址');
  }
  if (process.platform === 'darwin') {
    await execFileAsync('open', [url]);
    return;
  }
  if (process.platform === 'win32') {
    await execFileAsync('cmd', ['/c', 'start', '', url]);
    return;
  }
  if (process.platform === 'linux') {
    await execFileAsync('xdg-open', [url]);
    return;
  }
  throw new Error(`当前系统 (${process.platform}) 不支持打开外部链接`);
}

export function copyTextToSystemClipboard(text: string): Promise<void> {
  return new Promise((resolve, reject) => {
    if (process.platform === 'darwin') {
      const child = spawn('pbcopy', [], {
        env: { ...process.env, LANG: 'en_US.UTF-8', LC_ALL: 'en_US.UTF-8' },
        stdio: ['pipe', 'ignore', 'pipe'],
      });
      let errOut = '';
      child.stderr?.on('data', (d) => {
        errOut += d.toString('utf8');
      });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(errOut.trim() || `pbcopy exited with code ${code}`));
      });
      child.stdin?.end(text, 'utf8');
      return;
    }
    reject(new Error('当前系统不支持服务端剪贴板写入'));
  });
}
