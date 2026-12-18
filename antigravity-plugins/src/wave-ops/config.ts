import * as os from 'os';
import * as path from 'path';
import { atomicWriteFileSync, getDataDir, loadState, saveState } from '../shared/workspace';
import { OpsConfig, RepoKey } from './types';

export const DATA_DIR = getDataDir('wave-ops');

export function getDefaultOpsConfig(): OpsConfig {
  const home = os.homedir();
  return {
    pc: {
      path: '/Users/sumingming/repository/shpms-eplat-web',
      scanScript: path.join(home, '.agents', 'skills', 'shpms-eplat-web', 'scripts', 'scan.mjs'),
      label: 'PC 端 (shpms-eplat-web)',
    },
    app: {
      path: '/Users/sumingming/repository/shpms-app',
      scanScript: path.join(home, '.agents', 'skills', 'shpms-app', 'scripts', 'scan.mjs'),
      label: 'App 端 (shpms-app)',
    },
    prodBranch: 'base',
    testBranch: 'master',
    defaultAuthor: 'whw',
    lastFetchedAt: {},
  };
}

function normalizeStr(val: unknown, fallback: string): string {
  return typeof val === 'string' && val.trim() ? val.trim() : fallback;
}

export function loadOpsConfig(): OpsConfig {
  const defaults = getDefaultOpsConfig();
  const state = loadState(DATA_DIR);
  const raw = (state.extra?.opsConfig || {}) as Partial<OpsConfig>;
  const pcRaw = (raw.pc || {}) as Partial<OpsConfig['pc']>;
  const appRaw = (raw.app || {}) as Partial<OpsConfig['app']>;
  const fetchedRaw = (raw.lastFetchedAt || {}) as Partial<OpsConfig['lastFetchedAt']>;

  return {
    pc: {
      path: path.resolve(normalizeStr(pcRaw.path, defaults.pc.path)),
      scanScript: path.resolve(normalizeStr(pcRaw.scanScript, defaults.pc.scanScript)),
      label: normalizeStr(pcRaw.label, defaults.pc.label),
    },
    app: {
      path: path.resolve(normalizeStr(appRaw.path, defaults.app.path)),
      scanScript: path.resolve(normalizeStr(appRaw.scanScript, defaults.app.scanScript)),
      label: normalizeStr(appRaw.label, defaults.app.label),
    },
    prodBranch: normalizeStr(raw.prodBranch, defaults.prodBranch),
    testBranch: normalizeStr(raw.testBranch, defaults.testBranch),
    defaultAuthor: normalizeStr(raw.defaultAuthor, defaults.defaultAuthor),
    lastFetchedAt: {
      pc: typeof fetchedRaw.pc === 'number' ? fetchedRaw.pc : undefined,
      app: typeof fetchedRaw.app === 'number' ? fetchedRaw.app : undefined,
    },
  };
}

export interface OpsConfigPatch {
  pcPath?: string;
  pcScanScript?: string;
  appPath?: string;
  appScanScript?: string;
  defaultAuthor?: string;
}

export function saveOpsConfig(patch: OpsConfigPatch): OpsConfig {
  const current = loadOpsConfig();
  const next: OpsConfig = {
    ...current,
    pc: {
      ...current.pc,
      path: patch.pcPath?.trim() ? path.resolve(patch.pcPath.trim()) : current.pc.path,
      scanScript: patch.pcScanScript?.trim()
        ? path.resolve(patch.pcScanScript.trim())
        : current.pc.scanScript,
    },
    app: {
      ...current.app,
      path: patch.appPath?.trim() ? path.resolve(patch.appPath.trim()) : current.app.path,
      scanScript: patch.appScanScript?.trim()
        ? path.resolve(patch.appScanScript.trim())
        : current.app.scanScript,
    },
    defaultAuthor: patch.defaultAuthor !== undefined ? patch.defaultAuthor.trim() : current.defaultAuthor,
  };
  const state = loadState(DATA_DIR);
  state.extra = { ...(state.extra || {}), opsConfig: next };
  saveState(DATA_DIR, state);
  return next;
}

export function resetOpsConfig(): OpsConfig {
  const current = loadOpsConfig();
  const defaults = getDefaultOpsConfig();
  defaults.lastFetchedAt = { ...current.lastFetchedAt };
  const state = loadState(DATA_DIR);
  state.extra = { ...(state.extra || {}), opsConfig: defaults };
  saveState(DATA_DIR, state);
  return defaults;
}

export function updateLastFetchedAt(repoKey: RepoKey, ts = Date.now()): OpsConfig {
  const current = loadOpsConfig();
  current.lastFetchedAt = {
    ...current.lastFetchedAt,
    [repoKey]: ts,
  };
  const state = loadState(DATA_DIR);
  state.extra = { ...(state.extra || {}), opsConfig: current };
  saveState(DATA_DIR, state);
  return current;
}

export function writeOpsCacheFile(name: string, content: string): void {
  atomicWriteFileSync(path.join(DATA_DIR, name), content);
}
