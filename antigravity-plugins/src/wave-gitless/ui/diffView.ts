export interface ParsedDiffLine {
  type: 'ctx' | 'add' | 'del' | 'meta';
  text: string;
  oldLno: number | null;
  newLno: number | null;
}

export interface ParsedHunk {
  index: number;
  header: string;
  lines: ParsedDiffLine[];
}

export interface ParsedDiffFile {
  displayTitle: string;
  filePath: string;
  isNewFile: boolean;
  metaLines: string[];
  hunks: ParsedHunk[];
}

export interface DiffRenderOptions {
  layout: 'unified' | 'split';
  wrap: boolean;
  hunkActions?: {
    staged: boolean;
    canHunkAct: boolean;
    confirmDiscardKey: string | null;
    onRequestConfirmDiscard: (key: string | null) => void;
    onStageHunk: (hunkIndex: number, header: string) => void;
    onUnstageHunk: (hunkIndex: number, header: string) => void;
    onDiscardHunk: (hunkIndex: number, header: string) => void;
  };
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const GUTTER_W = 30;
const containerCleanups = new WeakMap<HTMLElement, () => void>();
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder('utf-8');

function unquoteGitPath(raw: string): string {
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

function extractPathFromDiffGitLine(line: string): string {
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

function translateMetaLine(line: string): string | null {
  if (
    line.startsWith('index ') ||
    line.startsWith('--- ') ||
    line.startsWith('+++ ')
  ) {
    return null;
  }
  if (line.startsWith('new file mode ')) return '（新增文件）';
  if (line.startsWith('deleted file mode ')) return '（已删除文件）';
  if (line.startsWith('rename from ')) return `原路径：${line.slice('rename from '.length)}`;
  if (line.startsWith('rename to ')) return `新路径：${line.slice('rename to '.length)}`;
  if (line.startsWith('similarity index ')) return `相似度：${line.slice('similarity index '.length)}`;
  if (line.startsWith('Binary files ') && line.endsWith(' differ')) return '（二进制文件存在差异，无法以文本形式预览）';
  if (line === '\\ No newline at end of file') return '（文件末尾无换行符）';
  return undefined as unknown as null;
}

export function parseUnifiedDiff(diffText: string): { files: ParsedDiffFile[]; looseLines: string[] } {
  const rawLines = diffText.split(/\r?\n/);
  const files: ParsedDiffFile[] = [];
  const looseLines: string[] = [];

  let curFile: ParsedDiffFile | null = null;
  let curHunk: ParsedHunk | null = null;
  let curOldPath = '';
  let oldLno = 0;
  let newLno = 0;

  for (let i = 0; i < rawLines.length; i += 1) {
    const line = rawLines[i];
    if (line.startsWith('diff --git ')) {
      const parsedPath = extractPathFromDiffGitLine(line);
      const filePath = parsedPath || line;
      curOldPath = '';
      curFile = {
        displayTitle: parsedPath ? `文件：${parsedPath}` : line,
        filePath,
        isNewFile: false,
        metaLines: [],
        hunks: [],
      };
      files.push(curFile);
      curHunk = null;
      continue;
    }

    if (!curFile) {
      if (line.trim() || looseLines.length > 0) {
        looseLines.push(line);
      }
      continue;
    }

    if (!curHunk) {
      if (line.startsWith('--- ')) {
        const rawOld = line.slice(4).trim();
        if (rawOld !== '/dev/null') {
          curOldPath = unquoteGitPath(rawOld);
        }
        continue;
      }
      if (line.startsWith('+++ ')) {
        const rawNew = line.slice(4).trim();
        const resolved = rawNew === '/dev/null' ? curOldPath : unquoteGitPath(rawNew);
        if (resolved) {
          curFile.filePath = resolved;
          curFile.displayTitle = `文件：${resolved}`;
        }
        continue;
      }
      if (line.startsWith('new file mode ')) {
        curFile.isNewFile = true;
      }
    }

    if (line.startsWith('@@ ')) {
      const hm = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      oldLno = hm ? Number(hm[1]) : 1;
      newLno = hm ? Number(hm[2]) : 1;
      curHunk = {
        index: curFile.hunks.length,
        header: line,
        lines: [],
      };
      curFile.hunks.push(curHunk);
      continue;
    }

    if (!curHunk) {
      const translated = translateMetaLine(line);
      if (translated === null) continue;
      if (translated !== undefined) {
        curFile.metaLines.push(translated);
      } else if (line.trim()) {
        curFile.metaLines.push(line);
      }
      continue;
    }

    if (line === '\\ No newline at end of file') {
      curHunk.lines.push({
        type: 'meta',
        text: '（文件末尾无换行符）',
        oldLno: null,
        newLno: null,
      });
      continue;
    }

    if (line.startsWith('... [')) {
      curHunk.lines.push({
        type: 'meta',
        text: line,
        oldLno: null,
        newLno: null,
      });
      continue;
    }

    if (line.startsWith('+')) {
      curHunk.lines.push({
        type: 'add',
        text: line.slice(1),
        oldLno: null,
        newLno,
      });
      newLno += 1;
    } else if (line.startsWith('-')) {
      curHunk.lines.push({
        type: 'del',
        text: line.slice(1),
        oldLno,
        newLno: null,
      });
      oldLno += 1;
    } else {
      // Ignore trailing empty split element after final newline
      if (i === rawLines.length - 1 && line === '') continue;
      curHunk.lines.push({
        type: 'ctx',
        text: line.startsWith(' ') ? line.slice(1) : line,
        oldLno,
        newLno,
      });
      oldLno += 1;
      newLno += 1;
    }
  }

  return { files, looseLines };
}

// ============================================================
// IDEA-Style Block Grouping & Intra-Line Word Diff
// ============================================================

type DiffBlockKind = 'ctx' | 'meta' | 'add' | 'del' | 'mod';

interface DiffBlock {
  blockId: number; // >= 0 for change blocks (add/del/mod), -1 for ctx/meta
  kind: DiffBlockKind;
  leftLines: ParsedDiffLine[];
  rightLines: ParsedDiffLine[];
}

interface TextRange {
  start: number;
  end: number;
  cls: string;
}

interface InlineSpan {
  start: number;
  end: number;
  changed: boolean;
}

function buildDiffBlocks(lines: ParsedDiffLine[], nextBlockId: () => number): DiffBlock[] {
  const blocks: DiffBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];
    if (line.type === 'ctx') {
      const ctxs: ParsedDiffLine[] = [];
      while (i < lines.length && lines[i].type === 'ctx') {
        ctxs.push(lines[i]);
        i += 1;
      }
      blocks.push({ blockId: -1, kind: 'ctx', leftLines: ctxs, rightLines: ctxs });
      continue;
    }
    if (line.type === 'meta') {
      const metas: ParsedDiffLine[] = [];
      while (i < lines.length && lines[i].type === 'meta') {
        metas.push(lines[i]);
        i += 1;
      }
      blocks.push({ blockId: -1, kind: 'meta', leftLines: metas, rightLines: metas });
      continue;
    }

    const dels: ParsedDiffLine[] = [];
    const adds: ParsedDiffLine[] = [];
    while (i < lines.length && lines[i].type === 'del') {
      dels.push(lines[i]);
      i += 1;
    }
    while (i < lines.length && lines[i].type === 'add') {
      adds.push(lines[i]);
      i += 1;
    }

    const kind: DiffBlockKind = dels.length > 0 && adds.length > 0 ? 'mod' : adds.length > 0 ? 'add' : 'del';
    blocks.push({
      blockId: nextBlockId(),
      kind,
      leftLines: dels,
      rightLines: adds,
    });
  }

  return blocks;
}

const TOKEN_RE = /[A-Za-z0-9_$]+|[\u4e00-\u9fa5]+|\s+|[^\sA-Za-z0-9_$\u4e00-\u9fa5]/g;

function tokenizeWords(text: string): Array<{ text: string; start: number; end: number }> {
  const tokens: Array<{ text: string; start: number; end: number }> = [];
  TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_RE.exec(text)) !== null) {
    tokens.push({ text: m[0], start: m.index, end: m.index + m[0].length });
  }
  return tokens;
}

function tokenSimilarity(a: string, b: string): number {
  if (a === b) return 1;
  const ta = tokenizeWords(a).filter((t) => t.text.trim().length > 0);
  const tb = tokenizeWords(b).filter((t) => t.text.trim().length > 0);
  if (ta.length === 0 || tb.length === 0) return 0;
  const counts = new Map<string, number>();
  for (const t of ta) counts.set(t.text, (counts.get(t.text) || 0) + 1);
  let overlap = 0;
  for (const t of tb) {
    const c = counts.get(t.text) || 0;
    if (c > 0) {
      overlap += 1;
      counts.set(t.text, c - 1);
    }
  }
  return (2 * overlap) / (ta.length + tb.length);
}

function pairModifiedLines(left: ParsedDiffLine[], right: ParsedDiffLine[]): Array<[number, number]> {
  const n = left.length;
  const m = right.length;
  if (n === 0 || m === 0) return [];
  if (n === m) {
    const pairs: Array<[number, number]> = [];
    for (let i = 0; i < n; i += 1) pairs.push([i, i]);
    return pairs;
  }
  if (n > 20 || m > 20) {
    const pairs: Array<[number, number]> = [];
    const k = Math.min(n, m);
    for (let i = 0; i < k; i += 1) pairs.push([i, i]);
    return pairs;
  }

  // Order-preserving DP to pair best-matching old/new lines inside a modified block
  const dp: number[][] = Array.from({ length: n + 1 }, () => new Array(m + 1).fill(0));
  const sim: number[][] = Array.from({ length: n }, (_, i) =>
    Array.from({ length: m }, (__, j) => tokenSimilarity(left[i].text, right[j].text)),
  );
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      let best = Math.max(dp[i + 1][j], dp[i][j + 1]);
      if (sim[i][j] >= 0.28) {
        best = Math.max(best, sim[i][j] + dp[i + 1][j + 1]);
      }
      dp[i][j] = best;
    }
  }
  const pairs: Array<[number, number]> = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (sim[i][j] >= 0.28 && Math.abs(dp[i][j] - (sim[i][j] + dp[i + 1][j + 1])) < 1e-6) {
      pairs.push([i, j]);
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      i += 1;
    } else {
      j += 1;
    }
  }
  return pairs;
}

function mergeInlineSpans(spans: InlineSpan[]): InlineSpan[] {
  const out: InlineSpan[] = [];
  for (const s of spans) {
    if (s.end <= s.start) continue;
    const prev = out[out.length - 1];
    if (prev && prev.changed === s.changed && prev.end === s.start) {
      prev.end = s.end;
    } else {
      out.push({ ...s });
    }
  }
  return out;
}

function computeInlineDiff(oldText: string, newText: string): { left: InlineSpan[] | null; right: InlineSpan[] | null } {
  if (oldText === newText) return { left: null, right: null };
  const a = tokenizeWords(oldText);
  const b = tokenizeWords(newText);
  if (a.length === 0 || b.length === 0) return { left: null, right: null };

  // Trim common prefix and suffix tokens
  let pre = 0;
  while (pre < a.length && pre < b.length && a[pre].text === b[pre].text) pre += 1;
  let suf = 0;
  while (
    suf < a.length - pre &&
    suf < b.length - pre &&
    a[a.length - 1 - suf].text === b[b.length - 1 - suf].text
  ) {
    suf += 1;
  }

  const aMid = a.slice(pre, a.length - suf);
  const bMid = b.slice(pre, b.length - suf);

  const aChanged = new Array<boolean>(a.length).fill(false);
  const bChanged = new Array<boolean>(b.length).fill(false);

  if (aMid.length <= 140 && bMid.length <= 140) {
    const n = aMid.length;
    const m = bMid.length;
    const lcs: Uint16Array[] = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
    for (let i = n - 1; i >= 0; i -= 1) {
      for (let j = m - 1; j >= 0; j -= 1) {
        if (aMid[i].text === bMid[j].text) {
          lcs[i][j] = lcs[i + 1][j + 1] + 1;
        } else {
          lcs[i][j] = lcs[i + 1][j] >= lcs[i][j + 1] ? lcs[i + 1][j] : lcs[i][j + 1];
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < n && j < m) {
      if (aMid[i].text === bMid[j].text) {
        i += 1;
        j += 1;
      } else if (lcs[i + 1][j] >= lcs[i][j + 1]) {
        aChanged[pre + i] = true;
        i += 1;
      } else {
        bChanged[pre + j] = true;
        j += 1;
      }
    }
    while (i < n) {
      aChanged[pre + i] = true;
      i += 1;
    }
    while (j < m) {
      bChanged[pre + j] = true;
      j += 1;
    }
  } else {
    for (let i = pre; i < a.length - suf; i += 1) aChanged[i] = true;
    for (let j = pre; j < b.length - suf; j += 1) bChanged[j] = true;
  }

  // Skip noisy inline diff when lines are almost completely unrelated
  let sameNonWs = 0;
  let totalNonWs = 0;
  for (let i = 0; i < a.length; i += 1) {
    const len = a[i].text.trim().length;
    if (len > 0) {
      totalNonWs += len;
      if (!aChanged[i]) sameNonWs += len;
    }
  }
  for (let j = 0; j < b.length; j += 1) {
    const len = b[j].text.trim().length;
    if (len > 0) {
      totalNonWs += len;
      if (!bChanged[j]) sameNonWs += len;
    }
  }
  if (totalNonWs > 0 && sameNonWs / totalNonWs < 0.22) {
    return { left: null, right: null };
  }

  const leftSpans = mergeInlineSpans(a.map((t, idx) => ({ start: t.start, end: t.end, changed: aChanged[idx] })));
  const rightSpans = mergeInlineSpans(b.map((t, idx) => ({ start: t.start, end: t.end, changed: bChanged[idx] })));
  return { left: leftSpans, right: rightSpans };
}

// ============================================================
// Lightweight Zero-Dep Syntax Highlighting (Vue / JS / TS / CSS / HTML)
// ============================================================

const JS_KEYWORDS = new Set([
  'async', 'await', 'break', 'case', 'catch', 'class', 'const', 'continue', 'default', 'delete',
  'do', 'else', 'enum', 'export', 'extends', 'false', 'finally', 'for', 'from', 'function',
  'if', 'implements', 'import', 'in', 'instanceof', 'interface', 'let', 'new', 'null', 'of',
  'private', 'protected', 'public', 'readonly', 'return', 'static', 'super', 'switch', 'this',
  'throw', 'true', 'try', 'type', 'typeof', 'undefined', 'var', 'void', 'while', 'yield',
]);

function tokenizeSyntax(text: string): TextRange[] {
  const ranges: TextRange[] = [];
  const len = text.length;
  let i = 0;

  while (i < len) {
    const ch = text[i];
    const next = i + 1 < len ? text[i + 1] : '';

    // Line comment // or HTML comment <!--
    if (ch === '/' && next === '/') {
      ranges.push({ start: i, end: len, cls: 'syn-cmt' });
      break;
    }
    if (ch === '/' && next === '*') {
      const end = text.indexOf('*/', i + 2);
      const stop = end === -1 ? len : end + 2;
      ranges.push({ start: i, end: stop, cls: 'syn-cmt' });
      i = stop;
      continue;
    }
    if (ch === '<' && text.startsWith('<!--', i)) {
      const end = text.indexOf('-->', i + 4);
      const stop = end === -1 ? len : end + 3;
      ranges.push({ start: i, end: stop, cls: 'syn-cmt' });
      i = stop;
      continue;
    }

    // Quoted strings
    if (ch === '"' || ch === '\'' || ch === '`') {
      let j = i + 1;
      while (j < len) {
        if (text[j] === '\\') {
          j += 2;
          continue;
        }
        if (text[j] === ch) {
          j += 1;
          break;
        }
        j += 1;
      }
      ranges.push({ start: i, end: j, cls: 'syn-str' });
      i = j;
      continue;
    }

    // HTML / Vue tag names (<view, </span, <template)
    if (ch === '<' && (next === '/' || /[A-Za-z]/.test(next))) {
      let j = i + (next === '/' ? 2 : 1);
      while (j < len && /[A-Za-z0-9_-]/.test(text[j])) j += 1;
      if (j > i + 1) {
        ranges.push({ start: i, end: j, cls: 'syn-tag' });
        i = j;
        continue;
      }
    }

    // Vue directives / attributes (:class=, @click=, v-if=, slot=)
    if ((ch === ':' || ch === '@' || /[A-Za-z]/.test(ch)) && (i === 0 || /\s/.test(text[i - 1]))) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_.:-]/.test(text[j])) j += 1;
      if (j < len && text[j] === '=') {
        ranges.push({ start: i, end: j, cls: 'syn-attr' });
        i = j;
        continue;
      }
    }

    // Numbers
    if (/[0-9]/.test(ch) && (i === 0 || !/[A-Za-z0-9_$]/.test(text[i - 1]))) {
      let j = i + 1;
      while (j < len && /[0-9.xXa-fA-F_]/.test(text[j])) j += 1;
      ranges.push({ start: i, end: j, cls: 'syn-num' });
      i = j;
      continue;
    }

    // Keywords
    if (/[A-Za-z_$]/.test(ch)) {
      let j = i + 1;
      while (j < len && /[A-Za-z0-9_$]/.test(text[j])) j += 1;
      const word = text.slice(i, j);
      if (JS_KEYWORDS.has(word)) {
        ranges.push({ start: i, end: j, cls: 'syn-kw' });
      }
      i = j;
      continue;
    }

    i += 1;
  }

  return ranges;
}

function renderCodeLineContent(
  codeEl: HTMLElement,
  text: string,
  inlineSpans: InlineSpan[] | null,
  inlineCls: string,
  enableSyntax: boolean,
): void {
  if (!text) {
    codeEl.textContent = ' ';
    return;
  }
  const synRanges = enableSyntax ? tokenizeSyntax(text) : [];
  if (synRanges.length === 0 && !inlineSpans) {
    codeEl.textContent = text;
    return;
  }

  // Collect all split boundaries so syntax & inline-diff spans compose without overlap
  const points = new Set<number>([0, text.length]);
  for (const r of synRanges) {
    points.add(r.start);
    points.add(r.end);
  }
  if (inlineSpans) {
    for (const s of inlineSpans) {
      points.add(s.start);
      points.add(s.end);
    }
  }
  const sorted = Array.from(points).sort((x, y) => x - y);

  let si = 0;
  let ii = 0;
  const frag = document.createDocumentFragment();

  for (let p = 0; p < sorted.length - 1; p += 1) {
    const start = sorted[p];
    const end = sorted[p + 1];
    if (end <= start) continue;

    while (si < synRanges.length && synRanges[si].end <= start) si += 1;
    const synCls = si < synRanges.length && synRanges[si].start <= start ? synRanges[si].cls : '';

    let isChanged = false;
    if (inlineSpans) {
      while (ii < inlineSpans.length && inlineSpans[ii].end <= start) ii += 1;
      isChanged = ii < inlineSpans.length && inlineSpans[ii].start <= start && inlineSpans[ii].changed;
    }

    const slice = text.slice(start, end);
    if (!synCls && !isChanged) {
      frag.appendChild(document.createTextNode(slice));
    } else {
      const span = document.createElement('span');
      span.className = isChanged ? (synCls ? `${inlineCls} ${synCls}` : inlineCls) : synCls;
      span.textContent = slice;
      frag.appendChild(span);
    }
  }

  codeEl.appendChild(frag);
}

// ============================================================
// Hunk Header & Shared Helpers
// ============================================================

function createHunkHeaderElement(file: ParsedDiffFile, hunk: ParsedHunk, opts: DiffRenderOptions): HTMLElement {
  const bar = document.createElement('div');
  bar.className = 'diff-hunk-bar';

  const txt = document.createElement('span');
  txt.className = 'diff-hunk-text';
  txt.textContent = hunk.header;
  bar.appendChild(txt);

  const act = opts.hunkActions;
  if (act && act.canHunkAct && !file.isNewFile) {
    const btns = document.createElement('div');
    btns.className = 'diff-hunk-actions';
    if (act.staged) {
      const btnUnstage = document.createElement('button');
      btnUnstage.className = 'btn ghost xs';
      btnUnstage.textContent = '取消暂存此块';
      btnUnstage.addEventListener('click', (e) => {
        e.stopPropagation();
        act.onUnstageHunk(hunk.index, hunk.header);
      });
      btns.appendChild(btnUnstage);
    } else {
      const btnStage = document.createElement('button');
      btnStage.className = 'btn secondary xs';
      btnStage.textContent = '暂存此块';
      btnStage.addEventListener('click', (e) => {
        e.stopPropagation();
        act.onStageHunk(hunk.index, hunk.header);
      });

      const confirmKey = `${file.filePath}::${hunk.index}`;
      const isConfirming = act.confirmDiscardKey === confirmKey;
      const btnDiscard = document.createElement('button');
      btnDiscard.className = 'btn danger xs';
      btnDiscard.textContent = isConfirming ? '确认撤销?' : '撤销此块';
      btnDiscard.title = '将该变更块从工作区还原（此操作会直接修改工作区文件，请确认后操作）';
      btnDiscard.addEventListener('click', (e) => {
        e.stopPropagation();
        if (act.confirmDiscardKey !== confirmKey) {
          act.onRequestConfirmDiscard(confirmKey);
          return;
        }
        act.onRequestConfirmDiscard(null);
        act.onDiscardHunk(hunk.index, hunk.header);
      });

      btns.append(btnStage, btnDiscard);
    }
    bar.appendChild(btns);
  }

  return bar;
}

function makeLnoCell(lno: number | null, extraCls = ''): HTMLElement {
  const el = document.createElement('span');
  el.className = `diff-lno ${extraCls}`;
  el.textContent = lno === null ? '' : String(lno);
  return el;
}

function makeIdeaLine(
  lno: number | null,
  text: string,
  extraCls: string,
  inlineSpans: InlineSpan[] | null,
  inlineCls: string,
  isMeta = false,
): HTMLElement {
  const row = document.createElement('div');
  row.className = `idea-line ${extraCls}`.trim();

  const lnoEl = document.createElement('span');
  lnoEl.className = 'idea-lno';
  lnoEl.textContent = lno === null ? '' : String(lno);

  const codeEl = document.createElement('span');
  codeEl.className = isMeta ? 'idea-code idea-meta-code' : 'idea-code';
  renderCodeLineContent(codeEl, text, inlineSpans, inlineCls, !isMeta);

  row.append(lnoEl, codeEl);
  return row;
}

// ============================================================
// IDEA Split Hunk Layout Sync & SVG Bézier Ribbon Renderer
// ============================================================

interface IdeaHunkInstance {
  root: HTMLElement;
  leftInner: HTMLElement;
  rightInner: HTMLElement;
  svg: SVGSVGElement;
  wrap: boolean;
  laidOut?: boolean;
  svgHoverBound?: boolean;
  segments: Array<{
    kind: DiffBlockKind;
    blockId: number;
    leftSeg: HTMLElement;
    rightSeg: HTMLElement;
    leftBox: HTMLElement | null;
    rightBox: HTMLElement | null;
  }>;
  setHover: (blockId: number | null) => void;
}

function layoutIdeaHunk(inst: IdeaHunkInstance): void {
  const { root, leftInner, rightInner, svg, wrap, segments } = inst;
  if (root.clientWidth === 0) return;

  // Bind delegated hover once on the SVG container instead of per-<g> listeners
  if (!inst.svgHoverBound) {
    inst.svgHoverBound = true;
    let activeSvgBlock: number | null = null;
    svg.addEventListener('mouseover', (ev) => {
      const grp = (ev.target as Element | null)?.closest<SVGGElement>('.idea-ribbon-grp');
      const bId = grp?.dataset.blockId !== undefined ? Number(grp.dataset.blockId) : null;
      if (bId !== activeSvgBlock) {
        activeSvgBlock = bId;
        inst.setHover(bId);
      }
    });
    svg.addEventListener('mouseleave', () => {
      if (activeSvgBlock !== null) {
        activeSvgBlock = null;
        inst.setHover(null);
      }
    });
  }

  // 1. Reset previous min-heights only on re-layout (skip on first mount)
  if (inst.laidOut) {
    for (const s of segments) {
      s.leftSeg.style.minHeight = '';
      s.rightSeg.style.minHeight = '';
      if (wrap && (s.kind === 'ctx' || s.kind === 'meta')) {
        const lChildren = s.leftSeg.children;
        const rChildren = s.rightSeg.children;
        const count = Math.min(lChildren.length, rChildren.length);
        for (let k = 0; k < count; k += 1) {
          (lChildren[k] as HTMLElement).style.minHeight = '';
          (rChildren[k] as HTMLElement).style.minHeight = '';
        }
      }
    }
  }

  // 2. Align wrapped context lines using batched READ then batched WRITE (zero layout thrashing)
  if (wrap) {
    const lineWrites: Array<[HTMLElement, HTMLElement, number]> = [];
    for (const s of segments) {
      if (s.kind === 'ctx' || s.kind === 'meta') {
        const lChildren = s.leftSeg.children;
        const rChildren = s.rightSeg.children;
        const count = Math.min(lChildren.length, rChildren.length);
        for (let k = 0; k < count; k += 1) {
          const lc = lChildren[k] as HTMLElement;
          const rc = rChildren[k] as HTMLElement;
          const maxH = Math.max(lc.offsetHeight, rc.offsetHeight);
          if (maxH > 0) lineWrites.push([lc, rc, maxH]);
        }
      }
    }
    for (let i = 0; i < lineWrites.length; i += 1) {
      const [lc, rc, maxH] = lineWrites[i];
      const px = `${maxH}px`;
      lc.style.minHeight = px;
      rc.style.minHeight = px;
    }
  }

  // 3. Synchronize segment wrapper heights: batched READ then batched WRITE
  const segHeights = new Array<number>(segments.length);
  for (let i = 0; i < segments.length; i += 1) {
    const s = segments[i];
    const lh = s.leftSeg.offsetHeight;
    const rh = s.rightSeg.offsetHeight;
    segHeights[i] = Math.max(lh, rh, s.kind === 'ctx' || s.kind === 'meta' ? 0 : 12);
  }
  for (let i = 0; i < segments.length; i += 1) {
    const segH = segHeights[i];
    if (segH > 0) {
      const px = `${segH}px`;
      segments[i].leftSeg.style.minHeight = px;
      segments[i].rightSeg.style.minHeight = px;
    }
  }

  // 4. Batched READ of total height & all ribbon coordinates before any SVG DOM writes
  const totalH = Math.max(leftInner.offsetHeight, rightInner.offsetHeight, 1);
  const ribbons: Array<{
    kind: DiffBlockKind;
    blockId: number;
    ly1: number;
    ly2: number;
    ry1: number;
    ry2: number;
  }> = [];

  for (const s of segments) {
    if (s.blockId < 0) continue;
    const lTop = s.leftSeg.offsetTop;
    const rTop = s.rightSeg.offsetTop;
    ribbons.push({
      kind: s.kind,
      blockId: s.blockId,
      ly1: lTop,
      ly2: s.leftBox ? lTop + s.leftBox.offsetHeight : lTop + 2,
      ry1: rTop,
      ry2: s.rightBox ? rTop + s.rightBox.offsetHeight : rTop + 2,
    });
  }

  // 5. Batched WRITE for SVG Bézier ribbons
  svg.setAttribute('viewBox', `0 0 ${GUTTER_W} ${totalH}`);
  svg.style.height = `${totalH}px`;
  svg.replaceChildren();

  const cx = GUTTER_W * 0.5;
  const frag = document.createDocumentFragment();

  for (const r of ribbons) {
    const g = document.createElementNS(SVG_NS, 'g');
    g.setAttribute('class', `idea-ribbon-grp idea-ribbon-${r.kind}`);
    g.dataset.blockId = String(r.blockId);

    const fillPath = document.createElementNS(SVG_NS, 'path');
    fillPath.setAttribute('class', 'idea-ribbon-fill');
    fillPath.setAttribute(
      'd',
      `M 0 ${r.ly1} C ${cx} ${r.ly1} ${cx} ${r.ry1} ${GUTTER_W} ${r.ry1} L ${GUTTER_W} ${r.ry2} C ${cx} ${r.ry2} ${cx} ${r.ly2} 0 ${r.ly2} Z`,
    );

    const topStroke = document.createElementNS(SVG_NS, 'path');
    topStroke.setAttribute('class', 'idea-ribbon-stroke');
    topStroke.setAttribute(
      'd',
      `M 0 ${r.ly1 + 0.5} C ${cx} ${r.ly1 + 0.5} ${cx} ${r.ry1 + 0.5} ${GUTTER_W} ${r.ry1 + 0.5}`,
    );

    const botStroke = document.createElementNS(SVG_NS, 'path');
    botStroke.setAttribute('class', 'idea-ribbon-stroke');
    botStroke.setAttribute(
      'd',
      `M 0 ${r.ly2 - 0.5} C ${cx} ${r.ly2 - 0.5} ${cx} ${r.ry2 - 0.5} ${GUTTER_W} ${r.ry2 - 0.5}`,
    );

    g.append(fillPath, topStroke, botStroke);
    frag.appendChild(g);
  }

  svg.appendChild(frag);
  inst.laidOut = true;
}

// ============================================================
// Main Render Entry Point
// ============================================================

export function renderParsedDiff(container: HTMLElement, diffText: string, opts: DiffRenderOptions): void {
  // Clean up any previous ResizeObserver on this container
  const prevCleanup = containerCleanups.get(container);
  if (prevCleanup) {
    prevCleanup();
    containerCleanups.delete(container);
  }

  container.classList.remove('empty');
  container.classList.toggle('diff-wrap', opts.wrap);
  container.innerHTML = '';

  const { files, looseLines } = parseUnifiedDiff(diffText);
  const frag = document.createDocumentFragment();

  if (files.length === 0) {
    for (const line of looseLines) {
      const div = document.createElement('div');
      div.className =
        line.startsWith('（') || line.startsWith('... [')
          ? 'diff-line diff-meta'
          : 'diff-line diff-ctx';
      div.textContent = line || ' ';
      frag.appendChild(div);
    }
    container.appendChild(frag);
    return;
  }

  const width = container.clientWidth;
  const effectiveSplit = opts.layout === 'split' && (width === 0 || width >= 460);

  if (opts.layout === 'split' && !effectiveSplit) {
    const note = document.createElement('div');
    note.className = 'diff-narrow-note';
    note.textContent = '当前区域宽度较窄，已自动切换为单栏视图（拉宽面板即可使用 IDEA 代码块对照）';
    frag.appendChild(note);
  }

  const allHunkInstances: IdeaHunkInstance[] = [];
  let globalBlockCounter = 0;

  for (const file of files) {
    // Count change blocks and +/- lines for IDEA file header summary & navigation
    const fileBlockTargets: Array<{ blockId: number; anchorEl: HTMLElement; activate: () => void }> = [];
    let fileAddCount = 0;
    let fileDelCount = 0;
    let fileChangeBlockCount = 0;

    for (const hunk of file.hunks) {
      for (const l of hunk.lines) {
        if (l.type === 'add') fileAddCount += 1;
        else if (l.type === 'del') fileDelCount += 1;
      }
    }

    const section = document.createElement('div');
    section.className = 'diff-file-section';

    const hdr = document.createElement('div');
    hdr.className = 'diff-file-hdr';

    const hdrLeft = document.createElement('div');
    hdrLeft.className = 'diff-file-hdr-left truncate';
    const titleSpan = document.createElement('span');
    titleSpan.className = 'truncate';
    titleSpan.textContent = file.displayTitle;
    titleSpan.title = file.filePath;
    hdrLeft.appendChild(titleSpan);

    if (fileAddCount > 0 || fileDelCount > 0) {
      const statWrap = document.createElement('span');
      statWrap.className = 'diff-file-stats';
      if (fileAddCount > 0) {
        const sAdd = document.createElement('span');
        sAdd.className = 'stat-add';
        sAdd.textContent = `+${fileAddCount}`;
        statWrap.appendChild(sAdd);
      }
      if (fileDelCount > 0) {
        const sDel = document.createElement('span');
        sDel.className = 'stat-del';
        sDel.textContent = `-${fileDelCount}`;
        statWrap.appendChild(sDel);
      }
      hdrLeft.appendChild(statWrap);
    }

    hdr.appendChild(hdrLeft);

    const navWrap = document.createElement('div');
    navWrap.className = 'idea-nav-wrap hidden';
    const navCounter = document.createElement('span');
    navCounter.className = 'idea-nav-count mono';
    const btnPrev = document.createElement('button');
    btnPrev.className = 'idea-nav-btn';
    btnPrev.title = '上一处改动';
    btnPrev.textContent = '↑';
    const btnNext = document.createElement('button');
    btnNext.className = 'idea-nav-btn';
    btnNext.title = '下一处改动';
    btnNext.textContent = '↓';
    navWrap.append(navCounter, btnPrev, btnNext);
    hdr.appendChild(navWrap);

    section.appendChild(hdr);

    for (const meta of file.metaLines) {
      const m = document.createElement('div');
      m.className = 'diff-line diff-meta';
      m.textContent = meta;
      section.appendChild(m);
    }

    if (effectiveSplit && file.hunks.length > 0) {
      const colHead = document.createElement('div');
      colHead.className = 'idea-col-head';
      colHead.innerHTML =
        '<div class="idea-col-title idea-col-old">修改前（旧版本）</div>' +
        '<div class="idea-col-mid" title="代码块对应关系">⇄</div>' +
        '<div class="idea-col-title idea-col-new">修改后（新版本）</div>';
      section.appendChild(colHead);
    }

    for (const hunk of file.hunks) {
      section.appendChild(createHunkHeaderElement(file, hunk, opts));

      if (!effectiveSplit) {
        let curChangeRows: HTMLElement[] = [];
        const flushUnifiedChangeGroup = () => {
          if (curChangeRows.length === 0) return;
          const rows = curChangeRows;
          curChangeRows = [];
          const bId = globalBlockCounter;
          globalBlockCounter += 1;
          fileChangeBlockCount += 1;
          fileBlockTargets.push({
            blockId: bId,
            anchorEl: rows[0],
            activate: () => {
              container.querySelectorAll('.is-active-block').forEach((n) => n.classList.remove('is-active-block'));
              for (const r of rows) r.classList.add('is-active-block');
            },
          });
        };

        for (const l of hunk.lines) {
          const row = document.createElement('div');
          const cls =
            l.type === 'add'
              ? 'diff-add'
              : l.type === 'del'
                ? 'diff-del'
                : l.type === 'meta'
                  ? 'diff-meta'
                  : 'diff-ctx';
          row.className = `diff-u-row ${cls}`;
          const sign = l.type === 'add' ? '+' : l.type === 'del' ? '-' : ' ';
          const code = document.createElement('span');
          code.className = 'diff-code';
          if (l.type === 'meta') {
            code.textContent = l.text;
          } else {
            const signSpan = document.createElement('span');
            signSpan.className = 'diff-sign';
            signSpan.textContent = sign;
            code.appendChild(signSpan);
            renderCodeLineContent(code, l.text, null, '', true);
          }
          row.append(makeLnoCell(l.oldLno), makeLnoCell(l.newLno), code);
          section.appendChild(row);

          if (l.type === 'add' || l.type === 'del') {
            curChangeRows.push(row);
          } else {
            flushUnifiedChangeGroup();
          }
        }
        flushUnifiedChangeGroup();
      } else {
        const blocks = buildDiffBlocks(hunk.lines, () => {
          const id = globalBlockCounter;
          globalBlockCounter += 1;
          return id;
        });

        const hunkRoot = document.createElement('div');
        hunkRoot.className = 'idea-hunk';

        const leftPane = document.createElement('div');
        leftPane.className = 'idea-pane idea-pane-left';
        const leftInner = document.createElement('div');
        leftInner.className = 'idea-pane-inner';
        leftPane.appendChild(leftInner);

        const gutter = document.createElement('div');
        gutter.className = 'idea-gutter';
        const svg = document.createElementNS(SVG_NS, 'svg');
        svg.setAttribute('class', 'idea-svg');
        svg.setAttribute('width', String(GUTTER_W));
        svg.setAttribute('preserveAspectRatio', 'none');
        gutter.appendChild(svg);

        const rightPane = document.createElement('div');
        rightPane.className = 'idea-pane idea-pane-right';
        const rightInner = document.createElement('div');
        rightInner.className = 'idea-pane-inner';
        rightPane.appendChild(rightInner);

        // Synchronized horizontal scroll between Left and Right panes (just like IDEA!)
        let syncingX = false;
        leftPane.addEventListener('scroll', () => {
          if (syncingX) return;
          syncingX = true;
          rightPane.scrollLeft = leftPane.scrollLeft;
          syncingX = false;
        });
        rightPane.addEventListener('scroll', () => {
          if (syncingX) return;
          syncingX = true;
          leftPane.scrollLeft = rightPane.scrollLeft;
          syncingX = false;
        });

        const segRecords: IdeaHunkInstance['segments'] = [];
        const blockDomMap = new Map<number, { leftSeg: HTMLElement; rightSeg: HTMLElement }>();

        let hoveredId: number | null = null;
        const setHover = (blockId: number | null) => {
          if (hoveredId === blockId) return;
          if (hoveredId !== null) {
            const prevDom = blockDomMap.get(hoveredId);
            prevDom?.leftSeg.classList.remove('is-hovered');
            prevDom?.rightSeg.classList.remove('is-hovered');
            svg.querySelector(`.idea-ribbon-grp[data-block-id="${hoveredId}"]`)?.classList.remove('is-hovered');
          }
          hoveredId = blockId;
          if (hoveredId !== null) {
            const curDom = blockDomMap.get(hoveredId);
            curDom?.leftSeg.classList.add('is-hovered');
            curDom?.rightSeg.classList.add('is-hovered');
            svg.querySelector(`.idea-ribbon-grp[data-block-id="${hoveredId}"]`)?.classList.add('is-hovered');
          }
        };

        for (const block of blocks) {
          const leftSeg = document.createElement('div');
          const rightSeg = document.createElement('div');

          if (block.kind === 'ctx' || block.kind === 'meta') {
            const isMeta = block.kind === 'meta';
            leftSeg.className = isMeta ? 'idea-seg idea-seg-meta' : 'idea-seg idea-seg-ctx';
            rightSeg.className = isMeta ? 'idea-seg idea-seg-meta' : 'idea-seg idea-seg-ctx';
            for (const l of block.leftLines) {
              leftSeg.appendChild(makeIdeaLine(l.oldLno, l.text, isMeta ? 'idea-line-meta' : '', null, '', isMeta));
            }
            for (const r of block.rightLines) {
              rightSeg.appendChild(makeIdeaLine(r.newLno, r.text, isMeta ? 'idea-line-meta' : '', null, '', isMeta));
            }
            leftInner.appendChild(leftSeg);
            rightInner.appendChild(rightSeg);
            segRecords.push({
              kind: block.kind,
              blockId: -1,
              leftSeg,
              rightSeg,
              leftBox: null,
              rightBox: null,
            });
            continue;
          }

          // Change block: add / del / mod
          fileChangeBlockCount += 1;
          const bId = block.blockId;
          leftSeg.className = `idea-seg idea-seg-change idea-kind-${block.kind}`;
          rightSeg.className = `idea-seg idea-seg-change idea-kind-${block.kind}`;
          leftSeg.dataset.blockId = String(bId);
          rightSeg.dataset.blockId = String(bId);

          // Precompute intra-line word diff for modified blocks
          const leftInlineMap = new Map<number, InlineSpan[] | null>();
          const rightInlineMap = new Map<number, InlineSpan[] | null>();
          if (block.kind === 'mod') {
            const pairs = pairModifiedLines(block.leftLines, block.rightLines);
            for (const [li, ri] of pairs) {
              const res = computeInlineDiff(block.leftLines[li].text, block.rightLines[ri].text);
              leftInlineMap.set(li, res.left);
              rightInlineMap.set(ri, res.right);
            }
          }

          let leftBox: HTMLElement | null = null;
          if (block.leftLines.length > 0) {
            leftBox = document.createElement('div');
            leftBox.className = `idea-block-box idea-box-${block.kind}`;
            block.leftLines.forEach((l, idx) => {
              const inlineSpans = leftInlineMap.get(idx) ?? null;
              leftBox!.appendChild(
                makeIdeaLine(
                  l.oldLno,
                  l.text,
                  `idea-line-${block.kind}`,
                  inlineSpans,
                  block.kind === 'mod' ? 'idea-inl-mod-old' : 'idea-inl-del',
                ),
              );
            });
            leftSeg.appendChild(leftBox);
          } else {
            leftSeg.classList.add('idea-empty-side');
            const anchor = document.createElement('div');
            anchor.className = `idea-anchor-line idea-anchor-${block.kind}`;
            leftSeg.appendChild(anchor);
          }

          let rightBox: HTMLElement | null = null;
          if (block.rightLines.length > 0) {
            rightBox = document.createElement('div');
            rightBox.className = `idea-block-box idea-box-${block.kind}`;
            block.rightLines.forEach((r, idx) => {
              const inlineSpans = rightInlineMap.get(idx) ?? null;
              rightBox!.appendChild(
                makeIdeaLine(
                  r.newLno,
                  r.text,
                  `idea-line-${block.kind}`,
                  inlineSpans,
                  block.kind === 'mod' ? 'idea-inl-mod-new' : 'idea-inl-add',
                ),
              );
            });
            rightSeg.appendChild(rightBox);
          } else {
            rightSeg.classList.add('idea-empty-side');
            const anchor = document.createElement('div');
            anchor.className = `idea-anchor-line idea-anchor-${block.kind}`;
            rightSeg.appendChild(anchor);
          }

          leftSeg.addEventListener('mouseenter', () => setHover(bId));
          leftSeg.addEventListener('mouseleave', () => setHover(null));
          rightSeg.addEventListener('mouseenter', () => setHover(bId));
          rightSeg.addEventListener('mouseleave', () => setHover(null));

          blockDomMap.set(bId, { leftSeg, rightSeg });
          fileBlockTargets.push({
            blockId: bId,
            anchorEl: rightBox ? rightSeg : leftSeg,
            activate: () => {
              container.querySelectorAll('.is-active-block').forEach((n) => n.classList.remove('is-active-block'));
              leftSeg.classList.add('is-active-block');
              rightSeg.classList.add('is-active-block');
              svg.querySelector(`.idea-ribbon-grp[data-block-id="${bId}"]`)?.classList.add('is-active-block');
            },
          });

          leftInner.appendChild(leftSeg);
          rightInner.appendChild(rightSeg);
          segRecords.push({
            kind: block.kind,
            blockId: bId,
            leftSeg,
            rightSeg,
            leftBox,
            rightBox,
          });
        }

        hunkRoot.append(leftPane, gutter, rightPane);
        section.appendChild(hunkRoot);

        allHunkInstances.push({
          root: hunkRoot,
          leftInner,
          rightInner,
          svg,
          wrap: opts.wrap,
          segments: segRecords,
          setHover,
        });
      }
    }

    // Wire up Prev / Next change block navigation on the sticky file header
    if (fileChangeBlockCount > 0) {
      navWrap.classList.remove('hidden');
      let curIdx = -1;
      const updateCounter = () => {
        navCounter.textContent = curIdx < 0 ? `${fileChangeBlockCount} 处变更` : `${curIdx + 1}/${fileChangeBlockCount}`;
      };
      updateCounter();

      const jumpTo = (nextIdx: number) => {
        if (fileBlockTargets.length === 0) return;
        curIdx = ((nextIdx % fileBlockTargets.length) + fileBlockTargets.length) % fileBlockTargets.length;
        const target = fileBlockTargets[curIdx];
        target.activate();
        target.anchorEl.scrollIntoView({ behavior: 'smooth', block: 'center' });
        updateCounter();
      };

      btnPrev.addEventListener('click', (e) => {
        e.stopPropagation();
        jumpTo(curIdx <= 0 ? fileBlockTargets.length - 1 : curIdx - 1);
      });
      btnNext.addEventListener('click', (e) => {
        e.stopPropagation();
        jumpTo(curIdx + 1);
      });
    }

    frag.appendChild(section);
  }

  container.appendChild(frag);

  // Measure heights & render SVG Bézier ribbons once mounted; skip no-op resizes during drag
  if (allHunkInstances.length > 0) {
    let rafId = 0;
    let initialLaidOut = false;
    let lastWidth = 0;
    let pendingAfterResize = false;

    const runLayout = () => {
      const w = Math.round(container.clientWidth);
      if (w === 0) return;
      lastWidth = w;
      initialLaidOut = true;
      pendingAfterResize = false;
      for (const inst of allHunkInstances) {
        layoutIdeaHunk(inst);
      }
    };

    const scheduleLayout = () => {
      if (rafId) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        rafId = 0;
        runLayout();
      });
    };

    const onResizeEnd = () => {
      if (pendingAfterResize) {
        pendingAfterResize = false;
        scheduleLayout();
      }
    };

    scheduleLayout();

    let ro: ResizeObserver | null = null;
    if (typeof ResizeObserver !== 'undefined') {
      ro = new ResizeObserver((entries) => {
        const entryW = entries[0]?.contentRect?.width;
        const w = Math.round(typeof entryW === 'number' ? entryW : container.clientWidth);
        if (w === 0) return;

        // First visible layout (e.g. switching from a hidden tab)
        if (!initialLaidOut) {
          scheduleLayout();
          return;
        }
        // When line wrap is off, line heights never depend on container width or height
        if (!opts.wrap) return;
        // Vertical-only resize does not affect line wrapping
        if (w === lastWidth) return;
        // Defer expensive wrapped re-layout while user is actively dragging a splitter
        if (document.documentElement.classList.contains('is-resizing')) {
          pendingAfterResize = true;
          return;
        }
        scheduleLayout();
      });
      ro.observe(container);
    }

    window.addEventListener('wave-resize-end', onResizeEnd);

    containerCleanups.set(container, () => {
      if (rafId) cancelAnimationFrame(rafId);
      if (ro) ro.disconnect();
      window.removeEventListener('wave-resize-end', onResizeEnd);
    });
  }
}
