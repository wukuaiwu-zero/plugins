import {
  applyDocumentTheme,
  applyHostStyleVariables,
  createHostBridge,
  HostContextLike,
  ToolCallResult,
} from '../../shared/hostBridge';
import type {
  AppGridPermissionItem,
  AppInPagePermissionItem,
  BatchMergeResult,
  BranchMatrixResult,
  BranchMatrixRow,
  OpsConfig,
  PcPermissionItem,
  PermissionsExtractResult,
  RepoKey,
  RepoMatrixSection,
  TargetBranch,
} from '../types';

type StatusFilter =
  | 'all'
  | 'master_only'
  | 'unmerged_master'
  | 'unmerged_base'
  | 'unpushed'
  | 'has_perm';

type RepoViewMode = 'both' | 'pc' | 'app';
type PermPerspective = 'merged' | 'by-branch';

interface PanelState {
  activeTab: 'branches' | 'permissions';
  days: number;
  repoView: RepoViewMode;
  statusFilter: StatusFilter;
  authorFilter: string; // 'all' | author name
  searchQuery: string;
  config: OpsConfig | null;
  matrix: BranchMatrixResult | null;
  selectedRepo: RepoKey | null;
  selectedBranches: Set<string>;
  autoPush: boolean;
  isSyncing: boolean;
  isLoadingMatrix: boolean;
  isMerging: boolean;
  permPcSelected: Set<string>;
  permAppSelected: Set<string>;
  permPerspective: PermPerspective;
  permPickerExpanded: boolean;
  permResult: PermissionsExtractResult | null;
  isExtractingPerms: boolean;
}

const state: PanelState = {
  activeTab: 'branches',
  days: 7,
  repoView: 'both',
  statusFilter: 'all',
  authorFilter: 'all',
  searchQuery: '',
  config: null,
  matrix: null,
  selectedRepo: null,
  selectedBranches: new Set(),
  autoPush: false,
  isSyncing: false,
  isLoadingMatrix: false,
  isMerging: false,
  permPcSelected: new Set(),
  permAppSelected: new Set(),
  permPerspective: 'merged',
  permPickerExpanded: true,
  permResult: null,
  isExtractingPerms: false,
};

const bridge = createHostBridge({ name: 'Wave Ops', version: '1.0.0' });

function $(id: string): HTMLElement {
  const el = document.getElementById(id);
  if (!el) throw new Error(`Missing element #${id}`);
  return el;
}

function esc(val: unknown): string {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

let toastTimer: number | null = null;
function showToast(msg: string, isError = false): void {
  const el = $('toastEl');
  el.textContent = msg;
  el.classList.toggle('error', isError);
  el.classList.remove('hidden');
  if (toastTimer) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    el.classList.add('hidden');
  }, 3200);
}

function formatSyncTimestamp(ts?: number): string {
  if (!ts) return '未同步';
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

function applyThemeContext(ctx: HostContextLike | undefined): void {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.setAttribute('data-theme', ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

function matchesStatusFilter(row: BranchMatrixRow, filter: StatusFilter): boolean {
  switch (filter) {
    case 'all':
      return true;
    case 'master_only':
      return row.mergedMaster !== 'unmerged' && row.mergedBase === 'unmerged';
    case 'unmerged_master':
      return row.mergedMaster === 'unmerged';
    case 'unmerged_base':
      return row.mergedBase === 'unmerged';
    case 'unpushed':
      return row.pushStatus === 'local-only' || row.pushStatus === 'ahead' || row.pushStatus === 'diverged';
    case 'has_perm':
      return row.permSummary.hasChanges;
  }
}

function matchesTextAndAuthor(row: BranchMatrixRow): boolean {
  if (state.authorFilter !== 'all') {
    const af = state.authorFilter.toLowerCase();
    if (!row.author.toLowerCase().includes(af) && !row.name.toLowerCase().includes(af)) {
      return false;
    }
  }
  const q = state.searchQuery.trim().toLowerCase();
  if (q) {
    if (!row.name.toLowerCase().includes(q) && !row.subject.toLowerCase().includes(q) && !row.author.toLowerCase().includes(q)) {
      return false;
    }
  }
  return true;
}

function getVisibleSections(): RepoMatrixSection[] {
  if (!state.matrix) return [];
  if (state.repoView === 'pc') return [state.matrix.pc];
  if (state.repoView === 'app') return [state.matrix.app];
  return [state.matrix.pc, state.matrix.app];
}

function renderHeader(): void {
  const pillsEl = $('repoStatusPills');
  const syncLabelEl = $('lastSyncLabel');

  if (!state.matrix) {
    pillsEl.innerHTML = '<span class="repo-pill">正在加载双仓状态…</span>';
    syncLabelEl.textContent = '加载中';
    return;
  }

  const renderPill = (tag: string, sec: RepoMatrixSection) => {
    if (!sec.exists) {
      return `<span class="repo-pill error" title="${esc(sec.error)}"><span class="dot"></span>${esc(tag)}: 未找到仓库</span>`;
    }
    const dirtyCls = sec.isDirty ? ' dirty' : '';
    const dirtyTxt = sec.isDirty ? ` (${sec.dirtyFiles.length} 改动)` : '';
    return `<span class="repo-pill${dirtyCls}" title="${esc(sec.repoPath)}"><span class="dot"></span>${esc(tag)}: <span class="mono">${esc(sec.currentBranch)}</span>${esc(dirtyTxt)}</span>`;
  };

  pillsEl.innerHTML = renderPill('PC', state.matrix.pc) + renderPill('App', state.matrix.app);

  const pcTs = state.config?.lastFetchedAt?.pc || state.matrix.pc.lastFetchedAt;
  const appTs = state.config?.lastFetchedAt?.app || state.matrix.app.lastFetchedAt;
  const latestTs = Math.max(pcTs || 0, appTs || 0);
  syncLabelEl.textContent = latestTs ? `上次同步 ${formatSyncTimestamp(latestTs)}` : '未同步远端';
}

function renderTabCounts(): void {
  if (!state.matrix) return;
  const unmergedTotal =
    state.matrix.pc.branches.filter((b) => b.mergedBase === 'unmerged').length +
    state.matrix.app.branches.filter((b) => b.mergedBase === 'unmerged').length;
  $('tabCountBranches').textContent = String(
    state.matrix.pc.branches.length + state.matrix.app.branches.length,
  );
  $('tabCountPerms').textContent = String(
    state.permResult
      ? state.permResult.pcItems.length + state.permResult.appGridItems.length
      : unmergedTotal,
  );
}

function renderToolbarFilters(): void {
  // Days buttons
  document.querySelectorAll<HTMLButtonElement>('#daysSegGroup .seg-btn').forEach((btn) => {
    btn.classList.toggle('active', Number(btn.dataset.days) === state.days);
  });
  document.querySelectorAll<HTMLButtonElement>('#repoViewSegGroup .seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === state.repoView);
  });

  // Author quick chips
  const authorSet = new Set<string>();
  const defaultAuthor = state.config?.defaultAuthor || 'whw';
  authorSet.add(defaultAuthor);
  for (const sec of getVisibleSections()) {
    for (const a of sec.authors) authorSet.add(a);
  }
  const topAuthors = [defaultAuthor, ...[...authorSet].filter((a) => a !== defaultAuthor)].slice(0, 6);
  const authorGroup = $('authorQuickGroup');
  authorGroup.innerHTML = [
    `<button type="button" class="filter-chip${state.authorFilter === 'all' ? ' active' : ''}" data-author="all">全部作者</button>`,
    ...topAuthors.map(
      (a) =>
        `<button type="button" class="filter-chip${state.authorFilter === a ? ' active' : ''}" data-author="${esc(a)}">${esc(a)}</button>`,
    ),
  ].join('');
  authorGroup.querySelectorAll<HTMLButtonElement>('.filter-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.authorFilter = btn.dataset.author || 'all';
      renderBranchesView();
    });
  });

  // Status filter counts
  const baseRows = getVisibleSections()
    .flatMap((s) => s.branches)
    .filter(matchesTextAndAuthor);

  const filterKeys: StatusFilter[] = [
    'all',
    'master_only',
    'unmerged_master',
    'unmerged_base',
    'unpushed',
    'has_perm',
  ];
  const counts: Record<StatusFilter, number> = {
    all: 0,
    master_only: 0,
    unmerged_master: 0,
    unmerged_base: 0,
    unpushed: 0,
    has_perm: 0,
  };
  for (const row of baseRows) {
    for (const k of filterKeys) {
      if (matchesStatusFilter(row, k)) counts[k]++;
    }
  }

  document.querySelectorAll<HTMLButtonElement>('#statusFilterGroup .filter-chip').forEach((btn) => {
    const f = btn.dataset.filter as StatusFilter;
    btn.classList.toggle('active', f === state.statusFilter);
    const cntEl = btn.querySelector('.cnt');
    if (cntEl) cntEl.textContent = String(counts[f] ?? 0);
  });
}

function renderPushBadge(row: BranchMatrixRow): string {
  switch (row.pushStatus) {
    case 'synced':
      return '<span class="badge green">已推送</span>';
    case 'local-only':
      return '<span class="badge amber">仅本地</span>';
    case 'ahead':
      return `<span class="badge amber">本地领先 ${row.ahead}</span>`;
    case 'behind':
      return `<span class="badge blue">落后远端 ${row.behind}</span>`;
    case 'diverged':
      return `<span class="badge red">分叉 +${row.ahead}/-${row.behind}</span>`;
    case 'remote-only':
      return '<span class="badge neutral">仅远端</span>';
  }
}

function renderMergeBadge(flag: BranchMatrixRow['mergedMaster'], targetName: string): string {
  if (flag === 'remote') {
    return `<span class="badge green" title="已合入 origin/${targetName}">已合 ${targetName}</span>`;
  }
  if (flag === 'local-only') {
    return `<span class="badge blue" title="仅合入本地 ${targetName}，尚未推送远端">本地已合 ${targetName}</span>`;
  }
  return `<span class="badge neutral" title="尚未合入 ${targetName}">未合 ${targetName}</span>`;
}

function renderBranchesView(): void {
  renderHeader();
  renderTabCounts();
  renderToolbarFilters();

  const container = $('branchesScrollContainer');
  if (state.isLoadingMatrix && !state.matrix) {
    container.innerHTML = '<div class="empty-state">正在读取 SHPMS 双仓分支状态矩阵…</div>';
    updateFloatingBar();
    return;
  }

  if (!state.matrix) {
    container.innerHTML = '<div class="empty-state">尚未获取到仓库数据，请点击右上角「同步远端」重试。</div>';
    updateFloatingBar();
    return;
  }

  const sections = getVisibleSections();
  container.innerHTML = sections
    .map((sec) => {
      const rows = sec.branches.filter(
        (b) => matchesTextAndAuthor(b) && matchesStatusFilter(b, state.statusFilter),
      );
      const tagLabel = sec.repoKey === 'pc' ? 'PC' : 'App';

      let bodyHtml = '';
      if (!sec.exists) {
        bodyHtml = `<div class="empty-state" style="color:var(--red);">${esc(sec.error || '仓库路径无效')}</div>`;
      } else if (rows.length === 0) {
        bodyHtml = '<div class="empty-state">当前时间窗口与筛选条件下无匹配分支</div>';
      } else {
        bodyHtml = `<div class="branch-list">${rows
          .map((row) => {
            const isChecked = state.selectedRepo === sec.repoKey && state.selectedBranches.has(row.name);
            const permBtn = row.permSummary.hasChanges
              ? `<button type="button" class="perm-jump-btn${row.permSummary.warningCount > 0 ? ' has-warn' : ''}" data-jump-perm="${esc(sec.repoKey)}" data-branch="${esc(row.name)}" title="点击跳转到 Tab 2 查看配权明细">${esc(row.permSummary.label)}${row.permSummary.warningCount > 0 ? ` ⚠${row.permSummary.warningCount}` : ''}</button>`
              : '<span style="color:var(--fg-3);font-size:11px;">—</span>';

            return `
              <div class="branch-row${isChecked ? ' checked' : ''}" data-repo="${esc(sec.repoKey)}" data-branch="${esc(row.name)}">
                <input type="checkbox" class="branch-chk" data-repo="${esc(sec.repoKey)}" data-branch="${esc(row.name)}" ${isChecked ? 'checked' : ''} />
                <div class="branch-main">
                  <div class="branch-name-line">
                    <span class="branch-name mono" title="${esc(row.name)}">${esc(row.name)}</span>
                    <span class="branch-time">${esc(row.relativeDate)}</span>
                  </div>
                  <div class="branch-subject" title="${esc(row.subject)}">${esc(row.subject || '（无提交摘要）')}</div>
                </div>
                <div class="col-author truncate" style="font-size:11.5px;color:var(--fg-2);" title="${esc(row.author)}">${esc(row.author)}</div>
                <div class="col-push">${renderPushBadge(row)}</div>
                <div class="col-master">${renderMergeBadge(row.mergedMaster, 'master')}</div>
                <div class="col-base">${renderMergeBadge(row.mergedBase, 'base')}</div>
                <div class="col-perm">${permBtn}</div>
              </div>
            `;
          })
          .join('')}</div>`;
      }

      const dirtyBanner = sec.isDirty
        ? `<div class="dirty-banner"><span>⚠️ 当前工作区存在 ${sec.dirtyFiles.length} 处未提交改动，执行合入前需保持工作区干净</span><span class="mono truncate" style="max-width:260px;">${esc(sec.dirtyFiles[0] || '')}</span></div>`
        : '';

      return `
        <article class="repo-card">
          <div class="repo-card-head">
            <div class="repo-card-title">
              <span class="repo-tag ${esc(sec.repoKey)}">${tagLabel}</span>
              <span>${esc(sec.label)}</span>
              <span class="badge neutral mono" style="font-weight:500;">${esc(sec.currentBranch)}</span>
            </div>
            <div style="font-size:11px;color:var(--fg-3);">
              命中 ${rows.length} 条（时间窗内 ${sec.branches.length} / 仓库总分支 ${sec.totalBranches}）
            </div>
          </div>
          ${dirtyBanner}
          ${bodyHtml}
        </article>
      `;
    })
    .join('');

  // Bind row checkboxes & permission jump buttons
  container.querySelectorAll<HTMLInputElement>('.branch-chk').forEach((chk) => {
    chk.addEventListener('change', () => {
      const repo = chk.dataset.repo as RepoKey;
      const br = chk.dataset.branch || '';
      if (!br) return;
      if (chk.checked) {
        if (state.selectedRepo && state.selectedRepo !== repo && state.selectedBranches.size > 0) {
          state.selectedBranches.clear();
          showToast(`批量合入按单仓执行，已切换勾选至 ${repo === 'pc' ? 'PC 端' : 'App 端'}`);
        }
        state.selectedRepo = repo;
        state.selectedBranches.add(br);
      } else {
        state.selectedBranches.delete(br);
        if (state.selectedBranches.size === 0) state.selectedRepo = null;
      }
      renderBranchesView();
    });
  });

  container.querySelectorAll<HTMLButtonElement>('[data-jump-perm]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const repo = btn.dataset.jumpPerm as RepoKey;
      const br = btn.dataset.branch || '';
      if (!br) return;
      state.permPcSelected.clear();
      state.permAppSelected.clear();
      if (repo === 'pc') state.permPcSelected.add(br);
      else state.permAppSelected.add(br);
      switchTab('permissions');
      void runExtractPermissions();
    });
  });

  updateFloatingBar();
}

function updateFloatingBar(): void {
  const bar = $('floatingMergeBar');
  if (state.activeTab !== 'branches' || !state.selectedRepo || state.selectedBranches.size === 0) {
    bar.classList.add('hidden');
    return;
  }
  bar.classList.remove('hidden');
  const repoLabel = state.selectedRepo === 'pc' ? 'PC 端 (shpms-eplat-web)' : 'App 端 (shpms-app)';
  $('floatingSelectSummary').textContent = `已勾选 ${repoLabel}：${state.selectedBranches.size} 个分支`;
  ($('chkAutoPush') as HTMLInputElement).checked = state.autoPush;
}

function switchTab(tab: 'branches' | 'permissions'): void {
  state.activeTab = tab;
  $('tabBtnBranches').classList.toggle('active', tab === 'branches');
  $('tabBtnPermissions').classList.toggle('active', tab === 'permissions');
  $('viewBranches').classList.toggle('hidden', tab !== 'branches');
  $('viewPermissions').classList.toggle('hidden', tab !== 'permissions');
  updateFloatingBar();
  if (tab === 'permissions') {
    renderPermissionsTab();
  }
}

function openModal(html: string): void {
  $('modalCard').innerHTML = html;
  $('modalBackdrop').classList.remove('hidden');
}

function closeModal(): void {
  $('modalBackdrop').classList.add('hidden');
  $('modalCard').innerHTML = '';
}

function showMergeConfirmModal(targetBranch: TargetBranch): void {
  if (!state.selectedRepo || state.selectedBranches.size === 0) return;
  const repoKey = state.selectedRepo;
  const branches = [...state.selectedBranches];
  const repoLabel = repoKey === 'pc' ? 'PC 端 (shpms-eplat-web)' : 'App 端 (shpms-app)';
  const targetDesc = targetBranch === 'master' ? 'master（测试环境集成主干）' : 'base（正式环境主干）';
  const pushDesc = state.autoPush
    ? '已勾选自动推送：质检 0 ERROR 后将执行 git push origin ' + targetBranch
    : '未勾选自动推送：仅执行本地合入 + 质检，不推送远端（安全默认）';

  const pcMasterWarning =
    repoKey === 'pc' && targetBranch === 'master'
      ? '<div class="notice-box amber">🛡️ <b>PC 端合入 master 脱敏保护提示</b>：若遇到由 master 脱敏代码（如 changeCNtoCode / userInfoLock / CodeValueSelect）引起的合并冲突，系统<b>不会自动瞎解</b>，将立即执行 <code>git merge --abort</code> 恢复干净现场并明确列出冲突文件。</div>'
      : '';

  const baseWarning =
    targetBranch === 'base'
      ? '<div class="notice-box amber">🚀 <b>合入正式主干 base</b>：后端将自动校验源分支血缘（严禁带入 master 提交）、使用 <code>--no-ff</code> 合并、保留源分支、执行 <code>scan.mjs</code> 质检并在结束后自动切回操作前所在分支。</div>'
      : '';

  openModal(`
    <div class="modal-head">
      <span>确认批量合入到 ${esc(targetDesc)}</span>
      <button type="button" class="btn xs ghost" id="mdlCloseTop">✕</button>
    </div>
    <div class="modal-body">
      <div><b>目标仓库：</b>${esc(repoLabel)}</div>
      <div><b>目标分支：</b><span class="code-pill">${esc(targetDesc)}</span></div>
      <div><b>推送策略：</b><span class="badge ${state.autoPush ? 'blue' : 'amber'}">${esc(pushDesc)}</span></div>
      ${pcMasterWarning}
      ${baseWarning}
      <div>
        <div style="font-weight:600;margin-bottom:4px;">待合入分支顺序（共 ${branches.length} 个）：</div>
        <div class="log-pre" style="max-height:140px;">${branches.map((b, i) => `${i + 1}. ${esc(b)}`).join('\n')}</div>
      </div>
    </div>
    <div class="modal-foot">
      <button type="button" class="btn sm" id="mdlCancel">取消</button>
      <button type="button" class="btn sm ${targetBranch === 'base' ? 'teal' : 'primary'}" id="mdlConfirm">确认执行批量合入</button>
    </div>
  `);

  $('mdlCloseTop').addEventListener('click', closeModal);
  $('mdlCancel').addEventListener('click', closeModal);
  $('mdlConfirm').addEventListener('click', () => {
    void executeConfirmedMerge(repoKey, branches, targetBranch);
  });
}

async function executeConfirmedMerge(
  repoKey: RepoKey,
  branches: string[],
  targetBranch: TargetBranch,
): Promise<void> {
  if (state.isMerging) return;
  state.isMerging = true;

  openModal(`
    <div class="modal-head"><span>正在执行批量合入与质检…</span></div>
    <div class="modal-body">
      <div class="notice-box">正在按 SHPMS 安全流水线依次执行：工作区检查 → pull --ff-only → merge --no-ff → scan.mjs 质检${state.autoPush ? ' → 条件 push' : ''} → 切回原分支，请稍候…</div>
    </div>
  `);

  try {
    const res = await bridge.callServerTool('app_batch_merge', {
      repoKey,
      branches,
      targetBranch,
      autoPush: state.autoPush,
    });
    if (res.isError) {
      const errText = res.content?.map((c) => c.text).join('\n') || '批量合入失败';
      openModal(`
        <div class="modal-head"><span>批量合入失败</span><button type="button" class="btn xs ghost" id="mdlErrClose">✕</button></div>
        <div class="modal-body"><div class="notice-box red">${esc(errText)}</div></div>
        <div class="modal-foot"><button type="button" class="btn sm primary" id="mdlErrOk">关闭</button></div>
      `);
      $('mdlErrClose').addEventListener('click', closeModal);
      $('mdlErrOk').addEventListener('click', closeModal);
      return;
    }

    const report = res.structuredContent as unknown as BatchMergeResult;
    renderMergeResultModal(report);
    state.selectedBranches.clear();
    state.selectedRepo = null;
    await refreshMatrix(false);
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
    closeModal();
  } finally {
    state.isMerging = false;
  }
}

function renderMergeResultModal(report: BatchMergeResult): void {
  const unpushedBanner = report.anyUnpushed
    ? `<div class="notice-box amber" style="font-weight:600;">⚠️ 重要提示：存在仅本地合入、尚未推送远端（origin/${esc(report.targetBranch)}）的提交！请确认质检结果后手动推送或按规范提 MR。</div>`
    : '';

  const abortedBanner = report.abortedReason
    ? `<div class="notice-box red"><b>流水线已拦截/中止：</b>${esc(report.abortedReason)}${
        report.dirtyFiles && report.dirtyFiles.length > 0
          ? `<pre class="log-pre" style="margin-top:6px;">${esc(report.dirtyFiles.join('\n'))}</pre>`
          : ''
      }</div>`
    : '';

  const itemsHtml = report.items
    .map((item) => {
      const statusBadge =
        item.status === 'merged'
          ? item.pushed
            ? '<span class="badge green">已合入并已推送</span>'
            : '<span class="badge amber">仅本地合入，尚未推送远端</span>'
          : item.status === 'conflict'
            ? '<span class="badge red">冲突已中止（现场已还原）</span>'
            : item.status === 'skipped'
              ? '<span class="badge neutral">已跳过</span>'
              : '<span class="badge red">失败</span>';

      const stepsHtml = item.steps
        .map((st) => {
          const cls = st.status === 'ok' ? 'green' : st.status === 'warn' ? 'amber' : st.status === 'error' ? 'red' : 'neutral';
          return `<div style="font-size:11.5px;display:flex;gap:6px;align-items:flex-start;">
            <span class="badge ${cls}">${esc(st.step)}</span>
            <span style="color:var(--fg-2);">${esc(st.detail)}</span>
          </div>`;
        })
        .join('');

      const conflictHtml =
        item.conflictFiles && item.conflictFiles.length > 0
          ? `<div class="notice-box red" style="margin-top:6px;">
              <div><b>冲突文件：</b></div>
              <pre class="log-pre" style="margin-top:4px;">${esc(item.conflictFiles.join('\n'))}</pre>
              ${item.suggestion ? `<div style="margin-top:6px;">${esc(item.suggestion)}</div>` : ''}
            </div>`
          : item.suggestion
            ? `<div class="notice-box amber" style="margin-top:6px;">${esc(item.suggestion)}</div>`
            : '';

      const scanHtml =
        item.scan && item.scan.output
          ? `<details style="margin-top:6px;">
              <summary style="cursor:pointer;font-size:11.5px;color:var(--fg-2);">查看 scan.mjs 质检明细（ERROR ${item.scan.errorCount} / WARN ${item.scan.warnCount}）</summary>
              <pre class="log-pre" style="margin-top:4px;">${esc(item.scan.output)}</pre>
            </details>`
          : '';

      const pushWarnHtml =
        item.pushWarning && item.status === 'merged' && !item.pushed
          ? `<div class="notice-box amber" style="margin-top:6px;">${esc(item.pushWarning)}</div>`
          : '';

      return `
        <div style="border:1px solid var(--border);border-radius:8px;padding:9px 10px;display:flex;flex-direction:column;gap:5px;">
          <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
            <span class="mono" style="font-weight:700;">${esc(item.branch)}</span>
            ${statusBadge}
          </div>
          ${stepsHtml}
          ${pushWarnHtml}
          ${conflictHtml}
          ${scanHtml}
        </div>
      `;
    })
    .join('');

  const restoreInfo = report.originalBranch
    ? `<div class="notice-box ${report.restoredBranch ? 'green' : 'amber'}">操作前所在分支：<span class="mono">${esc(report.originalBranch)}</span>（${report.restoredBranch ? '已自动切回' : '切回失败，请手动检查'}）</div>`
    : '';

  openModal(`
    <div class="modal-head">
      <span>批量合入执行报告（目标：${esc(report.targetBranch)}）</span>
      <button type="button" class="btn xs ghost" id="mdlResClose">✕</button>
    </div>
    <div class="modal-body">
      ${unpushedBanner}
      ${abortedBanner}
      ${restoreInfo}
      ${itemsHtml}
    </div>
    <div class="modal-foot">
      <button type="button" class="btn sm primary" id="mdlResOk">完成</button>
    </div>
  `);

  $('mdlResClose').addEventListener('click', closeModal);
  $('mdlResOk').addEventListener('click', closeModal);
}

function renderPermissionsTab(): void {
  renderTabCounts();
  $('permPickerGrid').classList.toggle('hidden', !state.permPickerExpanded);

  const pcBox = $('permPcBranchBox');
  const appBox = $('permAppBranchBox');
  const pcBranches = state.matrix?.pc.branches || [];
  const appBranches = state.matrix?.app.branches || [];

  pcBox.innerHTML =
    pcBranches.length === 0
      ? '<span style="color:var(--fg-3);font-size:11px;">当前时间窗无 PC 分支（可在 Tab 1 切换为「全部」）</span>'
      : pcBranches
          .map((b) => {
            const chk = state.permPcSelected.has(b.name) ? 'checked' : '';
            const permTag = b.permSummary.hasChanges ? `<span class="badge purple">${esc(b.permSummary.label)}</span>` : '';
            const baseTag = b.mergedBase === 'unmerged' ? '<span class="badge amber">未合base</span>' : '';
            return `<label class="perm-branch-opt"><input type="checkbox" data-perm-repo="pc" value="${esc(b.name)}" ${chk} /><span class="mono truncate">${esc(b.name)}</span>${baseTag}${permTag}</label>`;
          })
          .join('');

  appBox.innerHTML =
    appBranches.length === 0
      ? '<span style="color:var(--fg-3);font-size:11px;">当前时间窗无 App 分支（可在 Tab 1 切换为「全部」）</span>'
      : appBranches
          .map((b) => {
            const chk = state.permAppSelected.has(b.name) ? 'checked' : '';
            const permTag = b.permSummary.hasChanges ? `<span class="badge purple">${esc(b.permSummary.label)}</span>` : '';
            const baseTag = b.mergedBase === 'unmerged' ? '<span class="badge amber">未合base</span>' : '';
            return `<label class="perm-branch-opt"><input type="checkbox" data-perm-repo="app" value="${esc(b.name)}" ${chk} /><span class="mono truncate">${esc(b.name)}</span>${baseTag}${permTag}</label>`;
          })
          .join('');

  pcBox.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach((el) => {
    el.addEventListener('change', () => {
      if (el.checked) state.permPcSelected.add(el.value);
      else state.permPcSelected.delete(el.value);
      $('permSelectionSummary').textContent = `当前已选：PC ${state.permPcSelected.size} 条 / App ${state.permAppSelected.size} 条`;
    });
  });
  appBox.querySelectorAll<HTMLInputElement>('input[type="checkbox"]').forEach((el) => {
    el.addEventListener('change', () => {
      if (el.checked) state.permAppSelected.add(el.value);
      else state.permAppSelected.delete(el.value);
      $('permSelectionSummary').textContent = `当前已选：PC ${state.permPcSelected.size} 条 / App ${state.permAppSelected.size} 条`;
    });
  });

  $('permSelectionSummary').textContent = `当前已选：PC ${state.permPcSelected.size} 条 / App ${state.permAppSelected.size} 条`;

  document.querySelectorAll<HTMLButtonElement>('#permPerspectiveGroup .seg-btn').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.mode === state.permPerspective);
  });

  const resEl = $('permResultsContainer');
  if (state.isExtractingPerms) {
    resEl.innerHTML = '<div class="empty-state">正在静态解析路由映射、v-has 指令与 App 宫格配置…</div>';
    return;
  }
  if (!state.permResult) {
    resEl.innerHTML = '<div class="empty-state">点击上方快捷勾选按钮或手动勾选分支后，点击「提取清单」生成五列表与宫格 role 清单。</div>';
    return;
  }

  const r = state.permResult;
  if (state.permPerspective === 'merged') {
    resEl.innerHTML = renderMergedPermissionTables(r);
  } else {
    resEl.innerHTML = renderGroupedPermissionTables(r);
  }
}

function renderPcTableHtml(items: PcPermissionItem[]): string {
  if (items.length === 0) return '<div class="empty-state">无新增 PC 端 v-has 权限码</div>';
  return `
    <div class="data-table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>一级模块</th>
            <th>二级模块 / 页面</th>
            <th>路由</th>
            <th>按钮名称</th>
            <th>v-has 权限码</th>
          </tr>
        </thead>
        <tbody>
          ${items
            .map((it) => {
              const cls = it.unmapped ? ' class="row-unmapped"' : '';
              const titleTip = it.note ? ` title="${esc(it.note)}"` : ` title="${esc(it.filePath)}:${it.lineNo}"`;
              return `<tr${cls}${titleTip}>
                <td>${esc(it.level1)}</td>
                <td>${esc(it.level2)}${it.viaSubcomponent ? ' <span class="badge neutral">子组件</span>' : ''}</td>
                <td class="mono">${esc(it.routePath)}</td>
                <td>${esc(it.buttonName)}</td>
                <td><span class="code-pill">${esc(it.code)}</span></td>
              </tr>`;
            })
            .join('')}
        </tbody>
      </table>
    </div>
  `;
}

function renderAppGridTableHtml(items: AppGridPermissionItem[]): string {
  if (items.length === 0) return '<div class="empty-state">无新增 App 端首页宫格 role 配置</div>';
  return `
    <div class="data-table-wrap">
      <table class="data-table">
        <thead>
          <tr>
            <th>ID</th>
            <th>菜单名称</th>
            <th>role 权限码</th>
            <th>show</th>
            <th>跳转路径</th>
            <th>校验状态</th>
          </tr>
        </thead>
        <tbody>
          ${items
            .map((it) => {
              const hasWarn = it.warnings.length > 0;
              const statusHtml = hasWarn
                ? `<span class="badge amber">⚠️ ${esc(it.warnings.join('；'))}</span>`
                : '<span class="badge green">正常</span>';
              return `<tr class="${hasWarn ? 'row-warn' : ''}">
                <td class="mono">${esc(it.id ?? '—')}</td>
                <td>${esc(it.label)}</td>
                <td><span class="code-pill">${esc(it.role || '未配置')}</span></td>
                <td class="mono">${esc(it.show === null ? '未配置' : String(it.show))}</td>
                <td class="mono">${esc(it.mobilUrl || '—')}</td>
                <td>${statusHtml}</td>
              </tr>`;
            })
            .join('')}
        </tbody>
      </table>
    </div>
  `;
}

function renderAppInPageHtml(items: AppInPagePermissionItem[]): string {
  if (items.length === 0) return '';
  return `
    <div class="notice-box amber">
      <div style="font-weight:600;margin-bottom:4px;">App 页内权限码校验附注（uni.getStorageSync('permissions')）：</div>
      ${items
        .map(
          (it) =>
            `<div style="font-size:11.5px;margin-top:3px;"><span class="mono">${esc(it.filePath)}:${it.lineNo}</span> — <span class="code-pill">${esc(it.snippet)}</span>${
              it.codes.length > 0 ? ` → 权限码：${it.codes.map((c) => `<span class="code-pill">${esc(c)}</span>`).join(' ')}` : ''
            }</div>`,
        )
        .join('')}
    </div>
  `;
}

function renderMergedPermissionTables(r: PermissionsExtractResult): string {
  // Deduplicate for merged perspective
  const pcDedup: PcPermissionItem[] = [];
  const pcSeen = new Set<string>();
  for (const it of r.pcItems) {
    const k = `${it.level1}|${it.level2}|${it.routePath}|${it.buttonName}|${it.code}`;
    if (!pcSeen.has(k)) {
      pcSeen.add(k);
      pcDedup.push(it);
    }
  }
  const appDedup: AppGridPermissionItem[] = [];
  const appSeen = new Set<string>();
  for (const it of r.appGridItems) {
    const k = `${it.id ?? ''}|${it.label}|${it.role}|${it.mobilUrl}`;
    if (!appSeen.has(k)) {
      appSeen.add(k);
      appDedup.push(it);
    }
  }

  return `
    <article class="repo-card">
      <div class="repo-card-head">
        <div class="repo-card-title"><span class="repo-tag pc">PC</span><span>PC 端新增按钮权限五列表（${pcDedup.length} 项）</span></div>
      </div>
      ${renderPcTableHtml(pcDedup)}
    </article>
    <article class="repo-card">
      <div class="repo-card-head">
        <div class="repo-card-title"><span class="repo-tag app">App</span><span>App 端新增首页宫格 role 清单（${appDedup.length} 项）</span></div>
      </div>
      ${renderAppGridTableHtml(appDedup)}
      ${r.appInPageItems.length > 0 ? `<div style="padding:8px 10px;">${renderAppInPageHtml(r.appInPageItems)}</div>` : ''}
    </article>
  `;
}

function renderGroupedPermissionTables(r: PermissionsExtractResult): string {
  const blocks: string[] = [];
  for (const br of r.selectedPcBranches) {
    const list = r.pcItems.filter((x) => x.branch === br);
    blocks.push(`
      <article class="repo-card">
        <div class="repo-card-head">
          <div class="repo-card-title"><span class="repo-tag pc">PC</span><span class="mono">${esc(br)}</span><span>（${list.length} 项）</span></div>
        </div>
        ${renderPcTableHtml(list)}
      </article>
    `);
  }
  for (const br of r.selectedAppBranches) {
    const gList = r.appGridItems.filter((x) => x.branch === br);
    const pList = r.appInPageItems.filter((x) => x.branch === br);
    blocks.push(`
      <article class="repo-card">
        <div class="repo-card-head">
          <div class="repo-card-title"><span class="repo-tag app">App</span><span class="mono">${esc(br)}</span><span>（宫格 ${gList.length} 项）</span></div>
        </div>
        ${renderAppGridTableHtml(gList)}
        ${pList.length > 0 ? `<div style="padding:8px 10px;">${renderAppInPageHtml(pList)}</div>` : ''}
      </article>
    `);
  }
  return blocks.length > 0 ? blocks.join('') : '<div class="empty-state">未选择任何分支</div>';
}

async function runExtractPermissions(): Promise<void> {
  const pcBranches = [...state.permPcSelected];
  const appBranches = [...state.permAppSelected];
  if (pcBranches.length === 0 && appBranches.length === 0) {
    showToast('请至少勾选 1 个 PC 或 App 分支', true);
    return;
  }
  state.isExtractingPerms = true;
  renderPermissionsTab();
  try {
    const res = await bridge.callServerTool('app_extract_permissions', {
      pcBranches,
      appBranches,
    });
    if (res.isError) {
      showToast(res.content?.map((c) => c.text).join('\n') || '提取失败', true);
      return;
    }
    state.permResult = res.structuredContent as unknown as PermissionsExtractResult;
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
  } finally {
    state.isExtractingPerms = false;
    renderPermissionsTab();
  }
}

async function copyExport(kind: 'md' | 'plain'): Promise<void> {
  if (!state.permResult) {
    showToast('请先提取配权清单后再复制', true);
    return;
  }
  const text =
    kind === 'md'
      ? state.permPerspective === 'merged'
        ? state.permResult.markdownMerged
        : state.permResult.markdownByBranch
      : state.permPerspective === 'merged'
        ? state.permResult.plainTextMerged
        : state.permResult.plainTextByBranch;

  try {
    const res = await bridge.callServerTool('app_copy_text', { text });
    if (!res.isError) {
      showToast(kind === 'md' ? '已复制 Markdown 配权表格到剪贴板' : '已复制纯文本配权清单到剪贴板');
      return;
    }
  } catch {
    // fallback
  }
  try {
    await navigator.clipboard.writeText(text);
    showToast(kind === 'md' ? '已复制 Markdown 配权表格' : '已复制纯文本配权清单');
  } catch {
    showToast('复制到剪贴板失败', true);
  }
}

function openSettingsModal(): void {
  const cfg = state.config;
  if (!cfg) return;
  openModal(`
    <div class="modal-head">
      <span>Wave Ops 双仓配置（持久化到 PLUGIN_DATA）</span>
      <button type="button" class="btn xs ghost" id="cfgCloseTop">✕</button>
    </div>
    <div class="modal-body">
      <div class="form-field">
        <label>PC 端仓库路径 (shpms-eplat-web)</label>
        <div class="form-input-row">
          <input id="cfgPcPath" class="form-input mono" value="${esc(cfg.pc.path)}" />
          <button type="button" class="btn sm" id="cfgPickPc">选择目录</button>
        </div>
      </div>
      <div class="form-field">
        <label>PC 端质检脚本 (scan.mjs)</label>
        <input id="cfgPcScan" class="form-input mono" value="${esc(cfg.pc.scanScript)}" />
      </div>
      <div class="form-field">
        <label>App 端仓库路径 (shpms-app)</label>
        <div class="form-input-row">
          <input id="cfgAppPath" class="form-input mono" value="${esc(cfg.app.path)}" />
          <button type="button" class="btn sm" id="cfgPickApp">选择目录</button>
        </div>
      </div>
      <div class="form-field">
        <label>App 端质检脚本 (scan.mjs)</label>
        <input id="cfgAppScan" class="form-input mono" value="${esc(cfg.app.scanScript)}" />
      </div>
      <div class="form-field">
        <label>默认作者快捷筛选</label>
        <input id="cfgAuthor" class="form-input mono" value="${esc(cfg.defaultAuthor)}" />
      </div>
    </div>
    <div class="modal-foot">
      <button type="button" class="btn sm amber" id="cfgReset">恢复默认</button>
      <div style="flex:1;"></div>
      <button type="button" class="btn sm" id="cfgCancel">取消</button>
      <button type="button" class="btn sm primary" id="cfgSave">保存并刷新</button>
    </div>
  `);

  $('cfgCloseTop').addEventListener('click', closeModal);
  $('cfgCancel').addEventListener('click', closeModal);
  $('cfgPickPc').addEventListener('click', async () => {
    const res = await bridge.callServerTool('app_pick_folder', { promptText: '选择 shpms-eplat-web 仓库目录' });
    const picked = (res.structuredContent as { picked?: string | null } | undefined)?.picked;
    if (picked) ($('cfgPcPath') as HTMLInputElement).value = picked;
  });
  $('cfgPickApp').addEventListener('click', async () => {
    const res = await bridge.callServerTool('app_pick_folder', { promptText: '选择 shpms-app 仓库目录' });
    const picked = (res.structuredContent as { picked?: string | null } | undefined)?.picked;
    if (picked) ($('cfgAppPath') as HTMLInputElement).value = picked;
  });
  $('cfgReset').addEventListener('click', async () => {
    const res = await bridge.callServerTool('app_reset_config', {});
    const next = (res.structuredContent as { config?: OpsConfig } | undefined)?.config;
    if (next) state.config = next;
    closeModal();
    showToast('已恢复默认双仓配置');
    await refreshMatrix(false);
  });
  $('cfgSave').addEventListener('click', async () => {
    const res = await bridge.callServerTool('app_save_config', {
      pcPath: ($('cfgPcPath') as HTMLInputElement).value,
      pcScanScript: ($('cfgPcScan') as HTMLInputElement).value,
      appPath: ($('cfgAppPath') as HTMLInputElement).value,
      appScanScript: ($('cfgAppScan') as HTMLInputElement).value,
      defaultAuthor: ($('cfgAuthor') as HTMLInputElement).value,
    });
    const next = (res.structuredContent as { config?: OpsConfig } | undefined)?.config;
    if (next) state.config = next;
    closeModal();
    showToast('配置已保存');
    await refreshMatrix(false);
  });
}

async function refreshMatrix(fetch: boolean): Promise<void> {
  if (fetch) {
    state.isSyncing = true;
    $('syncIcon').classList.add('spin');
    $('btnSyncText').textContent = '同步中…';
    ($('btnSyncRemotes') as HTMLButtonElement).disabled = true;
  } else {
    state.isLoadingMatrix = true;
  }

  try {
    const res = await bridge.callServerTool('app_get_matrix', {
      days: state.days,
      fetch,
    });
    if (res.isError) {
      showToast(res.content?.map((c) => c.text).join('\n') || '刷新失败', true);
      return;
    }
    const sc = res.structuredContent as { config?: OpsConfig; matrix?: BranchMatrixResult } | undefined;
    if (sc?.config) state.config = sc.config;
    if (sc?.matrix) state.matrix = sc.matrix;
    if (fetch) showToast('已完成 PC + App 双仓远端同步（已绕过本地代理）');
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), true);
  } finally {
    state.isSyncing = false;
    state.isLoadingMatrix = false;
    $('syncIcon').classList.remove('spin');
    $('btnSyncText').textContent = '同步远端';
    ($('btnSyncRemotes') as HTMLButtonElement).disabled = false;
    renderBranchesView();
    if (state.activeTab === 'permissions') renderPermissionsTab();
  }
}

function handleToolResult(result: ToolCallResult): void {
  const sc = result.structuredContent as
    | {
        config?: OpsConfig;
        matrix?: BranchMatrixResult;
        initialTab?: 'branches' | 'permissions';
        days?: number;
        presetFilter?: StatusFilter;
      }
    | undefined;
  if (!sc) return;
  if (sc.config) state.config = sc.config;
  if (typeof sc.days === 'number') state.days = sc.days;
  if (sc.presetFilter) state.statusFilter = sc.presetFilter;
  if (sc.matrix) state.matrix = sc.matrix;
  if (sc.initialTab === 'permissions' || sc.initialTab === 'branches') {
    switchTab(sc.initialTab);
  } else {
    renderBranchesView();
  }
}

function bindStaticEvents(): void {
  $('tabBtnBranches').addEventListener('click', () => switchTab('branches'));
  $('tabBtnPermissions').addEventListener('click', () => switchTab('permissions'));

  $('btnSyncRemotes').addEventListener('click', () => void refreshMatrix(true));
  $('btnOpenSettings').addEventListener('click', openSettingsModal);

  document.querySelectorAll<HTMLButtonElement>('#daysSegGroup .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const nextDays = Number(btn.dataset.days ?? '7');
      if (nextDays === state.days) return;
      state.days = nextDays;
      void refreshMatrix(false);
    });
  });

  document.querySelectorAll<HTMLButtonElement>('#repoViewSegGroup .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.repoView = (btn.dataset.view as RepoViewMode) || 'both';
      renderBranchesView();
    });
  });

  document.querySelectorAll<HTMLButtonElement>('#statusFilterGroup .filter-chip').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.statusFilter = (btn.dataset.filter as StatusFilter) || 'all';
      renderBranchesView();
    });
  });

  $('branchSearchInput').addEventListener('input', (e) => {
    state.searchQuery = (e.target as HTMLInputElement).value;
    renderBranchesView();
  });

  $('btnClearSelection').addEventListener('click', () => {
    state.selectedBranches.clear();
    state.selectedRepo = null;
    renderBranchesView();
  });

  $('chkAutoPush').addEventListener('change', (e) => {
    state.autoPush = (e.target as HTMLInputElement).checked;
  });

  $('btnMergeMaster').addEventListener('click', () => showMergeConfirmModal('master'));
  $('btnMergeBase').addEventListener('click', () => showMergeConfirmModal('base'));

  // Tab 2 events
  $('btnTogglePermPicker').addEventListener('click', () => {
    state.permPickerExpanded = !state.permPickerExpanded;
    renderPermissionsTab();
  });

  $('btnQuickPermUnmerged').addEventListener('click', () => {
    if (!state.matrix) return;
    state.permPcSelected = new Set(
      state.matrix.pc.branches
        .filter((b) => b.mergedBase === 'unmerged' && b.permSummary.hasChanges)
        .map((b) => b.name),
    );
    state.permAppSelected = new Set(
      state.matrix.app.branches
        .filter((b) => b.mergedBase === 'unmerged' && b.permSummary.hasChanges)
        .map((b) => b.name),
    );
    renderPermissionsTab();
    void runExtractPermissions();
  });

  $('btnQuickPermMasterOnly').addEventListener('click', () => {
    if (!state.matrix) return;
    state.permPcSelected = new Set(
      state.matrix.pc.branches
        .filter((b) => b.mergedMaster !== 'unmerged' && b.mergedBase === 'unmerged')
        .map((b) => b.name),
    );
    state.permAppSelected = new Set(
      state.matrix.app.branches
        .filter((b) => b.mergedMaster !== 'unmerged' && b.mergedBase === 'unmerged')
        .map((b) => b.name),
    );
    renderPermissionsTab();
    void runExtractPermissions();
  });

  $('btnPermClear').addEventListener('click', () => {
    state.permPcSelected.clear();
    state.permAppSelected.clear();
    state.permResult = null;
    renderPermissionsTab();
  });

  $('btnPermExtract').addEventListener('click', () => void runExtractPermissions());

  document.querySelectorAll<HTMLButtonElement>('#permPerspectiveGroup .seg-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.permPerspective = (btn.dataset.mode as PermPerspective) || 'merged';
      renderPermissionsTab();
    });
  });

  $('btnCopyMd').addEventListener('click', () => void copyExport('md'));
  $('btnCopyPlain').addEventListener('click', () => void copyExport('plain'));
}

async function init(): Promise<void> {
  bindStaticEvents();

  let receivedInitialResult = false;
  bridge.setOnToolResult((res) => {
    receivedInitialResult = true;
    handleToolResult(res);
  });
  bridge.setOnHostContextChanged((ctx) => {
    applyThemeContext(ctx);
  });

  await bridge.connect();
  applyThemeContext(bridge.getHostContext());

  // Fallback self-fetch if opened from sidebar/aux_pane or host didn't push toolResult immediately
  window.setTimeout(() => {
    if (!receivedInitialResult && !state.matrix && !state.isLoadingMatrix) {
      void refreshMatrix(false);
    }
  }, 180);
}

void init();
