import * as path from 'path';
import { PcPermissionItem } from './types';
import { gitShowFile, resolveBaseComparisonRef, revParseSha, runShpmsGit } from './gitRunner';

export interface RouteMapping {
  level1: string;
  level2: string;
  routePath: string;
  hidden: boolean;
}

interface ParsedRouteNode {
  path?: string;
  name?: string;
  hidden?: boolean;
  metaTitle?: string;
  componentPath?: string;
  spreadName?: string;
  children?: ParsedRouteNode[];
}

const routeMapCache = new Map<string, Map<string, RouteMapping[]>>();
const pcBranchPermCache = new Map<string, PcPermissionItem[]>();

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
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === quote) {
        quote = null;
      }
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

function readStringLiteral(src: string, idx: number): { value: string; next: number } {
  const quote = src[idx];
  let i = idx + 1;
  let val = '';
  while (i < src.length) {
    const ch = src[i];
    if (ch === '\\' && i + 1 < src.length) {
      const esc = src[i + 1];
      if (esc === 'n') val += '\n';
      else if (esc === 't') val += '\t';
      else if (esc === 'r') val += '\r';
      else val += esc;
      i += 2;
      continue;
    }
    if (ch === quote) {
      return { value: val, next: i + 1 };
    }
    val += ch;
    i++;
  }
  return { value: val, next: i };
}

function readIdentifier(src: string, idx: number): { name: string; next: number } {
  let i = idx;
  while (i < src.length && /[A-Za-z0-9_$]/.test(src[i])) i++;
  return { name: src.slice(idx, i), next: i };
}

function readBalancedExpression(src: string, idx: number, stopChars: Set<string>): { text: string; next: number } {
  let i = idx;
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let quote: '"' | "'" | '`' | null = null;
  let escaped = false;

  while (i < src.length) {
    const ch = src[i];
    if (quote) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      i++;
      continue;
    }
    if (ch === '(') depthParen++;
    else if (ch === ')') depthParen = Math.max(0, depthParen - 1);
    else if (ch === '[') depthBracket++;
    else if (ch === ']') {
      if (depthBracket === 0 && depthParen === 0 && depthBrace === 0 && stopChars.has(']')) break;
      depthBracket = Math.max(0, depthBracket - 1);
    } else if (ch === '{') depthBrace++;
    else if (ch === '}') {
      if (depthBrace === 0 && depthParen === 0 && depthBracket === 0 && stopChars.has('}')) break;
      depthBrace = Math.max(0, depthBrace - 1);
    } else if (depthParen === 0 && depthBracket === 0 && depthBrace === 0 && stopChars.has(ch)) {
      break;
    }
    i++;
  }

  return { text: src.slice(idx, i).trim(), next: i };
}

function normalizeComponentImport(spec: string): string {
  let s = spec.trim();
  if (s.startsWith('@/')) {
    s = `src/${s.slice(2)}`;
  } else if (s.startsWith('/')) {
    s = s.slice(1);
  }
  s = path.posix.normalize(s).replace(/^\.\//, '');
  if (!s.endsWith('.vue') && !s.endsWith('.js') && !s.endsWith('.ts')) {
    // Keep as-is; may be matched with .vue later
  }
  return s;
}

function parseJsValue(src: string, idx: number): { value: unknown; next: number } {
  let i = skipWs(src, idx);
  if (i >= src.length) return { value: undefined, next: i };

  const ch = src[i];
  if (ch === '{') return parseJsObject(src, i);
  if (ch === '[') return parseJsArray(src, i);
  if (ch === "'" || ch === '"' || ch === '`') {
    const str = readStringLiteral(src, i);
    const after = skipWs(src, str.next);
    // Handle simple string concatenation or || fallback if present
    if (after < src.length && (src[after] === '+' || src[after] === '|')) {
      const rest = readBalancedExpression(src, i, new Set([',', '}', ']']));
      return { value: str.value || rest.text, next: rest.next };
    }
    return { value: str.value, next: str.next };
  }

  const expr = readBalancedExpression(src, i, new Set([',', '}', ']']));
  const text = expr.text;
  if (text === 'true') return { value: true, next: expr.next };
  if (text === 'false') return { value: false, next: expr.next };
  if (text === 'null') return { value: null, next: expr.next };
  if (/^-?\d+(?:\.\d+)?$/.test(text)) return { value: Number(text), next: expr.next };

  const importMatch = text.match(/import\s*\(\s*(['"`])([^'"`]+)\1\s*\)/);
  if (importMatch) {
    return { value: { __importPath: normalizeComponentImport(importMatch[2]) }, next: expr.next };
  }
  return { value: text, next: expr.next };
}

function parseJsArray(src: string, idx: number): { value: unknown[]; next: number } {
  let i = idx + 1; // skip '['
  const arr: unknown[] = [];

  while (i < src.length) {
    i = skipWs(src, i);
    if (i >= src.length) break;
    if (src[i] === ']') {
      return { value: arr, next: i + 1 };
    }
    if (src[i] === ',') {
      i++;
      continue;
    }
    if (src.slice(i, i + 3) === '...') {
      const id = readIdentifier(src, skipWs(src, i + 3));
      arr.push({ __spread: id.name });
      i = id.next;
      continue;
    }
    const item = parseJsValue(src, i);
    arr.push(item.value);
    i = skipWs(src, item.next);
    if (src[i] === ',') i++;
  }
  return { value: arr, next: i };
}

function parseJsObject(src: string, idx: number): { value: Record<string, unknown>; next: number } {
  let i = idx + 1; // skip '{'
  const obj: Record<string, unknown> = {};

  while (i < src.length) {
    i = skipWs(src, i);
    if (i >= src.length) break;
    if (src[i] === '}') {
      return { value: obj, next: i + 1 };
    }
    if (src[i] === ',') {
      i++;
      continue;
    }

    if (src.slice(i, i + 3) === '...') {
      const expr = readBalancedExpression(src, i + 3, new Set([',', '}']));
      i = expr.next;
      continue;
    }

    let key = '';
    if (src[i] === "'" || src[i] === '"') {
      const str = readStringLiteral(src, i);
      key = str.value;
      i = str.next;
    } else if (src[i] === '[') {
      const expr = readBalancedExpression(src, i, new Set([':']));
      key = expr.text;
      i = expr.next;
    } else {
      const id = readIdentifier(src, i);
      key = id.name;
      i = id.next;
    }

    if (!key) {
      // Defensive advance to avoid infinite loop on unexpected syntax
      i++;
      continue;
    }

    i = skipWs(src, i);
    if (src[i] === ':') {
      i++;
      const val = parseJsValue(src, i);
      obj[key] = val.value;
      i = skipWs(src, val.next);
    } else {
      // Shorthand property or method
      if (src[i] === '(') {
        const expr = readBalancedExpression(src, i, new Set([',', '}']));
        i = expr.next;
      }
      obj[key] = key;
    }
    if (src[i] === ',') i++;
  }

  return { value: obj, next: i };
}

function extractExportedRouteArray(source: string, exportName: string): unknown[] {
  const clean = stripJsCommentsPreserveStrings(source);
  const re = new RegExp(`export\\s+(?:const|let|var)\\s+${exportName}\\s*=\\s*\\[`);
  const m = re.exec(clean);
  if (!m) return [];
  const bracketIdx = clean.indexOf('[', m.index);
  if (bracketIdx < 0) return [];
  const parsed = parseJsArray(clean, bracketIdx);
  return parsed.value;
}

function joinRoutePath(parentPath: string, childPath: string): string {
  const p = (parentPath || '').trim();
  const c = (childPath || '').trim();
  if (!c) return p || '/';
  if (c.startsWith('/')) return c;
  if (!p || p === '/') return `/${c}`;
  return `${p.replace(/\/+$/, '')}/${c}`;
}

function toParsedNode(raw: unknown): ParsedRouteNode | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.__spread === 'string') {
    return { spreadName: obj.__spread };
  }
  const meta = obj.meta && typeof obj.meta === 'object' ? (obj.meta as Record<string, unknown>) : undefined;
  const comp =
    obj.component && typeof obj.component === 'object'
      ? ((obj.component as Record<string, unknown>).__importPath as string | undefined)
      : undefined;
  const children = Array.isArray(obj.children)
    ? obj.children.map(toParsedNode).filter((x): x is ParsedRouteNode => Boolean(x))
    : undefined;

  return {
    path: typeof obj.path === 'string' ? obj.path : undefined,
    name: typeof obj.name === 'string' ? obj.name : undefined,
    hidden: typeof obj.hidden === 'boolean' ? obj.hidden : undefined,
    metaTitle: meta && typeof meta.title === 'string' ? meta.title.trim() : undefined,
    componentPath: comp,
    children,
  };
}

function expandSpreads(
  nodes: ParsedRouteNode[],
  spreadDict: Record<string, ParsedRouteNode[]>,
): ParsedRouteNode[] {
  const out: ParsedRouteNode[] = [];
  for (const n of nodes) {
    if (n.spreadName) {
      const target = spreadDict[n.spreadName];
      if (target) out.push(...expandSpreads(target, spreadDict));
      continue;
    }
    out.push({
      ...n,
      children: n.children ? expandSpreads(n.children, spreadDict) : undefined,
    });
  }
  return out;
}

export async function parsePcRoutesAtRef(
  repoPath: string,
  ref: string,
): Promise<Map<string, RouteMapping[]>> {
  const baseFallback = await resolveBaseComparisonRef(repoPath);
  const readRouterFile = async (rel: string): Promise<{ text: string; blobKey: string }> => {
    const content = (await gitShowFile(repoPath, ref, rel)) ?? (await gitShowFile(repoPath, baseFallback, rel)) ?? '';
    const sha = (await revParseSha(repoPath, ref)) || ref;
    return { text: content, blobKey: `${sha}:${rel}:${content.length}` };
  };

  const [constFile, bizFile, commFile] = await Promise.all([
    readRouterFile('src/router/constantRoutes.js'),
    readRouterFile('src/router/businessRoutes.js'),
    readRouterFile('src/router/commercialRoutes.js'),
  ]);

  const cacheKey = `${constFile.blobKey}|${bizFile.blobKey}|${commFile.blobKey}`;
  const cached = routeMapCache.get(cacheKey);
  if (cached) return cached;

  const businessNodes = extractExportedRouteArray(bizFile.text, 'businessRoutes')
    .map(toParsedNode)
    .filter((x): x is ParsedRouteNode => Boolean(x));
  const commercialNodes = extractExportedRouteArray(commFile.text, 'commercialRoutes')
    .map(toParsedNode)
    .filter((x): x is ParsedRouteNode => Boolean(x));
  const staticRaw = extractExportedRouteArray(constFile.text, 'staticRoutes')
    .map(toParsedNode)
    .filter((x): x is ParsedRouteNode => Boolean(x));

  const expanded = expandSpreads(staticRaw, {
    businessRoutes: businessNodes,
    commercialRoutes: commercialNodes,
  });

  const routeMap = new Map<string, RouteMapping[]>();

  const walk = (nodes: ParsedRouteNode[], parentPath: string, titleChain: string[], inheritedHidden: boolean) => {
    for (const node of nodes) {
      const fullPath = node.path !== undefined ? joinRoutePath(parentPath, node.path) : parentPath;
      const nextTitles = node.metaTitle ? [...titleChain, node.metaTitle] : [...titleChain];
      const isHidden = Boolean(node.hidden ?? inheritedHidden);

      if (node.componentPath) {
        const key = normalizeComponentImport(node.componentPath);
        const level1 = nextTitles[0] || (node.name ? `页面(${node.name})` : '独立页面');
        const level2 =
          nextTitles.length > 1
            ? nextTitles.slice(1).join(' / ')
            : nextTitles[0] || node.name || path.posix.basename(key, '.vue');

        const existing = routeMap.get(key) || [];
        if (!existing.some((r) => r.routePath === fullPath && r.level1 === level1 && r.level2 === level2)) {
          existing.push({
            level1,
            level2,
            routePath: fullPath || '/',
            hidden: isHidden,
          });
          routeMap.set(key, existing);
        }
      }

      if (node.children && node.children.length > 0) {
        walk(node.children, fullPath, nextTitles, isHidden);
      }
    }
  };

  walk(expanded, '', [], false);

  if (routeMapCache.size > 24) {
    const firstKey = routeMapCache.keys().next().value;
    if (firstKey) routeMapCache.delete(firstKey);
  }
  routeMapCache.set(cacheKey, routeMap);
  return routeMap;
}

function buildCommentedLineSet(content: string): Set<number> {
  const commentedLines = new Set<number>();
  let i = 0;
  let line = 1;
  let inComment = false;
  let quote: '"' | "'" | null = null;

  while (i < content.length) {
    const ch = content[i];
    if (ch === '\n') {
      if (inComment) commentedLines.add(line);
      line++;
      i++;
      continue;
    }

    if (inComment) {
      commentedLines.add(line);
      if (content.startsWith('-->', i)) {
        inComment = false;
        i += 3;
        continue;
      }
      i++;
      continue;
    }

    if (quote) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }

    if (content.startsWith('<!--', i)) {
      inComment = true;
      commentedLines.add(line);
      i += 4;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
    }
    i++;
  }
  return commentedLines;
}

function extractCodesFromAttrValue(rawAttr: string): string[] {
  const trimmed = rawAttr.trim();
  if (!trimmed) return [];
  const codes: string[] = [];
  const strRegex = /(['"])([^'"\\]*(?:\\.[^'"\\]*)*)\1/g;
  let m: RegExpExecArray | null;
  while ((m = strRegex.exec(trimmed)) !== null) {
    const val = m[2].trim();
    if (val) codes.push(val);
  }
  if (codes.length === 0) {
    codes.push(trimmed);
  }
  return [...new Set(codes)];
}

function extractVHasCallsFromFragment(text: string): string[][] {
  const results: string[][] = [];
  const re = /\bv-has(?:\.[^=\s]+)?\s*=\s*(?:"([^"]*)"|'([^']*)')/gs;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    const raw = m[1] !== undefined ? m[1] : m[2] || '';
    const codes = extractCodesFromAttrValue(raw);
    if (codes.length > 0) results.push(codes);
  }
  return results;
}

function findCharIndexOfLine(lines: string[], lineNo: number): number {
  let offset = 0;
  for (let i = 0; i < Math.min(lineNo - 1, lines.length); i++) {
    offset += lines[i].length + 1;
  }
  return offset;
}

function cleanExtractedButtonText(rawHtml: string): string {
  let s = rawHtml
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<el-icon\b[^>]*>[\s\S]*?<\/el-icon>/gi, ' ')
    .replace(/<svg\b[^>]*>[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<i\b[^>]*>[\s\S]*?<\/i>/gi, ' ')
    .replace(/<[^>]+>/g, ' ');

  // Keep static text around {{ ... }} when available; otherwise extract quoted strings inside {{ ... }}
  const withoutMustache = s.replace(/\{\{[\s\S]*?\}\}/g, ' ').replace(/[()（）]/g, ' ').replace(/\s+/g, ' ').trim();
  if (withoutMustache && /[\u4e00-\u9fa5A-Za-z0-9]/.test(withoutMustache)) {
    // Also check if s had e.g. "改动历史({{ ... }})" -> preserve clean Chinese text without empty parens
    const collapsed = s
      .replace(/\(\s*\{\{[\s\S]*?\}\}\s*\)/g, '')
      .replace(/（\s*\{\{[\s\S]*?\}\}\s*）/g, '')
      .replace(/\{\{[\s\S]*?\}\}/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    return collapsed || withoutMustache;
  }

  const mustacheLiterals: string[] = [];
  for (const mm of s.matchAll(/\{\{([\s\S]*?)\}\}/g)) {
    for (const sm of mm[1].matchAll(/(['"])([^'"]+)\1/g)) {
      const lit = sm[2].trim();
      if (lit) mustacheLiterals.push(lit);
    }
  }
  if (mustacheLiterals.length > 0) {
    return [...new Set(mustacheLiterals)].join(' / ');
  }
  return s.replace(/\s+/g, ' ').trim();
}

function findTagOpenEnd(content: string, tagStart: number): number {
  let i = tagStart;
  let quote: '"' | "'" | null = null;
  while (i < content.length) {
    const ch = content[i];
    if (quote) {
      if (ch === '\\') {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      i++;
      continue;
    }
    if (ch === '>') return i;
    i++;
  }
  return -1;
}

function extractButtonLabelAtLine(fileContent: string, lineNo: number): string {
  const lines = fileContent.split('\n');
  const lineStartOffset = findCharIndexOfLine(lines, lineNo);
  const lineText = lines[lineNo - 1] || '';
  const vHasInLine = lineText.search(/\bv-has\b/);
  const anchorOffset = lineStartOffset + Math.max(0, vHasInLine);

  // Search backwards up to 1500 chars for the opening `<tag`
  const searchFloor = Math.max(0, anchorOffset - 1500);
  let tagStart = -1;
  for (let i = anchorOffset; i >= searchFloor; i--) {
    if (fileContent[i] === '<' && /[A-Za-z]/.test(fileContent[i + 1] || '')) {
      const openEnd = findTagOpenEnd(fileContent, i);
      if (openEnd >= anchorOffset || openEnd === -1) {
        tagStart = i;
        break;
      }
    }
  }

  if (tagStart === -1) {
    return cleanExtractedButtonText(lineText) || '未命名按钮';
  }

  const tagNameMatch = fileContent.slice(tagStart + 1, tagStart + 64).match(/^([A-Za-z0-9_-]+)/);
  const tagName = tagNameMatch ? tagNameMatch[1] : 'el-button';
  const openTagEnd = findTagOpenEnd(fileContent, tagStart);
  if (openTagEnd === -1) {
    return cleanExtractedButtonText(lineText) || `<${tagName}>`;
  }

  const openTagSource = fileContent.slice(tagStart, openTagEnd + 1);
  const isSelfClosing = /\/\s*>$/.test(openTagSource);

  let innerLabel = '';
  if (!isSelfClosing) {
    // Scan forward for matching </tagName>
    const lowerTag = tagName.toLowerCase();
    const tagRe = new RegExp(`<(\\/)?${tagName}(?=[\\s>/])`, 'gi');
    tagRe.lastIndex = openTagEnd + 1;
    let depth = 1;
    let closeStart = -1;
    let m: RegExpExecArray | null;
    while ((m = tagRe.exec(fileContent)) !== null) {
      if (m.index - openTagEnd > 8000) break;
      const isClose = Boolean(m[1]);
      if (isClose) {
        depth--;
        if (depth === 0) {
          closeStart = m.index;
          break;
        }
      } else {
        const subEnd = findTagOpenEnd(fileContent, m.index);
        const subSelfClose = subEnd !== -1 && fileContent[subEnd - 1] === '/';
        if (!subSelfClose) depth++;
      }
      if (lowerTag === 'input') break;
    }

    if (closeStart !== -1) {
      const innerRaw = fileContent.slice(openTagEnd + 1, closeStart);
      innerLabel = cleanExtractedButtonText(innerRaw);
    }
  }

  if (innerLabel) return innerLabel;

  // Fallback attributes on element itself
  const attrLabelMatch =
    openTagSource.match(/\b(?:label|title|content|placeholder)\s*=\s*(['"])([^'"]+)\1/) ||
    openTagSource.match(/\baria-label\s*=\s*(['"])([^'"]+)\1/);
  if (attrLabelMatch && attrLabelMatch[2].trim()) {
    return attrLabelMatch[2].trim();
  }

  // Fallback: check 3 lines above for <el-tooltip content="...">
  const prevLines = lines.slice(Math.max(0, lineNo - 5), lineNo).join('\n');
  const tooltipMatch = prevLines.match(/<el-tooltip\b[^>]*\bcontent\s*=\s*(['"])([^'"]+)\1/);
  if (tooltipMatch && tooltipMatch[2].trim()) {
    return tooltipMatch[2].trim();
  }

  return `<${tagName}>`;
}

function resolveImportSpecifier(fromFile: string, spec: string): string[] {
  let base = spec.trim();
  if (base.startsWith('@/')) {
    base = `src/${base.slice(2)}`;
  } else if (base.startsWith('./') || base.startsWith('../')) {
    base = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), base));
  } else {
    return [];
  }
  base = base.replace(/^\.\//, '');
  if (/\.(?:vue|js|ts)$/.test(base)) {
    return [base];
  }
  return [`${base}.vue`, `${base}/index.vue`, `${base}.js`, `${base}.ts`];
}

function extractImportedSpecs(content: string): string[] {
  const specs: string[] = [];
  for (const m of content.matchAll(/\bimport\s+[\s\S]*?\s+from\s+(['"])([^'"]+)\1/g)) {
    specs.push(m[2]);
  }
  for (const m of content.matchAll(/\bimport\s*\(\s*(['"])([^'"]+)\1\s*\)/g)) {
    specs.push(m[2]);
  }
  return specs;
}

async function resolveRouteMappingsForComponent(
  repoPath: string,
  ref: string,
  componentFile: string,
  routeMap: Map<string, RouteMapping[]>,
  changedFilesSet: Set<string>,
): Promise<{ mappings: RouteMapping[]; viaSubcomponent: boolean }> {
  const normalized = componentFile.replace(/^\.\//, '');
  const direct = routeMap.get(normalized);
  if (direct && direct.length > 0) {
    return { mappings: direct, viaSubcomponent: false };
  }

  // BFS reverse import trace up to depth 3
  const visited = new Set<string>([normalized]);
  let frontier: string[] = [normalized];
  const resolvedRoutes: RouteMapping[] = [];
  const seenRouteKey = new Set<string>();

  for (let depth = 0; depth < 3 && frontier.length > 0; depth++) {
    const nextFrontier: string[] = [];
    for (const target of frontier) {
      const base = path.posix.basename(target, path.posix.extname(target));
      const parentDir = path.posix.basename(path.posix.dirname(target));
      const searchTokens =
        base === 'index' && parentDir && parentDir !== 'src'
          ? [parentDir]
          : [base, `${parentDir}/${base}`];

      const candidateSet = new Set<string>();
      for (const tok of searchTokens) {
        if (!tok || tok.length < 3) continue;
        try {
          const out = await runShpmsGit(repoPath, ['grep', '-l', '-F', tok, ref, '--', 'src/']);
          for (const line of out.split('\n')) {
            const p = line.trim().replace(new RegExp(`^${ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}:`), '');
            if (p && p.endsWith('.vue')) candidateSet.add(p);
          }
        } catch {
          // grep exits 1 when no matches
        }
      }

      for (const cand of candidateSet) {
        if (visited.has(cand)) continue;
        const candContent = await gitShowFile(repoPath, ref, cand);
        if (!candContent) continue;
        const specs = extractImportedSpecs(candContent);
        const actuallyImportsTarget = specs.some((sp) => resolveImportSpecifier(cand, sp).includes(target));
        if (!actuallyImportsTarget) continue;

        visited.add(cand);
        const hit = routeMap.get(cand);
        if (hit && hit.length > 0) {
          for (const r of hit) {
            const rk = `${r.routePath}|${r.level1}|${r.level2}`;
            if (!seenRouteKey.has(rk)) {
              seenRouteKey.add(rk);
              resolvedRoutes.push({
                ...r,
                // Boost sort priority if this parent page was also touched in this branch
                level2: changedFilesSet.has(cand) ? r.level2 : r.level2,
              });
            }
          }
        } else {
          nextFrontier.push(cand);
        }
      }
    }
    frontier = nextFrontier.slice(0, 12);
    if (resolvedRoutes.length > 0) break;
  }

  return { mappings: resolvedRoutes, viaSubcomponent: resolvedRoutes.length > 0 };
}

interface FileDiffHunkData {
  addedLines: Array<{ lineNo: number; text: string }>;
  removedLines: string[];
}

function parseUnifiedZeroDiffByFile(diffText: string): Map<string, FileDiffHunkData> {
  const result = new Map<string, FileDiffHunkData>();
  let currentFile = '';
  let nextNewLine = 0;

  for (const line of diffText.split('\n')) {
    if (line.startsWith('diff --git ')) {
      currentFile = '';
      continue;
    }
    if (line.startsWith('+++ b/')) {
      currentFile = line.slice('+++ b/'.length).trim();
      if (currentFile && !result.has(currentFile)) {
        result.set(currentFile, { addedLines: [], removedLines: [] });
      }
      continue;
    }
    if (!currentFile) continue;
    const hunkMatch = line.match(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunkMatch) {
      nextNewLine = Number(hunkMatch[1]);
      continue;
    }
    if (line.startsWith('+') && !line.startsWith('+++')) {
      result.get(currentFile)!.addedLines.push({ lineNo: nextNewLine, text: line.slice(1) });
      nextNewLine++;
    } else if (line.startsWith('-') && !line.startsWith('---')) {
      result.get(currentFile)!.removedLines.push(line.slice(1));
    }
  }
  return result;
}

export async function extractPcBranchPermissions(
  repoPath: string,
  branchName: string,
  effectiveRef: string,
): Promise<PcPermissionItem[]> {
  const baseRef = await resolveBaseComparisonRef(repoPath);
  const [baseSha, refSha] = await Promise.all([
    revParseSha(repoPath, baseRef),
    revParseSha(repoPath, effectiveRef),
  ]);
  if (!baseSha || !refSha || baseSha === refSha) return [];

  const cacheKey = `${repoPath}|${branchName}|${baseSha}|${refSha}`;
  const cached = pcBranchPermCache.get(cacheKey);
  if (cached) return cached;

  let diffText = '';
  try {
    diffText = await runShpmsGit(repoPath, [
      'diff',
      '-U0',
      '--no-color',
      '-G',
      'v-has',
      `${baseSha}...${refSha}`,
      '--',
      '*.vue',
    ]);
  } catch {
    return [];
  }

  if (!diffText.trim()) {
    pcBranchPermCache.set(cacheKey, []);
    return [];
  }

  const fileDiffs = parseUnifiedZeroDiffByFile(diffText);
  if (fileDiffs.size === 0) {
    pcBranchPermCache.set(cacheKey, []);
    return [];
  }

  let changedFilesSet = new Set<string>();
  try {
    const changedOut = await runShpmsGit(repoPath, ['diff', '--name-only', `${baseSha}...${refSha}`]);
    changedFilesSet = new Set(changedOut.split('\n').map((s) => s.trim()).filter(Boolean));
  } catch {
    // optional
  }

  const routeMap = await parsePcRoutesAtRef(repoPath, refSha);
  const items: PcPermissionItem[] = [];
  const seenKeys = new Set<string>();

  for (const [filePath, hunkData] of fileDiffs.entries()) {
    // Quick check if any added line mentions v-has
    if (!hunkData.addedLines.some((l) => l.text.includes('v-has'))) continue;

    const fileContent = await gitShowFile(repoPath, refSha, filePath);
    if (!fileContent) continue;

    const commentedLines = buildCommentedLineSet(fileContent);

    // Count removed occurrences of each code so modified-in-place lines aren't double-reported
    const removedCodeCounts = new Map<string, number>();
    for (const remLine of hunkData.removedLines) {
      if (/^\s*<!--/.test(remLine)) continue;
      for (const codeGroup of extractVHasCallsFromFragment(remLine)) {
        for (const code of codeGroup) {
          removedCodeCounts.set(code, (removedCodeCounts.get(code) || 0) + 1);
        }
      }
    }

    const addedOccurrences: Array<{ lineNo: number; code: string }> = [];
    const lines = fileContent.split('\n');

    for (const added of hunkData.addedLines) {
      if (!added.text.includes('v-has')) continue;
      if (commentedLines.has(added.lineNo)) continue;

      // Read a small multi-line window in case v-has="[...]" spans multiple lines
      const windowText = lines.slice(added.lineNo - 1, Math.min(lines.length, added.lineNo + 6)).join('\n');
      const vHasLineMatch = windowText.match(/\bv-has(?:\.[^=\s]+)?\s*=\s*(?:"[^"]*"|'[^']*')/s);
      const fragment = vHasLineMatch ? vHasLineMatch[0] : added.text;
      const groups = extractVHasCallsFromFragment(fragment);
      for (const group of groups) {
        for (const code of group) {
          addedOccurrences.push({ lineNo: added.lineNo, code });
        }
      }
    }

    // Filter out occurrences matched by removed lines
    const netNewOccurrences: Array<{ lineNo: number; code: string }> = [];
    for (const occ of addedOccurrences) {
      const remCount = removedCodeCounts.get(occ.code) || 0;
      if (remCount > 0) {
        removedCodeCounts.set(occ.code, remCount - 1);
        continue;
      }
      netNewOccurrences.push(occ);
    }

    if (netNewOccurrences.length === 0) continue;

    const { mappings, viaSubcomponent } = await resolveRouteMappingsForComponent(
      repoPath,
      refSha,
      filePath,
      routeMap,
      changedFilesSet,
    );

    for (const occ of netNewOccurrences) {
      const buttonName = extractButtonLabelAtLine(fileContent, occ.lineNo);

      if (mappings.length === 0) {
        const dedupKey = `${branchName}|unmapped|${filePath}|${buttonName}|${occ.code}`;
        if (seenKeys.has(dedupKey)) continue;
        seenKeys.add(dedupKey);
        items.push({
          repoKey: 'pc',
          branch: branchName,
          level1: '未映射(请核对)',
          level2: filePath,
          routePath: '—',
          buttonName,
          code: occ.code,
          filePath,
          lineNo: occ.lineNo,
          unmapped: true,
          note: `源码位置：${filePath}:${occ.lineNo}`,
        });
        continue;
      }

      const cappedMappings = mappings.slice(0, 6);
      const extraNote =
        viaSubcomponent && mappings.length > 6
          ? `公共组件 ${path.posix.basename(filePath)} 被 ${mappings.length} 个路由页面引用（仅展示前 6 项）`
          : viaSubcomponent
            ? `来自子组件 ${filePath}:${occ.lineNo}`
            : undefined;

      for (const rm of cappedMappings) {
        const dedupKey = `${branchName}|${rm.routePath}|${buttonName}|${occ.code}`;
        if (seenKeys.has(dedupKey)) continue;
        seenKeys.add(dedupKey);
        items.push({
          repoKey: 'pc',
          branch: branchName,
          level1: rm.level1,
          level2: rm.level2,
          routePath: rm.routePath,
          buttonName,
          code: occ.code,
          filePath,
          lineNo: occ.lineNo,
          viaSubcomponent,
          note: extraNote,
        });
      }
    }
  }

  if (pcBranchPermCache.size > 120) {
    const firstKey = pcBranchPermCache.keys().next().value;
    if (firstKey) pcBranchPermCache.delete(firstKey);
  }
  pcBranchPermCache.set(cacheKey, items);
  return items;
}
