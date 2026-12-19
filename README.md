# Colab 算力面板（Antigravity 2.0 原生插件窗口 & 概览面板）

基于 Antigravity 2.0 官方 UI Extension（Sidecar）规范编写。插件主体零 `npm install` 依赖，直接复用 Antigravity 内置 Node.js 与 `sidecar_sdk`；一条命令 Loopback 登录另需官方 `google-colab-cli`／Python 环境。默认支持在**原生插件窗口**完整使用（无需 `DevToolsActivePort`），同时提供**一键「概览嵌入」开关**、**免 TUN 独立代理（含外部智能退让）**、**4 分钟独立后台保活**、**内置 AI MCP 抢算力接管**以及**一键热更新**。

当前增强版为 **v1.9.0**，位于 `main` 分支。新增 guest／添加账号页的「官方 CLI 登录」入口、全域 credential 覆盖确认，以及有 5 分钟速率限制的 early-401 强制刷新保护；同时保留 broker 账号 Terminal 重登、一条命令 Loopback 登录、Token Broker 自动续期、quota project 持久化及重定向防泄漏。已通过 **146 项完整合成回归**及 dry-run 打包；真实 Terminal／Google 授权端到端仍待用户操作验证。

![Colab 算力面板界面预览](assets/preview.png)

## 核心功能

- **OAuth 2.0 (PKCE) 一次登录、多账号切换；普通 `panel-oauth` 及官方 CLI broker 账号支持自动续期**：
  - 安全对接 Google Colab API 与会话后端，一次授权即可获取订阅等级、精确剩余算力单元（CU）与运行中实例，Token 仅存于本机。
  - **多账号管理、独立 OAuth 与一键切换**：主面板以纵向账号卡片列表清晰展示全部账号与 `当前使用` 状态，支持为不同账号分别绑定独立 `client_secret.json` 或复用默认凭证（旧版 `token.json` 自动迁移至 `accounts.json`）；右侧「概览」顶部内置轻量下拉切号器与总 CU 汇总；4 分钟后台保活自动错峰巡检所有已登录账号实例，运行中实例统一跨账号展示并标明所属账号。
  - Google 签发的 OAuth 令牌与实例代理凭证均约 60 分钟失效；普通 `panel-oauth` 账号使用自身 `refresh_token` 自动续期，`google-colab-cli-broker` 账号则通过本地 broker 调用官方 CLI 自动续期，面板不保存 refresh token（凭证轮换不会回收或重启云端实例）。
- **双模式原生界面（互不依赖第三方插件）**：
  - **原生插件窗口（零依赖）**：通过 Antigravity 右侧栏 **+ / ⋮ → Extensions → Colab 算力面板** 直接打开，不依赖 `DevToolsActivePort` 或 `agy-powertools`。提供清晰的剩余 CU 余额与消耗预估、RAM / GPU 显存与算力进度条、机房地区、运行时长与闲置倒计时、复制实例信息及一键释放。
  - **右侧「概览」嵌入（一键开关）**：面板内置 **概览嵌入** 拨动开关，可自动为 Antigravity 快捷方式写入或还原 `--remote-debugging-port=0` 启动参数（重启客户端后自动挂载到右侧「概览」底部）。内置**归属记录保护**：关闭时仅清理本插件修改过的快捷方式，外部（如 `agy-powertools` 或手动）已配置的参数保持原样，共存无冲突。
- **4 分钟独立后台保活 & 无干扰 WebSocket 心跳**：
  - Sidecar 后台每 4 分钟独立巡检一次，**关闭本插件窗口或右侧「概览」面板后仍持续生效**，保活开关状态自动持久化。
  - 对空闲（`idle`）Jupyter 内核静默发送轻量心跳（`_agy_keepalive = 1`，不写入历史），真正刷新 `last_activity` 以重置约 90 分钟闲置释放倒计时；对运行中（`busy`）内核仅发 `kernel_info_request` 探针，不干扰正在执行的训练任务。
- **自动低频排队抢算力**：
  - 支持所有可用 GPU / TPU / CPU 规格（`A100`、`H100`、`L4`、`T4`、`G4`、`V5E1`、`V6E1`、`CPU` 及标准/高内存）与自定义轮询间隔（15~300 秒，遇 429 自动退避），提供实时滚动日志与抢到算力后的声音提醒。
- **版本检测与一键热更新**：
  - 面板底部常驻 GitHub Release 检测与**一键热更新**（支持 SHA-256 校验、自动保留 `client_secret.json`，并在检测到未提交 Git 工作区时自动跳过覆盖保护）。
- **免 TUN 独立代理与外部智能退让**：
  - 移植零依赖 HTTP / HTTPS / SOCKS5 代理隧道引擎与 RFC 6455 WebSocket 代理隧道，覆盖 OAuth 续期、Colab API、CU 余额、实例资源监控、4 分钟内核 WebSocket 保活心跳及 GitHub 热更新，在设置页支持**一键自动检测**与**连通性测试**，保存后即时生效无需重启客户端。
  - **智能退让机制**：自动识别 `agy-powertools` 免 TUN（实时读取 `settings.json` 与进程标记）以及其他免 TUN 插件 / 启动器注入的进程代理环境变量（`HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`）；检测到外部免 TUN 时自动退让不重复开启本插件独立代理并直接复用该代理；未检测到且未开启独立代理时自动回退操作系统代理，不可用再直连。

## 内置 AI MCP 自动注入（`agy-colab-panel`）

插件通过内置 [mcp_config.json](mcp_config.json)、[mcp-server.mjs](sidecars/colab/mcp-server.mjs) 与配套 Skill [colab-sniper](skills/colab-sniper/SKILL.md)，自动向 Antigravity 对话注入 MCP 服务 `agy-colab-panel`（无需额外配置），通过本地 `bridge.json` 与面板共享同一份实时队列、保活调度器与 OAuth 会话：

| MCP 工具名 | 作用说明 |
| :--- | :--- |
| `colab_panel_overview` | 查询所有已连接账号摘要、订阅等级、精确剩余 CU 余额、活跃实例（含 RAM/GPU/空闲时长）、后台保活统计与抢算力进度（支持可选 `account` 参数） |
| `colab_accounts_switch` | 列出所有已配置 Colab 账号的实时余额摘要，或通过 `account`（邮箱或别名）切换当前激活账号 |
| `colab_panel_specs` | 列出当前或指定账号可申请的全部 GPU / TPU / CPU 规格（支持可选 `account` 参数） |
| `colab_sniper_start` | 启动后台排队抢算力（支持可选 `account` 绑定目标账号），与面板实时同步 |
| `colab_sniper_status` | 查看当前排队次数、最近错误、抢到的实例信息与最新日志 |
| `colab_sniper_stop` | 立即停止当前后台排队任务 |
| `colab_runtime_keepalive` | 开关 4 分钟后台保活，或立即对全部/指定账号活跃实例触发一次含 WebSocket 心跳的保活续期 |
| `colab_runtime_delete` | 一键释放指定账号或当前账号下的 Colab 运行时实例 |

### 推荐搭配 Google 官方 Colab MCP
建议同时搭配 Google 官方远程 MCP 服务使用：<a href="https://developers.google.com/colab/api/reference/mcp" target="_blank" rel="noopener noreferrer"><strong>MCP Reference: colaboratory.googleapis.com | Colab | Google for Developers</strong></a>（远程端点 `https://colaboratory.googleapis.com/mcp`）。
- **职责互补**：本插件（含内置 `agy-colab-panel` MCP）负责**查精确剩余 CU 余额、实时监控 RAM/VRAM、4 分钟后台保活、自动排队抢稀缺 GPU 以及一键释放**；官方 Colab MCP 则提供 `execute_code`、`create_session`、`list_runtimes` 等工具，让 AI 直接连上抢到的云端 GPU/TPU 实例运行 Python 代码。
- **凭证可复用**：两者底层对接同一个 `colaboratory.googleapis.com` 服务，下方配置的同一个 GCP 项目与 OAuth 权限范围两边可直接共用。

## 安装方式

### 方式一：下载 main 分支压缩包（推荐体验 v1.9.0）
下载 [main 分支 ZIP](https://github.com/Yat-mo/agy-colab-panel/archive/refs/heads/main.zip)，解压后将解压出的文件夹重命名为 `agy-colab-panel`，再复制到：
- macOS／Linux：`~/.gemini/config/plugins/agy-colab-panel`
- Windows：`%USERPROFILE%\.gemini\config\plugins\agy-colab-panel`

### 方式二：Git 克隆
macOS／Linux：
```bash
git clone --branch main https://github.com/Yat-mo/agy-colab-panel.git ~/.gemini/config/plugins/agy-colab-panel
```

Windows PowerShell：
```powershell
git clone --branch main https://github.com/Yat-mo/agy-colab-panel.git "$env:USERPROFILE\.gemini\config\plugins\agy-colab-panel"
```

> 上游 `cyscjl/agy-colab-panel` 的 `main` 分支和 Release 可能仍是旧版。使用 Loopback 登录、Token Broker、guest CLI 登录、面板 CLI 重新授权等增强功能前，请确认 `plugin.json` 中的版本为 **1.9.0**。

## 启用与打开
1. **重启 Antigravity**，让客户端扫描新插件目录与内置 MCP 服务。
2. 点击左侧栏 **Customizations → Installed**，确认 **Colab 算力面板**（`agy-colab-panel`）已开启。
3. 在对话窗口右侧栏通过 **+ / ⋮ → Extensions → Colab 算力面板** 直接打开完整插件窗口即可使用。
4. 如希望同时在对话右侧 **概览** 面板底部常驻显示，打开面板中的 **概览嵌入** 拨动开关（自动配置快捷方式启动参数，重启 Antigravity 后即自动挂载）。

## 普通面板 OAuth 凭证配置（可选）
> 如果使用下方推荐的 `colab-login.mjs` 一条命令登录，可跳过本节的手动 `client_secret.json` 配置，直接准备已启用 Colab API 的 quota project。本节适用于普通面板 OAuth 登录。
>
> **说明**：订阅、实例、规格三个接口均属于同一个 **Colab API (`colaboratory.googleapis.com`)**，无需额外开通其他 Google Cloud API；若遇到 `Request had insufficient authentication scopes` 报错，是因为 OAuth 权限范围（Scopes）未添加或网页登录时漏勾了细分权限框，请严格按以下步骤配置：

1. **启用 API**：前往 <a href="https://console.cloud.google.com/" target="_blank" rel="noopener noreferrer">Google Cloud Console</a> 选择或<a href="https://console.cloud.google.com/projectcreate" target="_blank" rel="noopener noreferrer">新建一个项目</a>，直达 <a href="https://console.cloud.google.com/apis/library/colaboratory.googleapis.com" target="_blank" rel="noopener noreferrer"><strong>启用 Colab API（<code>colaboratory.googleapis.com</code>）</strong></a> 页面并点击 **启用（Enable）**（也可在 <a href="https://console.cloud.google.com/apis/library" target="_blank" rel="noopener noreferrer">API 库</a> 中搜索 `colaboratory`）。
2. **配置 OAuth 授权页与测试用户**：打开 <a href="https://console.cloud.google.com/apis/credentials/consent" target="_blank" rel="noopener noreferrer"><strong>Google Auth Platform（品牌与授权配置）</strong></a> 完成初始化（用户类型选择 **外部 External**），随后在左侧 <a href="https://console.cloud.google.com/auth/audience" target="_blank" rel="noopener noreferrer"><strong>目标对象（Audience）</strong></a> 的 **测试用户（Test users）** 中添加你自己的 Google 邮箱。
3. **添加 OAuth 权限范围（Scopes）**：打开左侧 <a href="https://console.cloud.google.com/auth/scopes" target="_blank" rel="noopener noreferrer"><strong>数据访问（Data Access）</strong></a>，点击 **添加或移除范围（Add or remove scopes）**，在列表勾选或在底部 **手动添加范围（Manually add scopes）** 粘贴以下 3 项后点击 **添加 → 更新 → 保存**：
   ```text
   openid
   https://www.googleapis.com/auth/userinfo.email
   https://www.googleapis.com/auth/colaboratory
   ```
4. **创建桌面端凭证**：打开 <a href="https://console.cloud.google.com/apis/credentials/oauthclient" target="_blank" rel="noopener noreferrer"><strong>创建 OAuth 客户端 ID</strong></a>（或在 <a href="https://console.cloud.google.com/apis/credentials" target="_blank" rel="noopener noreferrer">凭证页面</a> 点击「创建凭证 → OAuth 客户端 ID」），应用类型选择 **桌面应用（Desktop app）**，创建后点击 **下载 JSON**（即 `client_secret.json`）。
5. **导入配置并授权登录**：点击面板右上角 **⚙ 设置图标**（或未配置时的 **前往配置 OAuth 凭证** 按钮），粘贴下载的 `client_secret.json` 全文保存（或直接将文件命名为 `client_secret.json` 放进 `%USERPROFILE%\.gemini\config\plugins\agy-colab-panel\`），返回主面板点击 **使用 Google 账号登录**。
   - **关键提醒**：浏览器跳转至 Google 授权页（提示未验证应用点「继续」后），在 **「选择应用可以访问哪些内容」** 页面，**务必勾选「全选」或勾选 Colaboratory 资源权限复选框**后再点「继续」，否则颁发的 Token 会缺少 Colab 权限。

## 一条命令 Loopback 登录并导入（推荐）

```bash
node colab-login.mjs \
  --data-dir "$HOME/.gemini/antigravity/sidecar_data/agy-colab-panel/colab/data" \
  --quota-project YOUR_PROJECT_ID
```

这条命令会自动打开浏览器；你在 Google 页面完成登录和权限确认后，authorization code 会通过 `127.0.0.1` 回调自动返回，**无需复制粘贴**，随后自动执行面板导入。你仍需在浏览器中确认 Google 授权，不是无人值守登录。

- `--data-dir PATH`：必须与面板使用相同的数据目录；上面的 sidecar 路径是本机已观察到的示例。
- `--quota-project ID`：必需的 Google Cloud project ID，也可用 `COLAB_QUOTA_PROJECT`。必须是你拥有且已启用 `colaboratory.googleapis.com` 的项目；缺失或格式非法会在打开浏览器前中止。项目会保存到面板 `config.json` 和 broker 账号，后续 Colab 请求通过 `x-goog-user-project` 使用，不会发给 userinfo 或其他主机。
- `--python PATH`：显式指定官方 CLI Python；也可用 `COLAB_CLI_PYTHON`。
- `--config PATH`：自定义 public OAuth client 配置，默认依次使用 `~/.colab-cli-oauth-config.json` 和官方 CLI 内置配置。
- `--timeout SECONDS`：浏览器授权等待时间，默认 300 秒。
- `--no-open`：不自动打开浏览器，只打印授权 URL，适用于无图形界面环境。
- `--force`：同邮箱已有其他登录方式的面板账号时，明确允许替换。

**注意：成功登录会覆盖官方 CLI 当前 `google-colab-cli / oauth_token` 的登录态。** 新 credential 写入 keyring 前必须具有 refresh token、Colab 和 `userinfo.email` scope，并通过 Google userinfo（`email_verified === true`）及只读 Colab API 验证；state 不匹配或权限不足时中止，不写入 keyring，也不导入面板。

如果登录已成功但后面的面板导入失败，命令会明确报告“部分成功”：此时只需运行 `node import-official-cli.mjs --data-dir <相同目录>` 重试导入，不需要重复 OAuth。Helper 依赖官方当前的 `_save_token_to_keyring`，官方 CLI 升级后需重新审查。当前已通过合成 OAuth server 的完整 loopback、PKCE、state、权限和 keyring 测试，以及90项完整回归。**真实 Google 登录、keyring 写入、面板导入、broker 强制续期和重启后的 sidecar 认证均已验证通过**；此前缺少 quota project 的 `403 SERVICE_DISABLED` 已通过 `--quota-project` 修复。实现见 [Loopback 决策记录](docs/decisions/2026-12-19-loopback-one-click-login.md)。

## 从官方 `google-colab-cli` 导入并自动续期（Token Broker）

本分支通过**本地 token broker** 复用官方 `google-colab-cli --auth oauth2` 登录，无需手动创建 `client_secret.json`。**refresh token 和 client secret 始终留在官方 CLI，面板只保存短期 access token，并自动续期。** 不增加网页导入路由，也不会把长期凭据复制进面板。

### 使用步骤

1. 先在官方 CLI 完成默认 OAuth2 登录：
   ```bash
   colab usage
   ```
   按终端提示打开授权链接，并把 Google 显示的授权码贴回终端。
2. 在本插件根目录运行：
   ```bash
   node import-official-cli.mjs
   ```
   如果面板使用自定义数据目录，必须传入与面板相同的目录：
   ```bash
   node import-official-cli.mjs --data-dir /absolute/path/to/panel-data
   ```
3. 重新打开或刷新 Colab 面板。之后 access token 到期时，面板会通过 broker 自动换新；**不需要每次到期手工重导**。只有官方 CLI 切号、credential 被撤销、钥匙串锁定或网络持续失败时，才需要重新登录或导入。

### 凭据如何流动

1. Python helper 调用官方 `colab_cli.auth.get_credentials()`。官方代码负责 refresh、轮换及写回自己的 keyring；helper 阻止交互式登录，并只输出 `token + expiry_ms + scopes`。`expiry_ms` 使用 UTC epoch 毫秒，naive UTC 不会按本机时区再次偏移。
2. Node 严格只接收这三个字段，拒绝任何额外字段。**refresh token 和 client secret 不会传给 Node 或写入面板。**
3. 首次导入及每次 broker 续期都必须通过 Google userinfo（`email_verified === true`、邮箱与面板账号一致）和只读 `/v1beta/subscription` 验证。官方 CLI 切号或账号来源变化时中止，不覆盖新状态。
4. 保存的是官方原始 expiry，不额外提前或推迟；请求中途遇到 401 时走现有强制刷新重试，避免人工提前时间造成重复刷新风暴。

### 参数与安全边界

- `--data-dir PATH`：显式指定面板数据目录；否则依次使用非空白的 `ANTIGRAVITY_EXECUTABLE_DATA_DIR` 和与 `main.mjs` 相同的 `plugin_data/agy-colab-panel` fallback。空白显式参数不会覆盖环境目录；相对路径统一相对于 `home` 解析，不依赖各进程 CWD。
- `--quota-project ID`：Colab API 必需的 quota project，也可用 `COLAB_QUOTA_PROJECT` 或沿用面板 `config.json` 中已保存的项目；缺失或非法会在读取 credential 前中止。显式参数和环境变量都会持久化，供后续 broker 续期使用。
- `--python PATH`：显式指定官方 CLI 所用 Python；也可用 `COLAB_CLI_PYTHON`。普通 uv 安装会自动定位，uvx、Windows 或自定义 backend 仍可能需要显式指定。
- `--force`：仅同邮箱已有账号使用其他登录方式时才需要。旧的 `google-colab-cli-access-token` 账号可直接迁移到 broker，无需 `--force`；label、aliases 和非空 quota project 会保留。
- `accounts.json.broker.lock` 覆盖 helper、验证和写入的完整 broker 流程，跨进程异步等待，支持同上下文嵌套调用；获得锁后会重新检查 token 是否仍有效，避免重复刷新。
- `accounts.json.lock` 保护账号读取—修改—写入及冲突检查。 broker 写入只更新 token 字段，刷新期间修改的 label、aliases 等元数据不会被旧快照覆盖。
- 旧 broker 账号在加载时立即清理并持久化遗留的 refresh token／client secret；旧 `token.json` 不再读取或迁移，提交前删除。legacy mirror 只作 best-effort 派生，失败不误报权威账号写入失败。
- 普通面板刷新也检查 `auth_source` 和邮箱，已进行中的旧刷新不能在 broker 导入后重新写入长期凭据。普通面板 OAuth 登录明确标记 `auth_source=panel-oauth`。
- POSIX 私有目录强制 `0700`、凭据文件强制 `0600`；子进程不使用 shell，Token 不进入 argv、环境变量、日志或错误信息；超时立即返回并升级 SIGKILL，对外错误统一脱敏。
- 不会强行破坏其他进程的锁。崩溃遗留锁需在确认没有写入方后手动删除。

**使用限制：** 官方 CLI 自身的独立命令不会遵守面板的 broker 锁。不要让直接的 `colab` 登录／刷新命令与面板 broker 同时操作同一把钥匙串，每次只允许一个认证写入方，避免官方 keyring 的读取—刷新—写回发生竞态。

### Guest／添加账号「官方 CLI 登录」（v1.9.0，macOS）

在没有账号的 guest 页或「+ 添加账号」抽屉中，可选择「官方 CLI 登录」。该入口会打开 macOS Terminal 的官方 remote flow，授权码只在 Terminal 输入；成功写入 keyring 并读回后，面板再通过现有 import 流程验证权威邮箱和 Colab 权限，最后导入新账号。**没有新增网页 credential／authorization-code／import HTTP 路由。**

- 新登录会**覆盖官方 CLI 的全域 credential**。其他 broker 账号无法同时自动续期，同邮箱的其他登录方式也会被替换；前端必须显示警告并经用户确认，后端也要求 `confirm_replace_cli=true`，缺失时 fail closed。
- 新账号模式的 `running` 状态使用 `account_id=*`，不预绑定邮箱；但 import 仍必须取得 `email_verified=true` 的权威邮箱，并通过 Colab 只读验证，不能凭浏览器自报账号导入。
- 新模式会临时阻止所有 broker 后台刷新，避免新旧 credential 写入竞态；成功 outcome 使用 import 返回的已验证账号 ID。
- ordinary `panel-oauth` 和 `client_secret.json` 仍可选择，适合需要真正多账号并存的场景。当前 CLI 全域 credential 每次只保留一份，不适合当作多 broker 账号方案。

### Early-401 刷新保护（v1.9.0）

官方 Python 的 `get_credentials()` 在本地仍显示 `valid=true` 时会直接返回原 token，导致 Google 已拒绝的 access token 被反复使用。v1.9.0 增加独立的 `forceOfficialRefresh` 路径：

- 仅在 **HTTP 401 且账号为官方 CLI broker** 时启用；403 不触发强制轮换。
- 每账号最少间隔 **5 分钟**才允许一次强制刷新，避免轮换风暴。
- 强制刷新成功后必须读回 keyring 并比较 access／refresh credential，失败不输出 token。
- 自然过期、普通 panel OAuth，以及**刚重新授权成功后的 import／broker 更新不额外强制轮换**。
- 当前已经返回 `invalid_grant` 的 grant 仍必须重新授权；此保护不能 revival 已失效的 grant，也不能保证 Google 日后不再撤销。

### 面板「重新授权」使用官方 CLI（v1.8.0，macOS）

对 `google-colab-cli-broker` 账号，主面板、账号管理及右侧 Overview 的「重新授权」会启动本机 **macOS Terminal**，运行官方 `google-colab-cli` 的 `_run_remote_flow`。请在 Terminal 打开 Google 授权链接，并把授权码**只贴回该 Terminal**；面板不需要也不会读取授权码，也不再要求 `client_secret.json`。

1. 点击前必须已有有效的 quota project，以及宿主注入的 `ANTIGRAVITY_SIDECAR_UI_TOKEN`；缺失任一项都会 fail closed，不启动 Terminal。
2. 官方 remote flow 返回新 credential 后，helper 先检查必要 scopes、refresh token，并通过固定的 Google userinfo 和 Colab 只读 endpoint 验证；userinfo 邮箱必须与目标账号完全一致。**全部通过后才覆盖官方 keyring**，验证地址不会被 `COLAB_LOOPBACK_*` 等环境变量改向。
3. 官方 `_save_token_to_keyring` 后还会读回并比较 credential，确认一致后才写入无凭据的 `success` 状态文件。面板随后复用现有 broker 再次验证邮箱一致性和 Colab 权限，再更新短期 access token；refresh token 和 client secret 仍不进入面板。
4. 每次点击使用随机 `.cli-reauth-*` 目录（`0700`）和 allow-list 状态文件（`0600`）。Python 启动后先写 `pid/lstart/executable` 身份文件，AppleScript 等待该文件才确认启动；取消时比较同一 PID 的启动时间和可执行文件，**不做命令行子串匹配**，PID 重用也不会被误杀。确认原进程退出后才清理目录，无法确认则保留现场。pending-start 也可取消，切号、改名、移除会检查该窗口。前端按 `cancelled`／`success`／`error` 分别展示，success 先于 cancel 不会误报取消。既有刷新先等待完成，旧 callback 按 generation 失效。
5. 首版仅支持 macOS Terminal；其他平台静态拒绝该按钮流程，仍可使用上方终端命令完成官方登录和 `node import-official-cli.mjs` 导入。

这里仍然**没有网页 credential／authorization-code／import HTTP 路由**。按钮只负责启动本机 Terminal 和监控本机状态文件，不是把 credential 通过网页传回侧栏。取消与外部 keyring 写入无法组成单一原子事务，因此代码在保存前后均检查取消状态，并在取消时确认 helper 进程退出，面板绝不导入已取消会话；这一点不伪装成绝对原子性。实现与验证边界见 [面板 CLI 重新授权决策记录](docs/decisions/2026-12-19-panel-official-cli-reauth.md)。

这是第三方适配，不是 Google 官方插件功能。Helper 为避免交互登录而封装官方当前的私有 `_run_remote_flow`，官方 CLI 版本变化后需要重新审查。当前已完成合成凭据测试，**真实 Google 账号、真实钥匙串和 Antigravity 宿主端到端仍未验证**。实现取舍见 [broker 决策记录](docs/decisions/2026-12-19-official-cli-token-broker.md) 和 [安全验收记录](docs/decisions/2026-12-18-security-review-and-cli-pivot.md)。

## 常见问题排查（FAQ）

### 1. 报错 `订阅 / 实例 / 规格: [PERMISSION_DENIED] Request had insufficient authentication scopes.`
该报错**不是**缺少其他 Google Cloud API，而是当前本地保存的 OAuth 访问令牌缺少 `https://www.googleapis.com/auth/colaboratory` 权限范围（常见原因：GCP「数据访问」未添加上述 Scope，或在浏览器 Google 授权页面漏勾了 Colaboratory 细分权限复选框）。解决步骤：
1. 确认已在当前 GCP 项目启用 <a href="https://console.cloud.google.com/apis/library/colaboratory.googleapis.com" target="_blank" rel="noopener noreferrer"><code>colaboratory.googleapis.com</code></a>，并在 <a href="https://console.cloud.google.com/auth/scopes" target="_blank" rel="noopener noreferrer"><strong>数据访问（Data Access）</strong></a> 中添加了 `https://www.googleapis.com/auth/colaboratory`、`https://www.googleapis.com/auth/userinfo.email`、`openid` 并保存。
2. 直接点击面板报错提示下方的 **重新授权** 按钮（或点右上角 **⚙ → 退出登录** 后重新登录），在网页弹出 **「选择 `<应用名>` 可以访问哪些内容」** 时，**确保勾选 Colaboratory 相关的权限复选框（或点全选）** 后再点击继续。（若网页未再次弹出权限勾选框，可前往 <a href="https://myaccount.google.com/connections" target="_blank" rel="noopener noreferrer">Google 账号第三方应用管理</a> 移除你自建的 OAuth 应用后再重新授权。）
> **注**：如果你登录时已勾选了权限框，只是当时忘了在 GCP 开启 `colaboratory.googleapis.com` API，去网页开启 API 后，普通 `panel-oauth` 账号会使用自身 refresh token 自动重试；broker 账号则会通过官方 CLI 自动续期，无需手动重导。

### 2. Token 自动续期会导致正在运行的 Colab 实例断开吗？
不会。凭证轮换**不会回收或重启云端实例**，显存与正在跑的训练进程都会继续运行。普通 `panel-oauth` 账号使用自身 refresh token 自动换新；broker 账号通过官方 CLI 自动换新短期 access token，面板不保存 refresh token。需注意：
- 自建 GCP OAuth 应用若处于「测试（Testing）」状态，Google 颁发的 `refresh_token` 约 **7 天**后会过期，届时重新登录一次即可；
- 后台保活仅防止约 90 分钟闲置断开，Colab 单次最长运行上限（Free 约 12h / Pro 约 24h）及 CU 耗尽仍会触发回收。

### 3. 开启「概览嵌入」会和 `agy-powertools` 等插件冲突吗？
不会。本插件支持不装 `agy-powertools` 独立使用；若同时安装了 `agy-powertools`，开启时会跳过已存在调试参数的快捷方式及 powertools 专用快捷方式，关闭时也**仅还原由本插件写入过的快捷方式**，不会误删外部配置。

### 4. 不开全局 TUN 也能获取 Colab 数据和保活吗？和 Powertools 等免 TUN 插件冲突吗？
可以，且互不冲突。本插件内置零依赖的 HTTP / HTTPS / SOCKS5 与 RFC 6455 WebSocket 代理隧道，按以下优先级自动路由：
1. **外部免 TUN 智能退让（最高优先级）**：若检测到 `agy-powertools` 已开启免 TUN（实时读取其 `settings.json` 与进程标记），或检测到其他免 TUN 插件 / 启动器向客户端注入了 `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`，本插件会自动退让，不重复开启独立代理并直接复用该代理；
2. **本插件独立代理**：未检测到外部免 TUN 时，可在面板右上角 **⚙ 设置 → 独立代理（免 TUN）** 中点击 **自动检测** 与 **测试连通** 并开启，保存后即时生效无需重启 Antigravity；
3. **系统代理自动回退 → 直连**：上述均未开启时，会自动探测操作系统代理尝试转发，不可达或未开启则自动直连。

## 更新日志

完整版本记录见 [CHANGELOG.md](CHANGELOG.md)。

### v1.9.0
- **guest／添加账号新增「官方 CLI 登录」**：Terminal 官方 remote flow，覆盖确认后读取 keyring 并验证导入；不新增 HTTP credential/import 路由。
- **early-401 强制刷新保护**：仅 broker 401 且每 5 分钟最多一次，强制刷新后读回 keyring；重新授权成功后不额外轮换。

### v1.8.0
- **官方 CLI broker 账号面板重新授权改用官方 CLI remote flow**：macOS Terminal 输入授权码，新 credential 预验证通过后才写 keyring，面板再经现有 broker 读取和更新；不新增 HTTP credential/import 路由。
- **补齐竞态与前端校验**：broker 抽屉不再误要求 `client_secret.json`；重新授权期间阻止后台刷新、切号、改名及另一套 OAuth，quota project 在整次流程中固定。

### v1.7.1
- **补齐 quota project 闭环**：`--quota-project`／`COLAB_QUOTA_PROJECT` 在浏览器或读取 keyring 前验证并持久化项目；Loopback 预验证、导入、broker 续期及统一 proxy 的 Colab 请求携带 `x-goog-user-project`，含项目的请求禁止跨源重定向，修复真实 `403 SERVICE_DISABLED`。

### v1.7.0
- **一条命令 Loopback 登录并导入**：自动打开浏览器、本机回调自动回收 authorization code，成功后自动导入面板，无需复制粘贴；加入 PKCE、state、实际 granted scopes、userinfo／Colab JSON 验证、超时进程清理及部分成功语义。

### v1.6.0
- **官方 CLI Token Broker 自动续期**：refresh token 和 client secret 留在官方 CLI，面板只保存短期 access token；加入 broker／账号锁、账号切换保护、旧凭据清理及跨进程并发防护。

### v1.4.1
- **实例 CU 费率改为仅展示 Colab 实时准确值**：彻底移除主面板与右侧「概览」面板中不准确的硬编码静态估算价格与美元折算，抢算力规格下拉框不再展示估算价；运行中实例仅在可唯一归属时展示 `/tun/m/ccu-info` 返回的实时精确 `CU/h` 速率，多实例并存或无实时数据时隐藏单台估算值，杜绝价格误导。

### v1.4.0
- **多 Google Colab 账号管理、独立 OAuth 凭证与跨账号后台保活**（PR #2 及增强）：支持 `accounts.json` 多账号存储与旧版 `token.json` 自动迁移，支持按账号独立配置 `client_secret.json`，主面板升级为纵向账号卡片列表，跨账号统一展示运行中实例并标明归属，4 分钟后台保活错峰巡检全部已登录账号；内置 MCP 新增 `colab_accounts_switch` 并支持跨账号直接指定非激活账号抢算力。
- **Antigravity 原生极简 UI 重构与性能优化**：统一暗/浅色中性视觉并适配窄屏宽度；右侧「概览」重构为「当前账号轻量下拉切换 + 多账号总 CU + 一键保活胶囊 + 跨账号实例 + 紧凑抢算力」；大幅优化侧边栏打开与概览渲染性能，消除高频回流与同步阻塞。
- **稳定性加固与工程化 CI/CD**：修复 OAuth 回调竞态、标题栏误挂载与 Windows 原子写文件冲突；新增全量语法/清单校验、18 项单元测试与 GitHub Actions 跨平台 CI / 自动发版打包工作流。

### v1.3.0
- **新增免 TUN 独立代理与外部智能退让**：移植零依赖 HTTP / HTTPS / SOCKS5 代理隧道引擎与 RFC 6455 WebSocket 保活隧道，覆盖 OAuth 续期、Colab API、CU 余额、实例资源监控、4 分钟内核 WebSocket 心跳与 GitHub 热更新。
- **支持一键自动检测与连通性测试**：设置页新增「独立代理（免 TUN）」卡片，自动探测系统代理、环境变量与常见本地代理端口（`7897` / `7890` / `10808` / `10809` / `1080` / `20171`），直连验证 `colaboratory.googleapis.com:443` 连通性与延迟，保存即生效无需重启。
- **智能退让与多插件兼容**：自动识别 `agy-powertools` 免 TUN 以及其他免 TUN 插件注入的进程代理环境变量，检测到即自动退让并直接复用，避免重复配置冲突；未开启时自动回退系统代理，不可用再直连。
- **加固 SOCKS5 兼容性**：在 `sidecar.json` 显式设置 `NODE_USE_ENV_PROXY=0`，避免外部注入 `socks5://` 代理环境变量时 Node.js 内置客户端报错。

## 调试日志
插件运行状态、4 分钟后台保活心跳、排队抢算力记录与 MCP 桥接日志均会实时写入 Sidecar 日志文件：
```text
%USERPROFILE%\.gemini\antigravity\sidecar_data\agy-colab-panel\colab\logs\sidecar.log
```

## 致谢
- 感谢上游作者 **cyscjl** 及各位贡献者奠定的 Colab 算力面板基础。
- 感谢 **google-colab-cli**、**google-auth-oauthlib** 等开源项目提供的认证与 OAuth 实现。
- 感谢所有测试、反馈和改进文档的朋友，也感谢你愿意阅读并安全使用本项目。

## 协议与链接
- **开源协议**：<a href="LICENSE" target="_blank" rel="noopener noreferrer">MIT License</a>
- **当前增强版**：<a href="https://github.com/Yat-mo/agy-colab-panel/tree/main" target="_blank" rel="noopener noreferrer">Yat-mo/agy-colab-panel · main</a>
- **上游项目**：<a href="https://github.com/cyscjl/agy-colab-panel" target="_blank" rel="noopener noreferrer">cyscjl/agy-colab-panel</a>
- **友情链接**：
  - <a href="https://github.com/WhiteBr1ck/agy-powertools" target="_blank" rel="noopener noreferrer">Agy Powertools</a> - Antigravity 2.0 本地增强插件（上下文与用量统计、多账号切换、额度估算、免 TUN 代理、第三方模型子代理）
  - <a href="https://linux.do/" target="_blank" rel="noopener noreferrer">LINUX DO</a> - 新的理想型社区
