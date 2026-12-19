# Changelog

All notable changes to `agy-colab-panel` are documented in this file.

## [1.10.1] - 2026-12-19

### Added
- **按账号自动选择 quota project**：官方 CLI 登录时如果配置里的项目不属于新授权账号（`403 PERMISSION_DENIED`），helper 会用同一个 credential 调 `cloudresourcemanager` 列出该账号可见的 ACTIVE 项目，逐个项目带 `x-goog-user-project` 试打 Colab 只读接口，第一个可用的就自动写入这个账号（存进 `accounts.json`，以后 refresh 都用它），不需要手动填 Project ID。
- 若所有候选项目都返回 403 且属于 `colaboratory.googleapis.com` 未启用，helper 会在这一个项目上调用一次 `serviceusage ... :enable`，然后最多等 18 秒重试；启用结果会以 `DETAIL=colab_api_enable=<project>` 打印在 Terminal。

### Changed
- `official-cli-reauth.mjs` 的 success 状态允许可选的 `quota_project_id`（正则校验项目 ID），并把这个值传给 import/refresh，所以每个账号都用自己项目。
- broker token refresh 优先使用账号自己的 `quota_project_id`，只有缺失时才回退到全局配置（之前永远用全局，换号后第一次 refresh 就会 403）。
- helper 的错误状态可以带一个受限的 `detail`（只允许 `HTTP 5xx/2xx` + Google reason 白名单，如 `SERVICE_DISABLED`、`PERMISSION_DENIED`），面板错误提示会显示它，便于区分「项目没启用 API」和「项目不属于这个账号」。

### 验证边界
- 单元测试 151/151；自动发现与自动启用两条分支没有用真实 Google 账号端到端跑过（本机唯一账号的 refresh token 已被 Google 撤销）。

## [1.10.0] - 2026-12-19

### Added
- **Windows 支持官方 CLI 登录**：此前该入口只在 macOS 可用。Windows 上会生成 `launch.cmd` 并用 `cmd /c start` 打开一个独立控制台窗口（标题固定 `Colab Panel - official CLI auth`）运行 helper，`TEMP`/`TMP` 强制对齐 state dir 父目录，避免 helper 的 `tempfile.gettempdir()` 校验失败。
- `auth.focus-terminal` 增加 Windows 实现：用 PowerShell `AppActivate` 按窗口标题激活授权窗口。
- Python helper 增加 Windows 分支：跳过 POSIX 权限位校验（Windows 的 chmod 只切换只读标志），进程身份改用 `Get-Process` 的 `StartTime` + `Path`，与 Node 侧格式一致，取消时仍按 PID + 身份逐字段比对。

### Changed
- 启动确认改为平台无关的 `helper.pid` 轮询：Windows 的 `cmd /c start` 会立即以 0 退出，旧逻辑会把这个退出码当作「身份已生成」而误判 `TERMINAL_LAUNCH_FAILED`。
- 面板文案改为「终端窗口（macOS：Terminal／Windows：命令提示符）」，不再只写 macOS。

### 验证边界
- macOS：真实回归（确认弹层、Terminal 启动、身份轮询、取消清理）。
- Windows：只有单元测试覆盖 launcher 参数、`launch.cmd` 内容、不依赖 launcher 退出码、身份轮询与状态机；**没有在真实 Windows 机器上端到端跑过**。

## [1.9.2] - 2026-12-19

### Fixed
- **「請在 Terminal 授權」但用戶睇唔到 Terminal**：官方 CLI 流程靠 AppleScript 開 Terminal，視窗會被全屏 Space／其他窗擋住，看起來仍然係「點了沒反應」。等待授權時新增「顯示 Terminal」按鈕（`POST /api/auth/focus-terminal` → `osascript` 把 Terminal 帶到前台），並且 pending 狀態列不再只在有帳號時才顯示。
- **Terminal 啟動慢就被判失敗**：AppleScript 等 helper 身分檔只等 10 秒、Node 啟動超時 15 秒；Terminal 忙／剛由背景喚起時 python 起得慢，Node 先判 `TERMINAL_LAUNCH_FAILED` 並刪掉狀態目錄，helper 隨後一開就寫唔到狀態（Terminal 顯示 `REAUTH_ERROR=REAUTH_STATUS_WRITE_FAILED`）。現改為 AppleScript 等 30 秒、Node 啟動超時 35 秒。
- **TMPDIR 不一致導致 helper 拒絕狀態目錄**：Terminal 繼承的 `TMPDIR` 未必等於 sidecar 的 `os.tmpdir()`（例如 Antigravity 由其他 app 啟動時會帶住對方 env），helper 的 `tempfile.gettempdir()` 校驗就會失敗，Terminal 只顯示 `REAUTH_ERROR=REAUTH_STATUS_WRITE_FAILED`。現於 launcher 強制 `TMPDIR=<state dir 父目錄>` 再 exec python。

### 验证边界
- `npm run check`、`node --test`（150 項）全過；`focus-terminal` 只喺 macOS 執行，非 macOS 直接回錯誤。

## [1.9.1] - 2026-12-19

### Fixed
- **「官方 CLI 登录」点了没反应**：Antigravity 插件 webview 会静默吞掉 `window.confirm`（不弹窗、直接返回 `false`），1.9.0 的覆盖确认因此永远被判为「取消」，guest 登录和添加账号的 CLI 入口都卡在确认这一步、不会发出 `/api/auth/login`。主面板改用内置 DOM 确认弹层（`panelConfirm`，Promise<boolean>，支持 Esc／点遮罩取消），确认后才带 `confirm_replace_cli=true`。
- 右侧「概览」面板无法承载覆盖全域 credential 的二次确认，cli-new 入口改为引导回侧栏「Colab 算力面板」完成确认，不再依赖宿主导窗；概览注入脚本版本递增至 `1.21.0`。

### Added
- `tests/panel-dialogs.test.mjs`：静态回归，禁止面板源码再出现 `window.confirm`，并校验确认弹层、两处 `panelConfirm` 调用点与 `confirm_replace_cli` 强制确认仍在。

### 验证边界
- `npm run check`、`node --test`（149 项）全过；真实 Terminal／Google 授权仍由用户在 Terminal 完成。

## [1.9.0] - 2026-12-19

### Added
- guest／添加账号页新增「官方 CLI 登录」：macOS Terminal 官方 remote flow，明确确认全域 credential 覆盖后，读取 keyring 并通过权威邮箱／Colab 验证导入新账号。
- 新增 `official_cli_available` 状态，主面板及右侧 Overview 在支持的环境显示 CLI 入口；普通 OAuth 和 `client_secret.json` 保留。
- early-401 保护：仅官方 CLI broker 的 HTTP 401 可触发强制刷新，每账号最少间隔 5 分钟；刷新后必须读回 keyring。

### Security
- 新账号模式必须 `confirmReplace=true` 且前端显示覆盖警告；后端要求 `confirm_replace_cli=true`，缺失时不启动 Terminal。
- `running` 的 `account_id=*` 仅用于新账号模式；import 仍验证 `email_verified=true` 和 Colab 权限，`force=true` 仅在用户明确确认覆盖后使用。
- 新模式临时阻止所有 broker 后台刷新，成功 outcome 使用 import 返回的已验证账号 ID。
- 没有新增网页 credential／authorization-code／import HTTP 路由；自然过期、403 和重新授权成功后不额外强制轮换。

### Fixed
- 修复 broker 在 access token 提前失效但本地仍显示有效时，重复使用同一 token 的问题。
- 修复新账号 import 成功后 `lastOutcome.accountId` 仍为空的问题。
- 打包继续排除 `__pycache__`／`.pyc` 及凭据文件。

### 验证边界
- 全量 CI：146/146 测试通过，覆盖强制刷新参数、读回、失败不输出 token、5 分钟限制、新账号确认与 import、前端入口和无 HTTP credential 路由。
- 真实 Terminal／Google 授权端到端仍待用户操作，当前已失效的 grant 不会因本次修改自动恢复。

## [1.8.0] - 2026-12-19

### Added
- 官方 CLI broker 账号的面板「重新授权」现在启动 macOS Terminal 中的官方 `google-colab-cli` remote OAuth flow，不再要求面板 `client_id`／`client_secret.json`。
- 授权码只在 Terminal 输入；官方 keyring 写入成功后写无凭据的本机 `success` 状态文件，面板再通过现有 broker 读取、验证并更新短期 access token。
- 主面板、账号管理抽屉及右侧 Overview 同步显示 Terminal 授权、credential 验证和取消状态。

### Security
- 不新增网页 credential／authorization-code／import HTTP 路由；CLI 动作要求 `ANTIGRAVITY_SIDECAR_UI_TOKEN`，缺失时 fail closed。
- 新 credential 写入 keyring 前必须通过必要 scopes、refresh token、权威 userinfo 和 Colab 只读 API 验证，且 userinfo 邮箱必须与目标账号完全一致；验证 endpoint 固定为 Google，不允许环境变量改向。保存后还必须读回 keyring 一致才报告成功。
- 随机 `.cli-reauth-*` 目录强制 `0700`，状态文件强制 `0600` 且严格 allow-list；取消时按 PID 核对并终止 helper，确认退出后才清理本次目录，失败则保留现场且不误报成功。
- 重新授权期间阻止同账号后台刷新、账号切换、改名及另一套 OAuth 流程；既有刷新会先等待完成，旧 OAuth callback 按 generation 失效。pending-start 也可取消，切号／改名／移除会检查该窗口。非 macOS 首版静态拒绝，不声称跨平台支持。
- 前端按 `cancelled`、`success`、`error` 分别展示结果；success 先于 cancel 时显示完成，不误报取消。进程管理改为 Python 启动后写 `pid/lstart/executable` 身份文件，AppleScript 等待启动确认；取消时比较同一 PID 的启动时间和可执行文件，不做命令行子串匹配，PID 重用也不会被误杀。

### Fixed
- broker 账号在账号抽屉中不再被 `custom` 模式的前置校验误要求 `client_secret.json`。
- quota project 在启动 Terminal 前验证，并在整次流程中固定，避免中途配置变化导致验证与续期使用不同项目。

### 验证边界
- 合成测试覆盖 Terminal 参数、状态文件权限与字段、预验证失败不写 keyring、固定 endpoint、取消／超时清理、broker 强制刷新及错误脱敏。
- 已完成安装及宿主鉴权验证；真实 Terminal、Google OAuth、keyring 和 Antigravity 按钮端到端仍待用户操作，不以合成测试代替。

## [1.7.1] - 2026-12-19

### Added
- 新增 `--quota-project ID` 和 `COLAB_QUOTA_PROJECT`：在浏览器或读取 keyring 前验证 Google Cloud project ID，并将项目保存到面板 `config.json` 与 broker 账号，供后续自动续期使用。
- Loopback 预验证、官方 CLI 导入、broker 续期及统一 proxy 的 Colab 请求现在携带 `x-goog-user-project`；仅限 `colaboratory.googleapis.com`，不会发给 userinfo、token 或其他主机。

### Fixed
- 修复真实 Google 返回 `403 SERVICE_DISABLED` 时缺少 quota project 的问题。
- 环境变量方式导入也会持久化项目，避免后续 broker 刷新缺头；broker 同时支持账号项目和配置项目回退。
- 含 quota project 的 Colab 请求禁止跟随重定向，跨源清理列表同步加入 `x-goog-user-project`，防止项目 ID泄漏到其他主机。
- 独立 import 在读取 credential 或发起网络前拒绝缺失、非法项目 ID。

## [1.7.0] - 2026-12-19

### Added
- 新增 `node colab-login.mjs` 一条命令 loopback 登录：自动打开浏览器、本机回调自动回收 authorization code，成功后自动执行面板导入，无需复制粘贴授权码。
- 使用官方 `google-auth-oauthlib` 的 state、PKCE 和 loopback 实现；新 credential 写入官方 keyring 前必须通过 scope、refresh token、Google userinfo 和 Colab 只读 API 检查。
- 新增 `--data-dir`、`--python`、`--config`、`--timeout`、`--no-open` 和 `--force` 参数；浏览器未自动打开时仍显示授权 URL。

### Security
- Helper 只输出 `AUTH_URL`、`STATUS` 和静态 `ERROR` 代码，不输出授权码、token、响应正文或 traceback；Node 不转发原始 stderr。
- state 不匹配、缺少 Colab/userinfo.email scope 或没有 refresh token 时，在写入 keyring 和面板导入前中止。
- 登录成功但后续面板导入失败时明确报告部分成功，提示只需重跑 `node import-official-cli.mjs`，避免误导用户重复 OAuth。

## [1.6.1] - 2026-12-19

### Fixed
- 将内置 MCP server 从冗余的 `agy-colab-panel-sniper` 改名为 `agy-colab-panel`，使完整工具名符合宿主的64字符上限；原 `colab_runtime_keepalive` 的66字符名称会被新宿主拒绝。
- 配置、sidecar、Skill、README 和测试同步更新，并新增完整工具名长度回归检查。

## [1.6.0] - 2026-12-19

### Added
- 新增官方 CLI token broker 自动续期：过期的官方 CLI 账号会通过本地 Python helper 调用官方 `get_credentials()` 换新短期 access token，refresh token 及轮换仍由官方 CLI 持有，不复制进面板。
- 每次 broker 续期都验证 Google userinfo 邮箱与只读 Colab API，官方 CLI 切号或账号来源变化时中止，不同步覆盖。
- 旧的 `google-colab-cli-access-token` 账号可直接迁移到 `google-colab-cli-broker`，重新导入无需 `--force`。

### Security
- broker 的账号查询、邮箱/来源检查与写入使用同一账号锁事务；刷新期间账号被改动会中止，不覆盖新状态。
- Helper 输出仍严格限制为 `token + expiry_ms + scopes`，不接收 refresh token 或 client secret；交互登录、错误脱敏和硬超时保护保持不变。

## [1.5.0] - 2026-12-18

### Added
- 新增根目录 `import-official-cli.mjs` 及 Python helper：用户可在终端显式导入官方 `google-colab-cli --auth oauth2` 的**短期 access token**，无需手动创建 `client_secret.json`。
- 官方 Python 代码负责 refresh token 与轮换；Node／面板只接收 `token + expiry_ms + scopes`，不接收或保存 refresh token、client secret。到期后需重新导入，本版本不承诺自动续期。
- 导入前通过 Google userinfo（要求 `email_verified === true`）和只读 Colab API 验证身份与实际权限。

### Security
- 删除初版网页导入路由及 UI；数据目录解析与面板 fallback 一致，自定义目录需显式 `--data-dir`。
- 账号写入增加跨进程共享锁和原子替换，冲突检查与写入在同一锁事务内；不会强行破坏其他进程的锁，崩溃遗留锁需确认后手动处理。导入版不读取或迁移旧 legacy token 镜像，并在提交前删除且不重建；普通面板登录明确标记 `panel-oauth`。
- 替换其他登录方式的同邮箱账号必须显式 `--force`；旧 refresh token／client secret 会被清除，标签、aliases 和非空 quota project 保留。
- 错误统一脱敏，子进程超时立即返回并升级 SIGKILL；POSIX 私有目录强制 `0700`、凭据文件强制 `0600`。
- 修复空或纯空白 access token 被误判为未过期的问题，并新增双进程写入、失败不落盘和凭据泄漏测试。

## [1.4.1] - 2026-12-15

### Changed & Fixed
- **修正实例 CU 费率展示策略，仅保留 Colab 实时准确值**：
  - 彻底移除主面板（`sidecars/colab/index.html`）与右侧「概览」嵌入面板（`sidecars/colab/native-overview.mjs`）中不准确的硬编码静态估算价目表与美元折算估算，抢算力规格下拉框不再展示未经验证的估算价格。
  - 新增 `sidecars/colab/pricing.mjs`（`resolveLiveRuntimeRate`），仅当账号当前恰好运行 1 台活跃实例且 `/tun/m/ccu-info` 返回的 `assignmentsCount <= 1`、存在有效 `consumptionRateHourly` 时，在实例卡片上展示 Colab 后端返回的精确实时速率（`CU/h`）及基于实时速率计算的已耗 CU；多实例并存或无法唯一归属时不展示误导性单台估算值（账号总览区仍持续展示实时总消耗速率）。
  - 递增概览注入脚本版本至 `1.19.0`，并新增 `tests/pricing.test.mjs` 单元测试覆盖实时费率归属边界与无静态价目表回归校验。

## [1.4.0] - 2026-12-09

### Added
- **多 Google Colab 账号管理、独立 OAuth 凭证与跨账号后台保活**（PR #2 by `@xiaojinlucky` 及后续增强）：
  - 新增向后兼容的 `accounts.json` 多账号持久化存储并镜像同步 `token.json`，旧版单账号用户升级时自动迁移且首次联网自动补全真实邮箱去重。
  - 支持**按账号独立配置 `client_secret.json` / `quota_project_id`**（也可一键复用默认 OAuth 凭证），支持随时取消授权（`POST /api/auth/cancel`）。
  - 按账号隔离运行态（Token 刷新互斥锁、CU 余额缓存、概览快照、实例指标缓存）；4 分钟后台保活循环按 400ms 错峰巡检所有已登录账号的运行中实例。
  - 统一跨账号实例视图：主面板与右侧「概览」面板均汇总展示全部已连接账号的运行中实例，并标注实例所属账号与定向续期/释放操作。
  - 内置 MCP 新增 `colab_accounts_switch` 工具，并为 `colab_panel_overview`、`colab_panel_specs`、`colab_sniper_start`、`colab_runtime_keepalive`、`colab_runtime_delete` 增加可选 `account` 参数（支持直接用非当前选中账号抢算力与管理实例）。
- **工程化校验、单元测试与 CI/CD 流水线**：
  - 新增零依赖 `scripts/check.mjs`（全量 `.mjs` 语法、HTML 内联脚本、动态注入脚本与清单一致性校验）和 `scripts/package-release.mjs`（构建 `agy-colab-panel.zip` 与 `SHA256SUMS.txt`）。
  - 新增基于 Node 内置 `node:test` 的 18 项单元测试套件（覆盖多账号存储/迁移/解析、独立 OAuth 持久化、回调幂等防护、概览嵌入兼容层、更新器、启动器、代理校验与 MCP 工具清单）。
  - 新增 GitHub Actions 跨平台 CI（`.github/workflows/ci.yml`）与标签自动发版 CD（`.github/workflows/release.yml`）。

### Changed & Fixed
- **重构双面板视觉与多账号交互体验**（`sidecars/colab/index.html`、`sidecars/colab/native-overview.mjs`）：
  - 对齐 Antigravity 2.0 原生中性暗/浅色极简风格，主面板升级为纵向账号卡片列表（带 `当前使用` / `独立 OAuth` 标识与内联添加账号抽屉），修复窄宽度下的横向溢出与裁剪问题。
  - 右侧「概览」嵌入卡片升级为紧凑监控 + 快捷抢算力布局：顶部常驻当前账号轻量下拉切换器与多账号总 CU 汇总，中部展示跨账号运行中实例与一键保活切换胶囊，底部保留紧凑抢算力控件，移除多余 OAuth 表单。
- **侧边栏与概览性能优化**：
  - 消除「概览」嵌入层 `MutationObserver` 的高频强制布局回流，改为热路径零布局退出与 `180ms` 防抖；Windows 快捷方式检测改为后台异步刷新与 10 分钟缓存，彻底解除打开侧边栏卡顿。
  - 主面板改为缓存快照秒开首屏、DOM 签名差分跳过无效重绘与自适应轮询；`accounts.json` / `config.json` 引入 `mtimeMs` 内存缓存，并增加上游概览请求并发去重与保活开关快速返回。
- **加固右侧「概览」嵌入兼容性与挂载安全**：
  - 过滤顶部标题栏与交互按钮容器，杜绝概览面板关闭时误挂载到窗口标题栏；补齐多策略语义锚点、HTTP/HTTPS 回环目标识别、热升级脚本版本校验、`contenteditable` 聊天输入框兼容与 CSS 变量回退。
  - 修复点击概览账号下拉按钮后因 `innerHTML` 重绘触发 `document` 冒泡误关闭的问题。
- **稳定性与边界修复**：
  - 修复 OAuth 本地 `/callback` 回调在重复请求或 keep-alive 连接复用下触发 `Cannot read properties of null (reading 'port')` 的问题，新增端口缓存与单次幂等复用锁。
  - 修复 Windows 并发写入 JSON 临时文件名冲突与 `EPERM`/`EBUSY` 偶发重命名失败问题；`mcp-server.mjs` 改为动态读取 `plugin.json` 版本号。

## [1.3.0] - 2026-12-03

### Added
- 新增免 TUN 独立代理（HTTP / HTTPS / SOCKS5 与 RFC 6455 WebSocket 隧道）与外部免 TUN 智能退让机制。
- 设置页新增「独立代理（免 TUN）」卡片，支持一键自动检测本地代理与直连连通性测试，即时生效无需重启。
- 在 `sidecar.json` 显式设置 `NODE_USE_ENV_PROXY=0`，加固 SOCKS5 代理兼容性。

## [1.2.0] - 2026-12-03

### Added
- 新增完整原生插件窗口（Aux Pane）与独立的右侧「概览」面板嵌入开关，双面板实时同步。
- 重构原生面板 UI、新增设置子视图、使用说明与抢算力成功后的乐观实例即时展示。

## [1.1.0] - 2026-11-30

### Added
- 新增 4 分钟独立后台保活循环、Sidecar 调试日志与内置 AI MCP 抢算力控制接口（PR #1 by `@Weifeng2Wu`）。
- 新增 GitHub Release 自动检查与一键热更新机制（`updater.mjs`）。

## [1.0.0] - 2026-11-26

### Added
- 首个正式版本发布：Google Colab OAuth 2.0 (PKCE) 登录、精确剩余 CU 余额与实例资源监控、自动排队抢算力。
