# 2026-12-18 最终验证记录

> 历史版本：v1.5.0 短期 token 方案已由 v1.6.0 token broker 自动续期取代，见 `2026-12-19-official-cli-token-broker.md`。以下保留当时的验证记录。

## 交付范围

- 版本：`1.5.0`，分支 `feat/official-cli-auth`。
- 仅导入官方 `google-colab-cli` 的短期 access token；不复制 refresh token 或 client secret，不提供自动续期，到期重新导入。
- 不增加网页导入路由；不覆盖用户现有 `~/.gemini` 安装。

## 实际验证

- `npm run check`：通过，21 个 MJS、2 个 HTML script block 及 manifests（v1.5.0）。
- `npm test`：49/49 通过，包含真实 `AuthorizedSession` 合成集成、UTC epoch、双进程写入、旧镜像、锁争用和目录边界。
- `npm run ci`：通过。
- `git diff --check`：通过。
- 最终 ZIP：以实际打包清单为准，必需文件齐全，网页导入路由不存在；与工作树逐文件一致，未发现可疑凭据文件或凭据模式命中。
- ZIP SHA-256：以最终 `dist/SHA256SUMS.txt` 为准（打包时生成，避免文档自身改动造成哈希漂移）。

## 独立复测

前几轮独立验收发现的网页 CSRF、账号覆盖、refresh-token 所有权、过期 token、错误泄漏、权限、超时、锁争用、目录分叉和文档范围问题，已逐轮修改。最后一轮针对剩余3个 blocker 的定向复测结果为 **3/3 PASS**：

1. 仅有旧 `token.json` 时，导入对其的读取次数为0；旧镜像在 accounts 原子提交前删除，旧 access/refresh secret 未进入新账号库。
2. 空白显式 `--data-dir` 不覆盖环境目录；相对路径在不同 CWD 下均相对于同一 `home` 解析。
3. README 的自动续期说明均已限定为普通 `panel-oauth` 且存在 `refresh_token` 的账号；短期 CLI 账号明确到期重导。

这只是定向复测通过，不等于是真实 Google账号或 Antigravity 宿主的端到端通过。

## 仍未验证

- 真实 Google 账号登录、userinfo、Colab API、access token 使用与到期。
- 真实 macOS/Windows/Linux keyring、官方 CLI 私有 `_run_remote_flow` 的版本兼容性，以及 refresh 轮换/撤销。
- 真实 Antigravity 宿主安装、热重载、UI 和后台行为。
- 未绕过共享锁协议直接写文件的第三方。

因此交付物是**已完成源码修改、合成测试和定向安全复测的候选版本**，不是已在真实账号验证通过的正式release。
