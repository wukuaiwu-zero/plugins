import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';

export { applyDocumentTheme, applyHostStyleVariables };

export interface ToolCallResult {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}

export interface HostContextLike {
  theme?: 'light' | 'dark';
  styles?: {
    variables?: Parameters<typeof applyHostStyleVariables>[0];
  };
}

export interface HostBridge {
  readonly mode: 'vscode' | 'dsh' | 'mcp-app';
  connect(): Promise<void>;
  getHostContext(): HostContextLike | undefined;
  canSendMessage(): boolean;
  callServerTool(name: string, args: Record<string, unknown>): Promise<ToolCallResult>;
  openFile(absPath: string, line?: number): Promise<{ ok: boolean; message?: string }>;
  sendMessage(text: string): Promise<{ ok: boolean; feedback?: string }>;
  setOnToolResult(cb: (result: ToolCallResult) => void): void;
  setOnHostContextChanged(cb: (ctx: HostContextLike) => void): void;
}

interface MessageChannelLike {
  postMessage(message: unknown): void;
}

interface VsCodeWebviewApi extends MessageChannelLike {
  getState(): unknown;
  setState(state: unknown): void;
}

declare global {
  interface Window {
    acquireVsCodeApi?: () => VsCodeWebviewApi;
    __WAVE_PARENT_BRIDGE__?: boolean;
  }
}

function toFileUri(absPath: string): string {
  const normalized = absPath.replace(/\\/g, '/');
  const withLeadingSlash = /^[A-Za-z]:\//.test(normalized) ? `/${normalized}` : normalized;
  const encoded = withLeadingSlash
    .split('/')
    .map((seg, idx) => (idx === 1 && /^[A-Za-z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join('/');
  return `file://${encoded}`;
}

function createMessageBridge(
  channel: MessageChannelLike,
  mode: 'vscode' | 'dsh',
): HostBridge {
  let reqCounter = 0;
  let hostCtx: HostContextLike | undefined;
  let sendMessageSupported = false;
  let onToolResultCb: ((result: ToolCallResult) => void) | null = null;
  let onHostContextChangedCb: ((ctx: HostContextLike) => void) | null = null;
  let readyResolver: (() => void) | null = null;
  let readySettled = false;

  const pending = new Map<
    number,
    {
      resolve: (val: unknown) => void;
      reject: (err: Error) => void;
      timer: number;
    }
  >();

  window.addEventListener('message', (event: MessageEvent) => {
    const msg = event.data as Record<string, unknown> | undefined;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'wave:init') {
      const theme = msg.theme === 'light' || msg.theme === 'dark' ? msg.theme : undefined;
      hostCtx = { theme };
      sendMessageSupported = Boolean(msg.canSendMessage);
      if (readyResolver && !readySettled) {
        readySettled = true;
        readyResolver();
        readyResolver = null;
      }
      if (theme && onHostContextChangedCb) {
        onHostContextChangedCb({ theme });
      }
      return;
    }

    if (msg.type === 'wave:theme') {
      const theme = msg.theme === 'light' || msg.theme === 'dark' ? msg.theme : undefined;
      hostCtx = { ...(hostCtx || {}), theme };
      if (onHostContextChangedCb && theme) {
        onHostContextChangedCb({ theme });
      }
      return;
    }

    if (msg.type === 'wave:toolPush') {
      if (onToolResultCb && msg.result && typeof msg.result === 'object') {
        onToolResultCb(msg.result as ToolCallResult);
      }
      return;
    }

    if (
      msg.type === 'wave:toolResult' ||
      msg.type === 'wave:openFileResult' ||
      msg.type === 'wave:sendMessageResult'
    ) {
      const id = typeof msg.id === 'number' ? msg.id : -1;
      const entry = pending.get(id);
      if (!entry) return;
      pending.delete(id);
      window.clearTimeout(entry.timer);
      if (typeof msg.error === 'string' && msg.error) {
        entry.reject(new Error(msg.error));
      } else {
        entry.resolve(msg);
      }
    }
  });

  const postRequest = <T>(
    payload: Record<string, unknown>,
    timeoutMs = 12 * 60 * 1000,
  ): Promise<T> => {
    const id = ++reqCounter;
    return new Promise<T>((resolve, reject) => {
      const timer = window.setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error('宿主响应超时'));
        }
      }, timeoutMs);
      pending.set(id, {
        resolve: (val) => resolve(val as T),
        reject,
        timer,
      });
      channel.postMessage({ ...payload, id });
    });
  };

  return {
    mode,
    async connect() {
      if (readySettled) return;
      await new Promise<void>((resolve) => {
        const timer = window.setTimeout(() => {
          if (!readySettled) {
            readySettled = true;
            readyResolver = null;
            resolve();
          }
        }, 1500);
        readyResolver = () => {
          window.clearTimeout(timer);
          resolve();
        };
        channel.postMessage({ type: 'wave:ready' });
      });
    },
    getHostContext() {
      return hostCtx;
    },
    canSendMessage() {
      return sendMessageSupported;
    },
    async callServerTool(name, args) {
      const resp = await postRequest<{ result?: ToolCallResult }>({
        type: 'wave:callTool',
        name,
        args,
      });
      return resp.result || {};
    },
    async openFile(absPath, line) {
      const resp = await postRequest<{ ok?: boolean; message?: string }>(
        {
          type: 'wave:openFile',
          absPath,
          line,
        },
        15_000,
      );
      return { ok: Boolean(resp.ok), message: resp.message };
    },
    async sendMessage(text) {
      const resp = await postRequest<{ ok?: boolean; feedback?: string }>(
        {
          type: 'wave:sendMessage',
          text,
        },
        15_000,
      );
      return { ok: Boolean(resp.ok), feedback: resp.feedback };
    },
    setOnToolResult(cb) {
      onToolResultCb = cb;
    },
    setOnHostContextChanged(cb) {
      onHostContextChangedCb = cb;
    },
  };
}

function createMcpAppBridge(appInfo: { name: string; version: string }): HostBridge {
  const app = new App(appInfo, {});

  return {
    mode: 'mcp-app',
    async connect() {
      await app.connect();
    },
    getHostContext() {
      return app.getHostContext() as HostContextLike | undefined;
    },
    canSendMessage() {
      return Boolean(app.getHostCapabilities()?.message);
    },
    async callServerTool(name, args) {
      const res = await app.callServerTool({ name, arguments: args });
      return res as unknown as ToolCallResult;
    },
    async openFile(absPath) {
      try {
        const res = await app.request(
          {
            method: 'com.google.antigravity/toggle-aux-pane',
            params: { tabType: 'fileView', uri: toFileUri(absPath) },
          } as never,
          z.object({ isError: z.boolean().optional() }).passthrough(),
        );
        if (res?.isError) {
          return {
            ok: false,
            message: '当前全屏视图不支持分栏打开源码（在对话右侧面板中可直接打开）',
          };
        }
        return { ok: true };
      } catch {
        return { ok: false, message: '当前视图不支持打开宿主文件标签页' };
      }
    },
    async sendMessage(text) {
      await app.sendMessage({
        role: 'user',
        content: [{ type: 'text', text }],
      });
      return { ok: true };
    },
    setOnToolResult(cb) {
      app.ontoolresult = (result) => {
        cb(result as unknown as ToolCallResult);
      };
    },
    setOnHostContextChanged(cb) {
      app.onhostcontextchanged = (ctx) => {
        cb(ctx as unknown as HostContextLike);
      };
    },
  };
}

let cachedVsCodeApi: VsCodeWebviewApi | null = null;

export function createHostBridge(appInfo: { name: string; version: string }): HostBridge {
  if (typeof window !== 'undefined' && typeof window.acquireVsCodeApi === 'function') {
    if (!cachedVsCodeApi) {
      cachedVsCodeApi = window.acquireVsCodeApi();
    }
    return createMessageBridge(cachedVsCodeApi, 'vscode');
  }
  if (
    typeof window !== 'undefined' &&
    window.__WAVE_PARENT_BRIDGE__ === true &&
    window.parent &&
    window.parent !== window
  ) {
    return createMessageBridge(
      {
        postMessage(message: unknown) {
          window.parent.postMessage(message, '*');
        },
      },
      'dsh',
    );
  }
  return createMcpAppBridge(appInfo);
}
