export interface DevRunnerSnapshot {
  repoRoot: string;
  hasPackageJson: boolean;
  scripts: string[];
  defaultScript: string | null;
  activeScript: string;
  status: 'stopped' | 'starting' | 'running' | 'error';
  url: string | null;
  pid: number | null;
  startedAt: number | null;
  exitCode: number | null;
  errorSummary: string | null;
  autoOpenBrowser: boolean;
  logs: string;
  lastOutputLine: string | null;
  lastUpdatedAt: number | null;
  runningOtherRepos: Array<{ repoRoot: string; repoName: string; script: string; url: string | null }>;
}

export interface DevPanelDeps {
  getActiveRepoRoot: () => string | undefined;
  canSendMessage: () => boolean;
  callServer: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown> | null>;
  callServerRaw: (
    name: string,
    args: Record<string, unknown>,
    opts?: { silentError?: boolean },
  ) => Promise<Record<string, unknown>>;
  showToast: (msg: string, isError?: boolean) => void;
  copyText: (text: string, label: string) => Promise<boolean>;
  sendMessage: (text: string) => Promise<void>;
  switchToRepo: (repoRoot: string) => Promise<void>;
}

export interface DevPanelController {
  render: (dev: DevRunnerSnapshot | null, opts?: { forceDrawerMode?: 'hidden' | 'collapsed' | 'expanded' }) => void;
  refreshCapabilities: () => void;
  probeOrWarnStaleBackend: () => Promise<void>;
}

const el = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

function extractPortLabel(url: string | null): string {
  if (!url) return '';
  const m = url.match(/:(\d+)(?:\/|$)/);
  return m ? `:${m[1]}` : '';
}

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

export function initDevPanel(deps: DevPanelDeps): DevPanelController {
  const btnDevQuick = el<HTMLButtonElement>('btnDevQuick');
  const devQuickDot = el<HTMLSpanElement>('devQuickDot');
  const devQuickPlayIcon = el<HTMLElement>('devQuickPlayIcon');
  const devQuickLabel = el<HTMLSpanElement>('devQuickLabel');
  const btnDevQuickStop = el<HTMLButtonElement>('btnDevQuickStop');
  const devDrawer = el<HTMLElement>('devDrawer');
  const devStatusPill = el<HTMLSpanElement>('devStatusPill');
  const devScriptSelect = el<HTMLSelectElement>('devScriptSelect');
  const btnDevUrl = el<HTMLButtonElement>('btnDevUrl');
  const btnDevCopyUrl = el<HTMLButtonElement>('btnDevCopyUrl');
  const btnDevOtherRunning = el<HTMLButtonElement>('btnDevOtherRunning');
  const chkDevAutoOpen = el<HTMLInputElement>('chkDevAutoOpen');
  const btnDevStartRestart = el<HTMLButtonElement>('btnDevStartRestart');
  const btnDevStop = el<HTMLButtonElement>('btnDevStop');
  const btnDevCopyLogs = el<HTMLButtonElement>('btnDevCopyLogs');
  const btnDevClear = el<HTMLButtonElement>('btnDevClear');
  const btnDevAiFix = el<HTMLButtonElement>('btnDevAiFix');
  const btnDevExpand = el<HTMLButtonElement>('btnDevExpand');
  const btnDevCollapse = el<HTMLButtonElement>('btnDevCollapse');
  const devSummaryBar = el<HTMLElement>('devSummaryBar');
  const devSummarySpinner = el<HTMLElement>('devSummarySpinner');
  const devSummaryIcon = el<HTMLElement>('devSummaryIcon');
  const devSummaryText = el<HTMLElement>('devSummaryText');
  const devSummaryMeta = el<HTMLElement>('devSummaryMeta');
  const devErrorBanner = el<HTMLElement>('devErrorBanner');
  const devLogBox = el<HTMLPreElement>('devLogBox');

  let devState: DevRunnerSnapshot | null = null;
  let staleBackendDetected = false;
  let devDrawerMode: 'hidden' | 'collapsed' | 'expanded' = 'hidden';
  let devDrawerMaximized = false;
  let devDrawerTouchedForRepo = '';
  let devPollTimer: number | null = null;
  let devPollIntervalMs = 0;
  let devClockTimer: number | null = null;
  let devPollInFlight = false;
  let lastDevScriptsKey = '';
  let lastDevLogsRendered = '';
  let devActionBusy = false;
  let manualStopPendingForRepo = '';
  const prevStatusByRepo = new Map<string, DevRunnerSnapshot['status']>();

  const applyDrawerClasses = () => {
    devDrawer.classList.toggle('hidden', devDrawerMode === 'hidden');
    devDrawer.classList.toggle('collapsed', devDrawerMode === 'collapsed');
    devDrawer.classList.toggle('maximized', devDrawerMode === 'expanded' && devDrawerMaximized);
  };

  const stopPolling = () => {
    if (devPollTimer !== null) {
      window.clearInterval(devPollTimer);
      devPollTimer = null;
      devPollIntervalMs = 0;
    }
    if (devClockTimer !== null) {
      window.clearInterval(devClockTimer);
      devClockTimer = null;
    }
  };

  const updateSummaryBar = (dev: DevRunnerSnapshot | null) => {
    if (staleBackendDetected) {
      devSummaryBar.className = 'dev-summary-bar error';
      devSummarySpinner.classList.add('hidden');
      devSummaryIcon.classList.remove('hidden');
      devSummaryIcon.textContent = '!';
      devSummaryText.textContent = '后端插件服务尚未刷新：请在 MCP Servers 设置中重启 wave-gitless_gitless 后即可生效';
      devSummaryMeta.textContent = '';
      return;
    }
    if (!dev) {
      devSummaryBar.className = 'dev-summary-bar stopped';
      devSummarySpinner.classList.add('hidden');
      devSummaryIcon.classList.remove('hidden');
      devSummaryIcon.textContent = '○';
      devSummaryText.textContent = '未选择代码仓库';
      devSummaryMeta.textContent = '';
      return;
    }

    const elapsed = formatDuration(dev.startedAt);
    const metaParts: string[] = [];
    if (dev.pid) metaParts.push(`PID ${dev.pid}`);
    if ((dev.status === 'starting' || dev.status === 'running') && elapsed) {
      metaParts.push(dev.status === 'starting' ? `已耗时 ${elapsed}` : `已运行 ${elapsed}`);
    } else if (dev.exitCode !== null && dev.exitCode !== undefined && dev.status !== 'starting' && dev.status !== 'running') {
      metaParts.push(`退出码 ${dev.exitCode}`);
    }
    devSummaryMeta.textContent = metaParts.join(' · ');

    if (dev.status === 'starting') {
      devSummaryBar.className = 'dev-summary-bar starting';
      devSummarySpinner.classList.remove('hidden');
      devSummaryIcon.classList.add('hidden');
      devSummaryText.textContent = dev.lastOutputLine
        ? `正在启动 npm run ${dev.activeScript} · 最新输出：${dev.lastOutputLine}`
        : `正在启动 npm run ${dev.activeScript}，正在等待编译与终端输出…`;
    } else if (dev.status === 'running') {
      devSummaryBar.className = 'dev-summary-bar running';
      devSummarySpinner.classList.add('hidden');
      devSummaryIcon.classList.remove('hidden');
      devSummaryIcon.textContent = '●';
      if (dev.url) {
        devSummaryText.textContent = `运行正常 · npm run ${dev.activeScript} 已就绪（点击上方地址可在浏览器打开）`;
      } else if (dev.lastOutputLine) {
        devSummaryText.textContent = `运行中 · npm run ${dev.activeScript} · ${dev.lastOutputLine}`;
      } else {
        devSummaryText.textContent = `运行中 · npm run ${dev.activeScript} 正在监听`;
      }
    } else if (dev.status === 'error') {
      devSummaryBar.className = 'dev-summary-bar error';
      devSummarySpinner.classList.add('hidden');
      devSummaryIcon.classList.remove('hidden');
      devSummaryIcon.textContent = '✕';
      devSummaryText.textContent = dev.errorSummary
        ? `启动失败 / 运行报错：${dev.errorSummary}`
        : `npm run ${dev.activeScript} 运行出错，请查看下方终端日志`;
    } else {
      devSummaryBar.className = 'dev-summary-bar stopped';
      devSummarySpinner.classList.add('hidden');
      devSummaryIcon.classList.remove('hidden');
      devSummaryIcon.textContent = '○';
      devSummaryText.textContent =
        dev.hasPackageJson && dev.scripts.length > 0
          ? `未运行 · 待命执行 npm run ${dev.activeScript}`
          : '当前仓库根目录未检测到可运行的 package.json 脚本';
    }
    devSummaryText.title = devSummaryText.textContent || '';
  };

  const pollOnce = () => {
    const root = deps.getActiveRepoRoot();
    if (!root || devPollInFlight) return;
    devPollInFlight = true;
    void deps
      .callServer('app_dev_status', { repoPath: root })
      .then((res) => {
        const next = res?.dev as DevRunnerSnapshot | undefined;
        if (next && next.repoRoot === deps.getActiveRepoRoot()) {
          render(next);
        }
      })
      .finally(() => {
        devPollInFlight = false;
      });
  };

  const syncPolling = (dev: DevRunnerSnapshot | null) => {
    const shouldPoll = Boolean(!document.hidden && dev && (dev.status === 'starting' || dev.status === 'running'));
    if (!shouldPoll) {
      stopPolling();
      return;
    }
    // Faster 500ms polling during startup so terminal output feels live immediately!
    const desiredMs = dev!.status === 'starting' ? 500 : 1500;
    if (devPollTimer === null || devPollIntervalMs !== desiredMs) {
      if (devPollTimer !== null) window.clearInterval(devPollTimer);
      devPollIntervalMs = desiredMs;
      devPollTimer = window.setInterval(pollOnce, desiredMs);
    }

    if (devClockTimer === null) {
      devClockTimer = window.setInterval(() => {
        if (devState && (devState.status === 'starting' || devState.status === 'running')) {
          updateSummaryBar(devState);
        }
      }, 1000);
    }
  };

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopPolling();
      return;
    }
    if (devState && (devState.status === 'starting' || devState.status === 'running')) {
      updateSummaryBar(devState);
      pollOnce();
      syncPolling(devState);
    }
  });

  window.addEventListener('pagehide', () => {
    stopPolling();
  });

  const render: DevPanelController['render'] = (dev, opts) => {
    devState = dev;
    if (dev) staleBackendDetected = false;

    if (!dev) {
      btnDevQuick.className = staleBackendDetected ? 'tool-btn dev-btn error' : 'tool-btn dev-btn muted-dev';
      btnDevQuick.disabled = !staleBackendDetected;
      devQuickDot.className = staleBackendDetected ? 'dev-dot error' : 'dev-dot hidden';
      devQuickPlayIcon.classList.toggle('hidden', staleBackendDetected);
      devQuickLabel.textContent = staleBackendDetected ? '需重启插件' : 'npm run dev';
      btnDevQuick.title = staleBackendDetected
        ? '插件后端服务未更新，请在 MCP Servers 设置中重启 wave-gitless_gitless'
        : '请先选择代码仓库';
      btnDevQuickStop.classList.add('hidden');
      if (!staleBackendDetected) devDrawerMode = 'hidden';
      applyDrawerClasses();
      updateSummaryBar(null);
      stopPolling();
      return;
    }

    // Notify on meaningful runtime status transitions
    const prevStatus = prevStatusByRepo.get(dev.repoRoot);
    prevStatusByRepo.set(dev.repoRoot, dev.status);
    if (prevStatus && prevStatus !== dev.status) {
      if (prevStatus === 'starting' && dev.status === 'running') {
        deps.showToast(
          dev.url
            ? `npm run ${dev.activeScript} 已就绪：${dev.url}`
            : `npm run ${dev.activeScript} 已启动运行中`,
        );
      } else if (dev.status === 'error') {
        deps.showToast(
          `npm run ${dev.activeScript} 出错：${dev.errorSummary || '请查看下方终端日志'}`,
          true,
        );
      } else if (
        (prevStatus === 'starting' || prevStatus === 'running') &&
        dev.status === 'stopped' &&
        manualStopPendingForRepo !== dev.repoRoot
      ) {
        deps.showToast(`npm run ${dev.activeScript} 进程已退出（退出码 ${dev.exitCode ?? 0}）`);
      }
    }
    if (dev.status === 'stopped' && manualStopPendingForRepo === dev.repoRoot) {
      manualStopPendingForRepo = '';
    }

    const hasScripts = dev.hasPackageJson && dev.scripts.length > 0;
    const cmdLabel = dev.activeScript === 'dev' ? 'npm run dev' : `npm run ${dev.activeScript}`;

    btnDevQuick.disabled = devActionBusy;
    if (!hasScripts) {
      btnDevQuick.className = 'tool-btn dev-btn muted-dev';
      devQuickDot.className = 'dev-dot hidden';
      devQuickPlayIcon.classList.remove('hidden');
      devQuickLabel.textContent = 'npm run dev';
      btnDevQuick.title = !dev.hasPackageJson
        ? '当前仓库根目录未检测到 package.json'
        : '当前 package.json 未定义可用 scripts';
      btnDevQuickStop.classList.add('hidden');
    } else if (dev.status === 'running') {
      const port = extractPortLabel(dev.url);
      btnDevQuick.className = 'tool-btn dev-btn running';
      devQuickDot.className = 'dev-dot running';
      devQuickPlayIcon.classList.add('hidden');
      devQuickLabel.textContent = port ? `Dev ${port}` : 'Dev 运行中';
      btnDevQuick.title = `${cmdLabel} 运行中${dev.url ? ` (${dev.url})` : ''}，点击展开/收起终端`;
      btnDevQuickStop.classList.remove('hidden');
    } else if (dev.status === 'starting') {
      btnDevQuick.className = 'tool-btn dev-btn starting';
      devQuickDot.className = 'dev-dot starting';
      devQuickPlayIcon.classList.add('hidden');
      devQuickLabel.textContent = '启动中…';
      btnDevQuick.title = `正在启动 ${cmdLabel}… 点击展开/收起终端`;
      btnDevQuickStop.classList.remove('hidden');
    } else if (dev.status === 'error') {
      btnDevQuick.className = 'tool-btn dev-btn error';
      devQuickDot.className = 'dev-dot error';
      devQuickPlayIcon.classList.add('hidden');
      devQuickLabel.textContent = 'Dev 报错';
      btnDevQuick.title = dev.errorSummary || `${cmdLabel} 出错，点击查看日志`;
      btnDevQuickStop.classList.add('hidden');
    } else {
      btnDevQuick.className = 'tool-btn dev-btn';
      devQuickDot.className = 'dev-dot hidden';
      devQuickPlayIcon.classList.remove('hidden');
      devQuickLabel.textContent = dev.defaultScript ? cmdLabel : 'npm scripts';
      btnDevQuick.title = dev.defaultScript
        ? `一键执行 ${cmdLabel}`
        : '点击选择 package.json 中的脚本运行';
      btnDevQuickStop.classList.add('hidden');
    }

    if (opts?.forceDrawerMode) {
      devDrawerMode = opts.forceDrawerMode;
      devDrawerTouchedForRepo = dev.repoRoot;
    } else if (devDrawerTouchedForRepo !== dev.repoRoot) {
      devDrawerTouchedForRepo = dev.repoRoot;
      if (dev.status === 'starting' || dev.status === 'error') {
        devDrawerMode = 'expanded';
      } else if (dev.status === 'running') {
        devDrawerMode = 'collapsed';
      } else {
        devDrawerMode = 'hidden';
      }
    } else if (dev.status === 'error' && devDrawerMode === 'hidden') {
      devDrawerMode = 'expanded';
    }
    applyDrawerClasses();

    const statusLabels: Record<DevRunnerSnapshot['status'], string> = {
      stopped: '已停止',
      starting: '启动中…',
      running: '运行中',
      error: '报错',
    };
    devStatusPill.textContent = statusLabels[dev.status];
    devStatusPill.className = `dev-pill ${dev.status}`;

    const scriptsKey = `${dev.repoRoot}|${dev.scripts.join(',')}`;
    if (scriptsKey !== lastDevScriptsKey) {
      lastDevScriptsKey = scriptsKey;
      devScriptSelect.innerHTML = '';
      if (dev.scripts.length === 0) {
        const opt = document.createElement('option');
        opt.value = '';
        opt.textContent = '(无可用脚本)';
        devScriptSelect.appendChild(opt);
      } else {
        for (const s of dev.scripts) {
          const opt = document.createElement('option');
          opt.value = s;
          opt.textContent = s;
          devScriptSelect.appendChild(opt);
        }
      }
    }
    if (document.activeElement !== devScriptSelect && dev.scripts.includes(dev.activeScript)) {
      devScriptSelect.value = dev.activeScript;
    }
    devScriptSelect.disabled = !hasScripts;

    if (dev.url) {
      btnDevUrl.textContent = `↗ ${dev.url}`;
      btnDevUrl.title = `在系统浏览器中打开 ${dev.url}`;
      btnDevUrl.classList.remove('hidden');
      btnDevCopyUrl.classList.remove('hidden');
    } else {
      btnDevUrl.classList.add('hidden');
      btnDevCopyUrl.classList.add('hidden');
    }

    if (dev.runningOtherRepos && dev.runningOtherRepos.length > 0) {
      const first = dev.runningOtherRepos[0];
      btnDevOtherRunning.textContent =
        dev.runningOtherRepos.length === 1
          ? `● ${first.repoName} 运行中`
          : `● 另有 ${dev.runningOtherRepos.length} 个仓库运行中`;
      btnDevOtherRunning.title = `切换到正在运行的仓库：${first.repoRoot}`;
      btnDevOtherRunning.classList.remove('hidden');
    } else {
      btnDevOtherRunning.classList.add('hidden');
    }

    chkDevAutoOpen.checked = Boolean(dev.autoOpenBrowser);
    btnDevStartRestart.disabled = devActionBusy || !hasScripts;
    btnDevStartRestart.textContent =
      dev.status === 'running' || dev.status === 'starting'
        ? '重启'
        : dev.status === 'error'
          ? '重试'
          : '启动';
    btnDevStop.classList.toggle('hidden', !(dev.status === 'running' || dev.status === 'starting'));
    btnDevStop.disabled = devActionBusy;
    btnDevAiFix.classList.toggle(
      'hidden',
      !(deps.canSendMessage() && (dev.status === 'error' || Boolean(dev.logs && dev.logs.trim()))),
    );

    updateSummaryBar(dev);

    if (dev.errorSummary) {
      devErrorBanner.textContent = `⚠ ${dev.errorSummary}`;
      devErrorBanner.classList.remove('hidden');
    } else {
      devErrorBanner.classList.add('hidden');
    }

    const displayLogs =
      dev.logs ||
      (hasScripts
        ? `准备就绪：点击「启动」或顶部按钮执行 npm run ${dev.activeScript}。`
        : '当前仓库根目录未检测到可运行的 package.json scripts。');
    if (displayLogs !== lastDevLogsRendered) {
      const wasNearBottom = devLogBox.scrollHeight - devLogBox.scrollTop - devLogBox.clientHeight < 48;
      lastDevLogsRendered = displayLogs;
      devLogBox.textContent = displayLogs;
      if (wasNearBottom) devLogBox.scrollTop = devLogBox.scrollHeight;
    }

    syncPolling(dev);
  };

  const showStaleBackendNotice = () => {
    staleBackendDetected = true;
    devDrawerMode = 'expanded';
    applyDrawerClasses();
    updateSummaryBar(null);
    devStatusPill.textContent = '需重启服务';
    devStatusPill.className = 'dev-pill error';
    devErrorBanner.textContent =
      '⚠ 当前运行中的 MCP 后端还是旧版本，尚未加载一键 npm run dev 接口。请在 Antigravity 的 MCP Servers 设置中刷新/重启 wave-gitless_gitless 后重试。';
    devErrorBanner.classList.remove('hidden');
    devLogBox.textContent =
      '[Wave GitLess] 检测到前端界面已更新，但后台 wave-gitless_gitless 服务进程仍为旧版本。\n请在 MCP Servers 设置中重启 wave-gitless_gitless，然后重新点击「npm run dev」。';
    deps.showToast('请在 MCP Servers 设置中重启 wave-gitless_gitless 后再点击 npm run dev', true);
  };

  const probeOrWarnStaleBackend = async () => {
    const root = deps.getActiveRepoRoot();
    if (!root) {
      render(null);
      return;
    }
    const res = await deps.callServerRaw('app_dev_status', { repoPath: root }, { silentError: true });
    if (res && res.dev) {
      staleBackendDetected = false;
      render(res.dev as DevRunnerSnapshot);
      return;
    }
    staleBackendDetected = true;
    render(null);
  };

  const startForCurrentRepo = async (script?: string) => {
    const root = deps.getActiveRepoRoot();
    if (!root || devActionBusy) return;
    const labelScript = script || devState?.activeScript || 'dev';

    // 0ms immediate feedback before RPC even completes
    devActionBusy = true;
    devDrawerMode = 'expanded';
    applyDrawerClasses();
    devStatusPill.textContent = '启动中…';
    devStatusPill.className = 'dev-pill starting';
    devSummaryBar.className = 'dev-summary-bar starting';
    devSummarySpinner.classList.remove('hidden');
    devSummaryIcon.classList.add('hidden');
    devSummaryText.textContent = `正在启动 npm run ${labelScript}，等待终端响应…`;
    devSummaryMeta.textContent = '';
    devErrorBanner.classList.add('hidden');
    lastDevLogsRendered = `[Wave GitLess] 正在启动 npm run ${labelScript}，请稍候…`;
    devLogBox.textContent = lastDevLogsRendered;
    deps.showToast(`正在启动 npm run ${labelScript}…`);

    try {
      const res = await deps.callServerRaw('app_dev_start', {
        repoPath: root,
        script: script || undefined,
      });
      if (typeof res.__error === 'string') {
        if (/not found|unknown tool|app_dev_start/i.test(res.__error)) {
          showStaleBackendNotice();
        } else {
          devStatusPill.textContent = '启动失败';
          devStatusPill.className = 'dev-pill error';
          devSummaryBar.className = 'dev-summary-bar error';
          devSummarySpinner.classList.add('hidden');
          devSummaryIcon.classList.remove('hidden');
          devSummaryIcon.textContent = '✕';
          devSummaryText.textContent = `启动失败：${res.__error}`;
          devErrorBanner.textContent = `⚠ ${res.__error}`;
          devErrorBanner.classList.remove('hidden');
          devLogBox.textContent = `[Wave GitLess] 启动失败：${res.__error}`;
        }
        return;
      }
      if (res.dev) {
        render(res.dev as DevRunnerSnapshot, { forceDrawerMode: 'expanded' });
      }
    } finally {
      devActionBusy = false;
      if (devState) render(devState);
    }
  };

  const stopForCurrentRepo = async () => {
    const root = deps.getActiveRepoRoot();
    if (!root || devActionBusy) return;
    devActionBusy = true;
    manualStopPendingForRepo = root;
    deps.showToast(`正在停止 npm run ${devState?.activeScript || 'dev'}…`);
    render(devState);
    try {
      const res = await deps.callServer('app_dev_stop', { repoPath: root });
      if (res?.dev) {
        render(res.dev as DevRunnerSnapshot);
        if (typeof res.notice === 'string') deps.showToast(res.notice);
      }
    } finally {
      devActionBusy = false;
      if (devState) render(devState);
    }
  };

  btnDevQuick.addEventListener('click', () => {
    const root = deps.getActiveRepoRoot();
    if (!root) {
      deps.showToast('请先在顶部选择一个代码仓库', true);
      return;
    }
    if (staleBackendDetected || !devState) {
      void probeOrWarnStaleBackend().then(() => {
        if (staleBackendDetected || !devState) {
          showStaleBackendNotice();
        } else {
          btnDevQuick.click();
        }
      });
      return;
    }
    if (!devState.hasPackageJson || devState.scripts.length === 0) {
      devDrawerMode = 'expanded';
      applyDrawerClasses();
      deps.showToast(
        !devState.hasPackageJson
          ? '当前仓库根目录未找到 package.json，无法执行 npm run dev'
          : '当前 package.json 中没有定义可用 scripts',
        true,
      );
      return;
    }
    if (devState.status === 'stopped') {
      if (devState.defaultScript) {
        void startForCurrentRepo(devState.activeScript);
      } else {
        devDrawerMode = devDrawerMode === 'expanded' ? 'hidden' : 'expanded';
        applyDrawerClasses();
        if (devDrawerMode === 'expanded') {
          deps.showToast('未检测到 dev/serve/start 脚本，可在下方选择脚本后点击「启动」');
        }
      }
      return;
    }
    devDrawerMode = devDrawerMode === 'expanded' ? 'collapsed' : 'expanded';
    applyDrawerClasses();
  });

  btnDevQuickStop.addEventListener('click', () => void stopForCurrentRepo());
  btnDevStop.addEventListener('click', () => void stopForCurrentRepo());

  btnDevStartRestart.addEventListener('click', () => {
    if (staleBackendDetected) {
      showStaleBackendNotice();
      return;
    }
    const chosen = devScriptSelect.value || devState?.activeScript;
    if (!chosen) {
      deps.showToast('请先选择要运行的 npm script', true);
      return;
    }
    void startForCurrentRepo(chosen);
  });

  btnDevCopyLogs.addEventListener('click', () => {
    const text = devState?.logs || devLogBox.textContent || '';
    if (!text.trim()) {
      deps.showToast('当前暂无终端日志可复制', true);
      return;
    }
    void deps.copyText(text, '终端日志');
  });

  btnDevClear.addEventListener('click', async () => {
    const root = deps.getActiveRepoRoot();
    if (!root) return;
    const res = await deps.callServer('app_dev_clear_logs', { repoPath: root });
    if (res?.dev) {
      lastDevLogsRendered = '';
      render(res.dev as DevRunnerSnapshot);
    }
  });

  btnDevUrl.addEventListener('click', () => {
    if (!devState?.url) return;
    void deps.callServer('app_open_url', { url: devState.url });
  });

  btnDevCopyUrl.addEventListener('click', () => {
    if (!devState?.url) return;
    void deps.copyText(devState.url, '预览地址');
  });

  btnDevOtherRunning.addEventListener('click', () => {
    const targetRepo = devState?.runningOtherRepos?.[0]?.repoRoot;
    if (!targetRepo) return;
    void deps.switchToRepo(targetRepo);
  });

  chkDevAutoOpen.addEventListener('change', async () => {
    const root = deps.getActiveRepoRoot();
    if (!root) return;
    const res = await deps.callServer('app_dev_prefs', {
      repoPath: root,
      autoOpenBrowser: chkDevAutoOpen.checked,
    });
    if (res?.dev) render(res.dev as DevRunnerSnapshot);
  });

  devScriptSelect.addEventListener('change', async () => {
    const root = deps.getActiveRepoRoot();
    if (!root || !devScriptSelect.value) return;
    const res = await deps.callServer('app_dev_prefs', {
      repoPath: root,
      script: devScriptSelect.value,
    });
    if (res?.dev) render(res.dev as DevRunnerSnapshot);
  });

  btnDevExpand.addEventListener('click', () => {
    devDrawerMaximized = !devDrawerMaximized;
    if (devDrawerMode !== 'expanded') devDrawerMode = 'expanded';
    applyDrawerClasses();
  });

  btnDevCollapse.addEventListener('click', () => {
    if (devDrawerMode === 'expanded') {
      devDrawerMode = devState && devState.status !== 'stopped' ? 'collapsed' : 'hidden';
    } else {
      devDrawerMode = 'expanded';
    }
    applyDrawerClasses();
  });

  btnDevAiFix.addEventListener('click', async () => {
    const root = deps.getActiveRepoRoot();
    if (!devState || !root) return;
    const tail = (devState.logs || '').slice(-2500);
    await deps.sendMessage(
      `我在仓库 ${root} 运行 \`npm run ${devState.activeScript}\` 时遇到问题${
        devState.errorSummary ? `（${devState.errorSummary}）` : ''
      }，请帮我分析原因并给出修复方案：\n\n\`\`\`\n${tail}\n\`\`\``,
    );
    deps.showToast('已发送开发服务日志到当前对话');
  });

  return {
    render,
    refreshCapabilities: () => {
      if (devState) render(devState);
    },
    probeOrWarnStaleBackend,
  };
}
