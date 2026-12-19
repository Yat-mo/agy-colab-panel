# Colab 算力面板 · Antigravity 插件

> 在 Antigravity 里看清 Google Colab 的订阅、剩余算力（CU）和正在跑的实例；后台自动保活、自动抢稀缺 GPU；还能让对话里的 AI 直接调用这些能力。

一个基于 Antigravity 2.x 官方 UI Extension（Sidecar）规范的本地插件，插件名 `agy-colab-panel`。插件主体零 `npm install` 依赖，复用 Antigravity 内置 Node 与 `sidecar_sdk`；**所有凭据只存在本机**，不上传、不经过任何第三方服务器。

| 项目 | 说明 |
| :--- | :--- |
| 当前版本 | **v1.10.0**（增强版，`main` 分支） |
| 平台 | macOS / Windows / Linux（官方 CLI 终端登录：macOS、Windows；Linux 用 Loopback 或面板 OAuth） |
| 协议 | MIT |
| 上游基础 | [cyscjl/agy-colab-panel](https://github.com/cyscjl/agy-colab-panel) |

![Colab 算力面板界面预览](assets/preview.png)

## 功能

**账号与额度**
- Google OAuth 2.0（PKCE）登录，一次授权即可查看订阅等级与**精确剩余 CU**
- 多账号：主面板纵向账号卡片、独立 `client_secret.json`、一键切号与跨账号总 CU；旧版 `token.json` 自动迁移
- 三种登录入口：官方 `google-colab-cli` 登录、一条命令 Loopback、面板 OAuth
- 自动续期：普通账号用自身 refresh token；官方 CLI 账号走本地 broker，**refresh token 与 client secret 不进面板**

**实例监控与保活**
- 实时 RAM / VRAM / 算力进度、机房地区、运行时长、闲置倒计时
- 一键复制实例信息、一键释放运行时
- **4 分钟后台保活**（关掉面板窗口依然生效）：空闲内核发静默心跳刷新 `last_activity`；正在忙的内核只发探针，不打断训练

**排队抢算力**
- 覆盖 A100 / H100 / L4 / T4 / G4 / V5E1 / V6E1 / CPU 等规格，含标准与高内存
- 轮询间隔 15–300 秒可调，遇 429 自动退避，滚动日志 + 抢到后声音提醒

**两种界面形态**
- **原生插件窗口**（零依赖）：右侧栏 **+ / ⋮ → Extensions → Colab 算力面板**，不依赖调试端口
- **概览嵌入**（可选）：面板内一键开关，自动写入／还原 `--remote-debugging-port=0` 启动参数，重启后挂到右侧「概览」底部；关闭时只还原本插件改过的快捷方式，与 `agy-powertools` 等共存

**网络与更新**
- 内置零依赖 HTTP / HTTPS / SOCKS5 与 RFC 6455 WebSocket 隧道，覆盖 OAuth 续期、Colab API、CU 余额、实例监控、保活心跳与热更新
- **智能退让**：检测到外部免 TUN（`agy-powertools` 或注入的 `HTTPS_PROXY` / `HTTP_PROXY` / `ALL_PROXY`）就复用，不重复开启；否则回退系统代理，再不行直连
- 设置页支持一键自动检测与连通性测试，保存即生效
- GitHub Release 版本检测 + 一键热更新（SHA-256 校验，保留 `client_secret.json`）

**给 AI 用**
- 内置 MCP 服务 `agy-colab-panel`，AI 可直接查余额、切账号、抢卡、保活、释放

## 安装

### 环境要求
- Antigravity 2.x
- 普通 OAuth 登录：一个已启用 [`colaboratory.googleapis.com`](https://console.cloud.google.com/apis/library/colaboratory.googleapis.com) 的 Google Cloud 项目
- 官方 CLI 登录（可选，仅 macOS）：Python 环境 + `google-colab-cli`（`uv tool install google-colab-cli`，或按官方说明安装）

### 方式一：下载 ZIP（推荐）
下载 [main 分支 ZIP](https://github.com/Yat-mo/agy-colab-panel/archive/refs/heads/main.zip)，解压后把文件夹**改名为 `agy-colab-panel`**，放到：

- macOS / Linux：`~/.gemini/config/plugins/agy-colab-panel`
- Windows：`%USERPROFILE%\.gemini\config\plugins\agy-colab-panel`

### 方式二：Git 克隆

macOS / Linux：

```bash
git clone --branch main https://github.com/Yat-mo/agy-colab-panel.git ~/.gemini/config/plugins/agy-colab-panel
```

Windows PowerShell：

```powershell
git clone --branch main https://github.com/Yat-mo/agy-colab-panel.git "$env:USERPROFILE\.gemini\config\plugins\agy-colab-panel"
```

装完确认 `plugin.json` 里的版本为 **1.10.0**。上游 `cyscjl/agy-colab-panel` 的 `main` 仍是旧版，Loopback 登录、Token Broker、guest CLI 登录、面板 CLI 重新授权等功能只在增强版里。

### 启用
1. **完全退出并重新打开** Antigravity（不是只关窗口），让它扫描新插件目录
2. 左侧栏 **Customizations → Installed**，确认「Colab 算力面板」（`agy-colab-panel`）已开启
3. 对话右侧栏 **+ / ⋮ → Extensions → Colab 算力面板** 打开完整窗口

## 登录

三种方式任选一种，登录成功后可以再加账号（多账号各自独立）。

| 方式 | 平台 | 需要 | 适合 |
| :--- | :--- | :--- | :--- |
| 官方 CLI 登录 | macOS / Windows | `google-colab-cli` + Python | 不想自己建 GCP OAuth 应用，凭证由官方 CLI 保管 |
| 一条命令 Loopback | 全平台 | 自建 `client_secret.json` + quota project | 想账号完全掌握在自己手里 |
| 面板 OAuth | 全平台 | 自建 `client_secret.json` | 习惯点按钮登录，含 Windows / Linux |

### 方式 A：官方 CLI 登录（macOS / Windows，推荐）

面板「登录」→ **官方 CLI 登录**。确认覆盖提示后，本机会打开终端窗口并打印一条 Google 授权网址（macOS 是「终端／Terminal」，Windows 是一个标题为 `Colab Panel - official CLI auth` 的命令提示符窗口）：

1. 在浏览器打开该网址，用你自己的 Google 账号同意
2. 把 Google 显示的**授权码粘贴回 Terminal** 并回车
3. Terminal 提示成功后回到面板，插件会自动读取 keyring 并导入账号

注意：
- 授权码**只在 Terminal 输入**，不会经过面板、日志、对话或任何 AI
- 新 CLI 登录会覆盖官方 CLI 的全域 credential，其他 broker 账号无法同时自动续期
- 需要提供 quota project（已启用 Colab API 的 GCP 项目 ID）
- 终端窗口被别的窗口挡住时，面板上有「**显示 Terminal**」按钮（Windows 按窗口标题激活）；始终看不到就到任务栏切换过去
- 整个流程 10 分钟超时，超时会清理临时状态，不会写入 credential

### 方式 B：一条命令 Loopback 登录

```bash
node colab-login.mjs \
  --data-dir "$HOME/.gemini/antigravity/sidecar_data/agy-colab-panel/colab/data" \
  --quota-project YOUR_PROJECT_ID
```

自动打开浏览器，`127.0.0.1` 回调自动回收 authorization code，**无需复制粘贴**，成功后自动导入面板。

- `--data-dir`：必须与面板使用同一个数据目录（macOS 默认见下方「数据与隐私」）
- `--quota-project`：必需，也可用 `COLAB_QUOTA_PROJECT`；必须是已启用 `colaboratory.googleapis.com` 且属于你的项目
- `--python` / `--config` / `--timeout` / `--no-open` / `--force`：见脚本 `--help`

登录成功同样会覆盖官方 CLI 当前登录态；新 credential 写入 keyring 前必须带 refresh token、Colab 与 `userinfo.email` scope，并通过 userinfo（`email_verified === true`）与只读 Colab API 验证，任何一步失败都不写 keyring。若「OAuth 成功但面板导入失败」，只需重跑 `node import-official-cli.mjs --data-dir <同一目录>`，不必重新授权。

### 方式 C：面板 OAuth（`client_secret.json`）

1. 在 Google Cloud Console **启用 Colab API**（`colaboratory.googleapis.com`）
2. 配置 OAuth 授权页（用户类型 **外部**），在**测试用户**里加上你自己的 Google 邮箱
3. **数据访问 → 添加范围**，加入这三项后保存：
   ```text
   openid
   https://www.googleapis.com/auth/userinfo.email
   https://www.googleapis.com/auth/colaboratory
   ```
4. **创建凭证 → OAuth 客户端 ID → 桌面应用**，下载 JSON（即 `client_secret.json`）
5. 面板右上角 **⚙ 设置** 粘贴 JSON 全文保存，回主面板点登录

**关键**：浏览器授权页的「选择应用可以访问哪些内容」里，务必勾上 **Colaboratory** 相关权限（或全选）再继续，否则 Token 缺少 Colab scope，会报 `insufficient authentication scopes`。

### 从官方 CLI 导入（Token Broker）

已经用官方 CLI 登录过，只想让面板接管：

```bash
colab usage                       # 先在官方 CLI 完成 OAuth2 登录
node import-official-cli.mjs      # 默认数据目录
node import-official-cli.mjs --data-dir /absolute/path/to/panel-data
```

之后面板只保存短期 access token，到期由 broker 自动换新；只有官方 CLI 切号、credential 被撤销、钥匙串锁定或网络持续失败时才需要重新导入。

## 自动续期与实例稳定性

- 凭证轮换**不会回收或重启云端实例**，显存和训练进程继续跑
- 普通 `panel-oauth` 账号：用自己的 refresh token 换新
- `google-colab-cli-broker` 账号：通过本地 broker 调用官方 CLI 换新短期 token；HTTP 401 时可触发强制刷新，每账号最少间隔 5 分钟，刷新后必须读回 keyring
- 自建 GCP 应用若处于「测试」状态，refresh token 约 **7 天**过期，重新登录一次即可
- 后台保活只解决「约 90 分钟闲置断开」；Colab 单次运行上限（Free 约 12h / Pro 约 24h）与 CU 耗尽仍会回收实例

## 内置 MCP 与 Skill

插件通过内置 `mcp_config.json`、`sidecars/colab/mcp-server.mjs` 与 Skill [colab-sniper](skills/colab-sniper/SKILL.md) 自动注入 MCP 服务 `agy-colab-panel`（无需额外配置），经本地 `bridge.json` 与面板共享同一份队列、保活调度器和 OAuth 会话。

| 工具 | 作用 |
| :--- | :--- |
| `colab_panel_overview` | 账号摘要、订阅等级、精确剩余 CU、实例资源与保活统计、抢卡进度 |
| `colab_accounts_switch` | 列出各账号实时余额，或切换当前激活账号 |
| `colab_panel_specs` | 列出可申请的 GPU / TPU / CPU 规格 |
| `colab_sniper_start` | 启动后台排队抢算力（可指定账号） |
| `colab_sniper_status` | 排队次数、最近错误、抢到的实例与日志 |
| `colab_sniper_stop` | 停止排队 |
| `colab_runtime_keepalive` | 开关保活，或立即对实例触发一次含 WebSocket 心跳的续期 |
| `colab_runtime_delete` | 释放指定账号或当前账号的运行时 |

**搭配 Google 官方 Colab MCP**（远程端点 `https://colaboratory.googleapis.com/mcp`）：本插件负责**看余额、监控、保活、抢卡、释放**，官方 MCP 负责 `execute_code` / `create_session` / `list_runtimes`，让 AI 直接连上抢到的 GPU 跑代码。两者对接同一个 `colaboratory.googleapis.com`，GCP 项目与 OAuth scope 可以共用。参考：[MCP Reference: Colab](https://developers.google.com/colab/api/reference/mcp)。

## 常见问题

**1. 报 `PERMISSION_DENIED: Request had insufficient authentication scopes`**
不是缺别的 API，是这个 Token 缺 `https://www.googleapis.com/auth/colaboratory`。确认 GCP 已启用 `colaboratory.googleapis.com` 且数据访问里加了这个 scope，然后点报错下方的**重新授权**（或 ⚙ → 退出登录再登），在授权页**勾上 Colaboratory 权限**。若授权页不再弹勾选框，可先去 [Google 账号第三方应用](https://myaccount.google.com/connections) 移除自建应用再授权。

**2. 续期会让正在跑的实例断开吗？**
不会，见上面「自动续期与实例稳定性」。

**3. 开「概览嵌入」会和 `agy-powertools` 冲突吗？**
不会。本插件可以完全不装 powertools；同时装了的话，开启时跳过已存在调试参数的快捷方式，关闭时只还原自己改过的那一个。

**4. 不开全局 TUN 也能用吗？**
能。路由优先级：外部免 TUN（powertools 等）→ 本插件独立代理 → 系统代理 → 直连。设置页有自动检测与连通性测试。

**5. macOS 上点了登录没反应 / 看不到 Terminal？**
先看面板是否已经进入「请在 Terminal 授权」状态，再按「**显示 Terminal**」。如果 Terminal 里只有 `REAUTH_ERROR=REAUTH_STATUS_WRITE_FAILED`，通常是环境变量或临时目录异常，把 Terminal 窗口内容发出来即可定位。

## 数据与隐私

| 内容 | 位置（macOS） |
| :--- | :--- |
| 面板数据（账号、配置、代理设置） | `~/.gemini/antigravity/sidecar_data/agy-colab-panel/colab/data` |
| 运行日志 | `~/.gemini/antigravity/sidecar_data/agy-colab-panel/colab/logs/sidecar.log` |

Windows 对应 `%USERPROFILE%\.gemini\antigravity\sidecar_data\agy-colab-panel\colab\…`。

- 短期 access token 存在本机数据文件；官方 CLI 账号的 refresh token 与 client secret 始终留在系统钥匙串／官方 CLI
- 授权码只在 Terminal 输入，不进入面板、日志或对话
- 插件不采集遥测，不上传账号信息
- 删插件不会删这些数据；要彻底清理由你手动删除上面两个目录

## 更新日志

完整记录见 [CHANGELOG.md](CHANGELOG.md)。

- **v1.10.0** — Windows 支持官方 CLI 登录（`cmd /c start` 打开独立控制台 + `launch.cmd`，TEMP/TMP 对齐、按窗口标题激活、Python helper 走 `Get-Process` 进程身份）；启动确认改为平台无关的 `helper.pid` 轮询。
- **v1.9.2** — Terminal 被挡住时提供「显示 Terminal」一键唤起；修复 Terminal 启动慢被误判失败、以及 `TMPDIR` 与 sidecar 不一致导致 helper 直接报 `REAUTH_ERROR=REAUTH_STATUS_WRITE_FAILED`。
- **v1.9.1** — 修复「官方 CLI 登录点了没反应」：Antigravity 插件 webview 会静默吞掉 `window.confirm`，改用面板内确认弹层；概览面板的首次 CLI 登录统一引导回侧栏确认。
- **v1.9.0** — guest／添加账号新增「官方 CLI 登录」；early-401 强制刷新保护。
- **v1.8.0** — broker 账号「重新授权」改用官方 CLI remote flow，pre-验证通过后才写 keyring；补齐流程竞态与前端校验。
- **v1.7.x** — 一条命令 Loopback 登录并导入；quota project 全流程闭环（`--quota-project` → `x-goog-user-project`）。
- **v1.6.0** — 官方 CLI Token Broker 自动续期。
- **v1.4.x** — 多账号管理与跨账号保活；实例 CU 费率只展示 Colab 实时准确值。

## 致谢

- 上游作者 **cyscjl** 与各位贡献者打下的 Colab 算力面板基础
- `google-colab-cli`、`google-auth-oauthlib` 等开源项目的认证与 OAuth 实现
- 所有测试、反馈与改进文档的朋友

## 协议与链接

- 协议：[MIT License](LICENSE)
- 增强版：[Yat-mo/agy-colab-panel](https://github.com/Yat-mo/agy-colab-panel)
- 上游：[cyscjl/agy-colab-panel](https://github.com/cyscjl/agy-colab-panel)
- 友情链接：[Agy Powertools](https://github.com/WhiteBr1ck/agy-powertools)（Antigravity 本地增强插件）、[LINUX DO](https://linux.do/)
