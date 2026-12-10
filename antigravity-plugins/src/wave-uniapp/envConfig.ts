import * as fs from 'fs';
import * as path from 'path';
import { execFile, execFileSync } from 'child_process';
import { promisify } from 'util';
import { atomicWriteFileSync, cleanChildEnv } from '../shared/workspace';
import type { BuildEnvProfile, EnvProfileSettings, ProjectEnvStatus } from './types';

export type { BuildEnvProfile, EnvProfileSettings, ProjectEnvStatus };

const execFileAsync = promisify(execFile);

export interface ActiveBackupRecord {
  configPath: string;
  originalContent: string;
  projectDir: string;
  switchedFromBranch?: string;
  configRestored?: boolean;
  createdAt: string;
}

export function validateBranchName(branch: string, label = '分支名'): string {
  const trimmed = branch.trim();
  if (!trimmed) {
    throw new Error(`${label}不能为空`);
  }
  if (
    trimmed.startsWith('-') ||
    /\s/.test(trimmed) ||
    trimmed.includes('..') ||
    trimmed.includes('@{') ||
    // eslint-disable-next-line no-control-regex
    /[\x00-\x1f\x7f\\~^:?*[]/.test(trimmed)
  ) {
    throw new Error(`${label} "${trimmed}" 包含非法字符，已拒绝执行`);
  }
  return trimmed;
}

function advanceBlockCommentState(line: string, inBlock: boolean): { activeCode: string; nextInBlock: boolean } {
  let active = '';
  let i = 0;
  let quote: string | null = null;
  let escaped = false;

  while (i < line.length) {
    const ch = line[i];
    const next = line[i + 1];

    if (inBlock) {
      if (ch === '*' && next === '/') {
        inBlock = false;
        i += 2;
        continue;
      }
      i += 1;
      continue;
    }

    if (quote) {
      active += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
      i += 1;
      continue;
    }

    if (ch === "'" || ch === '"' || ch === '`') {
      quote = ch;
      active += ch;
      i += 1;
      continue;
    }

    if (ch === '/' && next === '/') {
      break;
    }

    if (ch === '/' && next === '*') {
      inBlock = true;
      i += 2;
      continue;
    }

    active += ch;
    i += 1;
  }

  return { activeCode: active, nextInBlock: inBlock };
}

async function runGit(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, {
    cwd,
    maxBuffer: 4 * 1024 * 1024,
    env: cleanChildEnv({ ...process.env, LC_ALL: 'C' }),
    windowsHide: true,
  });
  return stdout.trim();
}

export function getEnvConfigPath(projectDir: string): string | null {
  const candidates = [
    path.join(projectDir, 'config', 'index.js'),
    path.join(projectDir, 'src', 'config', 'index.js'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) {
      try {
        const text = fs.readFileSync(p, 'utf8');
        if (/\bbaseUrl\b/.test(text) && /\bisWgt\b/.test(text)) {
          return p;
        }
      } catch {
        // ignore
      }
    }
  }
  return null;
}

export function parseConfigContent(raw: string): { baseUrl: string | null; isWgt: boolean | null } {
  let baseUrl: string | null = null;
  let isWgt: boolean | null = null;
  let inBlock = false;

  for (const line of raw.split(/\r?\n/)) {
    const { activeCode, nextInBlock } = advanceBlockCommentState(line, inBlock);
    inBlock = nextInBlock;
    const trimmed = activeCode.trim();
    if (!trimmed) {
      continue;
    }
    const urlMatch = trimmed.match(/^baseUrl\s*:\s*(['"])([^'"]+)\1/);
    if (urlMatch) {
      baseUrl = urlMatch[2];
    }
    const wgtMatch = trimmed.match(/^isWgt\s*:\s*(true|false)\b/);
    if (wgtMatch) {
      isWgt = wgtMatch[1] === 'true';
    }
  }
  return { baseUrl, isWgt };
}

/**
 * Surgically switches active baseUrl comment lines and isWgt boolean in config/index.js
 * while preserving original indentation, line endings, and inline comments.
 */
export function transformConfigContent(
  raw: string,
  opts: { targetBaseUrl: string; isWgt: boolean },
): string {
  const eol = raw.includes('\r\n') ? '\r\n' : '\n';
  const lines = raw.split(/\r?\n/);
  let matchedUrl = false;
  let activeWgtCount = 0;
  let inBlock = false;

  const updated = lines.map((line) => {
    const wasInBlock = inBlock;
    const { activeCode, nextInBlock } = advanceBlockCommentState(line, inBlock);
    inBlock = nextInBlock;
    if (wasInBlock || /^\s*\/\*/.test(line)) {
      return line;
    }

    const urlMatch = line.match(/^(\s*)(\/\/\s*)?(baseUrl\s*:\s*(['"])([^'"]+)\4.*)$/);
    if (urlMatch) {
      const indent = urlMatch[1];
      const rest = urlMatch[3];
      const urlVal = urlMatch[5];
      if (urlVal === opts.targetBaseUrl) {
        matchedUrl = true;
        return `${indent}${rest}`;
      }
      return `${indent}// ${rest}`;
    }

    const wgtMatch = line.match(/^(\s*)(isWgt\s*:\s*)(true|false)(.*)$/);
    if (wgtMatch && /^isWgt\s*:\s*(true|false)\b/.test(activeCode.trim())) {
      activeWgtCount += 1;
      if (activeWgtCount > 1) {
        throw new Error('在 config/index.js 中检测到多个生效的 isWgt 配置项，已中止修改以防破坏配置文件。');
      }
      return `${wgtMatch[1]}${wgtMatch[2]}${opts.isWgt ? 'true' : 'false'}${wgtMatch[4]}`;
    }

    return line;
  });

  if (!matchedUrl) {
    throw new Error(
      `在 config/index.js 中未找到目标 baseUrl：${opts.targetBaseUrl}，已终止以防打错环境包。请检查设置或 config/index.js。`,
    );
  }
  if (activeWgtCount === 0) {
    throw new Error('在 config/index.js 中未找到生效的 isWgt 配置项，已终止打包。');
  }

  const out = updated.join(eol);
  const check = parseConfigContent(out);
  if (check.baseUrl !== opts.targetBaseUrl || check.isWgt !== opts.isWgt) {
    throw new Error(
      `config/index.js 校验未通过（期望 ${opts.targetBaseUrl} / isWgt=${opts.isWgt}，实际 ${check.baseUrl} / isWgt=${check.isWgt}）`,
    );
  }
  return out;
}

export function getBackupFilePath(dataDir: string): string {
  return path.join(dataDir, 'active_config_backup.json');
}

export async function inspectProjectEnv(projectDir: string, dataDir: string): Promise<ProjectEnvStatus> {
  const configPath = getEnvConfigPath(projectDir);
  let currentBaseUrl: string | null = null;
  let currentIsWgt: boolean | null = null;
  if (configPath) {
    const parsed = parseConfigContent(fs.readFileSync(configPath, 'utf8'));
    currentBaseUrl = parsed.baseUrl;
    currentIsWgt = parsed.isWgt;
  }

  let gitBranch: string | null = null;
  let gitDirtyCount = 0;
  if (fs.existsSync(path.join(projectDir, '.git'))) {
    try {
      gitBranch = await runGit(projectDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
      const st = await runGit(projectDir, ['status', '--porcelain=v1']);
      gitDirtyCount = st ? st.split(/\r?\n/).filter(Boolean).length : 0;
    } catch {
      // ignore
    }
  }

  const hasPendingBackup = fs.existsSync(getBackupFilePath(dataDir));
  return {
    hasEnvConfig: Boolean(configPath),
    configPath,
    currentBaseUrl,
    currentIsWgt,
    gitBranch,
    gitDirtyCount,
    hasPendingBackup,
  };
}

export async function ensureTargetBranch(
  projectDir: string,
  targetBranch: string,
  log: (msg: string) => void,
): Promise<{ switchedFromBranch?: string }> {
  const validTarget = validateBranchName(targetBranch, '目标分支名');
  if (!fs.existsSync(path.join(projectDir, '.git'))) {
    throw new Error(`目标需要切换到 ${validTarget} 分支，但当前目录不是 Git 仓库。`);
  }
  const rawBranch = await runGit(projectDir, ['rev-parse', '--abbrev-ref', 'HEAD']);
  const isDetached = rawBranch === 'HEAD';
  const currentRef = isDetached ? await runGit(projectDir, ['rev-parse', 'HEAD']) : rawBranch;
  if (!isDetached && rawBranch === validTarget) {
    log(`[Wave UniApp] 当前已在目标分支 ${validTarget}。`);
    return {};
  }

  const displayFrom = isDetached ? `HEAD (${currentRef.slice(0, 7)})` : currentRef;
  const porcelain = await runGit(projectDir, ['status', '--porcelain=v1']);
  const dirtyFiles = porcelain ? porcelain.split(/\r?\n/).filter(Boolean) : [];
  if (dirtyFiles.length > 0) {
    throw new Error(
      `当前位于 ${displayFrom}，且存在 ${dirtyFiles.length} 处未提交改动（${dirtyFiles
        .slice(0, 3)
        .join(', ')}），无法安全自动切到 ${validTarget} 分支。请先提交或 Stash 暂存后再打包。`,
    );
  }

  log(`[Wave UniApp] 自动切换分支：${displayFrom} → ${validTarget}`);
  try {
    await runGit(projectDir, ['checkout', validTarget]);
  } catch {
    // Fallback: try tracking origin/<targetBranch>
    await runGit(projectDir, ['checkout', '-b', validTarget, `origin/${validTarget}`]);
  }
  return { switchedFromBranch: currentRef };
}

export function writeBackupRecord(dataDir: string, rec: ActiveBackupRecord): void {
  atomicWriteFileSync(getBackupFilePath(dataDir), JSON.stringify(rec, null, 2));
}

export async function restoreFromBackup(
  dataDir: string,
  restoreBranch: boolean,
  log: (msg: string) => void,
): Promise<boolean> {
  const backupPath = getBackupFilePath(dataDir);
  if (!fs.existsSync(backupPath)) return false;

  try {
    const rec = JSON.parse(fs.readFileSync(backupPath, 'utf8')) as ActiveBackupRecord;
    let configRestored = Boolean(rec.configRestored);
    if (!configRestored && rec.configPath && typeof rec.originalContent === 'string' && fs.existsSync(path.dirname(rec.configPath))) {
      atomicWriteFileSync(rec.configPath, rec.originalContent);
      configRestored = true;
      log(`[Wave UniApp] 已自动还原 ${path.basename(path.dirname(rec.configPath))}/${path.basename(rec.configPath)} 为打包前原样。`);
    } else {
      configRestored = true;
    }

    let branchOk = true;
    if (restoreBranch && rec.switchedFromBranch && rec.projectDir && fs.existsSync(rec.projectDir)) {
      try {
        const safeRef = validateBranchName(rec.switchedFromBranch, '原分支名');
        await runGit(rec.projectDir, ['checkout', safeRef]);
        log(`[Wave UniApp] 已自动切回原分支 ${safeRef}。`);
      } catch (err) {
        branchOk = false;
        log(`[Wave UniApp] 提示：未能自动切回原分支 ${rec.switchedFromBranch}（${err instanceof Error ? err.message : String(err)}）`);
      }
    }

    if (configRestored && branchOk) {
      fs.rmSync(backupPath, { force: true });
      return true;
    }
    if (configRestored && !branchOk) {
      atomicWriteFileSync(
        backupPath,
        JSON.stringify(
          {
            ...rec,
            configPath: '',
            originalContent: '',
            configRestored: true,
          } satisfies ActiveBackupRecord,
          null,
          2,
        ),
      );
      return false;
    }
    return false;
  } catch (err) {
    log(`[Wave UniApp] 还原 config/index.js 备份失败：${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

export function restoreConfigSyncOnExit(dataDir: string, restoreBranch = true): void {
  const backupPath = getBackupFilePath(dataDir);
  if (!fs.existsSync(backupPath)) return;
  try {
    const rec = JSON.parse(fs.readFileSync(backupPath, 'utf8')) as ActiveBackupRecord;
    let configOk = Boolean(rec.configRestored);
    if (!configOk) {
      if (rec.configPath && typeof rec.originalContent === 'string' && fs.existsSync(path.dirname(rec.configPath))) {
        try {
          atomicWriteFileSync(rec.configPath, rec.originalContent);
          configOk = true;
        } catch {
          configOk = false;
        }
      } else {
        configOk = true;
      }
    }

    let branchOk = true;
    if (restoreBranch && rec.switchedFromBranch && rec.projectDir && fs.existsSync(rec.projectDir)) {
      try {
        const safeRef = validateBranchName(rec.switchedFromBranch, '原分支名');
        execFileSync('git', ['checkout', safeRef], {
          cwd: rec.projectDir,
          stdio: 'ignore',
          timeout: 10000,
          env: cleanChildEnv({ ...process.env, LC_ALL: 'C' }),
          windowsHide: true,
        });
        branchOk = true;
      } catch {
        branchOk = false;
      }
    }

    if (configOk && branchOk) {
      fs.rmSync(backupPath, { force: true });
    } else if (configOk && !branchOk) {
      atomicWriteFileSync(
        backupPath,
        JSON.stringify(
          {
            ...rec,
            configPath: '',
            originalContent: '',
            configRestored: true,
          } satisfies ActiveBackupRecord,
          null,
          2,
        ),
      );
    }
  } catch {
    // ignore on exit
  }
}
