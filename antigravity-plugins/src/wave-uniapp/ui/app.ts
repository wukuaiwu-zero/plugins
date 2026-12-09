import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import { renderQrSvg } from './qrcode';
import { initRunnerPanel } from './runnerPanel';
import {
  DEFAULT_WGT_FILENAME_TEMPLATE,
  EnvHealthIssue,
  PanelTabMode,
  UniRuntimePoll,
  UniSnapshot,
  WgtRecord,
  WgtStage,
  formatDeltaBytes,
} from '../types';

const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const modeBadge = el<HTMLSpanElement>('modeBadge');
const tabUniapp = el<HTMLButtonElement>('tabUniapp');
const tabRunner = el<HTMLButtonElement>('tabRunner');
const uniappTabDot = el<HTMLSpanElement>('uniappTabDot');
const runnerTabBadge = el<HTMLSpanElement>('runnerTabBadge');
const uniappView = el<HTMLElement>('uniappView');
const runnerView = el<HTMLElement>('runnerView');
const projectSelect = el<HTMLSelectElement>('projectSelect');
const btnSettings = el<HTMLButtonElement>('btnSettings');
const btnRefresh = el<HTMLButtonElement>('btnRefresh');
const btnCloseSettings = el<HTMLButtonElement>('btnCloseSettings');
const btnCancelSettings = el<HTMLButtonElement>('btnCancelSettings');
const contextTelemetry = el<HTMLElement>('contextTelemetry');
const envDoctorBar = el<HTMLElement>('envDoctorBar');
const envDoctorMsg = el<HTMLSpanElement>('envDoctorMsg');
const envDoctorCount = el<HTMLSpanElement>('envDoctorCount');
const btnDoctorAction = el<HTMLButtonElement>('btnDoctorAction');

const envStrip = el<HTMLElement>('envStrip');
const envBranchPill = el<HTMLSpanElement>('envBranchPill');
const envUrlPill = el<HTMLSpanElement>('envUrlPill');
const envWgtPill = el<HTMLSpanElement>('envWgtPill');
const btnRestoreBackup = el<HTMLButtonElement>('btnRestoreBackup');
const projectMeta = el<HTMLElement>('projectMeta');
const metaAppId = el<HTMLSpanElement>('metaAppId');
const metaVersion = el<HTMLSpanElement>('metaVersion');
const metaPath = el<HTMLSpanElement>('metaPath');
const diagPanel = el<HTMLElement>('diagPanel');
const diagList = el<HTMLElement>('diagList');
const btnFixDiagAi = el<HTMLButtonElement>('btnFixDiagAi');
const settingsPanel = el<HTMLDialogElement>('settingsPanel');

const h5StatusPill = el<HTMLSpanElement>('h5StatusPill');
const h5MetaBar = el<HTMLElement>('h5MetaBar');
const h5PortBadge = el<HTMLSpanElement>('h5PortBadge');
const h5BrowserBadge = el<HTMLSpanElement>('h5BrowserBadge');
const btnH5QuickCfg = el<HTMLButtonElement>('btnH5QuickCfg');
const h5HintLine = el<HTMLElement>('h5HintLine');
const h5UrlLine = el<HTMLElement>('h5UrlLine');
const h5UrlText = el<HTMLSpanElement>('h5UrlText');
const btnCopyH5Url = el<HTMLButtonElement>('btnCopyH5Url');
const h5ErrLine = el<HTMLElement>('h5ErrLine');
const btnStartH5 = el<HTMLButtonElement>('btnStartH5');
const btnStartH5Label = el<HTMLSpanElement>('btnStartH5Label');
const btnStartH5Sub = el<HTMLSpanElement>('btnStartH5Sub');
const h5StartingRow = el<HTMLElement>('h5StartingRow');
const btnStopH5Starting = el<HTMLButtonElement>('btnStopH5Starting');
const h5RunningGrid = el<HTMLElement>('h5RunningGrid');
const btnOpenBrowser = el<HTMLButtonElement>('btnOpenBrowser');
const btnToggleQr = el<HTMLButtonElement>('btnToggleQr');
const btnToggleQrLabel = el<HTMLSpanElement>('btnToggleQrLabel');
const btnRestartH5 = el<HTMLButtonElement>('btnRestartH5');
const btnStopH5 = el<HTMLButtonElement>('btnStopH5');
const h5QrDrawer = el<HTMLElement>('h5QrDrawer');
const h5QrBox = el<HTMLElement>('h5QrBox');
const h5QrUrlText = el<HTMLElement>('h5QrUrlText');
const h5LanIpRow = el<HTMLElement>('h5LanIpRow');
const lanIpSelect = el<HTMLSelectElement>('lanIpSelect');
const btnCopyLanUrl = el<HTMLButtonElement>('btnCopyLanUrl');

const wgtStatusPill = el<HTMLSpanElement>('wgtStatusPill');
const wgtVersionBar = el<HTMLElement>('wgtVersionBar');
const wgtVersionBadge = el<HTMLSpanElement>('wgtVersionBadge');
const wgtSameVersionWarn = el<HTMLSpanElement>('wgtSameVersionWarn');
const btnBumpPatch = el<HTMLButtonElement>('btnBumpPatch');
const btnBumpMinor = el<HTMLButtonElement>('btnBumpMinor');
const wgtInfoLine = el<HTMLElement>('wgtInfoLine');
const wgtProgressBar = el<HTMLElement>('wgtProgressBar');
const wgtStageText = el<HTMLSpanElement>('wgtStageText');
const wgtElapsedText = el<HTMLSpanElement>('wgtElapsedText');
const btnCancelWgt = el<HTMLButtonElement>('btnCancelWgt');
const wgtEnvButtons = el<HTMLElement>('wgtEnvButtons');
const wgtGenericRow = el<HTMLElement>('wgtGenericRow');
const btnBuildWgtTest = el<HTMLButtonElement>('btnBuildWgtTest');
const btnBuildWgtProd = el<HTMLButtonElement>('btnBuildWgtProd');
const btnBuildWgtGeneric = el<HTMLButtonElement>('btnBuildWgtGeneric');
const lblTestSub = el<HTMLSpanElement>('lblTestSub');
const lblProdTitle = el<HTMLSpanElement>('lblProdTitle');
const lblProdSub = el<HTMLSpanElement>('lblProdSub');
const wgtHealthBox = el<HTMLElement>('wgtHealthBox');
const wgtHealthSummary = el<HTMLElement>('wgtHealthSummary');
const wgtHealthWarn = el<HTMLElement>('wgtHealthWarn');
const wgtTopFiles = el<HTMLElement>('wgtTopFiles');
const wgtFooterRow = el<HTMLElement>('wgtFooterRow');
const btnRevealLastWgt = el<HTMLButtonElement>('btnRevealLastWgt');

const recentWgtsSection = el<HTMLElement>('recentWgtsSection');
const recentWgtsCount = el<HTMLSpanElement>('recentWgtsCount');
const recentWgtsList = el<HTMLElement>('recentWgtsList');

const mpWeixinPill = el<HTMLSpanElement>('mpWeixinPill');
const mpWeixinOutLine = el<HTMLElement>('mpWeixinOutLine');
const mpWeixinOutText = el<HTMLSpanElement>('mpWeixinOutText');
const mpWeixinErrLine = el<HTMLElement>('mpWeixinErrLine');
const btnBuildMpWeixin = el<HTMLButtonElement>('btnBuildMpWeixin');
const btnOpenMpWeixin = el<HTMLButtonElement>('btnOpenMpWeixin');
const btnRevealMpWeixin = el<HTMLButtonElement>('btnRevealMpWeixin');
const mpWeixinNoCliHint = el<HTMLElement>('mpWeixinNoCliHint');

const logBox = el<HTMLPreElement>('logBox');
const logLiveDot = el<HTMLSpanElement>('logLiveDot');
const btnCopyLogs = el<HTMLButtonElement>('btnCopyLogs');
const toastBar = el<HTMLElement>('toastBar');
const btnSendErrorAi = el<HTMLButtonElement>('btnSendErrorAi');

const cfgTestBranch = el<HTMLInputElement>('cfgTestBranch');
const cfgProdBranch = el<HTMLInputElement>('cfgProdBranch');
const cfgTestUrl = el<HTMLInputElement>('cfgTestUrl');
const cfgProdUrl = el<HTMLInputElement>('cfgProdUrl');
const cfgH5Port = el<HTMLInputElement>('cfgH5Port');
const cfgWgtDir = el<HTMLInputElement>('cfgWgtDir');
const cfgWgtTpl = el<HTMLInputElement>('cfgWgtTpl');
const cfgHbxPath = el<HTMLInputElement>('cfgHbxPath');
const cfgAutoBrowser = el<HTMLInputElement>('cfgAutoBrowser');
const cfgAutoFinder = el<HTMLInputElement>('cfgAutoFinder');
const cfgRestoreBranch = el<HTMLInputElement>('cfgRestoreBranch');

let currentState: UniSnapshot | null = null;
let activeTab: PanelTabMode = 'uniapp';
let pollTimer: number | null = null;
let pollIntervalMs = 0;
let desiredPollIntervalMs = 0;
let pollInFlight = false;
let elapsedTimer: number | null = null;
let toastTimer: number | null = null;
let actionSeq = 0;
let appliedActionSeq = 0;
let canSendMessage = false;
let settingsLoaded = false;
let prodConfirmPending = false;
let prodConfirmTimer: number | null = null;
let renamingWgtPath: string | null = null;
let qrExpanded = false;
let selectedLanIp: string | null = null;
let lastRenderedQrUrl: string | null = null;
let currentDoctorAction: EnvHealthIssue['action'] | undefined;
let lastRenderedLogText: string | null = null;
let pendingLogState: { text: string; hasLogs: boolean } | null = null;
let isPointerSelectingLog = false;
let lastProjectsSig = '';
let lastDiagSig = '';

const app = new App({ name: 'Wave UniApp', version: '1.0.0' }, {});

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

let hostExplicitTheme = false;

function syncTheme(theme?: 'light' | 'dark', vars?: Record<string, string | undefined>) {
  if (theme || vars?.['--color-background-primary'] || vars?.['--color-background-secondary']) {
    hostExplicitTheme = true;
  }
  const resolved =
    theme ||
    inferThemeFromColor(vars?.['--color-background-primary'] || vars?.['--color-background-secondary']) ||
    (window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light');
  document.documentElement.dataset.theme = resolved;
  applyDocumentTheme(resolved);
}

syncTheme();

const darkMediaQuery = window.matchMedia('(prefers-color-scheme: dark)');
darkMediaQuery.addEventListener?.('change', () => {
  if (!hostExplicitTheme) syncTheme();
});

const WGT_STAGE_ORDER: WgtStage[] = ['switching_branch', 'compiling', 'zipping', 'restoring'];
const EMPTY_LOG_PLACEHOLDER =
  '等待操作… 日常开发点击「启动 H5 预览」，发版直接点击测试或正式 WGT 按钮（打包结束自动还原 config/index.js）。';

function getLogSelectedText(): string {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return '';
  const anchorInLog = sel.anchorNode ? logBox.contains(sel.anchorNode) : false;
  const focusInLog = sel.focusNode ? logBox.contains(sel.focusNode) : false;
  if (!anchorInLog && !focusInLog) return '';
  return sel.toString();
}

function hasActiveLogSelection(): boolean {
  return isPointerSelectingLog || getLogSelectedText().length > 0;
}

function applyLogRender(text: string, hasLogs: boolean, force = false): void {
  if (!force && hasActiveLogSelection()) {
    pendingLogState = { text, hasLogs };
    return;
  }
  pendingLogState = null;
  logBox.classList.toggle('empty', !hasLogs);
  if (text === lastRenderedLogText) return;
  const wasNearBottom = logBox.scrollHeight - logBox.scrollTop - logBox.clientHeight < 48;
  logBox.textContent = text;
  lastRenderedLogText = text;
  if (wasNearBottom) logBox.scrollTop = logBox.scrollHeight;
}

function flushPendingLogRender(): void {
  if (!pendingLogState || hasActiveLogSelection()) return;
  const { text, hasLogs } = pendingLogState;
  applyLogRender(text, hasLogs);
}

function setPill(pill: HTMLElement, variant: 'stopped' | 'starting' | 'running' | 'error', text: string) {
  pill.className = `pill ${variant}`;
  const label = pill.querySelector('.pill-label');
  if (label) {
    label.textContent = text;
  } else {
    pill.textContent = text;
  }
}

function setSettingsOpen(open: boolean) {
  if (open) {
    if (!settingsPanel.open) {
      if (typeof settingsPanel.showModal === 'function') {
        settingsPanel.showModal();
      } else {
        settingsPanel.setAttribute('open', '');
      }
    }
  } else if (settingsPanel.open) {
    if (typeof settingsPanel.close === 'function') {
      settingsPanel.close();
    } else {
      settingsPanel.removeAttribute('open');
    }
  }
  btnSettings.classList.toggle('is-active', settingsPanel.open);
  btnSettings.setAttribute('aria-expanded', String(settingsPanel.open));
}

settingsPanel.addEventListener('close', () => {
  btnSettings.classList.remove('is-active');
  btnSettings.setAttribute('aria-expanded', 'false');
});

if (typeof HTMLDialogElement !== 'undefined' && !('closedBy' in HTMLDialogElement.prototype)) {
  const isOutside = (e: PointerEvent, dialog: HTMLDialogElement) => {
    const r = dialog.getBoundingClientRect();
    return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
  };
  let pressedOutside = false;
  settingsPanel.addEventListener('pointerdown', (e) => {
    pressedOutside = isOutside(e, settingsPanel);
  });
  settingsPanel.addEventListener('pointerup', (e) => {
    if (pressedOutside && isOutside(e, settingsPanel)) {
      setSettingsOpen(false);
    }
  });
}

function updateWgtStepper(stage: WgtStage) {
  const activeIdx = WGT_STAGE_ORDER.indexOf(stage);
  const items = wgtProgressBar.querySelectorAll<HTMLElement>('.step-item');
  items.forEach((item) => {
    const stepKey = item.dataset.step as WgtStage | undefined;
    const idx = stepKey ? WGT_STAGE_ORDER.indexOf(stepKey) : -1;
    item.classList.toggle('done', activeIdx > idx && idx >= 0);
    item.classList.toggle('active', activeIdx === idx && idx >= 0);
  });
}

function showToast(msg: string, isError = false) {
  toastBar.textContent = msg;
  toastBar.className = isError ? 'toast error' : 'toast';
  toastBar.classList.remove('hidden');
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    toastBar.classList.add('hidden');
    toastTimer = null;
  }, 4200);
}

function shortUrl(url: string | null): string {
  if (!url) return '未识别';
  return url.replace(/^https?:\/\//, '');
}

function formatStageLabel(stage: WgtStage): string {
  switch (stage) {
    case 'switching_branch':
      return '阶段 1/4 · 校验与切换目标分支…';
    case 'compiling':
      return '阶段 2/4 · 编译 App 资源…';
    case 'zipping':
      return '阶段 3/4 · 封装 .wgt 并执行结构体检…';
    case 'restoring':
      return '阶段 4/4 · 还原 config/index.js 与原分支…';
    default:
      return '正在打包…';
  }
}

function updateElapsedDisplay() {
  const wgt = currentState?.wgt;
  if (!wgt || !wgt.building || !wgt.startedAt) return;
  const sec = Math.max(0, Math.floor((Date.now() - wgt.startedAt) / 1000));
  const avgSec = wgt.avgDurationMs ? Math.max(1, Math.round(wgt.avgDurationMs / 1000)) : null;
  wgtElapsedText.textContent = avgSec ? `已耗时 ${sec}s（历史平均 ~${avgSec}s）` : `已耗时 ${sec}s`;
}

function buildLanUrlFromLocal(localUrl: string, ip: string): string {
  try {
    const u = new URL(localUrl);
    u.hostname = ip;
    return u.toString();
  } catch {
    return localUrl.replace(/\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0)/i, `//${ip}`);
  }
}

function renderQrDrawer(snap: UniSnapshot) {
  const h5 = snap.h5;
  const ips = h5.lanIps || [];
  const canShowQr = h5.status === 'running' && Boolean(h5.url) && (Boolean(h5.lanUrl) || ips.length > 0);
  btnToggleQr.classList.toggle('hidden', !canShowQr);

  if (!canShowQr) {
    qrExpanded = false;
    h5QrDrawer.classList.add('hidden');
    btnToggleQrLabel.textContent = '手机扫码';
    btnToggleQr.classList.remove('is-active');
    lastRenderedQrUrl = null;
    return;
  }

  btnToggleQrLabel.textContent = qrExpanded ? '收起扫码' : '手机扫码';
  btnToggleQr.classList.toggle('is-active', qrExpanded);
  h5QrDrawer.classList.toggle('hidden', !qrExpanded);
  if (!qrExpanded) return;

  if (!selectedLanIp || !ips.includes(selectedLanIp)) {
    selectedLanIp = ips[0] || null;
  }

  if (ips.length > 1) {
    h5LanIpRow.classList.remove('hidden');
    lanIpSelect.innerHTML = '';
    for (const ip of ips) {
      const opt = document.createElement('option');
      opt.value = ip;
      opt.textContent = ip;
      if (ip === selectedLanIp) opt.selected = true;
      lanIpSelect.appendChild(opt);
    }
  } else {
    h5LanIpRow.classList.add('hidden');
  }

  const targetLanUrl =
    selectedLanIp && h5.url ? buildLanUrlFromLocal(h5.url, selectedLanIp) : h5.lanUrl || '';
  h5QrUrlText.textContent = targetLanUrl;

  if (targetLanUrl && targetLanUrl !== lastRenderedQrUrl) {
    try {
      h5QrBox.innerHTML = renderQrSvg(targetLanUrl, { ecc: 'M', quietZone: 4 });
      lastRenderedQrUrl = targetLanUrl;
    } catch (err) {
      lastRenderedQrUrl = null;
      h5QrBox.innerHTML = '';
      const fallback = document.createElement('div');
      fallback.className = 'err-line';
      fallback.textContent = `二维码生成失败：${err instanceof Error ? err.message : String(err)}`;
      h5QrBox.appendChild(fallback);
    }
  }
}

async function openFileInHost(absPath: string) {
  try {
    const res = await app.request(
      {
        method: 'com.google.antigravity/toggle-aux-pane',
        params: { tabType: 'fileView', uri: `file://${encodeURI(absPath)}` },
      } as never,
      z.object({ isError: z.boolean().optional() }).passthrough(),
    );
    if (res?.isError) showToast('请在对话右侧面板中打开此文件');
  } catch {
    showToast('当前视图不支持打开宿主文件标签页');
  }
}

function resetProdConfirm() {
  prodConfirmPending = false;
  if (prodConfirmTimer) {
    window.clearTimeout(prodConfirmTimer);
    prodConfirmTimer = null;
  }
  btnBuildWgtProd.classList.remove('confirming');
  lblProdTitle.textContent = '打包正式 WGT';
}

function renderRecentWgts(list: WgtRecord[]) {
  if (list.length === 0) {
    renamingWgtPath = null;
    recentWgtsSection.classList.add('hidden');
    return;
  }

  if (renamingWgtPath && !list.some((w) => w.filePath === renamingWgtPath)) {
    renamingWgtPath = null;
  }

  recentWgtsSection.classList.remove('hidden');
  recentWgtsCount.textContent = String(list.length);
  recentWgtsList.innerHTML = '';

  const configuredTpl = (currentState?.settings.wgtFileNameTemplate || DEFAULT_WGT_FILENAME_TEMPLATE).trim();
  const fixedDefaultName = configuredTpl && !configuredTpl.includes('${') ? configuredTpl : null;

  for (const rec of list) {
    const row = document.createElement('div');
    row.className = 'wgt-item';

    if (renamingWgtPath === rec.filePath) {
      const form = document.createElement('div');
      form.className = 'wgt-rename-row';

      const input = document.createElement('input');
      input.type = 'text';
      input.className = 'wgt-rename-input';
      input.value = fixedDefaultName && rec.fileName !== fixedDefaultName ? fixedDefaultName : rec.fileName;
      input.placeholder = fixedDefaultName || rec.fileName;

      const commit = async () => {
        const nextName = input.value.trim();
        if (!nextName) {
          showToast('文件名不能为空', true);
          return;
        }
        renamingWgtPath = null;
        const res = await callTool('app_rename_wgt', { filePath: rec.filePath, newFileName: nextName });
        if (res && !res.isError) {
          const msg =
            res.content?.find((c): c is { type: 'text'; text: string } => c.type === 'text')?.text || '重命名成功';
          showToast(msg);
        }
      };

      const cancel = () => {
        renamingWgtPath = null;
        renderRecentWgts(currentState?.wgt.recent || list);
      };

      input.addEventListener('keydown', (ev) => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          void commit();
        } else if (ev.key === 'Escape') {
          ev.preventDefault();
          cancel();
        }
      });

      const btnOk = document.createElement('button');
      btnOk.className = 'btn primary sm';
      btnOk.textContent = '确认';
      btnOk.addEventListener('click', () => void commit());

      const btnCancel = document.createElement('button');
      btnCancel.className = 'btn ghost sm';
      btnCancel.textContent = '取消';
      btnCancel.addEventListener('click', cancel);

      form.append(input, btnOk, btnCancel);
      row.appendChild(form);
      recentWgtsList.appendChild(row);
      window.requestAnimationFrame(() => {
        input.focus();
        input.select();
      });
      continue;
    }

    const meta = document.createElement('div');
    meta.className = 'wgt-meta';

    const name = document.createElement('div');
    name.className = 'wgt-name';
    if (rec.envProfile === 'prod' || rec.envProfile === 'test') {
      const badge = document.createElement('span');
      badge.className = `env-tag ${rec.envProfile}`;
      badge.textContent = rec.envProfile === 'prod' ? '正式' : '测试';
      name.appendChild(badge);
    }
    if (rec.healthOk === false || rec.sizeSurgeWarning) {
      const warnBadge = document.createElement('span');
      warnBadge.className = 'env-tag warn';
      warnBadge.textContent = rec.healthOk === false ? '异常' : '体积激增';
      name.appendChild(warnBadge);
    }
    const fileLabel = document.createElement('span');
    fileLabel.className = 'wgt-filename truncate';
    fileLabel.textContent = rec.fileName;
    fileLabel.title = rec.fileName;
    name.appendChild(fileLabel);

    const parts: string[] = [rec.projectName];
    if (rec.versionName) {
      parts.push(`v${rec.versionName}${rec.versionCode ? `(${rec.versionCode})` : ''}`);
    }
    parts.push(rec.sizeLabel);
    if (typeof rec.sizeDeltaBytes === 'number') {
      parts.push(formatDeltaBytes(rec.sizeDeltaBytes));
    }
    if (typeof rec.fileCount === 'number') {
      parts.push(`${rec.fileCount}文件`);
    }
    parts.push(new Date(rec.builtAt).toLocaleString());

    const sub = document.createElement('div');
    sub.className = 'wgt-sub truncate';
    sub.textContent = parts.join(' · ');
    meta.append(name, sub);

    const actions = document.createElement('div');
    actions.className = 'wgt-actions';

    const btnRename = document.createElement('button');
    btnRename.className = 'btn ghost xs';
    btnRename.textContent = '改名';
    btnRename.addEventListener('click', () => {
      renamingWgtPath = rec.filePath;
      renderRecentWgts(currentState?.wgt.recent || list);
    });

    const btnReveal = document.createElement('button');
    btnReveal.className = 'btn secondary xs';
    btnReveal.textContent = 'Finder';
    btnReveal.title = '在 Finder 中显示';
    btnReveal.addEventListener('click', () => void callTool('app_reveal_file', { filePath: rec.filePath }));

    actions.append(btnRename, btnReveal);
    row.append(meta, actions);
    recentWgtsList.appendChild(row);
  }
}

function renderState(snap: UniSnapshot) {
  currentState = snap;

  const projectsSig = `${snap.activeProject?.rootDir || ''}|${snap.projects
    .map((p) => `${p.rootDir}:${p.displayName}:${p.manifest.appid}`)
    .join(',')}`;
  if (projectsSig !== lastProjectsSig) {
    lastProjectsSig = projectsSig;
    projectSelect.innerHTML = '';
    if (snap.projects.length === 0) {
      const opt = document.createElement('option');
      opt.value = '';
      opt.textContent = '未检测到 uni-app 项目 — 点击右侧选择目录';
      projectSelect.appendChild(opt);
    } else {
      for (const p of snap.projects) {
        const opt = document.createElement('option');
        opt.value = p.rootDir;
        opt.textContent = `${p.displayName} (${p.manifest.appid})`;
        if (snap.activeProject && p.rootDir === snap.activeProject.rootDir) opt.selected = true;
        projectSelect.appendChild(opt);
      }
    }
  }

  // Environment Doctor Strip
  const health = snap.envHealth;
  if (health && !health.ok && health.issues.length > 0) {
    const first = health.issues[0];
    envDoctorBar.className = first.severity === 'error' ? 'doctor-bar error' : 'doctor-bar';
    envDoctorMsg.textContent = first.message;
    envDoctorMsg.title = health.issues.map((i) => `• ${i.message}`).join('\n');
    if (health.issues.length > 1) {
      envDoctorCount.textContent = `+${health.issues.length - 1}项`;
      envDoctorCount.classList.remove('hidden');
    } else {
      envDoctorCount.classList.add('hidden');
    }
    currentDoctorAction = first.action;
    if (first.action) {
      btnDoctorAction.classList.remove('hidden');
      btnDoctorAction.textContent =
        first.action === 'open_settings'
          ? '检查设置'
          : first.action === 'restore_backup'
            ? '立即还原'
            : '查看详情';
    } else {
      btnDoctorAction.classList.add('hidden');
    }
  } else {
    currentDoctorAction = undefined;
    envDoctorBar.classList.add('hidden');
  }

  const active = snap.activeProject;
  const env = snap.envStatus;

  if (activeTab === 'runner') {
    modeBadge.textContent = '通用运行 · 无需 Git';
    modeBadge.className = 'badge';
  } else if (active) {
    modeBadge.textContent = active.modeLabel;
    modeBadge.className = 'badge';
  } else {
    modeBadge.textContent = '未选择项目';
    modeBadge.className = 'badge muted';
  }

  if (active) {
    projectMeta.classList.remove('hidden');
    metaAppId.textContent = active.manifest.appid;
    metaVersion.textContent = `v${active.manifest.versionName} (${active.manifest.versionCode})`;
    metaPath.textContent = active.rootDir;
    metaPath.title = active.rootDir;
  } else {
    projectMeta.classList.add('hidden');
  }

  // Live env strip & unified telemetry bar
  const hasEnvStrip = Boolean(env && (env.hasEnvConfig || env.gitBranch));
  if (hasEnvStrip && env) {
    envStrip.classList.remove('hidden');
    if (env.gitBranch) {
      const isProdBranch = env.gitBranch === snap.settings.prodBranch;
      envBranchPill.textContent = `⎇ ${env.gitBranch}${env.gitDirtyCount > 0 ? ` · ${env.gitDirtyCount}改动` : ''}`;
      envBranchPill.className = `env-pill branch ${isProdBranch ? 'prod' : ''}`;
      envBranchPill.classList.remove('hidden');
    } else {
      envBranchPill.classList.add('hidden');
    }

    if (env.hasEnvConfig) {
      const isProdUrl = Boolean(snap.settings.prodBaseUrl && env.currentBaseUrl === snap.settings.prodBaseUrl);
      envUrlPill.textContent = `${isProdUrl ? '正式' : '测试'} ${shortUrl(env.currentBaseUrl)}`;
      envUrlPill.title = env.currentBaseUrl || '';
      envUrlPill.className = `env-pill url mono truncate ${isProdUrl ? 'prod' : ''}`;
      envUrlPill.classList.remove('hidden');

      envWgtPill.textContent = `isWgt: ${String(env.currentIsWgt)}`;
      envWgtPill.className = `env-pill wgt mono ${env.currentIsWgt ? 'on' : ''}`;
      envWgtPill.classList.remove('hidden');
    } else {
      envUrlPill.classList.add('hidden');
      envWgtPill.classList.add('hidden');
    }

    btnRestoreBackup.classList.toggle('hidden', !env.hasPendingBackup);
  } else {
    envStrip.classList.add('hidden');
  }

  contextTelemetry.classList.toggle('hidden', !active && !hasEnvStrip);

  // Diagnostics panel
  const canCreateConv = Boolean(snap.hostBridge?.canCreateConversation);
  const aiDiagLabel = canSendMessage
    ? '✦ 让 AI 帮我修复'
    : canCreateConv
      ? '✦ 新建 AI 对话修复'
      : '✦ 复制报错给 AI';
  const aiLogLabel = canSendMessage
    ? '✦ 发给 AI 修报错'
    : canCreateConv
      ? '✦ 新建 AI 对话修报错'
      : '✦ 复制报错给 AI';
  const aiTooltip = canSendMessage
    ? '直接发送报错诊断到当前对话'
    : canCreateConv
      ? '创建新的 AI 对话并自动提交报错诊断'
      : '左侧全局视图未绑定对话，点击复制报错诊断提示词（在对话右侧面板打开可一键直发）';

  btnFixDiagAi.textContent = aiDiagLabel;
  btnFixDiagAi.title = aiTooltip;
  btnSendErrorAi.textContent = aiLogLabel;
  btnSendErrorAi.title = aiTooltip;

  if (snap.diagnostics && snap.diagnostics.length > 0) {
    diagPanel.classList.remove('hidden');
    btnFixDiagAi.classList.remove('hidden');
    const diagSig = snap.diagnostics
      .map((d) => `${d.kind}|${d.filePath || ''}|${d.absPath || ''}|${d.line || ''}|${d.summary}`)
      .join('\n');
    if (diagSig !== lastDiagSig) {
      lastDiagSig = diagSig;
      diagList.innerHTML = '';
      for (const d of snap.diagnostics) {
        const row = document.createElement('div');
        row.className = 'diag-item';
        const tag = document.createElement('span');
        tag.className = 'diag-tag';
        tag.textContent = d.kind === 'git-conflict' ? 'Git 冲突' : d.kind === 'sass' ? 'Sass 错误' : '编译报错';

        const body = document.createElement('div');
        body.className = 'diag-body';
        if (d.filePath) {
          const fileEl = document.createElement('span');
          fileEl.className = 'diag-file mono';
          fileEl.textContent = `${d.filePath}${d.line ? `:${d.line}` : ''}`;
          if (d.absPath) {
            fileEl.style.cursor = 'pointer';
            fileEl.addEventListener('click', () => void openFileInHost(d.absPath!));
          }
          body.appendChild(fileEl);
        }
        const msgEl = document.createElement('div');
        msgEl.className = 'diag-msg';
        msgEl.textContent = d.summary;
        body.appendChild(msgEl);

        row.append(tag, body);
        diagList.appendChild(row);
      }
    }
  } else {
    lastDiagSig = '';
    diagPanel.classList.add('hidden');
  }

  // H5 Card
  const h5 = snap.h5;
  const h5UrlLabel = snap.settings.testBaseUrl
    ? shortUrl(snap.settings.testBaseUrl)
    : shortUrl(env?.currentBaseUrl || null);
  const h5HintText = env?.hasEnvConfig
    ? `当前分支 · ${h5UrlLabel} · isWgt: false`
    : '免开 HBuilderX，编译并自动打开默认浏览器';
  h5HintLine.textContent = h5HintText;
  h5HintLine.title = h5HintText;
  h5ErrLine.classList.add('hidden');

  const h5PortLabel = snap.settings.h5Port > 0 ? `:${snap.settings.h5Port}` : '自动';
  h5PortBadge.textContent = h5PortLabel;
  h5BrowserBadge.textContent = snap.settings.autoOpenBrowser ? '自动开浏览器' : '手动打开';

  const h5SubText = env?.hasEnvConfig
    ? `${env.gitBranch || '当前分支'} · 测试环境 · isWgt: false`
    : `免开 HBuilderX · 端口 ${h5PortLabel} · 热重载`;
  btnStartH5Sub.textContent = h5SubText;
  btnStartH5Sub.title = h5SubText;

  if (h5.status === 'running') {
    setPill(h5StatusPill, 'running', '运行中');
    h5MetaBar.classList.add('hidden');
    h5UrlLine.classList.remove('hidden');
    h5UrlText.textContent = h5.url || '';
    h5UrlText.title = h5.url || '';
    btnStartH5.classList.add('hidden');
    h5StartingRow.classList.add('hidden');
    h5RunningGrid.classList.remove('hidden');
    btnRestartH5.disabled = !active || snap.wgt.building;
  } else if (h5.status === 'starting') {
    setPill(h5StatusPill, 'starting', '编译启动中…');
    h5MetaBar.classList.toggle('hidden', !active);
    h5UrlLine.classList.add('hidden');
    btnStartH5.classList.add('hidden');
    h5StartingRow.classList.remove('hidden');
    h5RunningGrid.classList.add('hidden');
  } else if (h5.status === 'error') {
    setPill(h5StatusPill, 'error', '编译失败');
    h5MetaBar.classList.toggle('hidden', !active);
    h5UrlLine.classList.add('hidden');
    h5ErrLine.classList.remove('hidden');
    h5ErrLine.textContent = h5.errorSummary || '编译出错，请查看日志';
    btnStartH5.classList.remove('hidden');
    btnStartH5.disabled = !active || snap.wgt.building;
    btnStartH5Label.textContent = '重新启动 H5 预览';
    h5StartingRow.classList.add('hidden');
    h5RunningGrid.classList.add('hidden');
  } else {
    setPill(h5StatusPill, 'stopped', '已停止');
    h5MetaBar.classList.toggle('hidden', !active);
    h5UrlLine.classList.add('hidden');
    btnStartH5.classList.remove('hidden');
    btnStartH5.disabled = !active || snap.wgt.building;
    btnStartH5Label.textContent = '启动 H5 预览';
    h5StartingRow.classList.add('hidden');
    h5RunningGrid.classList.add('hidden');
  }
  renderQrDrawer(snap);

  // WGT Card & Version Check
  const wgt = snap.wgt;
  const hasEnv = Boolean(env?.hasEnvConfig);
  wgtEnvButtons.classList.toggle('hidden', !hasEnv);
  wgtGenericRow.classList.toggle('hidden', hasEnv);

  if (active) {
    wgtVersionBar.classList.remove('hidden');
    wgtVersionBadge.textContent = `v${active.manifest.versionName} (${active.manifest.versionCode})`;
    wgtSameVersionWarn.classList.toggle('hidden', !wgt.sameVersionAsLast);
    btnBumpPatch.disabled = wgt.building;
    btnBumpMinor.disabled = wgt.building;
  } else {
    wgtVersionBar.classList.add('hidden');
  }

  lblTestSub.textContent = `${snap.settings.testBranch} · ${snap.settings.testBaseUrl ? shortUrl(snap.settings.testBaseUrl) : '未配置地址'}`;
  lblProdSub.textContent = `${snap.settings.prodBranch} · ${snap.settings.prodBaseUrl ? shortUrl(snap.settings.prodBaseUrl) : '未配置地址'}`;

  const disabledWgt = !active || wgt.building;
  btnBuildWgtTest.disabled = disabledWgt;
  btnBuildWgtProd.disabled = disabledWgt;
  btnBuildWgtGeneric.disabled = disabledWgt;

  if (wgt.building) {
    const label = wgt.buildingEnv === 'prod' ? '正式包' : wgt.buildingEnv === 'test' ? '测试包' : 'WGT';
    setPill(wgtStatusPill, 'starting', wgt.cancelRequested ? '正在取消…' : `打包${label}中…`);
    wgtInfoLine.className = 'hint-strip truncate hidden';
    wgtProgressBar.classList.remove('hidden');
    wgtStageText.textContent = wgt.cancelRequested ? '正在终止子进程并还原 config/index.js…' : formatStageLabel(wgt.stage);
    updateWgtStepper(wgt.stage);
    btnCancelWgt.disabled = wgt.cancelRequested;
    btnCancelWgt.textContent = wgt.cancelRequested ? '取消中…' : '取消打包';
    updateElapsedDisplay();
  } else {
    wgtProgressBar.classList.add('hidden');
    wgtInfoLine.classList.remove('hidden');

    if (wgt.lastError) {
      setPill(wgtStatusPill, 'error', '打包失败');
      wgtInfoLine.className = 'err-line';
      wgtInfoLine.textContent = wgt.lastError;
      wgtInfoLine.title = wgt.lastError;
    } else if (wgt.lastCancelled) {
      setPill(wgtStatusPill, 'stopped', '已取消');
      wgtInfoLine.className = 'hint-strip truncate';
      wgtInfoLine.textContent = '打包已取消，config/index.js 与原分支已安全还原。';
      wgtInfoLine.title = wgtInfoLine.textContent;
    } else if (wgt.lastSuccess) {
      setPill(wgtStatusPill, wgt.lastSuccess.healthOk === false ? 'error' : 'running', wgt.lastSuccess.healthOk === false ? '产物异常' : '打包成功');
      wgtInfoLine.className = 'hint-strip truncate';
      const verTag = wgt.lastSuccess.versionName ? ` · v${wgt.lastSuccess.versionName}(${wgt.lastSuccess.versionCode || ''})` : '';
      wgtInfoLine.textContent = `${wgt.lastSuccess.fileName} (${wgt.lastSuccess.sizeLabel}${verTag}) · 配置已还原`;
      wgtInfoLine.title = wgtInfoLine.textContent;
    } else {
      setPill(wgtStatusPill, 'stopped', '待命');
      wgtInfoLine.className = 'hint-strip truncate';
      const outName = snap.settings.wgtFileNameTemplate || DEFAULT_WGT_FILENAME_TEMPLATE;
      wgtInfoLine.textContent = hasEnv
        ? `输出 ${outName} · 切分支 → 打包 → 自动还原`
        : `输出 ${outName} · 免开 HBuilderX 编译并封装 .wgt`;
      wgtInfoLine.title = wgtInfoLine.textContent;
    }
  }

  // WGT Health & Size Delta Box (structured metric chips)
  const latest = wgt.lastSuccess;
  if (!wgt.building && !wgt.lastCancelled && latest && (typeof latest.fileCount === 'number' || (latest.healthWarnings && latest.healthWarnings.length > 0))) {
    wgtHealthBox.classList.remove('hidden');
    wgtHealthSummary.innerHTML = '';

    const addChip = (text: string, extraClass = '') => {
      const chip = document.createElement('span');
      chip.className = `health-chip ${extraClass}`.trim();
      chip.textContent = text;
      wgtHealthSummary.appendChild(chip);
    };

    addChip(
      latest.healthOk === false ? '✕ 缺少 manifest.json' : '✓ manifest 正常',
      latest.healthOk === false ? 'bad' : 'ok',
    );
    if (typeof latest.fileCount === 'number') {
      addChip(`${latest.fileCount} 文件`, 'mono');
    }
    addChip(latest.sizeLabel, 'mono');
    if (typeof latest.sizeDeltaBytes === 'number') {
      const deltaCls =
        latest.sizeDeltaBytes > 0 ? 'mono delta-up' : latest.sizeDeltaBytes < 0 ? 'mono delta-down' : 'mono';
      addChip(`较上次 ${formatDeltaBytes(latest.sizeDeltaBytes)}`, deltaCls);
    } else {
      addChip('首次基线');
    }

    if (latest.healthWarnings && latest.healthWarnings.length > 0) {
      wgtHealthWarn.classList.remove('hidden');
      wgtHealthWarn.textContent = latest.healthWarnings.map((w) => `⚠ ${w}`).join('\n');
    } else {
      wgtHealthWarn.classList.add('hidden');
    }

    if (latest.sizeSurgeWarning && latest.topFiles && latest.topFiles.length > 0) {
      wgtTopFiles.classList.remove('hidden');
      wgtTopFiles.innerHTML = '';
      const title = document.createElement('div');
      title.className = 'wgt-top-title';
      title.textContent = '体积 Top 5 文件（排查大图/视频误打入）：';
      wgtTopFiles.appendChild(title);
      for (const f of latest.topFiles) {
        const row = document.createElement('div');
        row.className = 'wgt-top-item';
        const pathEl = document.createElement('span');
        pathEl.className = 'wgt-top-path mono';
        pathEl.textContent = f.path;
        pathEl.title = f.path;
        const sizeEl = document.createElement('span');
        sizeEl.className = 'wgt-top-size mono';
        sizeEl.textContent = `${f.sizeLabel} (压缩 ${f.compressedLabel})`;
        row.append(pathEl, sizeEl);
        wgtTopFiles.appendChild(row);
      }
    } else {
      wgtTopFiles.classList.add('hidden');
    }
  } else {
    wgtHealthBox.classList.add('hidden');
  }

  wgtFooterRow.classList.toggle('hidden', !wgt.lastSuccess);
  btnRevealLastWgt.classList.toggle('hidden', !wgt.lastSuccess);

  // Recent WGTs (avoid interrupting active inline rename input during background polling)
  const editingRename = Boolean(renamingWgtPath && recentWgtsList.contains(document.activeElement));
  if (!editingRename) {
    renderRecentWgts(wgt.recent);
  }

  // WeChat Mini Program section
  const mp = snap.mpWeixin;
  btnBuildMpWeixin.disabled = !active || mp.building || wgt.building;
  if (mp.building) {
    setPill(mpWeixinPill, 'starting', '编译中…');
    mpWeixinErrLine.classList.add('hidden');
  } else if (mp.lastError) {
    setPill(mpWeixinPill, 'error', '编译失败');
    mpWeixinErrLine.textContent = mp.lastError;
    mpWeixinErrLine.classList.remove('hidden');
  } else if (mp.lastOutDir) {
    setPill(mpWeixinPill, 'running', '已就绪');
    mpWeixinErrLine.classList.add('hidden');
  } else {
    setPill(mpWeixinPill, 'stopped', '未编译');
    mpWeixinErrLine.classList.add('hidden');
  }

  if (mp.lastOutDir) {
    mpWeixinOutLine.classList.remove('hidden');
    mpWeixinOutText.textContent = mp.lastOutDir;
    mpWeixinOutText.title = mp.lastOutDir;
    btnOpenMpWeixin.classList.toggle('hidden', !mp.devtoolsInstalled);
    btnRevealMpWeixin.classList.remove('hidden');
    mpWeixinNoCliHint.classList.toggle('hidden', mp.devtoolsInstalled);
  } else {
    mpWeixinOutLine.classList.add('hidden');
    btnOpenMpWeixin.classList.add('hidden');
    btnRevealMpWeixin.classList.add('hidden');
    mpWeixinNoCliHint.classList.add('hidden');
  }

  // Settings form sync
  if (!settingsLoaded || !settingsPanel.open) {
    settingsLoaded = true;
    cfgTestBranch.value = snap.settings.testBranch || 'master';
    cfgProdBranch.value = snap.settings.prodBranch || 'base';
    cfgTestUrl.value = snap.settings.testBaseUrl || '';
    cfgProdUrl.value = snap.settings.prodBaseUrl || '';
    cfgH5Port.value = String(snap.settings.h5Port ?? 0);
    cfgWgtDir.value = snap.settings.wgtOutputDir || 'unpackage/release';
    cfgWgtTpl.value = snap.settings.wgtFileNameTemplate || DEFAULT_WGT_FILENAME_TEMPLATE;
    cfgHbxPath.value = snap.settings.hbxPluginsPath || '';
    cfgAutoBrowser.checked = !!snap.settings.autoOpenBrowser;
    cfgAutoFinder.checked = !!snap.settings.autoRevealFinder;
    cfgRestoreBranch.checked = snap.settings.restoreBranchAfterBuild !== false;
  }

  const hasLogs = Boolean(snap.logs && snap.logs.trim().length > 0);
  const nextLogText = hasLogs ? snap.logs : EMPTY_LOG_PLACEHOLDER;
  applyLogRender(nextLogText, hasLogs);

  btnSendErrorAi.classList.toggle('hidden', !hasLogs);
  btnCopyLogs.disabled = !hasLogs;

  const fastPoll = h5.status === 'starting' || wgt.building || mp.building;
  const slowPoll = !fastPoll && h5.status === 'running';
  desiredPollIntervalMs = fastPoll ? 1200 : slowPoll ? 3000 : 0;
  logLiveDot.classList.toggle('hidden', desiredPollIntervalMs === 0);
  uniappTabDot.classList.toggle('hidden', !(fastPoll || slowPoll));
  if (snap.runner) {
    runnerPanel.render(snap.runner);
  }
  syncTimers();
}

function clearRuntimeTimers() {
  if (pollTimer) {
    window.clearInterval(pollTimer);
    pollTimer = null;
    pollIntervalMs = 0;
  }
  if (elapsedTimer) {
    window.clearInterval(elapsedTimer);
    elapsedTimer = null;
  }
}

function syncTimers() {
  if (document.hidden) {
    clearRuntimeTimers();
    return;
  }
  if (desiredPollIntervalMs === 0) {
    if (pollTimer) {
      window.clearInterval(pollTimer);
      pollTimer = null;
      pollIntervalMs = 0;
    }
  } else if (!pollTimer || pollIntervalMs !== desiredPollIntervalMs) {
    if (pollTimer) window.clearInterval(pollTimer);
    pollIntervalMs = desiredPollIntervalMs;
    pollTimer = window.setInterval(() => {
      void pollRuntimeOnce();
    }, pollIntervalMs);
  }

  if (currentState?.wgt.building) {
    if (!elapsedTimer) {
      elapsedTimer = window.setInterval(updateElapsedDisplay, 1000);
    }
  } else if (elapsedTimer) {
    window.clearInterval(elapsedTimer);
    elapsedTimer = null;
  }
}

async function pollRuntimeOnce() {
  if (pollInFlight || document.hidden || !currentState) return;
  pollInFlight = true;
  const seqAtStart = actionSeq;
  try {
    const res = await app.callServerTool({ name: 'app_poll_runtime', arguments: {} });
    if (seqAtStart !== actionSeq || !currentState) return;
    if (res.isError || !res.structuredContent) return;

    const runtime = res.structuredContent as unknown as UniRuntimePoll;
    const wasWgtBuilding = currentState.wgt.building;
    const wasMpBuilding = currentState.mpWeixin.building;
    const wasH5Starting = currentState.h5.status === 'starting';

    const merged: UniSnapshot = {
      ...currentState,
      h5: runtime.h5,
      wgt: {
        ...currentState.wgt,
        ...runtime.wgt,
        lastSuccess: runtime.wgt.lastSuccess ?? currentState.wgt.lastSuccess,
      },
      mpWeixin: {
        ...currentState.mpWeixin,
        ...runtime.mpWeixin,
      },
      diagnostics: runtime.diagnostics,
      envStatus: currentState.envStatus
        ? { ...currentState.envStatus, hasPendingBackup: runtime.pendingBackup }
        : null,
      logs: runtime.logs,
    };

    renderState(merged);
    if (typeof runtime.runnerRunningCount === 'number') {
      updateRunnerTabBadge(runtime.runnerRunningCount);
    }

    if (
      (wasWgtBuilding && !runtime.wgt.building) ||
      (wasMpBuilding && !runtime.mpWeixin.building) ||
      (wasH5Starting && runtime.h5.status !== 'starting')
    ) {
      void callTool('app_get_state', {});
    }
  } catch {
    // Silent on background poll errors to avoid spamming toasts
  } finally {
    pollInFlight = false;
  }
}

async function callTool(name: string, args: Record<string, unknown>) {
  const seq = ++actionSeq;
  try {
    const res = await app.callServerTool({ name, arguments: args });
    if (res.isError) {
      const errText =
        res.content?.find((c): c is { type: 'text'; text: string } => c.type === 'text')?.text || '操作失败';
      showToast(errText, true);
      return res;
    }
    if (res.structuredContent) {
      if (seq >= appliedActionSeq) {
        appliedActionSeq = seq;
        renderState(res.structuredContent as unknown as UniSnapshot);
      }
    }
    return res;
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
    return undefined;
  }
}

let activeProjectSyncInFlight = false;
let activeProjectSyncTimer: number | null = null;

async function syncActiveProjectOnce(opts?: { silentToast?: boolean }) {
  if (document.hidden || activeProjectSyncInFlight || activeTab !== 'uniapp') return;
  activeProjectSyncInFlight = true;
  try {
    const res = await app.callServerTool({ name: 'app_get_active_project', arguments: {} });
    if (res.isError || !res.structuredContent) return;
    const nextRoot =
      typeof (res.structuredContent as { activeRoot?: unknown }).activeRoot === 'string'
        ? ((res.structuredContent as { activeRoot: string }).activeRoot || '')
        : '';
    const curRoot = currentState?.activeProject?.rootDir || '';
    if (nextRoot && nextRoot !== curRoot) {
      const stateRes = await callTool('app_get_state', {});
      const nextSnap = stateRes?.structuredContent as unknown as UniSnapshot | undefined;
      if (!opts?.silentToast && nextSnap?.activeProject?.displayName) {
        showToast(`已联动切换到项目：${nextSnap.activeProject.displayName}`);
      }
    }
  } catch {
    // ignore background sync error
  } finally {
    activeProjectSyncInFlight = false;
  }
}

function syncProjectPollTimer() {
  if (!document.hidden) {
    if (activeProjectSyncTimer === null) {
      activeProjectSyncTimer = window.setInterval(() => void syncActiveProjectOnce(), 2500);
    }
  } else if (activeProjectSyncTimer !== null) {
    window.clearInterval(activeProjectSyncTimer);
    activeProjectSyncTimer = null;
  }
}

window.addEventListener('focus', () => void syncActiveProjectOnce());

document.addEventListener('visibilitychange', () => {
  syncTimers();
  syncProjectPollTimer();
  if (!document.hidden && currentState) {
    updateElapsedDisplay();
    void syncActiveProjectOnce();
    if (desiredPollIntervalMs > 0) {
      void pollRuntimeOnce();
    }
  }
});

const cleanupAllTimers = () => {
  clearRuntimeTimers();
  runnerPanel.dispose();
  if (activeProjectSyncTimer !== null) {
    window.clearInterval(activeProjectSyncTimer);
    activeProjectSyncTimer = null;
  }
  if (toastTimer) {
    window.clearTimeout(toastTimer);
    toastTimer = null;
  }
  if (prodConfirmTimer) {
    window.clearTimeout(prodConfirmTimer);
    prodConfirmTimer = null;
  }
};
window.addEventListener('pagehide', cleanupAllTimers);
syncProjectPollTimer();
window.addEventListener('beforeunload', cleanupAllTimers);

btnRefresh.addEventListener('click', () => {
  btnRefresh.classList.remove('spinning');
  void btnRefresh.offsetWidth;
  btnRefresh.classList.add('spinning');
  window.setTimeout(() => btnRefresh.classList.remove('spinning'), 600);
  if (activeTab === 'runner') {
    void runnerPanel.refresh();
  } else {
    void callTool('app_get_state', {});
  }
});
btnSettings.addEventListener('click', () => setSettingsOpen(!settingsPanel.open));
btnCloseSettings.addEventListener('click', () => setSettingsOpen(false));
btnCancelSettings.addEventListener('click', () => setSettingsOpen(false));
el<HTMLButtonElement>('btnPickFolder').addEventListener('click', () => void callTool('app_pick_project', {}));
btnRestoreBackup.addEventListener('click', () => void callTool('app_restore_backup', {}));

async function copyToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Sandboxed iframe typically blocks Clipboard API; fall through
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.left = '-9999px';
    document.body.appendChild(ta);
    ta.focus();
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    if (ok) return true;
  } catch {
    // Fall through to host system clipboard tool
  }
  try {
    const res = await app.callServerTool({ name: 'app_copy_text', arguments: { text } });
    return !res.isError;
  } catch {
    return false;
  }
}

btnCopyH5Url.addEventListener('click', async () => {
  const url = h5UrlText.textContent?.trim();
  if (!url) return;
  const ok = await copyToClipboard(url);
  if (ok) {
    showToast(`已复制预览地址：${url}`);
  } else {
    showToast(`复制失败，请手动复制：${url}`, true);
  }
});

btnCopyLogs.addEventListener('click', async () => {
  const text = currentState?.logs?.trim();
  if (!text) return;
  const ok = await copyToClipboard(text);
  if (ok) {
    showToast('已复制完整日志到剪贴板');
  } else {
    showToast('复制失败，请手动选中复制', true);
  }
});

btnDoctorAction.addEventListener('click', () => {
  if (currentDoctorAction === 'open_settings') {
    setSettingsOpen(true);
    cfgHbxPath.focus();
  } else if (currentDoctorAction === 'restore_backup') {
    void callTool('app_restore_backup', {});
  } else if (currentDoctorAction === 'view_diagnostics') {
    diagPanel.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
  }
});

projectSelect.addEventListener('change', () => {
  if (projectSelect.value) void callTool('app_select_project', { projectPath: projectSelect.value });
});

btnH5QuickCfg.addEventListener('click', () => {
  setSettingsOpen(true);
  cfgH5Port.focus();
  cfgH5Port.select();
});
btnStartH5.addEventListener('click', () => void callTool('app_start_h5', { projectPath: currentState?.activeProject?.rootDir }));
btnRestartH5.addEventListener('click', () => void callTool('app_start_h5', { projectPath: currentState?.activeProject?.rootDir }));
btnStopH5.addEventListener('click', () => void callTool('app_stop_h5', {}));
btnStopH5Starting.addEventListener('click', () => void callTool('app_stop_h5', {}));
btnOpenBrowser.addEventListener('click', () => {
  if (currentState?.h5.url) void callTool('app_open_url', { url: currentState.h5.url });
});

btnToggleQr.addEventListener('click', () => {
  qrExpanded = !qrExpanded;
  if (currentState) renderQrDrawer(currentState);
});

lanIpSelect.addEventListener('change', () => {
  selectedLanIp = lanIpSelect.value || null;
  if (currentState) renderQrDrawer(currentState);
});

btnCopyLanUrl.addEventListener('click', async () => {
  const url = h5QrUrlText.textContent?.trim();
  if (!url) return;
  const ok = await copyToClipboard(url);
  if (ok) {
    showToast(`已复制局域网预览地址：${url}`);
  } else {
    showToast(`复制失败，请手动复制：${url}`, true);
  }
});

// Version bump handlers
async function bumpVersion(part: 'patch' | 'minor') {
  const res = await callTool('app_bump_version', {
    projectPath: currentState?.activeProject?.rootDir,
    part,
  });
  if (res && !res.isError) {
    const msg = res.content?.find((c): c is { type: 'text'; text: string } => c.type === 'text')?.text || '版本号已更新';
    showToast(msg);
  }
}
btnBumpPatch.addEventListener('click', () => void bumpVersion('patch'));
btnBumpMinor.addEventListener('click', () => void bumpVersion('minor'));

// Mode 2: Test WGT (master)
btnBuildWgtTest.addEventListener('click', () => {
  resetProdConfirm();
  void callTool('app_build_wgt', { projectPath: currentState?.activeProject?.rootDir, envProfile: 'test' });
});

// Mode 3: Prod WGT (base) with 4.5-second 2-click anti-slip guard
btnBuildWgtProd.addEventListener('click', () => {
  if (!prodConfirmPending) {
    prodConfirmPending = true;
    btnBuildWgtProd.classList.add('confirming');
    lblProdTitle.textContent = '再点确认打正式包';
    prodConfirmTimer = window.setTimeout(() => resetProdConfirm(), 4500);
    return;
  }
  resetProdConfirm();
  void callTool('app_build_wgt', { projectPath: currentState?.activeProject?.rootDir, envProfile: 'prod' });
});

btnBuildWgtGeneric.addEventListener('click', () => {
  void callTool('app_build_wgt', { projectPath: currentState?.activeProject?.rootDir, envProfile: 'default' });
});

btnCancelWgt.addEventListener('click', async () => {
  btnCancelWgt.disabled = true;
  btnCancelWgt.textContent = '取消中…';
  const res = await callTool('app_cancel_wgt', {});
  if (res && !res.isError) {
    const msg = res.content?.find((c): c is { type: 'text'; text: string } => c.type === 'text')?.text || '已取消打包';
    showToast(msg);
  }
});

btnRevealLastWgt.addEventListener('click', () => {
  if (currentState?.wgt.lastSuccess?.filePath) void callTool('app_reveal_file', { filePath: currentState.wgt.lastSuccess.filePath });
});

// WeChat Mini Program actions
btnBuildMpWeixin.addEventListener('click', () => {
  void callTool('app_build_mp_weixin', { projectPath: currentState?.activeProject?.rootDir });
});
btnOpenMpWeixin.addEventListener('click', () => {
  if (currentState?.mpWeixin.lastOutDir) {
    void callTool('app_open_mp_weixin', { outDir: currentState.mpWeixin.lastOutDir });
  }
});
btnRevealMpWeixin.addEventListener('click', () => {
  if (currentState?.mpWeixin.lastOutDir) {
    void callTool('app_reveal_file', { filePath: currentState.mpWeixin.lastOutDir });
  }
});

logBox.addEventListener('pointerdown', () => {
  isPointerSelectingLog = true;
});

const endLogPointerSelect = () => {
  if (!isPointerSelectingLog) return;
  isPointerSelectingLog = false;
  window.setTimeout(flushPendingLogRender, 0);
};
window.addEventListener('pointerup', endLogPointerSelect);
window.addEventListener('pointercancel', endLogPointerSelect);

document.addEventListener('selectionchange', () => {
  if (!isPointerSelectingLog) flushPendingLogRender();
});

logBox.addEventListener('copy', () => {
  const selected = getLogSelectedText();
  if (selected) {
    void app.callServerTool({ name: 'app_copy_text', arguments: { text: selected } }).catch(() => undefined);
  }
});

el<HTMLButtonElement>('btnClearLogs').addEventListener('click', () => {
  isPointerSelectingLog = false;
  window.getSelection()?.removeAllRanges();
  void callTool('app_clear_logs', {});
});
el<HTMLButtonElement>('btnSaveSettings').addEventListener('click', async () => {
  const res = await callTool('app_update_settings', {
    testBranch: cfgTestBranch.value.trim() || 'master',
    prodBranch: cfgProdBranch.value.trim() || 'base',
    testBaseUrl: cfgTestUrl.value.trim(),
    prodBaseUrl: cfgProdUrl.value.trim(),
    h5Port: Number(cfgH5Port.value) || 0,
    wgtOutputDir: cfgWgtDir.value.trim() || 'unpackage/release',
    wgtFileNameTemplate: cfgWgtTpl.value.trim() || DEFAULT_WGT_FILENAME_TEMPLATE,
    hbxPluginsPath: cfgHbxPath.value.trim(),
    autoOpenBrowser: cfgAutoBrowser.checked,
    autoRevealFinder: cfgAutoFinder.checked,
    restoreBranchAfterBuild: cfgRestoreBranch.checked,
  });
  if (res && !res.isError) {
    setSettingsOpen(false);
    showToast('设置已保存');
  }
});

function updateRunnerTabBadge(count: number) {
  if (count > 0) {
    runnerTabBadge.textContent = String(count);
    runnerTabBadge.classList.remove('hidden');
  } else {
    runnerTabBadge.textContent = '0';
    runnerTabBadge.classList.add('hidden');
  }
}

function switchModeTab(tab: PanelTabMode, opts?: { skipRefresh?: boolean }) {
  activeTab = tab;
  const isUni = tab === 'uniapp';
  tabUniapp.classList.toggle('active', isUni);
  tabUniapp.setAttribute('aria-selected', String(isUni));
  tabRunner.classList.toggle('active', !isUni);
  tabRunner.setAttribute('aria-selected', String(!isUni));
  uniappView.classList.toggle('hidden', !isUni);
  runnerView.classList.toggle('hidden', isUni);
  runnerPanel.setTabActive(!isUni);

  if (!isUni) {
    modeBadge.textContent = '通用运行 · 无需 Git';
    modeBadge.className = 'badge';
    if (!opts?.skipRefresh) {
      void runnerPanel.refresh();
    }
  } else if (currentState?.activeProject) {
    modeBadge.textContent = currentState.activeProject.modeLabel;
    modeBadge.className = 'badge';
  } else {
    modeBadge.textContent = '未选择项目';
    modeBadge.className = 'badge muted';
  }
}

tabUniapp.addEventListener('click', () => switchModeTab('uniapp'));
tabRunner.addEventListener('click', () => switchModeTab('runner'));

async function sendPromptToAi(title: string, promptText: string) {
  if (canSendMessage) {
    try {
      await app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text: promptText }],
      });
      showToast('已发送诊断信息到当前对话');
      return;
    } catch {
      // Fall through to clipboard fallback if host rejects message
    }
  } else if (currentState?.hostBridge?.canCreateConversation) {
    try {
      const res = await app.callServerTool({
        name: 'app_create_ai_fix_conversation',
        arguments: {
          title,
          prompt: promptText,
        },
      });
      if (!res.isError) {
        showToast('已新建 AI 对话并发送报错诊断，请在左侧对话列表查看');
        return;
      }
    } catch {
      // Fall through to clipboard fallback
    }
  }

  const copied = await copyToClipboard(promptText);
  if (copied) {
    showToast('已复制报错诊断提示词，可直接粘贴到任意 AI 对话（右侧面板打开可一键直发）');
  } else {
    showToast('复制失败，请手动选中日志复制', true);
  }
}

async function sendFixRequestToAi() {
  if (!currentState) return;
  const projectLabel = currentState.activeProject?.rootDir || '';
  const projectName = currentState.activeProject?.displayName || 'uni-app';
  const diagText = currentState.diagnostics
    .map((d) => `- [${d.kind}] ${d.filePath || ''}${d.line ? `:${d.line}` : ''}: ${d.summary}`)
    .join('\n');
  const tail = (currentState.logs || '').slice(-2500);
  const promptText = `请帮我检查并修复 uni-app 项目 (${projectLabel}) 的编译问题：\n\n诊断摘要：\n${diagText || '(见下方日志)'}\n\n日志片段：\n\`\`\`\n${tail}\n\`\`\``;
  await sendPromptToAi(`修复 ${projectName} 编译报错`, promptText);
}

const runnerPanel = initRunnerPanel({
  callServerTool: (name, args) =>
    app.callServerTool({ name, arguments: args }) as Promise<{
      isError?: boolean;
      content?: Array<{ type: string; text?: string }>;
      structuredContent?: Record<string, unknown>;
    }>,
  showToast,
  copyToClipboard,
  sendAiFix: sendPromptToAi,
  getAiButtonMeta: () => {
    const canCreateConv = Boolean(currentState?.hostBridge?.canCreateConversation);
    return {
      label: canSendMessage
        ? '✦ 发给 AI 排错'
        : canCreateConv
          ? '✦ 新建 AI 对话排错'
          : '✦ 复制报错给 AI',
      title: canSendMessage
        ? '直接发送运行日志到当前对话'
        : canCreateConv
          ? '创建新的 AI 对话并自动提交报错日志'
          : '复制报错诊断提示词，粘贴到任意 AI 对话即可排查',
    };
  },
  onRunningCountChanged: updateRunnerTabBadge,
});

btnFixDiagAi.addEventListener('click', () => void sendFixRequestToAi());
btnSendErrorAi.addEventListener('click', () => void sendFixRequestToAi());

app.ontoolresult = (result) => {
  if (result.structuredContent) {
    const snap = result.structuredContent as unknown as UniSnapshot;
    renderState(snap);
    if (snap.initialTab) {
      switchModeTab(snap.initialTab, { skipRefresh: true });
    }
  }
};

app.onhostcontextchanged = (ctx) => {
  if (
    ctx.theme ||
    ctx.styles?.variables?.['--color-background-primary'] ||
    ctx.styles?.variables?.['--color-background-secondary']
  ) {
    syncTheme(ctx.theme, ctx.styles?.variables);
  }
  if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function init() {
  await app.connect();
  const ctx = app.getHostContext();
  if (
    ctx?.theme ||
    ctx?.styles?.variables?.['--color-background-primary'] ||
    ctx?.styles?.variables?.['--color-background-secondary']
  ) {
    syncTheme(ctx?.theme, ctx?.styles?.variables);
  }
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
  canSendMessage = Boolean(app.getHostCapabilities()?.message);
  runnerPanel.refreshCapabilities();
  if (currentState) {
    renderState(currentState);
  } else {
    const res = await callTool('app_get_state', {});
    const snap = res?.structuredContent as unknown as UniSnapshot | undefined;
    if (snap?.initialTab) {
      switchModeTab(snap.initialTab, { skipRefresh: true });
    }
  }
}

void init();
