import { AppGridPermissionItem, AppInPagePermissionItem } from './types';
import {
  gitShowFile,
  resolveBaseComparisonRef,
  resolveMasterComparisonRef,
  revParseSha,
  runShpmsGit,
} from './gitRunner';

interface RawMenuItem {
  id: string | number | null;
  label: string;
  mobilUrl: string;
  role: string;
  show: boolean | null;
  ignorePermission?: boolean;
}

export interface AppBranchPermBundle {
  gridItems: AppGridPermissionItem[];
  inPageItems: AppInPagePermissionItem[];
}

const masterMenuCache = new Map<string, RawMenuItem[]>();
const appBranchPermCache = new Map<string, AppBranchPermBundle>();

function stripJsCommentsPreserveStrings(source: string): string {
  let out = '';
  let i = 0;
  const len = source.length;
  let quote: '"' | "'" | '`' | null = null;
  let escaped = false;
  while (i < len) {
    const ch = source[i];
    const next = i + 1 < len ? source[i + 1] : '';
    if (quote) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      out += ch;
      i++;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < len && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function skipWs(src: string, idx: number): number {
  while (idx < src.length && /\s/.test(src[idx])) idx++;
  return idx;
}

function readString(src: string, idx: number): { value: string; next: number } {
  const q = src[idx];
  let i = idx + 1;
  let val = '';
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\' && i + 1 < src.length) {
      val += src[i + 1];
      i += 2;
      continue;
    }
    if (ch === q) return { value: val, next: i + 1 };
    val += ch;
    i++;
  }
  return { value: val, next: i };
}

function readTokenExpr(src: string, idx: number, stopSet: Set<string>): { text: string; next: number } {
  let i = idx;
  let p = 0;
  let b = 0;
  let c = 0;
  let q: '"' | "'" | '`' | null = null;
  let esc = false;
  while (i < src.length) {
    const ch = src[i];
    if (q) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === q) q = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      q = ch;
      i++;
      continue;
    }
    if (ch === '(') p++;
    else if (ch === ')') p = Math.max(0, p - 1);
    else if (ch === '[') b++;
    else if (ch === ']') {
      if (p === 0 && b === 0 && c === 0 && stopSet.has(']')) break;
      b = Math.max(0, b - 1);
    } else if (ch === '{') c++;
    else if (ch === '}') {
      if (p === 0 && b === 0 && c === 0 && stopSet.has('}')) break;
      c = Math.max(0, c - 1);
    } else if (p === 0 && b === 0 && c === 0 && stopSet.has(ch)) {
      break;
    }
    i++;
  }
  return { text: src.slice(idx, i).trim(), next: i };
}

function parseMenuObject(src: string, idx: number): { value: Record<string, unknown>; next: number } {
  let i = idx + 1;
  const obj: Record<string, unknown> = {};
  while (i < src.length) {
    i = skipWs(src, i);
    if (i >= src.length) break;
    if (src[i] === '}') return { value: obj, next: i + 1 };
    if (src[i] === ',') {
      i++;
      continue;
    }

    let key = '';
    if (src[i] === "'" || src[i] === '"') {
      const s = readString(src, i);
      key = s.value;
      i = s.next;
    } else {
      const start = i;
      while (i < src.length && /[A-Za-z0-9_$]/.test(src[i])) i++;
      key = src.slice(start, i);
    }
    if (!key) {
      i++;
      continue;
    }
    i = skipWs(src, i);
    if (src[i] !== ':') {
      if (src[i] === ',') i++;
      continue;
    }
    i = skipWs(src, i + 1);
    if (src[i] === "'" || src[i] === '"' || src[i] === '`') {
      const s = readString(src, i);
      obj[key] = s.value;
      i = s.next;
    } else {
      const expr = readTokenExpr(src, i, new Set([',', '}']));
      if (expr.text === 'true') obj[key] = true;
      else if (expr.text === 'false') obj[key] = false;
      else if (expr.text === 'null') obj[key] = null;
      else if (/^-?\d+(?:\.\d+)?$/.test(expr.text)) obj[key] = Number(expr.text);
      else obj[key] = expr.text;
      i = expr.next;
    }
    i = skipWs(src, i);
    if (src[i] === ',') i++;
  }
  return { value: obj, next: i };
}

export function parseMenuListFromIndexVue(vueContent: string): RawMenuItem[] {
  const clean = stripJsCommentsPreserveStrings(vueContent);
  const m = /\bmenuList\s*:\s*\[/.exec(clean);
  if (!m) return [];
  let i = clean.indexOf('[', m.index) + 1;
  const items: RawMenuItem[] = [];

  while (i < clean.length) {
    i = skipWs(clean, i);
    if (i >= clean.length || clean[i] === ']') break;
    if (clean[i] === ',') {
      i++;
      continue;
    }
    if (clean[i] === '{') {
      const parsed = parseMenuObject(clean, i);
      const o = parsed.value;
      const id =
        typeof o.id === 'number' || typeof o.id === 'string'
          ? o.id
          : null;
      const label = typeof o.label === 'string' ? o.label.trim() : '';
      const mobilUrl = typeof o.mobilUrl === 'string' ? o.mobilUrl.trim() : '';
      const role = typeof o.role === 'string' ? o.role.trim() : '';
      const show = typeof o.show === 'boolean' ? o.show : null;
      const ignorePermission = typeof o.ignorePermission === 'boolean' ? o.ignorePermission : undefined;
      if (label || mobilUrl || role || id !== null) {
        items.push({ id, label, mobilUrl, role, show, ignorePermission });
      }
      i = parsed.next;
      continue;
    }
    i++;
  }
  return items;
}

async function loadMasterMenuList(repoPath: string): Promise<RawMenuItem[]> {
  const masterRef = await resolveMasterComparisonRef(repoPath);
  if (!masterRef) return [];
  const masterSha = await revParseSha(repoPath, masterRef);
  if (!masterSha) return [];
  const cacheKey = `${repoPath}|${masterSha}`;
  const cached = masterMenuCache.get(cacheKey);
  if (cached) return cached;
  const content = await gitShowFile(repoPath, masterSha, 'pages/index/index.vue');
  const parsed = content ? parseMenuListFromIndexVue(content) : [];
  masterMenuCache.set(cacheKey, parsed);
  return parsed;
}

function sameMenuIdentity(a: RawMenuItem, b: RawMenuItem): boolean {
  if (a.mobilUrl && b.mobilUrl && a.mobilUrl === b.mobilUrl) return true;
  if (a.role && b.role && a.role === b.role) return true;
  if (a.label && b.label && a.label === b.label && a.id === b.id) return true;
  return false;
}

export async function extractAppBranchPermissions(
  repoPath: string,
  branchName: string,
  effectiveRef: string,
): Promise<AppBranchPermBundle> {
  const baseRef = await resolveBaseComparisonRef(repoPath);
  const [baseSha, refSha] = await Promise.all([
    revParseSha(repoPath, baseRef),
    revParseSha(repoPath, effectiveRef),
  ]);
  if (!baseSha || !refSha || baseSha === refSha) {
    return { gridItems: [], inPageItems: [] };
  }

  let mergeBaseSha = baseSha;
  try {
    const mb = (await runShpmsGit(repoPath, ['merge-base', baseSha, refSha])).trim();
    if (mb) mergeBaseSha = mb;
  } catch {
    // use baseSha fallback
  }

  const masterMenu = await loadMasterMenuList(repoPath);
  const masterKeyTag = masterMenu.length;
  const cacheKey = `${repoPath}|${branchName}|${mergeBaseSha}|${refSha}|${masterKeyTag}`;
  const cached = appBranchPermCache.get(cacheKey);
  if (cached) return cached;

  let changedFiles: string[] = [];
  try {
    const out = await runShpmsGit(repoPath, ['diff', '--name-only', `${mergeBaseSha}..${refSha}`]);
    changedFiles = out.split('\n').map((s) => s.trim()).filter(Boolean);
  } catch {
    return { gridItems: [], inPageItems: [] };
  }

  const gridItems: AppGridPermissionItem[] = [];

  if (changedFiles.includes('pages/index/index.vue')) {
    const [baseVue, refVue] = await Promise.all([
      gitShowFile(repoPath, mergeBaseSha, 'pages/index/index.vue'),
      gitShowFile(repoPath, refSha, 'pages/index/index.vue'),
    ]);
    const baseItems = baseVue ? parseMenuListFromIndexVue(baseVue) : [];
    const refItems = refVue ? parseMenuListFromIndexVue(refVue) : [];

    // Count id frequency in current branch menuList
    const idCountInBranch = new Map<string, number>();
    for (const item of refItems) {
      if (item.id !== null && String(item.id).trim() !== '') {
        const k = String(item.id).trim();
        idCountInBranch.set(k, (idCountInBranch.get(k) || 0) + 1);
      }
    }

    for (const item of refItems) {
      const prev = baseItems.find((b) => sameMenuIdentity(b, item));
      const isAdded = !prev;
      const isRoleOrPermChanged =
        Boolean(prev) &&
        ((prev!.role !== item.role && Boolean(item.role)) ||
          (Boolean(prev!.ignorePermission) && !item.ignorePermission));

      if (!isAdded && !isRoleOrPermChanged) continue;

      const warnings: string[] = [];
      if (item.show !== false) {
        warnings.push(`show 为 ${item.show === null ? '未配置' : String(item.show)}（需默认设为 false）`);
      }
      if (!item.role) {
        warnings.push('未配置 role 权限码');
      }
      if (item.id !== null && String(item.id).trim() !== '') {
        const idKey = String(item.id).trim();
        if ((idCountInBranch.get(idKey) || 0) > 1) {
          warnings.push(`当前分支 menuList 内 id=${idKey} 重复`);
        }
        const conflictInMaster = masterMenu.find(
          (m) =>
            m.id !== null &&
            String(m.id).trim() === idKey &&
            !sameMenuIdentity(m, item),
        );
        if (conflictInMaster) {
          warnings.push(
            `id=${idKey} 与 origin/master 冲突（已被「${conflictInMaster.label || conflictInMaster.mobilUrl}」占用）`,
          );
        }
      }

      gridItems.push({
        repoKey: 'app',
        branch: branchName,
        id: item.id,
        label: item.label || '未命名菜单',
        role: item.role,
        show: item.show,
        mobilUrl: item.mobilUrl,
        warnings,
        changeType: isAdded ? 'added' : 'modified',
      });
    }
  }

  // Scan in-page permissions checks in diff
  const inPageItems: AppInPagePermissionItem[] = [];
  try {
    const diffOut = await runShpmsGit(repoPath, [
      'diff',
      '-U0',
      '--no-color',
      '-G',
      'getStorageSync|permissions',
      `${mergeBaseSha}..${refSha}`,
      '--',
      '*.vue',
      '*.js',
    ]);
    let curFile = '';
    let nextNewLine = 0;
    const fileCache = new Map<string, string[]>();
    const seenInPage = new Set<string>();

    for (const line of diffOut.split('\n')) {
      if (line.startsWith('+++ b/')) {
        curFile = line.slice('+++ b/'.length).trim();
        continue;
      }
      const hm = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      if (hm) {
        nextNewLine = Number(hm[1]);
        continue;
      }
      if (line.startsWith('+') && !line.startsWith('+++') && curFile) {
        const text = line.slice(1);
        const lineNo = nextNewLine++;
        if (/getStorageSync\s*\(\s*['"]permissions['"]\s*\)/.test(text) || /\bpermissions\.(?:includes|indexOf|some|find)\s*\(/.test(text)) {
          const trimmed = text.trim();
          if (trimmed.startsWith('//') || trimmed.startsWith('<!--')) continue;
          const key = `${curFile}:${lineNo}`;
          if (seenInPage.has(key)) continue;
          seenInPage.add(key);

          let fileLines = fileCache.get(curFile);
          if (!fileLines) {
            const raw = await gitShowFile(repoPath, refSha, curFile);
            fileLines = raw ? raw.split('\n') : [];
            fileCache.set(curFile, fileLines);
          }
          const windowText = fileLines
            .slice(Math.max(0, lineNo - 2), Math.min(fileLines.length, lineNo + 8))
            .join('\n');
          const codes: string[] = [];
          for (const cm of windowText.matchAll(/(?:includes|indexOf|===|==)\s*\(?\s*(['"])([^'"]+)\1/g)) {
            const c = cm[2].trim();
            if (c && c !== 'permissions') codes.push(c);
          }
          for (const cm of windowText.matchAll(/(['"])(app_[A-Za-z0-9_:-]+)\1/g)) {
            codes.push(cm[2]);
          }
          inPageItems.push({
            repoKey: 'app',
            branch: branchName,
            filePath: curFile,
            lineNo,
            snippet: trimmed.slice(0, 140),
            codes: [...new Set(codes)],
          });
        }
      }
    }
  } catch {
    // non-fatal
  }

  const bundle: AppBranchPermBundle = { gridItems, inPageItems };
  if (appBranchPermCache.size > 120) {
    const firstKey = appBranchPermCache.keys().next().value;
    if (firstKey) appBranchPermCache.delete(firstKey);
  }
  appBranchPermCache.set(cacheKey, bundle);
  return bundle;
}
