# MCP 工具名长度兼容性修复（v1.6.1）

## 问题

Antigravity 宿主要求完整 MCP 工具名符合 `^[a-zA-Z0-9_-]{1,64}$`。原 server 名 `agy-colab-panel-sniper` 使 `colab_runtime_keepalive` 的完整名称达到66字符，宿主返回 `encountered invalid tool ... violates ^[a-zA-Z0-9_-]{1,64}$`。

## 决策

- 将内置 MCP server 名统一改为插件名 `agy-colab-panel`，去掉冗余的 `-sniper` 后缀。
- 最长完整工具名从66字符降至59字符，其余工具也全部低于64字符。
- 同步修改 `mcp_config.json`、sidecar `serverInfo/serverName`、Skill、README 和打包检查。
- 新增回归断言：按 `mcp_<plugin>_<server>_` 计算每个完整工具名，全部必须 `<=64`。

## 兼容性说明

MCP 工具的完整前缀会随 server 名变化。已有直接引用旧完整工具名的自动化需要改为新前缀；工具本体名称（`colab_*`）和功能不变。旧宿主目录可能残留，重启后以新 server名为准。
