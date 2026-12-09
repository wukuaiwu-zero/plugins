export type BuildEnvProfile = 'default' | 'test' | 'prod';
export type UniAppMode = 'cli-vite' | 'cli-webpack' | 'hbx-vue3' | 'hbx-vue2';
export type PackageManager = 'pnpm' | 'yarn' | 'npm';
export type DevRunnerPackageManager = 'pnpm' | 'yarn' | 'npm' | 'bun';
export type DevStatus = 'stopped' | 'starting' | 'running' | 'error';
export type PanelTabMode = 'uniapp' | 'runner';
export type WgtStage = 'idle' | 'switching_branch' | 'compiling' | 'zipping' | 'restoring';

export const DEFAULT_WGT_FILENAME_TEMPLATE = '${appid}.wgt';

export interface UniManifestInfo {
  appid: string;
  name: string;
  versionName: string;
  versionCode: string;
  vueVersion?: '2' | '3';
}

export interface UniAppProject {
  rootDir: string;
  sourceDir: string;
  displayName: string;
  mode: UniAppMode;
  modeLabel: string;
  packageManager: PackageManager;
  h5DevScript?: string;
  appBuildScript?: string;
  mpWeixinBuildScript?: string;
  manifest: UniManifestInfo;
}

export interface EnvProfileSettings {
  testBranch: string;
  prodBranch: string;
  testBaseUrl: string;
  prodBaseUrl: string;
  restoreBranchAfterBuild: boolean;
}

export interface UniAppSettings extends EnvProfileSettings {
  hbxPluginsPath: string;
  h5Port: number;
  autoOpenBrowser: boolean;
  wgtOutputDir: string;
  wgtFileNameTemplate: string;
  autoRevealFinder: boolean;
}

export interface ProjectEnvStatus {
  hasEnvConfig: boolean;
  configPath: string | null;
  currentBaseUrl: string | null;
  currentIsWgt: boolean | null;
  gitBranch: string | null;
  gitDirtyCount: number;
  hasPendingBackup: boolean;
}

export interface WgtFileEntry {
  path: string;
  sizeBytes: number;
  compressedBytes: number;
  sizeLabel: string;
  compressedLabel: string;
}

export interface WgtHealthReport {
  hasRootManifest: boolean;
  manifestValid: boolean;
  fileCount: number;
  sizeBytes: number;
  sizeDeltaBytes: number | null;
  sizeSurgeWarning: boolean;
  topFiles: WgtFileEntry[];
  warnings: string[];
}

export type WgtHealthInfo = WgtHealthReport;

export interface WgtRecord {
  filePath: string;
  fileName: string;
  sizeBytes: number;
  sizeLabel: string;
  builtAt: string;
  projectName: string;
  projectRootDir?: string;
  envProfile: BuildEnvProfile;
  versionName?: string;
  versionCode?: string;
  fileCount?: number;
  sizeDeltaBytes?: number | null;
  sizeSurgeWarning?: boolean;
  healthOk?: boolean;
  healthWarnings?: string[];
  topFiles?: WgtFileEntry[];
}

export interface BuildDiagnostic {
  kind: 'git-conflict' | 'syntax' | 'sass' | 'build';
  filePath?: string;
  absPath?: string;
  line?: number;
  summary: string;
}

export interface EnvHealthIssue {
  code:
    | 'missing_node'
    | 'missing_cli_vue2'
    | 'missing_cli_vite'
    | 'missing_zip'
    | 'git_conflict'
    | 'pending_backup';
  severity: 'error' | 'warning';
  message: string;
  action?: 'open_settings' | 'restore_backup' | 'view_diagnostics';
}

export interface EnvHealthReport {
  ok: boolean;
  checks: {
    nodeBin: { ok: boolean; path: string };
    uniappCli: { ok: boolean; path: string };
    uniappCliVite: { ok: boolean; path: string };
    zipTool: { ok: boolean; path: string | null };
    gitConflicts: { ok: boolean; count: number };
    pendingBackup: { ok: boolean };
  };
  issues: EnvHealthIssue[];
}

export interface RunningProjectItem {
  projectRoot: string;
  projectName: string;
  packageManager: DevRunnerPackageManager;
  script: string;
  status: DevStatus;
  url: string | null;
  pid: number | null;
  startedAt: number | null;
}

export interface RunnerProjectSummary {
  rootDir: string;
  name: string;
  dirName: string;
  packageManager: DevRunnerPackageManager;
  scriptsCount: number;
  defaultScript: string | null;
  status: DevStatus;
  activeScript: string | null;
  url: string | null;
}

export interface DevRunnerSnapshot {
  projectRoot: string;
  projectName: string;
  packageManager: DevRunnerPackageManager;
  hasPackageJson: boolean;
  scripts: string[];
  scriptMap: Record<string, string>;
  defaultScript: string | null;
  activeScript: string;
  status: DevStatus;
  url: string | null;
  lanUrl: string | null;
  lanIps: string[];
  pid: number | null;
  startedAt: number | null;
  exitCode: number | null;
  errorSummary: string | null;
  autoOpenBrowser: boolean;
  logs: string;
  lastOutputLine: string | null;
  lastUpdatedAt: number | null;
  runningProjects: RunningProjectItem[];
}

export interface RunnerPanelState {
  projects: RunnerProjectSummary[];
  activeProjectRoot: string | null;
  dev: DevRunnerSnapshot | null;
  runningCount: number;
}

export interface UniSnapshot {
  projects: UniAppProject[];
  activeProject: UniAppProject | null;
  envStatus: ProjectEnvStatus | null;
  envHealth: EnvHealthReport | null;
  h5: {
    status: 'stopped' | 'starting' | 'running' | 'error';
    url: string | null;
    lanUrl: string | null;
    lanIps: string[];
    projectDir: string | null;
    errorSummary: string | null;
  };
  wgt: {
    building: boolean;
    buildingEnv: BuildEnvProfile | null;
    stage: WgtStage;
    startedAt: number | null;
    avgDurationMs: number | null;
    cancelRequested: boolean;
    lastCancelled: boolean;
    lastError: string | null;
    lastSuccess: WgtRecord | null;
    recent: WgtRecord[];
    sameVersionAsLast: boolean;
    lastVersionProfile: BuildEnvProfile | null;
    lastBuiltVersion: { versionName?: string; versionCode?: string } | null;
  };
  mpWeixin: {
    building: boolean;
    lastError: string | null;
    lastOutDir: string | null;
    lastBuiltAt: string | null;
    devtoolsInstalled: boolean;
  };
  diagnostics: BuildDiagnostic[];
  hostBridge?: {
    canCreateConversation: boolean;
  };
  settings: UniAppSettings;
  logs: string;
  runner?: RunnerPanelState;
  initialTab?: PanelTabMode;
}

export interface UniRuntimePoll {
  h5: UniSnapshot['h5'];
  wgt: {
    building: boolean;
    buildingEnv: BuildEnvProfile | null;
    stage: WgtStage;
    startedAt: number | null;
    cancelRequested: boolean;
    lastCancelled: boolean;
    lastError: string | null;
    lastSuccess: WgtRecord | null;
  };
  mpWeixin: {
    building: boolean;
    lastError: string | null;
    lastOutDir: string | null;
    lastBuiltAt: string | null;
  };
  diagnostics: BuildDiagnostic[];
  pendingBackup: boolean;
  logs: string;
  runnerRunningCount?: number;
}

export function formatBytes(bytes: number): string {
  const abs = Math.abs(bytes);
  const sign = bytes < 0 ? '-' : '';
  if (abs < 1024) return `${sign}${abs} B`;
  if (abs < 1024 * 1024) return `${sign}${(abs / 1024).toFixed(1)} KB`;
  return `${sign}${(abs / (1024 * 1024)).toFixed(2)} MB`;
}

export function formatDeltaBytes(delta: number): string {
  if (delta === 0) return '±0 B';
  const sign = delta > 0 ? '+' : '-';
  return `${sign}${formatBytes(Math.abs(delta))}`;
}
