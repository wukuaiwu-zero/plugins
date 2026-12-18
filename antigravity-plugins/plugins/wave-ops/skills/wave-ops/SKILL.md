---
name: wave-ops
description: SHPMS 双仓（shpms-eplat-web + shpms-app）发版台账、安全单向合入与配权清单提取插件（Wave Ops）。当用户需要查看 PC/App 双仓分支状态矩阵、筛选已合 master 未合 base 的待发版分支、批量安全合入并跑 scan.mjs 质检、或提取 PC 端 v-has 五列表与 App 端宫格 role 配权清单时使用。
---

# Wave Ops

面向 SHPMS PC（`shpms-eplat-web`）与 App（`shpms-app`）双仓的一站式发版台账与配权清单工具，提供交互式面板与只读对话工具双通路：

1. **`open_ops_panel`**：打开 Wave Ops 交互面板（可选参数：`initialTab?: "branches" | "permissions"`、`days?: number`、`presetFilter?: string`），支持可视化勾选分支、批量单向合入（内网绕代理、`--no-ff`、自动 `scan.mjs` 质检门禁、脱敏冲突自动 `merge --abort` 保护）以及交互式提取/复制配权清单。
2. **`get_shpms_branch_matrix`**：只读返回 PC + App 双仓分支状态矩阵（可选参数：`days?: number`、`fetch?: boolean`、`author?: string`、`onlyUnmergedToBase?: boolean`），1 次调用即可替代多轮 Git 命令排查 `master`/`base` 合入与推送状态。
3. **`extract_shpms_permissions`**：只读提取指定分支（默认全部未合 `base` 分支）的 PC 端 `v-has` 五列表（`一级模块 | 二级模块 / 页面 | 路由 | 按钮名称 | v-has 权限码`）与 App 端首页宫格 `role` 及页内权限校验清单，返回结构化 JSON 与可直接复制的 Markdown 表格。

> 说明：具体业务功能开发、规范细节与 PC 端 `master` 脱敏冲突的人工处理，仍以现有技能 `shpms-eplat-web` 和 `shpms-app` 为准；Wave Ops 仅负责发版台账、安全合入流水线与静态配权提取。
