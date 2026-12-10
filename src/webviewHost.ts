import * as crypto from 'crypto';
import * as fs from 'fs';
import * as vscode from 'vscode';
import { McpServerBridge, type McpToolCallResult } from './mcpBridge';

export type WavePluginKind = 'wave-uniapp' | 'wave-gitless';

function getVsCodeThemeMode(): 'light' | 'dark' {
  const kind = vscode.window.activeColorTheme.kind;
  return kind === vscode.ColorThemeKind.Light || kind === vscode.ColorThemeKind.HighContrastLight
    ? 'light'
    : 'dark';
}

function cleanCommitMessageText(raw: string): string {
  let text = raw.replace(/\r\n/g, '\n').trim();
  const fenceMatch = text.match(/```(?:text|txt|markdown|gitcommit)?\n([\s\S]*?)```/i);
  if (fenceMatch && fenceMatch[1].trim()) {
    text = fenceMatch[1].trim();
  }
  text = text.replace(/^(?:提交说明|commit\s*message|建议提交说明)\s*[:：]\s*/i, '').trim();
  if (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'")) ||
    (text.startsWith('`') && text.endsWith('`'))
  ) {
    text = text.slice(1, -1).trim();
  }
  return text.trim();
}

export function buildWebviewHtml(htmlPath: string, webview: vscode.Webview): string {
  if (!fs.existsSync(htmlPath)) {
    return `<!DOCTYPE html><html lang="zh-CN"><body style="font-family:sans-serif;padding:24px;color:#ccc;background:#1e1e1e">
      <h3>WaveIDE 界面资源缺失</h3>
      <p>找不到 <code>${htmlPath}</code>，请重新构建插件。</p>
    </body></html>`;
  }

  const rawHtml = fs.readFileSync(htmlPath, 'utf8');
  const nonce = crypto.randomBytes(16).toString('hex');
  const cspMeta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data: blob:; style-src ${webview.cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}'; font-src ${webview.cspSource} data:;" />`;

  let patched = rawHtml.replace(/<head>/i, `<head>\n  ${cspMeta}`);
  // Add nonce to the bundled inline script tag (supports both `<script>` and `<script type="module">`)
  patched = patched.replace(/<script(\s+type="module")?>/i, `<script nonce="${nonce}">`);
  return patched;
}

export class WaveWebviewHost implements vscode.Disposable {
  private readonly webviews = new Set<vscode.Webview>();
  private readonly themeSub: vscode.Disposable;

  constructor(
    private readonly kind: WavePluginKind,
    private readonly htmlPath: string,
    private readonly bridge: McpServerBridge,
    private readonly output: vscode.OutputChannel,
  ) {
    this.themeSub = vscode.window.onDidChangeActiveColorTheme(() => {
      const theme = getVsCodeThemeMode();
      for (const wv of this.webviews) {
        void wv.postMessage({ type: 'wave:theme', theme });
      }
    });
  }

  public attach(webview: vscode.Webview, onDispose: (cb: () => void) => void): void {
    webview.options = {
      enableScripts: true,
    };
    webview.html = buildWebviewHtml(this.htmlPath, webview);
    this.webviews.add(webview);

    const msgSub = webview.onDidReceiveMessage((raw: unknown) => {
      void this.handleMessage(webview, raw);
    });

    onDispose(() => {
      msgSub.dispose();
      this.webviews.delete(webview);
    });
  }

  private async handleMessage(webview: vscode.Webview, raw: unknown): Promise<void> {
    if (!raw || typeof raw !== 'object') return;
    const msg = raw as Record<string, unknown>;
    const type = typeof msg.type === 'string' ? msg.type : '';

    if (type === 'wave:ready') {
      void webview.postMessage({
        type: 'wave:init',
        theme: getVsCodeThemeMode(),
        canSendMessage: true,
      });
      return;
    }

    const id = typeof msg.id === 'number' ? msg.id : -1;

    if (type === 'wave:openFile') {
      const absPath = typeof msg.absPath === 'string' ? msg.absPath : '';
      const line = typeof msg.line === 'number' && msg.line > 0 ? msg.line : undefined;
      try {
        if (!absPath) throw new Error('无效文件路径');
        const uri = vscode.Uri.file(absPath);
        const doc = await vscode.workspace.openTextDocument(uri);
        const selection = line
          ? new vscode.Range(new vscode.Position(line - 1, 0), new vscode.Position(line - 1, 0))
          : undefined;
        await vscode.window.showTextDocument(doc, {
          preview: false,
          selection,
          viewColumn: vscode.ViewColumn.Active,
        });
        void webview.postMessage({ type: 'wave:openFileResult', id, ok: true });
      } catch (err) {
        void webview.postMessage({
          type: 'wave:openFileResult',
          id,
          ok: false,
          message: `打开文件失败：${err instanceof Error ? err.message : String(err)}`,
        });
      }
      return;
    }

    if (type === 'wave:sendMessage') {
      const text = typeof msg.text === 'string' ? msg.text : '';
      try {
        // Prefer VS Code native Chat view (Copilot / built-in Chat) when installed
        const cmds = await vscode.commands.getCommands(true);
        if (cmds.includes('workbench.action.chat.open')) {
          await vscode.commands.executeCommand('workbench.action.chat.open', { query: text });
          void webview.postMessage({
            type: 'wave:sendMessageResult',
            id,
            ok: true,
            feedback: '已发送到 VS Code Chat 对话框',
          });
          return;
        }
      } catch {
        // Fall through to clipboard copy
      }
      try {
        await vscode.env.clipboard.writeText(text);
        void webview.postMessage({
          type: 'wave:sendMessageResult',
          id,
          ok: true,
          feedback: '已复制诊断/审查提示词到剪贴板，可直接粘贴到任意 AI 对话',
        });
      } catch (err) {
        void webview.postMessage({
          type: 'wave:sendMessageResult',
          id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
      return;
    }

    if (type === 'wave:callTool') {
      const name = typeof msg.name === 'string' ? msg.name : '';
      const args = (msg.args && typeof msg.args === 'object' ? msg.args : {}) as Record<string, unknown>;
      try {
        const result = await this.dispatchToolCall(name, args);
        void webview.postMessage({ type: 'wave:toolResult', id, result });
      } catch (err) {
        void webview.postMessage({
          type: 'wave:toolResult',
          id,
          result: {
            isError: true,
            content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
          } satisfies McpToolCallResult,
        });
      }
    }
  }

  private async tryVsCodeLmCommitMessage(args: Record<string, unknown>): Promise<McpToolCallResult | null> {
    const cfg = vscode.workspace.getConfiguration('waveIde');
    const customApiKey = (cfg.get<string>('aiApiKey') || '').trim();
    if (customApiKey) {
      // User explicitly configured OpenAI-compatible API key; let server handle it
      return null;
    }

    const lmApi = (vscode as unknown as { lm?: typeof vscode.lm }).lm;
    if (!lmApi || typeof lmApi.selectChatModels !== 'function') {
      return null;
    }

    let models: vscode.LanguageModelChat[] = [];
    try {
      models = await lmApi.selectChatModels();
    } catch {
      return null;
    }
    if (!models || models.length === 0) {
      return null;
    }

    const startedAt = Date.now();
    const promptRes = await this.bridge.callTool('app_build_commit_prompt', args);
    if (promptRes.isError || !promptRes.structuredContent) {
      return promptRes;
    }

    const prepared = promptRes.structuredContent as {
      prompt?: string;
      basis?: 'staged' | 'all';
      fileCount?: number;
      recentSampleCount?: number;
    };
    if (!prepared.prompt) return null;

    const model = models[0];
    const cts = new vscode.CancellationTokenSource();
    const timeout = setTimeout(() => cts.cancel(), 45_000);
    try {
      const messages = [vscode.LanguageModelChatMessage.User(prepared.prompt)];
      const response = await model.sendRequest(messages, {}, cts.token);
      let rawText = '';
      for await (const fragment of response.text) {
        rawText += fragment;
      }
      const message = cleanCommitMessageText(rawText);
      if (!message) {
        throw new Error('VS Code 语言模型未返回有效提交说明');
      }
      return {
        content: [{ type: 'text', text: message }],
        structuredContent: {
          message,
          basis: prepared.basis || 'all',
          fileCount: prepared.fileCount || 0,
          recentSampleCount: prepared.recentSampleCount || 0,
          durationMs: Date.now() - startedAt,
        },
      };
    } catch (err) {
      this.output.appendLine(
        `[${this.kind}] vscode.lm 生成提交说明失败，回退服务端通道: ${err instanceof Error ? err.message : String(err)}`,
      );
      return null;
    } finally {
      clearTimeout(timeout);
      cts.dispose();
    }
  }

  private async dispatchToolCall(name: string, args: Record<string, unknown>): Promise<McpToolCallResult> {
    // Native VS Code clipboard
    if (name === 'app_copy_text' && typeof args.text === 'string') {
      await vscode.env.clipboard.writeText(args.text);
      return { content: [{ type: 'text', text: 'copied' }] };
    }

    // Native VS Code reveal in Explorer / Finder
    if (name === 'app_reveal_path' && typeof args.targetPath === 'string') {
      await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(args.targetPath));
      return { content: [{ type: 'text', text: 'revealed' }] };
    }

    // Native VS Code open external URL
    if (name === 'app_open_url' && typeof args.url === 'string') {
      await vscode.env.openExternal(vscode.Uri.parse(args.url));
      return { content: [{ type: 'text', text: 'opened' }] };
    }

    // Native VS Code folder pickers (cross-platform Windows / macOS / Linux without osascript/powershell)
    if (name === 'app_pick_project' && this.kind === 'wave-uniapp') {
      const picked = await vscode.window.showOpenDialog({
        canSelectFolders: true,
        canSelectFiles: false,
        canSelectMany: false,
        openLabel: '选择 uni-app 项目根目录',
      });
      if (!picked || picked.length === 0) {
        return { content: [{ type: 'text', text: 'cancelled' }] };
      }
      return this.bridge.callTool('app_get_state', { projectPath: picked[0].fsPath });
    }

    if (name === 'app_pick_runner_project' && this.kind === 'wave-uniapp') {
      const picked = await vscode.window.showOpenDialog({
        canSelectFolders: true,
        canSelectFiles: false,
        canSelectMany: false,
        openLabel: '选择包含 package.json 的项目目录',
      });
      if (!picked || picked.length === 0) {
        return { content: [{ type: 'text', text: 'cancelled' }] };
      }
      return this.bridge.callTool('app_runner_state', { projectPath: picked[0].fsPath });
    }

    if (name === 'app_pick_repo' && this.kind === 'wave-gitless') {
      const picked = await vscode.window.showOpenDialog({
        canSelectFolders: true,
        canSelectFiles: false,
        canSelectMany: false,
        openLabel: '选择本地 Git 仓库目录',
      });
      if (!picked || picked.length === 0) {
        return { content: [{ type: 'text', text: 'cancelled' }] };
      }
      return this.bridge.callTool('app_get_overview', { repoPath: picked[0].fsPath });
    }

    // Prefer VS Code built-in Language Model API (Copilot) when available for AI Commit
    if (name === 'app_generate_commit_message' && this.kind === 'wave-gitless') {
      const lmResult = await this.tryVsCodeLmCommitMessage(args);
      if (lmResult) return lmResult;
    }

    return this.bridge.callTool(name, args);
  }

  public dispose(): void {
    this.themeSub.dispose();
    this.webviews.clear();
  }
}
