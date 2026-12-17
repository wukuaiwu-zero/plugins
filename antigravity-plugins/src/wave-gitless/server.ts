import * as fs from 'fs';
import * as path from 'path';
import { spawn } from 'child_process';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  getDataDir,
  loadState,
  saveState,
  atomicWriteFileSync,
  rememberPath,
  discoverCandidateFolders,
  pickFolder,
  openExternalUrl,
  copyTextToSystemClipboard,
  parseArgValue,
} from '../shared/workspace';
import { generateCommitMessage, prepareCommitPrompt } from './aiCommit';
import {
  CONFLICT_CODES,
  GIT_BIN,
  PROTECTED_BRANCHES,
  buildGitEnv,
  detectPrivateRemote,
  runGit as runGitCore,
  runGitWithInput,
  resolveSafeRepoPath,
  sanitizeGitRefArg,
  sanitizeNewBranchOrTagName,
  normalizeRelDirPath,
  extractSingleHunkPatch,
  parseConflictsFromText,
  resolveConflictInText,
  scanDiffForPreCommitIssues,
} from './gitHelpers';

const APP_URI = 'ui://wave-gitless/app.html';
const DATA_DIR = getDataDir('wave-gitless');
const UI_HTML_PATH = parseArgValue('--ui_html=') || path.resolve(__dirname, '..', 'ui', 'app.html');

let shuttingDown = false;
function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  process.exit(code);
}

process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));
process.on('SIGHUP', () => shutdown(0));
process.stdin.on('close', () => shutdown(0));
process.stdin.on('end', () => shutdown(0));

interface GitFileChange {
  path: string;
  indexStatus: string;
  worktreeStatus: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  conflicted: boolean;
}

interface RefBadge {
  name: string;
  kind: 'head' | 'local' | 'remote' | 'tag';
}

interface GitCommitItem {
  sha: string;
  shortSha: string;
  parents: string[];
  isMerge: boolean;
  isHead: boolean;
  author: string;
  email: string;
  timestamp: number;
  relativeDate: string;
  dateStr: string;
  subject: string;
  refs: RefBadge[];
}

interface BlameLine {
  lineNo: number;
  sha: string;
  shortSha: string;
  author: string;
  timestamp: number;
  relativeDate: string;
  summary: string;
  code: string;
  isUncommitted: boolean;
}

interface TreeFileEntry {
  path: string;
  status: '' | 'M' | 'A' | 'D' | 'U' | '?' | 'R';
}

interface DirEntry {
  name: string;
  path: string;
  isDir: boolean;
  status: '' | 'M' | 'A' | 'D' | 'U' | '?' | 'R';
  hasDirty: boolean;
  hasConflict: boolean;
}

interface ContentSearchMatch {
  lineNo: number;
  column: number;
  preview: string;
  ranges: Array<[number, number]>;
}

interface ContentSearchFileGroup {
  path: string;
  status: TreeFileEntry['status'];
  matches: ContentSearchMatch[];
  totalInFile: number;
  truncatedInFile: boolean;
}

interface ContentSearchResult {
  [key: string]: unknown;
  query: string;
  files: ContentSearchFileGroup[];
  totalFiles: number;
  totalMatches: number;
  truncated: boolean;
}

type MergeState = 'none' | 'merge' | 'cherry-pick' | 'revert' | 'rebase';

let cachedGitPrefs: { bypassProxy: boolean } | null = null;

function getGitPrefs(): { bypassProxy: boolean } {
  if (cachedGitPrefs) return cachedGitPrefs;
  const st = loadState(DATA_DIR);
  const raw = (st.extra?.gitPrefs || {}) as { bypassProxy?: boolean };
  cachedGitPrefs = {
    bypassProxy: raw.bypassProxy !== false,
  };
  return cachedGitPrefs;
}

function saveGitPrefs(patch: { bypassProxy?: boolean }): { bypassProxy: boolean } {
  const st = loadState(DATA_DIR);
  const cur = getGitPrefs();
  const next = {
    bypassProxy: patch.bypassProxy !== undefined ? patch.bypassProxy : cur.bypassProxy,
  };
  cachedGitPrefs = next;
  st.extra = { ...(st.extra || {}), gitPrefs: next };
  saveState(DATA_DIR, st);
  return next;
}

function runGit(
  cwd: string,
  args: string[],
  opts?: { network?: boolean; bypassProxy?: boolean; timeoutMs?: number },
): Promise<string> {
  return runGitCore(cwd, args, {
    ...opts,
    defaultBypassProxy: getGitPrefs().bypassProxy,
  });
}

function formatErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isGitRepoDir(dir: string): boolean {
  return fs.existsSync(path.join(dir, '.git'));
}

async function hasHeadCommit(repoRoot: string): Promise<boolean> {
  try {
    await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    return true;
  } catch {
    return false;
  }
}

async function assertNotDetachedHeadForPush(repoRoot: string): Promise<string> {
  try {
    const branchName = (await runGit(repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).trim();
    if (branchName && branchName !== 'HEAD') {
      return branchName;
    }
  } catch {
    // symbolic-ref exits non-zero when HEAD is detached
  }
  throw new Error('当前处于游离提交 (Detached HEAD) 状态，无法直接推送，请先新建或切换到本地分支后再推送');
}

async function pushWithUpstreamFallback(
  repoRoot: string,
  opts?: { forceWithLease?: boolean; bypassProxy?: boolean },
): Promise<void> {
  const curBranch = await assertNotDetachedHeadForPush(repoRoot);
  const pushArgs = opts?.forceWithLease ? ['push', '--force-with-lease'] : ['push'];
  const gitOpts = { network: true, bypassProxy: opts?.bypassProxy };
  try {
    await runGit(repoRoot, pushArgs, gitOpts);
  } catch (e) {
    const errObj = e as { stderr?: string; stdout?: string; message?: string };
    const s = `${errObj.stderr || ''}\n${errObj.stdout || ''}\n${errObj.message || ''}`;
    if (s.includes('no upstream') || s.includes('set-upstream')) {
      const fallbackArgs = opts?.forceWithLease
        ? ['push', '--force-with-lease', '-u', 'origin', curBranch]
        : ['push', '-u', 'origin', curBranch];
      await runGit(repoRoot, fallbackArgs, gitOpts);
    } else {
      throw e;
    }
  }
}

async function checkoutBranchInternal(repoRoot: string, target: string): Promise<void> {
  const cleanTarget = sanitizeGitRefArg(target, '分支名称');
  let isRemoteRef = cleanTarget.startsWith('origin/');
  if (!isRemoteRef && cleanTarget.includes('/')) {
    try {
      await runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/remotes/${cleanTarget}`]);
      isRemoteRef = true;
    } catch {
      isRemoteRef = false;
    }
  }
  if (isRemoteRef) {
    const slashIdx = cleanTarget.indexOf('/');
    const rawLocalName = slashIdx > 0 ? cleanTarget.slice(slashIdx + 1) : cleanTarget;
    const localName = sanitizeNewBranchOrTagName(rawLocalName, '本地分支名称');
    let localExists = false;
    try {
      await runGit(repoRoot, ['show-ref', '--verify', '--quiet', `refs/heads/${localName}`]);
      localExists = true;
    } catch {
      localExists = false;
    }
    if (localExists) {
      await runGit(repoRoot, ['checkout', localName]);
    } else {
      await runGit(repoRoot, ['checkout', '-b', localName, '--track', cleanTarget]);
    }
  } else {
    await runGit(repoRoot, ['checkout', cleanTarget]);
  }
}

async function resolveGitRoot(dir: string): Promise<string | undefined> {
  try {
    const out = await runGit(dir, ['rev-parse', '--show-toplevel']);
    return out.trim() || undefined;
  } catch {
    return undefined;
  }
}

async function detectMergeState(repoRoot: string): Promise<MergeState> {
  try {
    const rawGitDir = (await runGit(repoRoot, ['rev-parse', '--git-dir'])).trim();
    const gitDir = path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(repoRoot, rawGitDir);
    if (fs.existsSync(path.join(gitDir, 'MERGE_HEAD'))) return 'merge';
    if (fs.existsSync(path.join(gitDir, 'CHERRY_PICK_HEAD'))) return 'cherry-pick';
    if (fs.existsSync(path.join(gitDir, 'REVERT_HEAD'))) return 'revert';
    if (fs.existsSync(path.join(gitDir, 'rebase-merge')) || fs.existsSync(path.join(gitDir, 'rebase-apply'))) {
      return 'rebase';
    }
  } catch {
    // ignore
  }
  return 'none';
}

function formatRelativeTime(unixSeconds: number): string {
  if (!unixSeconds) return '';
  const diff = Math.max(0, Math.floor(Date.now() / 1000) - unixSeconds);
  if (diff < 60) return '刚刚';
  if (diff < 3600) return `${Math.floor(diff / 60)}分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}小时前`;
  if (diff < 86400 * 30) return `${Math.floor(diff / 86400)}天前`;
  if (diff < 86400 * 365) return `${Math.floor(diff / (86400 * 30))}个月前`;
  return `${Math.floor(diff / (86400 * 365))}年前`;
}

function formatDateShort(unixSeconds: number): string {
  if (!unixSeconds) return '';
  const d = new Date(unixSeconds * 1000);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function clipDiff(raw: string, maxChars = 120_000): { diff: string; truncated: boolean } {
  if (raw.length <= maxChars) return { diff: raw, truncated: false };
  return {
    diff: `${raw.slice(0, maxChars)}\n\n... [差异内容过大，已仅展示前 ${maxChars} 个字符]`,
    truncated: true,
  };
}

function localizeStashMessage(raw: string): string {
  const wipMatch = raw.match(/^WIP on ([^:]+):\s*(.*)$/);
  if (wipMatch) {
    return `分支 ${wipMatch[1]} 临时贮藏：${wipMatch[2]}`;
  }
  const onMatch = raw.match(/^On ([^:]+):\s*(.*)$/);
  if (onMatch) {
    return `分支 ${onMatch[1]}：${onMatch[2]}`;
  }
  return raw;
}

function localizePullOutput(raw: string): string {
  const text = raw.trim();
  if (!text) return '拉取完成';
  if (/Already up to date/i.test(text)) return '当前已是最新代码，无需更新';
  if (/Fast-forward/i.test(text)) return '拉取完成（快进更新成功）';
  if (/Merge made by/i.test(text)) return '拉取并自动合并完成';
  return '拉取最新代码完成';
}

function localizeGitError(raw: string, opts?: { bypassProxy?: boolean }): string {
  const s = raw.trim();
  if (!s) return '仓库操作失败，请稍后重试';
  if (/nothing to commit/i.test(s)) return '当前没有可提交的改动';
  if (/Changes not staged for commit/i.test(s) && /no changes added/i.test(s)) {
    return '暂存区为空，请先暂存文件或使用「全部暂存并提交」';
  }
  if (/would be overwritten by (checkout|merge|switch)/i.test(s)) {
    return '当前工作区存在未提交改动，切换或合并分支可能会覆盖本地文件，请先提交或贮藏改动';
  }
  if (/CONFLICT \(/i.test(s) || /Automatic merge failed/i.test(s) || /could not apply/i.test(s)) {
    return '操作产生代码冲突，请在「工作区变更」中使用冲突拆弹器处理后再提交';
  }
  if (/non-fast-forward|Updates were rejected|fetch first/i.test(s)) {
    return '推送被拒绝：远程仓库存在本地尚未同步的新提交，请先点击「拉取」后再推送';
  }
  if (/There is no tracking information/i.test(s) || /no upstream branch/i.test(s)) {
    return '当前分支尚未关联远程上游分支，请先推送以自动建立关联';
  }
  if (/Authentication failed|Permission denied|could not read Username/i.test(s)) {
    return '远程仓库认证失败，请检查 SSH 密钥或登录凭证';
  }
  if (
    /Could not resolve host|unable to access|Failed to connect|Connection timed out|Connection refused|Empty reply from server|Proxy CONNECT|Could not resolve proxy|SOCKS/i.test(
      s,
    )
  ) {
    const firstLine = (s.split(/\r?\n/).find((l) => l.trim()) || s).trim();
    const compactDetail = firstLine.length > 140 ? `${firstLine.slice(0, 140)}…` : firstLine;
    const proxyHint =
      opts?.bypassProxy === false || /proxy|socks|127\.0\.0\.1:\d+|Empty reply from server/i.test(s)
        ? '（可能受本地代理影响，请确认顶部已切换为「直连」模式）'
        : '';
    return `无法连接远程仓库${proxyHint}：${compactDetail}`;
  }
  if (/No local changes to save/i.test(s)) {
    return '当前工作区没有需要贮藏的改动';
  }
  if (/already exists/i.test(s)) {
    return '目标分支或标签已存在，请换一个名称';
  }
  if (/is not fully merged/i.test(s)) {
    return '该分支还有未合并的提交，为避免丢失代码暂不允许直接删除';
  }
  if (/Cannot delete branch .* checked out/i.test(s)) {
    return '无法删除当前所在的分支，请先切换到其他分支';
  }
  if (/did not match any file|unknown revision/i.test(s)) {
    return '未找到指定的文件或提交记录';
  }
  if (/unmerged files|fix conflicts and then commit/i.test(s) || /unmerged/i.test(s)) {
    return '存在未解决的合并冲突，请先解决冲突后再继续操作';
  }
  if (/patch does not apply|corrupt patch/i.test(s)) {
    return '变更块补丁与当前文件状态不匹配，请刷新后重试';
  }
  if (/empty cherry-pick|previous cherry-pick is now empty/i.test(s)) {
    return '该提交的改动已包含在当前分支中，无需重复 Cherry-pick';
  }
  if (/index\.lock/i.test(s)) {
    return '仓库正被其他进程占用（存在 index.lock 锁文件），请稍后重试';
  }
  const firstLine = s.split(/\r?\n/).find((l) => l.trim()) || s;
  return `操作失败：${firstLine}`;
}

function parseRefBadges(refsRaw: string): { refs: RefBadge[]; isHead: boolean } {
  if (!refsRaw.trim()) return { refs: [], isHead: false };
  let isHead = false;
  const badges: RefBadge[] = [];
  for (const part of refsRaw.split(',')) {
    const token = part.trim();
    if (!token) continue;
    if (token.startsWith('HEAD -> ')) {
      isHead = true;
      const rawTarget = token.slice(8).trim();
      const label = rawTarget.startsWith('refs/heads/') ? rawTarget.slice('refs/heads/'.length) : rawTarget;
      badges.push({ name: label, kind: 'head' });
    } else if (token === 'HEAD') {
      isHead = true;
      badges.push({ name: '当前指针', kind: 'head' });
    } else if (token.startsWith('tag: ')) {
      const rawTag = token.slice(5).trim();
      const label = rawTag.startsWith('refs/tags/') ? rawTag.slice('refs/tags/'.length) : rawTag;
      badges.push({ name: label, kind: 'tag' });
    } else if (token.startsWith('refs/heads/')) {
      badges.push({ name: token.slice('refs/heads/'.length), kind: 'local' });
    } else if (token.startsWith('refs/remotes/')) {
      const remoteName = token.slice('refs/remotes/'.length);
      if (remoteName.endsWith('/HEAD')) continue;
      badges.push({ name: remoteName, kind: 'remote' });
    } else if (token.startsWith('refs/tags/')) {
      badges.push({ name: token.slice('refs/tags/'.length), kind: 'tag' });
    } else if (token === 'refs/stash') {
      continue;
    } else if (token.includes('/')) {
      if (token.endsWith('/HEAD')) continue;
      badges.push({ name: token, kind: 'remote' });
    } else {
      badges.push({ name: token, kind: 'local' });
    }
  }
  return { refs: badges, isHead };
}

function findGitRootSync(dir?: string): string | undefined {
  if (!dir || !fs.existsSync(dir)) return undefined;
  let cur = path.resolve(dir);
  try {
    if (!fs.statSync(cur).isDirectory()) cur = path.dirname(cur);
  } catch {
    return undefined;
  }
  for (let i = 0; i < 20; i += 1) {
    if (isGitRepoDir(cur)) return cur;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return undefined;
}

function getDiscoveredRepos(
  preferredPath?: string,
  opts?: { remember?: boolean },
): { repos: string[]; activeRepo?: string } {
  const st = loadState(DATA_DIR);
  const set = new Set<string>();

  const resolvedPreferred = findGitRootSync(preferredPath);
  if (resolvedPreferred) set.add(resolvedPreferred);

  const stateActive = st.activePath && isGitRepoDir(st.activePath) ? path.resolve(st.activePath) : undefined;
  if (stateActive) set.add(stateActive);
  for (const r of st.recentPaths) {
    if (isGitRepoDir(r)) set.add(path.resolve(r));
  }
  for (const d of discoverCandidateFolders(isGitRepoDir)) set.add(d);

  const repos = Array.from(set);
  let activeRepo: string | undefined;

  if (resolvedPreferred) {
    activeRepo = resolvedPreferred;
    if (opts?.remember !== false) {
      rememberPath(DATA_DIR, activeRepo);
    }
    return { repos, activeRepo };
  }

  if (stateActive) {
    activeRepo = stateActive;
  } else {
    activeRepo = repos[0];
    if (activeRepo && opts?.remember !== false) {
      rememberPath(DATA_DIR, activeRepo);
    }
  }

  return { repos, activeRepo };
}

type UpstreamStatus =
  | 'tracked'
  | 'matched-remote'
  | 'unpublished'
  | 'gone'
  | 'no-remote'
  | 'detached'
  | 'unborn';

interface RemoteSyncCacheEntry {
  lastSuccessAt: number;
  lastAttemptAt: number;
  lastError?: string;
  inFlight?: Promise<{ fetched: boolean; skipped?: boolean; error?: string; lastFetchedAt: number }>;
}

const REMOTE_SYNC_TTL_MS = 60_000;
const REMOTE_SYNC_RETRY_BACKOFF_MS = 20_000;
const remoteSyncCache = new Map<string, RemoteSyncCacheEntry>();

function getFetchHeadMtimeMs(repoRoot: string): number {
  try {
    const dotGit = path.join(repoRoot, '.git');
    let gitDir = dotGit;
    if (fs.existsSync(dotGit) && fs.statSync(dotGit).isFile()) {
      const text = fs.readFileSync(dotGit, 'utf8');
      const m = text.match(/gitdir:\s*(.+)/i);
      if (m) gitDir = path.resolve(repoRoot, m[1].trim());
    }
    const fetchHead = path.join(gitDir, 'FETCH_HEAD');
    if (fs.existsSync(fetchHead)) {
      return Math.floor(fs.statSync(fetchHead).mtimeMs);
    }
  } catch {
    // Ignore filesystem errors on unusual git layouts
  }
  return 0;
}

function getRepoLastFetchedAt(repoRoot: string): number {
  const key = path.resolve(repoRoot);
  const cached = remoteSyncCache.get(key)?.lastSuccessAt || 0;
  const disk = getFetchHeadMtimeMs(repoRoot);
  return Math.max(cached, disk);
}

function markRepoFetched(repoRoot: string): void {
  const key = path.resolve(repoRoot);
  const now = Date.now();
  const prev = remoteSyncCache.get(key);
  remoteSyncCache.set(key, {
    lastSuccessAt: now,
    lastAttemptAt: now,
    lastError: undefined,
    inFlight: prev?.inFlight,
  });
}

async function listRemotes(repoRoot: string): Promise<string[]> {
  const raw = await runGit(repoRoot, ['remote']).catch(() => '');
  return raw
    .split(/\r?\n/)
    .map((s) => s.trim())
    .filter(Boolean);
}

async function syncRemoteStatusForRepo(
  repoRoot: string,
  opts?: { force?: boolean; bypassProxy?: boolean },
): Promise<{ fetched: boolean; skipped?: boolean; error?: string; lastFetchedAt: number }> {
  const key = path.resolve(repoRoot);
  const existing = remoteSyncCache.get(key);
  if (existing?.inFlight) {
    return existing.inFlight;
  }

  const now = Date.now();
  const lastSuccessAt = getRepoLastFetchedAt(repoRoot);
  if (!opts?.force) {
    if (lastSuccessAt > 0 && now - lastSuccessAt < REMOTE_SYNC_TTL_MS) {
      return { fetched: false, skipped: true, lastFetchedAt: lastSuccessAt };
    }
    if (existing?.lastError && now - existing.lastAttemptAt < REMOTE_SYNC_RETRY_BACKOFF_MS) {
      return { fetched: false, skipped: true, error: existing.lastError, lastFetchedAt: lastSuccessAt };
    }
  }

  const task = (async () => {
    const remotes = await listRemotes(repoRoot);
    if (remotes.length === 0) {
      return { fetched: false, skipped: true, lastFetchedAt: getRepoLastFetchedAt(repoRoot) };
    }

    let targetRemote = remotes.includes('origin') ? 'origin' : remotes[0];
    try {
      const curBranch = (await runGit(repoRoot, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
      if (curBranch && curBranch !== 'HEAD') {
        const cfgRemote = (await runGit(repoRoot, ['config', '--get', `branch.${curBranch}.remote`])).trim();
        if (cfgRemote && remotes.includes(cfgRemote)) {
          targetRemote = cfgRemote;
        }
      }
    } catch {
      // Fallback to origin / first remote
    }

    const prefBypass = opts?.bypassProxy ?? getGitPrefs().bypassProxy;
    const isPrivateRemote = await detectPrivateRemote(repoRoot);
    const effectiveBypass = Boolean(prefBypass || isPrivateRemote);

    try {
      await runGit(repoRoot, ['fetch', '--no-tags', '--prune', targetRemote], {
        network: true,
        bypassProxy: effectiveBypass,
        timeoutMs: 15_000,
      });
      const ts = Date.now();
      remoteSyncCache.set(key, {
        lastSuccessAt: ts,
        lastAttemptAt: ts,
        lastError: undefined,
      });
      return { fetched: true, lastFetchedAt: ts };
    } catch (err) {
      const e = err as { stderr?: string; stdout?: string; message?: string };
      const rawMsg = (e.stderr || e.stdout || e.message || String(err)).trim();
      const localizedErr = localizeGitError(rawMsg, { bypassProxy: effectiveBypass });
      const prevSuccess = getRepoLastFetchedAt(repoRoot);
      remoteSyncCache.set(key, {
        lastSuccessAt: prevSuccess,
        lastAttemptAt: Date.now(),
        lastError: localizedErr,
      });
      return { fetched: false, error: localizedErr, lastFetchedAt: prevSuccess };
    }
  })();

  remoteSyncCache.set(key, {
    lastSuccessAt,
    lastAttemptAt: now,
    lastError: existing?.lastError,
    inFlight: task,
  });

  try {
    return await task;
  } finally {
    const latest = remoteSyncCache.get(key);
    if (latest && latest.inFlight === task) {
      delete latest.inFlight;
    }
  }
}

async function getRepoOverview(repoRoot: string) {
  const [statusOut, mergeState, remotes] = await Promise.all([
    runGit(repoRoot, ['status', '--porcelain=v1', '-z', '--branch', '-uall']),
    detectMergeState(repoRoot),
    listRemotes(repoRoot),
  ]);
  const primaryRemote = remotes.includes('origin') ? 'origin' : remotes[0] || '';
  const remoteUrlRaw = primaryRemote
    ? await runGit(repoRoot, ['remote', 'get-url', primaryRemote]).catch(() => '')
    : '';
  const tokens = statusOut.split('\0');

  let branch = 'HEAD';
  let upstream = '';
  let upstreamExplicit = false;
  let upstreamStatus: UpstreamStatus = 'tracked';
  let isUnborn = false;
  let isDetached = false;
  let isGone = false;
  let ahead = 0;
  let behind = 0;
  const changes: GitFileChange[] = [];

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token) continue;
    if (token.startsWith('## ')) {
      const header = token.slice(3);
      const bracketMatch = header.match(/\s+\[([^\]]+)\]$/);
      if (bracketMatch) {
        const bracket = bracketMatch[1];
        const am = bracket.match(/ahead (\d+)/);
        const bhm = bracket.match(/behind (\d+)/);
        if (am) ahead = Number(am[1]);
        if (bhm) behind = Number(bhm[1]);
        if (/\bgone\b/.test(bracket)) isGone = true;
      }
      const branchPart = header.replace(/\s+\[[^\]]*\]$/, '').trim();
      if (branchPart.startsWith('No commits yet on ')) {
        branch = branchPart.slice('No commits yet on '.length).trim();
        isUnborn = true;
      } else if (branchPart.startsWith('Initial commit on ')) {
        branch = branchPart.slice('Initial commit on '.length).trim();
        isUnborn = true;
      } else if (branchPart.startsWith('HEAD (no branch)')) {
        branch = '游离提交 (HEAD)';
        isDetached = true;
      } else {
        const dotsIdx = branchPart.indexOf('...');
        if (dotsIdx >= 0) {
          branch = branchPart.slice(0, dotsIdx);
          upstream = branchPart.slice(dotsIdx + 3);
          upstreamExplicit = true;
        } else if (branchPart) {
          branch = branchPart;
        }
      }
      continue;
    }

    if (token.length < 4) continue;
    const x = token[0] || ' ';
    const y = token[1] || ' ';
    const xy = `${x}${y}`;
    const filePath = token.slice(3);
    // In `git status --porcelain=v1 -z`, renamed/copied entries emit `XY PATH1\0PATH2\0`
    // where PATH1 is the new/destination path and PATH2 is the original/source path.
    if (x === 'R' || x === 'C' || y === 'R' || y === 'C') {
      i += 1;
    }

    const untracked = xy === '??';
    const conflicted = CONFLICT_CODES.has(xy);
    changes.push({
      path: filePath,
      indexStatus: x,
      worktreeStatus: y,
      staged: !untracked && !conflicted && x !== ' ',
      unstaged: !untracked && !conflicted && y !== ' ',
      untracked,
      conflicted,
    });
  }

  // Resolve accurate ahead / behind even when upstream tracking is unset or gone
  if (isUnborn) {
    upstreamStatus = 'unborn';
  } else if (isDetached) {
    upstreamStatus = 'detached';
  } else if (isGone) {
    upstreamStatus = 'gone';
    if (ahead === 0) {
      const unpushedRaw = await runGit(repoRoot, ['rev-list', '--count', 'HEAD', '--not', '--remotes']).catch(() => '0');
      ahead = Number(unpushedRaw.trim()) || 0;
    }
  } else if (upstreamExplicit && upstream) {
    upstreamStatus = 'tracked';
  } else if (!primaryRemote) {
    upstreamStatus = 'no-remote';
  } else {
    // No explicit upstream configured: check if <remote>/<branch> exists locally in refs/remotes
    const candidateRef = `refs/remotes/${primaryRemote}/${branch}`;
    const hasMatchingRemote = await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', candidateRef])
      .then((s) => Boolean(s.trim()))
      .catch(() => false);
    if (hasMatchingRemote) {
      const lrRaw = await runGit(repoRoot, ['rev-list', '--left-right', '--count', `HEAD...${candidateRef}`]).catch(
        () => '',
      );
      const parts = lrRaw.trim().split(/\s+/);
      if (parts.length >= 2) {
        ahead = Number(parts[0]) || 0;
        behind = Number(parts[1]) || 0;
      }
      upstream = `${primaryRemote}/${branch}`;
      upstreamExplicit = false;
      upstreamStatus = 'matched-remote';
    } else {
      // Local-only branch not yet published to remote: count commits not yet on any remote ref
      const unpushedRaw = await runGit(repoRoot, ['rev-list', '--count', 'HEAD', '--not', '--remotes']).catch(() => '0');
      ahead = Number(unpushedRaw.trim()) || 0;
      behind = 0;
      upstreamStatus = 'unpublished';
    }
  }

  const remoteUrl = remoteUrlRaw.trim();
  const cacheEntry = remoteSyncCache.get(path.resolve(repoRoot));

  return {
    repoRoot,
    repoName: path.basename(repoRoot),
    branch,
    upstream,
    upstreamExplicit,
    upstreamStatus,
    ahead,
    behind,
    lastFetchedAt: getRepoLastFetchedAt(repoRoot),
    syncError: cacheEntry?.lastError || '',
    remoteUrl,
    mergeState,
    changes,
  };
}

function parseCommitLogOutput(out: string): GitCommitItem[] {
  const sep = '\x1f';
  const recSep = '\x1e';
  const items: GitCommitItem[] = [];
  for (const block of out.split(recSep)) {
    const trimmed = block.trim();
    if (!trimmed) continue;
    const parts = trimmed.split(sep);
    if (parts.length < 7) continue;
    const parents = (parts[2] || '')
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    const ts = Number(parts[5]) || 0;
    const { refs, isHead } = parseRefBadges(parts[7] || '');
    items.push({
      sha: parts[0],
      shortSha: parts[1],
      parents,
      isMerge: parents.length > 1,
      isHead,
      author: parts[3],
      email: parts[4],
      timestamp: ts,
      relativeDate: formatRelativeTime(ts),
      dateStr: formatDateShort(ts),
      subject: parts[6],
      refs,
    });
  }
  return items;
}

function escapeRegexLiteral(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function sanitizeGitDateArg(raw?: string): string {
  const trimmed = (raw || '').trim();
  if (!trimmed) return '';
  if (trimmed.startsWith('-') || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error(`日期格式不合法：${trimmed}`);
  }
  return trimmed;
}

function sanitizePathFilters(raw?: string): string[] {
  const trimmed = (raw || '').trim();
  if (!trimmed) return [];
  const parts = trimmed
    .split(/[,，\n]+/)
    .map((p) => p.trim().replace(/\\/g, '/').replace(/^\/+/, ''))
    .filter(Boolean);
  for (const p of parts) {
    if (/[\x00-\x1f\x7f]/.test(p) || p.split('/').some((seg) => seg === '..')) {
      throw new Error(`路径过滤格式不合法：${p}`);
    }
  }
  return parts;
}

function isEmptyRepoLogError(err: unknown): boolean {
  const e = err as { stderr?: string; message?: string } | null;
  const text = `${e?.stderr || ''} ${e?.message || ''}`;
  return /does not have any commits yet|bad default revision ['"]?HEAD['"]?|your current branch .* does not have any commits yet/i.test(
    text,
  );
}

function formatGraphLogError(
  err: unknown,
  ctx: { branch?: string; pickaxe?: string; allBranches?: boolean; regex?: boolean },
): Error {
  const e = err as { killed?: boolean; signal?: string; code?: string | number; stderr?: string; message?: string } | null;
  const raw = `${e?.stderr || ''} ${e?.message || ''}`.trim();
  if (e?.killed || e?.signal === 'SIGTERM' || /ETIMEDOUT|timed out/i.test(raw)) {
    if (ctx.pickaxe) {
      return new Error(
        ctx.allBranches && !ctx.branch
          ? '检索超时（超过 45 秒）：全部分支代码变更检索范围过大，建议先缩小「指定分支」「路径」或「时间范围」后再查'
          : '检索超时（超过 45 秒）：代码变更历史范围过大，建议结合「路径」或「时间范围」缩小检索范围',
      );
    }
    return new Error('检索超时，请缩小分支或时间范围后重试');
  }
  if (/unknown revision or path not in the working tree|ambiguous argument/i.test(raw)) {
    if (ctx.branch) {
      return new Error(`指定分支「${ctx.branch}」在当前仓库中不存在，请重新选择分支或点击重置`);
    }
    return new Error('指定的分支或路径参数在当前仓库中不存在');
  }
  if (/brackets|invalid regular expression|unmatched|parenthes|trailing backslash|repetition-operator/i.test(raw)) {
    return new Error('正则表达式语法有误，请检查特殊符号或关闭「正则」模式');
  }
  if (raw) {
    const firstLine = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l && !l.startsWith('Command failed:'));
    return new Error(firstLine ? `检索失败：${firstLine}` : `检索失败：${formatErrorMessage(err)}`);
  }
  return new Error('提交历史检索失败，请稍后重试');
}

async function getCommitGraph(
  repoRoot: string,
  opts: {
    allBranches?: boolean;
    branch?: string;
    query?: string;
    grep?: string;
    author?: string;
    pickaxe?: string;
    pickaxeMode?: 'diff' | 'count';
    regex?: boolean;
    caseSensitive?: boolean;
    since?: string;
    until?: string;
    noMerges?: boolean;
    pathFilter?: string;
    skip?: number;
    limit?: number;
    filePath?: string;
  },
): Promise<{ commits: GitCommitItem[]; hasMore: boolean; nextSkip: number; scanned?: number }> {
  const sep = '\x1f';
  const recSep = '\x1e';
  const queryRaw = (opts.query || '').trim();
  const queryTerms = queryRaw
    ? queryRaw
        .toLowerCase()
        .split(/\s+/)
        .filter(Boolean)
    : [];
  const grep = (opts.grep || '').trim();
  const author = (opts.author || '').trim();
  const pickaxe = (opts.pickaxe || '').trim();
  const pickaxeMode: 'diff' | 'count' = opts.pickaxeMode === 'count' ? 'count' : 'diff';
  const useRegex = Boolean(opts.regex);
  const caseSensitive = Boolean(opts.caseSensitive);
  const branch = (opts.branch || '').trim();
  const since = sanitizeGitDateArg(opts.since);
  const untilRaw = sanitizeGitDateArg(opts.until);
  const until = untilRaw && /^\d{4}-\d{2}-\d{2}$/.test(untilRaw) ? `${untilRaw} 23:59:59` : untilRaw;
  const noMerges = Boolean(opts.noMerges);
  const pathSpecs = opts.filePath?.trim() ? [] : sanitizePathFilters(opts.pathFilter);
  const skip = Math.max(0, Math.floor(opts.skip || 0));
  const requestedLimit = Math.min(Math.max(Math.floor(opts.limit || 100), 1), 220);
  const safeBranch = branch ? sanitizeGitRefArg(branch, '分支名称') : '';
  const gitTimeoutMs = pickaxe ? 45_000 : 30_000;

  const buildBaseArgs = (batchSkip: number, batchLimit: number) => {
    const args = ['log', '--date-order', '--decorate=full', `--skip=${batchSkip}`, '-n', String(batchLimit)];
    if (safeBranch) {
      args.push(safeBranch);
    } else if (opts.allBranches && !opts.filePath) {
      args.push('--all');
    }
    if (noMerges) {
      args.push('--no-merges');
    }
    if (since) {
      args.push(`--since=${since}`);
    }
    if (until) {
      args.push(`--until=${until}`);
    }
    if (!caseSensitive && (grep || author || pickaxe)) {
      args.push('--regexp-ignore-case');
    }
    if (grep || author) {
      args.push(useRegex ? '--extended-regexp' : '--fixed-strings');
    }
    if (grep) {
      args.push(`--grep=${grep}`);
    }
    if (author) {
      args.push(`--author=${author}`);
    }
    if (pickaxe) {
      if (pickaxeMode === 'count') {
        if (useRegex) {
          args.push('--pickaxe-regex');
        }
        args.push(`-S${pickaxe}`);
      } else {
        const pattern = useRegex ? pickaxe : escapeRegexLiteral(pickaxe);
        args.push(`-G${pattern}`);
      }
    }
    args.push(`--pretty=format:%H${sep}%h${sep}%P${sep}%an${sep}%ae${sep}%at${sep}%s${sep}%D${recSep}`);
    if (opts.filePath && opts.filePath.trim()) {
      args.push('--follow', '--', opts.filePath.trim());
    } else if (pathSpecs.length > 0) {
      args.push('--', ...pathSpecs);
    }
    return args;
  };

  if (queryTerms.length === 0) {
    let out = '';
    try {
      out = await runGit(repoRoot, buildBaseArgs(skip, requestedLimit + 1), { timeoutMs: gitTimeoutMs });
    } catch (err) {
      if (isEmptyRepoLogError(err)) {
        return { commits: [], hasMore: false, nextSkip: skip };
      }
      throw formatGraphLogError(err, {
        branch: safeBranch || undefined,
        pickaxe: pickaxe || undefined,
        allBranches: opts.allBranches,
        regex: useRegex,
      });
    }
    const rawItems = parseCommitLogOutput(out);
    const hasMore = rawItems.length > requestedLimit;
    const commits = hasMore ? rawItems.slice(0, requestedLimit) : rawItems;
    return {
      commits,
      hasMore,
      nextSkip: skip + commits.length,
    };
  }

  // With quick text query: scan raw git commits across batches and track raw offset
  const matched: GitCommitItem[] = [];
  let curSkip = skip;
  let consumedRawForResult = 0;
  let exhausted = false;
  const batchSize = pickaxe ? 120 : 350;
  const maxScan = pickaxe ? 600 : 2100;
  let totalScanned = 0;

  while (matched.length <= requestedLimit && totalScanned < maxScan) {
    let out = '';
    try {
      out = await runGit(repoRoot, buildBaseArgs(curSkip, batchSize), { timeoutMs: gitTimeoutMs });
    } catch (err) {
      if (isEmptyRepoLogError(err)) {
        exhausted = true;
        break;
      }
      if (matched.length > 0) {
        break;
      }
      throw formatGraphLogError(err, {
        branch: safeBranch || undefined,
        pickaxe: pickaxe || undefined,
        allBranches: opts.allBranches,
        regex: useRegex,
      });
    }
    const batch = parseCommitLogOutput(out);
    if (batch.length === 0) {
      exhausted = true;
      break;
    }
    for (let i = 0; i < batch.length; i += 1) {
      const item = batch[i];
      totalScanned += 1;
      const hay = [
        item.subject,
        item.author,
        item.email,
        item.sha,
        item.shortSha,
        item.dateStr,
        ...item.refs.map((r) => r.name),
      ]
        .join(' ')
        .toLowerCase();
      if (queryTerms.every((t) => hay.includes(t))) {
        matched.push(item);
        if (matched.length === requestedLimit) {
          consumedRawForResult = curSkip - skip + i + 1;
        }
        if (matched.length > requestedLimit) {
          break;
        }
      }
    }
    curSkip += batch.length;
    if (batch.length < batchSize) {
      exhausted = true;
      break;
    }
  }

  const hasMore = matched.length > requestedLimit || (!exhausted && totalScanned >= maxScan);
  const commits = matched.slice(0, requestedLimit);
  const nextSkip = matched.length >= requestedLimit && consumedRawForResult > 0 ? skip + consumedRawForResult : skip + totalScanned;
  return { commits, hasMore, nextSkip, scanned: skip + totalScanned };
}

function statusFromChange(ch: GitFileChange): TreeFileEntry['status'] {
  if (ch.conflicted) return 'U';
  if (ch.untracked) return '?';
  if (ch.indexStatus === 'D' || ch.worktreeStatus === 'D') return 'D';
  if (ch.indexStatus === 'R') return 'R';
  if (ch.indexStatus === 'A') return 'A';
  return 'M';
}

async function listDirectoryEntries(
  repoRoot: string,
  rawDirPath?: string,
): Promise<{ dirPath: string; entries: DirEntry[]; dirtyCount: number }> {
  const dirPath = normalizeRelDirPath(rawDirPath);
  const prefix = dirPath ? `${dirPath}/` : '';
  const overview = await getRepoOverview(repoRoot);
  const entryMap = new Map<string, DirEntry>();

  let hasHead = true;
  try {
    await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD']);
  } catch {
    hasHead = false;
  }

  if (hasHead) {
    const args = dirPath ? ['ls-tree', '-z', 'HEAD', '--', prefix] : ['ls-tree', '-z', 'HEAD'];
    const treeRaw = await runGit(repoRoot, args).catch(() => '');
    for (const rec of treeRaw.split('\0')) {
      if (!rec) continue;
      const tabIdx = rec.indexOf('\t');
      if (tabIdx < 0) continue;
      const meta = rec.slice(0, tabIdx);
      const fullPath = rec.slice(tabIdx + 1);
      if (!fullPath.startsWith(prefix)) continue;
      const name = fullPath.slice(prefix.length).replace(/\/+$/, '');
      if (!name || name.includes('/')) continue;
      const isDir = meta.includes(' tree ');
      entryMap.set(name, {
        name,
        path: dirPath ? `${dirPath}/${name}` : name,
        isDir,
        status: '',
        hasDirty: false,
        hasConflict: false,
      });
    }
  } else {
    const lsRaw = await runGit(repoRoot, ['ls-files', '-z']).catch(() => '');
    for (const f of lsRaw.split('\0')) {
      if (!f || (prefix && !f.startsWith(prefix))) continue;
      const rest = f.slice(prefix.length);
      if (!rest) continue;
      const slashIdx = rest.indexOf('/');
      const name = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
      const isDir = slashIdx >= 0;
      if (!entryMap.has(name)) {
        entryMap.set(name, {
          name,
          path: dirPath ? `${dirPath}/${name}` : name,
          isDir,
          status: '',
          hasDirty: false,
          hasConflict: false,
        });
      }
    }
  }

  // Overlay working tree changes / untracked / staged files onto this single level
  for (const ch of overview.changes) {
    if (prefix && !ch.path.startsWith(prefix)) continue;
    const rest = ch.path.slice(prefix.length);
    if (!rest) continue;
    const st = statusFromChange(ch);
    const slashIdx = rest.indexOf('/');
    if (slashIdx >= 0) {
      const subDir = rest.slice(0, slashIdx);
      let existing = entryMap.get(subDir);
      if (!existing) {
        existing = {
          name: subDir,
          path: dirPath ? `${dirPath}/${subDir}` : subDir,
          isDir: true,
          status: '',
          hasDirty: false,
          hasConflict: false,
        };
        entryMap.set(subDir, existing);
      }
      if (st === 'U') existing.hasConflict = true;
      else existing.hasDirty = true;
    } else {
      const existing = entryMap.get(rest);
      if (existing) {
        existing.status = st;
      } else {
        entryMap.set(rest, {
          name: rest,
          path: ch.path,
          isDir: false,
          status: st,
          hasDirty: false,
          hasConflict: false,
        });
      }
    }
  }

  const entries = Array.from(entryMap.values()).sort((a, b) => {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    return a.name.localeCompare(b.name);
  });

  return {
    dirPath,
    entries,
    dirtyCount: overview.changes.length,
  };
}

async function searchProjectFiles(
  repoRoot: string,
  query: string,
  limit = 150,
): Promise<{ files: TreeFileEntry[]; totalMatched: number; totalFiles: number; truncated: boolean }> {
  const [trackedRaw, overview] = await Promise.all([
    runGit(repoRoot, ['ls-files', '-z']).catch(() => ''),
    getRepoOverview(repoRoot),
  ]);

  const statusMap = new Map<string, TreeFileEntry['status']>();
  for (const ch of overview.changes) {
    statusMap.set(ch.path, statusFromChange(ch));
  }

  const allPaths = new Set<string>();
  for (const f of trackedRaw.split('\0')) {
    if (f) allPaths.add(f);
  }
  for (const ch of overview.changes) {
    allPaths.add(ch.path);
  }

  const terms = query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  const fullLower = query.trim().toLowerCase();
  const maxLimit = Math.min(Math.max(Math.floor(limit || 150), 1), 300);

  const scored: Array<{ path: string; status: TreeFileEntry['status']; score: number }> = [];
  for (const p of allPaths) {
    const lower = p.toLowerCase();
    if (terms.length > 0 && !terms.every((t) => lower.includes(t))) continue;

    const base = path.posix.basename(lower);
    const st = statusMap.get(p) || '';
    let score = 0;
    if (fullLower) {
      if (base === fullLower) score += 100;
      else if (base.startsWith(fullLower)) score += 60;
      else if (base.includes(fullLower)) score += 40;
      else if (terms.every((t) => base.includes(t))) score += 25;
    }
    if (st === 'U') score += 20;
    else if (st) score += 10;
    scored.push({ path: p, status: st, score });
  }

  scored.sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score;
    if (a.path.length !== b.path.length) return a.path.length - b.path.length;
    return a.path.localeCompare(b.path);
  });

  const picked = scored.slice(0, maxLimit).map((item) => ({ path: item.path, status: item.status }));
  return {
    files: picked,
    totalMatched: scored.length,
    totalFiles: allPaths.size,
    truncated: scored.length > maxLimit,
  };
}

function normalizeSearchPathspecs(includeGlob?: string, excludeGlob?: string): string[] {
  const splitTokens = (raw?: string): string[] => {
    if (!raw) return [];
    return raw
      .split(/[,;]+/)
      .map((s) => s.trim().replace(/^:+/, '').replace(/\\/g, '/').replace(/^\.\//, ''))
      .filter((s) => {
        if (!s) return false;
        const parts = s.split('/');
        return !parts.some((p) => p === '..');
      });
  };

  const hasGlobMeta = (tok: string): boolean => /[*?[\]]/.test(tok);
  const includes: string[] = [];
  for (const tok of splitTokens(includeGlob)) {
    if (hasGlobMeta(tok)) {
      const normalized = tok.endsWith('/') ? `${tok}**` : tok;
      includes.push(`:(glob)${normalized.includes('/') ? normalized : `**/${normalized}`}`);
    } else {
      includes.push(tok.replace(/\/+$/, '') || '.');
    }
  }

  const excludes: string[] = [];
  for (const tok of splitTokens(excludeGlob)) {
    if (hasGlobMeta(tok)) {
      const normalized = tok.endsWith('/') ? `${tok}**` : tok;
      excludes.push(`:!(glob)${normalized.includes('/') ? normalized : `**/${normalized}`}`);
    } else {
      const clean = tok.replace(/\/+$/, '');
      if (!clean) continue;
      if (clean.includes('/')) {
        excludes.push(`:!(glob)${clean}/**`, `:!(glob)${clean}`);
      } else {
        excludes.push(`:!(glob)**/${clean}/**`, `:!(glob)**/${clean}`);
      }
    }
  }

  if (includes.length === 0) {
    return excludes.length > 0 ? ['.', ...excludes] : ['.'];
  }
  return [...includes, ...excludes];
}

function escapeRegExpLiteral(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function buildSearchRegex(
  query: string,
  opts: { caseSensitive: boolean; wholeWord: boolean; useRegex: boolean },
): RegExp {
  const base = opts.useRegex ? query : escapeRegExpLiteral(query);
  const pattern = opts.wholeWord
    ? `(?<![A-Za-z0-9_])(?:${base})(?![A-Za-z0-9_])`
    : base;
  const flags = opts.caseSensitive ? 'g' : 'gi';
  return new RegExp(pattern, flags);
}

function findLineMatchRanges(
  line: string,
  query: string,
  opts: { caseSensitive: boolean; wholeWord: boolean; useRegex: boolean },
): Array<[number, number]> {
  const re = buildSearchRegex(query, opts);
  const ranges: Array<[number, number]> = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(line)) !== null) {
    const start = m.index;
    const len = m[0].length;
    if (len === 0) {
      re.lastIndex = start + 1;
      if (re.lastIndex > line.length) break;
      continue;
    }
    ranges.push([start, start + len]);
    if (ranges.length >= 50) break;
  }
  return ranges;
}

function clipPreviewWithRanges(
  line: string,
  ranges: Array<[number, number]>,
  maxLen = 180,
): { preview: string; ranges: Array<[number, number]> } {
  const leadingMatch = line.match(/^[ \t]+/);
  const leadingLen = leadingMatch ? leadingMatch[0].length : 0;
  const firstMatchStart = ranges.length > 0 ? ranges[0][0] : leadingLen;
  const trimLeft = Math.min(leadingLen, firstMatchStart);

  let text = line.slice(trimLeft);
  let shifted = ranges
    .map(([s, e]): [number, number] => [s - trimLeft, e - trimLeft])
    .filter(([s, e]) => e > 0 && s < text.length);

  if (text.length <= maxLen) {
    return { preview: text, ranges: shifted };
  }

  const focus = shifted.length > 0 ? shifted[0][0] : 0;
  const windowStart = focus > 40 ? Math.max(0, focus - 36) : 0;
  const hasPrefix = windowStart > 0;
  const available = maxLen - (hasPrefix ? 1 : 0);
  const windowEnd = Math.min(text.length, windowStart + available - 1);
  const hasSuffix = windowEnd < text.length;

  const sliceEnd = hasSuffix ? windowEnd : text.length;
  const snippet = `${hasPrefix ? '…' : ''}${text.slice(windowStart, sliceEnd)}${hasSuffix ? '…' : ''}`;
  const offset = (hasPrefix ? 1 : 0) - windowStart;
  const maxBodyEnd = (hasPrefix ? 1 : 0) + (sliceEnd - windowStart);

  const remapped: Array<[number, number]> = [];
  for (const [s, e] of shifted) {
    const ns = Math.max(hasPrefix ? 1 : 0, s + offset);
    const ne = Math.min(maxBodyEnd, e + offset);
    if (ne > ns) remapped.push([ns, ne]);
  }
  return { preview: snippet, ranges: remapped };
}

async function searchProjectContent(
  repoRoot: string,
  opts: {
    query: string;
    caseSensitive?: boolean;
    wholeWord?: boolean;
    useRegex?: boolean;
    includeGlob?: string;
    excludeGlob?: string;
    maxMatches?: number;
  },
): Promise<ContentSearchResult> {
  const query = opts.query ?? '';
  if (!query.trim()) {
    return { query, files: [], totalFiles: 0, totalMatches: 0, truncated: false };
  }

  const caseSensitive = Boolean(opts.caseSensitive);
  const wholeWord = Boolean(opts.wholeWord);
  const useRegex = Boolean(opts.useRegex);
  const maxMatches = Math.min(Math.max(Math.floor(opts.maxMatches || 300), 1), 1000);
  const maxFiles = 200;
  const maxPerFile = 50;

  if (useRegex) {
    try {
      buildSearchRegex(query, { caseSensitive, wholeWord, useRegex: true });
    } catch (err) {
      throw new Error(`正则表达式语法错误：${formatErrorMessage(err)}`);
    }
  }

  const pathspecs = normalizeSearchPathspecs(opts.includeGlob, opts.excludeGlob);
  const gitArgs = [
    '-c',
    'core.quotepath=false',
    'grep',
    '-n',
    '-I',
    '--untracked',
    '--null',
    useRegex ? '-E' : '-F',
  ];
  if (!caseSensitive) gitArgs.push('-i');
  if (wholeWord) gitArgs.push('-w');
  gitArgs.push(`--max-count=${maxPerFile}`, '-e', query, '--', ...pathspecs);

  const [grepResult, overview] = await Promise.all([
    new Promise<{ groups: ContentSearchFileGroup[]; totalMatches: number; truncated: boolean }>((resolve, reject) => {
      const child = spawn(GIT_BIN, gitArgs, {
        cwd: repoRoot,
        env: buildGitEnv(false),
        windowsHide: true,
      });

      const groupMap = new Map<string, ContentSearchFileGroup>();
      const orderedGroups: ContentSearchFileGroup[] = [];
      let totalMatches = 0;
      let truncated = false;
      let abortedEarly = false;
      let stdoutRemainder = '';
      let stderrText = '';
      let settled = false;

      const finishResolve = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ groups: orderedGroups, totalMatches, truncated });
      };

      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      };

      const timer = setTimeout(() => {
        if (!settled) {
          abortedEarly = true;
          truncated = true;
          try {
            child.kill();
          } catch {
            // ignore
          }
          finishResolve();
        }
      }, 15_000);

      const processLine = (rawLine: string) => {
        if (!rawLine || abortedEarly) return;
        const firstNull = rawLine.indexOf('\0');
        if (firstNull < 0) return;
        const secondNull = rawLine.indexOf('\0', firstNull + 1);
        if (secondNull < 0) return;

        const filePath = rawLine.slice(0, firstNull);
        const lineNo = Number(rawLine.slice(firstNull + 1, secondNull));
        const lineText = rawLine.slice(secondNull + 1);
        if (!filePath || !Number.isFinite(lineNo) || lineNo <= 0) return;

        let group = groupMap.get(filePath);
        if (!group) {
          if (orderedGroups.length >= maxFiles) {
            truncated = true;
            abortedEarly = true;
            try {
              child.kill();
            } catch {
              // ignore
            }
            return;
          }
          group = {
            path: filePath,
            status: '',
            matches: [],
            totalInFile: 0,
            truncatedInFile: false,
          };
          groupMap.set(filePath, group);
          orderedGroups.push(group);
        }

        group.totalInFile += 1;
        if (group.matches.length >= maxPerFile) {
          group.truncatedInFile = true;
          return;
        }

        if (totalMatches >= maxMatches) {
          truncated = true;
          abortedEarly = true;
          try {
            child.kill();
          } catch {
            // ignore
          }
          return;
        }

        let ranges: Array<[number, number]> = [];
        try {
          ranges = findLineMatchRanges(lineText, query, { caseSensitive, wholeWord, useRegex });
        } catch {
          ranges = [];
        }
        const firstCol = ranges.length > 0 ? ranges[0][0] + 1 : 1;
        const clipped = clipPreviewWithRanges(lineText, ranges);

        group.matches.push({
          lineNo,
          column: firstCol,
          preview: clipped.preview,
          ranges: clipped.ranges,
        });
        totalMatches += 1;
        if (group.matches.length >= maxPerFile) {
          group.truncatedInFile = true;
        }
      };

      child.stdout?.on('data', (chunk: Buffer | string) => {
        if (abortedEarly) return;
        stdoutRemainder += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        let nlIdx: number;
        while ((nlIdx = stdoutRemainder.indexOf('\n')) !== -1) {
          const rawLine = stdoutRemainder.slice(0, nlIdx).replace(/\r$/, '');
          stdoutRemainder = stdoutRemainder.slice(nlIdx + 1);
          processLine(rawLine);
          if (abortedEarly) {
            stdoutRemainder = '';
            break;
          }
        }
      });

      child.stderr?.on('data', (chunk: Buffer | string) => {
        if (stderrText.length < 4000) {
          stderrText += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        }
      });

      child.on('error', (err) => {
        finishReject(err instanceof Error ? err : new Error(String(err)));
      });

      child.on('close', (code) => {
        if (!abortedEarly && stdoutRemainder) {
          processLine(stdoutRemainder.replace(/\r$/, ''));
          stdoutRemainder = '';
        }
        if (abortedEarly) {
          finishResolve();
          return;
        }
        if (code === 0) {
          finishResolve();
          return;
        }
        if (code === 1 && stderrText.trim() === '') {
          finishResolve();
          return;
        }
        finishReject(new Error(localizeGitError(stderrText.trim() || '全局搜索失败')));
      });
    }),
    getRepoOverview(repoRoot),
  ]);

  const statusMap = new Map<string, TreeFileEntry['status']>();
  for (const ch of overview.changes) {
    statusMap.set(ch.path, statusFromChange(ch));
  }
  for (const group of grepResult.groups) {
    group.status = statusMap.get(group.path) || '';
  }

  return {
    query,
    files: grepResult.groups,
    totalFiles: grepResult.groups.length,
    totalMatches: grepResult.totalMatches,
    truncated: grepResult.truncated,
  };
}

async function getCommitDetail(repoRoot: string, sha: string, onlyFile?: string, diffOnly = false) {
  const cleanSha = sanitizeGitRefArg(sha, '提交号');
  if (diffOnly) {
    const diffArgs = ['show', '-m', '--first-parent', '--format=', '--patch', cleanSha];
    if (onlyFile) diffArgs.push('--', onlyFile);
    const diffRaw = await runGit(repoRoot, diffArgs);
    const { diff, truncated } = clipDiff(diffRaw.trim() || '（该次提交没有文本代码变更，可能为空提交或仅包含二进制文件）');
    return { sha: cleanSha, meta: undefined, files: [], diff, truncated };
  }

  const sep = '\x1f';
  let meta = {
    sha: cleanSha,
    shortSha: cleanSha.slice(0, 7),
    author: '',
    email: '',
    dateStr: '',
    relativeDate: '',
    subject: '',
    body: '',
    parents: [] as string[],
  };

  try {
    const metaRaw = await runGit(repoRoot, [
      'show',
      '-s',
      `--pretty=format:%H${sep}%h${sep}%P${sep}%an${sep}%ae${sep}%at${sep}%s${sep}%b`,
      cleanSha,
    ]);
    const parts = metaRaw.split(sep);
    if (parts.length >= 7) {
      const ts = Number(parts[5]) || 0;
      meta = {
        sha: parts[0] || cleanSha,
        shortSha: parts[1] || cleanSha.slice(0, 7),
        parents: (parts[2] || '').trim().split(/\s+/).filter(Boolean),
        author: parts[3] || '',
        email: parts[4] || '',
        dateStr: formatDateShort(ts),
        relativeDate: formatRelativeTime(ts),
        subject: parts[6] || '',
        body: (parts[7] || '').trim(),
      };
    }
  } catch {
    // ignore
  }

  const isMerge = meta.parents.length > 1;
  const statArgs = isMerge
    ? ['show', '-m', '--first-parent', '--numstat', '--format=', cleanSha]
    : ['show', '--numstat', '--format=', cleanSha];
  const diffArgs = isMerge
    ? ['show', '-m', '--first-parent', '--format=', '--patch', cleanSha]
    : ['show', '--format=', '--patch', cleanSha];
  if (onlyFile) {
    statArgs.push('--', onlyFile);
    diffArgs.push('--', onlyFile);
  }

  const [statOut, diffRaw] = await Promise.all([
    runGit(repoRoot, statArgs),
    runGit(repoRoot, diffArgs),
  ]);
  const files: Array<{ path: string; additions: number; deletions: number }> = [];
  for (const line of statOut.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [a, d, ...rest] = line.split('\t');
    const p = rest.join('\t').trim();
    if (!p) continue;
    files.push({
      path: p,
      additions: a === '-' ? 0 : Number(a) || 0,
      deletions: d === '-' ? 0 : Number(d) || 0,
    });
  }

  const { diff, truncated } = clipDiff(diffRaw.trim() || '（该次提交没有文本代码变更，可能为空提交或仅包含二进制文件）');
  return { sha: meta.sha, meta, files, diff, truncated };
}

async function getWorkingFileDiff(repoRoot: string, relPath: string, staged: boolean) {
  const abs = resolveSafeRepoPath(repoRoot, relPath);
  if (staged) {
    const raw = await runGit(repoRoot, ['diff', '--cached', '--', relPath]);
    const { diff, truncated } = clipDiff(raw || '（该文件暂无未提交的文本差异，或为二进制文件）');
    return { path: relPath, untracked: false, diff, truncated };
  }

  const [untrackedOut, rawDiff] = await Promise.all([
    runGit(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z', '--', relPath]).catch(() => ''),
    runGit(repoRoot, ['diff', '--', relPath]).catch(() => ''),
  ]);
  const untrackedList = untrackedOut.split('\0').filter(Boolean);
  if (untrackedList.includes(relPath)) {
    if (!fs.existsSync(abs)) {
      return {
        path: relPath,
        untracked: true,
        diff: '（该未跟踪文件已不存在于工作区）',
        truncated: false,
      };
    }
    const stat = fs.statSync(abs);
    if (!stat.isFile()) {
      return {
        path: relPath,
        untracked: true,
        diff: '（该未跟踪路径为目录或子模块，暂不支持文本差异预览）',
        truncated: false,
      };
    }
    if (stat.size > 512 * 1024) {
      return {
        path: relPath,
        untracked: true,
        diff: `（未跟踪文件体积过大：${(stat.size / 1024).toFixed(1)} KB，超过 512 KB 预览上限）`,
        truncated: true,
      };
    }
    const buf = fs.readFileSync(abs);
    const probeLen = Math.min(buf.length, 8192);
    if (buf.subarray(0, probeLen).includes(0)) {
      return {
        path: relPath,
        untracked: true,
        diff: '（检测到二进制文件，暂不支持文本差异预览）',
        truncated: false,
      };
    }
    const content = buf.toString('utf8');
    const allLines = content.split(/\r?\n/);
    const synthetic = allLines
      .slice(0, 450)
      .map((l) => `+${l}`)
      .join('\n');
    return {
      path: relPath,
      untracked: true,
      diff: `diff --git a/${relPath} b/${relPath}\nnew file mode 100644\n--- /dev/null\n+++ b/${relPath}\n@@ -0,0 +1 @@\n${synthetic}`,
      truncated: allLines.length > 450,
    };
  }

  const { diff, truncated } = clipDiff(rawDiff || '（该文件暂无未提交的文本差异，或为二进制文件）');
  return { path: relPath, untracked: false, diff, truncated };
}

async function getFileBlame(
  repoRoot: string,
  relPath: string,
  focusLine?: number,
): Promise<{ filePath: string; lines: BlameLine[]; truncated: boolean }> {
  const raw = await runGit(repoRoot, ['blame', '--line-porcelain', '--', relPath]);
  const rawLines = raw.split(/\r?\n/);
  const result: BlameLine[] = [];
  const commitCache = new Map<string, { author: string; timestamp: number; summary: string }>();

  let i = 0;
  const maxLines = 1800;
  const windowStart = focusLine && focusLine > 1400 ? Math.max(1, focusLine - 500) : 1;
  let truncated = false;

  while (i < rawLines.length) {
    const header = rawLines[i];
    if (!header) {
      i += 1;
      continue;
    }
    const headerMatch = header.match(/^([0-9a-f]{40})\s+\d+\s+(\d+)/);
    if (!headerMatch) {
      i += 1;
      continue;
    }

    const sha = headerMatch[1];
    const lineNo = Number(headerMatch[2]);
    let author = commitCache.get(sha)?.author || '';
    let timestamp = commitCache.get(sha)?.timestamp || 0;
    let summary = commitCache.get(sha)?.summary || '';
    let code = '';

    i += 1;
    while (i < rawLines.length) {
      const l = rawLines[i];
      if (l.startsWith('\t')) {
        code = l.slice(1);
        i += 1;
        break;
      }
      if (l.startsWith('author ')) author = l.slice(7);
      else if (l.startsWith('author-time ')) timestamp = Number(l.slice(12)) || 0;
      else if (l.startsWith('summary ')) summary = l.slice(8);
      i += 1;
    }

    commitCache.set(sha, { author, timestamp, summary });
    const isUncommitted = /^0+$/.test(sha);

    if (lineNo < windowStart) {
      truncated = true;
      continue;
    }

    if (result.length < maxLines) {
      result.push({
        lineNo,
        sha,
        shortSha: isUncommitted ? '未提交' : sha.slice(0, 7),
        author: isUncommitted ? '未提交修改' : author,
        timestamp,
        relativeDate: isUncommitted ? '工作区' : formatRelativeTime(timestamp),
        summary: isUncommitted ? '尚未提交的本地改动' : summary,
        code,
        isUncommitted,
      });
    } else {
      truncated = true;
    }
  }

  return { filePath: relPath, lines: result, truncated };
}

function getUntrackedFileLines(
  repoRoot: string,
  relPath: string,
  focusLine?: number,
): { filePath: string; lines: BlameLine[]; truncated: boolean } | null {
  try {
    const absPath = resolveSafeRepoPath(repoRoot, relPath);
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return null;
    const buf = fs.readFileSync(absPath);
    if (buf.includes(0)) return null;
    const text = buf.toString('utf8');
    const allLines = text.split(/\r?\n/);
    const maxLines = 1800;
    const windowStart = focusLine && focusLine > 1400 ? Math.max(1, focusLine - 500) : 1;
    const startIdx = windowStart - 1;
    const endIdx = Math.min(allLines.length, startIdx + maxLines);
    const truncated = startIdx > 0 || endIdx < allLines.length;
    const sha = '0'.repeat(40);
    const lines: BlameLine[] = [];
    for (let idx = startIdx; idx < endIdx; idx += 1) {
      lines.push({
        lineNo: idx + 1,
        sha,
        shortSha: '未跟踪',
        author: '未跟踪文件',
        timestamp: 0,
        relativeDate: '工作区',
        summary: '尚未加入 Git 版本控制的新文件',
        code: allLines[idx],
        isUncommitted: true,
      });
    }
    return { filePath: relPath, lines, truncated };
  } catch {
    return null;
  }
}

async function getBranchesTagsStashes(repoRoot: string) {
  const sep = '\x1f';
  const [refsRaw, mergedRaw, tagsRaw, stashRaw, authorsRaw] = await Promise.all([
    runGit(repoRoot, [
      'for-each-ref',
      '--sort=-committerdate',
      `--format=%(refname)${sep}%(refname:short)${sep}%(objectname:short)${sep}%(committerdate:unix)${sep}%(HEAD)${sep}%(upstream:short)${sep}%(upstream:track)${sep}%(subject)`,
      'refs/heads',
      'refs/remotes',
    ]).catch(() => ''),
    runGit(repoRoot, ['branch', '--merged', 'HEAD', '--format=%(refname:short)']).catch(() => ''),
    runGit(repoRoot, [
      'tag',
      '-l',
      '--sort=-creatordate',
      `--format=%(refname:short)${sep}%(objectname)${sep}%(objectname:short)${sep}%(creatordate:unix)${sep}%(subject)`,
    ]).catch(() => ''),
    runGit(repoRoot, ['stash', 'list', `--pretty=format:%gd${sep}%ct${sep}%gs`]).catch(() => ''),
    runGit(repoRoot, ['shortlog', '-sne', '--all'], { timeoutMs: 8_000 }).catch(() => ''),
  ]);

  const mergedSet = new Set(
    mergedRaw
      .split(/\r?\n/)
      .map((s) => s.trim())
      .filter(Boolean),
  );

  const localBranches: Array<{
    current: boolean;
    name: string;
    shortSha: string;
    timestamp: number;
    relativeDate: string;
    subject: string;
    merged: boolean;
    upstream: string;
    ahead: number;
    behind: number;
    upstreamGone: boolean;
    unpublished: boolean;
  }> = [];

  const remoteBranches: Array<{
    name: string;
    shortName: string;
    shortSha: string;
    timestamp: number;
    relativeDate: string;
    subject: string;
  }> = [];

  for (const line of refsRaw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [fullRef, shortName, shortSha, tsRaw, headMark, upstreamShort, upstreamTrack, ...subjParts] = line.split(sep);
    if (!fullRef || fullRef.endsWith('/HEAD')) continue;
    const ts = Number(tsRaw) || 0;
    const subject = subjParts.join(sep);

    if (fullRef.startsWith('refs/heads/')) {
      const track = upstreamTrack || '';
      const am = track.match(/ahead (\d+)/);
      const bhm = track.match(/behind (\d+)/);
      const upstreamGone = /\bgone\b/.test(track);
      localBranches.push({
        current: headMark === '*',
        name: shortName,
        shortSha,
        timestamp: ts,
        relativeDate: formatRelativeTime(ts),
        subject,
        merged: mergedSet.has(shortName),
        upstream: (upstreamShort || '').trim(),
        ahead: am ? Number(am[1]) : 0,
        behind: bhm ? Number(bhm[1]) : 0,
        upstreamGone,
        unpublished: false,
      });
    } else if (fullRef.startsWith('refs/remotes/')) {
      const slashIdx = shortName.indexOf('/');
      remoteBranches.push({
        name: shortName,
        shortName: slashIdx > 0 ? shortName.slice(slashIdx + 1) : shortName,
        shortSha,
        timestamp: ts,
        relativeDate: formatRelativeTime(ts),
        subject,
      });
    }
  }

  // Enrich local branches without explicit upstream (match origin/<name> or mark unpublished)
  if (remoteBranches.length > 0) {
    const remoteByShort = new Map<string, string>();
    for (const rb of remoteBranches) {
      if (!remoteByShort.has(rb.shortName) || rb.name.startsWith('origin/')) {
        remoteByShort.set(rb.shortName, rb.name);
      }
    }
    const unmatchedWithRemote: Array<{ item: (typeof localBranches)[number]; remoteRef: string }> = [];
    for (const lb of localBranches) {
      if (lb.upstream) continue;
      const matched = remoteByShort.get(lb.name);
      if (matched) {
        lb.upstream = matched;
        if (unmatchedWithRemote.length < 15) {
          unmatchedWithRemote.push({ item: lb, remoteRef: matched });
        }
      } else {
        lb.unpublished = true;
      }
    }
    if (unmatchedWithRemote.length > 0) {
      await Promise.all(
        unmatchedWithRemote.map(async ({ item, remoteRef }) => {
          const lrRaw = await runGit(repoRoot, [
            'rev-list',
            '--left-right',
            '--count',
            `refs/heads/${item.name}...refs/remotes/${remoteRef}`,
          ]).catch(() => '');
          const parts = lrRaw.trim().split(/\s+/);
          if (parts.length >= 2) {
            item.ahead = Number(parts[0]) || 0;
            item.behind = Number(parts[1]) || 0;
          }
        }),
      );
    }
  }

  const tags = tagsRaw
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(0, 80)
    .map((line) => {
      const [name, fullSha, sha, ts, ...subj] = line.split(sep);
      return {
        name,
        sha: fullSha,
        shortSha: sha,
        relativeDate: formatRelativeTime(Number(ts) || 0),
        subject: subj.join(sep),
      };
    });

  const stashes = stashRaw
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [ref, ts, ...msg] = line.split(sep);
      return {
        ref,
        relativeDate: formatRelativeTime(Number(ts) || 0),
        message: localizeStashMessage(msg.join(sep)),
      };
    });

  const authors: Array<{ name: string; email: string; count: number }> = [];
  const seenAuthorKeys = new Set<string>();
  for (const line of authorsRaw.split(/\r?\n/)) {
    const m = line.match(/^\s*(\d+)\s+(.+?)\s+<([^>]+)>\s*$/);
    if (!m) continue;
    const count = Number(m[1]) || 0;
    const name = m[2].trim();
    const email = m[3].trim();
    const key = `${name.toLowerCase()}|${email.toLowerCase()}`;
    if (!name || seenAuthorKeys.has(key)) continue;
    seenAuthorKeys.add(key);
    authors.push({ name, email, count });
    if (authors.length >= 80) break;
  }

  return { localBranches, remoteBranches, tags, stashes, authors };
}

async function getReflogEntries(repoRoot: string, limit = 15) {
  const safeLimit = Math.min(Math.max(Math.floor(limit || 15), 1), 50);
  const sep = '\x1f';
  const raw = await runGit(repoRoot, [
    'reflog',
    '-n',
    String(safeLimit),
    `--pretty=format:%H${sep}%h${sep}%gd${sep}%ct${sep}%gs`,
  ]).catch(() => '');

  const entries = raw
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      const [sha, shortSha, selector, tsRaw, ...actionParts] = line.split(sep);
      const ts = Number(tsRaw) || 0;
      return {
        sha,
        shortSha,
        selector,
        timestamp: ts,
        relativeDate: formatRelativeTime(ts),
        dateStr: formatDateShort(ts),
        action: actionParts.join(sep),
      };
    });
  return { entries };
}

async function compareBranches(repoRoot: string, rawBaseRef: string, rawCompareRef: string, filePath?: string) {
  const baseRef = sanitizeGitRefArg(rawBaseRef, '基准分支');
  const compareRef = sanitizeGitRefArg(rawCompareRef, '对比分支');
  await Promise.all([
    runGit(repoRoot, ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`]),
    runGit(repoRoot, ['rev-parse', '--verify', '--quiet', `${compareRef}^{commit}`]),
  ]);

  if (filePath) {
    let diffRaw = '';
    try {
      diffRaw = await runGit(repoRoot, ['diff', `${baseRef}...${compareRef}`, '--', filePath]);
    } catch {
      diffRaw = await runGit(repoRoot, ['diff', `${baseRef}..${compareRef}`, '--', filePath]);
    }
    const { diff, truncated } = clipDiff(diffRaw.trim() || '（该文件在对比范围内无文本差异，或为二进制文件）');
    return { baseRef, compareRef, filePath, diff, truncated };
  }

  const sep = '\x1f';
  const recSep = '\x1e';
  const [aheadCountRaw, behindCountRaw, logRaw, statRaw] = await Promise.all([
    runGit(repoRoot, ['rev-list', '--count', `${baseRef}..${compareRef}`]).catch(() => '0'),
    runGit(repoRoot, ['rev-list', '--count', `${compareRef}..${baseRef}`]).catch(() => '0'),
    runGit(repoRoot, [
      'log',
      '-n',
      '220',
      `${baseRef}..${compareRef}`,
      `--pretty=format:%H${sep}%h${sep}%P${sep}%an${sep}%ae${sep}%at${sep}%s${sep}%D${recSep}`,
    ]).catch(() => ''),
    runGit(repoRoot, ['diff', '--numstat', `${baseRef}...${compareRef}`]).catch(() =>
      runGit(repoRoot, ['diff', '--numstat', `${baseRef}..${compareRef}`]).catch(() => ''),
    ),
  ]);

  const commits = parseCommitLogOutput(logRaw);
  const files: Array<{ path: string; additions: number; deletions: number }> = [];
  const dirAgg = new Map<string, { dir: string; fileCount: number; additions: number; deletions: number }>();
  let totalAdditions = 0;
  let totalDeletions = 0;

  for (const line of statRaw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [a, d, ...rest] = line.split('\t');
    const p = rest.join('\t').trim();
    if (!p) continue;
    const additions = a === '-' ? 0 : Number(a) || 0;
    const deletions = d === '-' ? 0 : Number(d) || 0;
    totalAdditions += additions;
    totalDeletions += deletions;
    files.push({ path: p, additions, deletions });

    const topDir = p.includes('/') ? p.split('/')[0] : '（根目录）';
    const cur = dirAgg.get(topDir) || { dir: topDir, fileCount: 0, additions: 0, deletions: 0 };
    cur.fileCount += 1;
    cur.additions += additions;
    cur.deletions += deletions;
    dirAgg.set(topDir, cur);
  }

  const dirSummary = Array.from(dirAgg.values()).sort((a, b) => b.fileCount - a.fileCount);
  return {
    baseRef,
    compareRef,
    totalCommits: Number(aheadCountRaw.trim()) || commits.length,
    reverseCommits: Number(behindCountRaw.trim()) || 0,
    commits,
    files,
    dirSummary,
    totalAdditions,
    totalDeletions,
  };
}

async function getFileConflicts(repoRoot: string, relPath: string) {
  const abs = resolveSafeRepoPath(repoRoot, relPath);
  const [overview, stOut] = await Promise.all([
    getRepoOverview(repoRoot),
    runGit(repoRoot, ['status', '--porcelain=v1', '--', relPath]).catch(() => ''),
  ]);
  const line = stOut.split(/\r?\n/).find(Boolean) || '';
  const xy = line.length >= 2 ? line.slice(0, 2) : '';
  const exists = fs.existsSync(abs);

  if (!exists) {
    return {
      filePath: relPath,
      xy,
      exists: false,
      isBinary: false,
      mergeState: overview.mergeState,
      blocks: [],
    };
  }

  const buf = fs.readFileSync(abs);
  if (buf.includes(0)) {
    return {
      filePath: relPath,
      xy,
      exists: true,
      isBinary: true,
      mergeState: overview.mergeState,
      blocks: [],
    };
  }

  const rawText = buf.toString('utf8');
  const { blocks } = parseConflictsFromText(rawText);
  return {
    filePath: relPath,
    xy,
    exists: true,
    isBinary: false,
    mergeState: overview.mergeState,
    blocks,
  };
}

async function buildInitialSnapshot(
  preferredPath?: string,
  initialFile?: string,
  opts?: { remember?: boolean },
) {
  let targetDir = preferredPath;
  if (targetDir && fs.existsSync(targetDir)) {
    const root = findGitRootSync(targetDir) || (await resolveGitRoot(targetDir));
    if (root) targetDir = root;
  }
  const { repos, activeRepo } = getDiscoveredRepos(targetDir, opts);
  const { bypassProxy } = getGitPrefs();
  if (!activeRepo) {
    return { repos, overview: null, bypassProxy, initialFile: initialFile || null };
  }
  const overview = await getRepoOverview(activeRepo);
  return { repos, overview, bypassProxy, initialFile: initialFile || null };
}

const server = new McpServer(
  { name: 'wave-gitless', version: '1.0.0' },
  { capabilities: { resources: {}, tools: {} } },
);

server.registerResource(
  'Wave GitLess 面板',
  APP_URI,
  {
    description: 'Wave GitLess 面板（分支图谱、项目目录与逐行追溯、工作区差异、双分支发版对比、冲突拆弹与 Reflog 恢复）',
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
      { type: 'aux_pane', title: 'Wave GitLess' },
      { type: 'global', title: 'Wave GitLess' },
    ],
  },
};
const APP_ONLY_META = { ui: { visibility: ['app'] } };

server.registerTool(
  'open_gitless_panel',
  {
    title: 'Wave GitLess',
    description: '打开 Wave GitLess 可视化面板（分支图谱、目录懒加载与逐行追溯、并排差异与 Hunk 级控制、双分支发版对比、冲突拆弹器、提交前质检与 Reflog 恢复）。',
    inputSchema: {
      repoPath: z.string().optional().describe('可选：代码仓库根目录路径'),
      initialFile: z.string().optional().describe('可选：打开后直接查看逐行追溯的相对文件路径'),
    },
    _meta: PANE_META,
  },
  async ({ repoPath, initialFile }) => {
    const snap = await buildInitialSnapshot(repoPath, initialFile, {
      remember: true,
    });
    const summary = snap.overview
      ? `已打开 Wave GitLess：${snap.overview.repoName}（当前分支 ${snap.overview.branch}，共 ${snap.overview.changes.length} 处改动）`
      : '已打开 Wave GitLess（暂未检测到代码仓库）。';
    return { content: [{ type: 'text', text: summary }], structuredContent: snap };
  },
);

server.registerTool(
  'app_get_overview',
  {
    title: '获取仓库概览',
    inputSchema: {
      repoPath: z.string().optional(),
      persist: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ repoPath, persist }) => {
    const snap = await buildInitialSnapshot(repoPath, undefined, {
      remember: Boolean(persist),
    });
    return { content: [{ type: 'text', text: '完成' }], structuredContent: snap };
  },
);

server.registerTool(
  'app_sync_remote_status',
  {
    title: '后台同步远端提交状态',
    inputSchema: {
      repoPath: z.string(),
      force: z.boolean().optional(),
      bypassProxy: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ repoPath, force, bypassProxy }) => {
    try {
      const syncRes = await syncRemoteStatusForRepo(repoPath, {
        force: Boolean(force),
        bypassProxy,
      });
      const snap = await buildInitialSnapshot(repoPath, undefined, { remember: false });
      return {
        content: [{ type: 'text', text: syncRes.fetched ? 'fetched' : syncRes.error ? 'error' : 'cached' }],
        structuredContent: {
          ...snap,
          fetched: syncRes.fetched,
          skipped: Boolean(syncRes.skipped),
          syncError: syncRes.error || '',
          lastFetchedAt: syncRes.lastFetchedAt,
        },
      };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: formatErrorMessage(err) }] };
    }
  },
);

server.registerTool('app_pick_repo', { title: '选择仓库目录', inputSchema: {}, _meta: APP_ONLY_META }, async () => {
  const picked = await pickFolder('请选择本地代码仓库目录');
  if (picked) {
    const root = findGitRootSync(picked) || (await resolveGitRoot(picked));
    if (!root) return { isError: true, content: [{ type: 'text', text: `所选目录不是有效的代码仓库：${picked}` }] };
    rememberPath(DATA_DIR, root);
    const snap = await buildInitialSnapshot(root, undefined, { remember: false });
    return { content: [{ type: 'text', text: root }], structuredContent: snap };
  }
  const snap = await buildInitialSnapshot(undefined, undefined, { remember: false });
  return { content: [{ type: 'text', text: '已取消' }], structuredContent: snap };
});

server.registerTool(
  'app_get_graph',
  {
    title: '获取分支提交图谱（支持分页与高级搜索）',
    inputSchema: {
      repoPath: z.string(),
      allBranches: z.boolean().optional(),
      branch: z.string().optional(),
      query: z.string().optional(),
      grep: z.string().optional(),
      author: z.string().optional(),
      pickaxe: z.string().optional(),
      pickaxeMode: z.enum(['diff', 'count']).optional(),
      regex: z.boolean().optional(),
      caseSensitive: z.boolean().optional(),
      since: z.string().optional(),
      until: z.string().optional(),
      noMerges: z.boolean().optional(),
      pathFilter: z.string().optional(),
      skip: z.number().int().nonnegative().optional(),
      limit: z.number().int().min(1).max(500).optional(),
      filePath: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({
    repoPath,
    allBranches,
    branch,
    query,
    grep,
    author,
    pickaxe,
    pickaxeMode,
    regex,
    caseSensitive,
    since,
    until,
    noMerges,
    pathFilter,
    skip,
    limit,
    filePath,
  }) => {
    try {
      const data = await getCommitGraph(repoPath, {
        allBranches: allBranches !== false,
        branch,
        query,
        grep,
        author,
        pickaxe,
        pickaxeMode,
        regex,
        caseSensitive,
        since,
        until,
        noMerges,
        pathFilter,
        skip: skip || 0,
        limit: limit || 100,
        filePath,
      });
      return { content: [{ type: 'text', text: '完成' }], structuredContent: data };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: formatErrorMessage(err) }] };
    }
  },
);

server.registerTool(
  'app_list_dir',
  {
    title: '懒加载单层目录子项',
    inputSchema: { repoPath: z.string(), dirPath: z.string().optional() },
    _meta: APP_ONLY_META,
  },
  async ({ repoPath, dirPath }) => {
    try {
      const data = await listDirectoryEntries(repoPath, dirPath);
      return { content: [{ type: 'text', text: '完成' }], structuredContent: data };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: formatErrorMessage(err) }] };
    }
  },
);

server.registerTool(
  'app_search_files',
  {
    title: '服务端模糊检索项目文件',
    inputSchema: { repoPath: z.string(), query: z.string(), limit: z.number().int().min(1).max(500).optional() },
    _meta: APP_ONLY_META,
  },
  async ({ repoPath, query, limit }) => {
    try {
      const data = await searchProjectFiles(repoPath, query, limit);
      return { content: [{ type: 'text', text: '完成' }], structuredContent: data };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: formatErrorMessage(err) }] };
    }
  },
);

server.registerTool(
  'app_search_content',
  {
    title: '服务端全局关键字检索项目代码',
    inputSchema: {
      repoPath: z.string(),
      query: z.string(),
      caseSensitive: z.boolean().optional(),
      wholeWord: z.boolean().optional(),
      useRegex: z.boolean().optional(),
      includeGlob: z.string().optional(),
      excludeGlob: z.string().optional(),
      maxMatches: z.number().int().min(1).max(1000).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ repoPath, query, caseSensitive, wholeWord, useRegex, includeGlob, excludeGlob, maxMatches }) => {
    try {
      const data = await searchProjectContent(repoPath, {
        query,
        caseSensitive,
        wholeWord,
        useRegex,
        includeGlob,
        excludeGlob,
        maxMatches,
      });
      return { content: [{ type: 'text', text: '完成' }], structuredContent: data };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: formatErrorMessage(err) }] };
    }
  },
);

server.registerTool(
  'app_get_commit_detail',
  {
    title: '获取提交详情与差异',
    inputSchema: {
      repoPath: z.string(),
      sha: z.string(),
      onlyFile: z.string().optional(),
      diffOnly: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ repoPath, sha, onlyFile, diffOnly }) => {
    try {
      const detail = await getCommitDetail(repoPath, sha, onlyFile, Boolean(diffOnly));
      return { content: [{ type: 'text', text: '完成' }], structuredContent: detail };
    } catch (err) {
      const e = err as { stderr?: string; stdout?: string; message?: string };
      const rawMsg = (e.stderr || e.stdout || e.message || String(err)).trim();
      return { isError: true, content: [{ type: 'text', text: localizeGitError(rawMsg) }] };
    }
  },
);

server.registerTool(
  'app_get_working_diff',
  {
    title: '获取工作区差异',
    inputSchema: { repoPath: z.string(), filePath: z.string(), staged: z.boolean().optional() },
    _meta: APP_ONLY_META,
  },
  async ({ repoPath, filePath, staged }) => {
    try {
      const data = await getWorkingFileDiff(repoPath, filePath, Boolean(staged));
      return { content: [{ type: 'text', text: '完成' }], structuredContent: data };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: formatErrorMessage(err) }] };
    }
  },
);

server.registerTool(
  'app_get_blame',
  {
    title: '获取文件逐行追溯',
    inputSchema: {
      repoPath: z.string(),
      filePath: z.string(),
      focusLine: z.number().int().min(1).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ repoPath, filePath, focusLine }) => {
    try {
      const data = await getFileBlame(repoPath, filePath, focusLine);
      return { content: [{ type: 'text', text: '完成' }], structuredContent: data };
    } catch (err) {
      const e = err as { stderr?: string; stdout?: string; message?: string };
      const rawMsg = (e.stderr || e.stdout || e.message || String(err)).trim();
      if (/no such path|not tracked/i.test(rawMsg)) {
        const untrackedData = getUntrackedFileLines(repoPath, filePath, focusLine);
        if (untrackedData) {
          return { content: [{ type: 'text', text: '完成' }], structuredContent: untrackedData };
        }
        return {
          content: [{ type: 'text', text: '该文件尚未提交到仓库，暂无逐行追溯记录' }],
          structuredContent: { filePath, lines: [], truncated: false },
        };
      }
      return { isError: true, content: [{ type: 'text', text: localizeGitError(rawMsg) }] };
    }
  },
);

server.registerTool(
  'app_get_refs',
  { title: '获取分支标签与贮藏列表', inputSchema: { repoPath: z.string() }, _meta: APP_ONLY_META },
  async ({ repoPath }) => {
    try {
      const data = await getBranchesTagsStashes(repoPath);
      return { content: [{ type: 'text', text: '完成' }], structuredContent: data };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: localizeGitError(formatErrorMessage(err)) }] };
    }
  },
);

server.registerTool(
  'app_get_reflog',
  {
    title: '获取最近操作记录 (Reflog)',
    inputSchema: { repoPath: z.string(), limit: z.number().int().min(1).max(500).optional() },
    _meta: APP_ONLY_META,
  },
  async ({ repoPath, limit }) => {
    try {
      const data = await getReflogEntries(repoPath, limit);
      return { content: [{ type: 'text', text: '完成' }], structuredContent: data };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: localizeGitError(formatErrorMessage(err)) }] };
    }
  },
);

server.registerTool(
  'app_compare_branches',
  {
    title: '双分支发版对比',
    inputSchema: {
      repoPath: z.string(),
      baseRef: z.string(),
      compareRef: z.string(),
      filePath: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ repoPath, baseRef, compareRef, filePath }) => {
    try {
      const data = await compareBranches(repoPath, baseRef, compareRef, filePath);
      return { content: [{ type: 'text', text: '完成' }], structuredContent: data };
    } catch (err) {
      const e = err as { stderr?: string; stdout?: string; message?: string };
      const rawMsg = (e.stderr || e.stdout || e.message || String(err)).trim();
      return { isError: true, content: [{ type: 'text', text: localizeGitError(rawMsg) }] };
    }
  },
);

server.registerTool(
  'app_get_conflicts',
  {
    title: '解析合并冲突块',
    inputSchema: { repoPath: z.string(), filePath: z.string() },
    _meta: APP_ONLY_META,
  },
  async ({ repoPath, filePath }) => {
    try {
      const data = await getFileConflicts(repoPath, filePath);
      return { content: [{ type: 'text', text: '完成' }], structuredContent: data };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: formatErrorMessage(err) }] };
    }
  },
);

server.registerTool(
  'app_resolve_conflict',
  {
    title: '解决合并冲突',
    inputSchema: {
      repoPath: z.string(),
      filePath: z.string(),
      blockIndex: z.number().int().min(-1).optional(),
      resolution: z.enum(['ours', 'theirs', 'both', 'both_reverse']).optional(),
      useWholeFile: z.enum(['ours', 'theirs']).optional(),
      stageIfResolved: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ repoPath, filePath, blockIndex, resolution, useWholeFile, stageIfResolved }) => {
    try {
      const abs = resolveSafeRepoPath(repoPath, filePath);
      let staged = false;
      let notice = '';

      if (useWholeFile) {
        const flag = useWholeFile === 'ours' ? '--ours' : '--theirs';
        try {
          await runGit(repoPath, ['checkout', flag, '--', filePath]);
          await runGit(repoPath, ['add', '--', filePath]);
          staged = true;
          notice = `已采用${useWholeFile === 'ours' ? '当前分支' : '传入分支'}版本并标记为已解决：${filePath}`;
        } catch (checkoutErr) {
          // Check unmerged index stages (1=base, 2=ours, 3=theirs) to handle delete/modify conflicts safely
          const unmergedRaw = await runGit(repoPath, ['ls-files', '-u', '--', filePath]).catch(() => '');
          const presentStages = new Set<string>();
          for (const uLine of unmergedRaw.split(/\r?\n/)) {
            const m = uLine.match(/^\d+\s+[0-9a-f]+\s+([123])\t/);
            if (m) presentStages.add(m[1]);
          }
          const wantedStage = useWholeFile === 'ours' ? '2' : '3';
          if (presentStages.size > 0 && !presentStages.has(wantedStage)) {
            await runGit(repoPath, ['rm', '-f', '--', filePath]);
            staged = true;
            notice = `已按${useWholeFile === 'ours' ? '当前分支' : '传入分支'}决策删除冲突文件并标记解决：${filePath}`;
          } else {
            throw checkoutErr;
          }
        }
      } else {
        if (!fs.existsSync(abs)) throw new Error('冲突文件不存在于工作区');
        const rawText = fs.readFileSync(abs, 'utf8');
        const idx = typeof blockIndex === 'number' ? blockIndex : 0;
        const resChoice = resolution || 'ours';
        const { nextText, remainingCount } = resolveConflictInText(rawText, idx, resChoice);
        atomicWriteFileSync(abs, nextText);

        if (remainingCount === 0 && stageIfResolved !== false) {
          await runGit(repoPath, ['add', '--', filePath]);
          staged = true;
          notice = `文件 ${filePath} 的全部冲突已解决并自动暂存`;
        } else {
          notice = idx === -1 ? `已批量处理冲突（剩余 ${remainingCount} 处）` : `已处理冲突块 #${idx + 1}（剩余 ${remainingCount} 处）`;
        }
      }

      const [conflicts, snap] = await Promise.all([
        getFileConflicts(repoPath, filePath),
        buildInitialSnapshot(repoPath),
      ]);
      return {
        content: [{ type: 'text', text: notice }],
        structuredContent: {
          ...snap,
          conflicts,
          remainingCount: conflicts.blocks.length,
          staged,
          notice,
        },
      };
    } catch (err) {
      const e = err as { stderr?: string; stdout?: string; message?: string };
      const rawMsg = (e.stderr || e.stdout || e.message || String(err)).trim();
      return { isError: true, content: [{ type: 'text', text: localizeGitError(rawMsg) }] };
    }
  },
);

server.registerTool(
  'app_pre_commit_check',
  {
    title: '提交前轻量质检扫描',
    inputSchema: {
      repoPath: z.string(),
      scope: z.enum(['all', 'staged']).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ repoPath, scope }) => {
    try {
      const overview = await getRepoOverview(repoPath);
      const report = await scanDiffForPreCommitIssues(repoPath, scope || 'all', overview.changes);
      return { content: [{ type: 'text', text: report.passed ? 'passed' : 'warn' }], structuredContent: report };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: formatErrorMessage(err) }] };
    }
  },
);

server.registerTool(
  'app_git_action',
  {
    title: '执行仓库快捷操作',
    inputSchema: {
      repoPath: z.string(),
      action: z.enum([
        'stage',
        'unstage',
        'stage_all',
        'unstage_all',
        'discard_file',
        'stage_hunk',
        'unstage_hunk',
        'discard_hunk',
        'commit',
        'commit_staged',
        'commit_push',
        'pull',
        'push',
        'fetch',
        'checkout',
        'stash_checkout',
        'create_branch',
        'create_branch_at',
        'delete_branch',
        'cleanup_merged_branches',
        'merge_branch',
        'cherry_pick',
        'revert_commit',
        'reset_soft',
        'reset_hard',
        'abort_conflict',
        'create_tag',
        'create_tag_at',
        'stash_save',
        'stash_apply',
        'stash_pop',
        'stash_drop',
        'stash_show',
      ]),
      target: z.string().optional(),
      targets: z.array(z.string()).optional(),
      sha: z.string().optional(),
      checkout: z.boolean().optional(),
      hunkIndex: z.number().int().nonnegative().optional(),
      hunkHeader: z.string().optional(),
      message: z.string().optional(),
      bypassProxy: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ repoPath, action, target, targets, sha, checkout, hunkIndex, hunkHeader, message, bypassProxy }) => {
    let effectiveBypassForError: boolean | undefined;
    try {
      const prefBypass = bypassProxy ?? getGitPrefs().bypassProxy;
      const isNetworkAction = action === 'pull' || action === 'push' || action === 'commit_push' || action === 'fetch';
      const isPrivateRemote = isNetworkAction ? await detectPrivateRemote(repoPath) : false;
      const effectiveBypass = Boolean(prefBypass || isPrivateRemote);
      effectiveBypassForError = effectiveBypass;
      const proxySuffix = effectiveBypass
        ? isPrivateRemote && !prefBypass
          ? '（内网地址已自动绕过代理）'
          : '（直连，已绕过本地代理）'
        : '';
      let info = '';
      let conflictTriggered = false;
      let partialError: string | undefined;
      let warning: string | undefined;

      switch (action) {
        case 'stage':
          if (!target) throw new Error('缺少文件路径');
          await runGit(repoPath, ['add', '--', target]);
          info = `已暂存：${target}`;
          break;
        case 'unstage':
          if (!target) throw new Error('缺少文件路径');
          if (await hasHeadCommit(repoPath)) {
            await runGit(repoPath, ['reset', 'HEAD', '--', target]);
          } else {
            await runGit(repoPath, ['rm', '--cached', '--', target]);
          }
          info = `已取消暂存：${target}`;
          break;
        case 'stage_all':
          await runGit(repoPath, ['add', '-A']);
          info = '已暂存全部变更文件';
          break;
        case 'unstage_all':
          if (await hasHeadCommit(repoPath)) {
            await runGit(repoPath, ['reset', 'HEAD']);
          } else {
            await runGit(repoPath, ['rm', '--cached', '-r', '--', '.']);
          }
          info = '已取消全部已暂存文件';
          break;
        case 'discard_file': {
          if (!target) throw new Error('缺少文件路径');
          const abs = resolveSafeRepoPath(repoPath, target);
          const normTarget = target.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
          if (!normTarget || normTarget === '.' || normTarget === '.git' || normTarget.startsWith('.git/')) {
            throw new Error('不允许丢弃仓库根目录或 .git 目录');
          }
          const untrackedOut = await runGit(repoPath, ['ls-files', '--others', '--exclude-standard', '-z', '--', target]);
          const untrackedFiles = untrackedOut.split('\0').filter(Boolean);
          if (untrackedFiles.includes(target)) {
            fs.rmSync(abs, { recursive: true, force: true });
          } else {
            await runGit(repoPath, ['checkout', '--', target]);
          }
          info = `已放弃改动：${target}`;
          break;
        }
        case 'stage_hunk': {
          if (!target) throw new Error('缺少文件路径');
          const raw = await runGit(repoPath, ['diff', '--', target]);
          const patch = extractSingleHunkPatch(raw, hunkIndex ?? 0, hunkHeader);
          await runGitWithInput(repoPath, ['apply', '--cached', '--whitespace=nowarn', '-'], patch);
          info = `已暂存代码块：${target}`;
          break;
        }
        case 'unstage_hunk': {
          if (!target) throw new Error('缺少文件路径');
          const raw = await runGit(repoPath, ['diff', '--cached', '--', target]);
          const patch = extractSingleHunkPatch(raw, hunkIndex ?? 0, hunkHeader);
          await runGitWithInput(repoPath, ['apply', '--cached', '-R', '--whitespace=nowarn', '-'], patch);
          info = `已取消暂存代码块：${target}`;
          break;
        }
        case 'discard_hunk': {
          if (!target) throw new Error('缺少文件路径');
          const raw = await runGit(repoPath, ['diff', '--', target]);
          const patch = extractSingleHunkPatch(raw, hunkIndex ?? 0, hunkHeader);
          await runGitWithInput(repoPath, ['apply', '-R', '--whitespace=nowarn', '-'], patch);
          info = `已撤销代码块：${target}`;
          break;
        }
        case 'commit_staged': {
          const msg = (message || '').trim();
          if (!msg) throw new Error('请输入提交说明');
          await runGit(repoPath, ['commit', '-m', msg]);
          info = '已将暂存区改动提交到本地仓库';
          break;
        }
        case 'commit':
        case 'commit_push': {
          const msg = (message || '').trim();
          if (!msg) throw new Error('请输入提交说明');
          if (action === 'commit_push') {
            await assertNotDetachedHeadForPush(repoPath);
          }
          await runGit(repoPath, ['add', '-A']);
          await runGit(repoPath, ['commit', '-m', msg]);
          if (action === 'commit_push') {
            try {
              await pushWithUpstreamFallback(repoPath, { bypassProxy: effectiveBypass });
              markRepoFetched(repoPath);
              info = `已提交并推送到远程仓库${proxySuffix}`;
            } catch (pushErr) {
              const pe = pushErr as { stderr?: string; stdout?: string; message?: string };
              const rawPushMsg = (pe.stderr || pe.stdout || pe.message || String(pushErr)).trim();
              const localizedPushErr = localizeGitError(rawPushMsg, { bypassProxy: effectiveBypass });
              partialError = localizedPushErr;
              warning = `本地提交已成功，但推送失败：${localizedPushErr}`;
              info = warning;
            }
          } else {
            info = '已暂存全部改动并提交到本地仓库';
          }
          break;
        }
        case 'pull': {
          const pullOut = await runGit(repoPath, ['pull'], { network: true, bypassProxy: effectiveBypass });
          markRepoFetched(repoPath);
          info = `${localizePullOutput(pullOut)}${proxySuffix}`;
          break;
        }
        case 'push': {
          await pushWithUpstreamFallback(repoPath, { bypassProxy: effectiveBypass });
          markRepoFetched(repoPath);
          info = `已推送到远程仓库${proxySuffix}`;
          break;
        }
        case 'fetch':
          await runGit(repoPath, ['fetch', '--all', '--prune'], { network: true, bypassProxy: effectiveBypass });
          markRepoFetched(repoPath);
          info = `已同步远程分支与标签信息${proxySuffix}`;
          break;
        case 'checkout':
          if (!target) throw new Error('缺少目标分支名称');
          await checkoutBranchInternal(repoPath, target);
          info = `已切换到分支：${target}`;
          break;
        case 'stash_checkout': {
          if (!target) throw new Error('缺少目标分支名称');
          const stashOut = await runGit(repoPath, ['stash', 'push', '-u', '-m', `切换分支前自动贮藏 -> ${target}`]);
          const didStash = !/No local changes to save/i.test(stashOut);
          try {
            await checkoutBranchInternal(repoPath, target);
          } catch (checkoutErr) {
            if (didStash) {
              try {
                await runGit(repoPath, ['stash', 'pop']);
              } catch {
                const ce = checkoutErr as { stderr?: string; stdout?: string; message?: string };
                const rawMsg = (ce.stderr || ce.stdout || ce.message || String(checkoutErr)).trim();
                throw new Error(
                  `切换分支失败（${localizeGitError(rawMsg)}），且自动恢复贮藏失败，请前往「贮藏栈」手动恢复`,
                );
              }
            }
            throw checkoutErr;
          }
          info = didStash ? `已自动贮藏改动并切换到分支：${target}` : `已切换到分支：${target}`;
          break;
        }
        case 'create_branch': {
          const name = sanitizeNewBranchOrTagName(target || '', '分支名称');
          await runGit(repoPath, ['checkout', '-b', name]);
          info = `已新建并切换到分支：${name}`;
          break;
        }
        case 'create_branch_at': {
          const name = sanitizeNewBranchOrTagName(target || '', '分支名称');
          const commitRef = sanitizeGitRefArg(sha || 'HEAD', '提交号');
          if (checkout === false) {
            await runGit(repoPath, ['branch', name, commitRef]);
            info = `已在 ${commitRef.slice(0, 7)} 创建分支：${name}`;
          } else {
            await runGit(repoPath, ['checkout', '-b', name, commitRef]);
            info = `已基于 ${commitRef.slice(0, 7)} 新建并切换到分支：${name}`;
          }
          break;
        }
        case 'delete_branch': {
          const name = sanitizeGitRefArg(target || '', '分支名称');
          await runGit(repoPath, ['branch', '-d', name]);
          info = `已删除本地分支：${name}`;
          break;
        }
        case 'cleanup_merged_branches': {
          const curBranch = (await runGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
          const list = (targets || [])
            .map((b) => sanitizeGitRefArg(b, '分支名称'))
            .filter((b) => b !== curBranch && !PROTECTED_BRANCHES.has(b));
          if (list.length === 0) throw new Error('没有符合清理条件的可删除本地已合并分支');
          await runGit(repoPath, ['branch', '-d', '--', ...list]);
          info = `已清理 ${list.length} 个本地已合并分支`;
          break;
        }
        case 'merge_branch': {
          const br = sanitizeGitRefArg(target || '', '分支名称');
          try {
            await runGit(repoPath, ['merge', br]);
            info = `已将分支 ${br} 合并到当前分支`;
          } catch (err) {
            const e = err as { stderr?: string; stdout?: string; message?: string };
            const rawMsg = `${e.stdout || ''}\n${e.stderr || ''}\n${e.message || ''}`;
            if (/CONFLICT|Automatic merge failed/i.test(rawMsg)) {
              conflictTriggered = true;
              info = `合并 ${br} 时产生冲突，请在「工作区变更」中使用冲突拆弹器解决`;
            } else {
              throw err;
            }
          }
          break;
        }
        case 'cherry_pick': {
          const commitRef = sanitizeGitRefArg(target || sha || '', '提交号');
          try {
            await runGit(repoPath, ['cherry-pick', commitRef]);
            info = `已 Cherry-pick 提交 ${commitRef.slice(0, 7)} 到当前分支`;
          } catch (err) {
            const e = err as { stderr?: string; stdout?: string; message?: string };
            const rawMsg = `${e.stdout || ''}\n${e.stderr || ''}\n${e.message || ''}`;
            if (/CONFLICT|could not apply/i.test(rawMsg)) {
              conflictTriggered = true;
              info = `Cherry-pick ${commitRef.slice(0, 7)} 时发生冲突，请解决冲突后提交`;
            } else {
              throw err;
            }
          }
          break;
        }
        case 'revert_commit': {
          const commitRef = sanitizeGitRefArg(target || sha || '', '提交号');
          const parentsRaw = (await runGit(repoPath, ['show', '-s', '--format=%P', commitRef])).trim();
          const parentCount = parentsRaw ? parentsRaw.split(/\s+/).filter(Boolean).length : 0;
          const args = parentCount > 1 ? ['revert', '--no-edit', '-m', '1', commitRef] : ['revert', '--no-edit', commitRef];
          try {
            await runGit(repoPath, args);
            info = `已 Revert 撤销提交 ${commitRef.slice(0, 7)}`;
          } catch (err) {
            const e = err as { stderr?: string; stdout?: string; message?: string };
            const rawMsg = `${e.stdout || ''}\n${e.stderr || ''}\n${e.message || ''}`;
            if (/CONFLICT|could not revert/i.test(rawMsg)) {
              conflictTriggered = true;
              info = `Revert ${commitRef.slice(0, 7)} 时发生冲突，请解决冲突后提交`;
            } else {
              throw err;
            }
          }
          break;
        }
        case 'reset_soft': {
          const commitRef = sanitizeGitRefArg(target || sha || '', '提交号');
          await runGit(repoPath, ['reset', '--soft', commitRef]);
          info = `已软回退到 ${commitRef.slice(0, 7)}（原改动已保留在暂存区）`;
          break;
        }
        case 'reset_hard': {
          const commitRef = sanitizeGitRefArg(target || sha || '', '提交号');
          await runGit(repoPath, ['reset', '--hard', commitRef]);
          info = `已硬重置到 ${commitRef.slice(0, 7)}（可通过 Reflog 找回原提交）`;
          break;
        }
        case 'abort_conflict': {
          const ms = await detectMergeState(repoPath);
          if (ms === 'merge') {
            await runGit(repoPath, ['merge', '--abort']);
            info = '已放弃本次合并并恢复原状态';
          } else if (ms === 'cherry-pick') {
            await runGit(repoPath, ['cherry-pick', '--abort']);
            info = '已放弃本次 Cherry-pick 并恢复原状态';
          } else if (ms === 'revert') {
            await runGit(repoPath, ['revert', '--abort']);
            info = '已放弃本次 Revert 并恢复原状态';
          } else if (ms === 'rebase') {
            await runGit(repoPath, ['rebase', '--abort']);
            info = '已放弃本次 Rebase 并恢复原状态';
          } else {
            throw new Error('当前没有进行中的合并或拣选冲突操作');
          }
          break;
        }
        case 'create_tag': {
          const name = sanitizeNewBranchOrTagName(target || '', '标签名称');
          await runGit(repoPath, ['tag', name]);
          info = `已创建版本标签：${name}`;
          break;
        }
        case 'create_tag_at': {
          const name = sanitizeNewBranchOrTagName(target || '', '标签名称');
          const commitRef = sha ? sanitizeGitRefArg(sha, '提交号') : 'HEAD';
          await runGit(repoPath, ['tag', name, commitRef]);
          info = `已在 ${commitRef.slice(0, 7)} 创建标签：${name}`;
          break;
        }
        case 'stash_save': {
          const args = message && message.trim() ? ['stash', 'push', '-u', '-m', message.trim()] : ['stash', 'push', '-u'];
          const out = await runGit(repoPath, args);
          if (/No local changes to save/i.test(out)) {
            info = '当前工作区没有需要贮藏的改动';
          } else {
            info = '已将当前改动保存到贮藏栈';
          }
          break;
        }
        case 'stash_apply': {
          const stashRef = target ? target.trim() : '';
          if (stashRef && !/^stash@\{\d+\}$/.test(stashRef)) throw new Error('贮藏记录编号格式不合法');
          try {
            await runGit(repoPath, stashRef ? ['stash', 'apply', stashRef] : ['stash', 'apply']);
            info = '已应用贮藏记录（原记录已保留）';
          } catch (err) {
            const e = err as { stderr?: string; stdout?: string; message?: string };
            const rawMsg = `${e.stdout || ''}\n${e.stderr || ''}\n${e.message || ''}`;
            if (/CONFLICT|Merge conflict/i.test(rawMsg)) {
              conflictTriggered = true;
              info = '应用贮藏记录时发生冲突，请在「工作区变更」中使用冲突拆弹器解决';
            } else {
              throw err;
            }
          }
          break;
        }
        case 'stash_pop': {
          const stashRef = target ? target.trim() : '';
          if (stashRef && !/^stash@\{\d+\}$/.test(stashRef)) throw new Error('贮藏记录编号格式不合法');
          try {
            await runGit(repoPath, stashRef ? ['stash', 'pop', stashRef] : ['stash', 'pop']);
            info = '已恢复贮藏记录并从贮藏栈移除';
          } catch (err) {
            const e = err as { stderr?: string; stdout?: string; message?: string };
            const rawMsg = `${e.stdout || ''}\n${e.stderr || ''}\n${e.message || ''}`;
            if (/CONFLICT|Merge conflict/i.test(rawMsg)) {
              conflictTriggered = true;
              info = '恢复贮藏记录时发生冲突（原贮藏条目已保留），请先解决冲突';
            } else {
              throw err;
            }
          }
          break;
        }
        case 'stash_drop': {
          const stashRef = (target || '').trim();
          if (!/^stash@\{\d+\}$/.test(stashRef)) throw new Error('贮藏记录编号格式不合法');
          await runGit(repoPath, ['stash', 'drop', stashRef]);
          info = '已删除贮藏记录';
          break;
        }
        case 'stash_show': {
          const stashRef = (target || 'stash@{0}').trim();
          if (!/^stash@\{\d+\}$/.test(stashRef)) throw new Error('贮藏记录编号格式不合法');
          const raw = await runGit(repoPath, ['stash', 'show', '-p', stashRef]);
          const { diff, truncated } = clipDiff(raw || '（该贮藏记录暂无文本差异）');
          return { content: [{ type: 'text', text: '完成' }], structuredContent: { diff, truncated } };
        }
      }

      const [snap, refs] = await Promise.all([buildInitialSnapshot(repoPath), getBranchesTagsStashes(repoPath)]);
      return {
        content: [{ type: 'text', text: info }],
        structuredContent: {
          ...snap,
          refs,
          conflict: conflictTriggered,
          notice: info,
          ...(warning ? { warning } : {}),
          ...(partialError ? { partialError } : {}),
        },
      };
    } catch (err) {
      const e = err as { stderr?: string; stdout?: string; message?: string };
      const rawMsg = (e.stderr || e.stdout || e.message || String(err)).trim();
      return { isError: true, content: [{ type: 'text', text: localizeGitError(rawMsg, { bypassProxy: effectiveBypassForError }) }] };
    }
  },
);

server.registerTool(
  'app_open_url',
  {
    title: '在浏览器中打开预览地址',
    inputSchema: { url: z.string() },
    _meta: APP_ONLY_META,
  },
  async ({ url }) => {
    try {
      await openExternalUrl(url);
      return { content: [{ type: 'text', text: '已打开' }] };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: formatErrorMessage(err) }] };
    }
  },
);

server.registerTool(
  'app_git_prefs',
  {
    title: '更新 Git 网络代理设置',
    inputSchema: { bypassProxy: z.boolean() },
    _meta: APP_ONLY_META,
  },
  async ({ bypassProxy }) => {
    const prefs = saveGitPrefs({ bypassProxy });
    const notice = prefs.bypassProxy
      ? '已开启直连模式：拉取 / 推送 / 同步将自动绕过本地代理（如 127.0.0.1:7890）'
      : '已切换为走代理模式：公网仓库将使用当前系统/环境代理（内网 IP 仓库仍会自动直连）';
    return { content: [{ type: 'text', text: notice }], structuredContent: { bypassProxy: prefs.bypassProxy, notice } };
  },
);

server.registerTool(
  'app_copy_text',
  {
    title: '复制文本到系统剪贴板',
    inputSchema: { text: z.string() },
    _meta: APP_ONLY_META,
  },
  async ({ text }) => {
    try {
      await copyTextToSystemClipboard(text);
      return { content: [{ type: 'text', text: 'copied' }], structuredContent: { ok: true } };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: formatErrorMessage(err) }] };
    }
  },
);

server.registerTool(
  'app_build_commit_prompt',
  {
    title: '构建 AI 提交说明 Prompt（供宿主模型调用）',
    inputSchema: {
      repoPath: z.string(),
      scope: z.enum(['auto', 'staged', 'all']).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ repoPath, scope }) => {
    try {
      const resolvedRoot = (await resolveGitRoot(repoPath)) || path.resolve(repoPath);
      const prepared = await prepareCommitPrompt(resolvedRoot, {
        scope,
        defaultBypassProxy: getGitPrefs().bypassProxy,
      });
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: prepared as unknown as Record<string, unknown>,
      };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: formatErrorMessage(err) }] };
    }
  },
);

server.registerTool(
  'app_generate_commit_message',
  {
    title: 'AI 自动生成提交说明（跟随当前仓库提交风格）',
    inputSchema: {
      repoPath: z.string(),
      scope: z.enum(['auto', 'staged', 'all']).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ repoPath, scope }) => {
    try {
      const resolvedRoot = (await resolveGitRoot(repoPath)) || path.resolve(repoPath);
      const result = await generateCommitMessage(resolvedRoot, {
        scope,
        defaultBypassProxy: getGitPrefs().bypassProxy,
      });
      return {
        content: [{ type: 'text', text: result.message }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: formatErrorMessage(err) }] };
    }
  },
);

async function main() {
  const transport = new StdioServerTransport();
  transport.onclose = () => shutdown(0);
  await server.connect(transport);
}

main().catch((err) => {
  console.error('[wave-gitless] fatal:', err);
  process.exit(1);
});
