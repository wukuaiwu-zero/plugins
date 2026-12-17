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

export const CONFLICT_CODES = new Set(['UU', 'AA', 'DD', 'AU', 'UA', 'DU', 'UD']);
export const PROTECTED_BRANCHES = new Set(['master', 'main', 'base', 'develop', 'dev']);

export interface ConflictBlock {
  index: number;
  startLine: number;
  endLine: number;
  oursLabel: string;
  theirsLabel: string;
  oursLines: string[];
  baseLines: string[];
  theirsLines: string[];
  hasBase: boolean;
  contextBefore: string[];
  contextAfter: string[];
}

export interface PreCommitIssue {
  id: string;
  rule: 'conflict_marker' | 'is_wgt_true' | 'internal_ip' | 'excessive_console' | 'secret_token';
  severity: 'high' | 'warn';
  title: string;
  detail: string;
  filePath?: string;
  lineNo?: number;
  snippet?: string;
}

export function isPrivateOrLocalRemoteUrl(remoteUrl: string): boolean {
  const raw = (remoteUrl || '').trim();
  if (!raw) return false;
  let host = '';
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw)) {
    try {
      host = new URL(raw).hostname.toLowerCase();
    } catch {
      return false;
    }
  } else {
    const scpMatch = raw.match(/^(?:[^@\s]+@)?([^:/\s]+):/);
    if (scpMatch) {
      host = scpMatch[1].toLowerCase();
    }
  }
  host = host.replace(/^\[|\]$/g, '');
  if (!host) return false;
  if (
    host === 'localhost' ||
    host === '::1' ||
    host.endsWith('.local') ||
    host.endsWith('.lan') ||
    host.endsWith('.internal')
  ) {
    return true;
  }
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!ipv4) return false;
  const a = Number(ipv4[1]);
  const b = Number(ipv4[2]);
  if (a === 10 || a === 127) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

export async function detectPrivateRemote(cwd: string): Promise<boolean> {
  try {
    const originUrl = (await runGit(cwd, ['remote', 'get-url', 'origin'])).trim();
    if (originUrl) return isPrivateOrLocalRemoteUrl(originUrl);
  } catch {
    // Fallback to checking the first configured remote
  }
  try {
    const list = await runGit(cwd, ['remote', '-v']);
    for (const line of list.split(/\r?\n/)) {
      const m = line.trim().match(/^\S+\s+(\S+)\s+\((?:push|fetch)\)$/);
      if (m && isPrivateOrLocalRemoteUrl(m[1])) return true;
    }
  } catch {
    // Ignore
  }
  return false;
}

const NETWORK_GIT_SUBCOMMANDS = new Set(['fetch', 'pull', 'push', 'clone', 'ls-remote']);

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

export function buildGitEnv(bypassProxy: boolean): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = cleanChildEnv({
    ...process.env,
    LC_ALL: 'C',
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
  });
  if (bypassProxy) {
    for (const key of PROXY_ENV_KEYS) {
      delete env[key];
    }
    env.NO_PROXY = '*';
    env.no_proxy = '*';
  }
  return env;
}

export async function runGit(
  cwd: string,
  args: string[],
  opts?: { network?: boolean; bypassProxy?: boolean; defaultBypassProxy?: boolean; timeoutMs?: number },
): Promise<string> {
  const isNetwork = opts?.network ?? NETWORK_GIT_SUBCOMMANDS.has(args[0] || '');
  const shouldBypass = Boolean(isNetwork && (opts?.bypassProxy ?? opts?.defaultBypassProxy ?? true));
  const timeout = opts?.timeoutMs ?? (isNetwork ? 90_000 : 30_000);
  const prefixArgs = ['-c', 'core.quotepath=false'];
  if (shouldBypass) {
    prefixArgs.push('-c', 'http.proxy=', '-c', 'https.proxy=', '-c', 'core.gitproxy=');
  }
  const { stdout } = await execFileAsync(GIT_BIN, [...prefixArgs, ...args], {
    cwd,
    maxBuffer: 25 * 1024 * 1024,
    env: buildGitEnv(shouldBypass),
    timeout,
    windowsHide: true,
  });
  return stdout;
}

export function runGitWithInput(cwd: string, args: string[], input: string, timeoutMs = 30_000): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      GIT_BIN,
      ['-c', 'core.quotepath=false', ...args],
      {
        cwd,
        maxBuffer: 20 * 1024 * 1024,
        env: buildGitEnv(false),
        timeout: timeoutMs,
        windowsHide: true,
      },
      (err, stdout, stderr) => {
        if (err) {
          const e = err as Error & { stderr?: string; stdout?: string };
          e.stderr = stderr;
          e.stdout = stdout;
          reject(e);
        } else {
          resolve(stdout);
        }
      },
    );
    child.stdin?.end(input, 'utf8');
  });
}

export function resolveSafeRepoPath(repoRoot: string, relPath: string, allowRoot = false): string {
  const rootResolved = path.resolve(repoRoot);
  const abs = path.resolve(rootResolved, relPath);
  const norm = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const rootCmp = norm(rootResolved);
  const absCmp = norm(abs);
  if (absCmp === rootCmp) {
    if (!allowRoot) throw new Error('非法文件路径');
  } else if (!absCmp.startsWith(rootCmp + path.sep)) {
    throw new Error('非法文件路径');
  }

  let realRoot = rootResolved;
  try {
    realRoot = fs.realpathSync(rootResolved);
  } catch {
    // fallback to resolved path
  }

  const realRootCmp = norm(realRoot);
  const isInsideRealRoot = (p: string) => {
    const pCmp = norm(p);
    return pCmp.startsWith(realRootCmp + path.sep) || (allowRoot && pCmp === realRootCmp);
  };

  try {
    const realTarget = fs.realpathSync(abs);
    if (!isInsideRealRoot(realTarget)) {
      throw new Error('非法文件路径');
    }
    return abs;
  } catch (err) {
    if (err instanceof Error && err.message === '非法文件路径') throw err;
  }

  // If abs is a dangling symlink, reject if its link target escapes realRoot
  try {
    const lst = fs.lstatSync(abs);
    if (lst.isSymbolicLink()) {
      const linkTarget = path.resolve(path.dirname(abs), fs.readlinkSync(abs));
      if (!isInsideRealRoot(linkTarget)) {
        throw new Error('非法文件路径');
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message === '非法文件路径') throw err;
  }

  // Target doesn't exist yet: walk up to nearest existing ancestor and verify it's inside realRoot
  let cur = path.dirname(abs);
  while (true) {
    try {
      const realAncestor = fs.realpathSync(cur);
      if (realAncestor !== realRoot && !realAncestor.startsWith(realRoot + path.sep)) {
        throw new Error('非法文件路径');
      }
      break;
    } catch (err) {
      if (err instanceof Error && err.message === '非法文件路径') throw err;
      const parent = path.dirname(cur);
      if (parent === cur) {
        throw new Error('非法文件路径');
      }
      cur = parent;
    }
  }

  return abs;
}

export function sanitizeGitRefArg(ref: string, label = '引用名称'): string {
  const trimmed = (ref || '').trim();
  if (!trimmed) {
    throw new Error(`缺少${label}`);
  }
  if (trimmed.startsWith('-') || /[\s\x00-\x1f\x7f~^:?*[\]\\]/.test(trimmed) || trimmed.includes('..')) {
    throw new Error(`${label}格式不合法：${trimmed}`);
  }
  return trimmed;
}

export function sanitizeNewBranchOrTagName(name: string, label = '名称'): string {
  const trimmed = (name || '').trim();
  if (
    !trimmed ||
    trimmed.startsWith('-') ||
    trimmed.startsWith('/') ||
    trimmed.endsWith('/') ||
    trimmed.endsWith('.lock') ||
    trimmed.includes('..') ||
    trimmed.includes('@{') ||
    /[\s\x00-\x1f\x7f~^:?*[\]\\]/.test(trimmed)
  ) {
    throw new Error(`${label}格式不合法`);
  }
  return trimmed;
}

export function normalizeRelDirPath(dirPath?: string): string {
  const cleaned = (dirPath || '')
    .trim()
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  if (!cleaned) return '';
  const segs = cleaned.split('/');
  if (segs.some((s) => !s || s === '.' || s === '..')) {
    throw new Error('目录路径不合法');
  }
  return segs.join('/');
}

/**
 * Extracts a self-contained single-hunk unified patch from `git diff` raw output.
 * Splits strictly on '\n' so CRLF ('\r') inside patched file lines stays byte-exact.
 */
export function extractSingleHunkPatch(rawDiff: string, hunkIndex: number, expectedHeader?: string): string {
  if (!rawDiff || !rawDiff.trim()) {
    throw new Error('当前文件没有可操作的变更块');
  }
  const lines = rawDiff.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const fileHeaderLines: string[] = [];
  const hunks: Array<{ header: string; lines: string[] }> = [];
  let currentHunk: { header: string; lines: string[] } | null = null;

  for (const line of lines) {
    if (line.startsWith('@@ ')) {
      currentHunk = { header: line, lines: [line] };
      hunks.push(currentHunk);
    } else if (currentHunk) {
      if (line.startsWith('diff --git ')) {
        // Only single-file diffs are expected; stop if another file header appears
        break;
      }
      currentHunk.lines.push(line);
    } else {
      fileHeaderLines.push(line);
    }
  }

  if (hunks.length === 0) {
    throw new Error('未检测到有效的代码变更块 (Hunk)');
  }
  if (hunkIndex < 0 || hunkIndex >= hunks.length) {
    throw new Error('变更块索引超出范围，文件可能已更新，请刷新后重试');
  }

  const picked = hunks[hunkIndex];
  if (expectedHeader && picked.header.replace(/\r$/, '') !== expectedHeader.replace(/\r$/, '')) {
    throw new Error('该变更块已发生变化，请刷新后再试');
  }

  return [...fileHeaderLines, ...picked.lines, ''].join('\n');
}

export function parseConflictsFromText(rawText: string): { blocks: ConflictBlock[]; eol: '\r\n' | '\n'; hasTrailingNewline: boolean } {
  const eol: '\r\n' | '\n' = rawText.includes('\r\n') ? '\r\n' : '\n';
  const hasTrailingNewline = rawText.endsWith('\n');
  const lines = rawText.split(/\r?\n/);
  if (hasTrailingNewline && lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const blocks: ConflictBlock[] = [];
  let state: 'normal' | 'ours' | 'base' | 'theirs' = 'normal';
  let startIdx = -1;
  let oursLabel = '';
  let theirsLabel = '';
  let oursLines: string[] = [];
  let baseLines: string[] = [];
  let theirsLines: string[] = [];
  let hasBase = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (state === 'normal') {
      const m = line.match(/^<{7}(?:\s+(.*))?$/);
      if (m) {
        state = 'ours';
        startIdx = i;
        oursLabel = (m[1] || '当前分支 (Ours)').trim();
        theirsLabel = '';
        oursLines = [];
        baseLines = [];
        theirsLines = [];
        hasBase = false;
      }
      continue;
    }

    if (state === 'ours') {
      if (/^\|{7}(?:\s+.*)?$/.test(line)) {
        state = 'base';
        hasBase = true;
      } else if (/^={7}$/.test(line)) {
        state = 'theirs';
      } else {
        oursLines.push(line);
      }
      continue;
    }

    if (state === 'base') {
      if (/^={7}$/.test(line)) {
        state = 'theirs';
      } else {
        baseLines.push(line);
      }
      continue;
    }

    if (state === 'theirs') {
      const m = line.match(/^>{7}(?:\s+(.*))?$/);
      if (m) {
        theirsLabel = (m[1] || '传入分支 (Theirs)').trim();
        const contextBefore = lines.slice(Math.max(0, startIdx - 3), startIdx);
        const contextAfter = lines.slice(i + 1, Math.min(lines.length, i + 4));
        blocks.push({
          index: blocks.length,
          startLine: startIdx + 1,
          endLine: i + 1,
          oursLabel,
          theirsLabel,
          oursLines,
          baseLines,
          theirsLines,
          hasBase,
          contextBefore,
          contextAfter,
        });
        state = 'normal';
      } else {
        theirsLines.push(line);
      }
    }
  }

  return { blocks, eol, hasTrailingNewline };
}

export function resolveConflictInText(
  rawText: string,
  blockIndex: number,
  resolution: 'ours' | 'theirs' | 'both' | 'both_reverse',
): { nextText: string; remainingCount: number } {
  const { blocks, eol, hasTrailingNewline } = parseConflictsFromText(rawText);
  if (blocks.length === 0) {
    throw new Error('当前文件中未检测到冲突标记');
  }
  if (blockIndex !== -1 && (blockIndex < 0 || blockIndex >= blocks.length)) {
    throw new Error('冲突块索引已失效，请刷新文件后重试');
  }

  const lines = rawText.split(/\r?\n/);
  if (hasTrailingNewline && lines.length > 0 && lines[lines.length - 1] === '') {
    lines.pop();
  }

  const targets = blockIndex === -1 ? blocks : [blocks[blockIndex]];
  // Apply from bottom to top so line indices remain valid
  for (let t = targets.length - 1; t >= 0; t -= 1) {
    const blk = targets[t];
    let replacement: string[];
    if (resolution === 'ours') replacement = blk.oursLines;
    else if (resolution === 'theirs') replacement = blk.theirsLines;
    else if (resolution === 'both') replacement = [...blk.oursLines, ...blk.theirsLines];
    else replacement = [...blk.theirsLines, ...blk.oursLines];

    const start0 = blk.startLine - 1;
    const deleteCount = blk.endLine - blk.startLine + 1;
    lines.splice(start0, deleteCount, ...replacement);
  }

  const nextText = lines.length === 0 ? '' : lines.join(eol) + (hasTrailingNewline ? eol : '');
  const remainingCount = parseConflictsFromText(nextText).blocks.length;
  return { nextText, remainingCount };
}

function shouldSkipPreCommitScan(filePath: string): boolean {
  const base = path.basename(filePath).toLowerCase();
  if (base === 'package-lock.json' || base === 'pnpm-lock.yaml' || base === 'yarn.lock') return true;
  if (base.endsWith('.min.js') || base.endsWith('.min.css') || base.endsWith('.map')) return true;
  return false;
}

const SECRET_PATTERNS: Array<{ name: string; regex: RegExp }> = [
  { name: '私钥块 (PRIVATE KEY)', regex: /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/ },
  { name: 'GitHub Token', regex: /\b(?:ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/ },
  { name: 'AWS Access Key', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'API Key / Secret Token (sk-...)', regex: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  {
    name: '疑似硬编码密钥或 Token',
    regex: /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|secret[_-]?key|private[_-]?key|client[_-]?secret)\s*[:=]\s*['"]([A-Za-z0-9/+_.-]{16,})['"]/i,
  },
];

const INTERNAL_IP_REGEX =
  /(?:https?:\/\/)?\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|127\.0\.0\.1)(?::\d+)?\b/;

const PLACEHOLDER_SECRET_REGEX = /^(?:example|placeholder|your[_-]|xxx+|test[_-]|dummy|sample|changeme|\*+)/i;

function scanAddedLine(
  filePath: string,
  lineNo: number,
  lineText: string,
  issues: PreCommitIssue[],
  consoleHits: Map<string, { count: number; firstLine: number }>,
): void {
  if (/^(?:<{7}(?:\s|$)|={7}$|>{7}(?:\s|$))/.test(lineText)) {
    issues.push({
      id: `conflict:${filePath}:${lineNo}`,
      rule: 'conflict_marker',
      severity: 'high',
      title: '检测到未清除的冲突标记',
      detail: `${filePath} 第 ${lineNo} 行包含 Git 冲突标记`,
      filePath,
      lineNo,
      snippet: lineText.trim().slice(0, 120),
    });
  }

  if (/\bisWgt\s*[:=]\s*true\b/.test(lineText)) {
    issues.push({
      id: `wgt:${filePath}:${lineNo}`,
      rule: 'is_wgt_true',
      severity: 'high',
      title: '检测到 isWgt: true',
      detail: `${filePath} 第 ${lineNo} 行将 isWgt 设为 true，请确认是否为发版误改`,
      filePath,
      lineNo,
      snippet: lineText.trim().slice(0, 120),
    });
  }

  const ipMatch = lineText.match(INTERNAL_IP_REGEX);
  if (ipMatch) {
    issues.push({
      id: `ip:${filePath}:${lineNo}`,
      rule: 'internal_ip',
      severity: 'warn',
      title: `检测到测试/内网 IP（${ipMatch[0]}）`,
      detail: `${filePath} 第 ${lineNo} 行新增了内网或本地地址`,
      filePath,
      lineNo,
      snippet: lineText.trim().slice(0, 120),
    });
  }

  for (const pat of SECRET_PATTERNS) {
    const m = lineText.match(pat.regex);
    if (m) {
      const captured = m[1] || '';
      if (captured && PLACEHOLDER_SECRET_REGEX.test(captured)) continue;
      issues.push({
        id: `secret:${filePath}:${lineNo}`,
        rule: 'secret_token',
        severity: 'high',
        title: `疑似泄露 ${pat.name}`,
        detail: `${filePath} 第 ${lineNo} 行检测到疑似敏感凭证`,
        filePath,
        lineNo,
        snippet: lineText.trim().slice(0, 90),
      });
      break;
    }
  }

  const consoleMatches = lineText.match(/\bconsole\.(?:log|debug)\s*\(/g);
  if (consoleMatches && consoleMatches.length > 0) {
    const prev = consoleHits.get(filePath) || { count: 0, firstLine: lineNo };
    prev.count += consoleMatches.length;
    consoleHits.set(filePath, prev);
  }
}

const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8');

export function unquoteGitPath(raw: string): string {
  let s = raw.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    const inner = s.slice(1, -1);
    const bytes: number[] = [];
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i];
      if (ch === '\\' && i + 1 < inner.length) {
        const next = inner[i + 1];
        if (next >= '0' && next <= '7' && i + 3 < inner.length && /^[0-7]{3}$/.test(inner.slice(i + 1, i + 4))) {
          bytes.push(parseInt(inner.slice(i + 1, i + 4), 8));
          i += 3;
          continue;
        }
        i += 1;
        switch (next) {
          case '"': bytes.push(0x22); break;
          case '\\': bytes.push(0x5c); break;
          case 't': bytes.push(0x09); break;
          case 'n': bytes.push(0x0a); break;
          case 'r': bytes.push(0x0d); break;
          case 'b': bytes.push(0x08); break;
          case 'f': bytes.push(0x0c); break;
          case 'a': bytes.push(0x07); break;
          case 'v': bytes.push(0x0b); break;
          default:
            for (const b of utf8Encoder.encode(next)) bytes.push(b);
            break;
        }
      } else {
        const cp = inner.codePointAt(i) ?? 0;
        const str = cp > 0xffff ? inner.slice(i, i + 2) : ch;
        if (cp > 0xffff) i += 1;
        for (const b of utf8Encoder.encode(str)) bytes.push(b);
      }
    }
    s = utf8Decoder.decode(new Uint8Array(bytes));
  }
  if (s.startsWith('a/') || s.startsWith('b/')) {
    return s.slice(2);
  }
  return s;
}

export function extractPathFromDiffGitLine(line: string): string {
  const rest = line.slice('diff --git '.length).trim();
  if (!rest) return '';

  if (rest.startsWith('"')) {
    let i = 1;
    while (i < rest.length) {
      if (rest[i] === '\\') {
        i += 2;
        continue;
      }
      if (rest[i] === '"') {
        const rhs = rest.slice(i + 1).trim();
        if (rhs) return unquoteGitPath(rhs);
        return unquoteGitPath(rest.slice(0, i + 1));
      }
      i += 1;
    }
  }

  if (rest.endsWith('"')) {
    const m = rest.match(/ ("(?:\\.|[^"\\])*")$/);
    if (m) return unquoteGitPath(m[1]);
  }

  if (rest.startsWith('a/') && rest.length % 2 === 1) {
    const mid = (rest.length - 1) / 2;
    if (rest[mid] === ' ' && rest.slice(mid + 1, mid + 3) === 'b/') {
      const left = rest.slice(2, mid);
      const right = rest.slice(mid + 3);
      if (left === right) return right;
    }
  }

  const bIdx = rest.lastIndexOf(' b/');
  if (bIdx > 0) {
    return unquoteGitPath(rest.slice(bIdx + 1));
  }
  return '';
}

export async function scanDiffForPreCommitIssues(
  repoRoot: string,
  scope: 'all' | 'staged',
  changes: Array<{ path: string; untracked: boolean; conflicted: boolean }>,
): Promise<{ passed: boolean; issues: PreCommitIssue[]; summary: { filesScanned: number; addedConsoleCount: number } }> {
  const issues: PreCommitIssue[] = [];
  const consoleHits = new Map<string, { count: number; firstLine: number }>();
  const scannedFiles = new Set<string>();

  for (const ch of changes) {
    if (ch.conflicted) {
      issues.push({
        id: `uu:${ch.path}`,
        rule: 'conflict_marker',
        severity: 'high',
        title: '存在未解决的合并冲突文件',
        detail: `${ch.path} 仍处于冲突状态，请先使用冲突拆弹器解决`,
        filePath: ch.path,
      });
    }
  }

  let hasHead = true;
  try {
    await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  } catch {
    hasHead = false;
  }

  const diffChunks: string[] = [];
  if (scope === 'staged') {
    diffChunks.push(await runGit(repoRoot, ['diff', '--cached', '-U0']).catch(() => ''));
  } else if (hasHead) {
    diffChunks.push(await runGit(repoRoot, ['diff', 'HEAD', '-U0']).catch(() => ''));
  } else {
    diffChunks.push(await runGit(repoRoot, ['diff', '--cached', '-U0']).catch(() => ''));
    diffChunks.push(await runGit(repoRoot, ['diff', '-U0']).catch(() => ''));
  }

  for (const rawDiff of diffChunks) {
    if (!rawDiff) continue;
    let currentFile = '';
    let newLineNo = 0;
    let inHunk = false;
    for (const rawLine of rawDiff.split(/\r?\n/)) {
      if (rawLine.startsWith('diff --git ')) {
        if (!inHunk && currentFile && !shouldSkipPreCommitScan(currentFile)) {
          scannedFiles.add(currentFile);
        }
        inHunk = false;
        currentFile = extractPathFromDiffGitLine(rawLine);
        continue;
      }
      if (!inHunk) {
        if (rawLine.startsWith('+++ ')) {
          const rawNew = rawLine.slice(4).trim();
          currentFile = rawNew === '/dev/null' ? '' : unquoteGitPath(rawNew);
          continue;
        }
        if (rawLine.startsWith('--- ')) {
          continue;
        }
      }
      if (rawLine.startsWith('@@ ')) {
        if (currentFile && !shouldSkipPreCommitScan(currentFile)) scannedFiles.add(currentFile);
        inHunk = true;
        const hm = rawLine.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
        newLineNo = hm ? Number(hm[1]) : 1;
        continue;
      }
      if (!inHunk) continue;
      if (rawLine.startsWith('+')) {
        if (currentFile && !shouldSkipPreCommitScan(currentFile) && issues.length < 40) {
          scanAddedLine(currentFile, newLineNo || 1, rawLine.slice(1), issues, consoleHits);
        }
        newLineNo += 1;
      }
    }
    if (!inHunk && currentFile && !shouldSkipPreCommitScan(currentFile)) {
      scannedFiles.add(currentFile);
    }
  }

  if (scope === 'all') {
    for (const ch of changes) {
      if (!ch.untracked || shouldSkipPreCommitScan(ch.path)) continue;
      try {
        const abs = resolveSafeRepoPath(repoRoot, ch.path);
        const stat = fs.statSync(abs);
        if (!stat.isFile() || stat.size > 256 * 1024) continue;
        const buf = fs.readFileSync(abs);
        if (buf.includes(0)) continue; // skip binary
        scannedFiles.add(ch.path);
        const lines = buf.toString('utf8').split(/\r?\n/);
        for (let i = 0; i < lines.length && issues.length < 40; i += 1) {
          scanAddedLine(ch.path, i + 1, lines[i], issues, consoleHits);
        }
      } catch {
        // ignore unreadable untracked files
      }
    }
  }

  let totalConsole = 0;
  for (const hit of consoleHits.values()) totalConsole += hit.count;
  if (totalConsole >= 5) {
    const sortedHits = Array.from(consoleHits.entries()).sort((a, b) => b[1].count - a[1].count);
    const topFile = sortedHits[0];
    const summaryList = sortedHits
      .slice(0, 3)
      .map(([f, h]) => `${path.basename(f)}(${h.count})`)
      .join('、');
    issues.push({
      id: 'console:total',
      rule: 'excessive_console',
      severity: 'warn',
      title: `新增了 ${totalConsole} 处 console.log / debug`,
      detail: `主要分布在：${summaryList}，建议发版前清理调试日志`,
      filePath: topFile?.[0],
      lineNo: topFile?.[1].firstLine,
    });
  }

  // Deduplicate by id
  const deduped: PreCommitIssue[] = [];
  const seenIds = new Set<string>();
  for (const item of issues) {
    if (seenIds.has(item.id)) continue;
    seenIds.add(item.id);
    deduped.push(item);
    if (deduped.length >= 30) break;
  }

  return {
    passed: deduped.length === 0,
    issues: deduped,
    summary: {
      filesScanned: scannedFiles.size,
      addedConsoleCount: totalConsole,
    },
  };
}
