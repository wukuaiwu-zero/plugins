export type RepoKey = 'pc' | 'app';

export type TargetBranch = 'master' | 'base';

export interface OpsRepoConfig {
  path: string;
  scanScript: string;
  label: string;
}

export interface OpsConfig {
  pc: OpsRepoConfig;
  app: OpsRepoConfig;
  prodBranch: string;
  testBranch: string;
  defaultAuthor: string;
  lastFetchedAt: {
    pc?: number;
    app?: number;
  };
}

export type PushStatus =
  | 'synced'
  | 'local-only'
  | 'ahead'
  | 'behind'
  | 'diverged'
  | 'remote-only';

export type MergeStateFlag = 'remote' | 'local-only' | 'unmerged';

export interface BranchPermSummary {
  hasChanges: boolean;
  pcVHasCount: number;
  appGridCount: number;
  appInPageCount: number;
  warningCount: number;
  label: string;
}

export interface BranchMatrixRow {
  repoKey: RepoKey;
  name: string;
  effectiveRef: string;
  localSha?: string;
  remoteSha?: string;
  commitTime: number;
  commitIso: string;
  relativeDate: string;
  author: string;
  subject: string;
  pushStatus: PushStatus;
  ahead: number;
  behind: number;
  mergedMaster: MergeStateFlag;
  mergedBase: MergeStateFlag;
  permSummary: BranchPermSummary;
}

export interface RepoMatrixSection {
  repoKey: RepoKey;
  label: string;
  repoPath: string;
  exists: boolean;
  error?: string;
  currentBranch: string;
  isDirty: boolean;
  dirtyFiles: string[];
  lastFetchedAt?: number;
  totalBranches: number;
  filteredCount: number;
  authors: string[];
  branches: BranchMatrixRow[];
}

export interface BranchMatrixResult {
  generatedAt: number;
  days: number;
  pc: RepoMatrixSection;
  app: RepoMatrixSection;
}

export interface ScanResult {
  executed: boolean;
  command: string;
  exitCode: number;
  errorCount: number;
  warnCount: number;
  summary: string;
  output: string;
}

export interface MergeStepLog {
  step: string;
  status: 'ok' | 'warn' | 'error' | 'skipped';
  detail: string;
}

export interface BranchMergeItemResult {
  branch: string;
  refUsed: string;
  status: 'merged' | 'conflict' | 'error' | 'skipped';
  pushed: boolean;
  pushWarning?: string;
  mergeCommitSha?: string;
  conflictFiles?: string[];
  suggestion?: string;
  scan?: ScanResult;
  steps: MergeStepLog[];
}

export interface BatchMergeResult {
  repoKey: RepoKey;
  targetBranch: TargetBranch;
  autoPush: boolean;
  originalBranch: string;
  restoredBranch: boolean;
  abortedReason?: string;
  dirtyFiles?: string[];
  anyUnpushed: boolean;
  items: BranchMergeItemResult[];
}

export interface PcPermissionItem {
  repoKey: 'pc';
  branch: string;
  level1: string;
  level2: string;
  routePath: string;
  buttonName: string;
  code: string;
  filePath: string;
  lineNo: number;
  viaSubcomponent?: boolean;
  unmapped?: boolean;
  note?: string;
}

export interface AppGridPermissionItem {
  repoKey: 'app';
  branch: string;
  id: string | number | null;
  label: string;
  role: string;
  show: boolean | null;
  mobilUrl: string;
  warnings: string[];
  changeType: 'added' | 'modified';
}

export interface AppInPagePermissionItem {
  repoKey: 'app';
  branch: string;
  filePath: string;
  lineNo: number;
  snippet: string;
  codes: string[];
}

export interface PermissionsExtractResult {
  generatedAt: number;
  selectedPcBranches: string[];
  selectedAppBranches: string[];
  pcItems: PcPermissionItem[];
  appGridItems: AppGridPermissionItem[];
  appInPageItems: AppInPagePermissionItem[];
  notices: string[];
  markdownMerged: string;
  markdownByBranch: string;
  plainTextMerged: string;
  plainTextByBranch: string;
}
