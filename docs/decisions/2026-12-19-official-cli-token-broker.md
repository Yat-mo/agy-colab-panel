# 官方 CLI Token Broker 自动续期（v1.6.1）

- 日期：2026-12-19
- 分支：`feat/official-cli-auth`
- 状态：broker 自动续期已实现，66 项测试及定向独立复测全部通过；真实账号与宿主端到端仍待验证

## 目标与所有权

用户要求长期自动续期，但不接受把 refresh token 复制进第三方面板。本版采用 **token broker**：

- 官方 `google-colab-cli` 持有 refresh token、client secret，并负责 refresh、轮换及写回自己的 keyring。
- Python helper 调用官方 `get_credentials()`，阻止交互登录，只输出 `token + expiry_ms + scopes`。
- Node 严格 allow-list，面板只保存短期 access token、expiry、scope、权威邮箱和 `auth_source=google-colab-cli-broker`。
- 旧的 `google-colab-cli-access-token` 账号也纳入 broker，可自动迁移；加载时立即清理并持久化任何遗留长期字段。

## 自动续期流程

1. `main.getValidAccessToken()` 发现官方 CLI 账号过期，或调用方强制刷新，进入 broker 分支。
2. `accounts.json.broker.lock` 串行化整个 helper、userinfo、Colab 验证和写入流程；同进程使用队列，跨进程使用异步文件锁，支持同上下文嵌套调用。
3. 获得锁后重新读取账号；若另一进程已经续期且 token 仍有效，直接复用，不重复调用官方刷新。
4. Helper 调用官方认证代码，官方负责 refresh token 轮换和 keyring 持久化。Node 只收到短期 token，不收到 refresh credential。
5. 必须通过 Google userinfo（`email_verified === true` 且邮箱一致）和只读 `/v1beta/subscription`。官方 CLI 切号时中止。
6. `upsertAccountWithAuthSourceCheck` 在同一账号锁事务内再次检查邮箱和来源，然后只更新 token 字段。刷新期间修改的 label、aliases、quota project 等元数据不会被旧快照覆盖。
7. 保存官方原始 expiry，不人工提前或推迟，避免与官方刷新阈值叠加造成刷新风暴；请求中途 401 走现有强制重试。

## 竞态与失败处理

- 普通 `panel-oauth` 刷新也使用来源和邮箱检查。已进行中的旧刷新不能在 broker 导入后重新写入 refresh token／client secret。
- broker 刷新期间账号来源或邮箱变化会中止，不覆盖新状态；仅元数据变化会保留最新值。
- Helper 已刷新但后续验证或面板写入失败时，最新 refresh credential 仍由官方 keyring 保存，下次可重试，不会因面板失败而丢失。
- `accounts.json` 是权威存储；legacy `token.json` 只作 best-effort 派生镜像，失败不会把已提交的账号写报告成“未写入”。导入版不读取或迁移旧镜像，并在提交前删除。
- 锁不会自动破坏其他进程的锁。崩溃遗留锁需确认没有写入方后手动删除；嵌套 broker 调用通过 `AsyncLocalStorage` 避免自死锁。

## 使用限制与剩余风险

- **官方 CLI 的独立命令不遵守面板 broker 锁。** 不要让直接的 `colab` 登录／刷新命令与面板 broker 同时操作同一把钥匙串。每次只允许一个认证写入方，否则官方 keyring 的读取—刷新—写回仍可能竞态。这是操作限制，不是已被代码完全消除的风险。
- Helper 封装官方当前私有 `_run_remote_flow` 以阻止交互登录，官方版本变化后必须重新审查。
- 尚未做真实 Google 账号、真实钥匙串、refresh 轮换/撤销、Antigravity 宿主热重载，或 Windows/Linux 真实环境端到端验证。
- 尚未安装到用户现有的 `~/.gemini` 插件目录，没有 stage、commit 或 push。
- 绕过共享锁协议直接修改文件的第三方不在并发保证范围内。

## 已执行验证

- `npm run check`、`npm test`、`git diff --check`：通过。
- 66 项测试通过，包含真实 `AuthorizedSession` 合成集成、UTC epoch、过期自动续期、旧账号迁移与清理、官方 CLI 切号、来源变化、标签竞态、旧面板刷新反向覆写、镜像失败、锁内复用、嵌套锁、同进程及跨进程 broker 锁。
- 最终安装包与校验和以 `dist/` 实际产物为准；真实账号端到端不能根据合成测试声称已通过。
