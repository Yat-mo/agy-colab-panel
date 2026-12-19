# v1.6.1 Token Broker 最终验证记录

## 交付范围

- 版本：`1.6.1`，分支 `feat/official-cli-auth`；另含 MCP server 更名及完整工具名长度修复，见 `2026-12-19-mcp-tool-name-length.md`。
- 官方 CLI 持有 refresh token／client secret 并负责轮换；面板只保存短期 access token，并通过本地 broker 自动续期。
- 不增加网页导入路由；不覆盖用户现有 `~/.gemini` 安装；未 stage、commit 或 push。

## 实际验证

- `npm run check`：通过。
- `npm test`：66/66 通过，包含真实 `AuthorizedSession` 合成集成、UTC epoch、自动续期、旧账号迁移与清理、切号、来源变化、元数据竞态、旧面板刷新反向覆写、镜像失败、锁内复用、嵌套锁及跨进程 broker 锁。
- `npm run ci`、`git diff --check`：通过。
- 最终 ZIP：以实际打包清单为准；必需文件齐全，网页导入路由不存在，与工作树逐文件一致，未发现可疑凭据文件或凭据模式命中。
- ZIP SHA-256：以最终 `dist/SHA256SUMS.txt` 为准，避免文档自身改动造成哈希漂移。

## 独立定向复测

上一轮独立验收指出的问题已逐项修改，最后定向复测全部 PASS：

| 项目 | 结果 |
| --- | --- |
| 旧 panel-oauth 刷新反向写入长期凭据 | PASS：旧响应返回 null，broker 账号及空长期字段保持不变 |
| 提前 expiry 导致刷新风暴或时间失真 | PASS：使用官方原 expiry，有效 token 直接复用，到期才刷新，保存值不改动 |
| broker 刷新覆盖新元数据 | PASS：仅更新 token 字段，新 label、aliases、quota project 保留 |
| 旧 broker 账号长期字段清理 | PASS：内存和磁盘均迁移来源并清空长期字段，mirror 的 refresh token 也为空 |
| mirror 写失败误报未写入 | PASS：权威 accounts.json 正常提交，不再误报失败 |
| 锁内未重读导致重复刷新 | PASS：等待中的第二个 reader 调用0次，复用首个刷新结果 |
| 嵌套 withBrokerLock 自死锁 | PASS：三层嵌套完成，锁释放 |
| 独立官方 CLI 的操作限制 | PASS（文档核验）：README 和决策记录均明确禁止与 broker 同时操作同一钥匙串 |

## 残余限制与未验证

- 独立 `colab` 命令不遵守面板 broker 锁。不要让直接的官方 CLI 登录／刷新命令与面板 broker 同时操作同一把钥匙串；每次只允许一个认证写入方。这是操作限制，不是代码已完全消除的风险。
- Helper 依赖官方当前私有 `_run_remote_flow`，官方版本变化后需重新审查。
- 尚未做真实 Google 账号、真实钥匙串、refresh 轮换/撤销、Antigravity 宿主热重载，或 Windows/Linux 真实环境端到端验证。
- 尚未安装到用户现有的 `~/.gemini` 插件目录。
- 绕过共享锁协议直接修改文件的第三方不在并发保证范围内。

因此这是**已完成代码修改、合成测试和定向独立复测的候选版本**，不是已在真实账号验证通过的正式 release。
