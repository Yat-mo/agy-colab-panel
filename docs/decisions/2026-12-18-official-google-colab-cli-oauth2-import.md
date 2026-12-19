# 官方 google-colab-cli 短期 Access Token 导入（最终范围）

- 日期：2026-12-18
- 版本：`1.5.0`
- 分支：`feat/official-cli-auth`
- 状态：已由 v1.6.0 token broker 自动续期方案取代，见 `2026-12-19-official-cli-token-broker.md`；以下保留短期版本的历史记录

## 为什么不复制 Refresh Token

前两版尝试把官方 CLI 的完整 refresh credential 复制进面板。独立验收指出，Google 允许轮换 refresh token 并撤销旧 token，因此“面板保存一份、官方 CLI keyring 保存另一份”会产生所有权和失败原子性问题；网页导入还存在跨源触发风险。

最终版本故意收窄范围：**只导入短期 access token，不复制 refresh token 或 client secret，不提供自动续期。** 到期后用户重新运行导入命令。这比声称无限自动续期更安全，也更诚实。

## 凭据流程

1. 用户先运行 `colab usage`，完成官方 OAuth2 登录。
2. 用户运行 `node import-official-cli.mjs`。
3. `sidecars/colab/official_cli_access_token.py` 检查官方 keyring／legacy credential 是否存在，封装官方当前的 `_run_remote_flow` 以禁止交互登录，然后调用官方 `get_credentials()`。
4. 官方代码负责 refresh、轮换并写回自己的 keyring。Helper 同时兼容当前的 `AuthorizedSession` 和直接 `Credentials` 返回形状，只输出 allow-list 的 `token`、`expiry_ms`、`scopes`，绝不调用 `credentials.to_json()` 输出完整凭据。`expiry_ms` 明确为 UTC epoch 毫秒，naive UTC 不按本机时区偏移。
5. Node 严格检查输出只能包含这三个字段，并验证 token 非空白、`expiry_ms` 在未来、必要 scopes 存在；任何额外字段都会拒绝。
6. 导入必须通过 Google userinfo（`email_verified === true`）和只读 `/v1beta/subscription`。失败不写账号。
7. 面板只保存短期 `access_token`、`expiry_date`、`scope`、权威邮箱和 `auth_source=google-colab-cli-access-token`。`refresh_token`、`client_id`、`client_secret` 明确为空。

## 并发与存储

- `data-dir.mjs` 由 main、导入命令和 MCP bridge 共用：非空白显式 `--data-dir` → 非空白 `ANTIGRAVITY_EXECUTABLE_DATA_DIR` → `plugin_data/agy-colab-panel` fallback。空白显式参数不会覆盖环境目录；相对路径统一相对于 `home` 解析，不依赖各进程 CWD；不再擅自优先 sidecar 目录。
- 面板与导入命令共享 `accounts.json.lock`。冲突检查与读取—修改—写入在同一个锁事务内执行，支持进程内重入和跨进程等待；不会强行破坏其他进程的锁，崩溃遗留锁需确认没有写入方后手动删除。
- `writeJsonSafe` 使用同目录临时文件 + atomic rename，POSIX 下每次写入强制目录 `0700`、文件 `0600`，包括既有文件和降级分支。
- 导入版在提交前删除旧的 `token.json`，并设置 `syncLegacyMirror:false`，只提交权威的 `accounts.json`；镜像删除失败会中止而在新 accounts 写入前停止，避免双文件部分成功。普通面板 OAuth 登录明确标记 `auth_source=panel-oauth`，不会沿用短期导入标记。
- `syncLegacyMirror:false` 同时禁止读取和迁移旧 `token.json`，所以“只有旧镜像、没有 accounts.json”的目录也不会把旧 refresh secret 带入新账号库；提交前会删除该旧镜像。
- 替换其他登录方式的同邮箱账号必须显式 `--force`；冲突检查与写入使用同一个 `upsertAccountWithAuthSourceCheck` 锁事务。显式空 refresh/client 字段会清除旧值，标签、aliases 和非空 quota project 保留。

## 安全边界

- 不增加网页导入路由或 UI，初版 `auth-route.mjs` 已删除，`index.html` 与上游一致。
- Python 子进程无 shell，脚本路径不含凭据；token 不进 argv、环境变量、日志或错误信息。
- 超时立即 reject，先 SIGTERM、短暂宽限后 SIGKILL，不依赖子进程配合。
- 对外错误使用静态脱敏文案，不返回上游 body、原始异常、Authorization 或 bridge token。
- userinfo 必须明确返回 `email_verified === true`；空白 access token 不再被视为有效。
- Python 自动定位支持 `colab` 符号链接、`UV_TOOL_DIR`、`XDG_DATA_HOME` 和常见 uv 目录；uvx、Windows 或自定义 backend 仍可能需要 `--python`／`COLAB_CLI_PYTHON`。

## 剩余风险与未验证

- Helper 封装官方当前私有 `_run_remote_flow` 以阻止交互登录；官方 CLI 版本变化后必须重新审查，未知版本会 fail closed。
- 官方 `get_credentials()` 可能刷新并写回官方 keyring／迁移 legacy 文件；这是官方认证逻辑的一部分，不是面板静默登录。
- 短期 access token 仍是敏感凭据，只是泄漏窗口和 refresh-token 所有权风险更低。
- 共享锁覆盖使用本账号库的写入方；未知第三方若绕过锁直接改文件，不在保证范围内。
- 尚未做真实 Google 账号、真实钥匙串、refresh 轮换/撤销、Antigravity 宿主热重载，或 Windows/Linux 真实环境端到端验证。
- 尚未安装到用户现有的 `~/.gemini` 插件目录。

## 已执行验证

- `npm run check`：MJS、HTML 内联脚本、注入脚本和 manifest 检查。
- `npm test`：49 项测试通过。使用合成凭据、本地 mock、临时目录、真实 `AuthorizedSession` 形状及双进程，覆盖短期 token allow-list、UTC epoch、权威邮箱、实际 Colab API 失败、失败不落盘、其他登录方式需 `--force`、旧 secret 与旧镜像清除、仅旧 `token.json` 不迁移、错误脱敏、硬超时、Python 定位、空白/相对数据目录、空白 token、POSIX 权限、锁超时及双进程账号保留。
- `git diff --check`、`npm run ci`、`npm run package` 及 ZIP 内容/校验和检查：以最终验收时的实际结果为准。

不能根据合成测试声称真实账号已经打通。
