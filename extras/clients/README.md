# MCP 客户端即用配置模板（`extras/clients/`）

本目录收录常见 AI 编码客户端的 `gitea-search-mcp` 配置模板（含排障注释说明与一键纯净 JSON 渲染脚本）。Codex CLI（TOML）与 DeepSeek Harness（`cordis.patch.yml`）模板见仓库根目录 [`README.md`](../../README.md#主流-mcp-客户端接入)。

## 模板清单与各宿主关键差异

| 模板文件 | 适用客户端 | 顶层键名 | 最易踩坑点 |
|---|---|---|---|
| [`01-claude-desktop.jsonc`](01-claude-desktop.jsonc) | Claude Desktop | `mcpServers` | `command` 必须写 `node` **绝对路径**（GUI 不读取 shell 的 nvm/fnm `PATH`）；正式文件严禁带注释 |
| [`02-antigravity.jsonc`](02-antigravity.jsonc) | Google Antigravity | `mcpServers` | 路径固定在 `~/.gemini/config/mcp_config.json`，保存后需在 Installed MCP Servers 点一次 **Refresh** |
| [`03-vscode-copilot.jsonc`](03-vscode-copilot.jsonc) | VS Code Copilot (Agent) | **`servers`** | 顶层键是 `servers` 而非 `mcpServers`，且 `"type": "stdio"` **必填** |
| [`04-cline.jsonc`](04-cline.jsonc) | Cline / Roo Code | `mcpServers` | `autoApprove` / `alwaysAllow` 仅放行 4 个只读工具，**切勿加入 `sync_mirror`** |
| [`05-zed.jsonc`](05-zed.jsonc) | Zed Editor | **`context_servers`** | `command` 是 `{ path, args, env }` 对象且 `path` 须为绝对路径；本项目原生 ESM 基于 `import.meta.url` 解析依赖，**无需 `cwd` 或 `NODE_PATH`** |

> ⚠️ **配置提醒**：除非你的共享配置文件不在默认的 `~/.config/gitea-search-mcp/config.json`，否则**不要**在 `env` 中显式填写 `GITEA_SEARCH_CONFIG`（显式指定但文件不存在时，服务端会按 fail-closed 契约返回 `CONFIG_ERROR`）。

## 一条命令生成你的本机纯净 JSON 配置

`.jsonc` 文件带有详细 `//` 注释便于阅读；部分客户端（如 Claude Desktop）要求无注释的严格 JSON。运行同目录下的 [`render-configs.sh`](render-configs.sh) 即可自动探测本机 `node` 与 `mcp-server` 绝对路径、输出并校验全部 5 份纯净 `.json`：

```bash
bash extras/clients/render-configs.sh \
  --mirror-root /srv/gitea-mirror \
  --owners acme-team,infra-team \
  --out-dir /tmp/gitea-mcp-configs
```

生成后的目录内同时附有 `PLACE-THEM-HERE.txt`，列出每份 JSON 在 macOS / Linux / Windows 下的目标路径。
