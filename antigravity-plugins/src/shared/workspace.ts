import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFile, spawn } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

export interface PersistedState {
  activePath?: string;
  recentPaths: string[];
  extra?: Record<string, unknown>;
}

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

export function rememberPath(dataDir: string, targetPath: string): PersistedState {
  const resolved = path.resolve(targetPath);
  const state = loadState(dataDir);
  if (state.activePath === resolved && state.recentPaths[0] === resolved) {
    return state;
  }
  state.activePath = resolved;
  state.recentPaths = [resolved, ...state.recentPaths.filter((p) => p !== resolved)].slice(0, 12);
  saveState(dataDir, state);
  return state;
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
