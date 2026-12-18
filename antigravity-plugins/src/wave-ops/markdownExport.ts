import {
  AppGridPermissionItem,
  AppInPagePermissionItem,
  PcPermissionItem,
  PermissionsExtractResult,
} from './types';

function mdCell(val: string): string {
  return (val || '—').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim() || '—';
}

function renderPcTableMd(items: PcPermissionItem[]): string {
  if (items.length === 0) return '（无新增 PC 端 `v-has` 权限码）';
  const lines = [
    '| 一级模块 | 二级模块 / 页面 | 路由 | 按钮名称 | v-has 权限码 |',
    '| --- | --- | --- | --- | --- |',
  ];
  for (const it of items) {
    const btn = it.unmapped && it.note ? `${it.buttonName}（未映射：${it.filePath}）` : it.buttonName;
    lines.push(
      `| ${mdCell(it.level1)} | ${mdCell(it.level2)} | ${mdCell(it.routePath)} | ${mdCell(btn)} | \`${mdCell(it.code)}\` |`,
    );
  }
  return lines.join('\n');
}

function renderAppGridTableMd(items: AppGridPermissionItem[]): string {
  if (items.length === 0) return '（无新增 App 端首页宫格 `role` 配置）';
  const lines = [
    '| ID | 菜单名称 | role 权限码 | show | 跳转路径 | 校验提示 |',
    '| --- | --- | --- | --- | --- | --- |',
  ];
  for (const it of items) {
    const idStr = it.id === null ? '—' : String(it.id);
    const showStr = it.show === null ? '未配置' : String(it.show);
    const warnStr = it.warnings.length > 0 ? `⚠️ ${it.warnings.join('；')}` : '正常';
    lines.push(
      `| ${mdCell(idStr)} | ${mdCell(it.label)} | \`${mdCell(it.role || '未配置')}\` | ${mdCell(showStr)} | ${mdCell(it.mobilUrl)} | ${mdCell(warnStr)} |`,
    );
  }
  return lines.join('\n');
}

function renderAppInPageMd(items: AppInPagePermissionItem[]): string {
  if (items.length === 0) return '';
  const lines = ['', '**App 页内权限码校验附注（`uni.getStorageSync(\'permissions\')`）**：'];
  for (const it of items) {
    const codeStr = it.codes.length > 0 ? ` -> 识别权限码：${it.codes.map((c) => `\`${c}\``).join('、')}` : '';
    lines.push(`- \`${it.filePath}:${it.lineNo}\`：\`${it.snippet}\`${codeStr}`);
  }
  return lines.join('\n');
}

function renderPcPlain(items: PcPermissionItem[]): string {
  if (items.length === 0) return '（无新增 PC 端 v-has 权限码）';
  const header = '一级模块\t二级模块 / 页面\t路由\t按钮名称\tv-has 权限码';
  const rows = items.map((it) => `${it.level1}\t${it.level2}\t${it.routePath}\t${it.buttonName}\t${it.code}`);
  return [header, ...rows].join('\n');
}

function renderAppGridPlain(items: AppGridPermissionItem[]): string {
  if (items.length === 0) return '（无新增 App 端首页宫格 role 配置）';
  const header = 'ID\t菜单名称\trole 权限码\tshow\t跳转路径\t校验提示';
  const rows = items.map((it) => {
    const warnStr = it.warnings.length > 0 ? `[告警] ${it.warnings.join('; ')}` : '正常';
    return `${it.id ?? '—'}\t${it.label}\t${it.role || '未配置'}\t${it.show ?? '未配置'}\t${it.mobilUrl}\t${warnStr}`;
  });
  return [header, ...rows].join('\n');
}

export function buildPermissionExportTexts(data: {
  selectedPcBranches: string[];
  selectedAppBranches: string[];
  pcItems: PcPermissionItem[];
  appGridItems: AppGridPermissionItem[];
  appInPageItems: AppInPagePermissionItem[];
}): Pick<
  PermissionsExtractResult,
  'markdownMerged' | 'markdownByBranch' | 'plainTextMerged' | 'plainTextByBranch'
> {
  // 1. Merged Markdown
  const dedupPc: PcPermissionItem[] = [];
  const pcSeen = new Set<string>();
  for (const it of data.pcItems) {
    const k = `${it.level1}|${it.level2}|${it.routePath}|${it.buttonName}|${it.code}`;
    if (pcSeen.has(k)) continue;
    pcSeen.add(k);
    dedupPc.push(it);
  }

  const dedupAppGrid: AppGridPermissionItem[] = [];
  const appSeen = new Set<string>();
  for (const it of data.appGridItems) {
    const k = `${it.id ?? ''}|${it.label}|${it.role}|${it.mobilUrl}`;
    if (appSeen.has(k)) continue;
    appSeen.add(k);
    dedupAppGrid.push(it);
  }

  const mdMergedParts: string[] = [];
  mdMergedParts.push(`## PC 端新增按钮权限（${dedupPc.length} 项）\n`);
  mdMergedParts.push(renderPcTableMd(dedupPc));
  mdMergedParts.push(`\n## App 端新增首页宫格权限（${dedupAppGrid.length} 项）\n`);
  mdMergedParts.push(renderAppGridTableMd(dedupAppGrid));
  const inPageAllMd = renderAppInPageMd(data.appInPageItems);
  if (inPageAllMd) mdMergedParts.push(inPageAllMd);

  // 2. By-Branch Markdown
  const mdByBranchParts: string[] = [];
  for (const br of data.selectedPcBranches) {
    const list = data.pcItems.filter((x) => x.branch === br);
    mdByBranchParts.push(`### PC / \`${br}\`（${list.length} 项）\n`);
    mdByBranchParts.push(renderPcTableMd(list));
    mdByBranchParts.push('');
  }
  for (const br of data.selectedAppBranches) {
    const gList = data.appGridItems.filter((x) => x.branch === br);
    const pList = data.appInPageItems.filter((x) => x.branch === br);
    mdByBranchParts.push(`### App / \`${br}\`（宫格 ${gList.length} 项，页内校验 ${pList.length} 处）\n`);
    mdByBranchParts.push(renderAppGridTableMd(gList));
    const pMd = renderAppInPageMd(pList);
    if (pMd) mdByBranchParts.push(pMd);
    mdByBranchParts.push('');
  }
  if (mdByBranchParts.length === 0) {
    mdByBranchParts.push('（未选择任何分支）');
  }

  // 3. Plain Text Merged
  const plainMergedParts: string[] = [
    `[PC 端新增按钮权限 (${dedupPc.length})]`,
    renderPcPlain(dedupPc),
    '',
    `[App 端新增首页宫格权限 (${dedupAppGrid.length})]`,
    renderAppGridPlain(dedupAppGrid),
  ];
  if (data.appInPageItems.length > 0) {
    plainMergedParts.push('', '[App 页内权限码校验附注]');
    for (const it of data.appInPageItems) {
      plainMergedParts.push(
        `- ${it.filePath}:${it.lineNo} | ${it.snippet}${it.codes.length ? ` | codes: ${it.codes.join(', ')}` : ''}`,
      );
    }
  }

  // 4. Plain Text By Branch
  const plainByBranchParts: string[] = [];
  for (const br of data.selectedPcBranches) {
    const list = data.pcItems.filter((x) => x.branch === br);
    plainByBranchParts.push(`=== PC / ${br} (${list.length}) ===`, renderPcPlain(list), '');
  }
  for (const br of data.selectedAppBranches) {
    const gList = data.appGridItems.filter((x) => x.branch === br);
    const pList = data.appInPageItems.filter((x) => x.branch === br);
    plainByBranchParts.push(`=== App / ${br} (宫格 ${gList.length}, 页内 ${pList.length}) ===`, renderAppGridPlain(gList));
    for (const it of pList) {
      plainByBranchParts.push(`- [页内] ${it.filePath}:${it.lineNo} | ${it.snippet}`);
    }
    plainByBranchParts.push('');
  }

  return {
    markdownMerged: mdMergedParts.join('\n'),
    markdownByBranch: mdByBranchParts.join('\n'),
    plainTextMerged: plainMergedParts.join('\n'),
    plainTextByBranch: plainByBranchParts.join('\n') || '（未选择任何分支）',
  };
}
