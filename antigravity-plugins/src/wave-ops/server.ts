import * as fs from 'fs';
import * as path from 'path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  copyTextToSystemClipboard,
  parseArgValue,
  pickFolder,
} from '../shared/workspace';
import { loadOpsConfig, resetOpsConfig, saveOpsConfig } from './config';
import {
  buildDualBranchMatrix,
  executeBatchMerge,
  extractDualPermissions,
  fetchBothRemotes,
} from './gitOps';
import { BranchMatrixRow, RepoMatrixSection } from './types';

const APP_URI = 'ui://wave-ops/app.html';
const UI_HTML_PATH = parseArgValue('--ui_html=') || path.resolve(__dirname, '..', 'ui', 'app.html');

let shuttingDown = false;
function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  process.exit(code);
}

process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));
process.on('SIGHUP', () => shutdown(0));
process.stdin.on('close', () => shutdown(0));
process.stdin.on('end', () => shutdown(0));

function formatErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function filterSection(
  section: RepoMatrixSection,
  opts: { author?: string; onlyUnmergedToBase?: boolean },
): RepoMatrixSection {
  const authorFilter = opts.author?.trim().toLowerCase();
  const filtered = section.branches.filter((b) => {
    if (opts.onlyUnmergedToBase && b.mergedBase !== 'unmerged') return false;
    if (authorFilter && !b.author.toLowerCase().includes(authorFilter) && !b.name.toLowerCase().includes(authorFilter)) {
      return false;
    }
    return true;
  });
  return {
    ...section,
    filteredCount: filtered.length,
    branches: filtered,
  };
}

function formatMergeFlagText(flag: BranchMatrixRow['mergedMaster']): string {
  if (flag === 'remote') return '已合(远端)';
  if (flag === 'local-only') return '已合(仅本地)';
  return '未合';
}

function formatPushStatusText(row: BranchMatrixRow): string {
  switch (row.pushStatus) {
    case 'synced':
      return '已推送';
    case 'local-only':
      return '仅本地';
    case 'ahead':
      return `本地领先 ${row.ahead}`;
    case 'behind':
      return `落后远端 ${row.behind}`;
    case 'diverged':
      return `领先 ${row.ahead} / 落后 ${row.behind}`;
    case 'remote-only':
      return '仅远端';
  }
}

function formatMatrixMarkdownSummary(
  pc: RepoMatrixSection,
  app: RepoMatrixSection,
  days: number,
): string {
  const windowLabel = days > 0 ? `近 ${days} 天` : '全部历史';
  const renderSection = (sec: RepoMatrixSection) => {
    const head = `### ${sec.label}（当前分支 \`${sec.currentBranch}\`${sec.isDirty ? `，工作区有 ${sec.dirtyFiles.length} 处未提交` : '，工作区干净'}，命中 ${sec.branches.length} / 总计 ${sec.totalBranches} 条）`;
    if (!sec.exists) return `${head}\n> ⚠️ ${sec.error || '仓库不可用'}`;
    if (sec.branches.length === 0) return `${head}\n（当前筛选条件下无分支）`;
    const rows = sec.branches.slice(0, 60).map((b) => {
      const perm = b.permSummary.hasChanges ? b.permSummary.label : '—';
      const subj = (b.subject || '—').replace(/\|/g, '\\|').slice(0, 48);
      return `| \`${b.name}\` | ${b.author} | ${b.relativeDate} | ${formatPushStatusText(b)} | ${formatMergeFlagText(b.mergedMaster)} | ${formatMergeFlagText(b.mergedBase)} | ${perm} | ${subj} |`;
    });
    const extra = sec.branches.length > 60 ? `\n> 仅展示前 60 条，共 ${sec.branches.length} 条。` : '';
    return [
      head,
      '',
      '| 分支 | 作者 | 最近提交 | 推送状态 | master(测试) | base(正式) | 权限变更 | 最近业务摘要 |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |',
      ...rows,
      extra,
    ]
      .filter(Boolean)
      .join('\n');
  };

  return [
    `## SHPMS 双仓分支状态矩阵（时间窗口：${windowLabel}）`,
    '',
    renderSection(pc),
    '',
    renderSection(app),
  ].join('\n');
}

const server = new McpServer(
  { name: 'wave-ops', version: '1.0.0' },
  { capabilities: { resources: {}, tools: {} } },
);

server.registerResource(
  'Wave Ops 面板',
  APP_URI,
  {
    description: 'SHPMS 双仓发版台账与配权清单面板（shpms-eplat-web + shpms-app）',
    mimeType: 'text/html;profile=mcp-app',
    _meta: { ui: { prefersBorder: false } },
  },
  async () => {
    const html = fs.readFileSync(UI_HTML_PATH, 'utf8');
    return {
      contents: [{ uri: APP_URI, mimeType: 'text/html;profile=mcp-app', text: html }],
    };
  },
);

const PANE_META = {
  ui: { resourceUri: APP_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'Wave Ops' },
      { type: 'global', title: 'Wave Ops' },
    ],
  },
};
const APP_ONLY_META = { ui: { visibility: ['app'] } };

server.registerTool(
  'open_ops_panel',
  {
    title: 'Wave Ops',
    description:
      '打开 Wave Ops SHPMS 双仓发版台账与配权清单面板（支持 PC 与 App 双仓分支矩阵、安全单向批量合入、scan.mjs 质检门禁以及 v-has / 宫格 role 配权清单提取）。',
    inputSchema: {
      initialTab: z.enum(['branches', 'permissions']).optional().describe('可选：初始页签（branches | permissions）'),
      days: z.number().int().min(0).optional().describe('可选：时间窗口天数（默认 7，0 表示全部）'),
      presetFilter: z
        .enum(['all', 'master_only', 'unmerged_master', 'unmerged_base', 'unpushed', 'has_perm'])
        .optional()
        .describe('可选：预设状态筛选'),
    },
    _meta: PANE_META,
  },
  async ({ initialTab, days, presetFilter }) => {
    const config = loadOpsConfig();
    const effectiveDays = days !== undefined ? days : 7;
    const matrix = await buildDualBranchMatrix({ days: effectiveDays, fetch: false, config });
    const summary = `已打开 Wave Ops：PC(${matrix.pc.branches.length} 条分支) / App(${matrix.app.branches.length} 条分支)，时间窗口：${effectiveDays > 0 ? `近 ${effectiveDays} 天` : '全部'}。`;
    return {
      content: [{ type: 'text', text: summary }],
      structuredContent: {
        config,
        matrix,
        initialTab: initialTab || 'branches',
        days: effectiveDays,
        presetFilter: presetFilter || 'all',
      },
    };
  },
);

server.registerTool(
  'get_shpms_branch_matrix',
  {
    title: '获取 SHPMS 双仓分支状态矩阵',
    description:
      '只读返回 shpms-eplat-web（PC）与 shpms-app（App）双仓分支状态矩阵，包括推送状态、master/base 合入状态及未合 base 分支的权限变更摘要。',
    inputSchema: {
      days: z.number().int().min(0).optional().describe('时间窗口天数，默认 7；传 0 表示全部'),
      fetch: z.boolean().optional().describe('是否先执行绕代理 git fetch origin --prune，默认 false'),
      author: z.string().optional().describe('可选：按作者或分支关键词过滤（如 whw）'),
      onlyUnmergedToBase: z.boolean().optional().describe('可选：仅返回尚未合入 base（正式）的分支'),
    },
  },
  async ({ days, fetch, author, onlyUnmergedToBase }) => {
    try {
      const effectiveDays = days !== undefined ? days : 7;
      const rawMatrix = await buildDualBranchMatrix({
        days: effectiveDays,
        fetch: Boolean(fetch),
      });
      const pc = filterSection(rawMatrix.pc, { author, onlyUnmergedToBase });
      const app = filterSection(rawMatrix.app, { author, onlyUnmergedToBase });
      const filteredMatrix = {
        ...rawMatrix,
        pc,
        app,
      };
      const text = formatMatrixMarkdownSummary(pc, app, effectiveDays);
      return {
        content: [{ type: 'text', text }],
        structuredContent: filteredMatrix as unknown as Record<string, unknown>,
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: formatErrorMessage(err) }],
      };
    }
  },
);

server.registerTool(
  'extract_shpms_permissions',
  {
    title: '提取 SHPMS 发版配权清单',
    description:
      '只读提取指定分支（默认全部未合 base 分支）的 PC 端 v-has 按钮权限五列表与 App 端首页宫格 role 及页内权限校验清单，返回结构化 JSON 与可直接复制的 Markdown 表格。',
    inputSchema: {
      pcBranches: z.array(z.string()).optional().describe('可选：指定要提取的 PC 分支列表'),
      appBranches: z.array(z.string()).optional().describe('可选：指定要提取的 App 分支列表'),
      onlyUnmergedToBase: z.boolean().optional().describe('未传分支列表时是否仅提取未合入 base 的分支，默认 true'),
      groupByBranch: z.boolean().optional().describe('返回的 Markdown 文本是否按分支分组，默认 false（合并总表）'),
    },
  },
  async ({ pcBranches, appBranches, onlyUnmergedToBase, groupByBranch }) => {
    try {
      const result = await extractDualPermissions({
        pcBranches,
        appBranches,
        onlyUnmergedToBase,
      });
      const text = groupByBranch ? result.markdownByBranch : result.markdownMerged;
      return {
        content: [{ type: 'text', text }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: formatErrorMessage(err) }],
      };
    }
  },
);

// =========================================================================
// App-Only Internal Tools (UI Panel <-> Server)
// =========================================================================

server.registerTool(
  'app_get_matrix',
  {
    title: '刷新双仓分支台账',
    inputSchema: {
      days: z.number().int().min(0).optional(),
      fetch: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ days, fetch }) => {
    try {
      const config = loadOpsConfig();
      const matrix = await buildDualBranchMatrix({
        days: days !== undefined ? days : 7,
        fetch: Boolean(fetch),
        config,
      });
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: { config, matrix } as unknown as Record<string, unknown>,
      };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: formatErrorMessage(err) }] };
    }
  },
);

server.registerTool(
  'app_fetch_remotes',
  {
    title: '同步双仓远端分支',
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => {
    try {
      const res = await fetchBothRemotes();
      return {
        content: [{ type: 'text', text: 'fetched' }],
        structuredContent: res as unknown as Record<string, unknown>,
      };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: formatErrorMessage(err) }] };
    }
  },
);

server.registerTool(
  'app_batch_merge',
  {
    title: '批量单向合入并执行质检门禁',
    inputSchema: {
      repoKey: z.enum(['pc', 'app']),
      branches: z.array(z.string()).min(1),
      targetBranch: z.enum(['master', 'base']),
      autoPush: z.boolean().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ repoKey, branches, targetBranch, autoPush }) => {
    try {
      const result = await executeBatchMerge({
        repoKey,
        branches,
        targetBranch,
        autoPush: Boolean(autoPush),
      });
      return {
        content: [{ type: 'text', text: result.abortedReason || 'done' }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: formatErrorMessage(err) }] };
    }
  },
);

server.registerTool(
  'app_extract_permissions',
  {
    title: '提取选定分支配权清单',
    inputSchema: {
      pcBranches: z.array(z.string()).optional(),
      appBranches: z.array(z.string()).optional(),
    },
    _meta: APP_ONLY_META,
  },
  async ({ pcBranches, appBranches }) => {
    try {
      const result = await extractDualPermissions({
        pcBranches: pcBranches || [],
        appBranches: appBranches || [],
      });
      return {
        content: [{ type: 'text', text: 'ok' }],
        structuredContent: result as unknown as Record<string, unknown>,
      };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: formatErrorMessage(err) }] };
    }
  },
);

server.registerTool(
  'app_get_config',
  {
    title: '获取双仓配置',
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => {
    const config = loadOpsConfig();
    return {
      content: [{ type: 'text', text: 'ok' }],
      structuredContent: { config } as unknown as Record<string, unknown>,
    };
  },
);

server.registerTool(
  'app_save_config',
  {
    title: '保存双仓配置',
    inputSchema: {
      pcPath: z.string().optional(),
      pcScanScript: z.string().optional(),
      appPath: z.string().optional(),
      appScanScript: z.string().optional(),
      defaultAuthor: z.string().optional(),
    },
    _meta: APP_ONLY_META,
  },
  async (patch) => {
    try {
      const config = saveOpsConfig(patch);
      return {
        content: [{ type: 'text', text: 'saved' }],
        structuredContent: { config } as unknown as Record<string, unknown>,
      };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: formatErrorMessage(err) }] };
    }
  },
);

server.registerTool(
  'app_reset_config',
  {
    title: '恢复默认双仓配置',
    inputSchema: {},
    _meta: APP_ONLY_META,
  },
  async () => {
    const config = resetOpsConfig();
    return {
      content: [{ type: 'text', text: 'reset' }],
      structuredContent: { config } as unknown as Record<string, unknown>,
    };
  },
);

server.registerTool(
  'app_pick_folder',
  {
    title: '打开系统目录选择器',
    inputSchema: { promptText: z.string().optional() },
    _meta: APP_ONLY_META,
  },
  async ({ promptText }) => {
    const picked = await pickFolder(promptText || '选择 SHPMS 仓库目录');
    return {
      content: [{ type: 'text', text: picked || '' }],
      structuredContent: { picked: picked || null },
    };
  },
);

server.registerTool(
  'app_copy_text',
  {
    title: '复制文本到系统剪贴板',
    inputSchema: { text: z.string() },
    _meta: APP_ONLY_META,
  },
  async ({ text }) => {
    try {
      await copyTextToSystemClipboard(text);
      return { content: [{ type: 'text', text: 'copied' }], structuredContent: { ok: true } };
    } catch (err) {
      return { isError: true, content: [{ type: 'text', text: formatErrorMessage(err) }] };
    }
  },
);

async function main() {
  const transport = new StdioServerTransport();
  transport.onclose = () => shutdown(0);
  await server.connect(transport);
}

main().catch((err) => {
  console.error('[wave-ops] fatal:', err);
  process.exit(1);
});
