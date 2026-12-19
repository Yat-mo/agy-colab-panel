# Guest 官方 CLI 登录与 Early-401 刷新保护（v1.9.0）

- 日期：2026-12-19
- 状态：按用户要求直接发布；真实授权端到端待用户操作

## 用户请求与当前事实

用户要求 guest／添加账号页也提供官方 CLI 登录，而不是只显示 `client_secret.json`。当前账号已由用户手动移除，所以页面显示 0 账号；当前官方 CLI grant 又返回 `invalid_grant`，必须重新授权，不能靠代码恢复。

## 新账号流程

1. guest 或添加账号抽屉选择「官方 CLI 登录」。前端显示全域 credential 覆盖警告，用户确认后才设置 `confirm_replace_cli=true`。
2. 后端 `auth.login` 的 `cli-new` 分支要求该布尔值为 `true`，否则返回 `CONFIRM_REQUIRED`。随后 `createOfficialCliReauthManager.start({ newAccount: true, confirmReplace: true })` 再次检查，缺失任一确认都不启动 Terminal。
3. 沿用既有 macOS Terminal、Python 身份文件、启动确认、取消和状态文件机制；没有新增 HTTP credential、authorization-code 或 import 路由。
4. 新账号模式的 `running.account_id=*`，Python 不预绑定邮箱。它仍检查 scopes、refresh token、固定 Google userinfo 和 Colab endpoint；`*` 不代表接受未经证实的身份。
5. 官方 keyring 保存并读回一致后写 `success`。面板调用现有 `importOfficialCliAccessTokenAccount`，必须取得 `email_verified=true` 的权威邮箱并通过 Colab 只读验证，才写入新账号。`force=true` 仅用于用户已明确确认的同邮箱／登录方式覆盖。
6. 新模式的 `isAccountActive` 为通配，临时阻止所有 broker 后台刷新，避免新旧 credential 竞态。成功 outcome 和 `lastOutcome` 使用 import 返回的已验证账号 ID。

## 覆盖边界

官方 CLI 的 `google-colab-cli / oauth_token` 全域 keyring 每次只保留一份 credential。新登录会覆盖它，其他 broker 账号无法同时自动续期，同邮箱其他登录方式也可被替换。此入口不适合作为多 broker 账号方案；需要真正多账号并存时应使用普通 `panel-oauth` 或另行设计每账号 credential profile。

## Early-401 修复

官方 `get_credentials()` 在本地 `valid=true` 时可能直接返回已被 Google 拒绝的 access token。v1.9.0 增加独立的 `forceOfficialRefresh`：

- `shouldForceOfficialRefresh` 只在 **HTTP 401＋官方 CLI broker** 时返回 true；403 不触发。
- `getOfficialRefreshGapMs` 强制最小间隔 5 分钟，防止轮换风暴。
- Python `--force-refresh` 直接调用 `Credentials.refresh(Request())`，成功后保存并读回，比较 access／refresh credential；输出仍只允许 `token`、`expiry_ms`、`scopes`。
- 自然过期、普通 panel OAuth、重新授权成功后的 import／broker 更新均不设置该旗标，不额外轮换。
- 当前 `invalid_grant` 不会被此逻辑恢复；它只能处理“access token 提前失效但 refresh grant 仍有效”的场景，不能保证 Google 不再撤销 grant。

## 验证

- 全量 CI：146/146 测试通过。
- 新增测试覆盖 401／403 分流、5 分钟限制、force flag、Python 轮换与读回、invalid grant／缺失 refresh token／保存失败／读回不一致、确认缺失不启动、通配 running 状态、成功后才 import、不额外轮换、账号 ID 传播及前端入口。
- 按用户要求跳过额外复核直接发布；真实 Terminal／Google／keyring／Antigravity 端到端仍待用户操作，不宣称已验收。
