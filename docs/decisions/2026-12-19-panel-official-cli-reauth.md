# 面板「重新授权」改用官方 CLI Remote Flow（v1.8.0）

- 日期：2026-12-19
- 版本：`1.8.0`
- 分支：`main`（已提交并推送）
- 状态：已安装，宿主鉴权与当前登录验证通过；真实 Terminal 按钮端到端待用户操作

## 用户请求与背景

用户明确要求：面板中的「重新授权」必须使用官方 CLI 那一套，并读取本机 CLI credential，不能再要求面板自己的 `client_secret.json`。

此前自定义 Loopback credential 曾反复出现 access token `invalid_token` 和 refresh token `invalid_grant`。为排除自定义流程兼容性，用户选择改用官方 `google-colab-cli` 自身的 `_run_remote_flow`。官方 remote flow 已在用户 Terminal 完成一次真实授权，keyring 于 `2026-12-19T09:42:18Z` 更新，tokeninfo 返回 200，并通过现有 `import-official-cli.mjs` 导入，Colab `/v1beta/subscription` 返回 200。

后续实测还完成了自然续期闭环：约 `2026-12-19T10:42Z` 到期后，官方 CLI 自动刷新成功，keyring 与面板 `accounts.json` 的 expiry 均推进到 `2026-12-19T11:42:38.477Z`，新 access token 的 tokeninfo 返回 200；面板仍只有短期 token，refresh token／client secret 为空。检查时未见 `09:42Z` 之后的新增 401 日志。这支持官方 remote flow 比旧 Loopback grant 更适合当前账号，但仍不能证明所有环境或未来都不会失效。

## 架构决定

v1.8.0 对 `google-colab-cli-broker` 账号启用以下流程：

1. 面板按钮调用现有、经过宿主认证的 `/api/auth/login`；后端识别 broker 账号，不进入 `panel-oauth`。
2. 后端要求非空白 `ANTIGRAVITY_SIDECAR_UI_TOKEN`、有效 quota project 和 macOS；缺失任一条件均 fail closed。
3. 每次点击创建随机 `.cli-reauth-*` 目录（POSIX `0700`）及 allow-list `running` 状态文件（`0600`），其中绑定目标 `account_id`。Python 在 cancel 检查前写 allow-list `helper.pid`，内容仅为 `pid`、`lstart`、`executable`；AppleScript 等待该身份文件出现才确认启动，Node 另有 15 秒启动超时。
4. 后端通过无 shell 的 `osascript` 参数调用启动 macOS Terminal，执行官方 Python 中的 `_run_remote_flow`。授权码只在该 Terminal 的官方 prompt 中输入，不进入面板、HTTP 请求、对话或日志。
5. 新 credential 返回后，先检查必要 scopes 和 refresh token，再通过固定的 Google userinfo 和 Colab `/v1beta/subscription` 验证。userinfo 返回的已验证邮箱必须与 running 中的目标账号完全一致，否则返回 `REAUTH_ACCOUNT_IDENTITY_MISMATCH`。验证地址显式传入，不受 `COLAB_LOOPBACK_*` 环境变量改向。失败时不覆盖官方 keyring。
6. 身份与权限全部预验证通过后，才调用官方 `_save_token_to_keyring`。保存后通过官方只读接口读回，并比较 access／refresh credential 等字段；读回失败或不一致都不写 `success`。
7. 面板轮询本机状态文件，看到 `success` 后调用现有 `refreshOfficialCliBrokerAccount({ forceRefresh: true })`，再次验证权威邮箱与原账号一致、Colab 权限及 quota project，然后只更新短期 access token。refresh token 和 client secret 始终留在官方 CLI。
8. 取消时先写 `cancel` 并等待启动确认，再比较同一 PID 的 `lstart` 和 `executable`；身份一致才发送 SIGTERM／必要的 SIGKILL，身份消失或变化视为原进程退出／PID 重用，绝不向新进程发信号。确认原进程退出后才清理目录，无法确认时返回 `CANCEL_FAILED` 且保留现场；若 `success` 已先写入，则按完成流程处理，不丢弃新 credential。非 macOS 首版静态拒绝，不声称跨平台支持。

## 安全边界

- **没有新增网页 credential、authorization-code 或 import HTTP 路由。** 按钮只启动本机 Terminal 并监控本机状态文件；不通过 HTTP 接收任何 code 或 token。旧的“`index.html` 必须与 HEAD 完全一致”测试已按用户新请求改为“路由/文件不存在＋UI 仅添加本机 Terminal 流程”的针对性断言，没有删除安全检查。
- 沿用 `2026-12-18-security-review-and-cli-pivot.md` 的应用层认证要求。CLI 动作在 UI token 缺失时拒绝；配置后由 `SidecarApp` 校验 `x-sidecar-token`。这只是对用户本次明确按钮请求的有限例外，不恢复已删除的网页导入路由。
- 状态文件严格检查文件类型、大小、POSIX 权限和 JSON 字段；额外 `token`、`access_token` 等字段会拒绝且不会触发 broker 读取。
- Terminal 启动参数使用 AppleScript `quoted form of`，子进程 `shell:false`；UI token 和任意敏感环境变量不转发给启动器。
- quota project 在启动前验证，并固定在整次会话中，避免中途配置变化导致预验证和 broker 续期使用不同项目。
- 目标账号身份是 keyring 覆盖前的硬性条件，不是保存后才发现的冲突；keyring 保存后还必须读回一致才允许报告成功。
- 启动 CLI 重登前通过 `cliReauthPendingStarts` 阻止新刷新并等待既有 refresh 结束。`oauthFlowGeneration` 使旧 OAuth callback 失效，token 交换、userinfo 等待后及配置／账号写入前均检查；所有副作用集中在最后检查后的无 await 区间。
- 重新授权期间阻止同账号后台刷新、账号切换、改名、移除前先取消，以及另一套 OAuth 流程，减少 keyring 和账号写入竞态。Overview 切号失败会回滚本地账号，取消／退出失败不再清空界面状态。
- 对外错误使用静态脱敏文案；上游异常正文、credential 和 authorization code 不返回前端。
- 普通 `panel-oauth`、既有 Loopback、独立 import 和 broker 功能保留，不回退。

## 取消与原子性的诚实边界

取消状态与外部 macOS keyring 写入仍不能组成单一原子事务。Python 在 cancel 检查前通过 `/bin/ps -p` 写入 `pid`、`lstart`、`executable` 身份文件；AppleScript 等待该文件出现才确认启动，Node 另有 15 秒超时。取消会先等待启动确认或超时，**确认前不终止 `osascript`**，再读取同一 PID 当前的 `lstart` 和 `executable` 与文件完全比较；测试使用真实的 `close(null, signal)` 语义锁定这一顺序。身份一致才发送信号，信号前再次比较；身份消失或变化视为原进程退出或 PID 重用，绝不向新进程发信号。整个过程不扫描进程表、不按命令行子串匹配路径，因此 shell、grep、`.evil` 路径碰撞和 PID 重用都不会被误判为本次 helper。

确认原进程退出后才清理目录。取消标记写失败、身份文件无效、启动超时或进程无法确认退出时返回错误，不删除现场、不声称成功。并发取消共用同一个 promise，避免重复信号。pending-start 使用可取消 registry，`auth.cancel` 会标记所有等待中的启动；refresh 等待结束后必须再次检查，才允许启动 Terminal，切号、改名和移除也有相同保护。

`applyCliReauthOutcomeToAuthState` 只把真实存在的 `authState.server` 视为浏览器 OAuth，`cancelled` 会显式清回 `idle` 并 reset，避免把本次 CLI 的遗留 pending 误判成另一个浏览器流程；纯函数测试同时覆盖有／无 OAuth server 的场景。

Python 在官方保存前后检查目录 inode、权限、`running` 和 `cancel`；已取消会话不会被面板导入。仍不能声称“取消瞬间与 keyring 写入之间绝对不会发生竞态”。若 `success` 已先写入，取消会转为处理已完成流程，前端按 `success` 显示“重新授权已完成”，而不是误报“已取消”；`cancelled` 与 `error` 也分别展示。若官方 credential 已保存而面板后续验证或状态写入失败，错误会明确提示这是部分成功，可运行 `node import-official-cli.mjs` 读取，无需重复 OAuth。

## 验证记录与剩余工作

- 合成测试覆盖非 macOS／缺失 UI token／缺失或非法 quota project 的 fail-closed、Terminal 参数、目录与文件权限、状态字段 allow-list、固定 Google endpoint、目标账号不一致、缺失 scope／refresh token／userinfo／Colab 验证失败不写假 keyring、null／stale keyring 读回失败、成功后 broker 强制刷新、启动确认与超时、PID／lstart／executable 身份及重用防护、取消失败保留现场、并发取消、success 先于 cancel、cancelled 后 authState 清理及错误脱敏。
- `npm run check` 通过。
- 全量 `npm run ci` 已通过：静态检查、136/136 测试及 dry-run 打包；最终安装包为 37 个文件。`git diff --check` 通过。
- 多轮独立复核提出身份、进程取消、既有刷新／callback 竞态、读回、pending-start 和 authState 问题，均已逐项修改；最终短巡审 PASS 见下方安装记录。
- 尚未通过新按钮完成真实 Terminal → Google → keyring → 状态文件 → broker → Antigravity 的完整端到端验证；安装后必须实际执行一次，不能只依赖合成测试。
- 官方 CLI 私有 `_run_remote_flow`／`_save_token_to_keyring` 可能随版本变化，升级官方 CLI 后必须重新审查。

## 安装与宿主验证（2026-12-19）

- 最终短巡审于 `2026-12-19T11:39:22Z` 返回 PASS，确认启动期取消 blocker 已关闭；此前的身份预验证、keyring 读回、pending-start、进程身份和 authState 问题均有对应回归。
- 安装包：`$HOME/Documents/Alma/2026-12-18/greeting/outputs/agy-colab-panel-cli-auth/agy-colab-panel/dist/agy-colab-panel.zip`，37 个文件，SHA-256 `3f430b1371279cb3b7a40b79f66ba85a0decdd69bbf24b2fd8850acad5708b4c`；已扫描无字节码、备份、对话或凭据文件。
- 安装前备份：`$HOME/Documents/Alma/2026-12-18/greeting/outputs/agy-colab-panel-cli-auth/backups/agy-colab-panel-pre-v1.8.0-20261219-194048`。
- 已安装到 `$HOME/.gemini/config/plugins/agy-colab-panel`。sidecar 热重载后 `/api/panel/status` 返回版本 `1.8.0`；无 token／错误 token 均返回 401，正确 token 返回 200；当前 broker 账号 `authenticated=true`、`login_state=idle`。
- 功能提交 `524fecf54ff5f2448c2c44b74382591fab213767` 已推送到 `publish/main`；远端 SHA 已核对一致。
- **尚未完成**：用户实际点击「在 Terminal 重新授权」并完成 Google 授权的端到端验收。不得把安装成功或合成测试写成该验收已完成。
