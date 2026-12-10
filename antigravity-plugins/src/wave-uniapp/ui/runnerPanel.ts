import { renderQrSvg } from './qrcode';
import { DevRunnerSnapshot, RunnerPanelState } from '../types';

export interface RunnerPanelDeps {
  callServerTool: (name: string, args: Record<string, unknown>) => Promise<{
    isError?: boolean;
    content?: Array<{ type: string; text?: string }>;
    structuredContent?: Record<string, unknown>;
  }>;
  showToast: (msg: string, isError?: boolean) => void;
  copyToClipboard: (text: string) => Promise<boolean>;
  sendAiFix: (title: string, promptText: string) => Promise<void>;
  getAiButtonMeta: () => { label: string; title: string };
  onRunningCountChanged: (count: number) => void;
  onStateChange?: (state: RunnerPanelState) => void;
}

export interface RunnerPanelController {
  render: (state: RunnerPanelState) => void;
  refresh: (projectPath?: string) => Promise<void>;
  setTabActive: (active: boolean) => void;
  refreshCapabilities: () => void;
  dispose: () => void;
}

const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

const EMPTY_RUNNER_LOG =
  '等待操作… 在上方选择任意含 package.json 的项目，点击「启动」即可一键运行并实时查看终端输出（无需 Git 仓库）。';

function formatDuration(startedAt: number | null): string {
  if (!startedAt) return '';
  const secs = Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  if (mins < 60) return `${mins}m ${rem}s`;
  const hrs = Math.floor(mins / 60);
  return `${hrs}h ${mins % 60}m`;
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

function setPill(pill: HTMLElement, variant: 'stopped' | 'starting' | 'running' | 'error', text: string) {
  pill.className = `pill ${variant}`;
  const label = pill.querySelector('.pill-label');
  if (label) {
    label.textContent = text;
  } else {
    pill.textContent = text;
  }
}

export function initRunnerPanel(deps: RunnerPanelDeps): RunnerPanelController {
  const projectSelect = el<HTMLSelectElement>('runnerProjectSelect');
  const btnPickFolder = el<HTMLButtonElement>('btnRunnerPickFolder');
  const projectMeta = el<HTMLElement>('runnerProjectMeta');
  const pmBadge = el<HTMLSpanElement>('runnerPmBadge');
  const scriptsBadge = el<HTMLSpanElement>('runnerScriptsBadge');
  const pathText = el<HTMLSpanElement>('runnerPathText');
  const btnRevealDir = el<HTMLButtonElement>('btnRunnerRevealDir');

  const activeSection = el<HTMLElement>('runnerActiveSection');
  const activeCountEl = el<HTMLSpanElement>('runnerActiveCount');
  const activeList = el<HTMLElement>('runnerActiveList');

  const statusPill = el<HTMLSpanElement>('runnerStatusPill');
  const subtitleEl = el<HTMLSpanElement>('runnerSubtitle');
  const pmPrefix = el<HTMLSpanElement>('runnerPmPrefix');
  const scriptSelect = el<HTMLSelectElement>('runnerScriptSelect');
  const chkAutoOpen = el<HTMLInputElement>('chkRunnerAutoOpen');
  const scriptCmdLine = el<HTMLElement>('runnerScriptCmdLine');

  const urlLine = el<HTMLElement>('runnerUrlLine');
  const urlText = el<HTMLSpanElement>('runnerUrlText');
  const btnCopyUrl = el<HTMLButtonElement>('btnRunnerCopyUrl');

  const summaryBar = el<HTMLElement>('runnerSummaryBar');
  const summarySpinner = el<HTMLElement>('runnerSummarySpinner');
  const summaryIcon = el<HTMLElement>('runnerSummaryIcon');
  const summaryText = el<HTMLElement>('runnerSummaryText');
  const summaryMeta = el<HTMLElement>('runnerSummaryMeta');
  const errLine = el<HTMLElement>('runnerErrLine');

  const btnStart = el<HTMLButtonElement>('btnRunnerStart');
  const btnStartLabel = el<HTMLSpanElement>('btnRunnerStartLabel');
  const btnStartSub = el<HTMLSpanElement>('btnRunnerStartSub');
  const startingRow = el<HTMLElement>('runnerStartingRow');
  const startingTitle = el<HTMLSpanElement>('runnerStartingTitle');
  const startingSub = el<HTMLSpanElement>('runnerStartingSub');
  const btnStopStarting = el<HTMLButtonElement>('btnRunnerStopStarting');

  const runningGrid = el<HTMLElement>('runnerRunningGrid');
  const runningUrlRow = el<HTMLElement>('runnerRunningUrlRow');
  const btnOpenBrowser = el<HTMLButtonElement>('btnRunnerOpenBrowser');
  const btnToggleQr = el<HTMLButtonElement>('btnRunnerToggleQr');
  const btnToggleQrLabel = el<HTMLSpanElement>('btnRunnerToggleQrLabel');
  const btnRestart = el<HTMLButtonElement>('btnRunnerRestart');
  const btnStop = el<HTMLButtonElement>('btnRunnerStop');

  const qrDrawer = el<HTMLElement>('runnerQrDrawer');
  const qrBox = el<HTMLElement>('runnerQrBox');
  const qrUrlText = el<HTMLElement>('runnerQrUrlText');
  const lanIpRow = el<HTMLElement>('runnerLanIpRow');
  const lanIpSelect = el<HTMLSelectElement>('runnerLanIpSelect');
  const btnCopyLanUrl = el<HTMLButtonElement>('btnRunnerCopyLanUrl');

  const logBox = el<HTMLPreElement>('runnerLogBox');
  const logLiveDot = el<HTMLSpanElement>('runnerLogLiveDot');
  const btnAiFix = el<HTMLButtonElement>('btnRunnerAiFix');
  const btnCopyLogs = el<HTMLButtonElement>('btnRunnerCopyLogs');
  const btnClearLogs = el<HTMLButtonElement>('btnRunnerClearLogs');

  let runnerState: RunnerPanelState | null = null;
  let isTabActive = false;
  let busy = false;
  let reqSeq = 0;
  let appliedReqSeq = 0;
  let pollTimer: number | null = null;
  let pollIntervalMs = 0;
  let clockTimer: number | null = null;
  let pollInFlight = false;
  let lastProjectsSig = '';
  let lastScriptsSig = '';
  let lastActiveSig = '';
  let lastRenderedLogText: string | null = null;
  let pendingLogState: { text: string; hasLogs: boolean } | null = null;
  let isPointerSelectingLog = false;
  let qrExpanded = false;
  let selectedLanIp: string | null = null;
  let lastRenderedQrUrl: string | null = null;
  let manualStopPendingRoot = '';
  const prevStatusByRoot = new Map<string, DevRunnerSnapshot['status']>();

  function getSelectedLogText(): string {
    const sel = window.getSelection();
    if (!sel || sel.isCollapsed || sel.rangeCount === 0) return '';
    const anchorIn = sel.anchorNode ? logBox.contains(sel.anchorNode) : false;
    const focusIn = sel.focusNode ? logBox.contains(sel.focusNode) : false;
    if (!anchorIn && !focusIn) return '';
    return sel.toString();
  }

  function hasActiveLogSelection(): boolean {
    return isPointerSelectingLog || getSelectedLogText().length > 0;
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

  function stopPolling(): void {
    if (pollTimer !== null) {
      window.clearInterval(pollTimer);
      pollTimer = null;
      pollIntervalMs = 0;
    }
    if (clockTimer !== null) {
      window.clearInterval(clockTimer);
      clockTimer = null;
    }
  }

  function formatRunnerError(raw: string): string {
    if (/not found|unknown tool/i.test(raw)) {
      return 'Wave UniApp 后端 MCP 进程还是旧版本，请在 MCP Servers 设置中重启 wave-uniapp_uniapp（或重启 Antigravity）后重试。';
    }
    return raw;
  }

  async function callRunner(name: string, args: Record<string, unknown>): Promise<RunnerPanelState | null> {
    const seq = ++reqSeq;
    try {
      const res = await deps.callServerTool(name, args);
      if (res.isError) {
        const errText =
          res.content?.find((c): c is { type: 'text'; text: string } => c.type === 'text' && typeof c.text === 'string')
            ?.text || '操作失败';
        deps.showToast(formatRunnerError(errText), true);
        return null;
      }
      const next = res.structuredContent?.runner as RunnerPanelState | undefined;
      if (next && seq >= appliedReqSeq) {
        appliedReqSeq = seq;
        render(next);
        return next;
      }
      return null;
    } catch (err) {
      deps.showToast(formatRunnerError(err instanceof Error ? err.message : String(err)), true);
      return null;
    }
  }

  function updateSummaryBar(dev: DevRunnerSnapshot | null): void {
    if (!dev) {
      summaryBar.className = 'runner-summary-bar stopped';
      summarySpinner.classList.add('hidden');
      summaryIcon.classList.remove('hidden');
      summaryIcon.textContent = '○';
      summaryText.textContent = '请选择包含 package.json 的项目目录';
      summaryMeta.textContent = '';
      return;
    }

    const elapsed = formatDuration(dev.startedAt);
    const metaParts: string[] = [];
    if (dev.pid) metaParts.push(`PID ${dev.pid}`);
    if ((dev.status === 'starting' || dev.status === 'running') && elapsed) {
      metaParts.push(dev.status === 'starting' ? `已耗时 ${elapsed}` : `已运行 ${elapsed}`);
    } else if (
      dev.exitCode !== null &&
      dev.exitCode !== undefined &&
      dev.status !== 'starting' &&
      dev.status !== 'running'
    ) {
      metaParts.push(`退出码 ${dev.exitCode}`);
    }
    summaryMeta.textContent = metaParts.join(' · ');

    const cmd = `${dev.packageManager} run ${dev.activeScript}`;
    if (dev.status === 'starting') {
      summaryBar.className = 'runner-summary-bar starting';
      summarySpinner.classList.remove('hidden');
      summaryIcon.classList.add('hidden');
      summaryText.textContent = dev.lastOutputLine
        ? `正在启动 ${cmd} · ${dev.lastOutputLine}`
        : `正在启动 ${cmd}，等待编译与终端输出…`;
    } else if (dev.status === 'running') {
      summaryBar.className = 'runner-summary-bar running';
      summarySpinner.classList.add('hidden');
      summaryIcon.classList.remove('hidden');
      summaryIcon.textContent = '●';
      if (dev.url) {
        summaryText.textContent = `运行正常 · ${cmd} 已就绪`;
      } else if (dev.lastOutputLine) {
        summaryText.textContent = `运行中 · ${cmd} · ${dev.lastOutputLine}`;
      } else {
        summaryText.textContent = `运行中 · ${cmd} 正在监听`;
      }
    } else if (dev.status === 'error') {
      summaryBar.className = 'runner-summary-bar error';
      summarySpinner.classList.add('hidden');
      summaryIcon.classList.remove('hidden');
      summaryIcon.textContent = '✕';
      summaryText.textContent = dev.errorSummary
        ? `运行报错：${dev.errorSummary}`
        : `${cmd} 运行出错，请查看下方终端日志`;
    } else {
      summaryBar.className = 'runner-summary-bar stopped';
      summarySpinner.classList.add('hidden');
      summaryIcon.classList.remove('hidden');
      summaryIcon.textContent = '○';
      summaryText.textContent =
        dev.hasPackageJson && dev.scripts.length > 0
          ? `已就绪 · 待命执行 ${cmd}`
          : '当前项目 package.json 中未定义可执行 scripts';
    }
    summaryText.title = summaryText.textContent || '';
  }

  function renderQrDrawer(dev: DevRunnerSnapshot | null): void {
    const ips = dev?.lanIps || [];
    const canShowQr = Boolean(dev && dev.status === 'running' && dev.url && (dev.lanUrl || ips.length > 0));
    btnToggleQr.classList.toggle('hidden', !canShowQr);

    if (!canShowQr || !dev || !dev.url) {
      qrExpanded = false;
      qrDrawer.classList.add('hidden');
      btnToggleQrLabel.textContent = '手机扫码';
      btnToggleQr.classList.remove('is-active');
      lastRenderedQrUrl = null;
      return;
    }

    btnToggleQrLabel.textContent = qrExpanded ? '收起扫码' : '手机扫码';
    btnToggleQr.classList.toggle('is-active', qrExpanded);
    qrDrawer.classList.toggle('hidden', !qrExpanded);
    if (!qrExpanded) return;

    if (!selectedLanIp || !ips.includes(selectedLanIp)) {
      selectedLanIp = ips[0] || null;
    }

    if (ips.length > 1) {
      lanIpRow.classList.remove('hidden');
      lanIpSelect.innerHTML = '';
      for (const ip of ips) {
        const opt = document.createElement('option');
        opt.value = ip;
        opt.textContent = ip;
        if (ip === selectedLanIp) opt.selected = true;
        lanIpSelect.appendChild(opt);
      }
    } else {
      lanIpRow.classList.add('hidden');
    }

    const targetLanUrl = selectedLanIp ? buildLanUrlFromLocal(dev.url, selectedLanIp) : dev.lanUrl || '';
    qrUrlText.textContent = targetLanUrl;

    if (targetLanUrl && targetLanUrl !== lastRenderedQrUrl) {
      try {
        qrBox.innerHTML = renderQrSvg(targetLanUrl, { ecc: 'M', quietZone: 4 });
        lastRenderedQrUrl = targetLanUrl;
      } catch (err) {
        lastRenderedQrUrl = null;
        qrBox.innerHTML = '';
        const fallback = document.createElement('div');
        fallback.className = 'err-line';
        fallback.textContent = `二维码生成失败：${err instanceof Error ? err.message : String(err)}`;
        qrBox.appendChild(fallback);
      }
    }
  }

  function renderRunningServices(state: RunnerPanelState): void {
    const running = state.dev?.runningProjects || [];
    if (running.length === 0) {
      lastActiveSig = '';
      activeSection.classList.add('hidden');
      return;
    }

    activeSection.classList.remove('hidden');
    activeCountEl.textContent = String(running.length);
    const sig = `${state.activeProjectRoot || ''}|${running
      .map((r) => `${r.projectRoot}:${r.status}:${r.script}:${r.url || ''}`)
      .join(',')}`;
    if (sig === lastActiveSig) return;
    lastActiveSig = sig;

    activeList.innerHTML = '';
    for (const item of running) {
      const row = document.createElement('div');
      const isFocused = item.projectRoot === state.activeProjectRoot;
      row.className = `runner-active-item${isFocused ? ' is-current' : ''}`;

      const info = document.createElement('button');
      info.type = 'button';
      info.className = 'runner-active-main';
      info.title = isFocused ? `当前正在查看：${item.projectRoot}` : `点击切换到 ${item.projectName}`;
      info.addEventListener('click', () => {
        if (!isFocused) void callRunner('app_runner_select', { projectPath: item.projectRoot });
      });

      const dot = document.createElement('span');
      dot.className = `status-dot runner-item-dot ${item.status}`;

      const name = document.createElement('span');
      name.className = 'runner-active-name truncate';
      name.textContent = item.projectName;

      const scriptChip = document.createElement('span');
      scriptChip.className = 'meta-chip mono';
      scriptChip.textContent = `${item.packageManager} run ${item.script}`;

      info.append(dot, name, scriptChip);

      const actions = document.createElement('div');
      actions.className = 'runner-active-actions';

      if (item.url) {
        const btnOpen = document.createElement('button');
        btnOpen.type = 'button';
        btnOpen.className = 'btn ghost xs mono';
        btnOpen.textContent = item.url.replace(/^https?:\/\//, '');
        btnOpen.title = `在浏览器中打开 ${item.url}`;
        btnOpen.addEventListener('click', () => void deps.callServerTool('app_open_url', { url: item.url! }));
        actions.appendChild(btnOpen);
      }

      const btnStopItem = document.createElement('button');
      btnStopItem.type = 'button';
      btnStopItem.className = 'btn danger xs';
      btnStopItem.textContent = '停止';
      btnStopItem.addEventListener('click', async () => {
        manualStopPendingRoot = item.projectRoot;
        deps.showToast(`正在停止 ${item.projectName}…`);
        await callRunner('app_runner_stop', {
          projectPath: item.projectRoot,
          activeProjectPath: runnerState?.activeProjectRoot || undefined,
        });
      });

      actions.appendChild(btnStopItem);
      row.append(info, actions);
      activeList.appendChild(row);
    }
  }

  function pollOnce(): void {
    if (pollInFlight || document.hidden || !isTabActive) return;
    const root = runnerState?.activeProjectRoot;
    if (!root) return;
    const seqAtStart = reqSeq;
    pollInFlight = true;
    void deps
      .callServerTool('app_runner_state', { projectPath: root })
      .then((res) => {
        if (seqAtStart !== reqSeq) return;
        const next = res.structuredContent?.runner as RunnerPanelState | undefined;
        if (next && next.activeProjectRoot === root && next.activeProjectRoot === runnerState?.activeProjectRoot) {
          render(next);
        }
      })
      .catch(() => undefined)
      .finally(() => {
        pollInFlight = false;
      });
  }

  function syncPolling(): void {
    const dev = runnerState?.dev || null;
    const anyRunning = Boolean(runnerState && runnerState.runningCount > 0);
    const shouldPoll = Boolean(!document.hidden && isTabActive && (anyRunning || dev?.status === 'starting' || dev?.status === 'running'));
    if (!shouldPoll) {
      stopPolling();
      return;
    }
    const desiredMs = dev?.status === 'starting' ? 600 : 1600;
    if (pollTimer === null || pollIntervalMs !== desiredMs) {
      if (pollTimer !== null) window.clearInterval(pollTimer);
      pollIntervalMs = desiredMs;
      pollTimer = window.setInterval(pollOnce, desiredMs);
    }
    if (clockTimer === null) {
      clockTimer = window.setInterval(() => {
        if (runnerState?.dev && (runnerState.dev.status === 'starting' || runnerState.dev.status === 'running')) {
          updateSummaryBar(runnerState.dev);
        }
      }, 1000);
    }
  }

  function syncAiButton(): void {
    const meta = deps.getAiButtonMeta();
    btnAiFix.textContent = meta.label;
    btnAiFix.title = meta.title;
  }

  function render(state: RunnerPanelState): void {
    runnerState = state;
    deps.onStateChange?.(state);
    deps.onRunningCountChanged(state.runningCount);

    // 1. Project selector
    const projSig = `${state.activeProjectRoot || ''}|${state.projects
      .map((p) => `${p.rootDir}:${p.name}:${p.status}:${p.activeScript || ''}`)
      .join(',')}`;
    if (projSig !== lastProjectsSig) {
      lastProjectsSig = projSig;
      projectSelect.innerHTML = '';
      if (state.projects.length === 0) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = '未检测到含 package.json 的项目 — 点击右侧选择目录';
        projectSelect.appendChild(opt);
      } else {
        for (const p of state.projects) {
          const opt = document.createElement('option');
          opt.value = p.rootDir;
          const prefix = p.status === 'running' ? '● ' : p.status === 'starting' ? '◌ ' : '';
          const labelName = p.name && p.name !== p.dirName ? `${p.dirName} (${p.name})` : p.dirName;
          opt.textContent = `${prefix}${labelName}`;
          if (state.activeProjectRoot && p.rootDir === state.activeProjectRoot) opt.selected = true;
          projectSelect.appendChild(opt);
        }
      }
    }
    if (
      state.activeProjectRoot &&
      document.activeElement !== projectSelect &&
      projectSelect.value !== state.activeProjectRoot
    ) {
      projectSelect.value = state.activeProjectRoot;
    }

    const dev = state.dev;

    // Notify meaningful transitions
    if (dev) {
      const prevStatus = prevStatusByRoot.get(dev.projectRoot);
      prevStatusByRoot.set(dev.projectRoot, dev.status);
      if (prevStatus && prevStatus !== dev.status) {
        if (prevStatus === 'starting' && dev.status === 'running') {
          deps.showToast(
            dev.url
              ? `${dev.projectName} 已就绪：${dev.url}`
              : `${dev.projectName} (${dev.packageManager} run ${dev.activeScript}) 已启动`,
          );
        } else if (dev.status === 'error') {
          deps.showToast(
            `${dev.projectName} 运行报错：${dev.errorSummary || '请查看下方终端日志'}`,
            true,
          );
        } else if (
          (prevStatus === 'starting' || prevStatus === 'running') &&
          dev.status === 'stopped' &&
          manualStopPendingRoot !== dev.projectRoot
        ) {
          deps.showToast(`${dev.projectName} 进程已退出（退出码 ${dev.exitCode ?? 0}）`);
        }
      }
      if (dev.status === 'stopped' && manualStopPendingRoot === dev.projectRoot) {
        manualStopPendingRoot = '';
      }
    }

    // 2. Project metadata strip
    if (dev) {
      projectMeta.classList.remove('hidden');
      pmBadge.textContent = dev.packageManager;
      scriptsBadge.textContent = `${dev.scripts.length} 个脚本`;
      pathText.textContent = dev.projectRoot;
      pathText.title = dev.projectRoot;
    } else {
      projectMeta.classList.add('hidden');
    }

    // 3. Running services list
    renderRunningServices(state);

    // 4. Main control card
    const hasScripts = Boolean(dev && dev.hasPackageJson && dev.scripts.length > 0);
    pmPrefix.textContent = dev ? `${dev.packageManager} run` : 'npm run';

    const scriptsSig = dev ? `${dev.projectRoot}|${dev.scripts.join(',')}` : '';
    if (scriptsSig !== lastScriptsSig) {
      lastScriptsSig = scriptsSig;
      scriptSelect.innerHTML = '';
      if (!dev || dev.scripts.length === 0) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = '(无可用脚本)';
        scriptSelect.appendChild(opt);
      } else {
        for (const s of dev.scripts) {
          const opt = document.createElement('option');
          opt.value = s;
          opt.textContent = s;
          scriptSelect.appendChild(opt);
        }
      }
    }
    if (dev && document.activeElement !== scriptSelect && dev.scripts.includes(dev.activeScript)) {
      scriptSelect.value = dev.activeScript;
    }
    scriptSelect.disabled = !hasScripts;
    chkAutoOpen.checked = Boolean(dev?.autoOpenBrowser);
    chkAutoOpen.disabled = !dev;

    const selectedScript = scriptSelect.value || dev?.activeScript || '';
    const scriptBody = dev && selectedScript ? dev.scriptMap[selectedScript] : '';
    subtitleEl.textContent = dev ? `${dev.projectName} · 无需 Git` : '不限 Git / 不限框架 · 任意 package.json';
    scriptCmdLine.textContent = scriptBody
      ? `执行命令：${scriptBody}`
      : dev
        ? '当前 package.json 中未定义 scripts'
        : '选择一个含 package.json 的项目目录即可一键运行';
    scriptCmdLine.title = scriptBody || scriptCmdLine.textContent;

    if (!dev) {
      setPill(statusPill, 'stopped', '未选择项目');
      urlLine.classList.add('hidden');
      errLine.classList.add('hidden');
      btnStart.classList.remove('hidden');
      btnStart.disabled = true;
      btnStartLabel.textContent = '启动开发服务';
      btnStartSub.textContent = '请先在上方选择项目目录';
      startingRow.classList.add('hidden');
      runningGrid.classList.add('hidden');
    } else if (dev.status === 'running') {
      setPill(statusPill, 'running', '运行中');
      errLine.classList.add('hidden');
      if (dev.url) {
        urlLine.classList.remove('hidden');
        urlText.textContent = dev.url;
        urlText.title = dev.url;
        runningUrlRow.classList.remove('hidden');
      } else {
        urlLine.classList.add('hidden');
        runningUrlRow.classList.add('hidden');
      }
      btnStart.classList.add('hidden');
      startingRow.classList.add('hidden');
      runningGrid.classList.remove('hidden');
      btnRestart.disabled = busy || !hasScripts;
      btnStop.disabled = busy;
    } else if (dev.status === 'starting') {
      setPill(statusPill, 'starting', '启动中…');
      urlLine.classList.add('hidden');
      errLine.classList.add('hidden');
      btnStart.classList.add('hidden');
      startingRow.classList.remove('hidden');
      startingTitle.textContent = `正在启动 ${dev.packageManager} run ${dev.activeScript}…`;
      startingSub.textContent = dev.lastOutputLine || '等待开发服务器编译与监听端口';
      btnStopStarting.disabled = busy;
      runningGrid.classList.add('hidden');
    } else if (dev.status === 'error') {
      setPill(statusPill, 'error', '运行报错');
      urlLine.classList.add('hidden');
      errLine.classList.remove('hidden');
      errLine.textContent = dev.errorSummary || '服务运行出错，请查看下方日志';
      btnStart.classList.remove('hidden');
      btnStart.disabled = busy || !hasScripts;
      btnStartLabel.textContent = `重试 ${dev.packageManager} run ${selectedScript || dev.activeScript}`;
      btnStartSub.textContent = scriptBody || '重新启动当前所选脚本';
      startingRow.classList.add('hidden');
      runningGrid.classList.add('hidden');
    } else {
      setPill(statusPill, 'stopped', '已停止');
      urlLine.classList.add('hidden');
      errLine.classList.add('hidden');
      btnStart.classList.remove('hidden');
      btnStart.disabled = busy || !hasScripts;
      btnStartLabel.textContent = hasScripts
        ? `启动 ${dev.packageManager} run ${selectedScript || dev.activeScript}`
        : '无可运行脚本';
      btnStartSub.textContent = scriptBody || '当前目录 package.json 未定义 scripts';
      startingRow.classList.add('hidden');
      runningGrid.classList.add('hidden');
    }

    updateSummaryBar(dev);
    renderQrDrawer(dev);

    // 5. Logs
    const hasLogs = Boolean(dev && dev.logs && dev.logs.trim().length > 0);
    applyLogRender(hasLogs ? dev!.logs : EMPTY_RUNNER_LOG, hasLogs);
    logLiveDot.classList.toggle('hidden', !(dev && (dev.status === 'starting' || dev.status === 'running')));
    btnCopyLogs.disabled = !hasLogs;
    btnClearLogs.disabled = !hasLogs;
    btnAiFix.classList.toggle('hidden', !hasLogs);
    syncAiButton();

    syncPolling();
  }

  async function startSelected(scriptOverride?: string): Promise<void> {
    const root = runnerState?.activeProjectRoot;
    if (!root || busy) return;
    const chosen = scriptOverride || scriptSelect.value || runnerState?.dev?.activeScript;
    if (!chosen) {
      deps.showToast('请先选择要运行的脚本', true);
      return;
    }
    busy = true;
    const pm = runnerState?.dev?.packageManager || 'npm';
    deps.showToast(`正在启动 ${pm} run ${chosen}…`);
    setPill(statusPill, 'starting', '启动中…');
    btnStart.classList.add('hidden');
    startingRow.classList.remove('hidden');
    startingTitle.textContent = `正在启动 ${pm} run ${chosen}…`;
    startingSub.textContent = '等待进程启动与终端响应…';
    runningGrid.classList.add('hidden');
    try {
      await callRunner('app_runner_start', {
        projectPath: root,
        script: chosen,
      });
    } finally {
      busy = false;
      if (runnerState) render(runnerState);
    }
  }

  async function stopSelected(): Promise<void> {
    const root = runnerState?.activeProjectRoot;
    if (!root || busy) return;
    busy = true;
    manualStopPendingRoot = root;
    deps.showToast(`正在停止 ${runnerState?.dev?.projectName || '开发服务'}…`);
    try {
      await callRunner('app_runner_stop', { projectPath: root, activeProjectPath: root });
    } finally {
      busy = false;
      if (runnerState) render(runnerState);
    }
  }

  // Event listeners
  projectSelect.addEventListener('change', () => {
    if (projectSelect.value) {
      qrExpanded = false;
      lastRenderedQrUrl = null;
      void callRunner('app_runner_select', { projectPath: projectSelect.value });
    }
  });

  btnPickFolder.addEventListener('click', () => {
    void callRunner('app_runner_pick', {});
  });

  btnRevealDir.addEventListener('click', () => {
    if (runnerState?.activeProjectRoot) {
      void deps.callServerTool('app_reveal_file', { filePath: runnerState.activeProjectRoot });
    }
  });

  scriptSelect.addEventListener('change', () => {
    const root = runnerState?.activeProjectRoot;
    if (!root || !scriptSelect.value) return;
    void callRunner('app_runner_prefs', { projectPath: root, script: scriptSelect.value });
  });

  chkAutoOpen.addEventListener('change', () => {
    const root = runnerState?.activeProjectRoot;
    if (!root) return;
    void callRunner('app_runner_prefs', { projectPath: root, autoOpenBrowser: chkAutoOpen.checked });
  });

  btnStart.addEventListener('click', () => void startSelected());
  btnRestart.addEventListener('click', () => void startSelected());
  btnStop.addEventListener('click', () => void stopSelected());
  btnStopStarting.addEventListener('click', () => void stopSelected());

  btnOpenBrowser.addEventListener('click', () => {
    const url = runnerState?.dev?.url;
    if (url) void deps.callServerTool('app_open_url', { url });
  });

  btnCopyUrl.addEventListener('click', async () => {
    const url = runnerState?.dev?.url;
    if (!url) return;
    const ok = await deps.copyToClipboard(url);
    deps.showToast(ok ? `已复制预览地址：${url}` : `复制失败，请手动复制：${url}`, !ok);
  });

  btnToggleQr.addEventListener('click', () => {
    qrExpanded = !qrExpanded;
    renderQrDrawer(runnerState?.dev || null);
  });

  lanIpSelect.addEventListener('change', () => {
    selectedLanIp = lanIpSelect.value || null;
    renderQrDrawer(runnerState?.dev || null);
  });

  btnCopyLanUrl.addEventListener('click', async () => {
    const url = qrUrlText.textContent?.trim();
    if (!url) return;
    const ok = await deps.copyToClipboard(url);
    deps.showToast(ok ? `已复制局域网地址：${url}` : `复制失败，请手动复制：${url}`, !ok);
  });

  btnCopyLogs.addEventListener('click', async () => {
    const text = runnerState?.dev?.logs?.trim();
    if (!text) return;
    const ok = await deps.copyToClipboard(text);
    deps.showToast(ok ? '已复制运行日志到剪贴板' : '复制失败，请手动选中复制', !ok);
  });

  btnClearLogs.addEventListener('click', () => {
    const root = runnerState?.activeProjectRoot;
    if (!root) return;
    isPointerSelectingLog = false;
    window.getSelection()?.removeAllRanges();
    lastRenderedLogText = null;
    void callRunner('app_runner_clear_logs', { projectPath: root });
  });

  btnAiFix.addEventListener('click', async () => {
    const dev = runnerState?.dev;
    if (!dev) return;
    const tail = (dev.logs || '').slice(-2500);
    const promptText = `我在项目 ${dev.projectRoot} 运行 \`${dev.packageManager} run ${dev.activeScript}\` 时遇到问题${
      dev.errorSummary ? `（${dev.errorSummary}）` : ''
    }，请帮我分析原因并给出修复方案：\n\n\`\`\`\n${tail}\n\`\`\``;
    await deps.sendAiFix(`修复 ${dev.projectName} 运行报错`, promptText);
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
    const selected = getSelectedLogText();
    if (selected) {
      void deps.callServerTool('app_copy_text', { text: selected }).catch(() => undefined);
    }
  });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopPolling();
    } else if (isTabActive) {
      syncPolling();
      if (runnerState && runnerState.runningCount > 0) pollOnce();
    }
  });

  return {
    render,
    refresh: async (projectPath?: string) => {
      const target = projectPath || runnerState?.activeProjectRoot || undefined;
      await callRunner('app_runner_state', target ? { projectPath: target } : {});
    },
    setTabActive: (active: boolean) => {
      isTabActive = active;
      if (active) {
        if (runnerState) render(runnerState);
        syncPolling();
      } else {
        stopPolling();
      }
    },
    refreshCapabilities: () => {
      syncAiButton();
    },
    dispose: () => {
      stopPolling();
    },
  };
}
