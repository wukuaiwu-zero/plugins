# Wave 插件多 Agent 平台适配架构指南

> 本文档面向 **Wave UniApp** 与 **Wave GitLess** 的后续演进，系统梳理当前架构与 Antigravity 的耦合边界，并给出低成本适配 **Claude Code / Claude Desktop、Cursor、Codex、VS Code Copilot、Windsurf、Cline / OpenCode** 等多 Agent 平台的落地架构与分阶段改造路线。

---

## 1. 核心结论：为什么当前代码天然适合跨平台

当前 [antigravity-plugins/](../antigravity-plugins) 的设计已经基于开放标准 **MCP（Model Context Protocol）** 与 **MCP Apps（SEP-1865 / `@modelcontextprotocol/ext-apps`）**，**约 85% 的核心代码完全不依赖特定 Agent 宿主**：

- **核心业务引擎（100% 平台无关）**：
  - `wave-uniapp`：UniApp H5 编译、`.wgt` 热更打包与健康检查（`wgtHealth.ts`、`manifestVersion.ts`、`envConfig.ts`）、微信小程序编译、离线二维码（`qrcode.ts`）、无 Git 限制的通用项目运行器（`devRunner.ts`）。
  - `wave-gitless`：Git 分支图谱、Hunk 级局部暂存/撤销、逐行 Blame、提交历史高级检索、双分支发版对比、冲突处理与 Reflog 恢复（`gitHelpers.ts`、`ui/graph.ts`、`ui/diffView.ts`）。
- **协议底座（开放标准）**：
  - 后端是零外部运行时依赖的单文件 Node MCP Server（`server.cjs`，基于 `@modelcontextprotocol/sdk` + stdio JSON-RPC）。
  - 前端是单文件自包含 HTML/CSS/JS（`app.html`），不依赖外部 CDN。

**真正与 Antigravity 强绑定的部分只有 7 个轻量接触点**，抽离成适配层后即可一次开发、多平台分发。

---

## 2. 当前 Antigravity 耦合点精确盘点

| # | 耦合点 | 当前所在位置 | 说明 |
|---|--------|--------------|------|
| 1 | **插件目录与清单格式** | `antigravity-plugins/build.mjs`<br>`plugins/*/plugin.json`<br>`plugins/*/mcp_config.json` | 构建产物直接输出到 `~/.gemini/config/plugins/`，并使用 `${PLUGIN_ROOT}`、`${PLUGIN_DATA}` 占位符。 |
| 2 | **侧栏/全局入口元数据** | `src/wave-uniapp/server.ts`<br>`src/wave-gitless/server.ts` | `_meta['com.google.antigravity/ui'].entrypoints`（`aux_pane` / `global`）属于 Antigravity 私有扩展字段。 |
| 3 | **打开宿主文件标签页 RPC** | `src/wave-uniapp/ui/app.ts`<br>`src/wave-gitless/ui/app.ts` | 调用 `com.google.antigravity/toggle-aux-pane` 在侧边栏打开工作区文件。 |
| 4 | **工作区同步 Hook** | `plugins/*/hooks.json`<br>`plugins/*/hooks/sync-workspace.sh`<br>`src/shared/workspace.ts` | 通过 Antigravity 的 `SessionStart` / `PreInvocation` Hook 写入 `~/.gemini/data/wave-host-workspace.json`。（注：代码已同时支持标准 MCP `roots/list`） |
| 5 | **后台创建 AI 对话通道** | `src/wave-uniapp/server.ts` | `createAntigravityConversation()` 通过 `ANTIGRAVITY_LS_ADDRESS` + `ANTIGRAVITY_CSRF_TOKEN` 调用本地 ConversationService。 |
| 6 | **AI Commit CLI 依赖** | `src/wave-gitless/aiCommit.ts` | 优先查找并调用本机 `agy` CLI 生成提交信息。 |
| 7 | **UI 宿主能力与 OS 壳脚本** | `ui/app.ts`（`app.sendMessage`）<br>`build.mjs`（`run-server.sh`） | 依赖宿主支持 MCP Apps（SEP-1865）的 iframe 宿主桥；启动脚本与系统目录选择器目前面向 macOS + `bash`。 |

---

## 3. 主流 Agent 平台能力矩阵

在设计适配方案前，先看各平台在 6 个关键维度上的能力差异：

| 平台 | MCP Server 接入 | MCP Apps (`ui://` 内嵌 UI) | 指令/技能规范 | 工作区感知 | 推荐 UI 呈现形态 |
|------|-----------------|----------------------------|---------------|------------|------------------|
| **Antigravity** | 插件自动发现（`mcp_config.json`） | 原生支持（含 `aux_pane`/`global`） | `skills/*/SKILL.md` | MCP `roots/list` + Hooks | 原生 MCP App（侧栏 + 全局） |
| **Claude Desktop / Claude Code** | `claude_desktop_config.json` / `.mcp.json` | Claude 生态逐步支持 SEP-1865；CLI 端纯文本 | `CLAUDE.md` / `.claude/skills/` | MCP `roots/list` / `cwd` | 支持则内嵌 `ui://`，CLI 端自动降级本地 Web 面板 |
| **Cursor** | `.cursor/mcp.json` / `~/.cursor/mcp.json` | 暂不完整支持 `ui://` iframe | `.cursor/rules/` / `AGENTS.md` | MCP `roots/list` / `cwd` | **本地 Web 面板（浏览器 / Simple Browser）** 或 VSIX Webview |
| **Codex (CLI / IDE)** | `~/.codex/config.toml` | CLI 端无内嵌 iframe | `AGENTS.md` / `.agents/skills/` | `cwd` / MCP `roots/list` | **本地 Web 面板（自动打开浏览器）** |
| **VS Code (Copilot / Cline / Roo)** | `.vscode/mcp.json` | Copilot 支持 MCP Apps / 其他插件以文本为主 | `.github/copilot-instructions.md` / `AGENTS.md` | MCP `roots/list` | 支持则内嵌 `ui://`，否则本地 Web 面板 / VSIX Webview |
| **Windsurf / OpenCode 等** | 各自 `mcp_config.json` | 多数仅支持标准 MCP Tools | `AGENTS.md` / `SKILL.md` | `cwd` / 参数传入 | **本地 Web 面板（通用兜底）** |

> **关键洞察**：所有主流 Agent 平台都已经支持 **标准 MCP（stdio）**，真正的分水岭只有两点：
> 1. **是否支持 MCP Apps（`ui://` 嵌入式 UI）**；
> 2. **配置文件与 Skill 文件放哪、怎么安装**。

---

## 4. 目标架构：四层解耦 + 双通道 UI

建议将项目演进为「**核心无关 + 协议标准 + 桥接抽象 + 多宿主分发**」四层架构：

```mermaid
flowchart TD
    subgraph L1["Layer 1: 核心业务层 (纯 Node, 零平台依赖)"]
        CoreUni["core-uniapp\nH5编译 / WGT打包 / DevRunner"]
        CoreGit["core-gitless\nGit 图谱 / Diff / Hunk / Blame"]
        CoreShared["core-shared\n状态持久化 / 跨平台工具 / 路径发现"]
    end

    subgraph L2["Layer 2: 统一服务层 (单份后端)"]
        McpStdio["标准 MCP Server (stdio)\n对外暴露 Tools / Resources"]
        LocalWeb["内置轻量 Local Web Server (127.0.0.1)\n按需懒启动, 仅监听本机回环 + 随机 Token"]
    end

    subgraph L3["Layer 3: 统一前端 UI + HostBridge 抽象"]
        UiApp["统一前端视图 (Wave UniApp / Wave GitLess)"]
        Bridge["HostBridge 统一接口\ncallTool / openFile / sendToAgent / onTheme"]
        B1["McpAppBridge\n(Antigravity / SEP-1865 宿主)"]
        B2["WebSocket/HTTP Bridge\n(Cursor / Codex / Claude Code 等浏览器面板)"]
        B3["WebviewBridge\n(可选: VS Code / Cursor 原生扩展)"]
    end

    subgraph L4["Layer 4: 宿主适配与安装器 (adapters/)"]
        A1["Antigravity 插件包\nplugin.json + hooks + SKILL.md"]
        A2["通用 MCP / npm 包\nnpx wave-uniapp-mcp / wave-gitless-mcp"]
        A3["统一安装器 CLI\nnpx wave-plugins install --target=..."]
    end

    L1 --> L2
    McpStdio --> B1
    LocalWeb --> B2
    L1 -.-> B3
    B1 --> Bridge
    B2 --> Bridge
    B3 --> Bridge
    Bridge --> UiApp
    L2 --> L4
```

### 最核心的设计：**「双通道 UI」让一套前端覆盖 100% 平台**

目前最大的顾虑通常是：“Cursor / Codex / Claude Code 不支持 Antigravity 的 MCP App 侧边栏，难道要重写一套 UI？”

**完全不需要。** 只需要在前端抽象一层极薄的 `HostBridge`：

```ts
export interface HostBridge {
  readonly mode: 'mcp-app' | 'local-web' | 'vscode-webview';
  callTool<T = Record<string, unknown>>(
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ isError?: boolean; text?: string; data?: T }>;
  openFile(filePath: string, line?: number): Promise<boolean>;
  openExternalUrl(url: string): Promise<void>;
  sendPromptToAgent?(title: string, prompt: string): Promise<boolean>;
  onThemeChange(cb: (theme: 'light' | 'dark') => void): void;
}
```

运行时的自动路由策略：
1. **支持 MCP Apps 的宿主（Antigravity、支持 SEP-1865 的客户端）**：
   - 前端检测到 `window.parent !== window` 且 `app.connect()` 握手成功 → 使用 `McpAppBridge`，所有操作走原生的 `app.callServerTool()`，体验与现在完全一致。
2. **不支持 MCP Apps 的宿主（Cursor、Codex、Claude Code CLI、Windsurf 等）**：
   - 当 Agent 或用户调用 `open_uniapp_panel` / `open_gitless_panel` 时，MCP Server 在本机 `127.0.0.1` 随机端口懒启动一个微型 HTTP Server（附带一次性 session token 防 CSRF），直接提供**同一份 `app.html`**，并自动打开浏览器（或在返回的文本里给出本地 URL，供 IDE 内置浏览器打开）。
   - 前端检测到运行在普通浏览器环境 → 自动切换为 `LocalWebBridge`，通过 `fetch('/api/tool/:name')`（携带 token）调用后端**同一套工具处理函数**。
   - **结果**：零重复开发 UI，所有不支持 MCP Apps 的 Agent 平台立刻拥有完整的可视化面板（分支图谱、Hunk 暂存、一键运行项目、日志流、局域网扫码）。

---

## 5. 七大耦合点的具体改造清单

### 5.1 工具元数据与入口解耦
- **现状**：`server.ts` 硬编码了 `'com.google.antigravity/ui': { entrypoints: [...] }`。
- **改造**：
  - 保留标准字段 `ui: { resourceUri, visibility }`（兼容所有 SEP-1865 宿主）；
  - 通过启动参数 `--host=antigravity|generic`（或自动检测 `ANTIGRAVITY_*` 环境变量）决定是否附加 `com.google.antigravity/ui` 私有扩展字段，避免严格校验 schema 的客户端报警。

### 5.2 文件跳转（`toggle-aux-pane`）降级链
- **改造**：`HostBridge.openFile(absPath, line)` 按优先级自动降级：
  1. **Antigravity**：调用 `com.google.antigravity/toggle-aux-pane`。
  2. **Cursor / VS Code 生态**：检测 CLI 或 URL Scheme（`cursor://file/...`、`vscode://file/...`），或执行 `code -g <file>:<line>` / `cursor -g <file>:<line>`。
  3. **通用兜底**：调用系统默认编辑器打开或复制文件路径并提示用户。

### 5.3 工作区自动感知（摆脱 Hook 强依赖）
- **现状**：依赖 Antigravity 的 `hooks/sync-workspace.sh` 写入 `~/.gemini/data/wave-host-workspace.json`。
- **改造**：建立标准化的 5 级工作区解析优先级链（无需 Hook 也能自动联动）：
  1. 工具调用显式传入的 `projectPath` / `repoPath`；
  2. **标准 MCP `roots/list`**（`server.ts` 已有 `refreshMcpRootsIfSupported()`，Cursor / Claude / VS Code / Antigravity 均支持或正在支持）；
  3. 宿主 Hook 写入的共享文件（如果存在，兼容 Antigravity）；
  4. MCP Server 启动时的 `process.cwd()` 或环境变量 `WAVE_WORKSPACE`；
  5. 插件持久化的最近打开项目列表（`state.json`）。

### 5.4 AI 能力去 `agy` / Antigravity 绑定
涉及两处能力：**Wave GitLess AI Commit** 与 **Wave UniApp 一键 AI 修复报错**。
- **改造为统一的 `AiProvider` 策略链**：
  1. **标准 MCP Sampling（`sampling/createMessage`）**：优先探测客户端是否支持 MCP Sampling；若支持，直接向当前宿主模型请求生成（完全平台无关，无需额外 API Key）。
  2. **宿主原生对话通道**：
     - 在 MCP App 面板中支持 `message` 能力时，调用 `app.sendMessage()`；
     - 在 Antigravity 全局视图下，回退到 `createAntigravityConversation()`。
  3. **可配置的本机 CLI / 通用 OpenAI 兼容接口**：
     - 支持环境变量或面板设置：`WAVE_AI_PROVIDER=auto|sampling|cli|openai`；
     - CLI 模式自动探测 `claude` / `codex` / `agy` / 自定义命令；
     - API 模式支持任意 OpenAI Compatible Endpoint（`WAVE_AI_BASE_URL`、`WAVE_AI_API_KEY`、`WAVE_AI_MODEL`）。
  4. **无配置兜底**：把整理好的报错日志 / Git Diff Prompt 一键复制到剪贴板，用户直接粘贴到任意 Agent 对话框即可。

### 5.5 数据目录解耦（去 `~/.gemini` 硬编码）
- **现状**：`src/shared/workspace.ts` 默认目录为 `~/.gemini/data/...`。
- **改造**：
  - 优先读取 `--data_dir=<path>`；
  - 其次读取环境变量 `WAVE_DATA_DIR`；
  - 再次使用跨平台标准目录：
    - macOS：`~/Library/Application Support/wave-plugins/<name>`（或 `~/.wave-plugins/<name>`）
    - Linux：`$XDG_DATA_HOME/wave-plugins/<name>`（默认 `~/.local/share/wave-plugins/<name>`）
    - Windows：`%APPDATA%\wave-plugins\<name>`
  - 对已有 `~/.gemini/data/` 老数据做只读兼容迁移。

### 5.6 跨操作系统兼容（macOS / Linux / Windows）
如果要让 Windows 同事也能直接拉取使用，需改造 4 处：
1. **去掉 `bash` + `run-server.sh` 强依赖**：
   - 将入口改为直接由 `node` 执行（如 `"command": "node", "args": [".../server.cjs"]`），或通过 npm bin 入口（`npx -y wave-uniapp-mcp`），彻底摆脱 `.sh` 在 Windows 上的限制。
2. **目录选择弹窗跨平台化**：
   - macOS：`osascript`（现有实现）；
   - Windows：PowerShell `FolderBrowserDialog`；
   - Linux：`zenity` / `kdialog`；
   - 通用兜底：前端面板内置路径输入框 + 目录树浏览 API（`app_fs_list_dir`），任何系统都不怕弹窗不可用。
3. **打开目录 / 浏览器跨平台化**：
   - macOS：`open` / `open -R`；
   - Windows：`cmd /c start` / `explorer /select,`；
   - Linux：`xdg-open`。
4. **子进程管理（`devRunner.ts`）**：
   - 进程树终止在 POSIX 下用 `process.kill(-pid, 'SIGTERM')`，在 Windows 下补一条 `taskkill /pid <pid> /T /F` 兜底；
   - 包管理器在 Windows 下自动兼容 `npm.cmd` / `pnpm.cmd` / `yarn.cmd` / `bun.exe`。

### 5.7 指令文件与插件分发统一管理
不同平台对 Agent 指令（Skill/Rule）和 MCP 配置的目录约定不同，**不要手工维护多份副本**，建议以单一事实源（Single Source of Truth）自动生成：

```text
templates/
├── instructions/
│   ├── wave-uniapp.md        # 统一指令源（无平台前缀）
│   └── wave-gitless.md
└── manifests/
    └── capabilities.json     # 工具列表、版本、入口声明
```

通过构建脚本 `node build.mjs --target=<platform>` 自动生成各平台产物：

| 目标平台 | 生成的 MCP 配置位置 | 生成的指令/Skill 文件 |
|----------|---------------------|-----------------------|
| `antigravity` | `~/.gemini/config/plugins/<name>/mcp_config.json` | `plugins/<name>/skills/<name>/SKILL.md` |
| `claude-code` | `.mcp.json` 或 `~/.claude.json` | `~/.claude/skills/<name>/SKILL.md` |
| `cursor` | `~/.cursor/mcp.json` | `.cursor/rules/<name>.mdc` |
| `codex` | `~/.codex/config.toml` | `~/.agents/skills/<name>/SKILL.md` |
| `vscode` | `.vscode/mcp.json` | `.github/copilot-instructions.md` |
| `npm` | 发布为独立包 `@wave/uniapp-mcp`、`@wave/gitless-mcp` | 内置 CLI：`npx @wave/uniapp-mcp --install` |

---

## 6. 建议的演进路线图（按投入产出比排序）

建议按 4 个阶段渐进演进，**每一步都能独立交付、不破坏现有 Antigravity 体验**：

### 阶段 P0：最小改动，先让其他平台「能装、能用」（工作量小，收益最大）
- [ ] 重写根目录 `README.md`，补齐克隆、安装、各平台配置示例。
- [ ] 抽离前端 `HostBridge` 接口，在 `server.ts` 增加 **Local Web 兜底模式**（`--web-fallback` 或自动探测客户端能力）：不支持 MCP Apps 的平台调用 `open_*_panel` 时自动在浏览器打开同一套 `app.html`。
- [ ] 支持直接 `node server.cjs` 启动，不再强制依赖 `run-server.sh` 与 `~/.gemini` 目录。
- **达成效果**：Cursor、Codex、Claude Code、Windsurf 只要在各自 MCP 配置里填一行 `node .../server.cjs`，立刻就能用上完整的 Wave UniApp & Wave GitLess。

### 阶段 P1：跨操作系统 + 一键安装 CLI（解决别人上手门槛）
- [ ] 完成 Windows / Linux 适配（`taskkill`、跨平台打开文件/目录、前端路径输入兜底）。
- [ ] 新增统一安装器脚本（如 `node install.mjs --target=antigravity,cursor,claude-code,codex`），自动写入对应平台的 MCP 配置与 Skill 文件。
- [ ] 仓库支持通过 GitHub / Gitee Release 发布预构建包（或发布到 npm，实现 `npx` 零构建安装）。

### 阶段 P2：AI 能力平台无关化
- [ ] 抽象 `AiProvider`：优先走标准 MCP Sampling，其次支持配置 OpenAI 兼容 API 或多 CLI（`claude` / `codex` / `agy`），最后降级为一键复制 Prompt。
- [ ] 将 `wave-gitless/aiCommit.ts` 与 `wave-uniapp` 的报错修复统一接入 `AiProvider`。

### 阶段 P3：深度体验增强（按需）
- [ ] 按需维护极薄的 VS Code / Cursor 原生扩展壳（复用根目录已有的 Extension 脚手架），在编辑器原生 Webview 中通过 `WebviewBridge` 加载同一套前端 UI，实现比浏览器更顺滑的侧栏体验与编辑器深度跳转。

---

## 7. 未来改造时的架构红线（防回归约定）

1. **禁止在 `core-*` 模块引入任何宿主 SDK 或环境变量**（如 `ANTIGRAVITY_*`、`CURSOR_*`、`vscode`）。
2. **禁止在 UI 业务组件中直接调用 `app.callServerTool` 或 `com.google.antigravity/*`**，统一经由 `HostBridge` 转发。
3. **所有宿主特有能力必须做特性探测 + 优雅降级**（例如没有 `sendMessage` 时自动切换为「复制排查提示词」，没有 `toggle-aux-pane` 时自动切换为系统/IDE 打开文件）。
4. **任何新功能优先以标准 MCP Tool 形式暴露**，这样无论未来出现什么新 Agent 平台，只要它支持 MCP，都能零成本接入核心能力。
