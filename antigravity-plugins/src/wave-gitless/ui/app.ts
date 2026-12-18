import {
  applyDocumentTheme,
  applyHostStyleVariables,
  createHostBridge,
} from '../../shared/hostBridge';
import { computeCommitGraph, renderCommitGraphSvg } from './graph';
import { renderParsedDiff } from './diffView';
import { createCodeFindController } from './codeFind';

interface GitFileChange {
  path: string;
  indexStatus: string;
  worktreeStatus: string;
  staged: boolean;
  unstaged: boolean;
  untracked: boolean;
  conflicted: boolean;
}

type UpstreamStatus =
  | 'tracked'
  | 'matched-remote'
  | 'unpublished'
  | 'gone'
  | 'no-remote'
  | 'detached'
  | 'unborn';

interface RepoOverview {
  repoRoot: string;
  repoName: string;
  branch: string;
  upstream: string;
  upstreamExplicit?: boolean;
  upstreamStatus?: UpstreamStatus;
  ahead: number;
  behind: number;
  lastFetchedAt?: number;
  syncError?: string;
  remoteUrl: string;
  mergeState?: 'none' | 'merge' | 'cherry-pick' | 'revert' | 'rebase';
  changes: GitFileChange[];
}

interface InitialSnapshot {
  repos: string[];
  overview: RepoOverview | null;
  bypassProxy?: boolean;
  initialFile: string | null;
  notice?: string;
  warning?: string;
  partialError?: string;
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

interface CommitMeta {
  sha: string;
  shortSha: string;
  author: string;
  email: string;
  dateStr: string;
  relativeDate: string;
  subject: string;
  body: string;
  parents: string[];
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
  query: string;
  files: ContentSearchFileGroup[];
  totalFiles: number;
  totalMatches: number;
  truncated: boolean;
}

interface LocalBranchItem {
  current: boolean;
  name: string;
  shortSha: string;
  timestamp: number;
  relativeDate: string;
  subject: string;
  merged: boolean;
  upstream?: string;
  ahead?: number;
  behind?: number;
  upstreamGone?: boolean;
  unpublished?: boolean;
}

interface RemoteBranchItem {
  name: string;
  shortName: string;
  shortSha: string;
  timestamp: number;
  relativeDate: string;
  subject: string;
}

interface RefsPayload {
  localBranches: LocalBranchItem[];
  remoteBranches: RemoteBranchItem[];
  tags: Array<{ name: string; sha: string; shortSha: string; relativeDate: string; subject: string }>;
  stashes: Array<{ ref: string; message: string; relativeDate: string }>;
  authors?: Array<{ name: string; email: string; count: number }>;
}

interface ReflogEntry {
  sha: string;
  shortSha: string;
  selector: string;
  timestamp: number;
  relativeDate: string;
  dateStr: string;
  action: string;
}

interface ConflictBlock {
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

interface ConflictsPayload {
  filePath: string;
  xy: string;
  exists: boolean;
  isBinary: boolean;
  mergeState: string;
  blocks: ConflictBlock[];
}

interface PreCommitIssue {
  id: string;
  rule: string;
  severity: 'high' | 'warn';
  title: string;
  detail: string;
  filePath?: string;
  lineNo?: number;
  snippet?: string;
}

interface ComparePayload {
  baseRef: string;
  compareRef: string;
  totalCommits: number;
  reverseCommits: number;
  commits: GitCommitItem[];
  files: Array<{ path: string; additions: number; deletions: number }>;
  dirSummary: Array<{ dir: string; fileCount: number; additions: number; deletions: number }>;
  totalAdditions: number;
  totalDeletions: number;
}

interface DirNode {
  name: string;
  fullPath: string;
  isDir: boolean;
  status?: TreeFileEntry['status'];
  hasConflict?: boolean;
  hasDirty?: boolean;
  children: Map<string, DirNode>;
}

const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const repoSelect = el<HTMLSelectElement>('repoSelect');
const branchControl = el<HTMLElement>('branchControl');
const btnBranchSwitch = el<HTMLButtonElement>('btnBranchSwitch');
const branchNameText = el<HTMLSpanElement>('branchNameText');
const btnCopyBranch = el<HTMLButtonElement>('btnCopyBranch');
const branchPopover = el<HTMLElement>('branchPopover');
const branchPopSearch = el<HTMLInputElement>('branchPopSearch');
const branchPopNewInput = el<HTMLInputElement>('branchPopNewInput');
const btnBranchPopCreate = el<HTMLButtonElement>('btnBranchPopCreate');
const branchPopDirtyWarn = el<HTMLElement>('branchPopDirtyWarn');
const branchPopDirtyText = el<HTMLSpanElement>('branchPopDirtyText');
const btnBranchPopStashSwitch = el<HTMLButtonElement>('btnBranchPopStashSwitch');
const branchPopList = el<HTMLElement>('branchPopList');
const chkAutoStashSwitch = el<HTMLInputElement>('chkAutoStashSwitch');
const btnBypassProxy = el<HTMLButtonElement>('btnBypassProxy');
const proxyToggleLabel = el<HTMLSpanElement>('proxyToggleLabel');
const syncPill = el<HTMLButtonElement>('syncPill');
const btnPull = el<HTMLButtonElement>('btnPull');
const btnPush = el<HTMLButtonElement>('btnPush');
const pullBadge = el<HTMLSpanElement>('pullBadge');
const pushBadge = el<HTMLSpanElement>('pushBadge');
const changesBadge = el<HTMLSpanElement>('changesBadge');
const toastBar = el<HTMLElement>('toastBar');

// 标签 1：分支图谱
const scopeAllBtn = el<HTMLButtonElement>('scopeAllBtn');
const scopeCurrentBtn = el<HTMLButtonElement>('scopeCurrentBtn');
const graphSearchInput = el<HTMLInputElement>('graphSearchInput');
const btnGraphSearchClear = el<HTMLButtonElement>('btnGraphSearchClear');
const btnToggleGraphFilters = el<HTMLButtonElement>('btnToggleGraphFilters');
const graphFilterCount = el<HTMLSpanElement>('graphFilterCount');
const graphFilterDot = el<HTMLSpanElement>('graphFilterDot');
const btnOpenCompareDrawer = el<HTMLButtonElement>('btnOpenCompareDrawer');
const graphAdvancedBar = el<HTMLElement>('graphAdvancedBar');
const graphGrepInput = el<HTMLInputElement>('graphGrepInput');
const graphAuthorInput = el<HTMLInputElement>('graphAuthorInput');
const graphAuthorDatalist = el<HTMLDataListElement>('graphAuthorDatalist');
const graphPickaxeInput = el<HTMLInputElement>('graphPickaxeInput');
const graphPickaxeMode = el<HTMLSelectElement>('graphPickaxeMode');
const graphPathInput = el<HTMLInputElement>('graphPathInput');
const graphBranchPicker = el<HTMLElement>('graphBranchPicker');
const btnGraphBranchPicker = el<HTMLButtonElement>('btnGraphBranchPicker');
const graphBranchBtnText = el<HTMLSpanElement>('graphBranchBtnText');
const graphBranchPopover = el<HTMLElement>('graphBranchPopover');
const graphBranchPopSearch = el<HTMLInputElement>('graphBranchPopSearch');
const graphBranchPopList = el<HTMLElement>('graphBranchPopList');
const graphDatePreset = el<HTMLSelectElement>('graphDatePreset');
const graphSinceInput = el<HTMLInputElement>('graphSinceInput');
const graphUntilInput = el<HTMLInputElement>('graphUntilInput');
const graphNoMerges = el<HTMLInputElement>('graphNoMerges');
const graphRegexMode = el<HTMLInputElement>('graphRegexMode');
const graphCaseSensitive = el<HTMLInputElement>('graphCaseSensitive');
const btnGraphAdvApply = el<HTMLButtonElement>('btnGraphAdvApply');
const btnGraphAdvReset = el<HTMLButtonElement>('btnGraphAdvReset');
const graphActiveChips = el<HTMLElement>('graphActiveChips');
const graphWorkspace = el<HTMLElement>('graphWorkspace');
const graphTopPanel = el<HTMLElement>('graphTopPanel');
const graphVerticalResizer = el<HTMLElement>('graphVerticalResizer');
const graphList = el<HTMLElement>('graphList');
const commitDetailTitle = el<HTMLSpanElement>('commitDetailTitle');
const btnGraphDiffUnified = el<HTMLButtonElement>('btnGraphDiffUnified');
const btnGraphDiffSplit = el<HTMLButtonElement>('btnGraphDiffSplit');
const btnGraphDiffWrap = el<HTMLButtonElement>('btnGraphDiffWrap');
const btnCopyCommitSha = el<HTMLButtonElement>('btnCopyCommitSha');
const btnAiReviewCommit = el<HTMLButtonElement>('btnAiReviewCommit');
const btnGraphInspectorExpand = el<HTMLButtonElement>('btnGraphInspectorExpand');
const commitActionBar = el<HTMLElement>('commitActionBar');
const btnCommitCherryPick = el<HTMLButtonElement>('btnCommitCherryPick');
const btnCommitRevert = el<HTMLButtonElement>('btnCommitRevert');
const btnCommitCreateBranch = el<HTMLButtonElement>('btnCommitCreateBranch');
const btnCommitCreateTag = el<HTMLButtonElement>('btnCommitCreateTag');
const btnCommitResetSoft = el<HTMLButtonElement>('btnCommitResetSoft');
const btnCommitOpenRemote = el<HTMLButtonElement>('btnCommitOpenRemote');
const commitInlineForm = el<HTMLElement>('commitInlineForm');
const commitInlineLabel = el<HTMLSpanElement>('commitInlineLabel');
const commitInlineInput = el<HTMLInputElement>('commitInlineInput');
const btnCommitInlineOk = el<HTMLButtonElement>('btnCommitInlineOk');
const btnCommitInlineCancel = el<HTMLButtonElement>('btnCommitInlineCancel');
const commitMetaBar = el<HTMLElement>('commitMetaBar');
const commitInspectorSplit = el<HTMLElement>('commitInspectorSplit');
const commitSplitResizer = el<HTMLElement>('commitSplitResizer');
const commitFileTree = el<HTMLElement>('commitFileTree');
const commitDiffView = el<HTMLElement>('commitDiffView');

// 标签 2：目录与追溯
const treeWorkspace = el<HTMLElement>('treeWorkspace');
const treeSidebar = el<HTMLElement>('treeSidebar');
const treeSplitResizer = el<HTMLElement>('treeSplitResizer');
const treeFileViewer = el<HTMLElement>('treeFileViewer');
const btnTreeSidebarDir = el<HTMLButtonElement>('btnTreeSidebarDir');
const btnTreeSidebarSearch = el<HTMLButtonElement>('btnTreeSidebarSearch');
const treeDirControls = el<HTMLElement>('treeDirControls');
const treeGlobalSearchControls = el<HTMLElement>('treeGlobalSearchControls');
const globalSearchInput = el<HTMLInputElement>('globalSearchInput');
const btnGsClear = el<HTMLButtonElement>('btnGsClear');
const btnGsCase = el<HTMLButtonElement>('btnGsCase');
const btnGsWord = el<HTMLButtonElement>('btnGsWord');
const btnGsRegex = el<HTMLButtonElement>('btnGsRegex');
const btnGsToggleFilters = el<HTMLButtonElement>('btnGsToggleFilters');
const gsFilterDetails = el<HTMLElement>('gsFilterDetails');
const globalSearchInclude = el<HTMLInputElement>('globalSearchInclude');
const globalSearchExclude = el<HTMLInputElement>('globalSearchExclude');
const globalSearchSummary = el<HTMLSpanElement>('globalSearchSummary');
const btnGsExpandAll = el<HTMLButtonElement>('btnGsExpandAll');
const btnGsCollapseAll = el<HTMLButtonElement>('btnGsCollapseAll');
const globalSearchResults = el<HTMLElement>('globalSearchResults');
const treeFilterInput = el<HTMLInputElement>('treeFilterInput');
const treeFilterAllBtn = el<HTMLButtonElement>('treeFilterAllBtn');
const treeFilterDirtyBtn = el<HTMLButtonElement>('treeFilterDirtyBtn');
const treeCountLabel = el<HTMLSpanElement>('treeCountLabel');
const projectTreeEl = el<HTMLElement>('projectTree');
const activeFilePathEl = el<HTMLSpanElement>('activeFilePath');
const treeDiffControls = el<HTMLElement>('treeDiffControls');
const btnTreeDiffUnified = el<HTMLButtonElement>('btnTreeDiffUnified');
const btnTreeDiffSplit = el<HTMLButtonElement>('btnTreeDiffSplit');
const btnTreeDiffWrap = el<HTMLButtonElement>('btnTreeDiffWrap');
const fileModeBlame = el<HTMLButtonElement>('fileModeBlame');
const fileModeHistory = el<HTMLButtonElement>('fileModeHistory');
const fileModeDiff = el<HTMLButtonElement>('fileModeDiff');
const btnOpenTreeFile = el<HTMLButtonElement>('btnOpenTreeFile');
const viewFileBlame = el<HTMLElement>('viewFileBlame');
const viewFileHistory = el<HTMLElement>('viewFileHistory');
const fileHistorySplit = el<HTMLElement>('fileHistorySplit');
const fileHistorySplitResizer = el<HTMLElement>('fileHistorySplitResizer');
const viewFileDiff = el<HTMLElement>('viewFileDiff');
const blameContainer = el<HTMLElement>('blameContainer');
const fileHistoryList = el<HTMLElement>('fileHistoryList');
const fileHistDiffView = el<HTMLElement>('fileHistDiffView');
const treeFileDiffView = el<HTMLElement>('treeFileDiffView');

// 标签 3：工作区变更
const changesWorkspace = el<HTMLElement>('changesWorkspace');
const changesSidebar = el<HTMLElement>('changesSidebar');
const commitComposerPanel = el<HTMLElement>('commitComposerPanel');
const changesCommitResizer = el<HTMLElement>('changesCommitResizer');
const changesListPane = el<HTMLElement>('changesListPane');
const changesSplitResizer = el<HTMLElement>('changesSplitResizer');
const changesDetailPane = el<HTMLElement>('changesDetailPane');
const mergeStateBar = el<HTMLElement>('mergeStateBar');
const mergeStateText = el<HTMLSpanElement>('mergeStateText');
const btnAbortConflict = el<HTMLButtonElement>('btnAbortConflict');
const preCommitWarnBar = el<HTMLElement>('preCommitWarnBar');
const preCommitWarnTitle = el<HTMLSpanElement>('preCommitWarnTitle');
const preCommitWarnList = el<HTMLElement>('preCommitWarnList');
const btnPreCommitAi = el<HTMLButtonElement>('btnPreCommitAi');
const btnPreCommitProceed = el<HTMLButtonElement>('btnPreCommitProceed');
const btnPreCommitDismiss = el<HTMLButtonElement>('btnPreCommitDismiss');
const commitMsg = el<HTMLTextAreaElement>('commitMsg');
const btnCommitStaged = el<HTMLButtonElement>('btnCommitStaged');
const btnUnstageAll = el<HTMLButtonElement>('btnUnstageAll');
const changesList = el<HTMLElement>('changesList');
const workingDiffTitle = el<HTMLSpanElement>('workingDiffTitle');
const workingDiffControls = el<HTMLElement>('workingDiffControls');
const btnWorkDiffUnified = el<HTMLButtonElement>('btnWorkDiffUnified');
const btnWorkDiffSplit = el<HTMLButtonElement>('btnWorkDiffSplit');
const btnWorkDiffWrap = el<HTMLButtonElement>('btnWorkDiffWrap');
const btnToggleConflictMode = el<HTMLButtonElement>('btnToggleConflictMode');
const workingDiffView = el<HTMLElement>('workingDiffView');
const btnOpenWorkingFile = el<HTMLButtonElement>('btnOpenWorkingFile');
const btnBlameWorkingFile = el<HTMLButtonElement>('btnBlameWorkingFile');
const btnAiGenCommitMsg = el<HTMLButtonElement>('btnAiGenCommitMsg');
const btnAiCommit = el<HTMLButtonElement>('btnAiCommit');

// 标签 4：分支与贮藏 & Reflog
const refsBranchCount = el<HTMLSpanElement>('refsBranchCount');
const btnRefsCompare = el<HTMLButtonElement>('btnRefsCompare');
const btnCleanupMerged = el<HTMLButtonElement>('btnCleanupMerged');
const branchSearchInput = el<HTMLInputElement>('branchSearchInput');
const btnBranchViewGrouped = el<HTMLButtonElement>('btnBranchViewGrouped');
const btnBranchViewFlat = el<HTMLButtonElement>('btnBranchViewFlat');
const btnBranchFilterAll = el<HTMLButtonElement>('btnBranchFilterAll');
const btnBranchFilterMerged = el<HTMLButtonElement>('btnBranchFilterMerged');
const newBranchInput = el<HTMLInputElement>('newBranchInput');
const stashRemarkInput = el<HTMLInputElement>('stashRemarkInput');
const newTagInput = el<HTMLInputElement>('newTagInput');
const branchesList = el<HTMLElement>('branchesList');
const stashesList = el<HTMLElement>('stashesList');
const stashDiffBox = el<HTMLElement>('stashDiffBox');
const tagsList = el<HTMLElement>('tagsList');
const btnToggleReflog = el<HTMLButtonElement>('btnToggleReflog');
const reflogChevron = el<HTMLElement>('reflogChevron');
const reflogHint = el<HTMLSpanElement>('reflogHint');
const btnRefreshReflog = el<HTMLButtonElement>('btnRefreshReflog');
const reflogInlineForm = el<HTMLElement>('reflogInlineForm');
const reflogInlineLabel = el<HTMLSpanElement>('reflogInlineLabel');
const reflogInlineInput = el<HTMLInputElement>('reflogInlineInput');
const btnReflogRescueCheckout = el<HTMLButtonElement>('btnReflogRescueCheckout');
const btnReflogRescueOnly = el<HTMLButtonElement>('btnReflogRescueOnly');
const btnReflogRescueCancel = el<HTMLButtonElement>('btnReflogRescueCancel');
const reflogBody = el<HTMLElement>('reflogBody');
const reflogList = el<HTMLElement>('reflogList');

// 底部常驻栏
const pinnedTag = el<HTMLSpanElement>('pinnedTag');
const pinnedAuthor = el<HTMLSpanElement>('pinnedAuthor');
const pinnedTime = el<HTMLSpanElement>('pinnedTime');
const pinnedSha = el<HTMLSpanElement>('pinnedSha');
const pinnedSummary = el<HTMLSpanElement>('pinnedSummary');
const btnPinnedDiff = el<HTMLButtonElement>('btnPinnedDiff');
const btnPinnedCopy = el<HTMLButtonElement>('btnPinnedCopy');
const btnPinnedAi = el<HTMLButtonElement>('btnPinnedAi');

// 双分支对比抽屉
const compareDrawer = el<HTMLElement>('compareDrawer');
const compareBody = el<HTMLElement>('compareBody');
const compareColRight = el<HTMLElement>('compareColRight');
const btnCompareAiReport = el<HTMLButtonElement>('btnCompareAiReport');
const btnCloseCompareDrawer = el<HTMLButtonElement>('btnCloseCompareDrawer');
const compareBaseSelect = el<HTMLSelectElement>('compareBaseSelect');
const btnCompareSwap = el<HTMLButtonElement>('btnCompareSwap');
const compareTargetSelect = el<HTMLSelectElement>('compareTargetSelect');
const btnRunCompare = el<HTMLButtonElement>('btnRunCompare');
const chkCompareHideMerges = el<HTMLInputElement>('chkCompareHideMerges');
const compareSummaryBar = el<HTMLElement>('compareSummaryBar');
const compareCommitCount = el<HTMLSpanElement>('compareCommitCount');
const btnToggleCompareCommits = el<HTMLButtonElement>('btnToggleCompareCommits');
const btnExpandCompareCommits = el<HTMLButtonElement>('btnExpandCompareCommits');
const compareCommitsList = el<HTMLElement>('compareCommitsList');
const compareFileCount = el<HTMLSpanElement>('compareFileCount');
const btnToggleCompareFiles = el<HTMLButtonElement>('btnToggleCompareFiles');
const compareDirChips = el<HTMLElement>('compareDirChips');
const compareFilesList = el<HTMLElement>('compareFilesList');
const compareDiffFileTitle = el<HTMLSpanElement>('compareDiffFileTitle');
const btnCompareDiffUnified = el<HTMLButtonElement>('btnCompareDiffUnified');
const btnCompareDiffSplit = el<HTMLButtonElement>('btnCompareDiffSplit');
const btnCompareDiffWrap = el<HTMLButtonElement>('btnCompareDiffWrap');
const compareFileDiffView = el<HTMLElement>('compareFileDiffView');

// 通用二次确认对话框
const confirmModal = el<HTMLElement>('confirmModal');
const confirmModalTitle = el<HTMLSpanElement>('confirmModalTitle');
const confirmModalMsg = el<HTMLParagraphElement>('confirmModalMsg');
const confirmModalExtra = el<HTMLElement>('confirmModalExtra');
const btnConfirmCancel = el<HTMLButtonElement>('btnConfirmCancel');
const btnConfirmOk = el<HTMLButtonElement>('btnConfirmOk');

// 代码区查找浮动条与触发按钮
const btnFindCommitDiff = el<HTMLButtonElement>('btnFindCommitDiff');
const btnFindTreeCode = el<HTMLButtonElement>('btnFindTreeCode');
const btnFindWorkingDiff = el<HTMLButtonElement>('btnFindWorkingDiff');
const btnFindCompareDiff = el<HTMLButtonElement>('btnFindCompareDiff');
const codeFindWidget = el<HTMLElement>('codeFindWidget');
const codeFindInputBox = el<HTMLElement>('codeFindInputBox');
const codeFindInput = el<HTMLInputElement>('codeFindInput');
const codeFindCount = el<HTMLElement>('codeFindCount');
const btnCodeFindCase = el<HTMLButtonElement>('btnCodeFindCase');
const btnCodeFindWord = el<HTMLButtonElement>('btnCodeFindWord');
const btnCodeFindRegex = el<HTMLButtonElement>('btnCodeFindRegex');
const btnCodeFindPrev = el<HTMLButtonElement>('btnCodeFindPrev');
const btnCodeFindNext = el<HTMLButtonElement>('btnCodeFindNext');
const btnCodeFindClose = el<HTMLButtonElement>('btnCodeFindClose');

const PROTECTED_BRANCH_NAMES = new Set(['master', 'main', 'base', 'develop', 'dev']);

let state: InitialSnapshot = { repos: [], overview: null, initialFile: null };
let activeTab: 'graph' | 'tree' | 'changes' | 'refs' = 'graph';
let graphAllBranches = true;
let treeOnlyDirty = false;
let fileViewMode: 'blame' | 'history' | 'diff' = 'blame';
let diffLayout: 'unified' | 'split' = 'split';
let diffWrap = false;

// Graph pagination & search state
let loadedCommits: GitCommitItem[] = [];
let graphSkip = 0;
let graphHasMore = false;
let graphLoadingMore = false;
let graphReqSeq = 0;
let workingDiffReqSeq = 0;
let commitDetailReqSeq = 0;
let blameReqSeq = 0;
let fileHistoryReqSeq = 0;
let fileHistDiffReqSeq = 0;
let treeFileDiffReqSeq = 0;
let branchCompareReqSeq = 0;
let compareFileDiffReqSeq = 0;
let repoSwitchReqSeq = 0;

function getActiveCodeContainer(): HTMLElement | null {
  if (!compareDrawer.classList.contains('hidden')) return compareFileDiffView;
  if (activeTab === 'graph') return commitDiffView;
  if (activeTab === 'tree') {
    if (fileViewMode === 'blame') return blameContainer;
    if (fileViewMode === 'history') return fileHistDiffView;
    return treeFileDiffView;
  }
  if (activeTab === 'changes') return workingDiffView;
  if (activeTab === 'refs' && !stashDiffBox.classList.contains('hidden')) return stashDiffBox;
  return null;
}

const codeFind = createCodeFindController({
  widget: codeFindWidget,
  input: codeFindInput,
  inputBox: codeFindInputBox,
  countEl: codeFindCount,
  btnCase: btnCodeFindCase,
  btnWord: btnCodeFindWord,
  btnRegex: btnCodeFindRegex,
  btnPrev: btnCodeFindPrev,
  btnNext: btnCodeFindNext,
  btnClose: btnCodeFindClose,
  getActiveContainer: getActiveCodeContainer,
  isBlockedByModal: () => !confirmModal.classList.contains('hidden'),
});
let branchSearchTimer: number | null = null;
let graphAdvancedOpen = false;
let selectedGraphBranch = '';
let graphBranchPopOpen = false;
let graphScannedTotal = 0;
let graphLastError = '';
let graphLocalBranchesCache: LocalBranchItem[] = [];
let graphRemoteBranchesCache: RemoteBranchItem[] = [];
let commitInlineMode: 'branch' | 'tag' | null = null;

// Lazy tree & search state
const dirEntriesCache = new Map<string, DirEntry[]>();
const dirLoadingSet = new Set<string>();
const expandedDirs = new Set<string>();
let treeSearchFiles: TreeFileEntry[] | null = null;
let treeSearchStats = { totalMatched: 0, totalFiles: 0, truncated: false };
let treeSearchTimer: number | null = null;
let treeSidebarMode: 'dir' | 'search' = 'dir';
let gsCaseSensitive = false;
let gsWholeWord = false;
let gsUseRegex = false;
let gsFiltersOpen = false;
const gsCollapsedFiles = new Set<string>();
let gsReqSeq = 0;
let gsTimer: number | null = null;
let gsResults: ContentSearchResult | null = null;
let gsActiveMatchKey = '';
let pendingBlameFocus: {
  filePath: string;
  lineNo: number;
  query: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  useRegex: boolean;
} | null = null;

// Diff caches for instant layout/wrap toggle
let lastCommitDiffText = '';
let lastFileHistDiffText = '';
let lastTreeFileDiffText = '';
let lastWorkingDiffState: { filePath: string; staged: boolean; untracked: boolean; diff: string } | null = null;
let lastCompareDiffText = '';

// Selection & Refs state
let selectedTreeFile: string | null = null;
let selectedWorkingFile: string | null = null;
let selectedWorkingStaged = false;
let workingConflictRawMode = false;
let selectedCommit: GitCommitItem | null = null;
let lastRefsData: RefsPayload | null = null;
let lastReflogData: ReflogEntry[] = [];
let reflogOpen = false;
let reflogLoadedForRepo = '';
let reflogRescueEntry: ReflogEntry | null = null;

let branchViewMode: 'grouped' | 'flat' = 'grouped';
let branchFilterMode: 'all' | 'merged' = 'all';
const collapsedBranchGroups = new Set<string>(['远程分支 (origin/*)']);

let lastCompareData: ComparePayload | null = null;
let selectedCompareFile: string | null = null;

let pinnedContext: {
  mode: 'blame' | 'commit';
  sha: string;
  shortSha: string;
  author: string;
  relativeDate: string;
  summary: string;
  filePath?: string;
  lineNo?: number;
  isUncommitted?: boolean;
} | null = null;

let canSendMessage = false;
let graphLoadedForRepo = '';
let treeLoadedForRepo = '';
let refsLoadedForRepo = '';
let discardConfirmTarget: string | null = null;
let discardHunkConfirmKey: string | null = null;
let deleteBranchConfirm: string | null = null;
let dropStashConfirm: string | null = null;
let abortConflictConfirm = false;
let toastTimer: number | null = null;
let bypassProxy = true;
let branchPopoverOpen = false;
let pendingCheckoutBranch: string | null = null;

// Pre-commit gate & silent refresh
let pendingCommitAction: { action: 'commit' | 'commit_staged' | 'commit_push'; message: string } | null = null;
let lastPreCommitIssues: PreCommitIssue[] = [];
let lastSilentRefreshAt = 0;
let silentRefreshInFlight = false;
let aiCommitMsgGenerating = false;
let confirmModalHandler: (() => Promise<void> | void) | null = null;

const host = createHostBridge({ name: 'Wave GitLess', version: '1.0.0' });

function inferThemeFromColor(raw?: string): 'light' | 'dark' | undefined {
  if (!raw) return undefined;
  const s = raw.trim().toLowerCase();
  let r: number, g: number, b: number;
  if (s.startsWith('#')) {
    const hex = s.slice(1);
    if (hex.length === 3 || hex.length === 4) {
      r = parseInt(hex[0] + hex[0], 16);
      g = parseInt(hex[1] + hex[1], 16);
      b = parseInt(hex[2] + hex[2], 16);
    } else if (hex.length === 6 || hex.length === 8) {
      r = parseInt(hex.slice(0, 2), 16);
      g = parseInt(hex.slice(2, 4), 16);
      b = parseInt(hex.slice(4, 6), 16);
    } else {
      return undefined;
    }
  } else {
    const m = s.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)/);
    if (!m) return undefined;
    r = Number(m[1]);
    g = Number(m[2]);
    b = Number(m[3]);
  }
  if ([r, g, b].some((n) => Number.isNaN(n))) return undefined;
  return 0.299 * r + 0.587 * g + 0.114 * b > 140 ? 'light' : 'dark';
}

function syncTheme(theme?: 'light' | 'dark', vars?: Record<string, string | undefined>) {
  const resolved =
    theme ||
    inferThemeFromColor(vars?.['--color-background-primary'] || vars?.['--color-background-secondary']) ||
    (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  applyDocumentTheme(resolved);
}

syncTheme();

function showToast(msg: string, isError = false) {
  toastBar.textContent = msg;
  toastBar.className = isError ? 'toast error' : 'toast';
  toastBar.classList.remove('hidden');
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => toastBar.classList.add('hidden'), 4800);
}

function escapeHtml(str: string): string {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

function statusMeta(code: string): { short: string; label: string; cls: string } {
  switch (code) {
    case 'U':
      return { short: '冲', label: '合并冲突', cls: 'U' };
    case 'A':
      return { short: '增', label: '新增文件', cls: 'A' };
    case 'D':
      return { short: '删', label: '已删除', cls: 'D' };
    case 'R':
      return { short: '移', label: '重命名', cls: 'R' };
    case '?':
      return { short: '新', label: '未跟踪的新文件', cls: 'Q' };
    default:
      return { short: '改', label: '已修改', cls: 'M' };
  }
}

function extBadge(fileName: string): { text: string; cls: string } {
  const lower = fileName.toLowerCase();
  if (lower.endsWith('.vue')) return { text: 'Vue', cls: 'ext-vue' };
  if (lower.endsWith('.ts') || lower.endsWith('.tsx')) return { text: 'TS', cls: 'ext-ts' };
  if (lower.endsWith('.js') || lower.endsWith('.mjs') || lower.endsWith('.cjs')) return { text: 'JS', cls: 'ext-js' };
  if (lower.endsWith('.scss') || lower.endsWith('.css') || lower.endsWith('.less')) return { text: 'CSS', cls: 'ext-style' };
  if (lower.endsWith('.json')) return { text: '{}', cls: 'ext-json' };
  return { text: '•', cls: 'ext-other' };
}

function buildRemoteCommitUrl(remoteUrl: string, sha: string): string | null {
  const raw = (remoteUrl || '').trim();
  if (!raw || !sha) return null;

  let protocol = 'https';
  let host = '';
  let repoPath = '';

  const sshScp = raw.match(/^(?:[^@]+@)?([^:]+):(.+)$/);
  if (/^https?:\/\//i.test(raw)) {
    try {
      const u = new URL(raw);
      protocol = u.protocol.replace(/:$/, '');
      host = u.host;
      repoPath = u.pathname.replace(/^\/+/, '');
    } catch {
      return null;
    }
  } else if (/^ssh:\/\//i.test(raw)) {
    try {
      const u = new URL(raw);
      host = u.hostname;
      repoPath = u.pathname.replace(/^\/+/, '');
    } catch {
      return null;
    }
  } else if (sshScp && !raw.includes('://')) {
    host = sshScp[1];
    repoPath = sshScp[2].replace(/^\/+/, '');
  } else {
    return null;
  }

  repoPath = repoPath.replace(/\.git$/i, '').replace(/\/+$/, '');
  if (!host || !repoPath) return null;

  const lowerHost = host.toLowerCase();
  if (lowerHost.includes('gitlab')) {
    return `${protocol}://${host}/${repoPath}/-/commit/${sha}`;
  }
  if (lowerHost.includes('bitbucket')) {
    return `${protocol}://${host}/${repoPath}/commits/${sha}`;
  }
  return `${protocol}://${host}/${repoPath}/commit/${sha}`;
}

function openConfirmDialog(opts: {
  title: string;
  message: string;
  extra?: string;
  okLabel?: string;
  danger?: boolean;
  onConfirm: () => Promise<void> | void;
}) {
  confirmModalTitle.textContent = opts.title;
  confirmModalMsg.textContent = opts.message;
  if (opts.extra && opts.extra.trim()) {
    confirmModalExtra.textContent = opts.extra;
    confirmModalExtra.classList.remove('hidden');
  } else {
    confirmModalExtra.classList.add('hidden');
  }
  btnConfirmOk.textContent = opts.okLabel || '确认执行';
  btnConfirmOk.className = opts.danger === false ? 'btn primary sm' : 'btn danger sm';
  confirmModalHandler = opts.onConfirm;
  confirmModal.classList.remove('hidden');
}

function closeConfirmDialog() {
  confirmModal.classList.add('hidden');
  confirmModalHandler = null;
}

type DiffViewSlot = 'commit' | 'fileHist' | 'treeFile' | 'working' | 'compare';
const dirtyDiffViews = new Set<DiffViewSlot>();

function flushDirtyDiffView(slot: DiffViewSlot) {
  if (!dirtyDiffViews.has(slot)) return;
  dirtyDiffViews.delete(slot);
  if (slot === 'commit' && lastCommitDiffText && !commitDiffView.classList.contains('empty')) {
    renderDiffInto(commitDiffView, lastCommitDiffText);
  } else if (slot === 'fileHist' && lastFileHistDiffText && !fileHistDiffView.classList.contains('empty')) {
    renderDiffInto(fileHistDiffView, lastFileHistDiffText);
  } else if (slot === 'treeFile' && lastTreeFileDiffText && !treeFileDiffView.classList.contains('empty')) {
    renderDiffInto(treeFileDiffView, lastTreeFileDiffText);
  } else if (slot === 'working' && lastWorkingDiffState && !workingConflictRawMode) {
    renderWorkingDiffView();
  } else if (slot === 'compare' && lastCompareDiffText && !compareFileDiffView.classList.contains('empty')) {
    renderDiffInto(compareFileDiffView, lastCompareDiffText);
  }
}

function syncDiffControls() {
  const isSplit = diffLayout === 'split';
  btnGraphDiffUnified.classList.toggle('active', !isSplit);
  btnGraphDiffSplit.classList.toggle('active', isSplit);
  btnTreeDiffUnified.classList.toggle('active', !isSplit);
  btnTreeDiffSplit.classList.toggle('active', isSplit);
  btnWorkDiffUnified.classList.toggle('active', !isSplit);
  btnWorkDiffSplit.classList.toggle('active', isSplit);
  btnCompareDiffUnified.classList.toggle('active', !isSplit);
  btnCompareDiffSplit.classList.toggle('active', isSplit);

  [btnGraphDiffWrap, btnTreeDiffWrap, btnWorkDiffWrap, btnCompareDiffWrap].forEach((b) => {
    b.classList.toggle('active', diffWrap);
    b.style.borderColor = diffWrap ? 'var(--accent-border)' : '';
    b.style.color = diffWrap ? 'var(--accent-fg)' : '';
  });

  // Only re-render currently visible diff views; defer hidden tabs until they become visible
  const compareOpen = !compareDrawer.classList.contains('hidden');
  const slots: Array<{ slot: DiffViewSlot; visible: boolean }> = [
    { slot: 'commit', visible: activeTab === 'graph' },
    { slot: 'fileHist', visible: activeTab === 'tree' && fileViewMode === 'history' },
    { slot: 'treeFile', visible: activeTab === 'tree' && fileViewMode === 'diff' },
    { slot: 'working', visible: activeTab === 'changes' },
    { slot: 'compare', visible: compareOpen },
  ];
  for (const item of slots) {
    dirtyDiffViews.add(item.slot);
    if (item.visible) flushDirtyDiffView(item.slot);
  }
}

function renderDiffInto(
  container: HTMLElement,
  diffText: string,
  hunkActions?: Parameters<typeof renderParsedDiff>[2]['hunkActions'],
) {
  renderParsedDiff(container, diffText, {
    layout: diffLayout,
    wrap: diffWrap,
    hunkActions,
  });
  codeFind.refreshForContainer(container, { autoScroll: false });
}

function heatClass(unixSeconds: number, isUncommitted: boolean): string {
  if (isUncommitted) return 'heat-0';
  const ageDays = (Date.now() / 1000 - unixSeconds) / 86400;
  if (ageDays <= 1) return 'heat-0';
  if (ageDays <= 7) return 'heat-1';
  if (ageDays <= 30) return 'heat-2';
  if (ageDays <= 180) return 'heat-3';
  return 'heat-4';
}

function updatePinnedBlame(info: typeof pinnedContext) {
  pinnedContext = info;
  if (!info) {
    pinnedTag.textContent = '行追溯';
    pinnedAuthor.textContent = '未选中行';
    pinnedTime.textContent = '';
    pinnedSha.textContent = '';
    pinnedSummary.textContent = '在「分支图谱」或「目录与追溯」选中记录后，此处常驻展示提交详情';
    btnPinnedDiff.classList.add('hidden');
    btnPinnedCopy.classList.add('hidden');
    btnPinnedAi.classList.add('hidden');
    return;
  }
  pinnedTag.textContent = info.mode === 'commit' ? '提交详情' : '行追溯';
  pinnedAuthor.textContent = `${info.lineNo ? `第 ${info.lineNo} 行 · ` : ''}${info.author}`;
  pinnedTime.textContent = info.relativeDate;
  pinnedSha.textContent = info.shortSha;
  pinnedSummary.textContent = info.summary;
  pinnedSummary.title = info.summary;

  const hasSha = !info.isUncommitted && Boolean(info.sha);
  btnPinnedDiff.classList.toggle('hidden', !hasSha);
  btnPinnedCopy.classList.toggle('hidden', !hasSha);
  btnPinnedAi.classList.toggle('hidden', !(hasSha && canSendMessage));
}

function joinRepoPath(root: string, relPath: string): string {
  const isWinRoot = /^[A-Za-z]:[\\/]/.test(root) || root.includes('\\');
  if (isWinRoot) {
    const cleanRoot = root.replace(/[\\/]+$/, '');
    const cleanRel = relPath.replace(/^[\\/]+/, '').replace(/\//g, '\\');
    return `${cleanRoot}\\${cleanRel}`;
  }
  return `${root.replace(/\/+$/, '')}/${relPath.replace(/^\/+/, '')}`;
}

async function openFileInHost(relPath: string, line?: number) {
  const root = state.overview?.repoRoot;
  if (!root) return;
  const fullPath = joinRepoPath(root, relPath);
  const res = await host.openFile(fullPath, line);
  if (!res.ok) {
    showToast(res.message || '当前视图不支持打开宿主文件标签页');
  }
}

async function sendToHostChat(text: string, defaultSuccessMsg: string) {
  try {
    const res = await host.sendMessage(text);
    if (res.ok) {
      showToast(res.feedback || defaultSuccessMsg);
      return;
    }
  } catch {
    // Fall through to clipboard fallback
  }
  try {
    await callServerRaw('app_copy_text', { text }, { silentError: true });
    showToast('已复制提示词到剪贴板，可直接粘贴到 AI 对话');
  } catch {
    showToast('发送到 AI 对话失败', true);
  }
}

function formatServerToolError(toolName: string, raw: string): string {
  if (/tool\s+["'`]?[^"'`\s]+["'`]?\s+not found|not found on mcp server|unknown tool/i.test(raw)) {
    return `Wave GitLess 后端 MCP 进程还是旧版本（缺少工具 ${toolName}），请在 MCP Servers 设置中重启 wave-gitless_gitless（或在插件管理中禁用再启用 Wave GitLess / 重启 Antigravity）后重试。`;
  }
  return raw;
}

async function callServerRaw(name: string, args: Record<string, unknown>, opts?: { silentError?: boolean }) {
  try {
    const res = await host.callServerTool(name, args);
    if (res.isError) {
      const rawMsg =
        res.content?.find((c): c is { type: 'text'; text: string } => c.type === 'text')?.text || '仓库操作失败';
      const msg = formatServerToolError(name, rawMsg);
      if (!opts?.silentError) showToast(msg, true);
      return { __error: msg } as Record<string, unknown>;
    }
    return (res.structuredContent as Record<string, unknown> | undefined) || {};
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const msg = formatServerToolError(name, rawMsg);
    if (!opts?.silentError) showToast(msg, true);
    return { __error: msg } as Record<string, unknown>;
  }
}

async function callServer(name: string, args: Record<string, unknown>) {
  const res = await callServerRaw(name, args);
  if (!res || typeof res.__error === 'string') return null;
  return res;
}

async function copyToClipboard(text: string, label: string): Promise<boolean> {
  const clean = text.trim();
  if (!clean) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(clean);
      showToast(`已复制${label}：${clean.length > 60 ? `${clean.slice(0, 60)}…` : clean}`);
      return true;
    }
  } catch {
    // fallback below
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = clean;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    if (ok) {
      showToast(`已复制${label}：${clean.length > 60 ? `${clean.slice(0, 60)}…` : clean}`);
      return true;
    }
  } catch {
    // fallback below
  }
  const serverRes = await callServerRaw('app_copy_text', { text: clean }, { silentError: true });
  if (serverRes && !serverRes.__error) {
    showToast(`已复制${label}：${clean.length > 60 ? `${clean.slice(0, 60)}…` : clean}`);
    return true;
  }
  showToast(`复制${label}失败，请手动复制`, true);
  return false;
}

function renderProxyToggle() {
  btnBypassProxy.classList.toggle('active', bypassProxy);
  btnBypassProxy.classList.toggle('proxy-mode', !bypassProxy);
  proxyToggleLabel.textContent = bypassProxy ? '直连' : '走代理';
  btnBypassProxy.title = bypassProxy
    ? '当前：直连模式（拉取 / 推送 / 同步自动绕过 127.0.0.1:7890 等本地代理），点击切换为走代理'
    : '当前：走代理模式（使用系统/环境代理，内网 IP 仍自动直连），点击切换为全局直连';
}

function closeBranchPopover() {
  branchPopoverOpen = false;
  branchPopover.classList.add('hidden');
  btnBranchSwitch.classList.remove('open');
  branchPopDirtyWarn.classList.add('hidden');
  pendingCheckoutBranch = null;
}

function renderBranchPopoverList() {
  const data = lastRefsData;
  if (!data || refsLoadedForRepo !== state.overview?.repoRoot) {
    branchPopList.innerHTML = '<div class="empty-hint" style="padding:14px">正在加载分支列表…</div>';
    return;
  }
  const q = branchPopSearch.value.trim().toLowerCase();
  const locals = data.localBranches.filter((b) => !q || b.name.toLowerCase().includes(q));
  const localNames = new Set(data.localBranches.map((b) => b.name));
  const remotes = data.remoteBranches.filter((rb) => {
    if (q && !rb.name.toLowerCase().includes(q)) return false;
    return !localNames.has(rb.shortName);
  });

  branchPopList.innerHTML = '';
  if (locals.length === 0 && remotes.length === 0) {
    branchPopList.innerHTML = '<div class="empty-hint" style="padding:14px">没有匹配的分支</div>';
    return;
  }

  const makeCopyBtn = (branchName: string) => {
    const cBtn = document.createElement('button');
    cBtn.className = 'btn ghost xs';
    cBtn.textContent = '复制';
    cBtn.title = `复制分支名：${branchName}`;
    cBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      void copyToClipboard(branchName, '分支名');
    });
    return cBtn;
  };

  if (locals.length > 0) {
    const g = document.createElement('div');
    g.className = 'branch-pop-group';
    g.textContent = `本地分支（${locals.length}）`;
    branchPopList.appendChild(g);

    for (const b of locals) {
      const row = document.createElement('div');
      row.className = `branch-pop-item ${b.current ? 'current' : ''}`;
      const badges = [
        b.current ? '<span class="ref-badge ref-head">当前</span>' : '',
        !b.current && b.merged ? '<span class="merged-badge">已合</span>' : '',
        buildBranchSyncBadgesHtml(b),
      ].join('');
      row.innerHTML = `<div class="branch-pop-item-main">${badges}<span class="branch-pop-name truncate" title="${escapeHtml(
        b.name,
      )}">${escapeHtml(b.name)}</span><span class="branch-pop-sub">${escapeHtml(b.relativeDate)}</span></div>`;
      const acts = document.createElement('div');
      acts.className = 'btn-row compact';
      acts.appendChild(makeCopyBtn(b.name));
      if (!b.current) {
        const sw = document.createElement('button');
        sw.className = 'btn secondary xs';
        sw.textContent = '切换';
        sw.addEventListener('click', (e) => {
          e.stopPropagation();
          void checkoutBranchFromPopover(b.name);
        });
        acts.appendChild(sw);
      }
      row.appendChild(acts);
      row.addEventListener('click', () => {
        if (b.current) {
          void copyToClipboard(b.name, '分支名');
          return;
        }
        void checkoutBranchFromPopover(b.name);
      });
      branchPopList.appendChild(row);
    }
  }

  if (remotes.length > 0) {
    const g = document.createElement('div');
    g.className = 'branch-pop-group';
    g.textContent = `远程分支（${remotes.length}）`;
    branchPopList.appendChild(g);

    const visibleRemotes = q ? remotes.slice(0, 80) : remotes.slice(0, 50);
    for (const rb of visibleRemotes) {
      const row = document.createElement('div');
      row.className = 'branch-pop-item';
      row.innerHTML = `<div class="branch-pop-item-main"><span class="ref-badge ref-remote">远程</span><span class="branch-pop-name truncate" title="${escapeHtml(
        rb.name,
      )}">${escapeHtml(rb.name)}</span><span class="branch-pop-sub">${escapeHtml(rb.relativeDate)}</span></div>`;
      const acts = document.createElement('div');
      acts.className = 'btn-row compact';
      acts.appendChild(makeCopyBtn(rb.shortName));
      const sw = document.createElement('button');
      sw.className = 'btn ghost xs';
      sw.textContent = '检出';
      sw.addEventListener('click', (e) => {
        e.stopPropagation();
        void checkoutBranchFromPopover(rb.name);
      });
      acts.appendChild(sw);
      row.appendChild(acts);
      row.addEventListener('click', () => void checkoutBranchFromPopover(rb.name));
      branchPopList.appendChild(row);
    }
    if (remotes.length > visibleRemotes.length) {
      const more = document.createElement('div');
      more.className = 'muted-label';
      more.style.padding = '4px 8px';
      more.textContent = `还有 ${remotes.length - visibleRemotes.length} 个远程分支，请输入关键词精准过滤`;
      branchPopList.appendChild(more);
    }
  }
}

async function openBranchPopover() {
  const root = state.overview?.repoRoot;
  if (!root) return;
  branchPopoverOpen = true;
  branchPopover.classList.remove('hidden');
  btnBranchSwitch.classList.add('open');
  const rect = branchControl.getBoundingClientRect();
  const popWidth = Math.min(360, Math.max(250, window.innerWidth - 20));
  branchPopover.style.width = `${popWidth}px`;
  if (rect.left + popWidth > window.innerWidth - 10) {
    const shift = Math.max(-rect.left + 10, window.innerWidth - 10 - rect.left - popWidth);
    branchPopover.style.left = `${shift}px`;
  } else {
    branchPopover.style.left = '0px';
  }
  branchPopDirtyWarn.classList.add('hidden');
  pendingCheckoutBranch = null;
  branchPopSearch.value = '';
  renderBranchPopoverList();
  window.setTimeout(() => branchPopSearch.focus(), 10);

  // Instant open when fresh refs are already cached; silently refresh if stale (>15s)
  const isFresh = refsLoadedForRepo === root && Boolean(lastRefsData) && Date.now() - refsLoadedAt < 15000;
  if (!isFresh) {
    const data = await ensureRefsLoaded(root, { force: true });
    if (data && state.overview?.repoRoot === root && branchPopoverOpen) {
      renderBranchPopoverList();
    }
  }
}

async function checkoutBranchFromPopover(target: string, forceStash = false) {
  const root = state.overview?.repoRoot;
  if (!root) return;
  const action = forceStash || chkAutoStashSwitch.checked ? 'stash_checkout' : 'checkout';
  showToast(action === 'stash_checkout' ? `正在贮藏改动并切换到 ${target}…` : `正在切换到分支 ${target}…`);
  const res = await callServerRaw('app_git_action', { repoPath: root, action, target, bypassProxy });
  if (!res || typeof res.__error === 'string') {
    const errText = typeof res?.__error === 'string' ? res.__error : '';
    if (action === 'checkout' && /未提交改动|覆盖|贮藏/.test(errText)) {
      pendingCheckoutBranch = target;
      branchPopDirtyText.textContent = `工作区有改动，无法直接切到 ${target}`;
      branchPopDirtyWarn.classList.remove('hidden');
    }
    return;
  }
  if (res.overview !== undefined) renderOverview(res as unknown as InitialSnapshot);
  if (res.refs) renderRefs(res.refs as RefsPayload);
  graphLoadedForRepo = '';
  treeLoadedForRepo = '';
  dirEntriesCache.clear();
  if (activeTab === 'graph') void loadCommitGraph(false);
  if (activeTab === 'tree') void loadProjectTree();
  closeBranchPopover();
}

// ============================================================
// 仓库概览与静默聚焦刷新
// ============================================================
let remoteSyncInFlightRepo = '';

function formatSyncTimeAgo(tsMs?: number): string {
  if (!tsMs || tsMs <= 0) return '尚未同步远端';
  const diffSec = Math.max(0, Math.floor((Date.now() - tsMs) / 1000));
  if (diffSec < 15) return '刚刚';
  if (diffSec < 60) return `${diffSec} 秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay} 天前`;
}

function buildBranchSyncBadgesHtml(b: LocalBranchItem): string {
  const parts: string[] = [];
  if (b.upstreamGone) {
    parts.push('<span class="branch-sync-badge gone" title="对应远端分支已被删除">远端已删</span>');
  } else if (b.unpublished) {
    parts.push('<span class="branch-sync-badge unpublished" title="仅本地存在，尚未推送到远端">未发布</span>');
  }
  if (b.ahead && b.ahead > 0) {
    parts.push(`<span class="branch-sync-badge ahead" title="领先远端 ${b.ahead} 个提交（待推送）">↑${b.ahead}</span>`);
  }
  if (b.behind && b.behind > 0) {
    parts.push(`<span class="branch-sync-badge behind" title="落后远端 ${b.behind} 个提交（待拉取）">↓${b.behind}</span>`);
  }
  return parts.join('');
}

function overviewSignature(ov: RepoOverview | null): string {
  if (!ov) return 'null';
  const ch = ov.changes.map((c) => `${c.path}:${c.indexStatus}${c.worktreeStatus}`).join('\n');
  return `${ov.repoRoot}|${ov.branch}|${ov.upstream}|${ov.upstreamStatus || ''}|${ov.ahead}|${ov.behind}|${ov.mergeState || 'none'}|${ch}`;
}

function renderSyncControls(ov: RepoOverview) {
  const status: UpstreamStatus =
    ov.upstreamStatus || (ov.upstream ? 'tracked' : ov.remoteUrl ? 'unpublished' : 'no-remote');
  const isSyncing = remoteSyncInFlightRepo === ov.repoRoot;
  const syncAgeText = formatSyncTimeAgo(ov.lastFetchedAt);
  const errNote = ov.syncError ? `\n上次后台检查失败：${ov.syncError}` : '';
  const refLabel = ov.upstream
    ? ov.upstreamExplicit === false
      ? `同名远端 ${ov.upstream}（未绑定上游）`
      : ov.upstream
    : '';

  syncPill.className = 'pill sync';
  if (isSyncing) syncPill.classList.add('is-syncing');

  if (status === 'no-remote') {
    syncPill.textContent = '无远端';
    syncPill.classList.add('is-muted');
    syncPill.title = '当前仓库未配置远程仓库（origin）';
  } else if (status === 'detached') {
    syncPill.textContent = '游离 HEAD';
    syncPill.classList.add('is-muted');
    syncPill.title = '当前处于游离提交状态，未指向本地分支';
  } else if (status === 'unborn') {
    syncPill.textContent = '尚未提交';
    syncPill.classList.add('is-muted');
    syncPill.title = '当前分支还没有任何提交记录';
  } else if (status === 'gone') {
    syncPill.textContent = ov.ahead > 0 ? `远端已删 · ↑${ov.ahead}` : '远端已删';
    syncPill.classList.add('is-gone');
    syncPill.title = `跟踪的远端分支（${ov.upstream || 'origin'}）已被删除${
      ov.ahead > 0 ? `，本地还有 ${ov.ahead} 个未推送提交` : ''
    }\n上次检查：${syncAgeText}${errNote}\n点击重新检查远端状态`;
  } else if (status === 'unpublished') {
    syncPill.textContent = ov.ahead > 0 ? `未发布 · ↑${ov.ahead}` : '仅本地分支';
    syncPill.classList.add('is-unpublished');
    syncPill.title =
      ov.ahead > 0
        ? `当前分支尚未推送到远端，本地有 ${ov.ahead} 个提交未推送（点击「推送」即可发布）\n上次检查：${syncAgeText}${errNote}\n点击重新检查远端状态`
        : `当前分支尚未推送到远端（点击「推送」即可发布）\n上次检查：${syncAgeText}${errNote}\n点击重新检查远端状态`;
  } else if (ov.ahead > 0 && ov.behind > 0) {
    syncPill.textContent = `↑${ov.ahead} · ↓${ov.behind}`;
    syncPill.classList.add('is-diverged');
    syncPill.title = `对比 ${refLabel}：待推送 ${ov.ahead} 个提交，落后远端 ${ov.behind} 个提交\n上次检查：${syncAgeText}${errNote}\n点击立即检查远端更新`;
  } else if (ov.ahead > 0) {
    syncPill.textContent = `↑${ov.ahead} 待推送`;
    syncPill.classList.add('is-ahead');
    syncPill.title = `对比 ${refLabel}：本地有 ${ov.ahead} 个提交尚未推送到远端\n上次检查：${syncAgeText}${errNote}\n点击立即检查远端更新`;
  } else if (ov.behind > 0) {
    syncPill.textContent = `↓${ov.behind} 落后`;
    syncPill.classList.add('is-behind');
    syncPill.title = `对比 ${refLabel}：落后远端 ${ov.behind} 个提交，建议先拉取最新代码\n上次检查：${syncAgeText}${errNote}\n点击立即检查远端更新`;
  } else {
    syncPill.textContent = isSyncing ? '检查远端…' : '✓ 已同步';
    syncPill.classList.add('is-synced');
    syncPill.title = `与 ${refLabel || '远端'} 保持同步\n上次检查：${syncAgeText}${errNote}\n点击立即检查远端更新`;
  }
  syncPill.classList.remove('hidden');

  // Update Pull / Push button count badges (stay visible even in narrow sidebar)
  if (ov.behind > 0) {
    pullBadge.textContent = `↓${ov.behind}`;
    pullBadge.classList.remove('hidden');
    btnPull.classList.add('has-pending-pull');
    btnPull.title = `落后远端 ${ov.behind} 个提交，点击拉取最新代码`;
  } else {
    pullBadge.textContent = '';
    pullBadge.classList.add('hidden');
    btnPull.classList.remove('has-pending-pull');
    btnPull.title = '从远程拉取最新代码';
  }

  if (ov.ahead > 0) {
    pushBadge.textContent = `↑${ov.ahead}`;
    pushBadge.classList.remove('hidden');
    btnPush.classList.add('has-pending-push');
    btnPush.title =
      status === 'unpublished'
        ? `当前分支尚未发布，有 ${ov.ahead} 个提交待推送，点击推送到远端`
        : `有 ${ov.ahead} 个本地提交尚未推送，点击推送到远端`;
  } else if (status === 'unpublished') {
    pushBadge.textContent = '新';
    pushBadge.classList.remove('hidden');
    btnPush.classList.add('has-pending-push');
    btnPush.title = '当前为仅本地分支，点击发布并推送到远端';
  } else {
    pushBadge.textContent = '';
    pushBadge.classList.add('hidden');
    btnPush.classList.remove('has-pending-push');
    btnPush.title = '推送当前分支到远程';
  }
}

async function syncRemoteStatus(repoRoot: string, opts?: { force?: boolean; notify?: boolean }) {
  if (!repoRoot) return;
  if (remoteSyncInFlightRepo === repoRoot && !opts?.force) return;
  const currentOv = state.overview;
  if (currentOv && currentOv.repoRoot === repoRoot && currentOv.upstreamStatus === 'no-remote') {
    if (opts?.notify) showToast('当前仓库未配置远程仓库', true);
    return;
  }
  if (
    !opts?.force &&
    currentOv &&
    currentOv.repoRoot === repoRoot &&
    currentOv.lastFetchedAt &&
    Date.now() - currentOv.lastFetchedAt < 55_000
  ) {
    return;
  }

  const reqId = repoSwitchReqSeq;
  remoteSyncInFlightRepo = repoRoot;
  if (state.overview && state.overview.repoRoot === repoRoot) {
    renderSyncControls(state.overview);
  }

  try {
    const res = await callServerRaw(
      'app_sync_remote_status',
      { repoPath: repoRoot, force: Boolean(opts?.force), bypassProxy },
      { silentError: !opts?.notify },
    );
    if (reqId !== repoSwitchReqSeq || state.overview?.repoRoot !== repoRoot) return;
    if (res && !res.__error && res.overview) {
      const prevOv = state.overview;
      const nextOv = res.overview as unknown as RepoOverview;
      const syncChanged =
        !prevOv ||
        prevOv.ahead !== nextOv.ahead ||
        prevOv.behind !== nextOv.behind ||
        prevOv.upstream !== nextOv.upstream ||
        prevOv.upstreamStatus !== nextOv.upstreamStatus;
      renderOverview(res as unknown as InitialSnapshot, { silent: true, skipAutoSync: true });
      if (syncChanged || res.fetched) {
        refsLoadedForRepo = '';
        if (branchPopoverOpen) void loadRefs();
        if (activeTab === 'refs') void loadRefs();
        if (syncChanged && activeTab === 'graph') {
          graphLoadedForRepo = '';
          void loadCommitGraph(false);
        }
      }
      if (opts?.notify) {
        const errMsg = typeof res.syncError === 'string' ? res.syncError : '';
        if (errMsg) {
          showToast(`远端检查失败：${errMsg}`, true);
        } else if (nextOv.ahead > 0 || nextOv.behind > 0) {
          const parts: string[] = [];
          if (nextOv.ahead > 0) parts.push(`待推送 ${nextOv.ahead}`);
          if (nextOv.behind > 0) parts.push(`落后远端 ${nextOv.behind}`);
          showToast(`远端状态已更新：${parts.join(' · ')}`);
        } else if (nextOv.upstreamStatus === 'unpublished') {
          showToast('远端状态已更新：当前为未发布本地分支');
        } else {
          showToast('远端状态已更新：当前分支与远端一致');
        }
      }
    }
  } finally {
    if (remoteSyncInFlightRepo === repoRoot) {
      remoteSyncInFlightRepo = '';
      if (state.overview && state.overview.repoRoot === repoRoot) {
        renderSyncControls(state.overview);
      }
    }
  }
}

function updateTopbarAndMergeBanner(ov: RepoOverview) {
  branchNameText.textContent = ov.branch;
  btnBranchSwitch.title = `当前分支：${ov.branch}${ov.upstream ? `（对比 ${ov.upstream}）` : ''} — 点击切换或新建分支`;
  btnCopyBranch.title = `复制当前分支名：${ov.branch}`;
  branchControl.classList.remove('hidden');

  renderSyncControls(ov);
  changesBadge.textContent = String(ov.changes.length);
  changesBadge.classList.toggle('zero', ov.changes.length === 0);
  const hasAnyChanges = ov.changes.length > 0;
  const hasStagedForAi = ov.changes.some((c) => !c.conflicted && c.staged);
  btnAiGenCommitMsg.classList.toggle('hidden', !hasAnyChanges);
  btnAiGenCommitMsg.title = hasStagedForAi
    ? '分析已暂存改动并自动跟随本仓库最近提交风格，一键生成并回填提交说明'
    : '分析工作区全部改动并自动跟随本仓库最近提交风格，一键生成并回填提交说明';
  btnAiCommit.classList.toggle('hidden', !(canSendMessage && hasAnyChanges));

  const ms = ov.mergeState || 'none';
  if (ms !== 'none') {
    const labels: Record<string, string> = {
      merge: '正在进行分支合并 (Merge)，请解决下方冲突文件后提交，或放弃合并',
      'cherry-pick': '正在进行 Cherry-pick，请解决冲突后提交，或放弃本次拣选',
      revert: '正在进行 Revert 撤销提交，请解决冲突后提交，或放弃本次操作',
      rebase: '当前仓库正处于 Rebase 变基状态，请谨慎操作或放弃变基',
    };
    mergeStateText.textContent = `⚡ ${labels[ms] || '存在进行中的合并操作'}`;
    btnAbortConflict.textContent = abortConflictConfirm ? '确认放弃操作?' : '放弃当前操作';
    mergeStateBar.classList.remove('hidden');
  } else {
    abortConflictConfirm = false;
    mergeStateBar.classList.add('hidden');
  }
}

function renderOverview(snap: InitialSnapshot, opts?: { silent?: boolean; skipAutoSync?: boolean }) {
  const prevSig = overviewSignature(state.overview);
  state = snap;

  if (!opts?.silent) {
    repoSelect.innerHTML = '';
    if (snap.repos.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '未检测到代码仓库';
      repoSelect.appendChild(opt);
    } else {
      for (const r of snap.repos) {
        const opt = document.createElement('option');
        opt.value = r;
        const parts = r.split('/');
        opt.textContent = parts[parts.length - 1] || r;
        opt.title = r;
        if (snap.overview && r === snap.overview.repoRoot) opt.selected = true;
        repoSelect.appendChild(opt);
      }
    }
  }

  if (typeof snap.bypassProxy === 'boolean') {
    bypassProxy = snap.bypassProxy;
  }
  renderProxyToggle();

  const ov = snap.overview;
  if (!ov) {
    branchControl.classList.add('hidden');
    closeBranchPopover();
    syncPill.classList.add('hidden');
    pullBadge.classList.add('hidden');
    pushBadge.classList.add('hidden');
    btnPull.classList.remove('has-pending-pull');
    btnPush.classList.remove('has-pending-push');
    mergeStateBar.classList.add('hidden');
    changesBadge.textContent = '0';
    changesBadge.classList.add('zero');
    btnAiGenCommitMsg.classList.add('hidden');
    btnAiCommit.classList.add('hidden');
    return;
  }

  updateTopbarAndMergeBanner(ov);

  const nextSig = overviewSignature(ov);
  if (!opts?.silent || prevSig !== nextSig) {
    const prevScroll = changesList.scrollTop;
    renderChangesList(ov.changes, { preserveDiff: Boolean(opts?.silent) });
    if (opts?.silent) {
      changesList.scrollTop = prevScroll;
      refsLoadedForRepo = '';
      dirEntriesCache.clear();
    }
  }

  if (snap.notice && !opts?.silent) showToast(snap.notice, Boolean(snap.partialError));

  if (!opts?.skipAutoSync && ov.upstreamStatus !== 'no-remote') {
    void syncRemoteStatus(ov.repoRoot, { force: false });
  }
}

async function silentRefreshOverview() {
  if (silentRefreshInFlight || !state.overview) return;
  const now = Date.now();
  if (now - lastSilentRefreshAt < 800) return;
  lastSilentRefreshAt = now;
  silentRefreshInFlight = true;
  const targetRepo = state.overview.repoRoot;
  const reqId = repoSwitchReqSeq;
  try {
    const res = await callServerRaw('app_get_overview', { repoPath: targetRepo }, { silentError: true });
    if (reqId !== repoSwitchReqSeq) return;
    if (res && !res.__error && res.overview) {
      renderOverview(res as unknown as InitialSnapshot, { silent: true });
    }
  } finally {
    silentRefreshInFlight = false;
  }
}

// ============================================================
// 工作区变更 + Hunk 级控制 + 冲突拆弹器 + 提交前质检
// ============================================================
function renderChangesList(changes: GitFileChange[], opts?: { preserveDiff?: boolean }) {
  changesList.innerHTML = '';
  const hasAnyStaged = changes.some((c) => !c.conflicted && c.staged);
  btnCommitStaged.classList.toggle('hidden', !hasAnyStaged);
  btnUnstageAll.classList.toggle('hidden', !hasAnyStaged);

  if (changes.length === 0) {
    changesList.innerHTML = '<div class="empty-hint">工作区很干净，暂无未提交改动</div>';
    if (!opts?.preserveDiff) {
      lastWorkingDiffState = null;
      workingDiffTitle.textContent = '工作区暂无变更';
      workingDiffView.className = 'diff-view empty';
      workingDiffView.textContent = '当前没有任何未提交修改';
      btnOpenWorkingFile.classList.add('hidden');
      btnBlameWorkingFile.classList.add('hidden');
      btnToggleConflictMode.classList.add('hidden');
      codeFind.refreshForContainer(workingDiffView, { autoScroll: false });
    }
    return;
  }

  const conflicted = changes.filter((c) => c.conflicted);
  const staged = changes.filter((c) => !c.conflicted && c.staged);
  const unstaged = changes.filter((c) => !c.conflicted && (c.unstaged || c.untracked));

  const appendGroup = (title: string, list: GitFileChange[], groupKind: 'conflict' | 'staged' | 'unstaged') => {
    if (list.length === 0) return;
    const isConflictGroup = groupKind === 'conflict';
    const isStagedGroup = groupKind === 'staged';
    const h = document.createElement('div');
    h.className = `group-label ${isConflictGroup ? 'conflict' : ''}`;
    h.textContent = `${title}（${list.length}）`;
    changesList.appendChild(h);

    for (const ch of list) {
      const isSelectedRow =
        selectedWorkingFile === ch.path &&
        (isConflictGroup ? ch.conflicted : selectedWorkingStaged === isStagedGroup);
      const row = document.createElement('div');
      row.className = `row-item ${isSelectedRow ? 'selected' : ''}`;
      row.dataset.filePath = ch.path;
      row.dataset.groupKind = groupKind;
      const main = document.createElement('div');
      main.className = 'row-main';
      const top = document.createElement('div');
      top.className = 'row-top';

      const rawCode = isConflictGroup
        ? 'U'
        : isStagedGroup
          ? ch.indexStatus
          : ch.untracked
            ? '?'
            : ch.worktreeStatus;
      const st = statusMeta(rawCode);
      const badge = document.createElement('span');
      badge.className = `st-badge st-${st.cls}`;
      badge.textContent = st.short;
      badge.title = st.label;

      const fileName = ch.path.split('/').pop() || ch.path;
      const dirPart = ch.path.includes('/') ? ch.path.slice(0, ch.path.lastIndexOf('/')) : '';

      const label = document.createElement('span');
      label.className = 'truncate';
      label.textContent = fileName;
      label.title = ch.path;
      top.append(badge, label);

      const sub = document.createElement('div');
      sub.className = 'row-sub truncate';
      const partialNote = ch.staged && ch.unstaged ? '（部分暂存）' : '';
      sub.textContent = isConflictGroup
        ? `合并冲突（点击拆弹） · ${dirPart || '根目录'}`
        : `${st.label}${partialNote} · ${dirPart || '根目录'}`;
      main.append(top, sub);

      const actions = document.createElement('div');
      actions.className = 'btn-row compact';

      const stageBtn = document.createElement('button');
      stageBtn.className = 'btn ghost xs';
      stageBtn.textContent = isStagedGroup ? '取消暂存' : isConflictGroup ? '标为已解' : '暂存';
      stageBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        void runGitAction(isStagedGroup ? 'unstage' : 'stage', ch.path);
      });

      actions.appendChild(stageBtn);
      if (!isStagedGroup) {
        const discardBtn = document.createElement('button');
        discardBtn.className = 'btn danger xs';
        discardBtn.textContent = discardConfirmTarget === ch.path ? '确认放弃?' : '放弃';
        discardBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          if (discardConfirmTarget !== ch.path) {
            discardConfirmTarget = ch.path;
            renderChangesList(changes, { preserveDiff: true });
            window.setTimeout(() => {
              if (discardConfirmTarget === ch.path) {
                discardConfirmTarget = null;
                renderChangesList(state.overview?.changes || [], { preserveDiff: true });
              }
            }, 4000);
            return;
          }
          discardConfirmTarget = null;
          void runGitAction('discard_file', ch.path);
        });
        actions.appendChild(discardBtn);
      }

      row.append(main, actions);
      row.addEventListener('click', () => {
        selectedWorkingFile = ch.path;
        selectedWorkingStaged = isStagedGroup;
        workingConflictRawMode = false;
        changesList.querySelectorAll('.row-item.selected').forEach((n) => n.classList.remove('selected'));
        row.classList.add('selected');
        if (isConflictGroup) {
          void loadConflictResolver(ch.path);
        } else {
          void loadWorkingDiff(ch.path, isStagedGroup);
        }
      });
      changesList.appendChild(row);
    }
  };

  appendGroup('未解决的合并冲突', conflicted, 'conflict');
  appendGroup('已暂存变更', staged, 'staged');
  appendGroup('未暂存变更', unstaged, 'unstaged');
}

function renderWorkingDiffView() {
  if (!lastWorkingDiffState) return;
  const st = lastWorkingDiffState;
  const canHunk = !st.untracked;
  renderDiffInto(workingDiffView, st.diff, {
    staged: st.staged,
    canHunkAct: canHunk,
    confirmDiscardKey: discardHunkConfirmKey,
    onRequestConfirmDiscard: (key) => {
      discardHunkConfirmKey = key;
      renderWorkingDiffView();
      if (key) {
        window.setTimeout(() => {
          if (discardHunkConfirmKey === key) {
            discardHunkConfirmKey = null;
            if (lastWorkingDiffState?.filePath === st.filePath) renderWorkingDiffView();
          }
        }, 4000);
      }
    },
    onStageHunk: (hunkIndex, header) => {
      void runHunkAction('stage_hunk', st.filePath, hunkIndex, header, st.staged);
    },
    onUnstageHunk: (hunkIndex, header) => {
      void runHunkAction('unstage_hunk', st.filePath, hunkIndex, header, st.staged);
    },
    onDiscardHunk: (hunkIndex, header) => {
      void runHunkAction('discard_hunk', st.filePath, hunkIndex, header, st.staged);
    },
  });
}

async function runHunkAction(action: string, filePath: string, hunkIndex: number, hunkHeader: string, wasStaged: boolean) {
  const root = state.overview?.repoRoot;
  if (!root) return;
  const res = await callServer('app_git_action', {
    repoPath: root,
    action,
    target: filePath,
    hunkIndex,
    hunkHeader,
  });
  if (!res) return;
  if (res.overview !== undefined) renderOverview(res as unknown as InitialSnapshot);
  const stillHasFile = (state.overview?.changes || []).find((c) => c.path === filePath);
  if (stillHasFile) {
    const nextStaged = wasStaged
      ? stillHasFile.staged
      : !stillHasFile.unstaged && stillHasFile.staged;
    selectedWorkingStaged = nextStaged;
    renderChangesList(state.overview?.changes || [], { preserveDiff: true });
    await loadWorkingDiff(filePath, nextStaged);
  } else {
    lastWorkingDiffState = null;
    workingDiffView.className = 'diff-view empty';
    workingDiffView.textContent = '该文件当前状态已无此变更块';
  }
}

async function loadWorkingDiff(filePath: string, staged: boolean) {
  const root = state.overview?.repoRoot;
  if (!root) return;
  const reqId = ++workingDiffReqSeq;
  workingDiffControls.classList.remove('hidden');
  btnToggleConflictMode.classList.add('hidden');
  workingDiffTitle.textContent = `${filePath}${staged ? '（已暂存）' : '（未暂存）'}`;
  btnOpenWorkingFile.classList.remove('hidden');
  btnBlameWorkingFile.classList.remove('hidden');
  workingDiffView.className = 'diff-view empty';
  workingDiffView.textContent = '正在加载代码差异…';

  const data = await callServer('app_get_working_diff', { repoPath: root, filePath, staged });
  if (reqId !== workingDiffReqSeq || state.overview?.repoRoot !== root) return;
  if (data && typeof data.diff === 'string') {
    lastWorkingDiffState = {
      filePath,
      staged,
      untracked: Boolean(data.untracked),
      diff: data.diff,
    };
    renderWorkingDiffView();
  }
}

async function loadConflictResolver(filePath: string) {
  const root = state.overview?.repoRoot;
  if (!root) return;
  const reqId = ++workingDiffReqSeq;
  workingDiffTitle.textContent = `⚡ 合并冲突拆弹器 · ${filePath}`;
  workingDiffControls.classList.add('hidden');
  btnToggleConflictMode.textContent = '查看原始差异';
  btnToggleConflictMode.classList.remove('hidden');
  btnOpenWorkingFile.classList.remove('hidden');
  btnBlameWorkingFile.classList.remove('hidden');
  workingDiffView.className = 'diff-view empty';
  workingDiffView.textContent = '正在解析文件中的冲突块…';

  const data = (await callServer('app_get_conflicts', { repoPath: root, filePath })) as ConflictsPayload | null;
  if (!data || reqId !== workingDiffReqSeq || state.overview?.repoRoot !== root) return;
  renderConflictResolver(data);
}

function renderConflictResolver(data: ConflictsPayload) {
  workingDiffView.className = 'diff-view';
  workingDiffView.innerHTML = '';

  const wrap = document.createElement('div');
  wrap.className = 'conflict-wrap';

  const toolbar = document.createElement('div');
  toolbar.className = 'conflict-toolbar';

  const leftInfo = document.createElement('span');
  leftInfo.style.fontWeight = '600';
  leftInfo.textContent =
    data.blocks.length > 0
      ? `检测到 ${data.blocks.length} 处代码冲突（${data.xy || 'UU'}）`
      : data.isBinary
        ? `二进制文件冲突（${data.xy || 'UU'}）`
        : !data.exists
          ? `文件删除/修改冲突（${data.xy || 'DU'}）`
          : `未检测到 <<< 冲突标记（${data.xy || 'UU'}）`;

  const rightBtns = document.createElement('div');
  rightBtns.className = 'btn-row compact';

  if (data.blocks.length > 0) {
    const btnAllOurs = document.createElement('button');
    btnAllOurs.className = 'btn secondary xs';
    btnAllOurs.textContent = '全部采用当前 (Ours)';
    btnAllOurs.addEventListener('click', () => void resolveConflictAction(data.filePath, -1, 'ours'));

    const btnAllTheirs = document.createElement('button');
    btnAllTheirs.className = 'btn secondary xs';
    btnAllTheirs.textContent = '全部采用传入 (Theirs)';
    btnAllTheirs.addEventListener('click', () => void resolveConflictAction(data.filePath, -1, 'theirs'));

    rightBtns.append(btnAllOurs, btnAllTheirs);

    if (canSendMessage) {
      const btnAiMerge = document.createElement('button');
      btnAiMerge.className = 'btn ai xs';
      btnAiMerge.textContent = '✦ 让 AI 结合上下文智能合并冲突';
      btnAiMerge.addEventListener('click', async () => {
        const root = state.overview?.repoRoot;
        if (!root) return;
        const linesDesc = data.blocks
          .map((b) => `冲突 #${b.index + 1}：第 ${b.startLine}–${b.endLine} 行（${b.oursLabel} vs ${b.theirsLabel}）`)
          .join('\n');
        await sendToHostChat(
          `请结合仓库 ${root} 的上下文，帮我智能合并文件 \`${data.filePath}\` 中的以下合并冲突：\n${linesDesc}\n请分析双方意图并直接给出合并方案或修改该文件。`,
          '已将冲突文件及行号发送给 AI 智能合并',
        );
      });
      rightBtns.appendChild(btnAiMerge);
    }
  } else {
    const btnWholeOurs = document.createElement('button');
    btnWholeOurs.className = 'btn secondary xs';
    btnWholeOurs.textContent = '采用当前分支版本 (--ours)';
    btnWholeOurs.addEventListener('click', () => void resolveWholeFileConflict(data.filePath, 'ours'));

    const btnWholeTheirs = document.createElement('button');
    btnWholeTheirs.className = 'btn secondary xs';
    btnWholeTheirs.textContent = '采用传入分支版本 (--theirs)';
    btnWholeTheirs.addEventListener('click', () => void resolveWholeFileConflict(data.filePath, 'theirs'));

    const btnMarkResolved = document.createElement('button');
    btnMarkResolved.className = 'btn primary xs';
    btnMarkResolved.textContent = '标记为已解决 (git add)';
    btnMarkResolved.addEventListener('click', () => void runGitAction('stage', data.filePath));

    rightBtns.append(btnWholeOurs, btnWholeTheirs, btnMarkResolved);
  }

  toolbar.append(leftInfo, rightBtns);
  wrap.appendChild(toolbar);

  for (const blk of data.blocks) {
    const card = document.createElement('div');
    card.className = 'conflict-card';

    const head = document.createElement('div');
    head.className = 'conflict-card-head';
    head.innerHTML = `<span style="font-weight:600">冲突 #${blk.index + 1} <span class="muted-label">（第 ${blk.startLine}–${blk.endLine} 行）</span></span>`;

    const acts = document.createElement('div');
    acts.className = 'btn-row compact';

    const bOurs = document.createElement('button');
    bOurs.className = 'btn secondary xs';
    bOurs.textContent = '采用当前 (Ours)';
    bOurs.addEventListener('click', () => void resolveConflictAction(data.filePath, blk.index, 'ours'));

    const bTheirs = document.createElement('button');
    bTheirs.className = 'btn secondary xs';
    bTheirs.textContent = '采用传入 (Theirs)';
    bTheirs.addEventListener('click', () => void resolveConflictAction(data.filePath, blk.index, 'theirs'));

    const bBoth = document.createElement('button');
    bBoth.className = 'btn ghost xs';
    bBoth.textContent = '保留双方';
    bBoth.addEventListener('click', () => void resolveConflictAction(data.filePath, blk.index, 'both'));

    acts.append(bOurs, bTheirs, bBoth);
    head.appendChild(acts);
    card.appendChild(head);

    if (blk.contextBefore.length > 0) {
      const ctxTop = document.createElement('div');
      ctxTop.className = 'conflict-ctx';
      ctxTop.textContent = blk.contextBefore.join('\n');
      card.appendChild(ctxTop);
    }

    const grid = document.createElement('div');
    grid.className = 'conflict-grid';

    const oursBox = document.createElement('div');
    oursBox.className = 'conflict-side ours';
    oursBox.innerHTML = `<div class="conflict-side-label">当前 (Ours): ${escapeHtml(blk.oursLabel)}</div>`;
    const oursPre = document.createElement('pre');
    oursPre.className = 'conflict-code';
    oursPre.textContent = blk.oursLines.length > 0 ? blk.oursLines.join('\n') : '（空内容）';
    oursBox.appendChild(oursPre);

    const theirsBox = document.createElement('div');
    theirsBox.className = 'conflict-side theirs';
    theirsBox.innerHTML = `<div class="conflict-side-label">传入 (Theirs): ${escapeHtml(blk.theirsLabel)}</div>`;
    const theirsPre = document.createElement('pre');
    theirsPre.className = 'conflict-code';
    theirsPre.textContent = blk.theirsLines.length > 0 ? blk.theirsLines.join('\n') : '（空内容）';
    theirsBox.appendChild(theirsPre);

    grid.append(oursBox, theirsBox);
    card.appendChild(grid);

    if (blk.contextAfter.length > 0) {
      const ctxBot = document.createElement('div');
      ctxBot.className = 'conflict-ctx';
      ctxBot.textContent = blk.contextAfter.join('\n');
      card.appendChild(ctxBot);
    }

    wrap.appendChild(card);
  }

  workingDiffView.appendChild(wrap);
  codeFind.refreshForContainer(workingDiffView, { autoScroll: false });
}

async function resolveConflictAction(filePath: string, blockIndex: number, resolution: 'ours' | 'theirs' | 'both') {
  const root = state.overview?.repoRoot;
  if (!root) return;
  const res = await callServer('app_resolve_conflict', {
    repoPath: root,
    filePath,
    blockIndex,
    resolution,
    stageIfResolved: true,
  });
  if (!res) return;
  if (res.overview !== undefined) renderOverview(res as unknown as InitialSnapshot);
  const conflicts = res.conflicts as ConflictsPayload | undefined;
  if (conflicts && conflicts.blocks.length > 0) {
    renderConflictResolver(conflicts);
  } else {
    void loadWorkingDiff(filePath, Boolean(res.staged));
  }
}

async function resolveWholeFileConflict(filePath: string, side: 'ours' | 'theirs') {
  const root = state.overview?.repoRoot;
  if (!root) return;
  const res = await callServer('app_resolve_conflict', {
    repoPath: root,
    filePath,
    useWholeFile: side,
    stageIfResolved: true,
  });
  if (!res) return;
  if (res.overview !== undefined) renderOverview(res as unknown as InitialSnapshot);
  void loadWorkingDiff(filePath, true);
}

async function triggerPreCommitAndRun(action: 'commit' | 'commit_staged' | 'commit_push') {
  const root = state.overview?.repoRoot;
  if (!root) return;
  const msg = commitMsg.value.trim();
  if (!msg) {
    showToast('请先输入提交说明', true);
    commitMsg.focus();
    return;
  }

  const scope = action === 'commit_staged' ? 'staged' : 'all';
  const report = await callServer('app_pre_commit_check', { repoPath: root, scope });
  const issues = (report?.issues as PreCommitIssue[] | undefined) || [];
  if (issues.length === 0) {
    preCommitWarnBar.classList.add('hidden');
    pendingCommitAction = null;
    await runGitAction(action, undefined, msg);
    return;
  }

  pendingCommitAction = { action, message: msg };
  lastPreCommitIssues = issues;
  renderPreCommitWarnings(issues);
}

function renderPreCommitWarnings(issues: PreCommitIssue[]) {
  preCommitWarnTitle.textContent = `⚠ 提交前质检发现 ${issues.length} 处潜在风险，请确认后再提交`;
  btnPreCommitAi.classList.toggle('hidden', !canSendMessage);
  preCommitWarnList.innerHTML = '';

  for (const iss of issues) {
    const row = document.createElement('div');
    row.className = 'precommit-item';
    const main = document.createElement('div');
    main.className = 'precommit-item-main';
    const sevBadge = iss.severity === 'high' ? '<span class="st-badge st-D">高危</span>' : '<span class="st-badge st-M">提示</span>';
    main.innerHTML = `<div class="row-top">${sevBadge}<strong style="font-size:12.5px">${escapeHtml(iss.title)}</strong><span class="muted-label">${escapeHtml(iss.detail)}</span></div>${
      iss.snippet ? `<div class="precommit-snippet truncate">${escapeHtml(iss.snippet)}</div>` : ''
    }`;
    row.appendChild(main);

    if (iss.filePath) {
      const btnLoc = document.createElement('button');
      btnLoc.className = 'btn ghost xs';
      btnLoc.textContent = '定位';
      btnLoc.addEventListener('click', () => {
        const ch = (state.overview?.changes || []).find((c) => c.path === iss.filePath);
        selectedWorkingFile = iss.filePath!;
        workingConflictRawMode = false;
        renderChangesList(state.overview?.changes || [], { preserveDiff: true });
        if (ch?.conflicted) {
          void loadConflictResolver(iss.filePath!);
        } else {
          void loadWorkingDiff(iss.filePath!, Boolean(ch && ch.staged && !ch.unstaged));
        }
      });
      row.appendChild(btnLoc);
    }
    preCommitWarnList.appendChild(row);
  }

  preCommitWarnBar.classList.remove('hidden');
}

// ============================================================
// 标签 1：分支图谱、分页加载、节点操作与深度查锅
// ============================================================
function formatLocalDateYmd(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function syncGraphScopeUi() {
  const pinnedBranch = selectedGraphBranch.trim();
  if (pinnedBranch) {
    scopeAllBtn.classList.remove('active');
    scopeCurrentBtn.classList.remove('active');
    btnGraphBranchPicker.classList.add('has-value');
    graphBranchBtnText.textContent = `分支：${pinnedBranch}`;
    btnGraphBranchPicker.title = `当前仅检索分支：${pinnedBranch}（点击切换或恢复默认范围）`;
  } else {
    scopeAllBtn.classList.toggle('active', graphAllBranches);
    scopeCurrentBtn.classList.toggle('active', !graphAllBranches);
    btnGraphBranchPicker.classList.remove('has-value');
    graphBranchBtnText.textContent = '指定分支：默认范围';
    btnGraphBranchPicker.title = '按指定本地或远程分支检索（支持搜索全部远程分支）';
  }
}

function closeGraphBranchPopover() {
  graphBranchPopOpen = false;
  graphBranchPopover.classList.add('hidden');
}

function renderGraphBranchPopover() {
  const q = graphBranchPopSearch.value.trim().toLowerCase();
  const terms = q ? q.split(/\s+/).filter(Boolean) : [];
  const matches = (name: string) => terms.length === 0 || terms.every((t) => name.toLowerCase().includes(t));

  const frag = document.createDocumentFragment();

  const makeItem = (value: string, label: string, meta = '') => {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = `adv-branch-pop-item${selectedGraphBranch === value ? ' active' : ''}`;
    btn.innerHTML = `<span class="truncate">${escapeHtml(label)}</span>${
      meta ? `<span class="adv-branch-pop-meta">${escapeHtml(meta)}</span>` : ''
    }`;
    btn.addEventListener('click', () => {
      selectedGraphBranch = value;
      closeGraphBranchPopover();
      updateGraphFilterIndicator();
      void loadCommitGraph(false);
    });
    return btn;
  };

  if (!q) {
    frag.appendChild(makeItem('', '默认范围（按左侧全部分支 / 当前分支）'));
  }

  const locals = graphLocalBranchesCache.filter((b) => matches(b.name));
  if (locals.length > 0) {
    const sec = document.createElement('div');
    sec.className = 'adv-branch-pop-sec';
    sec.textContent = `本地分支 (${locals.length})`;
    frag.appendChild(sec);
    for (const b of locals) {
      frag.appendChild(makeItem(b.name, b.name, b.current ? '当前' : b.relativeDate));
    }
  }

  const remotes = graphRemoteBranchesCache.filter((b) => matches(b.name));
  if (remotes.length > 0) {
    const sec = document.createElement('div');
    sec.className = 'adv-branch-pop-sec';
    sec.textContent = `远程分支 (${remotes.length})`;
    frag.appendChild(sec);
    const maxShow = q ? 200 : 120;
    for (const rb of remotes.slice(0, maxShow)) {
      frag.appendChild(makeItem(rb.name, rb.name, rb.relativeDate));
    }
    if (remotes.length > maxShow) {
      const more = document.createElement('div');
      more.className = 'adv-branch-pop-sec';
      more.textContent = `还有 ${remotes.length - maxShow} 个远程分支，请输入关键词精准过滤`;
      frag.appendChild(more);
    }
  }

  if (locals.length === 0 && remotes.length === 0) {
    const empty = document.createElement('div');
    empty.className = 'empty-hint';
    empty.style.padding = '12px 8px';
    empty.textContent =
      graphLocalBranchesCache.length === 0 && graphRemoteBranchesCache.length === 0
        ? '正在加载分支列表…'
        : '没有匹配的分支';
    frag.appendChild(empty);
  }

  graphBranchPopList.innerHTML = '';
  graphBranchPopList.appendChild(frag);
}

function clearCommitInspector(hintText = '点击上方任意提交节点，查看改动文件与代码差异') {
  commitDetailReqSeq += 1;
  selectedCommit = null;
  lastCommitDiffText = '';
  commitInlineMode = null;
  commitDetailTitle.textContent = hintText;
  btnCopyCommitSha.classList.add('hidden');
  btnAiReviewCommit.classList.add('hidden');
  commitActionBar.classList.add('hidden');
  commitInlineForm.classList.add('hidden');
  commitMetaBar.classList.add('hidden');
  commitFileTree.innerHTML = '';
  commitDiffView.className = 'diff-view empty';
  commitDiffView.textContent = hintText;
}

function resetGraphFilters() {
  graphSearchInput.value = '';
  graphGrepInput.value = '';
  graphAuthorInput.value = '';
  graphPickaxeInput.value = '';
  graphPickaxeMode.value = 'diff';
  graphPathInput.value = '';
  selectedGraphBranch = '';
  graphDatePreset.value = '';
  graphSinceInput.value = '';
  graphUntilInput.value = '';
  graphNoMerges.checked = false;
  graphRegexMode.checked = false;
  graphCaseSensitive.checked = false;
  graphBranchPopSearch.value = '';
  closeGraphBranchPopover();
  updateGraphFilterIndicator();
}

function updateGraphFilterIndicator() {
  btnGraphSearchClear.classList.toggle('hidden', !graphSearchInput.value);
  syncGraphScopeUi();

  const chips: Array<{ label: string; clear: () => void }> = [];
  const qVal = graphSearchInput.value.trim();
  const grepVal = graphGrepInput.value.trim();
  const authorVal = graphAuthorInput.value.trim();
  const pickaxeVal = graphPickaxeInput.value.trim();
  const pathVal = graphPathInput.value.trim();
  const branchVal = selectedGraphBranch.trim();
  const sinceVal = graphSinceInput.value.trim();
  const untilVal = graphUntilInput.value.trim();

  if (qVal) {
    chips.push({ label: `快搜: ${qVal}`, clear: () => { graphSearchInput.value = ''; } });
  }
  if (branchVal) {
    chips.push({ label: `分支: ${branchVal}`, clear: () => { selectedGraphBranch = ''; } });
  }
  if (grepVal) {
    chips.push({ label: `提交信息: ${grepVal}`, clear: () => { graphGrepInput.value = ''; } });
  }
  if (authorVal) {
    chips.push({ label: `作者: ${authorVal}`, clear: () => { graphAuthorInput.value = ''; } });
  }
  if (pickaxeVal) {
    const modeTag = graphPickaxeMode.value === 'count' ? '-S' : '-G';
    chips.push({ label: `代码(${modeTag}): ${pickaxeVal}`, clear: () => { graphPickaxeInput.value = ''; } });
  }
  if (pathVal) {
    chips.push({ label: `路径: ${pathVal}`, clear: () => { graphPathInput.value = ''; } });
  }
  if (sinceVal || untilVal) {
    const rangeText = sinceVal && untilVal ? `${sinceVal} ~ ${untilVal}` : sinceVal ? `${sinceVal} 起` : `至 ${untilVal}`;
    chips.push({
      label: `时间: ${rangeText}`,
      clear: () => {
        graphSinceInput.value = '';
        graphUntilInput.value = '';
        graphDatePreset.value = '';
      },
    });
  }
  if (graphNoMerges.checked) {
    chips.push({ label: '隐藏合并提交', clear: () => { graphNoMerges.checked = false; } });
  }
  if (graphRegexMode.checked) {
    chips.push({ label: '正则模式', clear: () => { graphRegexMode.checked = false; } });
  }
  if (graphCaseSensitive.checked) {
    chips.push({ label: '区分大小写', clear: () => { graphCaseSensitive.checked = false; } });
  }

  const advCount = chips.length - (qVal ? 1 : 0);
  graphFilterCount.textContent = String(advCount);
  graphFilterCount.classList.toggle('hidden', advCount <= 0);
  graphFilterDot.classList.add('hidden');

  if (chips.length === 0) {
    graphActiveChips.classList.add('hidden');
    graphActiveChips.innerHTML = '';
    return;
  }

  graphActiveChips.classList.remove('hidden');
  graphActiveChips.innerHTML = '';
  const lbl = document.createElement('span');
  lbl.className = 'active-filter-label';
  lbl.textContent = '已生效条件：';
  graphActiveChips.appendChild(lbl);

  for (const item of chips) {
    const chip = document.createElement('span');
    chip.className = 'filter-chip';
    chip.title = item.label;
    const textSpan = document.createElement('span');
    textSpan.className = 'filter-chip-text';
    textSpan.textContent = item.label;
    const xBtn = document.createElement('button');
    xBtn.type = 'button';
    xBtn.className = 'filter-chip-x';
    xBtn.textContent = '×';
    xBtn.title = `移除「${item.label}」`;
    xBtn.addEventListener('click', () => {
      item.clear();
      updateGraphFilterIndicator();
      void loadCommitGraph(false);
    });
    chip.appendChild(textSpan);
    chip.appendChild(xBtn);
    graphActiveChips.appendChild(chip);
  }

  const clearAllBtn = document.createElement('button');
  clearAllBtn.type = 'button';
  clearAllBtn.className = 'filter-chip-clear-all';
  clearAllBtn.textContent = '全部清除';
  clearAllBtn.addEventListener('click', () => {
    resetGraphFilters();
    void loadCommitGraph(false);
  });
  graphActiveChips.appendChild(clearAllBtn);
}

function populateGraphBranchFilter(refs: RefsPayload) {
  graphLocalBranchesCache = refs.localBranches || [];
  graphRemoteBranchesCache = refs.remoteBranches || [];
  if (graphBranchPopOpen) {
    renderGraphBranchPopover();
  }

  graphAuthorDatalist.innerHTML = '';
  for (const a of refs.authors || []) {
    const opt = document.createElement('option');
    opt.value = a.name;
    opt.label = `${a.name} <${a.email}> (${a.count} 次提交)`;
    graphAuthorDatalist.appendChild(opt);
  }
}

let refsLoadedAt = 0;
let refsInFlightRepo = '';
let refsInFlightPromise: Promise<RefsPayload | null> | null = null;

async function ensureRefsLoaded(root: string, opts?: { force?: boolean }): Promise<RefsPayload | null> {
  if (!opts?.force && refsLoadedForRepo === root && lastRefsData) return lastRefsData;
  if (refsInFlightPromise && refsInFlightRepo === root) return refsInFlightPromise;
  refsInFlightRepo = root;
  const p = (callServer('app_get_refs', { repoPath: root }) as Promise<RefsPayload | null>)
    .then((data) => {
      if (data && state.overview?.repoRoot === root) {
        refsLoadedForRepo = root;
        refsLoadedAt = Date.now();
        renderRefs(data);
      }
      return data;
    })
    .finally(() => {
      if (refsInFlightPromise === p) {
        refsInFlightPromise = null;
        refsInFlightRepo = '';
      }
    });
  refsInFlightPromise = p;
  return p;
}

// ============================================================
// Commit Detail LRU Cache + In-memory Single-file Diff Slicer
// ============================================================
interface CachedCommitDetail {
  meta?: CommitMeta;
  files: Array<{ path: string; additions: number; deletions: number }>;
  diff: string;
  truncated: boolean;
}

const COMMIT_DETAIL_CACHE_MAX = 40;
const commitDetailCache = new Map<string, CachedCommitDetail>();

function getCachedCommitDetail(key: string): CachedCommitDetail | undefined {
  const hit = commitDetailCache.get(key);
  if (!hit) return undefined;
  // Refresh LRU recency
  commitDetailCache.delete(key);
  commitDetailCache.set(key, hit);
  return hit;
}

function setCachedCommitDetail(key: string, val: CachedCommitDetail): void {
  if (commitDetailCache.has(key)) commitDetailCache.delete(key);
  commitDetailCache.set(key, val);
  if (commitDetailCache.size > COMMIT_DETAIL_CACHE_MAX) {
    const oldest = commitDetailCache.keys().next().value;
    if (oldest !== undefined) commitDetailCache.delete(oldest);
  }
}

function extractSingleFileDiff(fullDiff: string, targetPath: string): string | null {
  if (!fullDiff || !targetPath) return null;
  const sections = fullDiff.split(/(?=^diff --git )/m);
  const normTarget = targetPath.replace(/^\/+/, '');
  for (const sec of sections) {
    if (!sec.startsWith('diff --git ')) continue;
    const firstLineEnd = sec.indexOf('\n');
    const header = firstLineEnd >= 0 ? sec.slice(0, firstLineEnd) : sec;
    // Match `diff --git a/<path> b/<path>` or quoted paths
    if (
      header.endsWith(` b/${normTarget}`) ||
      header.includes(` a/${normTarget} `) ||
      header.endsWith(` "b/${normTarget}"`) ||
      header.includes(` "a/${normTarget}" `)
    ) {
      return sec.trimEnd();
    }
  }
  return null;
}

function scheduleIdlePrewarm(root: string): void {
  const run = () => {
    if (state.overview?.repoRoot !== root) return;
    if (refsLoadedForRepo !== root) {
      void ensureRefsLoaded(root);
    }
    if (treeLoadedForRepo !== root && !dirEntriesCache.has('')) {
      void fetchDirEntries(root, '');
    }
  };
  const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void })
    .requestIdleCallback;
  if (typeof ric === 'function') {
    ric(run, { timeout: 1200 });
  } else {
    window.setTimeout(run, 250);
  }
}

const GRAPH_ROW_HEIGHT = 34;

const REF_ICON_BRANCH =
  '<svg class="ref-ic" viewBox="0 0 12 12" fill="none"><circle cx="3.2" cy="2.6" r="1.35" stroke="currentColor" stroke-width="1.2"/><circle cx="3.2" cy="9.4" r="1.35" stroke="currentColor" stroke-width="1.2"/><circle cx="8.8" cy="4.4" r="1.35" stroke="currentColor" stroke-width="1.2"/><path d="M3.2 4v4M8.8 5.8c0 1.7-1.1 2.4-4.2 2.9" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>';
const REF_ICON_REMOTE =
  '<svg class="ref-ic" viewBox="0 0 12 12" fill="none"><path d="M3.3 9h5.6a1.9 1.9 0 0 0 .2-3.8A2.8 2.8 0 0 0 3.8 4.4 2.1 2.1 0 0 0 3.3 9Z" stroke="currentColor" stroke-width="1.15" stroke-linejoin="round"/></svg>';
const REF_ICON_TAG =
  '<svg class="ref-ic" viewBox="0 0 12 12" fill="none"><path d="M2.2 6.2V2.6a.4.4 0 0 1 .4-.4h3.6l4 4a.6.6 0 0 1 0 .85L7.05 10.2a.6.6 0 0 1-.85 0l-4-4Z" stroke="currentColor" stroke-width="1.15" stroke-linejoin="round"/><circle cx="4.3" cy="4.3" r=".7" fill="currentColor"/></svg>';
const MERGE_ICON_SVG =
  '<svg class="merge-ic" viewBox="0 0 12 12" fill="none"><circle cx="3" cy="2.5" r="1.3" stroke="currentColor" stroke-width="1.25"/><circle cx="3" cy="9.5" r="1.3" stroke="currentColor" stroke-width="1.25"/><circle cx="9" cy="9.5" r="1.3" stroke="currentColor" stroke-width="1.25"/><path d="M3 3.8v4.4M3 4.2c0 2.5 6 1.5 6 4" stroke="currentColor" stroke-width="1.25" stroke-linecap="round"/></svg>';

function isGraphSearchFiltered(): boolean {
  return Boolean(
    graphSearchInput.value.trim() ||
      graphGrepInput.value.trim() ||
      graphAuthorInput.value.trim() ||
      graphPickaxeInput.value.trim() ||
      graphPathInput.value.trim() ||
      graphSinceInput.value.trim() ||
      graphUntilInput.value.trim() ||
      graphNoMerges.checked,
  );
}

function hasAnyGraphFilter(): boolean {
  return isGraphSearchFiltered() || Boolean(selectedGraphBranch.trim());
}

function highlightMatchText(text: string, terms: string[], caseSensitive: boolean): string {
  if (!text) return '';
  const cleanTerms = Array.from(new Set(terms.map((t) => t.trim()).filter((t) => t.length > 0)));
  if (cleanTerms.length === 0) return escapeHtml(text);
  cleanTerms.sort((a, b) => b.length - a.length);
  const pattern = cleanTerms.map((t) => t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|');
  try {
    const re = new RegExp(`(${pattern})`, caseSensitive ? 'g' : 'gi');
    const parts = text.split(re);
    return parts
      .map((part, idx) => (idx % 2 === 1 ? `<mark class="search-hl">${escapeHtml(part)}</mark>` : escapeHtml(part)))
      .join('');
  } catch {
    return escapeHtml(text);
  }
}

function selectGraphCommitBySha(sha: string) {
  const target = loadedCommits.find((c) => c.sha === sha || c.sha.startsWith(sha));
  if (!target) {
    showToast('该父提交尚未加载，可向下滚动加载更多记录后查看');
    return;
  }
  selectedCommit = target;
  commitInlineMode = null;
  commitInlineForm.classList.add('hidden');
  graphList.querySelectorAll('.graph-row.selected').forEach((n) => n.classList.remove('selected'));
  graphList.querySelectorAll('.graph-node.is-selected').forEach((n) => n.classList.remove('is-selected'));
  const targetRow = graphList.querySelector<HTMLElement>(`.graph-row[data-sha="${target.sha}"]`);
  const targetNode = graphList.querySelector<SVGGElement>(`.graph-node[data-sha="${target.sha}"]`);
  targetRow?.classList.add('selected');
  targetNode?.classList.add('is-selected');
  targetRow?.scrollIntoView({ block: 'center', behavior: 'smooth' });
  void openCommitInspector(target);
}

function renderGraphRows() {
  if (graphLastError && loadedCommits.length === 0) {
    graphList.innerHTML = '';
    const box = document.createElement('div');
    box.className = 'graph-feedback-box is-error';
    const msg = document.createElement('div');
    msg.className = 'graph-feedback-msg';
    msg.textContent = graphLastError;
    const acts = document.createElement('div');
    acts.className = 'graph-feedback-actions';
    const retryBtn = document.createElement('button');
    retryBtn.type = 'button';
    retryBtn.className = 'btn secondary xs';
    retryBtn.textContent = '重试';
    retryBtn.addEventListener('click', () => void loadCommitGraph(false));
    acts.appendChild(retryBtn);
    if (hasAnyGraphFilter()) {
      const resetBtn = document.createElement('button');
      resetBtn.type = 'button';
      resetBtn.className = 'btn ghost xs';
      resetBtn.textContent = '重置筛选';
      resetBtn.addEventListener('click', () => {
        resetGraphFilters();
        void loadCommitGraph(false);
      });
      acts.appendChild(resetBtn);
    }
    box.appendChild(msg);
    box.appendChild(acts);
    graphList.appendChild(box);
    return;
  }

  if (loadedCommits.length === 0) {
    graphList.innerHTML = '';
    const box = document.createElement('div');
    box.className = 'graph-feedback-box';
    const msg = document.createElement('div');
    msg.className = 'graph-feedback-msg';
    msg.textContent = graphHasMore
      ? `已扫描最近 ${graphScannedTotal} 条提交，暂未找到匹配记录，可继续向更早历史检索`
      : '没有匹配的提交记录';
    box.appendChild(msg);
    const acts = document.createElement('div');
    acts.className = 'graph-feedback-actions';
    if (graphHasMore) {
      const contBtn = document.createElement('button');
      contBtn.type = 'button';
      contBtn.className = 'btn primary xs';
      contBtn.textContent = graphLoadingMore ? '正在扫描…' : '继续扫描更早提交';
      contBtn.disabled = graphLoadingMore;
      contBtn.addEventListener('click', () => void loadCommitGraph(true));
      acts.appendChild(contBtn);
    }
    if (hasAnyGraphFilter()) {
      const resetBtn = document.createElement('button');
      resetBtn.type = 'button';
      resetBtn.className = 'btn ghost xs';
      resetBtn.textContent = '重置筛选';
      resetBtn.addEventListener('click', () => {
        resetGraphFilters();
        void loadCommitGraph(false);
      });
      acts.appendChild(resetBtn);
    }
    if (acts.childElementCount > 0) box.appendChild(acts);
    graphList.appendChild(box);
    return;
  }

  const prevScroll = graphList.scrollTop;
  const layout = computeCommitGraph(loadedCommits, {
    rowHeight: GRAPH_ROW_HEIGHT,
    laneWidth: 15,
    isFiltered: isGraphSearchFiltered(),
  });
  const svgHtml = renderCommitGraphSvg(layout);

  graphList.innerHTML = '';
  const frag = document.createDocumentFragment();

  const stage = document.createElement('div');
  stage.className = 'graph-stage';
  stage.style.setProperty('--graph-width', `${layout.width}px`);
  stage.style.setProperty('--graph-row-h', `${GRAPH_ROW_HEIGHT}px`);

  const canvasWrap = document.createElement('div');
  canvasWrap.className = 'graph-canvas-wrap';
  canvasWrap.innerHTML = svgHtml;
  stage.appendChild(canvasWrap);

  const rowsWrap = document.createElement('div');
  rowsWrap.className = 'graph-rows';

  const rowBySha = new Map<string, HTMLElement>();
  const commitBySha = new Map<string, GitCommitItem>();
  const quickTerms = graphSearchInput.value
    .trim()
    .split(/\s+/)
    .filter(Boolean);
  const subjectHlTerms = [
    ...quickTerms,
    ...(!graphRegexMode.checked && graphGrepInput.value.trim() ? [graphGrepInput.value.trim()] : []),
  ];
  const authorHlTerms = [
    ...quickTerms,
    ...(!graphRegexMode.checked && graphAuthorInput.value.trim() ? [graphAuthorInput.value.trim()] : []),
  ];
  const hlCaseSensitive = graphCaseSensitive.checked && quickTerms.length === 0;

  loadedCommits.forEach((c, idx) => {
    const node = layout.nodes[idx];
    const row = document.createElement('div');
    const isSel = selectedCommit?.sha === c.sha;
    row.className = `graph-row${isSel ? ' selected' : ''}${c.isHead ? ' is-head' : ''}${c.isMerge ? ' is-merge' : ''}`;
    row.dataset.sha = c.sha;
    row.style.setProperty('--commit-color', node.color);

    const refsHtml = c.refs
      .slice(0, 4)
      .map((r) => {
        const title =
          r.kind === 'head'
            ? `当前所在分支：${r.name}`
            : r.kind === 'local'
              ? `本地分支：${r.name}`
              : r.kind === 'remote'
                ? `远程分支：${r.name}`
                : `版本标签：${r.name}`;
        const icon =
          r.kind === 'tag'
            ? REF_ICON_TAG
            : r.kind === 'remote'
              ? REF_ICON_REMOTE
              : REF_ICON_BRANCH;
        const headDot = r.kind === 'head' ? '<span class="ref-head-dot"></span>' : '';
        return `<span class="ref-badge ref-${r.kind}" title="${escapeHtml(title)}">${headDot}${icon}<span class="ref-name">${escapeHtml(r.name)}</span></span>`;
      })
      .join('');
    const mergeHtml = c.isMerge
      ? `<span class="merge-badge" title="合并提交（包含 ${c.parents.length} 个父提交），悬停可高亮合并分支线">${MERGE_ICON_SVG}<span>合并</span></span>`
      : '';

    row.title = `${c.subject}\n提交人：${c.author} · 时间：${c.dateStr} · 提交号：${c.shortSha}${
      c.isMerge ? `\n合并父提交：${c.parents.map((p) => p.slice(0, 7)).join(' + ')}` : ''
    }`;
    row.innerHTML = `<div class="graph-content">${
      refsHtml ? `<div class="graph-refs">${refsHtml}</div>` : ''
    }${mergeHtml}<span class="graph-subject truncate">${highlightMatchText(
      c.subject,
      subjectHlTerms,
      hlCaseSensitive,
    )}</span><div class="graph-meta"><span>${highlightMatchText(
      c.author,
      authorHlTerms,
      hlCaseSensitive,
    )}</span><span>${escapeHtml(c.relativeDate)}</span><span class="graph-sha">${c.shortSha}</span></div></div>`;

    rowBySha.set(c.sha, row);
    commitBySha.set(c.sha, c);
    rowsWrap.appendChild(row);
  });

  stage.appendChild(rowsWrap);
  frag.appendChild(stage);

  // Index SVG elements once for O(degree) hover lineage highlighting (instant, zero full-DOM scans)
  const svgEl = canvasWrap.querySelector<SVGSVGElement>('.graph-canvas');
  const nodeElBySha = new Map<string, SVGGElement>();
  const edgesBySha = new Map<string, SVGPathElement[]>();
  const childrenBySha = new Map<string, string[]>();

  for (const c of loadedCommits) {
    for (const p of c.parents) {
      let arr = childrenBySha.get(p);
      if (!arr) {
        arr = [];
        childrenBySha.set(p, arr);
      }
      arr.push(c.sha);
    }
  }

  if (svgEl) {
    svgEl.querySelectorAll<SVGGElement>('.graph-node').forEach((g) => {
      const sha = g.dataset.sha;
      if (sha) {
        nodeElBySha.set(sha, g);
        if (selectedCommit?.sha === sha) g.classList.add('is-selected');
      }
    });
    svgEl.querySelectorAll<SVGPathElement>('.graph-edge, .graph-edge-casing').forEach((p) => {
      const from = p.dataset.from;
      const to = p.dataset.to;
      if (from) {
        let list = edgesBySha.get(from);
        if (!list) {
          list = [];
          edgesBySha.set(from, list);
        }
        list.push(p);
      }
      if (to && to !== from) {
        let list = edgesBySha.get(to);
        if (!list) {
          list = [];
          edgesBySha.set(to, list);
        }
        list.push(p);
      }
    });
  }

  let activeHoverSha: string | null = null;
  let activeLitEls: Element[] = [];

  const clearHoverHighlight = () => {
    if (!activeHoverSha) return;
    activeHoverSha = null;
    svgEl?.classList.remove('has-hover');
    for (const node of activeLitEls) {
      node.classList.remove('is-lit', 'is-parent-primary', 'is-parent-merge', 'is-child-link');
    }
    activeLitEls = [];
  };

  const applyHoverHighlight = (sha: string) => {
    if (activeHoverSha === sha) return;
    clearHoverHighlight();
    const commit = commitBySha.get(sha);
    if (!commit || !svgEl) return;

    activeHoverSha = sha;
    svgEl.classList.add('has-hover');

    const lit: Element[] = [];
    const selfNode = nodeElBySha.get(sha);
    if (selfNode) {
      selfNode.classList.add('is-lit');
      lit.push(selfNode);
    }

    const connectedEdges = edgesBySha.get(sha) || [];
    for (const edgeEl of connectedEdges) {
      edgeEl.classList.add('is-lit');
      lit.push(edgeEl);
    }

    // Highlight direct parents (distinguishing primary spine parent vs merged-in branch parent!)
    commit.parents.forEach((pSha, idx) => {
      const pNode = nodeElBySha.get(pSha);
      if (pNode) {
        pNode.classList.add('is-lit');
        lit.push(pNode);
      }
      const pRow = rowBySha.get(pSha);
      if (pRow) {
        const cls = idx === 0 ? 'is-parent-primary' : 'is-parent-merge';
        pRow.classList.add(cls);
        lit.push(pRow);
      }
    });

    // Highlight direct children
    const kids = childrenBySha.get(sha) || [];
    for (const kSha of kids) {
      const kNode = nodeElBySha.get(kSha);
      if (kNode) {
        kNode.classList.add('is-lit');
        lit.push(kNode);
      }
      const kRow = rowBySha.get(kSha);
      if (kRow) {
        kRow.classList.add('is-child-link');
        lit.push(kRow);
      }
    }

    activeLitEls = lit;
  };

  rowsWrap.addEventListener('mouseover', (ev) => {
    const row = (ev.target as HTMLElement | null)?.closest<HTMLElement>('.graph-row');
    const sha = row?.dataset.sha;
    if (sha) {
      applyHoverHighlight(sha);
    }
  });
  rowsWrap.addEventListener('mouseleave', clearHoverHighlight);

  rowsWrap.addEventListener('click', (ev) => {
    const row = (ev.target as HTMLElement | null)?.closest<HTMLElement>('.graph-row');
    const sha = row?.dataset.sha;
    if (!sha) return;
    const c = commitBySha.get(sha);
    if (!c) return;
    selectedCommit = c;
    commitInlineMode = null;
    commitInlineForm.classList.add('hidden');
    rowsWrap.querySelectorAll('.graph-row.selected').forEach((n) => n.classList.remove('selected'));
    svgEl?.querySelectorAll('.graph-node.is-selected').forEach((n) => n.classList.remove('is-selected'));
    row.classList.add('selected');
    nodeElBySha.get(sha)?.classList.add('is-selected');
    void openCommitInspector(c);
  });

  const footer = document.createElement('div');
  footer.className = 'load-more-bar';
  const countSpan = document.createElement('span');
  const scanPrefix = graphSearchInput.value.trim() && graphScannedTotal > loadedCommits.length ? `已扫描 ${graphScannedTotal} 条，命中 ` : '';
  countSpan.textContent = graphHasMore
    ? `${scanPrefix}${loadedCommits.length} 条提交`
    : `${scanPrefix}已全部加载（共 ${loadedCommits.length} 条提交）`;
  footer.appendChild(countSpan);

  if (graphHasMore) {
    const moreBtn = document.createElement('button');
    moreBtn.className = 'btn secondary xs';
    moreBtn.textContent = graphLoadingMore ? '正在加载…' : '加载更多 (+100)';
    moreBtn.disabled = graphLoadingMore;
    moreBtn.addEventListener('click', () => void loadCommitGraph(true));
    footer.appendChild(moreBtn);
  }
  frag.appendChild(footer);

  graphList.appendChild(frag);
  graphList.scrollTop = prevScroll;
}

async function loadCommitGraph(append = false) {
  const root = state.overview?.repoRoot;
  if (!root) return;
  if (append && (graphLoadingMore || !graphHasMore)) return;

  const reqId = ++graphReqSeq;
  graphLoadedForRepo = root;
  updateGraphFilterIndicator();
  const hasPickaxe = Boolean(graphPickaxeInput.value.trim());

  if (!append) {
    graphSkip = 0;
    graphHasMore = false;
    graphLoadingMore = false;
    graphScannedTotal = 0;
    graphLastError = '';
    loadedCommits = [];
    graphList.innerHTML = `<div class="empty-hint">${
      hasPickaxe ? '正在检索代码变更历史（大仓库可能需数秒）…' : '正在计算分支拓扑关系…'
    }</div>`;
  } else {
    graphLoadingMore = true;
    const moreBtn = graphList.querySelector<HTMLButtonElement>('.load-more-bar button, .graph-feedback-actions button.primary');
    if (moreBtn) {
      moreBtn.textContent = '正在加载…';
      moreBtn.disabled = true;
    }
  }

  let succeeded = false;
  try {
    const res = await callServerRaw(
      'app_get_graph',
      {
        repoPath: root,
        allBranches: graphAllBranches,
        branch: selectedGraphBranch.trim() || undefined,
        query: graphSearchInput.value.trim() || undefined,
        grep: graphGrepInput.value.trim() || undefined,
        author: graphAuthorInput.value.trim() || undefined,
        pickaxe: graphPickaxeInput.value.trim() || undefined,
        pickaxeMode: graphPickaxeMode.value === 'count' ? 'count' : 'diff',
        regex: graphRegexMode.checked || undefined,
        caseSensitive: graphCaseSensitive.checked || undefined,
        since: graphSinceInput.value.trim() || undefined,
        until: graphUntilInput.value.trim() || undefined,
        noMerges: graphNoMerges.checked || undefined,
        pathFilter: graphPathInput.value.trim() || undefined,
        skip: graphSkip,
        limit: 100,
      },
      { silentError: true },
    );
    if (reqId !== graphReqSeq || state.overview?.repoRoot !== root) return;

    if (!res || typeof res.__error === 'string') {
      const errMsg = (res && typeof res.__error === 'string' ? res.__error : '') || '提交历史检索失败';
      graphLoadingMore = false;
      if (!append) {
        graphLastError = errMsg;
        loadedCommits = [];
        graphHasMore = false;
        renderGraphRows();
        clearCommitInspector('检索未成功，请调整筛选条件后重试');
      } else {
        showToast(errMsg, true);
      }
      return;
    }

    const incoming = (res.commits as GitCommitItem[] | undefined) || [];
    graphHasMore = Boolean(res.hasMore);
    graphSkip = typeof res.nextSkip === 'number' ? res.nextSkip : graphSkip + incoming.length;
    graphScannedTotal = typeof res.scanned === 'number' ? res.scanned : graphSkip;
    graphLastError = '';

    if (!append) {
      loadedCommits = incoming;
    } else {
      const seen = new Set(loadedCommits.map((c) => c.sha));
      for (const c of incoming) {
        if (!seen.has(c.sha)) {
          seen.add(c.sha);
          loadedCommits.push(c);
        }
      }
    }

    succeeded = true;
    graphLoadingMore = false;
    renderGraphRows();

    if (!append) {
      if (loadedCommits.length === 0) {
        clearCommitInspector(graphHasMore ? '当前扫描范围暂无命中，可点击上方按钮继续向更早提交检索' : '没有匹配的提交记录');
      } else {
        const stillExists = selectedCommit ? loadedCommits.find((c) => c.sha === selectedCommit?.sha) : undefined;
        const target = stillExists || loadedCommits[0];
        selectedCommit = target;
        graphList.querySelectorAll('.graph-row.selected').forEach((n) => n.classList.remove('selected'));
        graphList.querySelectorAll('.graph-node.is-selected').forEach((n) => n.classList.remove('is-selected'));
        const targetRow = graphList.querySelector<HTMLElement>(`.graph-row[data-sha="${target.sha}"]`);
        const targetNode = graphList.querySelector<SVGGElement>(`.graph-node[data-sha="${target.sha}"]`);
        targetRow?.classList.add('selected');
        targetNode?.classList.add('is-selected');
        if (!stillExists) {
          void openCommitInspector(target);
        }
      }
    } else if (!selectedCommit && loadedCommits[0]) {
      const target = loadedCommits[0];
      selectedCommit = target;
      const targetRow = graphList.querySelector<HTMLElement>(`.graph-row[data-sha="${target.sha}"]`);
      const targetNode = graphList.querySelector<SVGGElement>(`.graph-node[data-sha="${target.sha}"]`);
      targetRow?.classList.add('selected');
      targetNode?.classList.add('is-selected');
      void openCommitInspector(target);
    }
  } finally {
    if (reqId === graphReqSeq) {
      const wasLoadingMore = graphLoadingMore;
      graphLoadingMore = false;
      if (append && !succeeded && wasLoadingMore) {
        renderGraphRows();
      }
    }
  }

  // Idle-prewarm refs and root project directory so tab switches feel instant
  if (!append) {
    scheduleIdlePrewarm(root);
  }
}

function renderCommitMetaBar(meta?: CommitMeta, fallback?: GitCommitItem) {
  const author = meta?.author || fallback?.author || '';
  const dateStr = meta?.dateStr || fallback?.dateStr || '';
  const rel = meta?.relativeDate || fallback?.relativeDate || '';
  const shortSha = meta?.shortSha || fallback?.shortSha || '';
  const parents = meta?.parents?.length ? meta.parents : fallback?.parents || [];
  const parentsCount = parents.length;
  const body = meta?.body || '';

  if (!author && !dateStr && !shortSha) {
    commitMetaBar.classList.add('hidden');
    return;
  }

  commitMetaBar.classList.remove('hidden');
  const mergeHtml =
    parentsCount > 1
      ? `<span class="commit-meta-item"><span class="merge-badge">${MERGE_ICON_SVG}<span>合并提交</span></span>${parents
          .map(
            (p, idx) =>
              `<button type="button" class="parent-jump-chip ${idx === 0 ? 'primary' : 'merge'}" data-parent-sha="${escapeHtml(p)}" title="${
                idx === 0 ? '点击跳转到主分支父提交' : '点击跳转到被合入分支父提交'
              }">${idx === 0 ? '主父' : `合入${parentsCount > 2 ? idx : ''}`} ${escapeHtml(p.slice(0, 7))}</button>`,
          )
          .join('')}</span>`
      : '';
  const bodyHtml = body ? `<div class="commit-body-note">${escapeHtml(body)}</div>` : '';

  commitMetaBar.innerHTML = `<span class="commit-meta-item">提交人：<strong>${escapeHtml(
    author,
  )}</strong></span><span class="commit-meta-item">时间：<strong>${escapeHtml(
    dateStr || rel,
  )}</strong>${dateStr && rel ? `（${escapeHtml(rel)}）` : ''}</span><span class="commit-meta-item">提交号：<strong class="mono">${escapeHtml(
    shortSha,
  )}</strong></span>${mergeHtml}${bodyHtml}`;

  commitMetaBar.querySelectorAll<HTMLButtonElement>('.parent-jump-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      const pSha = btn.dataset.parentSha;
      if (pSha) selectGraphCommitBySha(pSha);
    });
  });
}

async function openCommitInspector(c: GitCommitItem, onlyFile?: string) {
  const root = state.overview?.repoRoot;
  if (!root) return;
  const reqId = ++commitDetailReqSeq;
  const parentNote = c.isMerge ? ` [合并 ${c.parents.length} 个父提交]` : '';
  commitDetailTitle.textContent = `${c.shortSha}${parentNote} · ${c.subject}`;
  btnCopyCommitSha.classList.remove('hidden');
  btnAiReviewCommit.classList.toggle('hidden', !canSendMessage);

  commitActionBar.classList.remove('hidden');
  const remoteCommitUrl = buildRemoteCommitUrl(state.overview?.remoteUrl || '', c.sha);
  btnCommitOpenRemote.classList.toggle('hidden', !remoteCommitUrl);
  btnCommitOpenRemote.title = remoteCommitUrl ? `在浏览器打开 ${remoteCommitUrl}` : '未检测到可用的远端仓库地址';

  updatePinnedBlame({
    mode: 'commit',
    sha: c.sha,
    shortSha: c.shortSha,
    author: c.author,
    relativeDate: c.relativeDate,
    summary: c.subject,
  });

  const cacheKey = `${root}::${c.sha}::${onlyFile || '*'}`;
  let cached = getCachedCommitDetail(cacheKey);
  if (!cached) {
    const data = await callServer('app_get_commit_detail', { repoPath: root, sha: c.sha, onlyFile });
    if (!data || reqId !== commitDetailReqSeq || state.overview?.repoRoot !== root) return;
    cached = {
      meta: data.meta as CommitMeta | undefined,
      files: (data.files as Array<{ path: string; additions: number; deletions: number }>) || [],
      diff: typeof data.diff === 'string' ? data.diff : '',
      truncated: Boolean(data.truncated),
    };
    setCachedCommitDetail(cacheKey, cached);
  }
  if (reqId !== commitDetailReqSeq || state.overview?.repoRoot !== root) return;

  const meta = cached.meta;
  renderCommitMetaBar(meta, c);
  if (meta && meta.subject) {
    const mergeNote = meta.parents.length > 1 ? ` [合并 ${meta.parents.length} 个父提交]` : '';
    commitDetailTitle.textContent = `${meta.shortSha}${mergeNote} · ${meta.subject}`;
    updatePinnedBlame({
      mode: 'commit',
      sha: meta.sha,
      shortSha: meta.shortSha,
      author: meta.author || c.author,
      relativeDate: meta.relativeDate || c.relativeDate,
      summary: meta.subject,
    });
  }

  if (!onlyFile) {
    renderCommitFileTree(c, cached.files);
  }
  if (cached.diff) {
    lastCommitDiffText = cached.diff;
    dirtyDiffViews.delete('commit');
    renderDiffInto(commitDiffView, cached.diff);
  }
}

function renderCommitFileTree(c: GitCommitItem, files: Array<{ path: string; additions: number; deletions: number }>) {
  commitFileTree.innerHTML = '';
  const allRow = document.createElement('div');
  allRow.className = 'tree-node selected';
  allRow.innerHTML = `<span class="truncate" style="font-weight:600">全部改动文件（${files.length}）</span>`;
  allRow.addEventListener('click', () => {
    commitFileTree.querySelectorAll('.tree-node.selected').forEach((n) => n.classList.remove('selected'));
    allRow.classList.add('selected');
    void openCommitInspector(c);
  });
  commitFileTree.appendChild(allRow);

  const byDir = new Map<string, typeof files>();
  for (const f of files) {
    const dir = f.path.includes('/') ? f.path.slice(0, f.path.lastIndexOf('/')) : '（根目录）';
    if (!byDir.has(dir)) byDir.set(dir, []);
    byDir.get(dir)!.push(f);
  }

  for (const [dir, list] of byDir.entries()) {
    const dirRow = document.createElement('div');
    dirRow.className = 'group-label truncate';
    dirRow.textContent = dir;
    dirRow.title = dir;
    commitFileTree.appendChild(dirRow);

    for (const f of list) {
      const name = f.path.split('/').pop() || f.path;
      const ext = extBadge(name);
      const item = document.createElement('div');
      item.className = 'tree-node';
      item.style.paddingLeft = '6px';
      item.title = `${f.path}（新增 ${f.additions} 行，删除 ${f.deletions} 行）`;
      item.innerHTML = `<span class="ext-tag ${ext.cls}">${ext.text}</span><span class="truncate" style="flex:1">${escapeHtml(
        name,
      )}</span><span class="stat-add">+${f.additions}</span><span class="stat-del">-${f.deletions}</span>`;
      item.addEventListener('click', async () => {
        const reqRoot = state.overview?.repoRoot;
        if (!reqRoot) return;
        const reqId = ++commitDetailReqSeq;
        commitFileTree.querySelectorAll('.tree-node.selected').forEach((n) => n.classList.remove('selected'));
        item.classList.add('selected');

        // Fast path 1: slice directly from cached non-truncated full commit diff (0ms, zero RPC)
        const fullCached = getCachedCommitDetail(`${reqRoot}::${c.sha}::*`);
        if (fullCached && !fullCached.truncated) {
          const sliced = extractSingleFileDiff(fullCached.diff, f.path);
          if (sliced !== null) {
            lastCommitDiffText = sliced;
            dirtyDiffViews.delete('commit');
            renderDiffInto(commitDiffView, sliced);
            return;
          }
        }

        // Fast path 2: per-file LRU cache
        const fileKey = `${reqRoot}::${c.sha}::${f.path}`;
        const fileCached = getCachedCommitDetail(fileKey);
        if (fileCached) {
          lastCommitDiffText = fileCached.diff;
          dirtyDiffViews.delete('commit');
          renderDiffInto(commitDiffView, fileCached.diff);
          return;
        }

        // Fallback: single git command on server (diffOnly: true)
        const sub = await callServer('app_get_commit_detail', {
          repoPath: reqRoot,
          sha: c.sha,
          onlyFile: f.path,
          diffOnly: true,
        });
        if (reqId !== commitDetailReqSeq || state.overview?.repoRoot !== reqRoot) return;
        if (sub && typeof sub.diff === 'string') {
          setCachedCommitDetail(fileKey, {
            meta: undefined,
            files: [],
            diff: sub.diff,
            truncated: Boolean(sub.truncated),
          });
          lastCommitDiffText = sub.diff;
          dirtyDiffViews.delete('commit');
          renderDiffInto(commitDiffView, sub.diff);
        }
      });
      commitFileTree.appendChild(item);
    }
  }
}

// ============================================================
// 标签 2：按需懒加载目录树 + 服务端模糊搜索 + 逐行追溯
// ============================================================
function buildDirectoryTreeFromFiles(entries: TreeFileEntry[]): DirNode {
  const root: DirNode = { name: '', fullPath: '', isDir: true, children: new Map() };
  for (const e of entries) {
    const parts = e.path.split('/');
    let cur = root;
    let acc = '';
    for (let i = 0; i < parts.length; i += 1) {
      const seg = parts[i];
      acc = acc ? `${acc}/${seg}` : seg;
      const isFile = i === parts.length - 1;
      let next = cur.children.get(seg);
      if (!next) {
        next = { name: seg, fullPath: acc, isDir: !isFile, status: isFile ? e.status : undefined, children: new Map() };
        cur.children.set(seg, next);
      }
      if (e.status === 'U') next.hasConflict = true;
      else if (e.status) next.hasDirty = true;
      cur = next;
    }
  }
  return root;
}

const dirInFlightMap = new Map<string, Promise<DirEntry[]>>();

async function fetchDirEntries(root: string, dirPath: string): Promise<DirEntry[]> {
  if (dirEntriesCache.has(dirPath)) return dirEntriesCache.get(dirPath)!;
  const inflightKey = `${root}::${dirPath}`;
  const existing = dirInFlightMap.get(inflightKey);
  if (existing) return existing;
  dirLoadingSet.add(dirPath);
  const promise = (async () => {
    try {
      const data = await callServer('app_list_dir', { repoPath: root, dirPath });
      const entries = (data?.entries as DirEntry[] | undefined) || [];
      if (state.overview?.repoRoot === root) {
        dirEntriesCache.set(dirPath, entries);
      }
      return entries;
    } finally {
      dirLoadingSet.delete(dirPath);
      dirInFlightMap.delete(inflightKey);
    }
  })();
  dirInFlightMap.set(inflightKey, promise);
  return promise;
}

async function ensureAncestorDirsLoaded(root: string, filePath: string) {
  const parts = filePath.split('/');
  let acc = '';
  const tasks: Array<Promise<DirEntry[]>> = [fetchDirEntries(root, '')];
  for (let i = 0; i < parts.length - 1; i += 1) {
    acc = acc ? `${acc}/${parts[i]}` : parts[i];
    expandedDirs.add(acc);
    tasks.push(fetchDirEntries(root, acc));
  }
  await Promise.all(tasks);
}

async function loadProjectTree() {
  const root = state.overview?.repoRoot;
  if (!root) return;
  treeLoadedForRepo = root;
  if (!dirEntriesCache.has('')) {
    projectTreeEl.innerHTML = '<div class="empty-hint">正在按需加载项目目录…</div>';
  }

  await fetchDirEntries(root, '');
  if (state.overview?.repoRoot !== root) return;

  if (selectedTreeFile) {
    await ensureAncestorDirsLoaded(root, selectedTreeFile);
  } else {
    const changes = state.overview?.changes || [];
    const interesting = changes.find((c) => c.conflicted) || changes[0];
    if (interesting) {
      await ensureAncestorDirsLoaded(root, interesting.path);
      selectedTreeFile = interesting.path;
    } else {
      const rootEntries = dirEntriesCache.get('') || [];
      const firstFile = rootEntries.find((e) => !e.isDir);
      if (firstFile) selectedTreeFile = firstFile.path;
    }
  }

  renderProjectTree();
  if (selectedTreeFile) {
    void selectTreeFile(selectedTreeFile);
  }
}

async function runServerFileSearch(query: string) {
  const root = state.overview?.repoRoot;
  if (!root) return;
  const trimmed = query.trim();
  if (!trimmed) {
    treeSearchFiles = null;
    renderProjectTree();
    return;
  }
  treeCountLabel.textContent = '搜索中…';
  const data = await callServer('app_search_files', { repoPath: root, query: trimmed, limit: 150 });
  if (!data || state.overview?.repoRoot !== root || treeFilterInput.value.trim() !== trimmed) return;

  treeSearchFiles = (data.files as TreeFileEntry[] | undefined) || [];
  treeSearchStats = {
    totalMatched: Number(data.totalMatched) || treeSearchFiles.length,
    totalFiles: Number(data.totalFiles) || 0,
    truncated: Boolean(data.truncated),
  };
  renderProjectTree();
}

function renderStaticTreeFromFiles(files: TreeFileEntry[]) {
  const root = buildDirectoryTreeFromFiles(files);
  const frag = document.createDocumentFragment();

  const renderNode = (node: DirNode, depth: number) => {
    const sortedChildren = Array.from(node.children.values()).sort((a, b) => {
      if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
      return a.name.localeCompare(b.name);
    });

    for (const child of sortedChildren) {
      const row = document.createElement('div');
      row.style.paddingLeft = `${6 + depth * 14}px`;

      if (child.isDir) {
        row.className = 'tree-node folder';
        const dotHtml = child.hasConflict
          ? '<span class="folder-dot conflict" title="包含合并冲突文件"></span>'
          : child.hasDirty
            ? '<span class="folder-dot dirty" title="包含未提交改动"></span>'
            : '';
        row.innerHTML = `<svg class="tree-chevron open" viewBox="0 0 12 12" fill="none"><path d="M4.5 2.5 8 6l-3.5 3.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg><svg class="ic muted" viewBox="0 0 16 16" fill="none"><path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.6l1.3 1.4h5.1A1.5 1.5 0 0 1 14 5.9v5.6a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5v-7Z" stroke="currentColor" stroke-width="1.3"/></svg><span class="truncate">${escapeHtml(
          child.name,
        )}</span>${dotHtml}`;
        frag.appendChild(row);
        renderNode(child, depth + 1);
      } else {
        const ext = extBadge(child.name);
        row.className = `tree-node ${selectedTreeFile === child.fullPath ? 'selected' : ''}`;
        row.dataset.filePath = child.fullPath;
        row.title = child.fullPath;
        let stHtml = '';
        if (child.status) {
          const st = statusMeta(child.status);
          stHtml = `<span class="tree-status ts-${st.cls}" title="${st.label}">${st.short}</span>`;
        }
        row.innerHTML = `<span style="width:12px;flex-shrink:0"></span><span class="ext-tag ${ext.cls}">${ext.text}</span><span class="truncate">${escapeHtml(
          child.name,
        )}</span>${stHtml}`;
        row.addEventListener('click', () => void selectTreeFile(child.fullPath));
        frag.appendChild(row);
      }
    }
  };

  renderNode(root, 0);
  projectTreeEl.appendChild(frag);
}

function renderLazyDirectoryTree() {
  const root = state.overview?.repoRoot;
  if (!root) return;
  const rootEntries = dirEntriesCache.get('') || [];
  if (rootEntries.length === 0) {
    projectTreeEl.innerHTML = '<div class="empty-hint">仓库目录为空</div>';
    return;
  }

  const frag = document.createDocumentFragment();
  const appendDir = (dirPath: string, depth: number) => {
    const entries = dirEntriesCache.get(dirPath);
    if (!entries) {
      const loadingRow = document.createElement('div');
      loadingRow.className = 'muted-label';
      loadingRow.style.padding = `3px 6px 3px ${18 + depth * 14}px`;
      loadingRow.textContent = '正在加载子目录…';
      frag.appendChild(loadingRow);
      return;
    }
    if (entries.length === 0 && depth > 0) {
      const emptyRow = document.createElement('div');
      emptyRow.className = 'muted-label';
      emptyRow.style.padding = `2px 6px 2px ${18 + depth * 14}px`;
      emptyRow.textContent = '（空目录）';
      frag.appendChild(emptyRow);
      return;
    }

    for (const entry of entries) {
      const row = document.createElement('div');
      row.style.paddingLeft = `${6 + depth * 14}px`;

      if (entry.isDir) {
        const isOpen = expandedDirs.has(entry.path);
        row.className = 'tree-node folder';
        const dotHtml = entry.hasConflict
          ? '<span class="folder-dot conflict" title="包含合并冲突文件"></span>'
          : entry.hasDirty
            ? '<span class="folder-dot dirty" title="包含未提交改动"></span>'
            : '';
        row.innerHTML = `<svg class="tree-chevron ${isOpen ? 'open' : ''}" viewBox="0 0 12 12" fill="none"><path d="M4.5 2.5 8 6l-3.5 3.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg><svg class="ic muted" viewBox="0 0 16 16" fill="none"><path d="M2 4.5A1.5 1.5 0 0 1 3.5 3h2.6l1.3 1.4h5.1A1.5 1.5 0 0 1 14 5.9v5.6a1.5 1.5 0 0 1-1.5 1.5h-9A1.5 1.5 0 0 1 2 11.5v-7Z" stroke="currentColor" stroke-width="1.3"/></svg><span class="truncate">${escapeHtml(
          entry.name,
        )}</span>${dotHtml}`;
        row.addEventListener('click', () => {
          if (expandedDirs.has(entry.path)) {
            expandedDirs.delete(entry.path);
            renderProjectTree();
            return;
          }
          expandedDirs.add(entry.path);
          if (!dirEntriesCache.has(entry.path)) {
            renderProjectTree();
            void fetchDirEntries(root, entry.path).then(() => {
              if (state.overview?.repoRoot === root) renderProjectTree();
            });
          } else {
            renderProjectTree();
          }
        });
        frag.appendChild(row);
        if (isOpen) appendDir(entry.path, depth + 1);
      } else {
        const ext = extBadge(entry.name);
        row.className = `tree-node ${selectedTreeFile === entry.path ? 'selected' : ''}`;
        row.dataset.filePath = entry.path;
        row.title = entry.path;
        let stHtml = '';
        if (entry.status) {
          const st = statusMeta(entry.status);
          stHtml = `<span class="tree-status ts-${st.cls}" title="${st.label}">${st.short}</span>`;
        }
        row.innerHTML = `<span style="width:12px;flex-shrink:0"></span><span class="ext-tag ${ext.cls}">${ext.text}</span><span class="truncate">${escapeHtml(
          entry.name,
        )}</span>${stHtml}`;
        row.addEventListener('click', () => void selectTreeFile(entry.path));
        frag.appendChild(row);
      }
    }
  };

  appendDir('', 0);
  projectTreeEl.appendChild(frag);
}

function renderProjectTree() {
  const prevScroll = projectTreeEl.scrollTop;
  projectTreeEl.innerHTML = '';

  const q = treeFilterInput.value.trim();
  if (treeOnlyDirty) {
    const changes = state.overview?.changes || [];
    const dirtyEntries: TreeFileEntry[] = changes
      .filter((c) => !q || c.path.toLowerCase().includes(q.toLowerCase()))
      .map((c) => ({
        path: c.path,
        status: c.conflicted ? 'U' : c.untracked ? '?' : c.indexStatus === 'D' || c.worktreeStatus === 'D' ? 'D' : 'M',
      }));
    treeCountLabel.textContent = `${dirtyEntries.length} 处改动`;
    if (dirtyEntries.length === 0) {
      projectTreeEl.innerHTML = '<div class="empty-hint">没有匹配的改动文件</div>';
      return;
    }
    renderStaticTreeFromFiles(dirtyEntries);
    projectTreeEl.scrollTop = prevScroll;
    return;
  }

  if (q && treeSearchFiles !== null) {
    treeCountLabel.textContent = treeSearchStats.truncated
      ? `前 ${treeSearchFiles.length} / ${treeSearchStats.totalMatched} 项`
      : `匹配 ${treeSearchFiles.length} 项`;
    if (treeSearchFiles.length === 0) {
      projectTreeEl.innerHTML = '<div class="empty-hint">未找到匹配的项目文件</div>';
      return;
    }
    renderStaticTreeFromFiles(treeSearchFiles);
    projectTreeEl.scrollTop = prevScroll;
    return;
  }

  const dirtyTotal = (state.overview?.changes || []).length;
  treeCountLabel.textContent = dirtyTotal > 0 ? `按需加载 · ${dirtyTotal} 处改动` : '按需懒加载';
  renderLazyDirectoryTree();
  projectTreeEl.scrollTop = prevScroll;
}

async function selectTreeFile(filePath: string) {
  selectedTreeFile = filePath;
  activeFilePathEl.textContent = filePath;
  activeFilePathEl.title = filePath;
  btnOpenTreeFile.classList.remove('hidden');
  projectTreeEl.querySelectorAll<HTMLElement>('.tree-node[data-file-path]').forEach((node) => {
    node.classList.toggle('selected', node.dataset.filePath === filePath);
  });

  if (fileViewMode === 'blame') await loadFileBlame(filePath);
  else if (fileViewMode === 'history') await loadFileHistory(filePath);
  else await loadTreeFileDiff(filePath);
}

function setFileViewMode(mode: typeof fileViewMode, skipAutoLoad = false) {
  fileViewMode = mode;
  fileModeBlame.classList.toggle('active', mode === 'blame');
  fileModeHistory.classList.toggle('active', mode === 'history');
  fileModeDiff.classList.toggle('active', mode === 'diff');
  treeDiffControls.classList.toggle('hidden', mode === 'blame');
  viewFileBlame.classList.toggle('hidden', mode !== 'blame');
  viewFileHistory.classList.toggle('hidden', mode !== 'history');
  viewFileDiff.classList.toggle('hidden', mode !== 'diff');

  if (mode === 'history') flushDirtyDiffView('fileHist');
  else if (mode === 'diff') flushDirtyDiffView('treeFile');

  if (!skipAutoLoad && selectedTreeFile) {
    if (mode === 'blame') void loadFileBlame(selectedTreeFile);
    else if (mode === 'history') void loadFileHistory(selectedTreeFile);
    else void loadTreeFileDiff(selectedTreeFile);
  }
  if (codeFind.isOpen()) {
    codeFind.retargetActive({ autoScroll: false });
  }
}

function appendHighlightedText(
  parent: HTMLElement,
  text: string,
  ranges: Array<[number, number]>,
) {
  if (!ranges || ranges.length === 0) {
    parent.textContent = text;
    return;
  }
  let pos = 0;
  for (const [start, end] of ranges) {
    if (start > pos) {
      parent.appendChild(document.createTextNode(text.slice(pos, start)));
    }
    const mark = document.createElement('mark');
    mark.className = 'search-hl';
    mark.textContent = text.slice(start, end);
    parent.appendChild(mark);
    pos = end;
  }
  if (pos < text.length) {
    parent.appendChild(document.createTextNode(text.slice(pos)));
  }
}

function findClientMatchRanges(
  line: string,
  query: string,
  opts: { caseSensitive: boolean; wholeWord: boolean; useRegex: boolean },
): Array<[number, number]> {
  if (!query) return [];
  try {
    const escaped = opts.useRegex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = opts.wholeWord
      ? `(?<![A-Za-z0-9_])(?:${escaped})(?![A-Za-z0-9_])`
      : escaped;
    const re = new RegExp(pattern, opts.caseSensitive ? 'g' : 'gi');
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
      if (ranges.length >= 30) break;
    }
    return ranges;
  } catch {
    return [];
  }
}

function focusBlameLine(
  lineNo: number,
  highlightSpec?: { query: string; caseSensitive: boolean; wholeWord: boolean; useRegex: boolean },
): boolean {
  const targetRow = blameContainer.querySelector<HTMLElement>(`.blame-row[data-line-no="${lineNo}"]`);
  if (!targetRow) return false;

  blameContainer.querySelectorAll('.blame-row.selected, .blame-row.search-target').forEach((n) => {
    n.classList.remove('selected', 'search-target');
  });
  targetRow.classList.add('selected', 'search-target');

  if (highlightSpec?.query) {
    const codeEl = targetRow.querySelector<HTMLElement>('.blame-code');
    if (codeEl) {
      const rawCode = codeEl.textContent || '';
      const ranges = findClientMatchRanges(rawCode, highlightSpec.query, highlightSpec);
      if (ranges.length > 0) {
        codeEl.textContent = '';
        appendHighlightedText(codeEl, rawCode, ranges);
      }
    }
  }

  targetRow.scrollIntoView({ behavior: 'smooth', block: 'center' });
  const blameMeta = (targetRow as HTMLElement & { __blameMeta?: NonNullable<typeof pinnedContext> }).__blameMeta;
  if (blameMeta) {
    updatePinnedBlame(blameMeta);
  }
  return true;
}

function setTreeSidebarMode(mode: 'dir' | 'search') {
  treeSidebarMode = mode;
  btnTreeSidebarDir.classList.toggle('active', mode === 'dir');
  btnTreeSidebarSearch.classList.toggle('active', mode === 'search');
  treeDirControls.classList.toggle('hidden', mode !== 'dir');
  projectTreeEl.classList.toggle('hidden', mode !== 'dir');
  treeGlobalSearchControls.classList.toggle('hidden', mode !== 'search');
  globalSearchResults.classList.toggle('hidden', mode !== 'search');
  if (mode === 'search') {
    window.setTimeout(() => {
      globalSearchInput.focus();
      globalSearchInput.select();
    }, 0);
  }
}

function updateGsClearBtn() {
  btnGsClear.classList.toggle('hidden', !globalSearchInput.value);
}

function renderGlobalSearchResults() {
  globalSearchResults.innerHTML = '';
  const query = globalSearchInput.value.trim();
  if (!query) {
    globalSearchSummary.textContent = '输入关键词全局检索代码';
    globalSearchResults.innerHTML = '<div class="empty-hint">输入关键字即可像 VS Code 一样全局搜索仓库代码</div>';
    return;
  }

  if (!gsResults) {
    globalSearchResults.innerHTML = '<div class="empty-hint">正在检索代码…</div>';
    return;
  }

  const res = gsResults;
  if (res.files.length === 0) {
    globalSearchSummary.textContent = '0 个结果';
    globalSearchResults.innerHTML = '<div class="empty-hint">未找到匹配的代码内容，请尝试调整关键词或过滤条件</div>';
    return;
  }

  globalSearchSummary.textContent = res.truncated
    ? `${res.totalFiles} 个文件 · ${res.totalMatches}+ 处匹配（已截断，可缩小包含范围）`
    : `${res.totalFiles} 个文件 · ${res.totalMatches} 处匹配`;

  const frag = document.createDocumentFragment();
  for (const file of res.files) {
    const group = document.createElement('div');
    group.className = 'gs-file-group';
    const isCollapsed = gsCollapsedFiles.has(file.path);

    const slashIdx = file.path.lastIndexOf('/');
    const baseName = slashIdx >= 0 ? file.path.slice(slashIdx + 1) : file.path;
    const dirName = slashIdx >= 0 ? file.path.slice(0, slashIdx) : '';
    const ext = extBadge(baseName);

    const head = document.createElement('div');
    head.className = 'gs-file-head';
    head.title = file.path;
    const chev = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    chev.setAttribute('class', `tree-chevron ${isCollapsed ? '' : 'open'}`);
    chev.setAttribute('viewBox', '0 0 12 12');
    chev.setAttribute('fill', 'none');
    chev.innerHTML =
      '<path d="M4.5 2.5 8 6l-3.5 3.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>';

    const extEl = document.createElement('span');
    extEl.className = `ext-tag ${ext.cls}`;
    extEl.textContent = ext.text;

    const nameEl = document.createElement('span');
    nameEl.className = 'truncate';
    nameEl.textContent = baseName;

    head.append(chev, extEl, nameEl);

    if (dirName) {
      const dirEl = document.createElement('span');
      dirEl.className = 'gs-file-dir truncate';
      dirEl.textContent = dirName;
      head.appendChild(dirEl);
    }

    if (file.status) {
      const st = statusMeta(file.status);
      const stEl = document.createElement('span');
      stEl.className = `tree-status ts-${st.cls}`;
      stEl.title = st.label;
      stEl.textContent = st.short;
      head.appendChild(stEl);
    }

    const cntEl = document.createElement('span');
    cntEl.className = 'gs-file-count';
    cntEl.textContent = file.truncatedInFile ? `${file.matches.length}+` : String(file.matches.length);
    head.appendChild(cntEl);

    head.addEventListener('click', () => {
      if (gsCollapsedFiles.has(file.path)) gsCollapsedFiles.delete(file.path);
      else gsCollapsedFiles.add(file.path);
      renderGlobalSearchResults();
    });
    group.appendChild(head);

    if (!isCollapsed) {
      const list = document.createElement('div');
      list.className = 'gs-match-list';
      for (const m of file.matches) {
        const matchKey = `${file.path}::${m.lineNo}`;
        const row = document.createElement('div');
        row.className = `gs-match-row ${gsActiveMatchKey === matchKey ? 'selected' : ''}`;
        row.title = `${file.path}:${m.lineNo}:${m.column}`;

        const lno = document.createElement('span');
        lno.className = 'gs-lno';
        lno.textContent = String(m.lineNo);

        const snippet = document.createElement('span');
        snippet.className = 'gs-snippet';
        appendHighlightedText(snippet, m.preview || ' ', m.ranges);

        const openBtn = document.createElement('button');
        openBtn.type = 'button';
        openBtn.className = 'gs-open-btn';
        openBtn.title = '在编辑器中打开并定位到此行';
        openBtn.textContent = '↗';
        openBtn.addEventListener('click', (e) => {
          e.stopPropagation();
          void openFileInHost(file.path, m.lineNo);
        });

        row.append(lno, snippet, openBtn);
        row.addEventListener('click', () => {
          gsActiveMatchKey = matchKey;
          globalSearchResults.querySelectorAll('.gs-match-row.selected').forEach((n) => n.classList.remove('selected'));
          row.classList.add('selected');
          void jumpToGlobalSearchMatch(file.path, m.lineNo);
        });
        row.addEventListener('dblclick', () => {
          void openFileInHost(file.path, m.lineNo);
        });
        list.appendChild(row);
      }
      group.appendChild(list);
    }

    frag.appendChild(group);
  }
  globalSearchResults.appendChild(frag);
}

async function jumpToGlobalSearchMatch(filePath: string, lineNo: number) {
  const focusSpec = {
    filePath,
    lineNo,
    query: globalSearchInput.value.trim(),
    caseSensitive: gsCaseSensitive,
    wholeWord: gsWholeWord,
    useRegex: gsUseRegex,
  };
  pendingBlameFocus = focusSpec;

  if (fileViewMode !== 'blame') {
    setFileViewMode('blame', true);
  }

  const sameFile = selectedTreeFile === filePath;
  selectedTreeFile = filePath;
  activeFilePathEl.textContent = filePath;
  activeFilePathEl.title = filePath;
  btnOpenTreeFile.classList.remove('hidden');
  projectTreeEl.querySelectorAll<HTMLElement>('.tree-node[data-file-path]').forEach((node) => {
    node.classList.toggle('selected', node.dataset.filePath === filePath);
  });

  if (sameFile && focusBlameLine(lineNo, focusSpec)) {
    pendingBlameFocus = null;
    return;
  }

  await loadFileBlame(filePath, lineNo);
}

async function runGlobalContentSearch() {
  const root = state.overview?.repoRoot;
  if (!root) return;
  const query = globalSearchInput.value;
  if (!query.trim()) {
    gsReqSeq += 1;
    gsResults = null;
    renderGlobalSearchResults();
    return;
  }

  const reqId = ++gsReqSeq;
  globalSearchSummary.textContent = '全局检索中…';
  globalSearchResults.innerHTML = '<div class="empty-hint">正在全局检索仓库代码…</div>';

  const data = await callServerRaw(
    'app_search_content',
    {
      repoPath: root,
      query,
      caseSensitive: gsCaseSensitive,
      wholeWord: gsWholeWord,
      useRegex: gsUseRegex,
      includeGlob: globalSearchInclude.value.trim() || undefined,
      excludeGlob: globalSearchExclude.value.trim() || undefined,
      maxMatches: 300,
    },
    { silentError: true },
  );

  if (reqId !== gsReqSeq || state.overview?.repoRoot !== root) return;
  if (!data || typeof data.__error === 'string') {
    const errText = (data && typeof data.__error === 'string' && data.__error) || '全局检索失败';
    globalSearchSummary.textContent = '检索失败';
    globalSearchResults.innerHTML = `<div class="graph-feedback-box is-error"><div class="graph-feedback-msg">${escapeHtml(
      errText,
    )}</div></div>`;
    return;
  }

  gsResults = (data as unknown as ContentSearchResult) || { query, files: [], totalFiles: 0, totalMatches: 0, truncated: false };
  gsCollapsedFiles.clear();
  gsActiveMatchKey = '';
  renderGlobalSearchResults();
}

async function loadFileBlame(filePath: string, focusLine?: number) {
  const root = state.overview?.repoRoot;
  if (!root) return;
  const reqId = ++blameReqSeq;
  blameContainer.innerHTML = '<div class="empty-hint">正在分析逐行追溯…</div>';
  const args: Record<string, unknown> = { repoPath: root, filePath };
  if (focusLine && focusLine > 0) args.focusLine = focusLine;
  const data = await callServer('app_get_blame', args);
  if (reqId !== blameReqSeq || state.overview?.repoRoot !== root) return;
  const lines = (data?.lines as BlameLine[] | undefined) || [];
  if (lines.length === 0) {
    blameContainer.innerHTML = '<div class="empty-hint">该文件暂无追溯记录（可能为二进制文件、空文件或尚未提交）</div>';
    codeFind.refreshForContainer(blameContainer, { autoScroll: false });
    return;
  }

  blameContainer.innerHTML = '';
  const frag = document.createDocumentFragment();
  let prevSha = '';

  for (const l of lines) {
    const row = document.createElement('div') as HTMLElement & { __blameMeta?: NonNullable<typeof pinnedContext> };
    row.className = 'blame-row';
    row.dataset.lineNo = String(l.lineNo);

    const pinnedInfo: NonNullable<typeof pinnedContext> = {
      mode: 'blame',
      sha: l.sha,
      shortSha: l.shortSha,
      author: l.author,
      relativeDate: l.relativeDate,
      summary: l.summary,
      filePath,
      lineNo: l.lineNo,
      isUncommitted: l.isUncommitted,
    };
    row.__blameMeta = pinnedInfo;

    const heat = document.createElement('div');
    heat.className = `blame-heat ${heatClass(l.timestamp, l.isUncommitted)}`;

    const gutter = document.createElement('div');
    gutter.className = `blame-gutter ${l.sha === prevSha ? 'same' : ''}`;
    gutter.innerHTML = `<span class="truncate">${escapeHtml(l.author)}</span><span style="flex-shrink:0">${escapeHtml(
      l.relativeDate,
    )}</span>`;
    gutter.title = `作者：${l.author} · ${l.relativeDate} · 提交号：${l.shortSha}\n说明：${l.summary}`;

    const lno = document.createElement('div');
    lno.className = 'blame-lno';
    lno.textContent = String(l.lineNo);

    const code = document.createElement('div');
    code.className = 'blame-code';
    code.textContent = l.code || ' ';

    row.append(heat, gutter, lno, code);
    row.addEventListener('click', () => {
      blameContainer.querySelectorAll('.blame-row.selected, .blame-row.search-target').forEach((n) => {
        n.classList.remove('selected', 'search-target');
      });
      row.classList.add('selected');
      updatePinnedBlame(pinnedInfo);
    });

    frag.appendChild(row);
    prevSha = l.sha;
  }
  blameContainer.appendChild(frag);
  codeFind.refreshForContainer(blameContainer, { autoScroll: false });

  const pending = pendingBlameFocus;
  if (pending && pending.filePath === filePath) {
    pendingBlameFocus = null;
    if (focusBlameLine(pending.lineNo, pending)) {
      return;
    }
  }

  const first = lines[0];
  updatePinnedBlame({
    mode: 'blame',
    sha: first.sha,
    shortSha: first.shortSha,
    author: first.author,
    relativeDate: first.relativeDate,
    summary: first.summary,
    filePath,
    lineNo: first.lineNo,
    isUncommitted: first.isUncommitted,
  });
}

async function loadFileHistory(filePath: string) {
  const root = state.overview?.repoRoot;
  if (!root) return;
  const reqId = ++fileHistoryReqSeq;
  fileHistoryList.innerHTML = '<div class="empty-hint">正在加载文件提交历史…</div>';
  const data = await callServer('app_get_graph', { repoPath: root, allBranches: false, filePath, limit: 70 });
  if (reqId !== fileHistoryReqSeq || state.overview?.repoRoot !== root) return;
  const commits = (data?.commits as GitCommitItem[] | undefined) || [];
  fileHistoryList.innerHTML = '';
  if (commits.length === 0) {
    fileHistoryList.innerHTML = '<div class="empty-hint">该文件暂无历史提交记录</div>';
    return;
  }
  for (const c of commits) {
    const row = document.createElement('div');
    row.className = 'row-item';
    row.innerHTML = `<div class="row-main"><div class="row-top"><span class="graph-sha">${c.shortSha}</span><span class="truncate">${escapeHtml(
      c.subject,
    )}</span></div><div class="row-sub"><span>${escapeHtml(c.author)}</span><span>${escapeHtml(c.relativeDate)}</span></div></div>`;
    row.addEventListener('click', async () => {
      const diffReqId = ++fileHistDiffReqSeq;
      fileHistoryList.querySelectorAll('.row-item.selected').forEach((n) => n.classList.remove('selected'));
      row.classList.add('selected');
      updatePinnedBlame({
        mode: 'commit',
        sha: c.sha,
        shortSha: c.shortSha,
        author: c.author,
        relativeDate: c.relativeDate,
        summary: c.subject,
        filePath,
      });
      const histCacheKey = `${root}::${c.sha}::${filePath}`;
      const hit = getCachedCommitDetail(histCacheKey);
      if (hit) {
        lastFileHistDiffText = hit.diff;
        dirtyDiffViews.delete('fileHist');
        renderDiffInto(fileHistDiffView, hit.diff);
        return;
      }
      const detail = await callServer('app_get_commit_detail', {
        repoPath: root,
        sha: c.sha,
        onlyFile: filePath,
        diffOnly: true,
      });
      if (diffReqId !== fileHistDiffReqSeq || state.overview?.repoRoot !== root) return;
      if (detail && typeof detail.diff === 'string') {
        setCachedCommitDetail(histCacheKey, {
          meta: undefined,
          files: [],
          diff: detail.diff,
          truncated: Boolean(detail.truncated),
        });
        lastFileHistDiffText = detail.diff;
        dirtyDiffViews.delete('fileHist');
        renderDiffInto(fileHistDiffView, detail.diff);
      }
    });
    fileHistoryList.appendChild(row);
  }
}

async function loadTreeFileDiff(filePath: string) {
  const root = state.overview?.repoRoot;
  if (!root) return;
  const reqId = ++treeFileDiffReqSeq;
  treeFileDiffView.className = 'diff-view empty';
  treeFileDiffView.textContent = '正在加载工作区差异…';
  const data = await callServer('app_get_working_diff', { repoPath: root, filePath, staged: false });
  if (reqId !== treeFileDiffReqSeq || state.overview?.repoRoot !== root) return;
  if (data && typeof data.diff === 'string') {
    lastTreeFileDiffText = data.diff;
    renderDiffInto(treeFileDiffView, data.diff);
  }
}

// ============================================================
// 标签 4：130+ 分支分组搜索、清理、贮藏栈、标签与 Reflog 后悔药
// ============================================================
async function loadRefs() {
  const root = state.overview?.repoRoot;
  if (!root) return;
  await ensureRefsLoaded(root, { force: refsLoadedForRepo !== root });
}

function getLocalBranchGroupKey(name: string): string {
  if (PROTECTED_BRANCH_NAMES.has(name)) return '核心 / 主干分支';
  const slashIdx = name.indexOf('/');
  if (slashIdx > 0) return `${name.slice(0, slashIdx)}/*`;
  const sepMatch = name.match(/^([a-zA-Z0-9]+)[-_]/);
  if (sepMatch) return `${sepMatch[1]}-*`;
  return '其他本地分支';
}

function createLocalBranchRow(b: LocalBranchItem, data: RefsPayload): HTMLElement {
  const row = document.createElement('div');
  row.className = `row-item ref-row ${b.current ? 'selected' : ''}`;
  const curBadge = b.current ? '<span class="ref-badge ref-head">当前</span>' : '';
  const mergedBadge = !b.current && b.merged ? '<span class="merged-badge" title="该分支提交已合入当前分支">已合并</span>' : '';
  const syncBadges = buildBranchSyncBadgesHtml(b);
  row.innerHTML = `<div class="ref-row-head"><div class="ref-row-title">${curBadge}${mergedBadge}${syncBadges}<span class="ref-branch-name truncate" title="${escapeHtml(
    b.name,
  )}">${escapeHtml(b.name)}</span></div><div class="ref-row-meta"><span class="graph-sha">${b.shortSha}</span><span class="ref-rel-time">${escapeHtml(
    b.relativeDate,
  )}</span></div></div><div class="ref-row-foot"><span class="ref-row-subject truncate" title="${escapeHtml(
    b.subject,
  )}">${escapeHtml(b.subject)}</span></div>`;

  const acts = document.createElement('div');
  acts.className = 'btn-row compact ref-row-actions';
  const cp = document.createElement('button');
  cp.className = 'btn ghost xs';
  cp.textContent = '复制';
  cp.title = `复制分支名：${b.name}`;
  cp.addEventListener('click', (e) => {
    e.stopPropagation();
    void copyToClipboard(b.name, '分支名');
  });
  acts.appendChild(cp);

  if (!b.current) {
    const sw = document.createElement('button');
    sw.className = 'btn ghost xs';
    sw.textContent = '切换';
    sw.addEventListener('click', (e) => {
      e.stopPropagation();
      void runGitAction('checkout', b.name);
    });
    const mg = document.createElement('button');
    mg.className = 'btn secondary xs';
    mg.textContent = '合并到当前';
    mg.title = `将分支 ${b.name} 合并到当前分支`;
    mg.addEventListener('click', (e) => {
      e.stopPropagation();
      void runGitAction('merge_branch', b.name);
    });
    const del = document.createElement('button');
    del.className = 'btn danger xs';
    del.textContent = deleteBranchConfirm === b.name ? '确认删除?' : '删除';
    del.title = `删除本地已合并分支 ${b.name}`;
    del.addEventListener('click', (e) => {
      e.stopPropagation();
      if (deleteBranchConfirm !== b.name) {
        deleteBranchConfirm = b.name;
        renderBranchesList(data);
        window.setTimeout(() => {
          if (deleteBranchConfirm === b.name) {
            deleteBranchConfirm = null;
            if (lastRefsData) renderBranchesList(lastRefsData);
          }
        }, 4000);
        return;
      }
      deleteBranchConfirm = null;
      void runGitAction('delete_branch', b.name);
    });
    acts.append(sw, mg, del);
  }
  row.querySelector('.ref-row-foot')!.appendChild(acts);
  return row;
}

function createRemoteBranchRow(rb: RemoteBranchItem): HTMLElement {
  const row = document.createElement('div');
  row.className = 'row-item ref-row';
  row.innerHTML = `<div class="ref-row-head"><div class="ref-row-title"><span class="ref-badge ref-remote">远程</span><span class="ref-branch-name remote truncate" title="${escapeHtml(
    rb.name,
  )}">${escapeHtml(rb.name)}</span></div><div class="ref-row-meta"><span class="graph-sha">${escapeHtml(
    rb.shortSha,
  )}</span><span class="ref-rel-time">${escapeHtml(rb.relativeDate)}</span></div></div><div class="ref-row-foot"><span class="ref-row-subject truncate" title="${escapeHtml(
    rb.subject,
  )}">${escapeHtml(rb.subject)}</span></div>`;
  const acts = document.createElement('div');
  acts.className = 'btn-row compact ref-row-actions';
  const cp = document.createElement('button');
  cp.className = 'btn ghost xs';
  cp.textContent = '复制';
  cp.title = `复制分支名：${rb.shortName}`;
  cp.addEventListener('click', (e) => {
    e.stopPropagation();
    void copyToClipboard(rb.shortName, '分支名');
  });
  const btn = document.createElement('button');
  btn.className = 'btn ghost xs';
  btn.textContent = '检出到本地';
  btn.addEventListener('click', () => void runGitAction('checkout', rb.name));
  acts.append(cp, btn);
  row.querySelector('.ref-row-foot')!.appendChild(acts);
  return row;
}

function renderBranchesList(data: RefsPayload) {
  const q = branchSearchInput.value.trim().toLowerCase();
  const onlyMerged = branchFilterMode === 'merged';
  const locals = data.localBranches.filter((b) => {
    if (onlyMerged && (!b.merged || b.current)) return false;
    if (!q) return true;
    return b.name.toLowerCase().includes(q) || b.subject.toLowerCase().includes(q);
  });
  const remotes = onlyMerged
    ? []
    : data.remoteBranches.filter((rb) => {
        if (!q) return true;
        return rb.name.toLowerCase().includes(q) || rb.subject.toLowerCase().includes(q);
      });

  refsBranchCount.textContent = `本地 ${data.localBranches.length} · 远程 ${data.remoteBranches.length}`;
  branchesList.innerHTML = '';

  if (locals.length === 0 && remotes.length === 0) {
    branchesList.innerHTML = '<div class="empty-hint">没有匹配的分支</div>';
  } else if (branchViewMode === 'flat') {
    for (const b of locals) {
      branchesList.appendChild(createLocalBranchRow(b, data));
    }
    for (const rb of remotes) {
      branchesList.appendChild(createRemoteBranchRow(rb));
    }
  } else {
    // Prefix-grouped collapsible view
    const rawGroups = new Map<string, LocalBranchItem[]>();
    for (const b of locals) {
      const k = getLocalBranchGroupKey(b.name);
      if (!rawGroups.has(k)) rawGroups.set(k, []);
      rawGroups.get(k)!.push(b);
    }

    // Merge singleton prefix-* groups into '其他本地分支' so there are no 1-item groups
    const groupedLocals = new Map<string, LocalBranchItem[]>();
    for (const [k, items] of rawGroups.entries()) {
      const finalKey = k !== '核心 / 主干分支' && k !== '其他本地分支' && items.length < 2 ? '其他本地分支' : k;
      if (!groupedLocals.has(finalKey)) groupedLocals.set(finalKey, []);
      groupedLocals.get(finalKey)!.push(...items);
    }

    const orderedKeys = Array.from(groupedLocals.keys()).sort((a, b) => {
      if (a === '核心 / 主干分支') return -1;
      if (b === '核心 / 主干分支') return 1;
      if (a === '其他本地分支') return 1;
      if (b === '其他本地分支') return -1;
      return a.localeCompare(b);
    });

    const forceExpand = q.length > 0;
    for (const key of orderedKeys) {
      const items = groupedLocals.get(key)!;
      const isCollapsed = !forceExpand && collapsedBranchGroups.has(key);
      const hdr = document.createElement('div');
      hdr.className = 'branch-group-hdr';
      hdr.innerHTML = `<div class="branch-group-left"><svg class="tree-chevron ${
        isCollapsed ? '' : 'open'
      }" viewBox="0 0 12 12" fill="none"><path d="M4.5 2.5 8 6l-3.5 3.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg><span>${escapeHtml(
        key,
      )}</span></div><span class="muted-label">${items.length}</span>`;
      hdr.addEventListener('click', () => {
        if (collapsedBranchGroups.has(key)) collapsedBranchGroups.delete(key);
        else collapsedBranchGroups.add(key);
        renderBranchesList(data);
      });
      branchesList.appendChild(hdr);
      if (!isCollapsed) {
        for (const b of items) branchesList.appendChild(createLocalBranchRow(b, data));
      }
    }

    if (remotes.length > 0) {
      const remoteKey = '远程分支 (origin/*)';
      const isCollapsed = !forceExpand && collapsedBranchGroups.has(remoteKey);
      const hdr = document.createElement('div');
      hdr.className = 'branch-group-hdr';
      hdr.innerHTML = `<div class="branch-group-left"><svg class="tree-chevron ${
        isCollapsed ? '' : 'open'
      }" viewBox="0 0 12 12" fill="none"><path d="M4.5 2.5 8 6l-3.5 3.5" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg><span>${remoteKey}</span></div><span class="muted-label">${remotes.length}</span>`;
      hdr.addEventListener('click', () => {
        if (collapsedBranchGroups.has(remoteKey)) collapsedBranchGroups.delete(remoteKey);
        else collapsedBranchGroups.add(remoteKey);
        renderBranchesList(data);
      });
      branchesList.appendChild(hdr);
      if (!isCollapsed) {
        for (const rb of remotes) branchesList.appendChild(createRemoteBranchRow(rb));
      }
    }
  }
}

function renderRefs(data: RefsPayload) {
  lastRefsData = data;
  populateGraphBranchFilter(data);
  renderBranchesList(data);

  stashesList.innerHTML = '';
  stashDiffBox.classList.add('hidden');
  if (activeTab === 'refs' && codeFind.isOpen()) codeFind.close();
  if (data.stashes.length === 0) {
    stashesList.innerHTML = '<div class="empty-hint">暂无贮藏记录</div>';
  } else {
    for (const s of data.stashes) {
      const row = document.createElement('div');
      row.className = 'row-item ref-row stash-row';
      const idxMatch = s.ref.match(/\{(\d+)\}/);
      const shortLabel = idxMatch ? `贮藏 #${idxMatch[1]}` : s.ref;
      row.innerHTML = `<div class="ref-row-head"><div class="ref-row-title"><span class="graph-sha" title="${escapeHtml(
        s.ref,
      )}">${escapeHtml(shortLabel)}</span><span class="ref-branch-name truncate" title="${escapeHtml(
        s.message,
      )}">${escapeHtml(s.message)}</span></div><div class="ref-row-meta"><span class="ref-rel-time">${escapeHtml(
        s.relativeDate,
      )}</span></div></div><div class="ref-row-foot stash-foot"></div>`;
      const acts = document.createElement('div');
      acts.className = 'btn-row compact ref-row-actions';

      const bShow = document.createElement('button');
      bShow.className = 'btn ghost xs';
      bShow.textContent = '查看差异';
      bShow.addEventListener('click', async (e) => {
        e.stopPropagation();
        const res = await callServer('app_git_action', {
          repoPath: state.overview!.repoRoot,
          action: 'stash_show',
          target: s.ref,
        });
        if (res && typeof res.diff === 'string') {
          stashDiffBox.classList.remove('hidden');
          renderDiffInto(stashDiffBox, res.diff);
        }
      });

      const bApply = document.createElement('button');
      bApply.className = 'btn ghost xs';
      bApply.textContent = '应用';
      bApply.title = '恢复此贮藏改动，同时保留该条贮藏记录';
      bApply.addEventListener('click', (e) => {
        e.stopPropagation();
        void runGitAction('stash_apply', s.ref);
      });

      const bPop = document.createElement('button');
      bPop.className = 'btn secondary xs';
      bPop.textContent = '弹出';
      bPop.title = '恢复此贮藏改动，并从贮藏栈移除';
      bPop.addEventListener('click', (e) => {
        e.stopPropagation();
        void runGitAction('stash_pop', s.ref);
      });

      const bDrop = document.createElement('button');
      bDrop.className = 'btn danger xs';
      bDrop.textContent = dropStashConfirm === s.ref ? '确认删除?' : '删除';
      bDrop.addEventListener('click', (e) => {
        e.stopPropagation();
        if (dropStashConfirm !== s.ref) {
          dropStashConfirm = s.ref;
          renderRefs(data);
          window.setTimeout(() => {
            if (dropStashConfirm === s.ref) {
              dropStashConfirm = null;
              if (lastRefsData) renderRefs(lastRefsData);
            }
          }, 4000);
          return;
        }
        dropStashConfirm = null;
        void runGitAction('stash_drop', s.ref);
      });

      acts.append(bShow, bApply, bPop, bDrop);
      row.querySelector('.stash-foot')!.appendChild(acts);
      stashesList.appendChild(row);
    }
  }

  tagsList.innerHTML = '';
  if (data.tags.length === 0) {
    tagsList.innerHTML = '<span style="color:var(--fg-3)">暂无版本标签</span>';
  } else {
    for (const t of data.tags) {
      const chip = document.createElement('span');
      chip.className = 'tag-chip';
      chip.textContent = `${t.name}（${t.shortSha}）`;
      chip.title = `${t.subject || '点击查看该标签对应的提交差异'} · ${t.relativeDate}`;
      chip.addEventListener('click', () => {
        const fakeItem: GitCommitItem = {
          sha: t.sha || t.shortSha,
          shortSha: t.shortSha,
          parents: [],
          isMerge: false,
          isHead: false,
          author: '',
          email: '',
          timestamp: 0,
          relativeDate: t.relativeDate,
          dateStr: '',
          subject: t.subject || `标签 ${t.name}`,
          refs: [{ name: t.name, kind: 'tag' }],
        };
        selectedCommit = fakeItem;
        switchTab('graph');
        void openCommitInspector(fakeItem);
      });
      tagsList.appendChild(chip);
    }
  }
}

async function loadReflog() {
  const root = state.overview?.repoRoot;
  if (!root) return;
  reflogLoadedForRepo = root;
  reflogList.innerHTML = '<div class="empty-hint">正在读取 Reflog 操作历史…</div>';
  const res = await callServer('app_get_reflog', { repoPath: root, limit: 15 });
  lastReflogData = (res?.entries as ReflogEntry[] | undefined) || [];
  renderReflogList();
}

function renderReflogList() {
  reflogList.innerHTML = '';
  if (lastReflogData.length === 0) {
    reflogList.innerHTML = '<div class="empty-hint">暂无 Reflog 记录</div>';
    return;
  }

  for (const entry of lastReflogData) {
    const row = document.createElement('div');
    row.className = 'row-item';
    row.innerHTML = `<div class="row-main"><div class="row-top"><span class="ref-badge ref-local">${escapeHtml(
      entry.selector,
    )}</span><span class="graph-sha">${escapeHtml(entry.shortSha)}</span><span class="truncate" title="${escapeHtml(
      entry.action,
    )}">${escapeHtml(entry.action)}</span></div><div class="row-sub"><span>${escapeHtml(entry.dateStr)}</span><span>${escapeHtml(
      entry.relativeDate,
    )}</span></div></div>`;

    const acts = document.createElement('div');
    acts.className = 'btn-row compact';

    const btnRescue = document.createElement('button');
    btnRescue.className = 'btn secondary xs';
    btnRescue.textContent = '新建抢救分支';
    btnRescue.addEventListener('click', (e) => {
      e.stopPropagation();
      reflogRescueEntry = entry;
      reflogInlineLabel.textContent = `从 ${entry.selector} (${entry.shortSha}) 创建抢救分支：`;
      reflogInlineInput.value = `rescue-${entry.shortSha}`;
      reflogInlineForm.classList.remove('hidden');
      reflogInlineInput.focus();
      reflogInlineInput.select();
    });

    const btnSoft = document.createElement('button');
    btnSoft.className = 'btn ghost xs';
    btnSoft.textContent = 'Reset --soft';
    btnSoft.addEventListener('click', (e) => {
      e.stopPropagation();
      openConfirmDialog({
        title: '确认软回退 (Reset --soft)',
        message: `确认将当前分支指针软回退到 ${entry.selector} (${entry.shortSha}) 吗？`,
        extra: `操作记录：${entry.action}\n说明：工作区和暂存区的改动都会保留。`,
        okLabel: '确认 Reset --soft',
        danger: true,
        onConfirm: async () => {
          await runGitAction('reset_soft', entry.sha);
        },
      });
    });

    const btnHard = document.createElement('button');
    btnHard.className = 'btn danger xs';
    btnHard.textContent = 'Reset --hard';
    btnHard.addEventListener('click', (e) => {
      e.stopPropagation();
      openConfirmDialog({
        title: '危险操作确认：Reset --hard',
        message: `警告：Reset --hard 到 ${entry.selector} (${entry.shortSha}) 将直接丢弃当前工作区与暂存区所有未提交改动！`,
        extra: `目标记录：${entry.action}\n提示：提交历史仍可通过 Reflog 找回，但未提交改动将永久丢失。`,
        okLabel: '我已确认，执行 Reset --hard',
        danger: true,
        onConfirm: async () => {
          await runGitAction('reset_hard', entry.sha);
        },
      });
    });

    acts.append(btnRescue, btnSoft, btnHard);
    row.appendChild(acts);
    reflogList.appendChild(row);
  }
}

// ============================================================
// 双分支发版对比抽屉
// ============================================================
function populateCompareSelects(refs: RefsPayload) {
  const curBranch = state.overview?.branch || '';
  const allRefs: Array<{ value: string; label: string; group: 'local' | 'remote' }> = [
    ...refs.localBranches.map((b) => ({
      value: b.name,
      label: b.current ? `${b.name} (当前)` : b.name,
      group: 'local' as const,
    })),
    ...refs.remoteBranches.map((rb) => ({
      value: rb.name,
      label: rb.name,
      group: 'remote' as const,
    })),
  ];

  const fillSelect = (sel: HTMLSelectElement) => {
    const prev = sel.value;
    sel.innerHTML = '';
    const localGrp = document.createElement('optgroup');
    localGrp.label = '本地分支';
    const remoteGrp = document.createElement('optgroup');
    remoteGrp.label = '远程分支';

    for (const item of allRefs) {
      const opt = document.createElement('option');
      opt.value = item.value;
      opt.textContent = item.label;
      if (item.group === 'local') localGrp.appendChild(opt);
      else remoteGrp.appendChild(opt);
    }
    if (localGrp.children.length > 0) sel.appendChild(localGrp);
    if (remoteGrp.children.length > 0) sel.appendChild(remoteGrp);
    if (prev && allRefs.some((r) => r.value === prev)) sel.value = prev;
  };

  fillSelect(compareBaseSelect);
  fillSelect(compareTargetSelect);

  const hasRef = (name: string) => allRefs.some((r) => r.value === name);
  if (!compareBaseSelect.value) {
    compareBaseSelect.value =
      ['base', 'origin/base', 'main', 'origin/main', 'master', 'origin/master'].find(hasRef) ||
      allRefs[0]?.value ||
      '';
  }
  if (!compareTargetSelect.value || compareTargetSelect.value === compareBaseSelect.value) {
    const picked =
      ['master', 'origin/master', 'main', 'origin/main', curBranch].find(
        (n) => n && n !== compareBaseSelect.value && hasRef(n),
      ) || allRefs.find((r) => r.value !== compareBaseSelect.value)?.value;
    if (picked) compareTargetSelect.value = picked;
  }
}

async function openCompareDrawer() {
  const root = state.overview?.repoRoot;
  if (!root) return;
  codeFind.close();
  compareDrawer.classList.remove('hidden');
  flushDirtyDiffView('compare');
  btnCompareAiReport.classList.toggle('hidden', !canSendMessage);
  const refs = await ensureRefsLoaded(root);
  if (refs) {
    populateCompareSelects(refs);
  }
  if (compareBaseSelect.value && compareTargetSelect.value) {
    await runBranchCompare();
  }
}

async function runBranchCompare() {
  const root = state.overview?.repoRoot;
  const baseRef = compareBaseSelect.value;
  const compareRef = compareTargetSelect.value;
  if (!root || !baseRef || !compareRef) return;
  const reqId = ++branchCompareReqSeq;

  compareSummaryBar.classList.remove('hidden');
  compareSummaryBar.textContent = `正在对比 ${baseRef}..${compareRef}…`;
  compareCommitsList.innerHTML = '<div class="empty-hint">加载提交中…</div>';
  compareFilesList.innerHTML = '<div class="empty-hint">加载差异文件中…</div>';
  compareDiffFileTitle.textContent = '点击上方受影响文件预览代码差异';
  compareFileDiffView.className = 'diff-view empty';
  compareFileDiffView.textContent = '点击上方受影响文件可预览双分支代码差异';
  lastCompareDiffText = '';

  const data = (await callServer('app_compare_branches', {
    repoPath: root,
    baseRef,
    compareRef,
  })) as ComparePayload | null;
  if (reqId !== branchCompareReqSeq || state.overview?.repoRoot !== root) return;
  if (!data) {
    compareSummaryBar.textContent = '对比失败，请检查所选分支是否存在';
    return;
  }
  lastCompareData = data;
  selectedCompareFile = null;
  renderCompareResult();
}

function renderCompareResult() {
  const data = lastCompareData;
  if (!data) return;

  const hideMerges = chkCompareHideMerges.checked;
  const visibleCommits = hideMerges ? data.commits.filter((c) => !c.isMerge) : data.commits;
  compareCommitCount.textContent = `${visibleCommits.length}${data.totalCommits > data.commits.length ? ` / ${data.totalCommits}` : ''}`;
  compareFileCount.textContent = String(data.files.length);

  compareSummaryBar.classList.remove('hidden');
  compareSummaryBar.innerHTML = `<span><strong>${escapeHtml(data.compareRef)}</strong> 尚未合入 <strong>${escapeHtml(
    data.baseRef,
  )}</strong>：</span><span class="ref-badge ref-local">${data.totalCommits} 个提交</span><span class="ref-badge ref-head">${
    data.files.length
  } 个文件</span><span class="stat-add">+${data.totalAdditions}</span><span class="stat-del">-${data.totalDeletions}</span>${
    data.reverseCommits > 0
      ? `<span class="muted-label">（注：${escapeHtml(data.baseRef)} 另有 ${data.reverseCommits} 个提交尚未合入 ${escapeHtml(
          data.compareRef,
        )}）</span>`
      : ''
  }`;

  compareCommitsList.innerHTML = '';
  if (visibleCommits.length === 0) {
    compareCommitsList.innerHTML = `<div class="empty-hint">${escapeHtml(data.compareRef)} 暂无尚未合入 ${escapeHtml(
      data.baseRef,
    )} 的提交</div>`;
  } else {
    for (const c of visibleCommits) {
      const row = document.createElement('div');
      row.className = 'row-item';
      const mergeBadge = c.isMerge ? '<span class="merge-badge">合并</span>' : '';
      row.innerHTML = `<div class="row-main"><div class="row-top"><span class="graph-sha">${c.shortSha}</span>${mergeBadge}<span class="truncate">${escapeHtml(
        c.subject,
      )}</span></div><div class="row-sub"><span>${escapeHtml(c.author)}</span><span>${escapeHtml(c.dateStr)}</span></div></div>`;
      compareCommitsList.appendChild(row);
    }
  }

  compareDirChips.innerHTML = '';
  for (const d of data.dirSummary.slice(0, 12)) {
    const chip = document.createElement('span');
    chip.className = 'dir-chip';
    chip.textContent = `${d.dir} (${d.fileCount})`;
    chip.title = `${d.dir}：${d.fileCount} 个文件，+${d.additions} / -${d.deletions}`;
    compareDirChips.appendChild(chip);
  }

  compareFilesList.innerHTML = '';
  if (data.files.length === 0) {
    compareFilesList.innerHTML = '<div class="empty-hint">两分支代码无文件差异</div>';
  } else {
    for (const f of data.files) {
      const row = document.createElement('div');
      row.className = `row-item ${selectedCompareFile === f.path ? 'selected' : ''}`;
      const name = f.path.split('/').pop() || f.path;
      const ext = extBadge(name);
      row.innerHTML = `<div class="row-main"><div class="row-top"><span class="ext-tag ${ext.cls}">${ext.text}</span><span class="truncate" title="${escapeHtml(
        f.path,
      )}">${escapeHtml(f.path)}</span></div></div><div class="btn-row compact"><span class="stat-add">+${
        f.additions
      }</span><span class="stat-del">-${f.deletions}</span></div>`;
      row.addEventListener('click', async () => {
        const reqRoot = state.overview?.repoRoot;
        if (!reqRoot) return;
        const diffReqId = ++compareFileDiffReqSeq;
        selectedCompareFile = f.path;
        compareDiffFileTitle.textContent = f.path;
        compareDiffFileTitle.title = f.path;
        compareFilesList.querySelectorAll('.row-item.selected').forEach((n) => n.classList.remove('selected'));
        row.classList.add('selected');
        compareFileDiffView.className = 'diff-view empty';
        compareFileDiffView.textContent = '正在加载文件对比差异…';
        const res = await callServer('app_compare_branches', {
          repoPath: reqRoot,
          baseRef: data.baseRef,
          compareRef: data.compareRef,
          filePath: f.path,
        });
        if (diffReqId !== compareFileDiffReqSeq || state.overview?.repoRoot !== reqRoot) return;
        if (res && typeof res.diff === 'string') {
          lastCompareDiffText = res.diff;
          renderDiffInto(compareFileDiffView, res.diff);
        }
      });
      compareFilesList.appendChild(row);
    }
  }
}

// ============================================================
// 通用动作执行与导航切换
// ============================================================
async function runGitAction(action: string, target?: string, message?: string, extra?: Record<string, unknown>) {
  const root = state.overview?.repoRoot;
  if (!root) return;
  const proxyHint = bypassProxy ? '（直连，已绕过本地代理）' : '';
  if (action === 'pull') showToast(`正在拉取最新代码${proxyHint}…`);
  else if (action === 'push') showToast(`正在推送到远程${proxyHint}…`);
  else if (action === 'fetch') showToast(`正在同步远程分支${proxyHint}…`);
  else if (action === 'commit_push') showToast(`正在提交并推送${proxyHint}…`);
  else if (action === 'checkout' && target) showToast(`正在切换到分支：${target}…`);
  else if (action === 'stash_checkout' && target) showToast(`正在贮藏改动并切换到：${target}…`);

  const res = await callServer('app_git_action', {
    repoPath: root,
    action,
    target,
    message,
    bypassProxy,
    ...(extra || {}),
  });
  if (!res) return;
  if (res.overview !== undefined) {
    const shouldAutoSync = ['checkout', 'stash_checkout', 'create_branch', 'create_branch_at'].includes(action);
    renderOverview(res as unknown as InitialSnapshot, { skipAutoSync: !shouldAutoSync });
  }
  else if (res.partialError) showToast(String(res.warning || res.notice || res.partialError), true);
  if (res.refs) renderRefs(res.refs as RefsPayload);
  if (branchPopoverOpen) renderBranchPopoverList();

  if (res.conflict) {
    showToast(typeof res.notice === 'string' ? res.notice : '操作产生冲突，已切换到工作区变更', true);
    switchTab('changes');
    const firstConflict = (state.overview?.changes || []).find((c) => c.conflicted);
    if (firstConflict) {
      selectedWorkingFile = firstConflict.path;
      workingConflictRawMode = false;
      renderChangesList(state.overview?.changes || [], { preserveDiff: true });
      void loadConflictResolver(firstConflict.path);
    }
    return;
  }

  if (
    [
      'commit',
      'commit_staged',
      'commit_push',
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
      'pull',
      'push',
      'fetch',
      'create_tag',
      'create_tag_at',
    ].includes(action)
  ) {
    if (action === 'commit' || action === 'commit_staged' || action === 'commit_push') {
      commitMsg.value = '';
      commitMsg.rows = 2;
      preCommitWarnBar.classList.add('hidden');
      pendingCommitAction = null;
    }
    graphLoadedForRepo = '';
    treeLoadedForRepo = '';
    reflogLoadedForRepo = '';
    dirEntriesCache.clear();
    if (activeTab === 'graph') void loadCommitGraph(false);
    if (activeTab === 'tree') void loadProjectTree();
    if (activeTab === 'refs' && reflogOpen) void loadReflog();
  }
}

function switchTab(tab: typeof activeTab) {
  codeFind.close();
  activeTab = tab;
  document.querySelectorAll('.tab').forEach((b) => b.classList.toggle('active', b.getAttribute('data-tab') === tab));
  (['graph', 'tree', 'changes', 'refs'] as const).forEach((t) => el(`tab-${t}`).classList.toggle('hidden', t !== tab));

  // Flush any deferred diff layout/wrap re-renders for the newly visible tab
  if (tab === 'graph') flushDirtyDiffView('commit');
  else if (tab === 'changes') flushDirtyDiffView('working');
  else if (tab === 'tree') {
    if (fileViewMode === 'history') flushDirtyDiffView('fileHist');
    else if (fileViewMode === 'diff') flushDirtyDiffView('treeFile');
  }

  const root = state.overview?.repoRoot;
  if (!root) return;
  if (tab === 'graph' && graphLoadedForRepo !== root) void loadCommitGraph(false);
  else if (tab === 'tree' && treeLoadedForRepo !== root) void loadProjectTree();
  else if (tab === 'refs' && refsLoadedForRepo !== root) void loadRefs();
}

// ============================================================
// 事件绑定
// ============================================================
document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    const t = btn.getAttribute('data-tab') as typeof activeTab;
    if (t) switchTab(t);
  });
});

const btnRefreshEl = el<HTMLButtonElement>('btnRefresh');
btnRefreshEl.addEventListener('click', async () => {
  btnRefreshEl.classList.remove('spinning');
  void btnRefreshEl.offsetWidth;
  btnRefreshEl.classList.add('spinning');
  window.setTimeout(() => btnRefreshEl.classList.remove('spinning'), 600);
  graphLoadedForRepo = '';
  treeLoadedForRepo = '';
  refsLoadedForRepo = '';
  reflogLoadedForRepo = '';
  dirEntriesCache.clear();
  const data = await callServer('app_get_overview', { repoPath: state.overview?.repoRoot });
  if (data) {
    renderOverview(data as unknown as InitialSnapshot, { skipAutoSync: true });
    switchTab(activeTab);
    showToast('仓库状态已刷新，正在后台同步远端…');
    if (state.overview?.repoRoot) {
      void syncRemoteStatus(state.overview.repoRoot, { force: true, notify: false });
    }
  }
});

function resetRepoSelections() {
  codeFind.close();
  graphReqSeq += 1;
  workingDiffReqSeq += 1;
  commitDetailReqSeq += 1;
  blameReqSeq += 1;
  fileHistoryReqSeq += 1;
  fileHistDiffReqSeq += 1;
  treeFileDiffReqSeq += 1;
  branchCompareReqSeq += 1;
  compareFileDiffReqSeq += 1;
  selectedWorkingFile = null;
  selectedWorkingStaged = false;
  selectedTreeFile = null;
  selectedCommit = null;
  lastWorkingDiffState = null;
  lastCommitDiffText = '';
  lastFileHistDiffText = '';
  lastTreeFileDiffText = '';
  commitMetaBar.classList.add('hidden');
  commitActionBar.classList.add('hidden');
  commitInlineForm.classList.add('hidden');
  preCommitWarnBar.classList.add('hidden');
  pendingCommitAction = null;
  expandedDirs.clear();
  dirEntriesCache.clear();
  treeSearchFiles = null;
  treeFilterInput.value = '';
  gsReqSeq += 1;
  gsResults = null;
  gsCollapsedFiles.clear();
  gsActiveMatchKey = '';
  pendingBlameFocus = null;
  globalSearchInput.value = '';
  updateGsClearBtn();
  renderGlobalSearchResults();
  graphLocalBranchesCache = [];
  graphRemoteBranchesCache = [];
  graphAuthorDatalist.innerHTML = '';
  graphLastError = '';
  graphScannedTotal = 0;
  resetGraphFilters();
  graphLoadedForRepo = '';
  treeLoadedForRepo = '';
  refsLoadedForRepo = '';
  reflogLoadedForRepo = '';
}

el<HTMLButtonElement>('btnPickRepo').addEventListener('click', async () => {
  const reqId = ++repoSwitchReqSeq;
  const data = await callServer('app_pick_repo', {});
  if (data && reqId === repoSwitchReqSeq) {
    resetRepoSelections();
    renderOverview(data as unknown as InitialSnapshot);
    switchTab(activeTab);
  }
});

repoSelect.addEventListener('change', async () => {
  const targetRepo = repoSelect.value;
  if (!targetRepo) return;
  const reqId = ++repoSwitchReqSeq;
  resetRepoSelections();
  const data = await callServer('app_get_overview', { repoPath: targetRepo, persist: true });
  if (data && reqId === repoSwitchReqSeq) {
    renderOverview(data as unknown as InitialSnapshot);
    switchTab(activeTab);
  }
});

// Graph filters & scroll-to-load-more
scopeAllBtn.addEventListener('click', () => {
  graphAllBranches = true;
  selectedGraphBranch = '';
  closeGraphBranchPopover();
  updateGraphFilterIndicator();
  void loadCommitGraph(false);
});
scopeCurrentBtn.addEventListener('click', () => {
  graphAllBranches = false;
  selectedGraphBranch = '';
  closeGraphBranchPopover();
  updateGraphFilterIndicator();
  void loadCommitGraph(false);
});
graphSearchInput.addEventListener('input', () => {
  btnGraphSearchClear.classList.toggle('hidden', !graphSearchInput.value);
});
graphSearchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    void loadCommitGraph(false);
  } else if (e.key === 'Escape' && graphSearchInput.value) {
    graphSearchInput.value = '';
    updateGraphFilterIndicator();
    void loadCommitGraph(false);
  }
});
btnGraphSearchClear.addEventListener('click', () => {
  graphSearchInput.value = '';
  updateGraphFilterIndicator();
  void loadCommitGraph(false);
  graphSearchInput.focus();
});
btnToggleGraphFilters.addEventListener('click', () => {
  graphAdvancedOpen = !graphAdvancedOpen;
  graphAdvancedBar.classList.toggle('hidden', !graphAdvancedOpen);
  if (!graphAdvancedOpen) {
    closeGraphBranchPopover();
  } else if (state.overview?.repoRoot) {
    void ensureRefsLoaded(state.overview.repoRoot);
  }
});
btnGraphBranchPicker.addEventListener('click', (e) => {
  e.stopPropagation();
  graphBranchPopOpen = !graphBranchPopOpen;
  graphBranchPopover.classList.toggle('hidden', !graphBranchPopOpen);
  if (graphBranchPopOpen) {
    graphBranchPopSearch.value = '';
    renderGraphBranchPopover();
    if (state.overview?.repoRoot && refsLoadedForRepo !== state.overview.repoRoot) {
      void ensureRefsLoaded(state.overview.repoRoot);
    }
    window.setTimeout(() => graphBranchPopSearch.focus(), 20);
  }
});
graphBranchPopSearch.addEventListener('input', () => renderGraphBranchPopover());
graphBranchPopSearch.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeGraphBranchPopover();
    btnGraphBranchPicker.focus();
  } else if (e.key === 'Enter') {
    const firstItem = graphBranchPopList.querySelector<HTMLButtonElement>('.adv-branch-pop-item');
    firstItem?.click();
  }
});
document.addEventListener('click', (e) => {
  if (graphBranchPopOpen && !graphBranchPicker.contains(e.target as Node)) {
    closeGraphBranchPopover();
  }
});
graphDatePreset.addEventListener('change', () => {
  const val = graphDatePreset.value;
  if (!val) return;
  const now = new Date();
  const today = formatLocalDateYmd(now);
  if (val === 'year') {
    graphSinceInput.value = `${now.getFullYear()}-01-01`;
    graphUntilInput.value = today;
  } else {
    const days = val === '7d' ? 7 : val === '30d' ? 30 : 90;
    const start = new Date(now.getTime() - days * 86400_000);
    graphSinceInput.value = formatLocalDateYmd(start);
    graphUntilInput.value = today;
  }
  updateGraphFilterIndicator();
  void loadCommitGraph(false);
});
[graphSinceInput, graphUntilInput].forEach((inp) => {
  inp.addEventListener('change', () => {
    graphDatePreset.value = '';
    updateGraphFilterIndicator();
    void loadCommitGraph(false);
  });
});
graphPickaxeMode.addEventListener('change', () => {
  updateGraphFilterIndicator();
  if (graphPickaxeInput.value.trim()) {
    void loadCommitGraph(false);
  }
});
[graphNoMerges, graphRegexMode, graphCaseSensitive].forEach((chk) => {
  chk.addEventListener('change', () => {
    updateGraphFilterIndicator();
    void loadCommitGraph(false);
  });
});
btnGraphAdvApply.addEventListener('click', () => void loadCommitGraph(false));
btnGraphAdvReset.addEventListener('click', () => {
  resetGraphFilters();
  void loadCommitGraph(false);
});
[graphGrepInput, graphAuthorInput, graphPickaxeInput, graphPathInput].forEach((inp) => {
  inp.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void loadCommitGraph(false);
  });
});

graphList.addEventListener('scroll', () => {
  if (!graphHasMore || graphLoadingMore) return;
  if (graphList.scrollHeight - graphList.scrollTop - graphList.clientHeight < 90) {
    void loadCommitGraph(true);
  }
});

// Diff layout / wrap toggles
[btnGraphDiffUnified, btnTreeDiffUnified, btnWorkDiffUnified, btnCompareDiffUnified].forEach((b) =>
  b.addEventListener('click', () => {
    diffLayout = 'unified';
    syncDiffControls();
  }),
);
[btnGraphDiffSplit, btnTreeDiffSplit, btnWorkDiffSplit, btnCompareDiffSplit].forEach((b) =>
  b.addEventListener('click', () => {
    diffLayout = 'split';
    syncDiffControls();
  }),
);
[btnGraphDiffWrap, btnTreeDiffWrap, btnWorkDiffWrap, btnCompareDiffWrap].forEach((b) =>
  b.addEventListener('click', () => {
    diffWrap = !diffWrap;
    syncDiffControls();
  }),
);

// Interactive drag-to-resize for commit files column (RAF-batched, zero layout thrash)
(() => {
  let dragging = false;
  let activePointerId = -1;
  let startX = 0;
  let startWidth = 0;
  let cachedMinW = 96;
  let cachedMaxW = 220;
  let latestX = 0;
  let lastAppliedW = -1;
  let rafId = 0;

  const commitWidth = () => {
    rafId = 0;
    if (!dragging) return;
    const nextW = Math.min(cachedMaxW, Math.max(cachedMinW, Math.round(startWidth + (latestX - startX))));
    if (nextW !== lastAppliedW) {
      lastAppliedW = nextW;
      commitInspectorSplit.style.setProperty('--files-col-w', `${nextW}px`);
    }
  };

  const onMove = (e: PointerEvent) => {
    if (!dragging) return;
    latestX = e.clientX;
    if (!rafId) {
      rafId = requestAnimationFrame(commitWidth);
    }
  };

  const onUp = () => {
    if (!dragging) return;
    if (rafId) {
      cancelAnimationFrame(rafId);
      commitWidth();
    }
    dragging = false;
    if (activePointerId >= 0) {
      try {
        commitSplitResizer.releasePointerCapture(activePointerId);
      } catch {
        // ignore if already released
      }
      activePointerId = -1;
    }
    commitSplitResizer.classList.remove('dragging');
    document.documentElement.classList.remove('is-resizing');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
    window.dispatchEvent(new Event('wave-resize-end'));
  };

  commitSplitResizer.addEventListener('pointerdown', (e: PointerEvent) => {
    e.preventDefault();
    dragging = true;
    activePointerId = e.pointerId;
    startX = e.clientX;
    latestX = e.clientX;
    startWidth = commitFileTree.getBoundingClientRect().width;
    const totalW = commitInspectorSplit.clientWidth || 800;
    cachedMinW = 96;
    cachedMaxW = Math.max(220, Math.floor(totalW * 0.42));
    lastAppliedW = Math.round(startWidth);
    try {
      commitSplitResizer.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    commitSplitResizer.classList.add('dragging');
    document.documentElement.classList.add('is-resizing');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });

  commitSplitResizer.addEventListener('dblclick', () => {
    commitInspectorSplit.style.removeProperty('--files-col-w');
    window.dispatchEvent(new Event('wave-resize-end'));
  });
})();

// Interactive vertical drag-to-resize for graph vs bottom commit diff inspector (RAF-batched, zero layout thrash)
(() => {
  let dragging = false;
  let activePointerId = -1;
  let startY = 0;
  let startTopH = 0;
  let cachedTotalH = 600;
  let cachedMinTop = 72;
  let cachedMaxTop = 480;
  let latestY = 0;
  let lastAppliedPx = -1;
  let rafId = 0;
  let inspectorExpanded = false;
  let prevTopHeightValue = '';

  const syncExpandBtn = () => {
    btnGraphInspectorExpand.classList.toggle('active', inspectorExpanded);
    btnGraphInspectorExpand.title = inspectorExpanded ? '还原代码对照区高度' : '放大代码对照区高度';
  };

  const commitHeight = () => {
    rafId = 0;
    if (!dragging) return;
    const nextTopPx = Math.min(cachedMaxTop, Math.max(cachedMinTop, Math.round(startTopH + (latestY - startY))));
    if (nextTopPx !== lastAppliedPx) {
      lastAppliedPx = nextTopPx;
      graphWorkspace.style.setProperty('--graph-top-h', `${nextTopPx}px`);
    }
    if (inspectorExpanded) {
      inspectorExpanded = false;
      syncExpandBtn();
    }
  };

  const onMove = (e: PointerEvent) => {
    if (!dragging) return;
    latestY = e.clientY;
    if (!rafId) {
      rafId = requestAnimationFrame(commitHeight);
    }
  };

  const onUp = () => {
    if (!dragging) return;
    if (rafId) {
      cancelAnimationFrame(rafId);
      commitHeight();
    }
    // Persist as percentage after drag finishes so window resizes remain proportional
    if (lastAppliedPx > 0 && cachedTotalH > 0) {
      const pct = (lastAppliedPx / cachedTotalH) * 100;
      graphWorkspace.style.setProperty('--graph-top-h', `${pct.toFixed(2)}%`);
    }
    dragging = false;
    if (activePointerId >= 0) {
      try {
        graphVerticalResizer.releasePointerCapture(activePointerId);
      } catch {
        // ignore
      }
      activePointerId = -1;
    }
    graphVerticalResizer.classList.remove('dragging');
    document.documentElement.classList.remove('is-resizing');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
    window.dispatchEvent(new Event('wave-resize-end'));
  };

  graphVerticalResizer.addEventListener('pointerdown', (e: PointerEvent) => {
    e.preventDefault();
    dragging = true;
    activePointerId = e.pointerId;
    startY = e.clientY;
    latestY = e.clientY;
    startTopH = graphTopPanel.getBoundingClientRect().height;
    cachedTotalH = graphWorkspace.clientHeight || 600;
    const resizerH = graphVerticalResizer.offsetHeight || 8;
    cachedMinTop = Math.min(72, Math.floor(cachedTotalH * 0.14));
    const minBottom = Math.min(120, Math.floor(cachedTotalH * 0.2));
    cachedMaxTop = Math.max(cachedMinTop, cachedTotalH - resizerH - minBottom);
    lastAppliedPx = Math.round(startTopH);
    try {
      graphVerticalResizer.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    graphVerticalResizer.classList.add('dragging');
    document.documentElement.classList.add('is-resizing');
    document.body.style.cursor = 'row-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });

  graphVerticalResizer.addEventListener('dblclick', () => {
    inspectorExpanded = false;
    prevTopHeightValue = '';
    graphWorkspace.style.removeProperty('--graph-top-h');
    syncExpandBtn();
    window.dispatchEvent(new Event('wave-resize-end'));
  });

  btnGraphInspectorExpand.addEventListener('click', () => {
    if (!inspectorExpanded) {
      prevTopHeightValue = graphWorkspace.style.getPropertyValue('--graph-top-h');
      inspectorExpanded = true;
      graphWorkspace.style.setProperty('--graph-top-h', '14%');
    } else {
      inspectorExpanded = false;
      if (prevTopHeightValue) {
        graphWorkspace.style.setProperty('--graph-top-h', prevTopHeightValue);
      } else {
        graphWorkspace.style.removeProperty('--graph-top-h');
      }
    }
    syncExpandBtn();
  });
})();

// Safe localStorage helpers for persisting resizable pane dimensions inside Webview / sandbox iframes
function readLayoutPref(key: string): string {
  try {
    return window.localStorage.getItem(key) || '';
  } catch {
    return '';
  }
}

function writeLayoutPref(key: string, val: string) {
  try {
    window.localStorage.setItem(key, val);
  } catch {
    // ignore storage restriction
  }
}

function removeLayoutPref(key: string) {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // ignore storage restriction
  }
}

function bindAdaptivePaneResizer(opts: {
  container: HTMLElement;
  firstPane: HTMLElement;
  secondPane: HTMLElement;
  resizer: HTMLElement;
  mode: 'col' | 'row' | 'auto';
  colCssVar?: string;
  rowCssVar?: string;
  colStorageKey?: string;
  rowStorageKey?: string;
  minFirstCol?: number;
  maxFirstColRatio?: number;
  minSecondCol?: number;
  minFirstRow?: number;
  maxFirstRowRatio?: number;
  minSecondRow?: number;
  asRowPercent?: boolean;
  onApply?: (axis: 'col' | 'row', px: number) => void;
  onReset?: () => void;
}) {
  if (opts.colCssVar && opts.colStorageKey) {
    const savedCol = readLayoutPref(opts.colStorageKey);
    if (savedCol) opts.container.style.setProperty(opts.colCssVar, savedCol);
  }
  if (opts.rowCssVar && opts.rowStorageKey) {
    const savedRow = readLayoutPref(opts.rowStorageKey);
    if (savedRow) {
      opts.container.style.setProperty(opts.rowCssVar, savedRow);
      if (opts.onApply && savedRow.endsWith('px')) {
        const px = parseFloat(savedRow);
        if (Number.isFinite(px)) opts.onApply('row', px);
      }
    }
  }

  let dragging = false;
  let activeAxis: 'col' | 'row' = 'col';
  let activePointerId = -1;
  let startPos = 0;
  let startSize = 0;
  let latestPos = 0;
  let cachedTotal = 600;
  let cachedMin = 120;
  let cachedMax = 480;
  let lastAppliedPx = -1;
  let rafId = 0;

  const commitSize = () => {
    rafId = 0;
    if (!dragging) return;
    const nextPx = Math.min(cachedMax, Math.max(cachedMin, Math.round(startSize + (latestPos - startPos))));
    if (nextPx !== lastAppliedPx) {
      lastAppliedPx = nextPx;
      const cssVar = activeAxis === 'col' ? opts.colCssVar : opts.rowCssVar;
      if (cssVar) {
        opts.container.style.setProperty(cssVar, `${nextPx}px`);
      }
      opts.onApply?.(activeAxis, nextPx);
    }
  };

  const onMove = (e: PointerEvent) => {
    if (!dragging) return;
    latestPos = activeAxis === 'col' ? e.clientX : e.clientY;
    if (!rafId) {
      rafId = requestAnimationFrame(commitSize);
    }
  };

  const onUp = () => {
    if (!dragging) return;
    if (rafId) {
      cancelAnimationFrame(rafId);
      commitSize();
    }
    if (lastAppliedPx > 0) {
      const cssVar = activeAxis === 'col' ? opts.colCssVar : opts.rowCssVar;
      const storageKey = activeAxis === 'col' ? opts.colStorageKey : opts.rowStorageKey;
      let persistedValue = `${lastAppliedPx}px`;
      if (activeAxis === 'row' && opts.asRowPercent && cachedTotal > 0 && cssVar) {
        const pct = (lastAppliedPx / cachedTotal) * 100;
        persistedValue = `${pct.toFixed(2)}%`;
        opts.container.style.setProperty(cssVar, persistedValue);
      }
      if (storageKey) {
        writeLayoutPref(storageKey, persistedValue);
      }
    }
    dragging = false;
    if (activePointerId >= 0) {
      try {
        opts.resizer.releasePointerCapture(activePointerId);
      } catch {
        // ignore
      }
      activePointerId = -1;
    }
    opts.resizer.classList.remove('dragging');
    document.documentElement.classList.remove('is-resizing');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    window.removeEventListener('pointermove', onMove);
    window.removeEventListener('pointerup', onUp);
    window.removeEventListener('pointercancel', onUp);
    window.dispatchEvent(new Event('wave-resize-end'));
  };

  opts.resizer.addEventListener('pointerdown', (e: PointerEvent) => {
    e.preventDefault();
    const firstRect = opts.firstPane.getBoundingClientRect();
    const secondRect = opts.secondPane.getBoundingClientRect();
    if (opts.mode === 'auto') {
      activeAxis = firstRect.bottom <= secondRect.top + 16 ? 'row' : 'col';
    } else {
      activeAxis = opts.mode;
    }

    dragging = true;
    activePointerId = e.pointerId;
    startPos = activeAxis === 'col' ? e.clientX : e.clientY;
    latestPos = startPos;

    if (activeAxis === 'col') {
      startSize = firstRect.width;
      cachedTotal = opts.container.clientWidth || 800;
      const resizerSize = opts.resizer.offsetWidth || 8;
      cachedMin = opts.minFirstCol ?? 160;
      const maxByRatio = Math.floor(cachedTotal * (opts.maxFirstColRatio ?? 0.65));
      const maxBySecond = cachedTotal - resizerSize - (opts.minSecondCol ?? 220);
      cachedMax = Math.max(cachedMin, Math.min(maxByRatio, maxBySecond));
    } else {
      startSize = firstRect.height;
      cachedTotal = opts.container.clientHeight || 600;
      const resizerSize = opts.resizer.offsetHeight || 8;
      cachedMin = opts.minFirstRow ?? 100;
      const maxByRatio = Math.floor(cachedTotal * (opts.maxFirstRowRatio ?? 0.72));
      const maxBySecond = cachedTotal - resizerSize - (opts.minSecondRow ?? 120);
      cachedMax = Math.max(cachedMin, Math.min(maxByRatio, maxBySecond));
    }

    lastAppliedPx = Math.round(startSize);
    try {
      opts.resizer.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    opts.resizer.classList.add('dragging');
    document.documentElement.classList.add('is-resizing');
    document.body.style.cursor = activeAxis === 'col' ? 'col-resize' : 'row-resize';
    document.body.style.userSelect = 'none';
    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onUp);
  });

  opts.resizer.addEventListener('dblclick', () => {
    if (opts.colCssVar) opts.container.style.removeProperty(opts.colCssVar);
    if (opts.rowCssVar) opts.container.style.removeProperty(opts.rowCssVar);
    if (opts.colStorageKey) removeLayoutPref(opts.colStorageKey);
    if (opts.rowStorageKey) removeLayoutPref(opts.rowStorageKey);
    opts.onReset?.();
    window.dispatchEvent(new Event('wave-resize-end'));
  });
}

// Tab 2 (目录与追溯): 左侧目录/全局搜索栏宽度或高度（窄屏自适应上下高度）
bindAdaptivePaneResizer({
  container: treeWorkspace,
  firstPane: treeSidebar,
  secondPane: treeFileViewer,
  resizer: treeSplitResizer,
  mode: 'auto',
  colCssVar: '--tree-side-w',
  rowCssVar: '--tree-side-h',
  colStorageKey: 'wave_gl_tree_side_w',
  rowStorageKey: 'wave_gl_tree_side_h',
  minFirstCol: 170,
  maxFirstColRatio: 0.62,
  minSecondCol: 260,
  minFirstRow: 120,
  maxFirstRowRatio: 0.7,
  minSecondRow: 160,
  asRowPercent: true,
});

// Tab 2 -> 提交历史子视图：左侧历史提交列表宽度
bindAdaptivePaneResizer({
  container: fileHistorySplit,
  firstPane: fileHistoryList,
  secondPane: fileHistDiffView,
  resizer: fileHistorySplitResizer,
  mode: 'col',
  colCssVar: '--file-hist-col-w',
  colStorageKey: 'wave_gl_file_hist_w',
  minFirstCol: 150,
  maxFirstColRatio: 0.52,
  minSecondCol: 240,
});

// Tab 3 (工作区变更): 左侧提交+文件栏宽度或高度（窄屏自适应上下高度）
bindAdaptivePaneResizer({
  container: changesWorkspace,
  firstPane: changesSidebar,
  secondPane: changesDetailPane,
  resizer: changesSplitResizer,
  mode: 'auto',
  colCssVar: '--changes-side-w',
  rowCssVar: '--changes-side-h',
  colStorageKey: 'wave_gl_changes_side_w',
  rowStorageKey: 'wave_gl_changes_side_h',
  minFirstCol: 200,
  maxFirstColRatio: 0.6,
  minSecondCol: 280,
  minFirstRow: 160,
  maxFirstRowRatio: 0.72,
  minSecondRow: 160,
  asRowPercent: true,
});

// Tab 3 (工作区变更): 左侧提交说明区 vs 变更文件列表高度
bindAdaptivePaneResizer({
  container: changesSidebar,
  firstPane: commitComposerPanel,
  secondPane: changesListPane,
  resizer: changesCommitResizer,
  mode: 'row',
  rowCssVar: '--changes-commit-h',
  rowStorageKey: 'wave_gl_changes_commit_h',
  minFirstRow: 108,
  maxFirstRowRatio: 0.72,
  minSecondRow: 120,
  asRowPercent: false,
  onApply: () => {
    commitComposerPanel.classList.add('has-custom-height');
  },
  onReset: () => {
    commitComposerPanel.classList.remove('has-custom-height');
  },
});

// Commit node quick actions
btnCommitCherryPick.addEventListener('click', () => {
  if (!selectedCommit) return;
  void runGitAction('cherry_pick', selectedCommit.sha);
});
btnCommitRevert.addEventListener('click', () => {
  if (!selectedCommit) return;
  const c = selectedCommit;
  openConfirmDialog({
    title: '确认 Revert 撤销提交',
    message: `确定在当前分支生成一个新的撤销提交来回退 ${c.shortSha}（${c.subject}）吗？`,
    okLabel: '确认 Revert',
    danger: false,
    onConfirm: async () => {
      await runGitAction('revert_commit', c.sha);
    },
  });
});
btnCommitCreateBranch.addEventListener('click', () => {
  if (!selectedCommit) return;
  commitInlineMode = 'branch';
  commitInlineLabel.textContent = `基于 ${selectedCommit.shortSha} 新建分支：`;
  commitInlineInput.placeholder = '输入新分支名（回车确定）';
  commitInlineInput.value = '';
  commitInlineForm.classList.remove('hidden');
  commitInlineInput.focus();
});
btnCommitCreateTag.addEventListener('click', () => {
  if (!selectedCommit) return;
  commitInlineMode = 'tag';
  commitInlineLabel.textContent = `在 ${selectedCommit.shortSha} 打标签：`;
  commitInlineInput.placeholder = '输入标签名（如 v1.0.0）';
  commitInlineInput.value = '';
  commitInlineForm.classList.remove('hidden');
  commitInlineInput.focus();
});
btnCommitInlineCancel.addEventListener('click', () => {
  commitInlineMode = null;
  commitInlineForm.classList.add('hidden');
});
btnCommitInlineOk.addEventListener('click', async () => {
  if (!selectedCommit || !commitInlineMode) return;
  const name = commitInlineInput.value.trim();
  if (!name) {
    showToast('请先输入名称', true);
    return;
  }
  const action = commitInlineMode === 'branch' ? 'create_branch_at' : 'create_tag_at';
  await runGitAction(action, name, undefined, { sha: selectedCommit.sha, checkout: true });
  commitInlineMode = null;
  commitInlineForm.classList.add('hidden');
});
commitInlineInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') btnCommitInlineOk.click();
  else if (e.key === 'Escape') btnCommitInlineCancel.click();
});
btnCommitResetSoft.addEventListener('click', () => {
  if (!selectedCommit) return;
  const c = selectedCommit;
  openConfirmDialog({
    title: '确认软回退 (Reset --soft)',
    message: `确定将当前分支软回退到提交 ${c.shortSha} 吗？`,
    extra: `提交说明：${c.subject}\n说明：当前分支之后的提交将撤回至暂存区，代码不会丢失；如误操作可在「分支与贮藏 → Reflog 后悔药」中恢复。`,
    okLabel: '确认软回退',
    danger: true,
    onConfirm: async () => {
      await runGitAction('reset_soft', c.sha);
    },
  });
});
btnCommitOpenRemote.addEventListener('click', () => {
  if (!selectedCommit) return;
  const url = buildRemoteCommitUrl(state.overview?.remoteUrl || '', selectedCommit.sha);
  if (url) void callServer('app_open_url', { url });
});

// Tree search & dirty toggle
treeFilterAllBtn.addEventListener('click', () => {
  treeOnlyDirty = false;
  treeFilterAllBtn.classList.add('active');
  treeFilterDirtyBtn.classList.remove('active');
  renderProjectTree();
});
treeFilterDirtyBtn.addEventListener('click', () => {
  treeOnlyDirty = true;
  treeFilterDirtyBtn.classList.add('active');
  treeFilterAllBtn.classList.remove('active');
  renderProjectTree();
});
treeFilterInput.addEventListener('input', () => {
  if (treeSearchTimer) window.clearTimeout(treeSearchTimer);
  const val = treeFilterInput.value;
  if (!val.trim()) {
    treeSearchFiles = null;
    renderProjectTree();
    return;
  }
  treeSearchTimer = window.setTimeout(() => {
    void runServerFileSearch(val);
  }, 180);
});

// 目录与追溯：目录 / 全局搜索切换与检索交互
btnTreeSidebarDir.addEventListener('click', () => setTreeSidebarMode('dir'));
btnTreeSidebarSearch.addEventListener('click', () => setTreeSidebarMode('search'));

const scheduleGlobalSearch = (delayMs = 260) => {
  if (gsTimer) window.clearTimeout(gsTimer);
  if (!globalSearchInput.value.trim()) {
    gsReqSeq += 1;
    gsResults = null;
    renderGlobalSearchResults();
    return;
  }
  gsTimer = window.setTimeout(() => {
    void runGlobalContentSearch();
  }, delayMs);
};

globalSearchInput.addEventListener('input', () => {
  updateGsClearBtn();
  scheduleGlobalSearch(260);
});
globalSearchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    if (gsTimer) window.clearTimeout(gsTimer);
    void runGlobalContentSearch();
  } else if (e.key === 'Escape') {
    if (globalSearchInput.value) {
      e.preventDefault();
      globalSearchInput.value = '';
      updateGsClearBtn();
      scheduleGlobalSearch(0);
    }
  }
});
btnGsClear.addEventListener('click', () => {
  globalSearchInput.value = '';
  updateGsClearBtn();
  scheduleGlobalSearch(0);
  globalSearchInput.focus();
});

btnGsCase.addEventListener('click', () => {
  gsCaseSensitive = !gsCaseSensitive;
  btnGsCase.classList.toggle('active', gsCaseSensitive);
  if (globalSearchInput.value.trim()) void runGlobalContentSearch();
});
btnGsWord.addEventListener('click', () => {
  gsWholeWord = !gsWholeWord;
  btnGsWord.classList.toggle('active', gsWholeWord);
  if (globalSearchInput.value.trim()) void runGlobalContentSearch();
});
btnGsRegex.addEventListener('click', () => {
  gsUseRegex = !gsUseRegex;
  btnGsRegex.classList.toggle('active', gsUseRegex);
  if (globalSearchInput.value.trim()) void runGlobalContentSearch();
});
btnGsToggleFilters.addEventListener('click', () => {
  gsFiltersOpen = !gsFiltersOpen;
  btnGsToggleFilters.classList.toggle('active', gsFiltersOpen);
  gsFilterDetails.classList.toggle('hidden', !gsFiltersOpen);
});

globalSearchInclude.addEventListener('input', () => scheduleGlobalSearch(320));
globalSearchExclude.addEventListener('input', () => scheduleGlobalSearch(320));
globalSearchInclude.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    if (gsTimer) window.clearTimeout(gsTimer);
    void runGlobalContentSearch();
  }
});
globalSearchExclude.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    if (gsTimer) window.clearTimeout(gsTimer);
    void runGlobalContentSearch();
  }
});

btnGsCollapseAll.addEventListener('click', () => {
  if (!gsResults) return;
  for (const f of gsResults.files) gsCollapsedFiles.add(f.path);
  renderGlobalSearchResults();
});
btnGsExpandAll.addEventListener('click', () => {
  gsCollapsedFiles.clear();
  renderGlobalSearchResults();
});

window.addEventListener('keydown', (e) => {
  if (activeTab === 'tree' && (e.metaKey || e.ctrlKey) && e.shiftKey && e.key.toLowerCase() === 'f') {
    e.preventDefault();
    setTreeSidebarMode('search');
  }
});

btnFindCommitDiff.addEventListener('click', () => codeFind.open(commitDiffView));
btnFindTreeCode.addEventListener('click', () => codeFind.open());
btnFindWorkingDiff.addEventListener('click', () => codeFind.open(workingDiffView));
btnFindCompareDiff.addEventListener('click', () => codeFind.open(compareFileDiffView));

fileModeBlame.addEventListener('click', () => setFileViewMode('blame'));
fileModeHistory.addEventListener('click', () => setFileViewMode('history'));
fileModeDiff.addEventListener('click', () => setFileViewMode('diff'));

btnOpenTreeFile.addEventListener('click', () => {
  if (selectedTreeFile) void openFileInHost(selectedTreeFile);
});
btnOpenWorkingFile.addEventListener('click', () => {
  if (selectedWorkingFile) void openFileInHost(selectedWorkingFile);
});
btnBlameWorkingFile.addEventListener('click', () => {
  if (!selectedWorkingFile) return;
  selectedTreeFile = selectedWorkingFile;
  setFileViewMode('blame');
  switchTab('tree');
  if (treeLoadedForRepo === state.overview?.repoRoot) {
    void ensureAncestorDirsLoaded(state.overview.repoRoot, selectedWorkingFile).then(() => {
      void selectTreeFile(selectedWorkingFile!);
    });
  }
});

btnToggleConflictMode.addEventListener('click', () => {
  if (!selectedWorkingFile) return;
  workingConflictRawMode = !workingConflictRawMode;
  if (workingConflictRawMode) {
    btnToggleConflictMode.textContent = '返回冲突拆弹器';
    void loadWorkingDiff(selectedWorkingFile, false);
    btnToggleConflictMode.classList.remove('hidden');
  } else {
    void loadConflictResolver(selectedWorkingFile);
  }
});

// Merge abort & Pre-commit gate actions
btnAbortConflict.addEventListener('click', () => {
  if (!abortConflictConfirm) {
    abortConflictConfirm = true;
    btnAbortConflict.textContent = '确认放弃操作?';
    window.setTimeout(() => {
      if (abortConflictConfirm) {
        abortConflictConfirm = false;
        btnAbortConflict.textContent = '放弃当前操作';
      }
    }, 4000);
    return;
  }
  abortConflictConfirm = false;
  void runGitAction('abort_conflict');
});

btnPreCommitDismiss.addEventListener('click', () => {
  preCommitWarnBar.classList.add('hidden');
  pendingCommitAction = null;
});
btnPreCommitProceed.addEventListener('click', async () => {
  const pending = pendingCommitAction;
  preCommitWarnBar.classList.add('hidden');
  pendingCommitAction = null;
  if (pending) {
    await runGitAction(pending.action, undefined, pending.message);
  }
});
btnPreCommitAi.addEventListener('click', async () => {
  if (!state.overview || lastPreCommitIssues.length === 0) return;
  const summary = lastPreCommitIssues
    .map((i, idx) => `${idx + 1}. [${i.severity}] ${i.title}${i.filePath ? ` (${i.filePath}${i.lineNo ? `:${i.lineNo}` : ''})` : ''}`)
    .join('\n');
  await sendToHostChat(
    `我在仓库 ${state.overview.repoRoot} 准备提交代码时，提交前质检发现了以下潜在风险：\n${summary}\n请帮我检查这些文件确认是否需要清理或修改。`,
    '已发送质检风险清单到当前对话',
  );
});

// Topbar git actions
btnPull.addEventListener('click', () => void runGitAction('pull'));
btnPush.addEventListener('click', () => void runGitAction('push'));
el<HTMLButtonElement>('btnFetch').addEventListener('click', () => void runGitAction('fetch'));
syncPill.addEventListener('click', () => {
  const root = state.overview?.repoRoot;
  if (!root) return;
  void syncRemoteStatus(root, { force: true, notify: true });
});

btnBypassProxy.addEventListener('click', async () => {
  const next = !bypassProxy;
  const res = await callServer('app_git_prefs', { bypassProxy: next });
  if (res && typeof res.bypassProxy === 'boolean') {
    bypassProxy = res.bypassProxy;
    renderProxyToggle();
    if (typeof res.notice === 'string') showToast(res.notice);
  }
});

btnBranchSwitch.addEventListener('click', (e) => {
  e.stopPropagation();
  if (branchPopoverOpen) closeBranchPopover();
  else void openBranchPopover();
});
btnCopyBranch.addEventListener('click', (e) => {
  e.stopPropagation();
  const branch = state.overview?.branch;
  if (!branch) return;
  void copyToClipboard(branch, '分支名');
});
branchPopSearch.addEventListener('input', () => renderBranchPopoverList());
branchPopSearch.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    closeBranchPopover();
    return;
  }
  if (e.key === 'Enter') {
    const firstSwitchable = branchPopList.querySelector('.branch-pop-item:not(.current)') as HTMLElement | null;
    firstSwitchable?.click();
  }
});
btnBranchPopCreate.addEventListener('click', async () => {
  const name = branchPopNewInput.value.trim();
  if (!name) {
    showToast('请先输入新分支名称', true);
    return;
  }
  await runGitAction('create_branch', name);
  branchPopNewInput.value = '';
  closeBranchPopover();
});
branchPopNewInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') btnBranchPopCreate.click();
  else if (e.key === 'Escape') closeBranchPopover();
});
btnBranchPopStashSwitch.addEventListener('click', () => {
  if (!pendingCheckoutBranch) return;
  void checkoutBranchFromPopover(pendingCheckoutBranch, true);
});
document.addEventListener('click', (e) => {
  if (branchPopoverOpen && !branchControl.contains(e.target as Node)) {
    closeBranchPopover();
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    if (branchPopoverOpen) closeBranchPopover();
    if (!confirmModal.classList.contains('hidden')) closeConfirmDialog();
    else if (codeFind.isOpen()) codeFind.close();
    else if (!compareDrawer.classList.contains('hidden')) compareDrawer.classList.add('hidden');
  }
});

// Changes & commit buttons
el<HTMLButtonElement>('btnStageAll').addEventListener('click', () => void runGitAction('stage_all'));
btnUnstageAll.addEventListener('click', () => void runGitAction('unstage_all'));
el<HTMLButtonElement>('btnQuickStash').addEventListener('click', () => void runGitAction('stash_save'));
el<HTMLButtonElement>('btnStashSaveTab').addEventListener('click', async () => {
  const remark = stashRemarkInput.value.trim();
  await runGitAction('stash_save', undefined, remark || undefined);
  stashRemarkInput.value = '';
});
stashRemarkInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') el<HTMLButtonElement>('btnStashSaveTab').click();
});
el<HTMLButtonElement>('btnCommitOnly').addEventListener('click', () => void triggerPreCommitAndRun('commit'));
btnCommitStaged.addEventListener('click', () => void triggerPreCommitAndRun('commit_staged'));
el<HTMLButtonElement>('btnCommitPush').addEventListener('click', () => void triggerPreCommitAndRun('commit_push'));

// Tab 4 Branch controls & Reflog
branchSearchInput.addEventListener('input', () => {
  if (branchSearchTimer !== null) window.clearTimeout(branchSearchTimer);
  branchSearchTimer = window.setTimeout(() => {
    branchSearchTimer = null;
    if (lastRefsData) renderBranchesList(lastRefsData);
  }, 150);
});
btnBranchViewGrouped.addEventListener('click', () => {
  branchViewMode = 'grouped';
  btnBranchViewGrouped.classList.add('active');
  btnBranchViewFlat.classList.remove('active');
  if (lastRefsData) renderBranchesList(lastRefsData);
});
btnBranchViewFlat.addEventListener('click', () => {
  branchViewMode = 'flat';
  btnBranchViewFlat.classList.add('active');
  btnBranchViewGrouped.classList.remove('active');
  if (lastRefsData) renderBranchesList(lastRefsData);
});
btnBranchFilterAll.addEventListener('click', () => {
  branchFilterMode = 'all';
  btnBranchFilterAll.classList.add('active');
  btnBranchFilterMerged.classList.remove('active');
  if (lastRefsData) renderBranchesList(lastRefsData);
});
btnBranchFilterMerged.addEventListener('click', () => {
  branchFilterMode = 'merged';
  btnBranchFilterMerged.classList.add('active');
  btnBranchFilterAll.classList.remove('active');
  if (lastRefsData) renderBranchesList(lastRefsData);
});
btnCleanupMerged.addEventListener('click', () => {
  if (!lastRefsData) return;
  const targets = lastRefsData.localBranches
    .filter((b) => b.merged && !b.current && !PROTECTED_BRANCH_NAMES.has(b.name))
    .map((b) => b.name);
  if (targets.length === 0) {
    showToast('当前没有可清理的非主干已合并本地分支');
    return;
  }
  openConfirmDialog({
    title: `批量清理 ${targets.length} 个已合并本地分支`,
    message: `以下本地分支的所有提交已合并入当前分支（已自动排除 master/main/base/develop/dev 与当前分支），确认安全删除吗？`,
    extra: targets.join('\n'),
    okLabel: `删除这 ${targets.length} 个分支`,
    danger: true,
    onConfirm: async () => {
      await runGitAction('cleanup_merged_branches', undefined, undefined, { targets });
    },
  });
});

el<HTMLButtonElement>('btnCreateBranch').addEventListener('click', async () => {
  const name = newBranchInput.value.trim();
  if (!name) {
    showToast('请先输入新分支名称', true);
    return;
  }
  await runGitAction('create_branch', name);
  newBranchInput.value = '';
});
newBranchInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') el<HTMLButtonElement>('btnCreateBranch').click();
});
el<HTMLButtonElement>('btnCreateTag').addEventListener('click', async () => {
  const name = newTagInput.value.trim();
  if (!name) {
    showToast('请先输入标签名称', true);
    return;
  }
  await runGitAction('create_tag', name);
  newTagInput.value = '';
});
newTagInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') el<HTMLButtonElement>('btnCreateTag').click();
});

btnToggleReflog.addEventListener('click', () => {
  reflogOpen = !reflogOpen;
  reflogChevron.classList.toggle('open', reflogOpen);
  reflogBody.classList.toggle('hidden', !reflogOpen);
  btnRefreshReflog.classList.toggle('hidden', !reflogOpen);
  reflogHint.classList.toggle('hidden', reflogOpen);
  const root = state.overview?.repoRoot;
  if (reflogOpen && root && reflogLoadedForRepo !== root) {
    void loadReflog();
  }
});
btnRefreshReflog.addEventListener('click', () => void loadReflog());

btnReflogRescueCancel.addEventListener('click', () => {
  reflogRescueEntry = null;
  reflogInlineForm.classList.add('hidden');
});
const executeReflogRescue = async (shouldCheckout: boolean) => {
  if (!reflogRescueEntry) return;
  const name = reflogInlineInput.value.trim();
  if (!name) {
    showToast('请输入抢救分支名称', true);
    return;
  }
  const targetEntry = reflogRescueEntry;
  reflogRescueEntry = null;
  reflogInlineForm.classList.add('hidden');
  await runGitAction('create_branch_at', name, undefined, { sha: targetEntry.sha, checkout: shouldCheckout });
};
btnReflogRescueCheckout.addEventListener('click', () => void executeReflogRescue(true));
btnReflogRescueOnly.addEventListener('click', () => void executeReflogRescue(false));

// Compare Drawer events
btnOpenCompareDrawer.addEventListener('click', () => void openCompareDrawer());
btnRefsCompare.addEventListener('click', () => void openCompareDrawer());
btnCloseCompareDrawer.addEventListener('click', () => {
  codeFind.close();
  compareDrawer.classList.add('hidden');
});
compareDrawer.addEventListener('click', (e) => {
  if (e.target === compareDrawer) {
    codeFind.close();
    compareDrawer.classList.add('hidden');
  }
});
btnCompareSwap.addEventListener('click', () => {
  const tmp = compareBaseSelect.value;
  compareBaseSelect.value = compareTargetSelect.value;
  compareTargetSelect.value = tmp;
  void runBranchCompare();
});
btnRunCompare.addEventListener('click', () => void runBranchCompare());
chkCompareHideMerges.addEventListener('change', () => renderCompareResult());
btnToggleCompareCommits.addEventListener('click', () => {
  compareBody.classList.add('commits-collapsed');
  btnExpandCompareCommits.classList.remove('hidden');
});
btnExpandCompareCommits.addEventListener('click', () => {
  compareBody.classList.remove('commits-collapsed');
  btnExpandCompareCommits.classList.add('hidden');
});
btnToggleCompareFiles.addEventListener('click', () => {
  const collapsed = compareColRight.classList.toggle('files-collapsed');
  btnToggleCompareFiles.textContent = collapsed ? '展开列表' : '收起列表';
});
btnCompareAiReport.addEventListener('click', async () => {
  if (!lastCompareData || !state.overview) return;
  const d = lastCompareData;
  const nonMergeCommits = d.commits.filter((c) => !c.isMerge);
  const pickedCommits = (nonMergeCommits.length > 0 ? nonMergeCommits : d.commits).slice(0, 45);
  const commitLines = pickedCommits.map((c) => `- ${c.shortSha} ${c.subject} (${c.author}, ${c.dateStr})`).join('\n');
  const fileLines = d.files
    .slice(0, 40)
    .map((f) => `- ${f.path} (+${f.additions}/-${f.deletions})`)
    .join('\n');
  const dirText = d.dirSummary.map((dir) => `${dir.dir}(${dir.fileCount}文件)`).join('、');

  await sendToHostChat(
    `请基于仓库 ${state.overview.repoRoot} 的双分支对比数据（基准分支 \`${d.baseRef}\` vs 对比分支 \`${d.compareRef}\`），帮我生成一份【中文发版说明 & 回归测试清单】：\n\n概览：共 ${d.totalCommits} 个待合入提交，涉及 ${d.files.length} 个文件（+${d.totalAdditions}/-${d.totalDeletions}），主要改动目录：${dirText || '无'}\n\n待合入提交清单：\n${commitLines || '（无）'}\n\n受影响文件：\n${fileLines || '（无）'}`,
    '已发送双分支差异清单，正在生成发版说明…',
  );
});

// Confirm modal events
btnConfirmCancel.addEventListener('click', () => closeConfirmDialog());
confirmModal.addEventListener('click', (e) => {
  if (e.target === confirmModal) closeConfirmDialog();
});
btnConfirmOk.addEventListener('click', async () => {
  const fn = confirmModalHandler;
  closeConfirmDialog();
  if (fn) await fn();
});

// Pinned bar & AI commit buttons
btnCopyCommitSha.addEventListener('click', () => {
  if (!selectedCommit) return;
  void copyToClipboard(selectedCommit.sha, '提交号');
});
btnPinnedCopy.addEventListener('click', () => {
  if (!pinnedContext?.sha) return;
  void copyToClipboard(pinnedContext.sha, '提交号');
});
btnPinnedDiff.addEventListener('click', async () => {
  if (!pinnedContext?.sha) return;
  const fakeItem: GitCommitItem = {
    sha: pinnedContext.sha,
    shortSha: pinnedContext.shortSha,
    parents: [],
    isMerge: false,
    isHead: false,
    author: pinnedContext.author,
    email: '',
    timestamp: 0,
    relativeDate: pinnedContext.relativeDate,
    dateStr: '',
    subject: pinnedContext.summary,
    refs: [],
  };
  selectedCommit = fakeItem;
  switchTab('graph');
  await openCommitInspector(fakeItem);
});
btnPinnedAi.addEventListener('click', async () => {
  if (!pinnedContext?.sha || !state.overview) return;
  await sendToHostChat(
    `请结合仓库 ${state.overview.repoRoot} 的提交 ${pinnedContext.sha}（${pinnedContext.author}：${pinnedContext.summary}）${
      pinnedContext.filePath ? `以及文件 ${pinnedContext.filePath}` : ''
    }，帮我解释这次改动的意图和潜在风险。`,
    '已发送到当前对话',
  );
});
btnAiReviewCommit.addEventListener('click', async () => {
  if (!selectedCommit || !state.overview) return;
  await sendToHostChat(
    `请帮我审查仓库 ${state.overview.repoRoot} 的提交 ${selectedCommit.sha}（${selectedCommit.subject}），指出潜在问题或优化建议。`,
    '已发送代码审查请求到当前对话',
  );
});
btnAiGenCommitMsg.addEventListener('click', async () => {
  const targetRepo = state.overview?.repoRoot;
  if (!targetRepo || aiCommitMsgGenerating) return;
  if ((state.overview?.changes.length || 0) === 0) {
    showToast('当前工作区没有未提交的改动', true);
    return;
  }

  aiCommitMsgGenerating = true;
  const origLabel = btnAiGenCommitMsg.textContent || '✦ AI 生成提交说明';
  btnAiGenCommitMsg.disabled = true;
  btnAiGenCommitMsg.classList.add('is-loading');
  btnAiGenCommitMsg.textContent = '✦ 正在分析改动…';
  commitMsg.classList.add('ai-generating');

  try {
    const res = await callServer('app_generate_commit_message', {
      repoPath: targetRepo,
      scope: 'auto',
    });
    if (!res) return;
    const generated = typeof res.message === 'string' ? res.message.trim() : '';
    if (!generated) {
      showToast('AI 未返回有效提交说明，请重试', true);
      return;
    }
    if (state.overview?.repoRoot !== targetRepo) {
      return;
    }
    commitMsg.value = generated;
    const lineCount = generated.split('\n').length;
    commitMsg.rows = Math.max(2, Math.min(5, lineCount));
    commitMsg.focus();
    commitMsg.setSelectionRange(generated.length, generated.length);

    const basisLabel = res.basis === 'staged' ? '已暂存改动' : '全部改动';
    const fileCount = typeof res.fileCount === 'number' ? res.fileCount : 0;
    const sec = typeof res.durationMs === 'number' ? (res.durationMs / 1000).toFixed(1) : '';
    showToast(`✦ 已按${basisLabel}（${fileCount} 个文件）生成提交说明${sec ? ` · ${sec}s` : ''}`);
  } finally {
    aiCommitMsgGenerating = false;
    btnAiGenCommitMsg.disabled = false;
    btnAiGenCommitMsg.classList.remove('is-loading');
    btnAiGenCommitMsg.textContent = origLabel;
    commitMsg.classList.remove('ai-generating');
  }
});
btnAiCommit.addEventListener('click', async () => {
  if (!state.overview) return;
  const files = state.overview.changes.map((c) => c.path).slice(0, 20).join('、');
  await sendToHostChat(
    `请检查仓库 ${state.overview.repoRoot} 当前未提交的变更（${files}），指出潜在问题、遗漏或冲突风险。`,
    '已发送改动审查请求到当前对话',
  );
});

// Window focus & visibility silent refresh
window.addEventListener('focus', () => void silentRefreshOverview());
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    void silentRefreshOverview();
  }
});

// 必须在 connect() 之前注册通知回调
host.setOnToolResult((result) => {
  if (result.structuredContent) {
    const snap = result.structuredContent as unknown as InitialSnapshot;
    renderOverview(snap);
    if (snap.initialFile) {
      selectedTreeFile = snap.initialFile;
      switchTab('tree');
    } else {
      switchTab(activeTab);
    }
  }
});

host.setOnHostContextChanged((ctx) => {
  if (
    ctx.theme ||
    ctx.styles?.variables?.['--color-background-primary'] ||
    ctx.styles?.variables?.['--color-background-secondary']
  ) {
    syncTheme(ctx.theme, ctx.styles?.variables);
  }
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
});

async function init() {
  await host.connect();
  const ctx = host.getHostContext();
  if (
    ctx?.theme ||
    ctx?.styles?.variables?.['--color-background-primary'] ||
    ctx?.styles?.variables?.['--color-background-secondary']
  ) {
    syncTheme(ctx?.theme, ctx?.styles?.variables);
  }
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  canSendMessage = host.canSendMessage();
  btnCompareAiReport.classList.toggle('hidden', !canSendMessage);
  btnPreCommitAi.classList.toggle('hidden', !canSendMessage);
  if (state.overview) {
    const hasAnyChanges = state.overview.changes.length > 0;
    btnAiGenCommitMsg.classList.toggle('hidden', !hasAnyChanges);
    btnAiCommit.classList.toggle('hidden', !(canSendMessage && hasAnyChanges));
  }
  if (selectedCommit) {
    btnAiReviewCommit.classList.toggle('hidden', !canSendMessage);
  }

  if (!state.overview) {
    const data = await callServer('app_get_overview', {});
    if (data) {
      renderOverview(data as unknown as InitialSnapshot);
      switchTab('graph');
    }
  }
}

void init();
