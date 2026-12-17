/**
 * DeepSeek Harness (dsh) Host plugin for WaveIDE.
 *
 * Manages lazy-started Wave UniApp & Wave GitLess MCP stdio server bridges and
 * exposes authenticated owner-only HTTP routes on `ctx.webServer` consumed by
 * the right-sidebar Client tabs (`./client.js`).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

export const name = 'wave-ide';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DIST_DIR = path.join(PACKAGE_ROOT, 'dist');

const VALID_KINDS = new Set(['wave-uniapp', 'wave-gitless']);
const MAX_JSON_BODY_BYTES = 8 * 1024 * 1024;

class McpServerBridge {
  constructor(kind, serverScriptPath, uiHtmlPath, dataDir, getExtraEnv) {
    this.kind = kind;
    this.serverScriptPath = serverScriptPath;
    this.uiHtmlPath = uiHtmlPath;
    this.dataDir = dataDir;
    this.getExtraEnv = getExtraEnv;
    this.proc = null;
    this.startPromise = null;
    this.rpcId = 0;
    this.stdoutBuffer = '';
    this.pending = new Map();
    this.disposed = false;
  }

  rejectAllPending(reason) {
    for (const [id, item] of this.pending.entries()) {
      clearTimeout(item.timer);
      item.reject(new Error(reason));
      this.pending.delete(id);
    }
  }

  handleStdoutLine(line) {
    const trimmed = line.trim();
    if (!trimmed) return;
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (typeof parsed.id === 'number') {
      const pending = this.pending.get(parsed.id);
      if (!pending) return;
      this.pending.delete(parsed.id);
      clearTimeout(pending.timer);
      if (parsed.error) {
        const msg = parsed.error.message || `MCP JSON-RPC error (${parsed.error.code ?? -1})`;
        pending.reject(new Error(msg));
      } else {
        pending.resolve(parsed.result);
      }
    }
  }

  sendRaw(payload) {
    if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) {
      throw new Error(`${this.kind} 后台服务未运行`);
    }
    this.proc.stdin.write(`${JSON.stringify(payload)}\n`, 'utf8');
  }

  sendRequest(method, params, timeoutMs = 12 * 60 * 1000) {
    const id = ++this.rpcId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error(`${this.kind} 请求超时 (${method})`));
        }
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try {
        this.sendRaw({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async ensureStarted() {
    if (this.disposed) {
      throw new Error(`${this.kind} 服务已关闭`);
    }
    if (this.proc && this.proc.exitCode === null && !this.proc.killed) {
      if (this.startPromise) await this.startPromise;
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

  async startInternal() {
    if (!fs.existsSync(this.serverScriptPath)) {
      throw new Error(`未找到后台服务文件：${this.serverScriptPath}，请先在 WaveIDE 目录执行 pnpm run build`);
    }
    fs.mkdirSync(this.dataDir, { recursive: true });

    const extraEnv = this.getExtraEnv();
    const childEnv = {
      ...process.env,
      ...extraEnv,
    };
    if (process.versions?.electron) {
      childEnv.ELECTRON_RUN_AS_NODE = '1';
    }

    const args = [
      this.serverScriptPath,
      `--data_dir=${this.dataDir}`,
      `--ui_html=${this.uiHtmlPath}`,
    ];

    this.stdoutBuffer = '';
    const child = spawn(process.execPath, args, {
      cwd: path.dirname(this.serverScriptPath),
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.proc = child;

    child.stdout?.on('data', (chunk) => {
      this.stdoutBuffer += chunk.toString('utf8');
      let idx = this.stdoutBuffer.indexOf('\n');
      while (idx >= 0) {
        const line = this.stdoutBuffer.slice(0, idx);
        this.stdoutBuffer = this.stdoutBuffer.slice(idx + 1);
        this.handleStdoutLine(line);
        idx = this.stdoutBuffer.indexOf('\n');
      }
    });

    child.stderr?.on('data', () => {
      // Keep stderr drained so the child process never blocks on a full pipe.
    });

    child.on('error', (err) => {
      if (this.proc === child) {
        this.proc = null;
        this.startPromise = null;
      }
      this.rejectAllPending(`${this.kind} 启动失败: ${err.message}`);
    });

    child.on('exit', () => {
      if (this.proc === child) {
        this.proc = null;
        this.startPromise = null;
      }
      this.rejectAllPending(`${this.kind} 后台服务已退出`);
    });

    await this.sendRequest(
      'initialize',
      {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'wave-ide-dsh', version: '1.0.0' },
      },
      15_000,
    );
    this.sendRaw({ jsonrpc: '2.0', method: 'notifications/initialized' });
  }

  async callTool(toolName, args) {
    await this.ensureStarted();
    const res = await this.sendRequest('tools/call', {
      name: toolName,
      arguments: args || {},
    });
    return res || {};
  }

  restart() {
    this.stopChild();
  }

  stopChild() {
    const child = this.proc;
    this.proc = null;
    this.startPromise = null;
    this.rejectAllPending(`${this.kind} 服务已重启`);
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

  dispose() {
    this.disposed = true;
    this.stopChild();
  }
}

function sendJson(res, status, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(body);
}

function sendHtml(res, status, html) {
  res.writeHead(status, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(html);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      total += buf.length;
      if (total > MAX_JSON_BODY_BYTES) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      try {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve(text ? JSON.parse(text) : {});
      } catch {
        reject(new Error('无效的 JSON 请求体'));
      }
    });
    req.on('error', reject);
  });
}

function findGitRepoRoot(dirPath) {
  try {
    let cur = path.resolve(dirPath);
    while (true) {
      if (fs.existsSync(path.join(cur, '.git'))) return cur;
      const parent = path.dirname(cur);
      if (parent === cur) return undefined;
      cur = parent;
    }
  } catch {
    return undefined;
  }
}

function isUniAppDir(dirPath) {
  try {
    return (
      fs.existsSync(path.join(dirPath, 'manifest.json')) ||
      fs.existsSync(path.join(dirPath, 'pages.json')) ||
      fs.existsSync(path.join(dirPath, 'src', 'manifest.json')) ||
      fs.existsSync(path.join(dirPath, 'src', 'pages.json'))
    );
  } catch {
    return false;
  }
}

function isNodePackageDir(dirPath) {
  try {
    return fs.existsSync(path.join(dirPath, 'package.json'));
  } catch {
    return false;
  }
}

function buildInjectedUiHtml(htmlPath) {
  if (!fs.existsSync(htmlPath)) {
    return `<!DOCTYPE html><html lang="zh-CN"><body style="font-family:sans-serif;padding:24px;color:#ccc;background:#1e1e1e">
      <h3>WaveIDE 界面资源缺失</h3>
      <p>找不到 <code>${htmlPath}</code>，请在 WaveIDE 目录运行 <code>pnpm run build</code> 后重试。</p>
    </body></html>`;
  }
  const rawHtml = fs.readFileSync(htmlPath, 'utf8');
  const bridgeTag = '<script>window.__WAVE_PARENT_BRIDGE__=true;</script>';
  if (/<head>/i.test(rawHtml)) {
    return rawHtml.replace(/<head>/i, `<head>\n  ${bridgeTag}`);
  }
  return `${bridgeTag}\n${rawHtml}`;
}

export function apply(ctx, config = {}) {
  const cfg = config && typeof config === 'object' ? config : {};
  const dataRoot =
    (typeof cfg.dataDir === 'string' && cfg.dataDir.trim()) ||
    process.env.WAVE_DATA_DIR?.trim() ||
    path.join(os.homedir(), '.wave-ide', 'dsh-data');

  let lastWorkspaceDir = '';

  const buildServerEnv = () => {
    const env = {};
    if (lastWorkspaceDir && fs.existsSync(lastWorkspaceDir)) {
      env.WAVE_WORKSPACE_FOLDERS = JSON.stringify([lastWorkspaceDir]);
    }
    if (typeof cfg.hbxPluginsPath === 'string' && cfg.hbxPluginsPath.trim()) {
      env.WAVE_HBX_PLUGINS_PATH = cfg.hbxPluginsPath.trim();
    }
    if (typeof cfg.wechatDevtoolsCli === 'string' && cfg.wechatDevtoolsCli.trim()) {
      env.WAVE_WECHAT_DEVTOOLS_CLI = cfg.wechatDevtoolsCli.trim();
    }
    if (typeof cfg.aiApiKey === 'string' && cfg.aiApiKey.trim()) {
      env.WAVE_AI_API_KEY = cfg.aiApiKey.trim();
    }
    if (typeof cfg.aiBaseUrl === 'string' && cfg.aiBaseUrl.trim()) {
      env.WAVE_AI_BASE_URL = cfg.aiBaseUrl.trim();
    }
    if (typeof cfg.aiModel === 'string' && cfg.aiModel.trim()) {
      env.WAVE_AI_MODEL = cfg.aiModel.trim();
    }
    return env;
  };

  const uiPaths = {
    'wave-uniapp': path.join(DIST_DIR, 'ui', 'wave-uniapp', 'app.html'),
    'wave-gitless': path.join(DIST_DIR, 'ui', 'wave-gitless', 'app.html'),
  };

  const bridges = {
    'wave-uniapp': new McpServerBridge(
      'wave-uniapp',
      path.join(DIST_DIR, 'servers', 'wave-uniapp-server.cjs'),
      uiPaths['wave-uniapp'],
      path.join(dataRoot, 'wave-uniapp'),
      buildServerEnv,
    ),
    'wave-gitless': new McpServerBridge(
      'wave-gitless',
      path.join(DIST_DIR, 'servers', 'wave-gitless-server.cjs'),
      uiPaths['wave-gitless'],
      path.join(dataRoot, 'wave-gitless'),
      buildServerEnv,
    ),
  };

  ctx.effect(() => () => {
    bridges['wave-uniapp'].dispose();
    bridges['wave-gitless'].dispose();
  });

  ctx.inject(['webServer'], (webCtx) => {
    const requireOwner = (peer, res) => {
      if (peer?.principal?.kind !== 'owner') {
        sendJson(res, 403, { code: 'forbidden', message: 'owner access required' });
        return false;
      }
      return true;
    };

    for (const kind of VALID_KINDS) {
      webCtx.effect(() =>
        webCtx.webServer.register({
          kind: 'exact',
          auth: 'required',
          path: `/wave-ide/ui/${kind}`,
          handler: async (req, res, peer) => {
            if (!requireOwner(peer, res)) return;
            if (req.method !== 'GET') {
              res.writeHead(405, { allow: 'GET' });
              res.end();
              return;
            }
            sendHtml(res, 200, buildInjectedUiHtml(uiPaths[kind]));
          },
        }),
      );
    }

    webCtx.effect(() =>
      webCtx.webServer.register({
        kind: 'exact',
        auth: 'required',
        path: '/wave-ide/api/tool',
        handler: async (req, res, peer) => {
          if (!requireOwner(peer, res)) return;
          if (req.method !== 'POST') {
            res.writeHead(405, { allow: 'POST' });
            res.end();
            return;
          }
          try {
            const body = await readJsonBody(req);
            const kind = typeof body.kind === 'string' ? body.kind : '';
            const toolName = typeof body.name === 'string' ? body.name : '';
            const rawArgs = body.args && typeof body.args === 'object' ? { ...body.args } : {};
            const workspaceDir =
              typeof body.workspaceDir === 'string' && body.workspaceDir.trim()
                ? body.workspaceDir.trim()
                : '';
            const syncWorkspace = Boolean(body.syncWorkspace);

            if (!VALID_KINDS.has(kind) || !toolName) {
              sendJson(res, 400, { error: '缺少有效的 kind 或 name 参数' });
              return;
            }

            if (workspaceDir && fs.existsSync(workspaceDir)) {
              lastWorkspaceDir = workspaceDir;
              if (syncWorkspace) {
                if (kind === 'wave-gitless' && toolName === 'app_get_overview' && !rawArgs.repoPath) {
                  const repoRoot = findGitRepoRoot(workspaceDir);
                  if (repoRoot) rawArgs.repoPath = repoRoot;
                } else if (kind === 'wave-uniapp' && toolName === 'app_get_state' && !rawArgs.projectPath) {
                  if (isUniAppDir(workspaceDir)) rawArgs.projectPath = workspaceDir;
                } else if (kind === 'wave-uniapp' && toolName === 'app_runner_state' && !rawArgs.projectPath) {
                  if (isNodePackageDir(workspaceDir)) rawArgs.projectPath = workspaceDir;
                }
              }
            }

            const result = await bridges[kind].callTool(toolName, rawArgs);
            sendJson(res, 200, { result });
          } catch (err) {
            sendJson(res, 200, {
              result: {
                isError: true,
                content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
              },
            });
          }
        },
      }),
    );

    webCtx.effect(() =>
      webCtx.webServer.register({
        kind: 'exact',
        auth: 'required',
        path: '/wave-ide/api/restart',
        handler: async (req, res, peer) => {
          if (!requireOwner(peer, res)) return;
          if (req.method !== 'POST') {
            res.writeHead(405, { allow: 'POST' });
            res.end();
            return;
          }
          bridges['wave-uniapp'].restart();
          bridges['wave-gitless'].restart();
          sendJson(res, 200, { ok: true });
        },
      }),
    );
  });
}
