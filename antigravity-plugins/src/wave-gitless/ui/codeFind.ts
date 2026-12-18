export interface CodeFindOptions {
  caseSensitive: boolean;
  wholeWord: boolean;
  useRegex: boolean;
}

export interface TextMatchRange {
  start: number;
  end: number;
}

export interface CodeFindControllerDeps {
  widget: HTMLElement;
  input: HTMLInputElement;
  inputBox: HTMLElement;
  countEl: HTMLElement;
  btnCase: HTMLButtonElement;
  btnWord: HTMLButtonElement;
  btnRegex: HTMLButtonElement;
  btnPrev: HTMLButtonElement;
  btnNext: HTMLButtonElement;
  btnClose: HTMLButtonElement;
  getActiveContainer: () => HTMLElement | null;
  isBlockedByModal: () => boolean;
}

export interface CodeFindController {
  open: (explicitTarget?: HTMLElement | null) => void;
  close: () => void;
  isOpen: () => boolean;
  refreshForContainer: (container: HTMLElement, opts?: { autoScroll?: boolean }) => void;
  retargetActive: (opts?: { autoScroll?: boolean }) => void;
  reposition: () => void;
}

interface TextSegment {
  node: Text;
  start: number;
  end: number;
}

interface PendingWrapSlice {
  nodeIdx: number;
  localStart: number;
  localEnd: number;
  groupIdx: number;
}

interface MatchGroup {
  marks: HTMLElement[];
  primaryMark: HTMLElement | null;
}

const CODE_CELL_SELECTOR =
  '.blame-code, .idea-code:not(.idea-meta-code), .diff-code, .conflict-code, .conflict-ctx, .diff-line:not(.diff-meta)';
const MAX_MATCHES = 1500;

function escapeRegExpLiteral(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function buildCodeFindRegex(
  query: string,
  opts: CodeFindOptions,
): { regex: RegExp | null; error?: string } {
  if (!query) return { regex: null };

  let pattern: string;
  if (opts.useRegex) {
    pattern = opts.wholeWord ? `\\b(?:${query})\\b` : query;
  } else {
    const escaped = escapeRegExpLiteral(query);
    if (opts.wholeWord) {
      const prefix = /[\w$]/.test(query[0]) ? '(?<![\\w$])' : '';
      const suffix = /[\w$]/.test(query[query.length - 1]) ? '(?![\\w$])' : '';
      pattern = `${prefix}${escaped}${suffix}`;
    } else {
      pattern = escaped;
    }
  }

  try {
    const flags = opts.caseSensitive ? 'g' : 'gi';
    return { regex: new RegExp(pattern, flags) };
  } catch {
    return { regex: null, error: '正则语法错误' };
  }
}

export function findRangesInText(
  text: string,
  regex: RegExp,
  maxRemaining: number,
): TextMatchRange[] {
  if (!text || maxRemaining <= 0) return [];
  const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`;
  const re = new RegExp(regex.source, flags);
  const ranges: TextMatchRange[] = [];
  let m: RegExpExecArray | null;

  while (ranges.length < maxRemaining && (m = re.exec(text)) !== null) {
    if (m[0].length === 0) {
      if (re.lastIndex >= text.length) break;
      re.lastIndex += 1;
      continue;
    }
    ranges.push({ start: m.index, end: m.index + m[0].length });
  }
  return ranges;
}

function collectCellTextSegments(cell: HTMLElement): { fullText: string; segments: TextSegment[] } {
  const walker = document.createTreeWalker(cell, NodeFilter.SHOW_TEXT);
  const segments: TextSegment[] = [];
  let fullText = '';
  let cur: Node | null;

  while ((cur = walker.nextNode()) !== null) {
    const textNode = cur as Text;
    const val = textNode.nodeValue;
    if (!val) continue;
    const parentEl = textNode.parentElement;
    if (parentEl?.closest('.diff-sign')) continue;

    const start = fullText.length;
    fullText += val;
    segments.push({ node: textNode, start, end: fullText.length });
  }

  return { fullText, segments };
}

function getSelectionSeed(container: HTMLElement): string | null {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const anchor = sel.anchorNode;
  const focus = sel.focusNode;
  if (!anchor || !focus) return null;
  if (!container.contains(anchor) || !container.contains(focus)) return null;

  const text = sel.toString();
  if (!text.trim() || text.length > 120 || /[\r\n]/.test(text)) return null;
  return text;
}

function isOtherEditableElement(el: Element | null, findInput: HTMLInputElement): boolean {
  if (!el || el === findInput) return false;
  const tag = el.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  return (el as HTMLElement).isContentEditable === true;
}

export function createCodeFindController(deps: CodeFindControllerDeps): CodeFindController {
  const opts: CodeFindOptions = {
    caseSensitive: false,
    wholeWord: false,
    useRegex: false,
  };

  let openState = false;
  let boundContainer: HTMLElement | null = null;
  let containerObserver: ResizeObserver | null = null;
  let debounceTimer = 0;
  let isComposing = false;
  let capped = false;
  let currentIdx = -1;
  let activeMarks: HTMLElement[] = [];
  let matchGroups: MatchGroup[] = [];
  let lastError = '';

  function syncOptionButtons() {
    deps.btnCase.classList.toggle('active', opts.caseSensitive);
    deps.btnCase.setAttribute('aria-pressed', String(opts.caseSensitive));
    deps.btnWord.classList.toggle('active', opts.wholeWord);
    deps.btnWord.setAttribute('aria-pressed', String(opts.wholeWord));
    deps.btnRegex.classList.toggle('active', opts.useRegex);
    deps.btnRegex.setAttribute('aria-pressed', String(opts.useRegex));
  }

  function clearHighlights() {
    if (activeMarks.length > 0) {
      const parents = new Set<Node>();
      for (const mark of activeMarks) {
        const parent = mark.parentNode;
        if (!parent) continue;
        parents.add(parent);
        while (mark.firstChild) {
          parent.insertBefore(mark.firstChild, mark);
        }
        mark.remove();
      }
      for (const parent of parents) {
        if (parent.isConnected) parent.normalize();
      }
    }
    activeMarks = [];
    matchGroups = [];
    currentIdx = -1;
    capped = false;
  }

  function updateStatusUi() {
    const query = deps.input.value;
    const hasQuery = query.length > 0;
    deps.inputBox.classList.toggle('is-error', Boolean(lastError));
    deps.input.title = lastError || '';

    if (lastError) {
      deps.countEl.textContent = lastError;
      deps.countEl.classList.add('is-empty');
      deps.btnPrev.disabled = true;
      deps.btnNext.disabled = true;
      return;
    }

    if (!hasQuery) {
      deps.countEl.textContent = '';
      deps.countEl.classList.remove('is-empty');
      deps.btnPrev.disabled = true;
      deps.btnNext.disabled = true;
      return;
    }

    if (matchGroups.length === 0) {
      deps.countEl.textContent = '无结果';
      deps.countEl.classList.add('is-empty');
      deps.btnPrev.disabled = true;
      deps.btnNext.disabled = true;
      return;
    }

    const totalLabel = capped ? `${matchGroups.length}+` : String(matchGroups.length);
    const curLabel = currentIdx >= 0 ? String(currentIdx + 1) : '0';
    deps.countEl.textContent = `${curLabel}/${totalLabel}`;
    deps.countEl.classList.remove('is-empty');
    deps.btnPrev.disabled = false;
    deps.btnNext.disabled = false;
  }

  function applyCurrentHighlight(nextIdx: number, scroll: boolean) {
    if (currentIdx >= 0 && currentIdx < matchGroups.length) {
      for (const m of matchGroups[currentIdx].marks) {
        m.classList.remove('is-current');
      }
    }

    if (matchGroups.length === 0 || nextIdx < 0) {
      currentIdx = -1;
      updateStatusUi();
      return;
    }

    currentIdx = ((nextIdx % matchGroups.length) + matchGroups.length) % matchGroups.length;
    const group = matchGroups[currentIdx];
    for (const m of group.marks) {
      m.classList.add('is-current');
    }

    if (scroll && group.primaryMark && group.primaryMark.isConnected) {
      group.primaryMark.scrollIntoView({ behavior: 'auto', block: 'center', inline: 'nearest' });
    }
    updateStatusUi();
  }

  function bindContainerObserver(container: HTMLElement | null) {
    if (boundContainer === container) return;
    if (containerObserver) {
      containerObserver.disconnect();
      containerObserver = null;
    }
    boundContainer = container;
    if (container && typeof ResizeObserver !== 'undefined') {
      containerObserver = new ResizeObserver(() => {
        if (openState) reposition();
      });
      containerObserver.observe(container);
    }
  }

  function runSearch(targetContainer?: HTMLElement | null, autoScroll = true) {
    if (debounceTimer) {
      window.clearTimeout(debounceTimer);
      debounceTimer = 0;
    }

    clearHighlights();
    lastError = '';

    const container = targetContainer ?? boundContainer ?? deps.getActiveContainer();
    bindContainerObserver(container);

    const query = deps.input.value;
    if (!query || !container) {
      updateStatusUi();
      return;
    }

    const built = buildCodeFindRegex(query, opts);
    if (built.error) {
      lastError = built.error;
      updateStatusUi();
      return;
    }
    if (!built.regex) {
      updateStatusUi();
      return;
    }

    const cells = container.querySelectorAll<HTMLElement>(CODE_CELL_SELECTOR);
    for (let c = 0; c < cells.length; c += 1) {
      if (matchGroups.length >= MAX_MATCHES) {
        capped = true;
        break;
      }

      const cell = cells[c];
      const { fullText, segments } = collectCellTextSegments(cell);
      if (!fullText || segments.length === 0) continue;

      const remaining = MAX_MATCHES - matchGroups.length;
      const ranges = findRangesInText(fullText, built.regex, remaining);
      if (ranges.length === 0) continue;
      if (ranges.length >= remaining) {
        // Probe if more would exist only if needed; capping at MAX_MATCHES is exact enough when full
        if (matchGroups.length + ranges.length >= MAX_MATCHES) capped = true;
      }

      const slicesByNode = new Map<number, PendingWrapSlice[]>();
      let segCursor = 0;

      for (const range of ranges) {
        const groupIdx = matchGroups.length;
        matchGroups.push({ marks: [], primaryMark: null });

        while (segCursor < segments.length && segments[segCursor].end <= range.start) {
          segCursor += 1;
        }

        let sIdx = segCursor;
        while (sIdx < segments.length && segments[sIdx].start < range.end) {
          const seg = segments[sIdx];
          const overlapStart = Math.max(range.start, seg.start);
          const overlapEnd = Math.min(range.end, seg.end);
          if (overlapEnd > overlapStart) {
            const list = slicesByNode.get(sIdx) || [];
            list.push({
              nodeIdx: sIdx,
              localStart: overlapStart - seg.start,
              localEnd: overlapEnd - seg.start,
              groupIdx,
            });
            slicesByNode.set(sIdx, list);
          }
          if (seg.end >= range.end) break;
          sIdx += 1;
        }
      }

      // Apply DOM splits in reverse node & offset order so earlier offsets remain valid
      const nodeIndices = Array.from(slicesByNode.keys()).sort((a, b) => b - a);
      for (const nIdx of nodeIndices) {
        const textNode = segments[nIdx].node;
        const slices = slicesByNode.get(nIdx)!;
        slices.sort((a, b) => b.localStart - a.localStart);

        for (const sl of slices) {
          if (!textNode.parentNode) continue;
          const curLen = textNode.nodeValue?.length ?? 0;
          const safeEnd = Math.min(sl.localEnd, curLen);
          const safeStart = Math.min(sl.localStart, safeEnd);
          if (safeEnd <= safeStart) continue;

          if (safeEnd < curLen) {
            textNode.splitText(safeEnd);
          }
          const targetNode = safeStart > 0 ? textNode.splitText(safeStart) : textNode;
          const mark = document.createElement('mark');
          mark.className = 'code-find-mark';
          targetNode.parentNode!.insertBefore(mark, targetNode);
          mark.appendChild(targetNode);

          activeMarks.push(mark);
          const grp = matchGroups[sl.groupIdx];
          grp.marks.unshift(mark);
          grp.primaryMark = grp.marks[0] || mark;
        }
      }
    }

    if (matchGroups.length > 0) {
      applyCurrentHighlight(0, autoScroll);
    } else {
      updateStatusUi();
    }
  }

  function scheduleSearch(autoScroll = true) {
    if (debounceTimer) window.clearTimeout(debounceTimer);
    debounceTimer = window.setTimeout(() => {
      debounceTimer = 0;
      if (openState) runSearch(undefined, autoScroll);
    }, 80);
  }

  function step(delta: number) {
    if (!openState) return;
    if (debounceTimer) {
      runSearch(undefined, false);
    }
    if (matchGroups.length === 0) return;
    const nextIdx = currentIdx < 0 ? (delta > 0 ? 0 : matchGroups.length - 1) : currentIdx + delta;
    applyCurrentHighlight(nextIdx, true);
  }

  function reposition() {
    if (!openState || deps.widget.classList.contains('hidden')) return;
    const container = boundContainer ?? deps.getActiveContainer();
    if (!container) return;

    const rect = container.getBoundingClientRect();
    if (rect.width < 40 || rect.height < 40) return;

    const stickyHdr = container.querySelector('.diff-file-hdr') as HTMLElement | null;
    const topOffset =
      stickyHdr && stickyHdr.offsetHeight > 0 ? Math.min(stickyHdr.offsetHeight + 6, 40) : 6;
    const rightPad = 16;
    const maxAllowedW = Math.max(220, Math.min(390, rect.width - 24, window.innerWidth - 20));
    deps.widget.style.maxWidth = `${Math.round(maxAllowedW)}px`;

    const widgetW = deps.widget.offsetWidth || maxAllowedW;
    const top = Math.max(8, Math.min(rect.top + topOffset, window.innerHeight - 48));
    const left = Math.max(8, Math.min(rect.right - rightPad - widgetW, window.innerWidth - widgetW - 8));

    deps.widget.style.top = `${Math.round(top)}px`;
    deps.widget.style.left = `${Math.round(left)}px`;
  }

  function open(explicitTarget?: HTMLElement | null) {
    if (deps.isBlockedByModal()) return;
    const container = explicitTarget ?? deps.getActiveContainer();
    if (!container) return;

    const seed = getSelectionSeed(container);
    if (seed) {
      deps.input.value = seed;
    }

    openState = true;
    deps.widget.classList.remove('hidden');
    bindContainerObserver(container);
    reposition();
    runSearch(container, true);
    reposition();

    deps.input.focus({ preventScroll: true });
    deps.input.select();
  }

  function close() {
    if (debounceTimer) {
      window.clearTimeout(debounceTimer);
      debounceTimer = 0;
    }
    openState = false;
    deps.widget.classList.add('hidden');
    clearHighlights();
    bindContainerObserver(null);
    updateStatusUi();
  }

  function toggleOption(key: keyof CodeFindOptions) {
    opts[key] = !opts[key];
    syncOptionButtons();
    if (openState) runSearch(undefined, true);
  }

  // Wire widget UI events
  deps.input.addEventListener('compositionstart', () => {
    isComposing = true;
  });
  deps.input.addEventListener('compositionend', () => {
    isComposing = false;
    if (openState) scheduleSearch(true);
  });
  deps.input.addEventListener('input', () => {
    if (isComposing || !openState) return;
    scheduleSearch(true);
  });
  deps.input.addEventListener('keydown', (e) => {
    if (isComposing || e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter') {
      e.preventDefault();
      step(e.shiftKey ? -1 : 1);
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  });

  deps.btnCase.addEventListener('click', () => {
    toggleOption('caseSensitive');
    deps.input.focus({ preventScroll: true });
  });
  deps.btnWord.addEventListener('click', () => {
    toggleOption('wholeWord');
    deps.input.focus({ preventScroll: true });
  });
  deps.btnRegex.addEventListener('click', () => {
    toggleOption('useRegex');
    deps.input.focus({ preventScroll: true });
  });
  deps.btnPrev.addEventListener('click', () => step(-1));
  deps.btnNext.addEventListener('click', () => step(1));
  deps.btnClose.addEventListener('click', () => close());

  // Global VS Code-compatible shortcuts (capture phase so focused subviews don't miss them)
  window.addEventListener(
    'keydown',
    (e) => {
      if (deps.isBlockedByModal()) return;
      const mod = e.metaKey || e.ctrlKey;
      const keyLower = e.key.toLowerCase();

      // Cmd/Ctrl + F (without Shift/Alt): open code find bar (does not conflict with Cmd/Ctrl + Shift + F global search)
      if (mod && !e.shiftKey && !e.altKey && keyLower === 'f') {
        const activeTarget = deps.getActiveContainer();
        if (!activeTarget && !openState) return;
        e.preventDefault();
        e.stopPropagation();
        open(activeTarget);
        return;
      }

      if (!openState) return;
      const activeEl = document.activeElement;
      const otherInputFocused = isOtherEditableElement(activeEl, deps.input);

      // F3 / Shift + F3
      if (!mod && !e.altKey && e.key === 'F3') {
        if (otherInputFocused) return;
        e.preventDefault();
        e.stopPropagation();
        step(e.shiftKey ? -1 : 1);
        return;
      }

      // Cmd/Ctrl + G / Cmd/Ctrl + Shift + G
      if (mod && !e.altKey && keyLower === 'g') {
        if (otherInputFocused) return;
        e.preventDefault();
        e.stopPropagation();
        step(e.shiftKey ? -1 : 1);
        return;
      }

      // Alt + C / W / R (match e.code for macOS Option key compatibility)
      if (e.altKey && !mod && !e.shiftKey) {
        if (otherInputFocused) return;
        if (e.code === 'KeyC') {
          e.preventDefault();
          e.stopPropagation();
          toggleOption('caseSensitive');
        } else if (e.code === 'KeyW') {
          e.preventDefault();
          e.stopPropagation();
          toggleOption('wholeWord');
        } else if (e.code === 'KeyR') {
          e.preventDefault();
          e.stopPropagation();
          toggleOption('useRegex');
        }
      }
    },
    true,
  );

  window.addEventListener('resize', () => {
    if (openState) reposition();
  });
  window.addEventListener('wave-resize-end', () => {
    if (openState) reposition();
  });

  syncOptionButtons();
  updateStatusUi();

  return {
    open,
    close,
    isOpen: () => openState,
    refreshForContainer(container: HTMLElement, refreshOpts?: { autoScroll?: boolean }) {
      if (!openState) return;
      const active = deps.getActiveContainer();
      if (active !== container && boundContainer !== container) return;
      reposition();
      runSearch(container, refreshOpts?.autoScroll ?? false);
    },
    retargetActive(retargetOpts?: { autoScroll?: boolean }) {
      if (!openState) return;
      const active = deps.getActiveContainer();
      if (!active) {
        close();
        return;
      }
      bindContainerObserver(active);
      reposition();
      runSearch(active, retargetOpts?.autoScroll ?? false);
    },
    reposition,
  };
}
