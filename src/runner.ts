import * as vscode from 'vscode';
import * as fs from 'fs';
import * as path from 'path';
import { spawn, execFile, ChildProcess } from 'child_process';
import { promisify } from 'util';
import {
  UniAppProject,
  formatModeLabel,
  resolveHbxCompilerPaths,
  validateHbxCompiler,
} from './detector';

const execFileAsync = promisify(execFile);

export interface H5ServerState {
  status: 'stopped' | 'starting' | 'running';
  project?: UniAppProject;
  url?: string;
  pid?: number;
}

export interface WgtBuildRecord {
  filePath: string;
  fileName: string;
  sizeBytes: number;
  builtAt: Date;
  projectName: string;
}

// eslint-disable-next-line no-control-regex
const ANSI_REGEX = /\u001b\[[0-9;]*[a-zA-Z]/g;
const URL_REGEX = /https?:\/\/(?:localhost|127\.0\.0\.1|\d{1,3}(?:\.\d{1,3}){3}):\d+[^\s"'<>)]*/gi;

function stripAnsi(text: string): string {
  return text.replace(ANSI_REGEX, '');
}

function appendNodeOption(existing: string | undefined, option: string): string {
  if (!existing) {
    return option;
  }
  if (existing.includes(option)) {
    return existing;
  }
  return `${existing} ${option}`;
}

function killProcessTree(proc: ChildProcess | undefined): void {
  if (!proc || !proc.pid) {
    return;
  }
  try {
    // Because we spawn with detached: true on macOS/POSIX, negative PID kills the entire process group
    process.kill(-proc.pid, 'SIGTERM');
  } catch {
    try {
      proc.kill('SIGTERM');
    } catch {
      // Already exited
    }
  }
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function sanitizeFilename(input: string): string {
  return input.replace(/[\\/:*?"<>|\s]+/g, '_').replace(/^_+|_+$/g, '') || 'app';
}

function formatDateStamp(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}_${pad(date.getHours())}${pad(
    date.getMinutes(),
  )}`;
}

function isNonEmptyDir(dir: string): boolean {
  if (!fs.existsSync(dir)) {
    return false;
  }
  try {
    return fs.readdirSync(dir).length > 0;
  } catch {
    return false;
  }
}

export class UniAppRunner implements vscode.Disposable {
  private h5Proc: ChildProcess | undefined;
  private h5State: H5ServerState = { status: 'stopped' };
  private wgtBuilding = false;
  private recentWgts: WgtBuildRecord[] = [];
  private readonly onStateChangeEmitter = new vscode.EventEmitter<void>();

  public readonly onStateChange = this.onStateChangeEmitter.event;

  constructor(private readonly output: vscode.OutputChannel) {}

  public getH5State(): H5ServerState {
    return this.h5State;
  }

  public isWgtBuilding(): boolean {
    return this.wgtBuilding;
  }

  public getRecentWgts(): WgtBuildRecord[] {
    return this.recentWgts;
  }

  private getConfig() {
    const cfg = vscode.workspace.getConfiguration('waveUniApp');
    return {
      hbxPluginsPath: cfg.get<string>(
        'hbuilderxPluginsPath',
        '/Applications/HBuilderX.app/Contents/HBuilderX/plugins',
      ),
      h5Port: cfg.get<number>('h5Port', 0),
      autoOpenBrowser: cfg.get<boolean>('autoOpenBrowser', true),
      wgtOutputDir: cfg.get<string>('wgtOutputDir', 'unpackage/release'),
      wgtFileNameTemplate: cfg.get<string>('wgtFileNameTemplate', '${appid}.wgt'),
      autoRevealWgtInFinder: cfg.get<boolean>('autoRevealWgtInFinder', true),
    };
  }

  private buildSpawnSpec(
    project: UniAppProject,
    target: 'h5-dev' | 'app-build',
  ): {
    command: string;
    args: string[];
    cwd: string;
    env: NodeJS.ProcessEnv;
    expectedOutDir?: string;
  } {
    const cfg = this.getConfig();
    const baseEnv: NodeJS.ProcessEnv = {
      ...process.env,
      FORCE_COLOR: '0',
    };

    if (project.mode === 'cli-vite' || project.mode === 'cli-webpack') {
      const pm = project.packageManager;
      if (target === 'h5-dev') {
        const script = project.h5DevScript || 'dev:h5';
        const args = ['run', script];
        if (cfg.h5Port > 0) {
          if (project.mode === 'cli-vite') {
            args.push('--', '--port', String(cfg.h5Port));
          } else {
            baseEnv.PORT = String(cfg.h5Port);
          }
        }
        return { command: pm, args, cwd: project.rootDir, env: baseEnv };
      }

      const script = project.appBuildScript || (project.mode === 'cli-vite' ? 'build:app' : 'build:app-plus');
      return {
        command: pm,
        args: ['run', script],
        cwd: project.rootDir,
        env: baseEnv,
      };
    }

    const hbx = resolveHbxCompilerPaths(cfg.hbxPluginsPath);
    const hbxNodeDir = path.dirname(hbx.nodeBin);
    const enrichedPath = `${hbxNodeDir}:${process.env.PATH || ''}`;

    if (project.mode === 'hbx-vue3') {
      const outDir =
        target === 'h5-dev'
          ? path.join(project.rootDir, 'unpackage', 'dist', 'dev', 'h5')
          : path.join(project.rootDir, 'unpackage', 'dist', 'build', 'app');

      const args =
        target === 'h5-dev'
          ? [hbx.vue3Entry, '--platform', 'h5', ...(cfg.h5Port > 0 ? ['--port', String(cfg.h5Port)] : [])]
          : [hbx.vue3Entry, 'build', '--platform', 'app', '--outDir', outDir];

      return {
        command: hbx.nodeBin,
        args,
        cwd: hbx.vue3Context,
        expectedOutDir: outDir,
        env: {
          ...baseEnv,
          PATH: enrichedPath,
          UNI_INPUT_DIR: project.sourceDir,
          UNI_OUTPUT_DIR: outDir,
          UNI_PLATFORM: target === 'h5-dev' ? 'h5' : 'app',
          UNI_CLI_CONTEXT: hbx.vue3Context,
          UNI_HBUILDERX_PLUGINS: hbx.pluginsRoot,
          NODE_ENV: target === 'h5-dev' ? 'development' : 'production',
        },
      };
    }

    // hbx-vue2
    const outDir =
      target === 'h5-dev'
        ? path.join(project.rootDir, 'unpackage', 'dist', 'dev', 'h5')
        : path.join(project.rootDir, 'unpackage', 'dist', 'build', 'app-plus');

    const env: NodeJS.ProcessEnv = {
      ...baseEnv,
      PATH: enrichedPath,
      UNI_INPUT_DIR: project.sourceDir,
      UNI_OUTPUT_DIR: outDir,
      UNI_PLATFORM: target === 'h5-dev' ? 'h5' : 'app-plus',
      UNI_CLI_CONTEXT: hbx.vue2Context,
      VUE_CLI_CONTEXT: hbx.vue2Context,
      UNI_HBUILDERX_PLUGINS: hbx.pluginsRoot,
      NODE_ENV: target === 'h5-dev' ? 'development' : 'production',
      UNI_MINIMIZE: target === 'app-build' ? 'true' : 'false',
      NODE_OPTIONS: appendNodeOption(baseEnv.NODE_OPTIONS, '--openssl-legacy-provider'),
    };
    if (target === 'h5-dev' && cfg.h5Port > 0) {
      env.PORT = String(cfg.h5Port);
    }

    return {
      command: hbx.nodeBin,
      args: [hbx.vue2Entry],
      cwd: hbx.vue2Context,
      expectedOutDir: outDir,
      env,
    };
  }

  public async startH5(project: UniAppProject): Promise<void> {
    const cfg = this.getConfig();
    const errMsg = validateHbxCompiler(project.mode, cfg.hbxPluginsPath);
    if (errMsg) {
      vscode.window.showErrorMessage(errMsg);
      return;
    }

    if (this.h5Proc) {
      this.stopH5(true);
    }

    const spec = this.buildSpawnSpec(project, 'h5-dev');
    this.output.clear();
    this.output.show(true);
    this.output.appendLine(`[Wave UniApp] 启动 H5 预览 — ${project.displayName} (${formatModeLabel(project.mode)})`);
    this.output.appendLine(`[Wave UniApp] 项目路径: ${project.rootDir}`);
    this.output.appendLine(`[Wave UniApp] 执行命令: ${spec.command} ${spec.args.join(' ')}`);
    this.output.appendLine('------------------------------------------------------------');

    const child = spawn(spec.command, spec.args, {
      cwd: spec.cwd,
      env: spec.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    this.h5Proc = child;
    this.h5State = {
      status: 'starting',
      project,
      pid: child.pid,
    };
    this.onStateChangeEmitter.fire();

    let browserOpened = false;

    const handleLog = (chunk: Buffer) => {
      const text = stripAnsi(chunk.toString('utf8'));
      this.output.append(text);

      const matches = text.match(URL_REGEX);
      if (matches && matches.length > 0) {
        const preferred =
          matches.find((u) => u.includes('localhost') || u.includes('127.0.0.1')) || matches[0];
        const cleanUrl = preferred.replace(/[.,;]+$/, '');

        const urlChanged = this.h5State.url !== cleanUrl || this.h5State.status !== 'running';
        this.h5State = {
          status: 'running',
          project,
          url: cleanUrl,
          pid: child.pid,
        };
        if (urlChanged) {
          this.onStateChangeEmitter.fire();
        }

        if (!browserOpened) {
          browserOpened = true;
          if (cfg.autoOpenBrowser) {
            void vscode.env.openExternal(vscode.Uri.parse(cleanUrl));
          }
          void vscode.window
            .showInformationMessage(`H5 预览已就绪：${cleanUrl}`, '打开浏览器', '查看日志')
            .then((choice) => {
              if (choice === '打开浏览器') {
                void vscode.env.openExternal(vscode.Uri.parse(cleanUrl));
              } else if (choice === '查看日志') {
                this.output.show(true);
              }
            });
        }
      }
    };

    child.stdout?.on('data', handleLog);
    child.stderr?.on('data', handleLog);

    child.on('error', (err) => {
      this.output.appendLine(`\n[Wave UniApp] 启动失败: ${err.message}`);
      if (this.h5Proc === child) {
        this.h5Proc = undefined;
        this.h5State = { status: 'stopped' };
        this.onStateChangeEmitter.fire();
      }
      vscode.window.showErrorMessage(`H5 启动失败：${err.message}`);
    });

    child.on('exit', (code, signal) => {
      this.output.appendLine(`\n[Wave UniApp] H5 服务已退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})`);
      if (this.h5Proc === child) {
        this.h5Proc = undefined;
        this.h5State = { status: 'stopped' };
        this.onStateChangeEmitter.fire();
      }
    });
  }

  public stopH5(silent = false): void {
    if (!this.h5Proc) {
      return;
    }
    const proc = this.h5Proc;
    this.h5Proc = undefined;
    this.h5State = { status: 'stopped' };
    killProcessTree(proc);
    this.onStateChangeEmitter.fire();
    if (!silent) {
      this.output.appendLine('\n[Wave UniApp] 已手动停止 H5 预览服务。');
      vscode.window.setStatusBarMessage('Wave UniApp: 已停止 H5 服务', 3000);
    }
  }

  public async buildWgt(project: UniAppProject): Promise<void> {
    if (this.wgtBuilding) {
      vscode.window.showWarningMessage('当前已有 WGT 打包任务正在进行，请稍候。');
      return;
    }

    const cfg = this.getConfig();
    const errMsg = validateHbxCompiler(project.mode, cfg.hbxPluginsPath);
    if (errMsg) {
      vscode.window.showErrorMessage(errMsg);
      return;
    }

    const spec = this.buildSpawnSpec(project, 'app-build');
    this.wgtBuilding = true;
    this.onStateChangeEmitter.fire();

    try {
      await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Wave UniApp: 正在打包 WGT (${project.displayName})`,
          cancellable: true,
        },
        async (progress, token) => {
          this.output.show(true);
          this.output.appendLine('\n============================================================');
          this.output.appendLine(`[Wave UniApp] 开始构建 App 资源 — ${project.displayName} (${formatModeLabel(project.mode)})`);
          this.output.appendLine(`[Wave UniApp] 执行命令: ${spec.command} ${spec.args.join(' ')}`);

          // Clean previous build output if known so stale files don't leak into .wgt
          if (spec.expectedOutDir && fs.existsSync(spec.expectedOutDir)) {
            fs.rmSync(spec.expectedOutDir, { recursive: true, force: true });
          }

          progress.report({ message: '步骤 1/2：编译 App 生产资源...' });

          await new Promise<void>((resolve, reject) => {
            const child = spawn(spec.command, spec.args, {
              cwd: spec.cwd,
              env: spec.env,
              detached: true,
              stdio: ['ignore', 'pipe', 'pipe'],
            });

            const cancelListener = token.onCancellationRequested(() => {
              killProcessTree(child);
              reject(new Error('CANCELLED'));
            });

            const onData = (chunk: Buffer) => {
              this.output.append(stripAnsi(chunk.toString('utf8')));
            };
            child.stdout?.on('data', onData);
            child.stderr?.on('data', onData);

            child.on('error', (err) => {
              cancelListener.dispose();
              reject(err);
            });

            child.on('exit', (code) => {
              cancelListener.dispose();
              if (code === 0) {
                resolve();
              } else {
                reject(new Error(`编译进程退出码 ${code ?? 'unknown'}，请查看 Wave UniApp 输出日志。`));
              }
            });
          });

          if (token.isCancellationRequested) {
            return;
          }

          // Locate compiled App output folder
          const candidates = [
            ...(spec.expectedOutDir ? [spec.expectedOutDir] : []),
            path.join(project.rootDir, 'dist', 'build', 'app'),
            path.join(project.rootDir, 'dist', 'build', 'app-plus'),
            path.join(project.rootDir, 'unpackage', 'dist', 'build', 'app'),
            path.join(project.rootDir, 'unpackage', 'dist', 'build', 'app-plus'),
          ];
          const buildDir = candidates.find((dir) => isNonEmptyDir(dir));
          if (!buildDir) {
            throw new Error(
              `未找到编译后的 App 产物目录（已检查：${candidates.join(', ')}）。请检查编译日志。`,
            );
          }

          progress.report({ message: '步骤 2/2：压缩封装 .wgt 文件...' });

          const releaseDir = path.isAbsolute(cfg.wgtOutputDir)
            ? cfg.wgtOutputDir
            : path.join(project.rootDir, cfg.wgtOutputDir);
          fs.mkdirSync(releaseDir, { recursive: true });

          const renderedName = cfg.wgtFileNameTemplate
            .replace(/\$\{appid\}/g, sanitizeFilename(project.manifest.appid))
            .replace(/\$\{name\}/g, sanitizeFilename(project.manifest.name))
            .replace(/\$\{version\}/g, sanitizeFilename(project.manifest.versionName))
            .replace(/\$\{date\}/g, formatDateStamp(new Date()));
          const finalFileName = renderedName.endsWith('.wgt') ? renderedName : `${renderedName}.wgt`;
          const targetWgtPath = path.join(releaseDir, finalFileName);

          if (fs.existsSync(targetWgtPath)) {
            fs.rmSync(targetWgtPath, { force: true });
          }

          // Package the INNER contents of buildDir directly into targetWgtPath (DCloud WGT spec)
          await execFileAsync('zip', ['-q', '-r', targetWgtPath, '.'], {
            cwd: buildDir,
            maxBuffer: 10 * 1024 * 1024,
          });

          const stat = fs.statSync(targetWgtPath);
          const record: WgtBuildRecord = {
            filePath: targetWgtPath,
            fileName: finalFileName,
            sizeBytes: stat.size,
            builtAt: new Date(),
            projectName: project.displayName,
          };
          this.recentWgts = [record, ...this.recentWgts.filter((r) => r.filePath !== targetWgtPath)].slice(0, 8);
          this.onStateChangeEmitter.fire();

          this.output.appendLine(`\n[Wave UniApp] WGT 打包成功: ${targetWgtPath} (${formatBytes(stat.size)})`);

          if (cfg.autoRevealWgtInFinder) {
            void execFileAsync('open', ['-R', targetWgtPath]).catch(() => undefined);
          }

          void vscode.window
            .showInformationMessage(
              `WGT 打包成功：${finalFileName} (${formatBytes(stat.size)})`,
              '在 Finder 中显示',
              '复制路径',
            )
            .then((choice) => {
              if (choice === '在 Finder 中显示') {
                void execFileAsync('open', ['-R', targetWgtPath]);
              } else if (choice === '复制路径') {
                void vscode.env.clipboard.writeText(targetWgtPath);
                vscode.window.setStatusBarMessage('已复制 WGT 路径', 2500);
              }
            });
        },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'CANCELLED') {
        this.output.appendLine('\n[Wave UniApp] 已取消 WGT 打包。');
        vscode.window.setStatusBarMessage('Wave UniApp: 已取消 WGT 打包', 3000);
      } else {
        this.output.appendLine(`\n[Wave UniApp] WGT 打包失败: ${msg}`);
        void vscode.window.showErrorMessage(`WGT 打包失败：${msg}`, '查看日志').then((c) => {
          if (c === '查看日志') {
            this.output.show(true);
          }
        });
      }
    } finally {
      this.wgtBuilding = false;
      this.onStateChangeEmitter.fire();
    }
  }

  public dispose(): void {
    this.stopH5(true);
    this.onStateChangeEmitter.dispose();
  }
}
