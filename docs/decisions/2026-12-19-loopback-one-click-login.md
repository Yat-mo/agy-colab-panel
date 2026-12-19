# 一条命令 Loopback 登录（v1.7.1）

## 目标

用户要求真正的 locally loopback 授权，而不是“命令＋复制 authorization code”。新命令：

```bash
node colab-login.mjs --data-dir /absolute/path/to/panel-data --quota-project YOUR_PROJECT_ID
```

流程为：启动本机回环服务器 → 自动打开浏览器 → 用户在 Google 页面确认 → code 自动回传 → 验证 credential → 写入官方 CLI keyring → 自动执行现有面板导入。用户仍需完成浏览器授权，不是无人值守登录。

## 实现边界

- 使用官方 CLI Python 中的 `google-auth-oauthlib.InstalledAppFlow.run_local_server`，不自行实现 OAuth state、PKCE 或 code 交换。
- 回环地址为 `127.0.0.1`，随机端口，redirect 不带尾斜杠。已对官方 public client 做无登录预检，`127.0.0.1` 和 `localhost` 均未返回 `redirect_uri_mismatch`。
- scopes 直接来自官方 `colab_cli.auth.PUBLIC_SCOPES`，client 配置默认依次使用 `~/.colab-cli-oauth-config.json` 和官方内置 `oauth_config.json`，不把 client secret 硬编码进仓库。
- 使用 `access_type=offline`、`prompt=consent` 和 S256 PKCE，目标是获取可自动续期的 refresh credential。
- Node 使用无 shell 的子进程打开 macOS `open`、Linux `xdg-open` 或 Windows `rundll32`；`--no-open` 时只打印 URL。

## Quota Project 与 SERVICE_DISABLED

三次真实授权均在写 keyring 前收到 `403 SERVICE_DISABLED`，没有覆盖官方 CLI 登录，也没有导入面板。原因不是 loopback，而是 Colab API 要求 quota project，并通过 `x-goog-user-project` 指定项目。

v1.7.1 起：

- `--quota-project ID`／`COLAB_QUOTA_PROJECT` 必须提供你拥有且已启用 `colaboratory.googleapis.com` 的项目；缺失或非法 ID 在浏览器、credential 读取和网络前中止。
- 显式参数和环境变量都写入面板 `config.json` 的 `quota_project_id`，保留其他配置字段，目录 `0700`、文件 `0600`； broker 账号也保存项目。
- Python 预验证仅在 Colab subscription 请求添加项目头。Node 统一 proxy 仅对 `colaboratory.googleapis.com` 添加，userinfo、token 及其他主机不添加，已有头不重复。
- broker 显式使用账号项目，main 另以配置项目兜底；仅环境变量导入后立即刷新也有集成测试。
- 含项目的 Colab 请求强制 `redirect='error'`，跨源清理列表同时加入 `x-goog-user-project`，防止重定向泄漏。

## 写入前检查

新 credential 写入官方 keyring 前必须全部通过：

1. 实际 `granted_scopes` 具有 `https://www.googleapis.com/auth/colaboratory` 和 `https://www.googleapis.com/auth/userinfo.email`；oauthlib 的 `ScopeChangeError` 也映射为缺权中止。
2. 具有非空 refresh token。
3. Google userinfo 返回非空邮箱且 `email_verified === true`。
4. 带 Authorization header 的只读 `https://colaboratory.googleapis.com/v1beta/subscription` 返回成功，且响应必须是 JSON object；Python 预验证、Node 导入和 broker 续期都拒绝 HTML 200。

任何一项失败都不调用 `_save_token_to_keyring`，也不执行面板导入。成功登录会覆盖官方 CLI 当前 `google-colab-cli / oauth_token` 登录态，因此真实登录前需要用户确认。

## 输出与错误边界

- Python 只允许输出 `AUTH_URL=<url>`、`STATUS=ok` 和静态 `ERROR=<code>`。授权 URL 不含 client secret 或 token；helper 将 stderr 重定向到 `os.devnull`，避免 OAuth/WSGI debug 日志泄漏回调 query 或 token body。
- Node 不转发原始 stderr，不打印 authorization code、credential、token 响应正文或 traceback。
- production 默认清除 `ALMA_ALLOW_INSECURE_OAUTH_TEST`、`OAUTHLIB_INSECURE_TRANSPORT` 和两个 `COLAB_LOOPBACK_*` 覆盖；helper 自身也拒绝生产环境覆盖，测试覆盖只允许 HTTP loopback，任意 HTTPS 覆盖同样拒绝。
- state 不匹配、用户取消、超时、缺少 scope、没有 refresh token、userinfo/Colab 失败和 keyring 写失败分别映射为静态错误。
- Node 硬超时在授权时限外另留90秒给验证和 keyring；先 SIGTERM，250ms 后 SIGKILL，并等待进程 `exit` 才报告超时，不会提前取消升级定时器。
- 登录及 keyring 写入成功、但后续面板导入失败时返回 `IMPORT_AFTER_LOGIN_FAILED`，同时保留静态 `causeCode` 和原始可操作原因（例如账号冲突需要 `--force`），明确这是部分成功；用户只需重跑 `node import-official-cli.mjs`，不应重复 OAuth。

## 已执行验证

- 无登录 Google 预检：四种 `127.0.0.1`／`localhost`、带或不带尾斜杠的 redirect 均进入 Google 登录页，未出现 redirect mismatch。
- 合成 OAuth server 端到端测试实际启动 loopback HTTP 服务、浏览器重定向、state/PKCE 校验、token 交换、userinfo/Colab 验证和假 keyring 写入。
- 默认 Colab endpoint 无凭据实测返回 `401 application/json`，不是错误主机的 HTML 404；production 和任意 HTTPS 测试覆盖均实测拒绝。
- 完整 90 项回归通过：包含完整成功链路、部分成功及原因保留、state 不匹配、真实部分授权、配置路径缺失、HTML 200、生产环境变量清理、SIGKILL 等待退出、默认主机检查，以及 quota project 缺失/非法门控、环境变量导入后立即 broker refresh、账号项目回退和重定向防护。
- 独立验收已逐项复测之前的 1 个 blocker、3 个 major 和 3 个 minor，最终全部 PASS；quota project 的环境变量 broker 闭环、跨源重定向和独立 import 门控也已独立复测 3/3 PASS。`formatImportError` 对22个合法 causeCode 与8类非法 causeCode 的允许列表行为同样通过，注入 message 不会进入实际 CLI 输出。
- 测试使用临时假 `colab_cli.auth` 和假 keyring，不读取真实 keyring，不连接真实 Google token endpoint。

## 真实账号验证（2026-12-19）

- 用户提供已启用 Colab API 的 project ID 后，真实 loopback 登录、官方 keyring 写入和面板导入全部成功。
- 真实 `refreshOfficialCliBrokerAccount({ forceRefresh: true })` 成功：返回有效短期 access token，`auth_source=google-colab-cli-broker`，账号与配置的 quota project 匹配，面板中 `refresh_token` 和 `client_secret` 均为空，expiry 位于未来。
- 重启 Antigravity 后，`/api/status` 返回 `authenticated=true`；`/api/accounts/list` 显示1个账号，`authenticated=true`、`active=true`、quota project 匹配、`needs_reauth=false`。`keep_alive_enabled` 保持 `false`。
- 此前三次未携带 quota project 的授权均在写 keyring 前因 `403 SERVICE_DISABLED` 中止，没有覆盖旧登录；这些失败记录保留用于说明 quota project 的必要性。

## 残余限制

- 真实验证覆盖当前 macOS、google-colab-cli 0.8.0 和 Antigravity 2.42 环境；其他操作系统、钥匙串锁定场景及长时间 refresh token 轮换仍需持续观察。
- Helper 依赖官方当前私有 `_save_token_to_keyring`，官方 CLI 版本变化后必须重新审查。
- Helper 的预验证使用官方 Python requests 及系统代理环境；面板导入仍使用面板自己的 proxy fetcher。两者网络路径可能不同。
- keyring 写入成功后的面板导入不是跨系统原子事务；部分成功语义已明确，但不会自动回滚已保存的官方 CLI 登录。
