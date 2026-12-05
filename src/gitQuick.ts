import * as vscode from 'vscode';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile);

export interface GitSummary {
  isRepo: boolean;
  repoRoot?: string;
  branch: string;
  changedCount: number;
  ahead: number;
  behind: number;
}

export class GitQuickService {
  private readonly onChangedEmitter = new vscode.EventEmitter<void>();
  public readonly onChanged = this.onChangedEmitter.event;

  constructor(private readonly output: vscode.OutputChannel) {}

  private async runGit(cwd: string, args: string[]): Promise<{ stdout: string; stderr: string }> {
    const result = await execFileAsync('git', args, {
      cwd,
      maxBuffer: 10 * 1024 * 1024,
      env: { ...process.env, LC_ALL: 'C' },
    });
    return {
      stdout: result.stdout.trimEnd(),
      stderr: result.stderr.trimEnd(),
    };
  }

  public async getSummary(cwd: string): Promise<GitSummary> {
    try {
      const rootRes = await this.runGit(cwd, ['rev-parse', '--show-toplevel']);
      const repoRoot = rootRes.stdout.trim();
      const statusRes = await this.runGit(repoRoot, ['status', '--porcelain=v1', '--branch']);
      const lines = statusRes.stdout.split(/\r?\n/).filter(Boolean);

      let branch = 'HEAD';
      let ahead = 0;
      let behind = 0;
      let changedCount = 0;

      if (lines.length > 0 && lines[0].startsWith('## ')) {
        const header = lines[0].slice(3);
        const branchMatch = header.match(/^([^\s.]+)/);
        if (branchMatch) {
          branch = branchMatch[1];
        }
        const aheadMatch = header.match(/ahead (\d+)/);
        const behindMatch = header.match(/behind (\d+)/);
        if (aheadMatch) {
          ahead = Number(aheadMatch[1]);
        }
        if (behindMatch) {
          behind = Number(behindMatch[1]);
        }
        changedCount = lines.length - 1;
      } else {
        changedCount = lines.length;
      }

      return { isRepo: true, repoRoot, branch, changedCount, ahead, behind };
    } catch {
      return { isRepo: false, branch: '', changedCount: 0, ahead: 0, behind: 0 };
    }
  }

  private async execWithLog(cwd: string, title: string, args: string[]): Promise<string> {
    this.output.appendLine(`\n[Wave Git] ${title}: git ${args.join(' ')}`);
    try {
      const { stdout, stderr } = await this.runGit(cwd, args);
      if (stdout) {
        this.output.appendLine(stdout);
      }
      if (stderr) {
        this.output.appendLine(stderr);
      }
      this.onChangedEmitter.fire();
      return stdout || stderr;
    } catch (err) {
      const e = err as { stderr?: string; stdout?: string; message?: string };
      const detail = (e.stderr || e.stdout || e.message || String(err)).trim();
      this.output.appendLine(`[Wave Git] 失败: ${detail}`);
      this.output.show(true);
      throw new Error(detail);
    }
  }

  public async quickCommitAndPush(cwd: string, shouldPush: boolean): Promise<void> {
    const summary = await this.getSummary(cwd);
    if (!summary.isRepo || !summary.repoRoot) {
      vscode.window.showWarningMessage('当前目录不是 Git 仓库。');
      return;
    }
    if (summary.changedCount === 0) {
      vscode.window.showInformationMessage('工作区很干净，没有待提交的改动。');
      return;
    }

    const msg = await vscode.window.showInputBox({
      title: shouldPush ? '一键暂存 + 提交并推送' : '全部暂存并提交',
      prompt: `当前分支 ${summary.branch}（共 ${summary.changedCount} 处文件变动），请输入 Commit 信息`,
      placeHolder: '例如：feat: 优化首页列表与弹窗交互',
      ignoreFocusOut: true,
      validateInput: (val) => (val.trim().length === 0 ? '提交信息不能为空' : undefined),
    });
    if (!msg) {
      return;
    }

    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: shouldPush ? 'Wave Git: 正在提交并推送...' : 'Wave Git: 正在提交...',
      },
      async () => {
        try {
          await this.execWithLog(summary.repoRoot!, '暂存全部修改', ['add', '-A']);
          await this.execWithLog(summary.repoRoot!, '提交变更', ['commit', '-m', msg.trim()]);
          if (shouldPush) {
            await this.pushInternal(summary.repoRoot!, summary.branch);
            vscode.window.showInformationMessage(`已提交并推送到 ${summary.branch}`);
          } else {
            vscode.window.showInformationMessage(`已提交到 ${summary.branch}`);
          }
        } catch (err) {
          vscode.window.showErrorMessage(`Git 操作失败：${err instanceof Error ? err.message : String(err)}`);
        }
      },
    );
  }

  private async pushInternal(repoRoot: string, branch: string): Promise<void> {
    try {
      await this.execWithLog(repoRoot, '推送当前分支', ['push']);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('has no upstream branch') || msg.includes('set-upstream')) {
        await this.execWithLog(repoRoot, '首次推送并关联上游分支', ['push', '-u', 'origin', branch]);
      } else {
        throw err;
      }
    }
  }

  public async pull(cwd: string): Promise<void> {
    const summary = await this.getSummary(cwd);
    if (!summary.isRepo || !summary.repoRoot) {
      vscode.window.showWarningMessage('当前目录不是 Git 仓库。');
      return;
    }
    const useRebase = vscode.workspace.getConfiguration('waveUniApp').get<boolean>('gitPullRebase', false);
    const args = useRebase ? ['pull', '--rebase'] : ['pull'];

    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Wave Git: 正在拉取 ${summary.branch}...` },
      async () => {
        try {
          await this.execWithLog(summary.repoRoot!, '拉取远端代码', args);
          vscode.window.showInformationMessage(`已拉取 ${summary.branch} 最新代码`);
        } catch (err) {
          vscode.window.showErrorMessage(`Git Pull 失败：${err instanceof Error ? err.message : String(err)}`);
        }
      },
    );
  }

  public async push(cwd: string): Promise<void> {
    const summary = await this.getSummary(cwd);
    if (!summary.isRepo || !summary.repoRoot) {
      vscode.window.showWarningMessage('当前目录不是 Git 仓库。');
      return;
    }

    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Wave Git: 正在推送 ${summary.branch}...` },
      async () => {
        try {
          await this.pushInternal(summary.repoRoot!, summary.branch);
          vscode.window.showInformationMessage(`已推送分支 ${summary.branch}`);
        } catch (err) {
          vscode.window.showErrorMessage(`Git Push 失败：${err instanceof Error ? err.message : String(err)}`);
        }
      },
    );
  }

  public async fetch(cwd: string): Promise<void> {
    const summary = await this.getSummary(cwd);
    if (!summary.isRepo || !summary.repoRoot) {
      vscode.window.showWarningMessage('当前目录不是 Git 仓库。');
      return;
    }

    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Wave Git: 正在同步远端信息 (Fetch)...' },
      async () => {
        try {
          await this.execWithLog(summary.repoRoot!, 'Fetch 远端分支', ['fetch', '--all', '--prune']);
          vscode.window.setStatusBarMessage('Wave Git: Fetch 完成', 3000);
        } catch (err) {
          vscode.window.showErrorMessage(`Git Fetch 失败：${err instanceof Error ? err.message : String(err)}`);
        }
      },
    );
  }

  public async switchOrCreateBranch(cwd: string): Promise<void> {
    const summary = await this.getSummary(cwd);
    if (!summary.isRepo || !summary.repoRoot) {
      vscode.window.showWarningMessage('当前目录不是 Git 仓库。');
      return;
    }

    try {
      const { stdout } = await this.runGit(summary.repoRoot, [
        'branch',
        '-a',
        '--format=%(refname:short)',
      ]);
      const branches = Array.from(
        new Set(
          stdout
            .split(/\r?\n/)
            .map((b) => b.trim())
            .filter((b) => b && !b.endsWith('/HEAD')),
        ),
      );

      interface BranchItem extends vscode.QuickPickItem {
        action: 'create' | 'checkout';
        branchName?: string;
      }

      const items: BranchItem[] = [
        {
          label: '$(add) 新建并切换分支...',
          description: `基于当前分支 ${summary.branch}`,
          action: 'create',
        },
        ...branches.map<BranchItem>((b) => ({
          label: b === summary.branch ? `$(check) ${b}` : `$(git-branch) ${b}`,
          description: b === summary.branch ? '当前分支' : b.startsWith('origin/') ? '远程分支' : '本地分支',
          action: 'checkout',
          branchName: b,
        })),
      ];

      const picked = await vscode.window.showQuickPick(items, {
        title: '切换或新建 Git 分支',
        placeHolder: '选择目标分支或新建分支',
      });
      if (!picked) {
        return;
      }

      if (picked.action === 'create') {
        const newName = await vscode.window.showInputBox({
          title: '新建分支',
          prompt: '请输入新分支名称',
          placeHolder: '例如：feat/home-ui',
          validateInput: (val) => (/^[^\s~^:?*[\]\\]+$/.test(val.trim()) ? undefined : '分支名称不合法'),
        });
        if (!newName) {
          return;
        }
        await this.execWithLog(summary.repoRoot, '新建并切换分支', ['checkout', '-b', newName.trim()]);
        vscode.window.showInformationMessage(`已创建并切换到分支 ${newName.trim()}`);
      } else if (picked.branchName && picked.branchName !== summary.branch) {
        const target = picked.branchName;
        if (target.startsWith('origin/')) {
          const localName = target.replace(/^origin\//, '');
          await this.execWithLog(summary.repoRoot, '检出远程分支', ['checkout', '--track', target]).catch(async () => {
            await this.execWithLog(summary.repoRoot!, '切换已有本地分支', ['checkout', localName]);
          });
        } else {
          await this.execWithLog(summary.repoRoot, '切换分支', ['checkout', target]);
        }
        vscode.window.showInformationMessage(`已切换到分支 ${target}`);
      }
    } catch (err) {
      vscode.window.showErrorMessage(`切换分支失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  public async stashSave(cwd: string): Promise<void> {
    const summary = await this.getSummary(cwd);
    if (!summary.isRepo || !summary.repoRoot) {
      vscode.window.showWarningMessage('当前目录不是 Git 仓库。');
      return;
    }
    const msg = await vscode.window.showInputBox({
      title: 'Stash 暂存工作区修改',
      prompt: '可选：输入暂存备注（留空直接使用默认描述）',
      placeHolder: '例如：临时切分支修 bug',
    });
    if (msg === undefined) {
      return;
    }
    try {
      const args = msg.trim() ? ['stash', 'push', '-u', '-m', msg.trim()] : ['stash', 'push', '-u'];
      await this.execWithLog(summary.repoRoot, '暂存工作区 (Stash)', args);
      vscode.window.showInformationMessage('已暂存工作区修改 (git stash)');
    } catch (err) {
      vscode.window.showErrorMessage(`Stash 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  public async stashPop(cwd: string): Promise<void> {
    const summary = await this.getSummary(cwd);
    if (!summary.isRepo || !summary.repoRoot) {
      vscode.window.showWarningMessage('当前目录不是 Git 仓库。');
      return;
    }
    try {
      await this.execWithLog(summary.repoRoot, '恢复最近暂存 (Stash Pop)', ['stash', 'pop']);
      vscode.window.showInformationMessage('已恢复最近一次暂存 (git stash pop)');
    } catch (err) {
      vscode.window.showErrorMessage(`Stash Pop 失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  public async showRecentLog(cwd: string): Promise<void> {
    const summary = await this.getSummary(cwd);
    if (!summary.isRepo || !summary.repoRoot) {
      vscode.window.showWarningMessage('当前目录不是 Git 仓库。');
      return;
    }
    try {
      const { stdout } = await this.runGit(summary.repoRoot, [
        'log',
        '-n',
        '15',
        '--pretty=format:%h  %ad  %an  %s',
        '--date=short',
      ]);
      this.output.show(true);
      this.output.appendLine(`\n[Wave Git] 分支 ${summary.branch} 最近 15 条提交：`);
      this.output.appendLine(stdout || '(暂无提交记录)');
    } catch (err) {
      vscode.window.showErrorMessage(`查看日志失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  public async showStatus(cwd: string): Promise<void> {
    const summary = await this.getSummary(cwd);
    if (!summary.isRepo || !summary.repoRoot) {
      vscode.window.showWarningMessage('当前目录不是 Git 仓库。');
      return;
    }
    try {
      const { stdout } = await this.runGit(summary.repoRoot, ['status', '-sb']);
      this.output.show(true);
      this.output.appendLine('\n[Wave Git] 当前仓库状态：');
      this.output.appendLine(stdout || '(工作区干净)');
    } catch (err) {
      vscode.window.showErrorMessage(`查看状态失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  public async discardAllChanges(cwd: string): Promise<void> {
    const summary = await this.getSummary(cwd);
    if (!summary.isRepo || !summary.repoRoot) {
      vscode.window.showWarningMessage('当前目录不是 Git 仓库。');
      return;
    }
    if (summary.changedCount === 0) {
      vscode.window.showInformationMessage('当前工作区没有未提交的修改。');
      return;
    }

    const confirm = await vscode.window.showWarningMessage(
      `确定放弃当前仓库的全部 ${summary.changedCount} 处未提交修改（含新建的未跟踪文件）？此操作不可撤销！`,
      { modal: true },
      '确认放弃全部修改',
    );
    if (confirm !== '确认放弃全部修改') {
      return;
    }

    try {
      await this.execWithLog(summary.repoRoot, '重置已跟踪文件', ['checkout', '--', '.']);
      await this.execWithLog(summary.repoRoot, '清理未跟踪文件', ['clean', '-fd']);
      vscode.window.showInformationMessage('已清空全部未提交修改。');
    } catch (err) {
      vscode.window.showErrorMessage(`放弃修改失败：${err instanceof Error ? err.message : String(err)}`);
    }
  }

  public async showMenu(cwd: string): Promise<void> {
    const summary = await this.getSummary(cwd);
    if (!summary.isRepo) {
      vscode.window.showWarningMessage('当前工作区尚未初始化 Git 仓库。');
      return;
    }

    const syncHint =
      summary.ahead || summary.behind ? ` ↑${summary.ahead} ↓${summary.behind}` : '';

    interface GitMenuItem extends vscode.QuickPickItem {
      run: () => Promise<void>;
    }

    const items: GitMenuItem[] = [
      {
        label: '$(cloud-upload) 一键提交并推送 (Add All + Commit + Push)',
        description: `${summary.changedCount} 处改动`,
        run: () => this.quickCommitAndPush(cwd, true),
      },
      {
        label: '$(check) 全部暂存并提交 (Add All + Commit)',
        description: `${summary.changedCount} 处改动`,
        run: () => this.quickCommitAndPush(cwd, false),
      },
      {
        label: '$(cloud-download) 拉取最新代码 (Pull)',
        description: `${summary.branch}${syncHint}`,
        run: () => this.pull(cwd),
      },
      {
        label: '$(repo-push) 推送当前分支 (Push)',
        description: `${summary.branch}${syncHint}`,
        run: () => this.push(cwd),
      },
      {
        label: '$(sync) 同步远端分支信息 (Fetch --prune)',
        run: () => this.fetch(cwd),
      },
      {
        label: '$(git-branch) 切换 / 新建分支',
        description: `当前：${summary.branch}`,
        run: () => this.switchOrCreateBranch(cwd),
      },
      {
        label: '$(archive) 暂存修改 (Stash Save)',
        run: () => this.stashSave(cwd),
      },
      {
        label: '$(inbox) 恢复最近暂存 (Stash Pop)',
        run: () => this.stashPop(cwd),
      },
      {
        label: '$(list-flat) 查看当前变更文件 (Git Status)',
        run: () => this.showStatus(cwd),
      },
      {
        label: '$(history) 查看最近 15 条提交 (Git Log)',
        run: () => this.showRecentLog(cwd),
      },
      {
        label: '$(discard) 放弃全部未提交修改 (危险操作)',
        description: '需要二次确认',
        run: () => this.discardAllChanges(cwd),
      },
    ];

    const picked = await vscode.window.showQuickPick(items, {
      title: `Wave Git 快捷指令 — ${summary.branch} (${summary.changedCount} 改动)`,
      placeHolder: '直接输入关键词筛选或回车执行',
    });

    if (picked) {
      await picked.run();
    }
  }

  public dispose(): void {
    this.onChangedEmitter.dispose();
  }
}
