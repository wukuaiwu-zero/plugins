---
name: wave-uniapp
description: 免开 HBuilderX 编译 uni-app H5 预览与打包 .wgt 热更资源包，并提供不限 Git 的通用前端/Node 项目一键运行面板。当用户要启动 uni-app 浏览器预览、打包 wgt、打开 UniApp 控制面板，或一键运行任意 package.json 项目的 npm/pnpm/yarn 脚本时使用。
---

# Wave UniApp (v1.0.0)

当用户需要运行 uni-app H5 预览、局域网真机扫码、打包 `.wgt` 热更资源包或编译微信小程序时，优先调用本插件提供的 MCP 工具（无需打开 HBuilderX 界面）：

- 打开交互面板：`open_uniapp_panel`（**务必优先传入当前工作区路径 `projectPath`**；支持 `initialTab: "uniapp" | "runner"`、`startDev`、`devScript`，传入非 uni-app 的 `package.json` 项目路径时自动切到「项目运行」页签）。
- 直接启动 H5：`start_uniapp_h5`（可选 `projectPath`、`port`）。
- 停止 H5 预览：`stop_uniapp_h5`（停止当前运行中的 H5 开发服务器）。
- 直接打包 WGT：`build_uniapp_wgt`（支持 `envProfile`: `"test"` / `"prod"` / `"default"`）。
- 获取状态与编译诊断：`get_uniapp_diagnostics`（只读返回当前 H5 / WGT / 微信小程序状态、编译报错诊断摘要与最近约 40 行日志，适合排查并修复编译报错）。

## v1.0.0 面板能力亮点
1. **可靠取消 WGT 打包 + 实时阶段进度**：支持在面板中随时取消打包并清理整个子进程树，确保还原 `config/index.js` 与原分支，实时展示 `switching_branch / compiling / zipping / restoring` 阶段、已耗时与历史平均耗时。
2. **发版前版本号核对与一键 `+1`**：展示 `manifest.json` 的 `versionName` / `versionCode`，提供 `+0.0.1` / `+0.1.0` 按钮（严格保留 JSONC `//` 与 `/* ... */` 注释与缩进），并在版本号与上次同类 WGT 相同时给出柔和提醒。
3. **WGT 自动体检与体积波动对比**：压缩完成后通过 `unzip -Z1` / `unzip -Zl` 校验根目录 `manifest.json`、统计文件总数与体积差值；单次暴涨 > 1 MB 时醒目警告并列出包内体积 Top 5 文件。
4. **H5 局域网真机扫码预览**：自动提取本机局域网 IPv4（`http://<lanIp>:<port>/`），在面板内以纯本地离线 SVG 生成二维码（无任何外网请求）。
5. **环境开机体检条**：静默检测 HBuilderX 内置 Node、`uniapp-cli` / `uniapp-cli-vite`、`zip`、Git 冲突与未还原备份，异常时展示精确排查入口。
6. **浅色/深色双主题适配 + 微信小程序编译**：完整适配 Antigravity 浅色与深色主题，并在辅助折叠区提供 `mp-weixin` 编译及微信开发者工具 CLI / Finder 定位能力。
7. **「项目运行」独立页签（不限 Git / 不限框架）**：自动扫描并支持手动选择任意包含 `package.json` 的项目目录，自动识别 `npm` / `pnpm` / `yarn` / `bun`，支持多项目同时运行、脚本下拉切换、本地 URL 检测与离线局域网扫码、实时日志输出与一键发给 AI 排错。
