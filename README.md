# Wave UniApp (macOS Cursor / VS Code 插件)

专为摆脱 HBuilderX 与多软件来回切换打造的极简工具箱：

- **免开 HBuilderX 编译 H5 到浏览器**：自动识别 `uni-cli`（Vue 2 / Vue 3）与老式 HBuilderX 非 CLI 工程，直接静默调用纯 Node 编译器并自动打开浏览器，全程不弹出 HBuilderX 界面。
- **一键打包 `.wgt` 热更资源包**：自动编译 App 生产包、读取 `manifest.json`（兼容 JSONC 注释）中的 `appid` 与版本号、严格按 DCloud 规范压缩内部文件生成 `${appid}.wgt` 并在 macOS Finder 中直接定位。
- **Git 常用快捷指令**：底部状态栏一键唤起「暂存+提交+推送」、Pull、Push、Fetch、切/建分支、Stash/Pop、近期 Log 与带二次确认的放弃修改。

## 本地打包与安装到 Cursor

```bash
pnpm install
pnpm run package
cursor --install-extension wave-uniapp-0.1.0.vsix
```

## 常用配置项（Cursor 设置搜索 `waveUniApp`）

- `waveUniApp.hbuilderxPluginsPath`：默认 `/Applications/HBuilderX.app/Contents/HBuilderX/plugins`（仅运行非 CLI 老工程时静默读取其内置 Node 编译器）。
- `waveUniApp.h5Port`：固定 H5 预览端口（`0` 为自动分配）。
- `waveUniApp.wgtOutputDir`：WGT 输出目录（默认 `unpackage/release`）。
- `waveUniApp.wgtFileNameTemplate`：文件名模板（默认 `${appid}.wgt`，支持 `${appid}` / `${name}` / `${version}` / `${date}`）。
- `waveUniApp.autoRevealWgtInFinder`：打包完成后自动在 Finder 中定位。
