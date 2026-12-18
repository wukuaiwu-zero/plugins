import * as fs from 'fs';
import * as path from 'path';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { cleanChildEnv } from '../shared/workspace';
import {
  BatchMergeResult,
  BranchMatrixResult,
  BranchMatrixRow,
  BranchMergeItemResult,
  BranchPermSummary,
  MergeStateFlag,
  MergeStepLog,
  OpsConfig,
  PermissionsExtractResult,
  PushStatus,
  RepoKey,
  RepoMatrixSection,
  ScanResult,
  TargetBranch,
} from './types';
import { loadOpsConfig, updateLastFetchedAt } from './config';
import {
  formatGitError,
  mapPool,
  refExists,
  resolveBaseComparisonRef,
  resolveEffectiveBranchRef,
  revParseSha,
  runShpmsGit,
} from './gitRunner';
import { extractPcBranchPermissions } from './pcPermissionParser';
import { extractAppBranchPermissions } from './appPermissionParser';
import { buildPermissionExportTexts } from './markdownExport';

const execFileAsync = promisify(execFile);

const EXCLUDED_BRANCHES = new Set(['base', 'master', 'prod', 'main', 'HEAD', 'origin']);

function formatRelativeDate(epochSec: number): string {
  if (!epochSec) return '—';
  const diffSec = Math.max(0, Math.floor(Date.now() / 1000) - epochSec);
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  const days = Math.floor(diffSec / 86400);
  if (days < 30) return `${days} 天前`;
  const months = Math.floor(days / 30);
  if (months < 12) return `${months} 个月前`;
  return `${Math.floor(months / 12)} 年前`;
}

function emptyPermSummary(): BranchPermSummary {
  return {
    hasChanges: false,
    pcVHasCount: 0,
    appGridCount: 0,
    appInPageCount: 0,
    warningCount: 0,
    label: '',
  };
}

export function validateMergeDirection(
  sourceBranch: string,
  targetBranch: string,
): { ok: boolean; cleanSource: string; error?: string } {
  if (targetBranch !== 'master' && targetBranch !== 'base') {
    return {
      ok: false,
      cleanSource: '',
      error: `目标分支仅允许 master（测试）或 base（正式），已拒绝目标：${targetBranch}`,
    };
  }
  const raw = (sourceBranch || '').trim();
  const cleanSource = raw.startsWith('origin/') ? raw.slice('origin/'.length) : raw;
  if (!cleanSource || cleanSource.startsWith('-') || /[\s~^:?*[\]\\]|\.\./.test(cleanSource)) {
    return {
      ok: false,
      cleanSource,
      error: `非法源分支名称：${sourceBranch}`,
    };
  }
  if (cleanSource === 'master') {
    return {
      ok: false,
      cleanSource,
      error: '安全红线拦截：严禁将 master（测试分支）合入 base 或任何开发分支！',
    };
  }
  if (EXCLUDED_BRANCHES.has(cleanSource)) {
    return {
      ok: false,
      cleanSource,
      error: `安全红线拦截：禁止将主干/保护分支 ${cleanSource} 作为源分支合入 ${targetBranch}`,
    };
  }
  return { ok: true, cleanSource };
}

export async function fetchRepoOrigin(repoPath: string): Promise<void> {
  await runShpmsGit(repoPath, ['fetch', 'origin', '--prune'], { network: true, timeoutMs: 90_000 });
}

export async function fetchBothRemotes(config = loadOpsConfig()): Promise<{
  pc: { ok: boolean; error?: string };
  app: { ok: boolean; error?: string };
  config: OpsConfig;
}> {
  const runOne = async (key: RepoKey, repoPath: string) => {
    if (!fs.existsSync(path.join(repoPath, '.git'))) {
      return { ok: false, error: `目录不是有效的 Git 仓库：${repoPath}` };
    }
    try {
      await fetchRepoOrigin(repoPath);
      updateLastFetchedAt(key, Date.now());
      return { ok: true };
    } catch (err) {
      return { ok: false, error: formatGitError(err) };
    }
  };

  const [pc, app] = await Promise.all([
    runOne('pc', config.pc.path),
    runOne('app', config.app.path),
  ]);
  return { pc, app, config: loadOpsConfig() };
}

async function getMergedRefSet(repoPath: string, targetRef: string): Promise<Set<string>> {
  const exists = await revParseSha(repoPath, targetRef);
  if (!exists) return new Set();
  try {
    const out = await runShpmsGit(repoPath, [
      'for-each-ref',
      `--merged=${targetRef}`,
      '--format=%(refname)',
      'refs/heads',
      'refs/remotes/origin',
    ]);
    const set = new Set<string>();
    for (const line of out.split('\n')) {
      const r = line.trim();
      if (r) set.add(r);
    }
    return set;
  } catch {
    return new Set();
  }
}

async function isAncestor(repoPath: string, ancestorRef: string, descendantRef: string): Promise<boolean> {
  try {
    await runShpmsGit(repoPath, ['merge-base', '--is-ancestor', ancestorRef, descendantRef]);
    return true;
  } catch {
    return false;
  }
}

function classifyMergeState(
  fullRef: string,
  remoteMerged: Set<string>,
  localMerged: Set<string>,
): MergeStateFlag {
  if (remoteMerged.has(fullRef)) return 'remote';
  if (localMerged.has(fullRef)) return 'local-only';
  return 'unmerged';
}

interface RawRefAccum {
  name: string;
  localSha?: string;
  localTime?: number;
  localAuthor?: string;
  localSubject?: string;
  remoteSha?: string;
  remoteTime?: number;
  remoteAuthor?: string;
  remoteSubject?: string;
}

export async function buildRepoMatrix(
  repoKey: RepoKey,
  label: string,
  repoPath: string,
  days: number,
  lastFetchedAt?: number,
): Promise<RepoMatrixSection> {
  if (!fs.existsSync(repoPath) || !fs.existsSync(path.join(repoPath, '.git'))) {
    return {
      repoKey,
      label,
      repoPath,
      exists: false,
      error: `仓库目录不存在或未初始化 Git：${repoPath}`,
      currentBranch: '—',
      isDirty: false,
      dirtyFiles: [],
      lastFetchedAt,
      totalBranches: 0,
      filteredCount: 0,
      authors: [],
      branches: [],
    };
  }

  let currentBranch = 'HEAD';
  try {
    const sym = (await runShpmsGit(repoPath, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).trim();
    if (sym) currentBranch = sym;
  } catch {
    const sha = (await runShpmsGit(repoPath, ['rev-parse', '--short', 'HEAD'])).trim();
    currentBranch = sha ? `HEAD (${sha})` : 'HEAD (detached)';
  }

  let dirtyFiles: string[] = [];
  try {
    const statusOut = await runShpmsGit(repoPath, ['status', '--porcelain']);
    dirtyFiles = statusOut
      .split('\n')
      .map((l) => l.trimEnd())
      .filter(Boolean);
  } catch {
    dirtyFiles = [];
  }

  const [refsOut, mRemoteMaster, mLocalMaster, mRemoteBase, mLocalBase] = await Promise.all([
    runShpmsGit(repoPath, [
      'for-each-ref',
      '--sort=-committerdate',
      '--format=%(refname)%09%(objectname)%09%(committerdate:unix)%09%(authorname)%09%(subject)',
      'refs/heads',
      'refs/remotes/origin',
    ]),
    getMergedRefSet(repoPath, 'origin/master'),
    getMergedRefSet(repoPath, 'master'),
    getMergedRefSet(repoPath, 'origin/base'),
    getMergedRefSet(repoPath, 'base'),
  ]);

  const byName = new Map<string, RawRefAccum>();

  for (const line of refsOut.split('\n')) {
    if (!line.trim()) continue;
    const parts = line.split('\t');
    const fullRef = parts[0] || '';
    const sha = parts[1] || '';
    const ts = Number(parts[2] || '0') || 0;
    const author = (parts[3] || '').trim() || 'unknown';
    const subject = (parts.slice(4).join('\t') || '').trim();

    let isLocal = false;
    let shortName = '';
    if (fullRef.startsWith('refs/heads/')) {
      isLocal = true;
      shortName = fullRef.slice('refs/heads/'.length);
    } else if (fullRef.startsWith('refs/remotes/origin/')) {
      isLocal = false;
      shortName = fullRef.slice('refs/remotes/origin/'.length);
    } else {
      continue;
    }

    if (!shortName || EXCLUDED_BRANCHES.has(shortName)) continue;

    let entry = byName.get(shortName);
    if (!entry) {
      entry = { name: shortName };
      byName.set(shortName, entry);
    }
    if (isLocal) {
      entry.localSha = sha;
      entry.localTime = ts;
      entry.localAuthor = author;
      entry.localSubject = subject;
    } else {
      entry.remoteSha = sha;
      entry.remoteTime = ts;
      entry.remoteAuthor = author;
      entry.remoteSubject = subject;
    }
  }

  const allRows: BranchMatrixRow[] = [];
  const authorSet = new Set<string>();
  const nowSec = Math.floor(Date.now() / 1000);
  const cutoffSec = days > 0 ? nowSec - days * 86400 : 0;

  for (const entry of byName.values()) {
    const hasLocal = Boolean(entry.localSha);
    const hasRemote = Boolean(entry.remoteSha);
    const localTime = entry.localTime || 0;
    const remoteTime = entry.remoteTime || 0;

    const useLocalAsAuth = hasLocal && (!hasRemote || localTime >= remoteTime);
    const effectiveRef = useLocalAsAuth ? entry.name : `origin/${entry.name}`;
    const authFullRef = useLocalAsAuth
      ? `refs/heads/${entry.name}`
      : `refs/remotes/origin/${entry.name}`;

    const commitTime = useLocalAsAuth ? localTime : remoteTime;
    const author = (useLocalAsAuth ? entry.localAuthor : entry.remoteAuthor) || 'unknown';
    const subject = (useLocalAsAuth ? entry.localSubject : entry.remoteSubject) || '';
    authorSet.add(author);

    if (days > 0 && commitTime < cutoffSec) {
      continue;
    }

    let pushStatus: PushStatus = 'synced';
    if (hasLocal && !hasRemote) pushStatus = 'local-only';
    else if (!hasLocal && hasRemote) pushStatus = 'remote-only';
    else if (entry.localSha === entry.remoteSha) pushStatus = 'synced';
    else pushStatus = 'ahead'; // refined below with rev-list

    const mergedMaster = classifyMergeState(authFullRef, mRemoteMaster, mLocalMaster);
    const mergedBase = classifyMergeState(authFullRef, mRemoteBase, mLocalBase);

    allRows.push({
      repoKey,
      name: entry.name,
      effectiveRef,
      localSha: entry.localSha,
      remoteSha: entry.remoteSha,
      commitTime,
      commitIso: commitTime ? new Date(commitTime * 1000).toISOString() : '',
      relativeDate: formatRelativeDate(commitTime),
      author,
      subject,
      pushStatus,
      ahead: 0,
      behind: 0,
      mergedMaster,
      mergedBase,
      permSummary: emptyPermSummary(),
    });
  }

  allRows.sort((a, b) => b.commitTime - a.commitTime);

  // Refine ahead/behind only for branches where localSha !== remoteSha
  const divergedCandidates = allRows.filter(
    (r) => r.localSha && r.remoteSha && r.localSha !== r.remoteSha,
  );
  await mapPool(divergedCandidates, 6, async (row) => {
    try {
      const out = (
        await runShpmsGit(repoPath, [
          'rev-list',
          '--left-right',
          '--count',
          `${row.localSha}...${row.remoteSha}`,
        ])
      ).trim();
      const [aheadStr, behindStr] = out.split(/\s+/);
      const ahead = Number(aheadStr || '0') || 0;
      const behind = Number(behindStr || '0') || 0;
      row.ahead = ahead;
      row.behind = behind;
      if (ahead > 0 && behind > 0) row.pushStatus = 'diverged';
      else if (ahead > 0) row.pushStatus = 'ahead';
      else if (behind > 0) row.pushStatus = 'behind';
      else row.pushStatus = 'synced';
    } catch {
      // keep fallback
    }
  });

  // Replace pure merge commit subject with latest non-merge business commit subject
  const mergeTipRows = allRows.filter((r) => /^Merge\b/i.test(r.subject));
  await mapPool(mergeTipRows, 6, async (row) => {
    try {
      const biz = (
        await runShpmsGit(repoPath, ['log', '-n', '1', '--no-merges', '--format=%s', row.effectiveRef])
      ).trim();
      if (biz) row.subject = biz;
    } catch {
      // keep original subject
    }
  });

  // Lightweight permission delta summary for branches not yet merged into base (cap to 60 when days=0)
  const permCandidates = allRows.filter((r) => r.mergedBase === 'unmerged').slice(0, 60);
  await mapPool(permCandidates, 4, async (row) => {
    try {
      if (repoKey === 'pc') {
        const pcItems = await extractPcBranchPermissions(repoPath, row.name, row.effectiveRef);
        if (pcItems.length > 0) {
          const warnCount = pcItems.filter((x) => x.unmapped).length;
          row.permSummary = {
            hasChanges: true,
            pcVHasCount: pcItems.length,
            appGridCount: 0,
            appInPageCount: 0,
            warningCount: warnCount,
            label: `+${pcItems.length} v-has`,
          };
        }
      } else {
        const bundle = await extractAppBranchPermissions(repoPath, row.name, row.effectiveRef);
        const gridCnt = bundle.gridItems.length;
        const inPageCnt = bundle.inPageItems.length;
        const warnCount = bundle.gridItems.reduce((acc, it) => acc + it.warnings.length, 0);
        if (gridCnt > 0 || inPageCnt > 0) {
          const parts: string[] = [];
          if (gridCnt > 0) parts.push(`+${gridCnt} 宫格role`);
          if (inPageCnt > 0) parts.push(`+${inPageCnt} 页内权限`);
          row.permSummary = {
            hasChanges: true,
            pcVHasCount: 0,
            appGridCount: gridCnt,
            appInPageCount: inPageCnt,
            warningCount: warnCount,
            label: parts.join(' / '),
          };
        }
      }
    } catch {
      // non-fatal
    }
  });

  return {
    repoKey,
    label,
    repoPath,
    exists: true,
    currentBranch,
    isDirty: dirtyFiles.length > 0,
    dirtyFiles,
    lastFetchedAt,
    totalBranches: byName.size,
    filteredCount: allRows.length,
    authors: [...authorSet].sort((a, b) => a.localeCompare(b)),
    branches: allRows,
  };
}

export async function buildDualBranchMatrix(opts?: {
  days?: number;
  fetch?: boolean;
  config?: OpsConfig;
}): Promise<BranchMatrixResult> {
  let config = opts?.config || loadOpsConfig();
  const days = opts?.days !== undefined ? opts.days : 7;

  if (opts?.fetch) {
    const fetched = await fetchBothRemotes(config);
    config = fetched.config;
  }

  const [pc, app] = await Promise.all([
    buildRepoMatrix('pc', config.pc.label, config.pc.path, days, config.lastFetchedAt.pc),
    buildRepoMatrix('app', config.app.label, config.app.path, days, config.lastFetchedAt.app),
  ]);

  return {
    generatedAt: Date.now(),
    days,
    pc,
    app,
  };
}

async function runScanScript(
  repoKey: RepoKey,
  repoPath: string,
  scanScript: string,
): Promise<ScanResult> {
  const args =
    repoKey === 'pc'
      ? [scanScript, '--diff=HEAD~1', '--check-imports']
      : [scanScript, '--diff=HEAD~1', '--check-pages'];
  const command = `node ${args.join(' ')}`;

  if (!fs.existsSync(scanScript)) {
    return {
      executed: false,
      command,
      exitCode: -1,
      errorCount: 0,
      warnCount: 1,
      summary: `未找到质检脚本：${scanScript}`,
      output: '',
    };
  }

  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, args, {
      cwd: repoPath,
      env: cleanChildEnv({ ...process.env, LC_ALL: 'en_US.UTF-8' }),
      maxBuffer: 10 * 1024 * 1024,
      timeout: 60_000,
      windowsHide: true,
    });
    const combined = [stdout, stderr].filter(Boolean).join('\n').trim();
    const { errorCount, warnCount } = parseScanCounts(combined, 0);
    return {
      executed: true,
      command,
      exitCode: 0,
      errorCount,
      warnCount,
      summary:
        errorCount === 0 && warnCount === 0
          ? '质检通过（0 ERROR，0 WARN）'
          : `质检完成：ERROR ${errorCount} 处，WARN ${warnCount} 处`,
      output: combined,
    };
  } catch (err) {
    const e = err as { code?: number; stdout?: string; stderr?: string; message?: string };
    const exitCode = typeof e.code === 'number' ? e.code : 1;
    const combined = [e.stdout, e.stderr, e.message].filter(Boolean).join('\n').trim();
    const { errorCount, warnCount } = parseScanCounts(combined, exitCode);
    return {
      executed: true,
      command,
      exitCode,
      errorCount,
      warnCount,
      summary: `质检发现问题（exit ${exitCode}）：ERROR ${errorCount} 处，WARN ${warnCount} 处`,
      output: combined,
    };
  }
}

function parseScanCounts(output: string, exitCode: number): { errorCount: number; warnCount: number } {
  const summaryMatch = output.match(/ERROR\s+(\d+)\s*处[，,\s]+WARN\s+(\d+)\s*处/);
  if (summaryMatch) {
    return {
      errorCount: Number(summaryMatch[1]) || 0,
      warnCount: Number(summaryMatch[2]) || 0,
    };
  }
  const errLines = (output.match(/^\[ERROR\]/gm) || []).length;
  const warnLines = (output.match(/^\[WARN\]/gm) || []).length;
  return {
    errorCount: errLines > 0 ? errLines : exitCode !== 0 ? 1 : 0,
    warnCount: warnLines,
  };
}

function isProtectedPushRejection(errText: string): boolean {
  return /protected branch|pre-receive hook declined|remote rejected|permission denied|you are not allowed to push|cannot force|non-fast-forward/i.test(
    errText,
  );
}

export async function executeBatchMerge(params: {
  repoKey: RepoKey;
  branches: string[];
  targetBranch: TargetBranch;
  autoPush?: boolean;
  config?: OpsConfig;
}): Promise<BatchMergeResult> {
  const config = params.config || loadOpsConfig();
  const repoCfg = params.repoKey === 'pc' ? config.pc : config.app;
  const repoPath = repoCfg.path;
  const autoPush = Boolean(params.autoPush);
  const targetBranch = params.targetBranch;

  const result: BatchMergeResult = {
    repoKey: params.repoKey,
    targetBranch,
    autoPush,
    originalBranch: '',
    restoredBranch: false,
    anyUnpushed: false,
    items: [],
  };

  if (!fs.existsSync(path.join(repoPath, '.git'))) {
    result.abortedReason = `目标仓库不存在或不是 Git 仓库：${repoPath}`;
    return result;
  }

  if (!Array.isArray(params.branches) || params.branches.length === 0) {
    result.abortedReason = '未选择任何待合入分支';
    return result;
  }

  // Validate every branch direction up front (hard guardrail)
  for (const br of params.branches) {
    const check = validateMergeDirection(br, targetBranch);
    if (!check.ok) {
      result.abortedReason = check.error;
      return result;
    }
  }

  // Check mid-merge / rebase / cherry-pick state
  const gitDir = path.join(repoPath, '.git');
  for (const marker of ['MERGE_HEAD', 'REBASE_HEAD', 'CHERRY_PICK_HEAD']) {
    if (fs.existsSync(path.join(gitDir, marker))) {
      result.abortedReason = `仓库当前存在未完成的 Git 操作（${marker}），请先在工作区或 Wave GitLess 中清理后再执行批量合入`;
      return result;
    }
  }

  // Check dirty workspace
  const statusOut = await runShpmsGit(repoPath, ['status', '--porcelain']);
  const dirtyFiles = statusOut
    .split('\n')
    .map((l) => l.trimEnd())
    .filter(Boolean);
  if (dirtyFiles.length > 0) {
    result.dirtyFiles = dirtyFiles;
    result.abortedReason = `目标仓库工作区不干净（存在 ${dirtyFiles.length} 处未提交改动），已拒绝合入。请先暂存、提交或还原后再试。`;
    return result;
  }

  // Record original branch / HEAD
  let originalRef = '';
  try {
    originalRef = (await runShpmsGit(repoPath, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).trim();
  } catch {
    originalRef = (await runShpmsGit(repoPath, ['rev-parse', 'HEAD'])).trim();
  }
  result.originalBranch = originalRef;

  let hasOriginMaster = false;
  let hasOriginBase = false;
  let masterInBase = true;
  if (targetBranch === 'base') {
    hasOriginMaster = await refExists(repoPath, 'refs/remotes/origin/master');
    hasOriginBase = await refExists(repoPath, 'refs/remotes/origin/base');
    if (hasOriginMaster && hasOriginBase) {
      masterInBase = await isAncestor(repoPath, 'origin/master', 'origin/base');
    }
  }

  try {
    // 1. Checkout targetBranch
    const hasLocalTarget = await refExists(repoPath, `refs/heads/${targetBranch}`);
    const hasRemoteTarget = await refExists(repoPath, `refs/remotes/origin/${targetBranch}`);
    if (hasLocalTarget) {
      await runShpmsGit(repoPath, ['checkout', targetBranch]);
    } else if (hasRemoteTarget) {
      await runShpmsGit(repoPath, ['checkout', '-b', targetBranch, '--track', `origin/${targetBranch}`]);
    } else {
      result.abortedReason = `未找到本地或远端目标分支 ${targetBranch}`;
      return result;
    }

    // 2. Pull --ff-only origin targetBranch (proxy-bypassed)
    if (hasRemoteTarget) {
      try {
        await runShpmsGit(repoPath, ['pull', '--ff-only', 'origin', targetBranch], { network: true });
      } catch (err) {
        result.abortedReason = `拉取 origin/${targetBranch} 最新提交失败（pull --ff-only）：${formatGitError(err)}`;
        return result;
      }
    }

    // 3. Process each selected branch sequentially
    let halted = false;
    for (const rawBranch of params.branches) {
      const check = validateMergeDirection(rawBranch, targetBranch);
      const cleanBranch = check.cleanSource;

      if (halted) {
        result.items.push({
          branch: cleanBranch,
          refUsed: cleanBranch,
          status: 'skipped',
          pushed: false,
          steps: [{ step: '跳过', status: 'skipped', detail: '前置分支发生冲突或错误，已中止后续合入' }],
        });
        continue;
      }

      const steps: MergeStepLog[] = [];
      const refUsed = (await resolveEffectiveBranchRef(repoPath, rawBranch)) || cleanBranch;
      steps.push({ step: '定位源引用', status: 'ok', detail: `使用 ${refUsed}` });

      // Additional ancestry safety check: prevent master commits sneaking into base
      if (targetBranch === 'base' && hasOriginMaster && !masterInBase) {
        const containsMaster = await isAncestor(repoPath, 'origin/master', refUsed);
        if (containsMaster) {
          steps.push({
            step: '血缘校验拦截',
            status: 'error',
            detail: `${refUsed} 祖先链包含 origin/master 提交（存在将 master 脱敏/测试代码带入 base 的风险），已硬拦截`,
          });
          result.items.push({
            branch: cleanBranch,
            refUsed,
            status: 'error',
            pushed: false,
            suggestion: '请检查该分支是否基于 master 错误拉出；严禁将 master 提交带入 base。',
            steps,
          });
          halted = true;
          continue;
        }
      }

      // Build clean merge message without Co-authored-by
      let summary = '';
      try {
        summary = (
          await runShpmsGit(repoPath, ['log', '-n', '1', '--no-merges', '--format=%s', refUsed])
        )
          .trim()
          .replace(/\r?\n/g, ' ')
          .replace(/Co-authored-by:.*$/gi, '')
          .trim()
          .slice(0, 72);
      } catch {
        summary = '';
      }
      const mergeMsg = summary ? `merge: 合入 ${cleanBranch} ${summary}` : `merge: 合入 ${cleanBranch}`;

      // Check if already merged into current target HEAD
      const alreadyMerged = await isAncestor(repoPath, refUsed, 'HEAD');
      if (alreadyMerged) {
        steps.push({
          step: '合并检查',
          status: 'ok',
          detail: `${refUsed} 已在当前 ${targetBranch} 历史中（无需重复合并）`,
        });
        result.items.push({
          branch: cleanBranch,
          refUsed,
          status: 'merged',
          pushed: false,
          pushWarning: autoPush ? undefined : '仅本地检查（未推送）',
          steps,
        });
        continue;
      }

      // Execute git merge --no-ff
      try {
        await runShpmsGit(repoPath, ['merge', '--no-ff', refUsed, '-m', mergeMsg]);
        const mergeSha = (await revParseSha(repoPath, 'HEAD')) || undefined;
        steps.push({
          step: `merge --no-ff`,
          status: 'ok',
          detail: `已合入 ${targetBranch} (${mergeSha ? mergeSha.slice(0, 8) : 'ok'})，保留源分支 ${cleanBranch}`,
        });

        // Run scan.mjs
        const scan = await runScanScript(params.repoKey, repoPath, repoCfg.scanScript);
        steps.push({
          step: '质检门禁 (scan.mjs)',
          status: scan.errorCount > 0 ? 'error' : scan.warnCount > 0 ? 'warn' : 'ok',
          detail: scan.summary,
        });

        let pushed = false;
        let pushWarning: string | undefined;

        if (autoPush) {
          if (scan.errorCount > 0) {
            pushWarning = '质检存在 ERROR，已阻断自动推送（仅本地合入，尚未推送远端）';
            result.anyUnpushed = true;
            steps.push({ step: '推送远端', status: 'warn', detail: pushWarning });
          } else {
            try {
              await runShpmsGit(repoPath, ['push', 'origin', targetBranch], { network: true });
              pushed = true;
              steps.push({ step: '推送远端', status: 'ok', detail: `已推送到 origin/${targetBranch}` });
            } catch (pushErr) {
              const errMsg = formatGitError(pushErr);
              result.anyUnpushed = true;
              if (isProtectedPushRejection(errMsg)) {
                pushWarning = `远端 ${targetBranch} 为受保护分支拒绝直推（本地合入已保留，严禁强推，请在 GitLab 提 MR 或联系管理员处理）`;
              } else {
                pushWarning = `推送 origin/${targetBranch} 失败（仅本地合入，尚未推送远端）：${errMsg}`;
              }
              steps.push({ step: '推送远端', status: 'warn', detail: pushWarning });
            }
          }
        } else {
          result.anyUnpushed = true;
          pushWarning = '仅本地合入，尚未推送远端';
          steps.push({ step: '推送远端', status: 'warn', detail: '未勾选自动推送：仅本地合入，尚未推送远端' });
        }

        result.items.push({
          branch: cleanBranch,
          refUsed,
          status: 'merged',
          pushed,
          pushWarning,
          mergeCommitSha: mergeSha,
          scan,
          steps,
        });
      } catch (mergeErr) {
        // Check for conflicts and IMMEDIATELY abort to keep clean workspace
        let conflictFiles: string[] = [];
        try {
          const uOut = await runShpmsGit(repoPath, ['diff', '--name-only', '--diff-filter=U']);
          conflictFiles = uOut
            .split('\n')
            .map((s) => s.trim())
            .filter(Boolean);
        } catch {
          // ignore
        }

        const mergeHeadExists = fs.existsSync(path.join(gitDir, 'MERGE_HEAD'));
        if (conflictFiles.length > 0 || mergeHeadExists) {
          try {
            await runShpmsGit(repoPath, ['merge', '--abort']);
            steps.push({
              step: '冲突自动回滚',
              status: 'warn',
              detail: '检测到合并冲突，已自动执行 git merge --abort 恢复干净现场',
            });
          } catch (abortErr) {
            steps.push({
              step: '冲突回滚异常',
              status: 'error',
              detail: `自动 merge --abort 失败：${formatGitError(abortErr)}`,
            });
          }

          const isPcMaster = params.repoKey === 'pc' && targetBranch === 'master';
          const suggestion = isPcMaster
            ? 'PC 端合入 master 时常见由「master 脱敏代码（changeCNtoCode / userInfoLock / CodeValueSelect）」引起的冲突。为防止误删脱敏逻辑，Wave Ops 已自动中止本次合并；请改由 AI 结合 shpms-eplat-web 脱敏规范或打开 Wave GitLess 逐块人工合并。'
            : '检测到合并冲突，Wave Ops 已自动中止合并并保持工作区干净；建议打开 Wave GitLess 冲突拆弹器或交由 AI 结合上下文合并后重试。';

          result.items.push({
            branch: cleanBranch,
            refUsed,
            status: 'conflict',
            pushed: false,
            conflictFiles,
            suggestion,
            steps,
          });
        } else {
          steps.push({
            step: 'merge --no-ff',
            status: 'error',
            detail: formatGitError(mergeErr),
          });
          result.items.push({
            branch: cleanBranch,
            refUsed,
            status: 'error',
            pushed: false,
            suggestion: `合并失败：${formatGitError(mergeErr)}`,
            steps,
          });
        }
        halted = true;
      }
    }
  } finally {
    // Always restore original branch
    if (originalRef) {
      try {
        await runShpmsGit(repoPath, ['checkout', originalRef]);
        result.restoredBranch = true;
      } catch {
        result.restoredBranch = false;
      }
    }
  }

  return result;
}

export async function extractDualPermissions(opts: {
  pcBranches?: string[];
  appBranches?: string[];
  onlyUnmergedToBase?: boolean;
  config?: OpsConfig;
}): Promise<PermissionsExtractResult> {
  const config = opts.config || loadOpsConfig();
  let pcBranches = opts.pcBranches ? [...new Set(opts.pcBranches.map((s) => s.trim()).filter(Boolean))] : null;
  let appBranches = opts.appBranches ? [...new Set(opts.appBranches.map((s) => s.trim()).filter(Boolean))] : null;

  if (pcBranches === null && appBranches === null) {
    // Auto-discover unmerged-to-base branches across both repos (days=0)
    const matrix = await buildDualBranchMatrix({ days: 0, fetch: false, config });
    const onlyUnmerged = opts.onlyUnmergedToBase !== false;
    pcBranches = matrix.pc.branches
      .filter((b) => (!onlyUnmerged || b.mergedBase === 'unmerged'))
      .map((b) => b.name);
    appBranches = matrix.app.branches
      .filter((b) => (!onlyUnmerged || b.mergedBase === 'unmerged'))
      .map((b) => b.name);
  } else {
    pcBranches = pcBranches || [];
    appBranches = appBranches || [];
  }

  const notices: string[] = [];

  const pcItemsNested = await mapPool(pcBranches, 4, async (br) => {
    const ref = await resolveEffectiveBranchRef(config.pc.path, br);
    if (!ref) {
      notices.push(`PC 仓库未找到分支：${br}`);
      return [];
    }
    return extractPcBranchPermissions(config.pc.path, br, ref);
  });

  const appBundles = await mapPool(appBranches, 4, async (br) => {
    const ref = await resolveEffectiveBranchRef(config.app.path, br);
    if (!ref) {
      notices.push(`App 仓库未找到分支：${br}`);
      return { gridItems: [], inPageItems: [] };
    }
    return extractAppBranchPermissions(config.app.path, br, ref);
  });

  const pcItems = pcItemsNested.flat();
  const appGridItems = appBundles.flatMap((b) => b.gridItems);
  const appInPageItems = appBundles.flatMap((b) => b.inPageItems);

  const exports = buildPermissionExportTexts({
    selectedPcBranches: pcBranches,
    selectedAppBranches: appBranches,
    pcItems,
    appGridItems,
    appInPageItems,
  });

  return {
    generatedAt: Date.now(),
    selectedPcBranches: pcBranches,
    selectedAppBranches: appBranches,
    pcItems,
    appGridItems,
    appInPageItems,
    notices,
    ...exports,
  };
}

export async function getRepoBaseComparisonInfo(repoPath: string): Promise<string> {
  return resolveBaseComparisonRef(repoPath);
}
