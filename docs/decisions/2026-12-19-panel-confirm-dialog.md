# 面板「官方 CLI 登录」点了没反应：宿主吞掉 window.confirm（v1.9.1）

- 日期：2026-12-19
- 版本：`1.9.1`
- 分支：`main`
- 状态：已修，静态回归通过；本次登录由用户在 Terminal 完成

## 现象

用户在 Antigravity（agy）内的「Colab 算力面板」点「官方 CLI 登录」／guest「登录」按钮，界面完全无反应：不弹确认、不开 Terminal、`/api/auth/login` 也没有被调用。

## 根因（实测）

Antigravity 插件 webview 禁用宿主原生对话框：`window.confirm()` 不弹窗、直接返回 `false`，也不触发 CDP 的 `Page.javascriptDialogOpening`。

用 CDP 连到面板 iframe（`plugin://agy-colab-panel--colab-52168/`）实测：

- `typeof window.confirm === 'function'`
- 调用 `window.confirm('ALMA_PROBE_DIALOG')` → 立即 `returned:false`，无 dialog 事件

1.9.0 的 cli-new 流程先要求用户确认「覆盖官方 CLI 全域 credential」，确认结果为 false 时代码按「用户取消」处理：guest 按钮直接回到 idle（看起来毫无反应），添加账号抽屉只显示一行「已取消，未覆盖任何 credential」。所以整个登录根本没发出去。

## 修复

1. 主面板新增内置 DOM 确认弹层 `panelConfirm({ title, message, okText, cancelText }) → Promise<boolean>`（遮罩、Esc、点遮罩＝取消，与 `confirm` 语义一致）；guest 登录与添加账号两处 cli-new 确认改为 `await panelConfirm(...)`，确认后才带 `confirm_replace_cli=true`。
2. 右侧「概览」面板（`native-overview.mjs`）空间不足以承载覆盖全域 credential 的二次确认，cli-new 入口改为提示并引导回侧栏主面板，不再依赖宿主导窗；非 cli-new 的现有登录／重新授权流程不变。
3. 新增 `tests/panel-dialogs.test.mjs` 静态回归：禁止面板源码出现 `window.confirm(`，校验确认弹层存在、两处 `panelConfirm` 调用点仍在、`confirm_replace_cli = true` 仍只由确认分支设置。

## 边界

- 确认弹层只负责「是否继续」；真正的 credential 覆盖仍发生在官方 CLI 的 Terminal 授权之后，失败不写 keyring（沿用 1.8.0／1.9.0 的预验证与读回逻辑）。
- 宿主将来若放开原生对话框，本弹层仍可继续使用，不影响行为。
- 验收边界：`npm run check` 与全部 149 项测试通过；真实 Google 授权仍需用户在 Terminal 完成，本次由用户在本机 Terminal 执行。
