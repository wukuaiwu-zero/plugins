import * as fs from 'fs';
import * as path from 'path';
import { spawn, type ChildProcess } from 'child_process';
import * as vscode from 'vscode';

export interface McpToolCallResult {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export class McpServerBridge implements vscode.Disposable {
  private proc: ChildProcess | null = null;
  private startPromise: Promise<void> | null = null;
  private rpcId = 0;
  private stdoutBuffer = '';
  private readonly pending = new Map<number, PendingRpc>();
  private disposed = false;

  constructor(
    private readonly name: string,
    private readonly serverScriptPath: string,
    private readonly uiHtmlPath: string,
    private readonly dataDir: string,
    private readonly output: vscode.OutputChannel,
    private readonly getExtraEnv: () => Record<string, string>,
  ) {}

  private log(msg: string): void {
    const stamp = new Date().toLocaleTimeString();
    this.output.appendLine(`[${stamp}] [${this.name}] ${msg}`);
  }

  private rejectAllPending(reason: string): void {
    for (const [id, item] of this.pending.entries()) {
      clearTimeout(item.timer);
      item.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  private handleStdoutLine(line: string): void {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      this.log(`non-JSON stdout: ${trimmed.slice(0, 200)}`);
      return;
    }

    if (typeof parsed.id === 'number') {
      const pending = this.pending.get(parsed.id);
      if (!pending) return;
      this.pending.delete(parsed.id);
      clearTimeout(pending.timer);

      const rpcErr = parsed.error as { message?: string; code?: number } | undefined;
      if (rpcErr) {
        pending.reject(new Error(rpcErr.message || `MCP JSON-RPC error (${rpcErr.code ?? -1})`));
      } else {
        pending.resolve(parsed.result);
      }
    }
  }

  private sendRaw(payload: Record<string, unknown>): void {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
      throw new Error(`${this.name} 后台服务未运行`);
    }
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8');
  }

  private sendRequest<T>(method: string, params: Record<string, unknown>, timeoutMs = 12 * 60 * 1000): Promise<T> {
    const id = ++this.rpcId;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`${this.name} 请求超时 (${method})`));
        }
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });
      try {
        this.sendRaw({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private async ensureStarted(): Promise<void> {
    if (this.disposed) {
      throw new Error(`${this.name} 服务已关闭`);
    }
    if (this.proc && this.proc.exitCode === null && !this.proc.killed) {
      if (this.startPromise) {
        await this.startPromise;
      }
      return;
    }
    if (this.startPromise) {
      await this.startPromise;
      return;
    }

    this.startPromise = this.startInternal();
    try {
      await this.startPromise;
    } catch (err) {
      this.startPromise = null;
      throw err;
    }
  }

  private async startInternal(): Promise<void> {
    if (!fs.existsSync(this.serverScriptPath)) {
      throw new Error(`未找到后台服务文件：${this.serverScriptPath}`);
    }
    fs.mkdirSync(this.dataDir, { recursive: true });

    const extraEnv = this.getExtraEnv();
    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...extraEnv,
      // Use VS Code's bundled Node runtime via Electron so users don't need system Node on PATH
      ELECTRON_RUN_AS_NODE: '1',
    };

    const args = [
      this.serverScriptPath,
      `--data_dir=${this.dataDir}`,
      `--ui_html=${this.uiHtmlPath}`,
    ];

    this.log(`启动服务: ${this.serverScriptPath}`);
    this.stdoutBuffer = '';

    const child = spawn(process.execPath, args, {
      cwd: path.dirname(this.serverScriptPath),
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = child;

    child.stdout?.on('data', (chunk: Buffer) => {
      this.stdoutBuffer += chunk.toString('utf8');
      let idx = this.stdoutBuffer.indexOf('\n');
      while (idx >= 0) {
        const line = this.stdoutBuffer.slice(0, idx);
        this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1);
        this.handleStdoutLine(line);
        idx = this.stdoutBuffer.indexOf('\n');
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim();
      if (text) this.log(`stderr: ${text}`);
    });

    child.on('error', (err) => {
      this.log(`进程错误: ${err.message}`);
      if (this.proc === child) {
        this.proc = null;
        this.startPromise = null;
      }
      this.rejectAllPending(`${this.name} 启动失败: ${err.message}`);
    });

    child.on('exit', (code, signal) => {
      this.log(`进程退出 (code=${code ?? 'null'}, signal=${signal ?? 'null'})`);
      if (this.proc === child) {
        this.proc = null;
        this.startPromise = null;
      }
      this.rejectAllPending(`${this.name} 后台服务已退出`);
    });

    await this.sendRequest(
      'initialize',
      {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'wave-ide-vscode', version: '1.0.0' },
      },
      15_000,
    );
    this.sendRaw({ jsonrpc: '2.0', method: 'notifications/initialized' });
    this.log('MCP 握手完成');
  }

  public async callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult> {
    await this.ensureStarted();
    const res = await this.sendRequest<McpToolCallResult>('tools/call', {
      name,
      arguments: args,
    });
    return res || {};
  }

  public restart(): void {
    this.stopChild();
  }

  private stopChild(): void {
    const child = this.proc;
    this.proc = null;
    this.startPromise = null;
    this.rejectAllPending(`${this.name} 服务已重启`);
    if (!child) return;

    try {
      child.stdin?.end();
    } catch {
      // ignore
    }

    const pid = child.pid;
    setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) {
        if (process.platform === 'win32' && pid) {
          try {
            spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
              stdio: 'ignore',
              windowsHide: true,
            }).unref();
          } catch {
            child.kill();
          }
        } else {
          try {
            child.kill('SIGTERM');
          } catch {
            // ignore
          }
        }
      }
    }, 600).unref();
  }

  public dispose(): void {
    this.disposed = true;
    this.stopChild();
  }
}
