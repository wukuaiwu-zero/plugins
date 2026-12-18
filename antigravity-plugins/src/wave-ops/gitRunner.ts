import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { cleanChildEnv } from '../shared/workspace';

const execFileAsync = promisify(execFile);

export const PROXY_ENV_KEYS = [
  'http_proxy',
  'HTTP_PROXY',
  'https_proxy',
  'HTTPS_PROXY',
  'all_proxy',
  'ALL_PROXY',
  'socks_proxy',
  'SOCKS_PROXY',
  'ftp_proxy',
  'FTP_PROXY',
  'grpc_proxy',
  'GRPC_PROXY',
];

const NETWORK_SUBCOMMANDS = new Set(['fetch', 'pull', 'push', 'clone', 'ls-remote']);

function resolveGitBinary(): string {
  if (process.platform === 'win32') {
    const candidates = [
      process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'Git', 'cmd', 'git.exe') : '',
      process.env['ProgramFiles(x86)'] ? path.join(process.env['ProgramFiles(x86)'], 'Git', 'cmd', 'git.exe') : '',
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Git', 'cmd', 'git.exe') : '',
      'C:\\Program Files\\Git\\cmd\\git.exe',
    ].filter(Boolean);
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
  }
  return 'git';
}

export const GIT_BIN = resolveGitBinary();

export function buildShpmsGitEnv(): NodeJS.ProcessEnv {
  const env = cleanChildEnv({
    ...process.env,
    LC_ALL: 'C',
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
  });
  for (const key of PROXY_ENV_KEYS) {
    delete env[key];
  }
  env.NO_PROXY = '*';
  env.no_proxy = '*';
  return env;
}

export async function runShpmsGit(
  cwd: string,
  args: string[],
  opts?: { network?: boolean; timeoutMs?: number },
): Promise<string> {
  const isNetwork = opts?.network ?? NETWORK_SUBCOMMANDS.has(args[0] || '');
  const timeout = opts?.timeoutMs ?? (isNetwork ? 90_000 : 30_000);
  const prefixArgs = ['-c', 'core.quotepath=false'];
  if (isNetwork) {
    prefixArgs.push('-c', 'http.proxy=', '-c', 'https.proxy=', '-c', 'core.gitproxy=');
  }
  const { stdout } = await execFileAsync(GIT_BIN, [...prefixArgs, ...args], {
    cwd,
    maxBuffer: 30 * 1024 * 1024,
    env: buildShpmsGitEnv(),
    timeout,
    windowsHide: true,
  });
  return stdout;
}

export function formatGitError(err: unknown): string {
  if (!err || typeof err !== 'object') return String(err);
  const e = err as { stderr?: string; stdout?: string; message?: string };
  const combined = [e.stderr, e.stdout].filter((v) => typeof v === 'string' && v.trim()).join('\n').trim();
  return combined || e.message || String(err);
}

export async function refExists(cwd: string, fullRef: string): Promise<boolean> {
  try {
    await runShpmsGit(cwd, ['show-ref', '--verify', '--quiet', fullRef]);
    return true;
  } catch {
    return false;
  }
}

export async function revParseSha(cwd: string, ref: string): Promise<string | null> {
  try {
    const out = await runShpmsGit(cwd, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    const sha = out.trim();
    return sha || null;
  } catch {
    return null;
  }
}

export async function gitShowFile(cwd: string, ref: string, relPath: string): Promise<string | null> {
  try {
    return await runShpmsGit(cwd, ['show', `${ref}:${relPath}`]);
  } catch {
    return null;
  }
}

export async function resolveBaseComparisonRef(cwd: string): Promise<string> {
  if (await refExists(cwd, 'refs/remotes/origin/base')) return 'origin/base';
  if (await refExists(cwd, 'refs/heads/base')) return 'base';
  return 'HEAD';
}

export async function resolveMasterComparisonRef(cwd: string): Promise<string | null> {
  if (await refExists(cwd, 'refs/remotes/origin/master')) return 'origin/master';
  if (await refExists(cwd, 'refs/heads/master')) return 'master';
  return null;
}

export async function resolveEffectiveBranchRef(cwd: string, branchOrRef: string): Promise<string | null> {
  const raw = branchOrRef.trim();
  if (!raw || raw.startsWith('-')) return null;

  if (raw.startsWith('origin/')) {
    const short = raw.slice('origin/'.length);
    if (await refExists(cwd, `refs/remotes/origin/${short}`)) return raw;
    if (await refExists(cwd, `refs/heads/${short}`)) return short;
    return null;
  }

  const hasLocal = await refExists(cwd, `refs/heads/${raw}`);
  const hasRemote = await refExists(cwd, `refs/remotes/origin/${raw}`);
  if (hasLocal && hasRemote) {
    try {
      const localTs = Number((await runShpmsGit(cwd, ['log', '-1', '--format=%ct', `refs/heads/${raw}`])).trim()) || 0;
      const remoteTs =
        Number((await runShpmsGit(cwd, ['log', '-1', '--format=%ct', `refs/remotes/origin/${raw}`])).trim()) || 0;
      return remoteTs > localTs ? `origin/${raw}` : raw;
    } catch {
      return raw;
    }
  }
  if (hasLocal) return raw;
  if (hasRemote) return `origin/${raw}`;
  // Could be a full ref or commit sha
  return (await revParseSha(cwd, raw)) ? raw : null;
}

export async function mapPool<T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return [];
  const results = new Array<R>(items.length);
  let cursor = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));

  async function worker(): Promise<void> {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: workerCount }, () => worker()));
  return results;
}
