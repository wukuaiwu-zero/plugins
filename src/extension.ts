import * as path from 'path';
import * as vscode from 'vscode';
import { McpServerBridge } from './mcpBridge';
import { WaveWebviewHost, type WavePluginKind } from './webviewHost';

class WaveSidebarViewProvider implements vscode.WebviewViewProvider {
  constructor(private readonly host: WaveWebviewHost) {}

  public resolveWebviewView(webviewView: vscode.WebviewView): void {
    this.host.attach(webviewView.webview, (cb) => {
      webviewView.onDidDispose(cb);
    });
  }
}

function collectServerEnv(): Record<string, string> {
  const cfg = vscode.workspace.getConfiguration('waveIde');
  const env: Record<string, string> = {};

  const folders = (vscode.workspace.workspaceFolders || []).map((f) => f.uri.fsPath);
  if (folders.length > 0) {
    env.WAVE_WORKSPACE_FOLDERS = JSON.stringify(folders);
  }

  const hbxPath = (cfg.get<string>('hbxPluginsPath') || '').trim();
  if (hbxPath) env.WAVE_HBX_PLUGINS_PATH = hbxPath;

  const wechatCli = (cfg.get<string>('wechatDevtoolsCli') || '').trim();
  if (wechatCli) env.WAVE_WECHAT_DEVTOOLS_CLI = wechatCli;

  const aiApiKey = (cfg.get<string>('aiApiKey') || '').trim();
  if (aiApiKey) env.WAVE_AI_API_KEY = aiApiKey;

  const aiBaseUrl = (cfg.get<string>('aiBaseUrl') || '').trim();
  if (aiBaseUrl) env.WAVE_AI_BASE_URL = aiBaseUrl;

  const aiModel = (cfg.get<string>('aiModel') || '').trim();
  if (aiModel) env.WAVE_AI_MODEL = aiModel;

  return env;
}

export function activate(context: vscode.ExtensionContext): void {
  const output = vscode.window.createOutputChannel('WaveIDE');
  context.subscriptions.push(output);

  const distDir = path.join(context.extensionPath, 'dist');
  const storageRoot = context.globalStorageUri.fsPath;

  const uniappBridge = new McpServerBridge(
    'wave-uniapp',
    path.join(distDir, 'servers', 'wave-uniapp-server.cjs'),
    path.join(distDir, 'ui', 'wave-uniapp', 'app.html'),
    path.join(storageRoot, 'wave-uniapp'),
    output,
    collectServerEnv,
  );
  const gitlessBridge = new McpServerBridge(
    'wave-gitless',
    path.join(distDir, 'servers', 'wave-gitless-server.cjs'),
    path.join(distDir, 'ui', 'wave-gitless', 'app.html'),
    path.join(storageRoot, 'wave-gitless'),
    output,
    collectServerEnv,
  );
  context.subscriptions.push(uniappBridge, gitlessBridge);

  const uniappHost = new WaveWebviewHost(
    'wave-uniapp',
    path.join(distDir, 'ui', 'wave-uniapp', 'app.html'),
    uniappBridge,
    output,
  );
  const gitlessHost = new WaveWebviewHost(
    'wave-gitless',
    path.join(distDir, 'ui', 'wave-gitless', 'app.html'),
    gitlessBridge,
    output,
  );
  context.subscriptions.push(uniappHost, gitlessHost);

  // 1. Register Sidebar Webview Views (retainContextWhenHidden keeps logs & UI state alive)
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(
      'waveIde.uniappView',
      new WaveSidebarViewProvider(uniappHost),
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
    vscode.window.registerWebviewViewProvider(
      'waveIde.gitlessView',
      new WaveSidebarViewProvider(gitlessHost),
      { webviewOptions: { retainContextWhenHidden: true } },
    ),
  );

  // 2. Singleton Editor-Tab Fullscreen Panels (ideal for GitLess Graph + Side-by-Side Diff)
  const panels = new Map<WavePluginKind, vscode.WebviewPanel>();
  const openFullPanel = (kind: WavePluginKind, title: string, host: WaveWebviewHost) => {
    const existing = panels.get(kind);
    if (existing) {
      existing.reveal(vscode.ViewColumn.Active);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      `waveIde.${kind}.panel`,
      title,
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
      },
    );
    panel.iconPath = vscode.Uri.file(path.join(context.extensionPath, 'resources', 'wave-icon.svg'));
    panels.set(kind, panel);
    host.attach(panel.webview, (cb) => {
      panel.onDidDispose(() => {
        panels.delete(kind);
        cb();
      });
    });
  };

  context.subscriptions.push(
    vscode.commands.registerCommand('waveIde.openUniAppPanel', () => {
      openFullPanel('wave-uniapp', 'Wave UniApp', uniappHost);
    }),
    vscode.commands.registerCommand('waveIde.openGitLessPanel', () => {
      openFullPanel('wave-gitless', 'Wave GitLess', gitlessHost);
    }),
    vscode.commands.registerCommand('waveIde.restartServers', () => {
      uniappBridge.restart();
      gitlessBridge.restart();
      void vscode.window.showInformationMessage('WaveIDE 后台服务已重启，面板将在下次操作时自动重连。');
    }),
    vscode.commands.registerCommand('waveIde.showOutput', () => {
      output.show(true);
    }),
  );

  // Restart bridges cleanly when relevant WaveIDE settings change so new env vars apply immediately
  context.subscriptions.push(
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('waveIde')) {
        uniappBridge.restart();
        gitlessBridge.restart();
      }
    }),
  );
}

export function deactivate(): void {
  // All bridges and hosts are disposed via context.subscriptions
}
