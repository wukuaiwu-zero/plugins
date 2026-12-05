import * as vscode from 'vscode';
import * as path from 'path';
import { execFile } from 'child_process';
import { UniAppProject, formatModeLabel } from './detector';
import { UniAppRunner, formatBytes } from './runner';
import { GitSummary } from './gitQuick';

interface ActionNode {
  kind: 'group' | 'item';
  id: string;
  label: string;
  description?: string;
  tooltip?: string;
  icon?: string;
  command?: vscode.Command;
  children?: ActionNode[];
}

export class WaveSidebarProvider implements vscode.TreeDataProvider<ActionNode> {
  private readonly onDidChangeTreeDataEmitter = new vscode.EventEmitter<void>();
  public readonly onDidChangeTreeData = this.onDidChangeTreeDataEmitter.event;

  private projects: UniAppProject[] = [];
  private activeProject: UniAppProject | undefined;
  private gitSummary: GitSummary = { isRepo: false, branch: '', changedCount: 0, ahead: 0, behind: 0 };

  constructor(private readonly runner: UniAppRunner) {}

  public update(projects: UniAppProject[], activeProject: UniAppProject | undefined, gitSummary: GitSummary): void {
    this.projects = projects;
    this.activeProject = activeProject;
    this.gitSummary = gitSummary;
    this.onDidChangeTreeDataEmitter.fire();
  }

  public refresh(): void {
    this.onDidChangeTreeDataEmitter.fire();
  }

  public getTreeItem(element: ActionNode): vscode.TreeItem {
    const collapsible =
      element.kind === 'group'
        ? vscode.TreeItemCollapsibleState.Expanded
        : vscode.TreeItemCollapsibleState.None;
    const item = new vscode.TreeItem(element.label, collapsible);
    item.description = element.description;
    item.tooltip = element.tooltip || element.description || element.label;
    if (element.icon) {
      item.iconPath = new vscode.ThemeIcon(element.icon);
    }
    if (element.command) {
      item.command = element.command;
    }
    return item;
  }

  public getChildren(element?: ActionNode): ActionNode[] {
    if (element) {
      return element.children || [];
    }

    const groups: ActionNode[] = [];
    const h5 = this.runner.getH5State();
    const wgtBusy = this.runner.isWgtBuilding();

    // 1. UniApp Project & Build Group
    const uniChildren: ActionNode[] = [];
    if (this.activeProject) {
      const p = this.activeProject;
      uniChildren.push({
        kind: 'item',
        id: 'project-info',
        label: p.displayName,
        description: `${p.manifest.appid} · v${p.manifest.versionName}`,
        tooltip: `${p.rootDir}\n模式：${formatModeLabel(p.mode)}`,
        icon: 'project',
        command:
          this.projects.length > 1
            ? { command: 'waveUniApp.selectProject', title: '切换 uni-app 项目' }
            : undefined,
      });
      uniChildren.push({
        kind: 'item',
        id: 'project-mode',
        label: '编译模式',
        description: formatModeLabel(p.mode),
        icon: 'tools',
      });

      if (h5.status === 'running' && h5.url) {
        uniChildren.push({
          kind: 'item',
          id: 'h5-open',
          label: '打开 H5 浏览器预览',
          description: h5.url,
          icon: 'globe',
          command: { command: 'waveUniApp.openH5Browser', title: '打开 H5 浏览器预览' },
        });
        uniChildren.push({
          kind: 'item',
          id: 'h5-stop',
          label: '停止 H5 预览服务',
          icon: 'debug-stop',
          command: { command: 'waveUniApp.stopH5', title: '停止 H5 预览服务' },
        });
      } else if (h5.status === 'starting') {
        uniChildren.push({
          kind: 'item',
          id: 'h5-starting',
          label: 'H5 正在编译启动...',
          icon: 'sync~spin',
          command: { command: 'waveUniApp.openOutput', title: '查看日志' },
        });
        uniChildren.push({
          kind: 'item',
          id: 'h5-stop-starting',
          label: '取消启动',
          icon: 'debug-stop',
          command: { command: 'waveUniApp.stopH5', title: '停止 H5 预览服务' },
        });
      } else {
        uniChildren.push({
          kind: 'item',
          id: 'h5-start',
          label: '编译并打开 H5 浏览器',
          description: '免 HBuilderX',
          icon: 'play',
          command: { command: 'waveUniApp.startH5', title: '编译并打开 H5 浏览器' },
        });
      }

      uniChildren.push({
        kind: 'item',
        id: 'build-wgt',
        label: wgtBusy ? '正在打包 WGT...' : '一键打包 WGT 资源包',
        description: wgtBusy ? '请稍候' : `${p.manifest.appid}.wgt`,
        icon: wgtBusy ? 'sync~spin' : 'package',
        command: wgtBusy ? undefined : { command: 'waveUniApp.buildWgt', title: '打包 WGT' },
      });
    } else {
      uniChildren.push({
        kind: 'item',
        id: 'no-uni-project',
        label: '未检测到 uni-app 项目',
        description: '需含 manifest.json 或 pages.json',
        icon: 'info',
        command: { command: 'waveUniApp.refreshProject', title: '重新扫描' },
      });
    }

    groups.push({
      kind: 'group',
      id: 'group-uniapp',
      label: 'uni-app 编译与打包',
      children: uniChildren,
    });

    // 2. Recent WGT Builds
    const wgts = this.runner.getRecentWgts();
    if (wgts.length > 0) {
      groups.push({
        kind: 'group',
        id: 'group-wgts',
        label: '最近打包的 WGT',
        children: wgts.map((w, idx) => ({
          kind: 'item',
          id: `wgt-${idx}`,
          label: w.fileName,
          description: `${formatBytes(w.sizeBytes)} · 点击定位`,
          tooltip: w.filePath,
          icon: 'file-zip',
          command: {
            command: 'waveUniApp.revealFile',
            title: '在 Finder 中显示',
            arguments: [w.filePath],
          },
        })),
      });
    }

    // 3. Git Quick Commands Group
    const gitChildren: ActionNode[] = [];
    if (this.gitSummary.isRepo) {
      const g = this.gitSummary;
      const syncInfo = g.ahead || g.behind ? ` ↑${g.ahead} ↓${g.behind}` : '';
      gitChildren.push({
        kind: 'item',
        id: 'git-branch-info',
        label: `分支：${g.branch}`,
        description: `${g.changedCount} 变动${syncInfo}`,
        icon: 'git-branch',
        command: { command: 'waveUniApp.gitSwitchBranch', title: '切换/新建分支' },
      });
      gitChildren.push({
        kind: 'item',
        id: 'git-commit-push',
        label: '一键暂存 + 提交 + 推送',
        icon: 'cloud-upload',
        command: { command: 'waveUniApp.gitQuickCommitPush', title: '一键提交并推送' },
      });
      gitChildren.push({
        kind: 'item',
        id: 'git-pull',
        label: '拉取最新代码 (Pull)',
        icon: 'cloud-download',
        command: { command: 'waveUniApp.gitPull', title: '拉取代码' },
      });
      gitChildren.push({
        kind: 'item',
        id: 'git-push',
        label: '推送当前分支 (Push)',
        icon: 'repo-push',
        command: { command: 'waveUniApp.gitPush', title: '推送代码' },
      });
      gitChildren.push({
        kind: 'item',
        id: 'git-more',
        label: '更多 Git 快捷指令...',
        description: 'Stash / Log / 放弃修改',
        icon: 'ellipsis',
        command: { command: 'waveUniApp.gitMenu', title: '更多 Git 快捷指令' },
      });
    } else {
      gitChildren.push({
        kind: 'item',
        id: 'git-not-repo',
        label: '当前目录非 Git 仓库',
        icon: 'info',
      });
    }

    groups.push({
      kind: 'group',
      id: 'group-git',
      label: 'Git 快捷指令',
      children: gitChildren,
    });

    return groups;
  }
}

export function revealInFinder(filePath: string): void {
  const resolved = path.resolve(filePath);
  execFile('open', ['-R', resolved], (err) => {
    if (err) {
      vscode.window.showErrorMessage(`无法打开 Finder：${err.message}`);
    }
  });
}
