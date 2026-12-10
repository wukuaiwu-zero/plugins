import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { execFile, spawn, type ChildProcess, type SpawnOptions } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

export interface PersistedState {
  activePath?: string;
  activeUpdatedAt?: number;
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

export function isPathEqual(a?: string, b?: string): boolean {
  if (!a || !b) return false;
  const ra = path.resolve(a);
  const rb = path.resolve(b);
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

export function normalizePathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

export function getDataDir(defaultName: string): string {
  const fromArg = parseArgValue('--data_dir=');
  const fromEnv = process.env.WAVE_DATA_DIR?.trim();
  const dir =
    fromArg && fromArg.trim()
      ? fromArg.trim()
      : fromEnv
        ? path.join(fromEnv, defaultName)
        : path.join(os.homedir(), '.gemini', 'data', defaultName);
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
  const seen = new Set<string>();
  const cleanRecent: string[] = [];
  for (const p of state.recentPaths) {
    if (!fs.existsSync(p)) continue;
    const key = normalizePathKey(p);
    if (seen.has(key)) continue;
    seen.add(key);
    cleanRecent.push(p);
    if (cleanRecent.length >= 12) break;
  }
  atomicWriteFileSync(
    statePath,
    JSON.stringify({ ...state, recentPaths: cleanRecent }, null, 2),
  );
}

export function rememberPath(
  dataDir: string,
  targetPath: string,
  opts?: { updatedAt?: number },
): PersistedState {
  const resolved = path.resolve(targetPath);
  const state = loadState(dataDir);
  const nextTs = typeof opts?.updatedAt === 'number' ? opts.updatedAt : Date.now();
  const changed =
    !isPathEqual(state.activePath, resolved) ||
    !isPathEqual(state.recentPaths[0], resolved) ||
    (state.activeUpdatedAt || 0) < nextTs;
  if (!changed) {
    return state;
  }
  state.activePath = resolved;
  state.activeUpdatedAt = Math.max(state.activeUpdatedAt || 0, nextTs);
  state.recentPaths = [resolved, ...state.recentPaths.filter((p) => !isPathEqual(p, resolved))].slice(0, 12);
  saveState(dataDir, state);
  return state;
}

export function getHostWorkspaceFolders(): string[] {
  const raw = process.env.WAVE_WORKSPACE_FOLDERS?.trim();
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .map((item) => path.resolve(item.trim()))
        .filter((item) => fs.existsSync(item));
    }
  } catch {
    // Fall back to path.delimiter separated list
  }
  return raw
    .split(path.delimiter)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => path.resolve(s))
    .filter((s) => fs.existsSync(s));
}

export function discoverCandidateFolders(predicate: (dir: string) => boolean): string[] {
  const results: string[] = [];
  const seen = new Set<string>();
  const addIfMatch = (dir: string) => {
    const resolved = path.resolve(dir);
    const key = normalizePathKey(resolved);
    if (seen.has(key) || !fs.existsSync(resolved)) {
      return;
    }
    try {
      if (fs.statSync(resolved).isDirectory() && predicate(resolved)) {
        seen.add(key);
        results.push(resolved);
      }
    } catch {
      // ignore
    }
  };

  for (const wsFolder of getHostWorkspaceFolders()) {
    addIfMatch(wsFolder);
  }
  addIfMatch(process.cwd());

  const home = os.homedir();
  const roots = [
    path.join(home, 'repository'),
    path.join(home, 'Projects'),
    path.join(home, 'Workspace'),
    path.join(home, 'workspace'),
    path.join(home, 'code'),
    path.join(home, 'Desktop'),
  ];

  if (process.platform === 'win32') {
    roots.push(
      path.join(home, 'source', 'repos'),
      'D:\\repository',
      'D:\\Projects',
      'D:\\Workspace',
      'D:\\code',
      'E:\\repository',
      'E:\\Projects',
      'C:\\Projects',
      'C:\\Workspace',
    );
  }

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

export async function pickFolder(promptText: string): Promise<string | undefined> {
  if (process.platform === 'darwin') {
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

  if (process.platform === 'win32') {
    const safePrompt = promptText.replace(/'/g, "''");
    const script = [
      '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
      'Add-Type -AssemblyName System.Windows.Forms',
      '$dialog = New-Object System.Windows.Forms.FolderBrowserDialog',
      `$dialog.Description = '${safePrompt}'`,
      '$dialog.ShowNewFolderButton = $false',
      'if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) { Write-Output $dialog.SelectedPath }',
    ].join('; ');
    try {
      const { stdout } = await execFileAsync(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-STA', '-Command', script],
        { windowsHide: true, timeout: 120_000 },
      );
      const picked = stdout.trim().replace(/[\\/]+$/, '');
      return picked || undefined;
    } catch {
      return undefined;
    }
  }

  if (process.platform === 'linux') {
    try {
      const { stdout } = await execFileAsync('zenity', ['--file-selection', '--directory', '--title', promptText], {
        timeout: 120_000,
      });
      const picked = stdout.trim().replace(/\/+$/, '');
      if (picked) return picked;
    } catch {
      // Try kdialog fallback
    }
    try {
      const { stdout } = await execFileAsync('kdialog', ['--getexistingdirectory', os.homedir(), '--title', promptText], {
        timeout: 120_000,
      });
      const picked = stdout.trim().replace(/\/+$/, '');
      return picked || undefined;
    } catch {
      return undefined;
    }
  }

  return undefined;
}

/** @deprecated Kept as alias for backward compatibility; uses cross-platform `pickFolder`. */
export const pickMacFolder = pickFolder;

export async function revealInFinder(targetPath: string): Promise<void> {
  const resolved = path.resolve(targetPath);
  if (process.platform === 'darwin') {
    await execFileAsync('open', ['-R', resolved]);
    return;
  }
  if (process.platform === 'win32') {
    try {
      const isDir = fs.existsSync(resolved) && fs.statSync(resolved).isDirectory();
      if (isDir) {
        await execFileAsync('explorer.exe', [resolved], { windowsHide: true });
      } else {
        await execFileAsync('explorer.exe', [`/select,${resolved}`], { windowsHide: true });
      }
    } catch {
      // explorer.exe often exits with code 1 even on success on Windows
    }
    return;
  }
  if (process.platform === 'linux') {
    const dir = fs.existsSync(resolved) && fs.statSync(resolved).isDirectory() ? resolved : path.dirname(resolved);
    await execFileAsync('xdg-open', [dir]);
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
    // Use PowerShell Start-Process so URLs with `&` query params don't break cmd.exe parsing
    await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', `Start-Process '${url.replace(/'/g, "''")}'`],
      { windowsHide: true },
    );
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

    if (process.platform === 'win32') {
      // PowerShell Set-Clipboard reading UTF-8 stdin avoids GBK garbling of Chinese text in clip.exe
      const child = spawn(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-STA',
          '-Command',
          '[Console]::InputEncoding = [System.Text.Encoding]::UTF8; $inputText = [Console]::In.ReadToEnd(); Set-Clipboard -Value $inputText',
        ],
        {
          stdio: ['pipe', 'ignore', 'pipe'],
          windowsHide: true,
        },
      );
      let errOut = '';
      child.stderr?.on('data', (d) => {
        errOut += d.toString('utf8');
      });
      child.on('error', reject);
      child.on('close', (code) => {
        if (code === 0) resolve();
        else reject(new Error(errOut.trim() || `Set-Clipboard exited with code ${code}`));
      });
      child.stdin?.end(text, 'utf8');
      return;
    }

    if (process.platform === 'linux') {
      const candidates: Array<[string, string[]]> = [
        ['wl-copy', []],
        ['xclip', ['-selection', 'clipboard']],
        ['xsel', ['--clipboard', '--input']],
      ];
      const tryNext = (idx: number) => {
        if (idx >= candidates.length) {
          reject(new Error('Linux 剪贴板写入失败（未找到 wl-copy / xclip / xsel）'));
          return;
        }
        const [bin, args] = candidates[idx];
        const child = spawn(bin, args, { stdio: ['pipe', 'ignore', 'ignore'] });
        child.on('error', () => tryNext(idx + 1));
        child.on('close', (code) => {
          if (code === 0) resolve();
          else tryNext(idx + 1);
        });
        child.stdin?.end(text, 'utf8');
      };
      tryNext(0);
      return;
    }

    reject(new Error('当前系统不支持服务端剪贴板写入'));
  });
}

export function cleanChildEnv(env?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const next: NodeJS.ProcessEnv = { ...(env || process.env) };
  // Never leak ELECTRON_RUN_AS_NODE from VS Code Extension Host to user dev servers / compilers
  delete next.ELECTRON_RUN_AS_NODE;
  return next;
}

export function isWindowsBatchCommand(command: string): boolean {
  if (process.platform !== 'win32') return false;
  const lower = command.trim().toLowerCase();
  if (/\.(cmd|bat)$/i.test(lower)) return true;
  // Bare commands like npm / pnpm / yarn resolve to .cmd shims on Windows
  if (!path.isAbsolute(command) && !/\.[a-z0-9]+$/i.test(lower)) {
    return ['npm', 'pnpm', 'yarn', 'npx', 'pnpx', 'corepack'].includes(lower);
  }
  return false;
}

export function spawnCrossPlatform(
  command: string,
  args: string[],
  options: SpawnOptions & { useProcessGroup?: boolean } = {},
): ChildProcess {
  const { useProcessGroup = true, env, ...rest } = options;
  const isWin = process.platform === 'win32';
  const needsShell = isWin && (options.shell === true || isWindowsBatchCommand(command));

  return spawn(command, args, {
    ...rest,
    env: cleanChildEnv(env),
    // On Windows, detached: true creates a flashing cmd window and breaks job/taskkill ergonomics
    detached: isWin ? false : useProcessGroup,
    shell: needsShell,
    windowsHide: true,
  });
}

export function killProcessTree(
  proc: ChildProcess | undefined,
  signal: NodeJS.Signals = 'SIGTERM',
  escalateKill = false,
): void {
  if (!proc || !proc.pid) return;
  const pid = proc.pid;

  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.unref();
    } catch {
      try {
        proc.kill();
      } catch {
        // ignore
      }
    }
    return;
  }

  try {
    process.kill(-pid, signal);
  } catch {
    try {
      proc.kill(signal);
    } catch {
      // ignore
    }
  }

  if (escalateKill && signal !== 'SIGKILL') {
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

export function findExecutableCrossPlatform(names: string[], extraCandidates: string[] = []): string | undefined {
  const isWin = process.platform === 'win32';
  const exts = isWin ? ['', '.exe', '.cmd', '.bat'] : [''];

  const isValidExec = (p: string): boolean => {
    try {
      if (!fs.existsSync(p) || !fs.statSync(p).isFile()) return false;
      if (!isWin) {
        fs.accessSync(p, fs.constants.X_OK);
      }
      return true;
    } catch {
      return false;
    }
  };

  for (const candidate of extraCandidates) {
    if (isValidExec(candidate)) return candidate;
  }

  const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const name of names) {
      for (const ext of exts) {
        const fileName = ext && name.toLowerCase().endsWith(ext) ? name : `${name}${ext}`;
        const full = path.join(dir, fileName);
        if (isValidExec(full)) return full;
      }
    }
  }
  return undefined;
}
