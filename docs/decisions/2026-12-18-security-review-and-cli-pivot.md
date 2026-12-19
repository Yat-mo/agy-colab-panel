# 2026-12-18 安全验收与方案调整

> 后续记录：第二轮验收仍发现 refresh-token 轮换所有权与写入协调问题。最终范围已进一步收窄为“只导入短期 access token、不复制 refresh token、到期重导”，见 `2026-12-18-official-google-colab-cli-oauth2-import.md`。以下保留初版与终端版的审阅历史，不代表最终实现仍复制 refresh token。
>
> v1.8.0 用户明确要求面板按钮后，仅允许“启动本机 Terminal＋监控无凭据状态文件”的有限例外；**禁止网页 credential／authorization-code／import HTTP 路由的结论不变**。完整边界见 `2026-12-19-panel-official-cli-reauth.md`。

## 初版结论

独立验收对“网页按钮 + HTTP 导入路由”的初版判定为 **FAIL，禁止安装或分发**。虽然 `npm run check`、34 个测试、`npm run ci` 和 ZIP 校验均通过，但测试没有覆盖以下真实安全边界：

- B1：Sidecar UI token 未配置时，跨源空 POST 可默认触发 keyring 导入；路由缺少应用层认证和 CSRF 防护。
- B2：未通过 Google userinfo 验证账号就信任 JSON 的 `account`/`id_token`，可覆盖现有账号凭据。
- B3：过期 access token 未先刷新；`getValidAccessToken` 还会把“空 access token + 未来 expiry”误判为有效。
- M1：上游错误原文可能把 `client_secret`／`refresh_token` 返回前端。
- M2：私有目录仍为 0755，既有文件的降级写入可保留 0644。
- M3：子进程只发 SIGTERM 且等 `close`，忽略终止信号时可永久卡住。
- M4：只检查 JSON 中的请求 scopes，不能证明用户实际授予 Colab scope。
- M5：重复导入会清除标签/quota project，刷新响应中的轮换 refresh token 和 scope 会丢失。

## 架构决定

不再增加网页导入路由或 UI 按钮。改为**用户在终端显式运行的本地导入命令**：

1. 用户先用官方 `google-colab-cli` 完成 OAuth2 登录。
2. 用户在插件根目录运行本地导入命令；命令通过官方 CLI 同一 Python/keyring backend 读取凭据。
3. 导入前必须使用完整的 `client_id + client_secret + refresh_token` 换取新 access token。
4. 必须通过 Google userinfo 确认邮箱，并通过只读 Colab API（`/v1beta/subscription` 或 `/v1beta/runtimes`）确认实际 Colab 权限；不得只信任 JSON 元数据或未验证 JWT。
5. 全部验证通过后，才写入面板现有的 `accounts.json`；运行中的面板按文件 mtime 重新加载，重新打开面板即可看到账号。
6. 不增加 HTTP 导入入口，消除跨源触发面。终端命令是用户主动执行的本地操作。

## 必须保留的安全要求

- 刷新响应中的新 `refresh_token` 和 `scope` 必须保存；没有轮换时保留旧 refresh token。
- 已存在账号若 client identity 不同，默认中止，必须显式 `--force` 才能替换；保留已有 label、aliases 和非空 quota project。
- 子进程无 shell，超时后立即 settle，并升级 SIGKILL；不得依赖子进程配合才返回。
- 对外错误使用静态、脱敏文案，不返回上游 response body 或原始可能含凭据的错误。
- POSIX 私有目录强制 0700、凭据文件强制 0600，包括既有文件和降级写入分支。
- 修复 `getValidAccessToken`：access token 为空时不得因 expiry 在未来而被当作有效。
- पैकage 必需文件清单加入本地导入命令和 adapter；测试使用合成凭据，不得读取真实钥匙串或账号。

## 验证边界

初始 ZIP 的校验和与内容一致，但这只证明打包完整，不证明安全。修复后必须重新运行行为测试、`npm run check`、`npm test`、`npm run ci`、重新打包和独立验收。真实 Google 账号、真实钥匙串和 Antigravity 宿主端到端仍需另行验证，不得提前声称已打通。
