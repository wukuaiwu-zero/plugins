import * as vscode from 'vscode';
import { UniAppProject, detectUniAppProjects, formatModeLabel } from './detector';
import { UniAppRunner } from './runner';
import { GitQuickService, GitSummary } from './gitQuick';
import { WaveSidebarProvider, revealInFinder } from './sidebar';

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('Wave UniApp');
  const runner = new UniAppRunner(output);
  const gitService = new GitQuickService(output);
  const sidebar = new WaveSidebarProvider(runner);

  let projects: UniAppProject[] = [];
  let activeProject: UniAppProject | undefined;
  let gitSummary: GitSummary = { isRepo: false, branch: '', changedCount: 0, ahead: 0, behind: 0 };

  // Bottom Status Bar items (high priority on the left for instant 1-click access)
  const h5StatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  const wgtStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
  const gitStatusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 98);

  const getWorkspaceDirs = (): string[] =>
    (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);

  const getGitCwd = (): string | undefined => {
    if (activeProject) {
      return activeProject.rootDir;
    }
    return getWorkspaceDirs()[0];
  };

  const renderStatusBars = (): void => {
    if (activeProject) {
      const h5 = runner.getH5State();
      if (h5.status === 'running' && h5.url) {
        const portMatch = h5.url.match(/:(\d+)/);
        const portLabel = portMatch ? `:${portMatch[1]}` : '';
        h5StatusBar.text = `$(debug-stop) H5 ${portLabel}`;
        h5StatusBar.tooltip = `H5 运行中：${h5.url}\n点击打开控制菜单（打开浏览器 / 重启 / 停止）`;
        h5StatusBar.command = 'waveUniApp.h5Menu';
        h5StatusBar.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
      } else if (h5.status === 'starting') {
        h5StatusBar.text = '$(sync~spin) H5 启动中...';
        h5StatusBar.tooltip = '点击查看编译日志或停止启动';
        h5StatusBar.command = 'waveUniApp.h5Menu';
        h5StatusBar.backgroundColor = undefined;
      } else {
        h5StatusBar.text = '$(play) H5 预览';
        h5StatusBar.tooltip = `免 HBuilderX 编译到浏览器 (${activeProject.displayName} · ${formatModeLabel(
          activeProject.mode,
        )})`;
        h5StatusBar.command = 'waveUniApp.startH5';
        h5StatusBar.backgroundColor = undefined;
      }
      h5StatusBar.show();

      if (runner.isWgtBuilding()) {
        wgtStatusBar.text = '$(sync~spin) 打包 WGT...';
        wgtStatusBar.tooltip = '正在构建 App 资源并打包 .wgt';
        wgtStatusBar.command = 'waveUniApp.openOutput';
      } else {
        wgtStatusBar.text = '$(package) 打包 WGT';
        wgtStatusBar.tooltip = `一键打包 ${activeProject.manifest.appid}.wgt（免 HBuilderX）`;
        wgtStatusBar.command = 'waveUniApp.buildWgt';
      }
      wgtStatusBar.show();
    } else {
      h5StatusBar.hide();
      wgtStatusBar.hide();
    }

    if (gitSummary.isRepo) {
      const dirtyPart = gitSummary.changedCount > 0 ? ` • ${gitSummary.changedCount}` : '';
      const syncPart =
        gitSummary.ahead || gitSummary.behind
          ? ` ↑${gitSummary.ahead}↓${gitSummary.behind}`
          : '';
      gitStatusBar.text = `$(git-branch) ${gitSummary.branch}${dirtyPart}${syncPart}`;
      gitStatusBar.tooltip = 'Wave Git 快捷指令菜单（一键提交推送 / Pull / Push / 切分支 / Stash）';
      gitStatusBar.command = 'waveUniApp.gitMenu';
      gitStatusBar.show();
    } else {
      gitStatusBar.hide();
    }
  };

  const refreshAll = async (): Promise<void> => {
    projects = detectUniAppProjects(getWorkspaceDirs());
    if (activeProject) {
      activeProject = projects.find((p) => p.rootDir === activeProject!.rootDir) || projects[0];
    } else {
      activeProject = projects[0];
    }

    const gitCwd = getGitCwd();
    gitSummary = gitCwd
      ? await gitService.getSummary(gitCwd)
      : { isRepo: false, branch: '', changedCount: 0, ahead: 0, behind: 0 };

    sidebar.update(projects, activeProject, gitSummary);
    renderStatusBars();
  };

  const ensureActiveProject = async (): Promise<UniAppProject | undefined> => {
    if (!activeProject) {
      await refreshAll();
    }
    if (!activeProject) {
      vscode.window.showWarningMessage(
        '当前工作区未检测到 uni-app 项目（需要包含 manifest.json 或 pages.json）。',
      );
      return undefined;
    }
    return activeProject;
  };

  const selectProject = async (): Promise<void> => {
    await refreshAll();
    if (projects.length <= 1) {
      return;
    }
    const picked = await vscode.window.showQuickPick(
      projects.map((p) => ({
        label: p.displayName,
        description: `${p.manifest.appid} · ${formatModeLabel(p.mode)}`,
        detail: p.rootDir,
        project: p,
      })),
      { title: '选择当前要操作的 uni-app 项目' },
    );
    if (picked) {
      activeProject = picked.project;
      await refreshAll();
    }
  };

  // Register TreeView
  const treeView = vscode.window.createTreeView('waveUniApp.actionsView', {
    treeDataProvider: sidebar,
    showCollapseAll: false,
  });

  // Register Commands
  const disposables: vscode.Disposable[] = [
    output,
    runner,
    gitService,
    h5StatusBar,
    wgtStatusBar,
    gitStatusBar,
    treeView,

    runner.onStateChange(() => {
      sidebar.refresh();
      renderStatusBars();
    }),

    gitService.onChanged(() => {
      void refreshAll();
    }),

    vscode.workspace.onDidSaveTextDocument(() => {
      void refreshAll();
    }),

    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      void refreshAll();
    }),

    vscode.window.onDidChangeWindowState((state) => {
      if (state.focused) {
        void refreshAll();
      }
    }),

    vscode.commands.registerCommand('waveUniApp.refreshProject', async () => {
      await refreshAll();
      vscode.window.setStatusBarMessage('Wave UniApp: 已刷新项目与 Git 状态', 2500);
    }),

    vscode.commands.registerCommand('waveUniApp.selectProject', selectProject),

    vscode.commands.registerCommand('waveUniApp.openOutput', () => {
      output.show(true);
    }),

    vscode.commands.registerCommand('waveUniApp.revealFile', (filePath: string) => {
      if (filePath) {
        revealInFinder(filePath);
      }
    }),

    vscode.commands.registerCommand('waveUniApp.startH5', async () => {
      const project = await ensureActiveProject();
      if (project) {
        await runner.startH5(project);
      }
    }),

    vscode.commands.registerCommand('waveUniApp.stopH5', () => {
      runner.stopH5();
    }),

    vscode.commands.registerCommand('waveUniApp.openH5Browser', () => {
      const url = runner.getH5State().url;
      if (url) {
        void vscode.env.openExternal(vscode.Uri.parse(url));
      } else {
        vscode.window.showInformationMessage('H5 预览服务尚未就绪。');
      }
    }),

    vscode.commands.registerCommand('waveUniApp.h5Menu', async () => {
      const h5 = runner.getH5State();
      const items: Array<vscode.QuickPickItem & { action: string }> = [];
      if (h5.url) {
        items.push({ label: '$(globe) 在浏览器中打开 H5', description: h5.url, action: 'open' });
      }
      items.push(
        { label: '$(refresh) 重启 H5 预览服务', action: 'restart' },
        { label: '$(output) 查看编译输出日志', action: 'log' },
        { label: '$(debug-stop) 停止 H5 预览服务', action: 'stop' },
      );

      const picked = await vscode.window.showQuickPick(items, {
        title: `H5 预览控制 (${h5.project?.displayName || ''})`,
      });
      if (!picked) {
        return;
      }
      if (picked.action === 'open' && h5.url) {
        void vscode.env.openExternal(vscode.Uri.parse(h5.url));
      } else if (picked.action === 'restart') {
        const project = h5.project || (await ensureActiveProject());
        if (project) {
          await runner.startH5(project);
        }
      } else if (picked.action === 'log') {
        output.show(true);
      } else if (picked.action === 'stop') {
        runner.stopH5();
      }
    }),

    vscode.commands.registerCommand('waveUniApp.buildWgt', async () => {
      const project = await ensureActiveProject();
      if (project) {
        await runner.buildWgt(project);
      }
    }),

    vscode.commands.registerCommand('waveUniApp.gitMenu', async () => {
      const cwd = getGitCwd();
      if (!cwd) {
        vscode.window.showWarningMessage('请先打开一个工作区目录。');
        return;
      }
      await gitService.showMenu(cwd);
    }),

    vscode.commands.registerCommand('waveUniApp.gitQuickCommitPush', async () => {
      const cwd = getGitCwd();
      if (cwd) {
        await gitService.quickCommitAndPush(cwd, true);
      }
    }),

    vscode.commands.registerCommand('waveUniApp.gitPull', async () => {
      const cwd = getGitCwd();
      if (cwd) {
        await gitService.pull(cwd);
      }
    }),

    vscode.commands.registerCommand('waveUniApp.gitPush', async () => {
      const cwd = getGitCwd();
      if (cwd) {
        await gitService.push(cwd);
      }
    }),

    vscode.commands.registerCommand('waveUniApp.gitSwitchBranch', async () => {
      const cwd = getGitCwd();
      if (cwd) {
        await gitService.switchOrCreateBranch(cwd);
      }
    }),
  ];

  context.subscriptions.push(...disposables);
  void refreshAll();
}

export function deactivate(): void {
  // Child processes are cleaned up by UniAppRunner.dispose()
}
