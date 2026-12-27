# gitea-search-mcp

[![License](https://img.shields.io/badge/License-Apache--2.0-C21325)](LICENSE)
[![CI](https://github.com/offzen/gitea-search-mcp/actions/workflows/ci.yml/badge.svg)](https://github.com/offzen/gitea-search-mcp/actions/workflows/ci.yml)
[![Windows CI](https://github.com/offzen/gitea-search-mcp/actions/workflows/windows-ci.yml/badge.svg)](https://github.com/offzen/gitea-search-mcp/actions/workflows/windows-ci.yml)
[![Version](https://img.shields.io/badge/Version-v2.1.2-blue)](CHANGELOG.md)
[![Archive](https://img.shields.io/badge/Archive-v0.1.1%20(Pure%20Node)-orange)](https://github.com/offzen/gitea-search-mcp/tree/legacy-0.1.x)
[![Platform](https://img.shields.io/badge/Platform-Linux%20%7C%20macOS%20%7C%20Windows%20(Native)-brightgreen)](docs/OPERATIONS.md#1-多场景部署与定时同步)
[![Node](https://img.shields.io/badge/Node-%3E%3D20.11-success)](package.json)

面向任意 MCP 宿主的 **Gitea / Forgejo / 本地 Git 裸镜像混合检索服务**（支持 Claude Desktop、Cursor、Cline、Windsurf、Codex、DSH 等）。基于本地 `<mirror_root>/<owner>/<repo>.git` 裸镜像提供毫秒级定位与按需切片读取，免逐仓 clone、防大文件撑爆上下文。

> 从 `v1.2.x`（`dsh-gitea-search`）升级请看 **[UPGRADING.md](UPGRADING.md)**（完整保留旧工具名别名与配置回退）。npm / PyPI 无官方包，请从本仓库源码或 Release 签名制品安装。

## 核心能力

- **双层与可选混合检索**：`git grep` 检索全仓全部分支（及可选标签 `include_tags`）代码、路径与提交；`SQLite FTS5 + jieba` 检索默认分支中英文文档、会话与配置模板（含 `*.env.example`，多词长句 0 命中自动相关度回退），支持按需接入外部只读 Embedding + Qdrant/HTTP 向量检索执行三维 `owner/repo@ref:path` RRF 混合召回（`mode="lexical"|"semantic"|"hybrid"`，异常自动降级词法检索），且内置 MCP `instructions` 免装 skill 自动向宿主声明最佳实践。
- **上下文防爆窗护栏**：默认返回 Top 5 命中，单行 `≤ 2000B`、单次 `≤ 128 KiB` 安全截断，`read_file` 默认 400 行 / `60 KB` 分片读取（支持 `line_numbers: true`）；另有单文件 `32 MiB`、子进程输出 `64 MiB`、并发 `4` 的资源护栏，且尊重 MCP 请求取消（子进程组随之终止）。
- **任意 Git 源秒级接入**：除 Gitea/Forgejo 多组织定时同步外，可通过 `scripts/import-local.sh` 一条命令将本机已有 Git 仓库或任意远端仓库转为裸镜像并建库检索。
- **静态 Schema 导出**：`node bin/mcp-server --dump-schema [--compact] [--compact-desc]` 离线导出 Function Calling JSON Schema（不读镜像、不启子进程）。

## 快速安装

**编码限制**：`search_docs` 的 FTS 索引只支持 UTF-8 文本，非 UTF-8 文档（如 GBK、UTF-16）会有损入库，乱码部分搜不到，详见 [USAGE §2.2](docs/USAGE.md)。

**环境要求**：Node.js `≥ 20.11`、Python `≥ 3.10`（含 SQLite FTS5 与 `jieba`，必备依赖）、Git `≥ 2.25`；原生支持 Linux / macOS / Windows。（测试/E2E 额外依赖如 `PyYAML`、`zstd`、`sqlite3` CLI、`jq` 见 [CONTRIBUTING.md](https://github.com/offzen/gitea-search-mcp/blob/main/CONTRIBUTING.md) 与 [docs/dev/TESTING.md](https://github.com/offzen/gitea-search-mcp/blob/main/docs/dev/TESTING.md)。完整 MCP Server + CLI 请 `git clone` 源码或从 GitHub Release 下载附 Sigstore 证明的源码归档 / `.tgz` 离线安装；Release 中的 `.whl` / Python `sdist` 仅包含 Python `gts` CLI 与索引器，不含 Node MCP 服务端。）

```bash
# Linux / macOS
git clone https://github.com/offzen/gitea-search-mcp.git && cd gitea-search-mcp
npm ci --no-audit --no-fund && python3 -m pip install '.[fts]'
# 可选一键脚本：GITEA_OWNERS=my-org bash scripts/setup.sh       # macOS 用 scripts/setup-macos.sh

# Windows（PowerShell，无需管理员权限与 WSL）
git clone https://github.com/offzen/gitea-search-mcp.git; cd gitea-search-mcp
powershell -ExecutionPolicy Bypass -File scripts\setup-windows.ps1 -Owners my-org -WhatIf

# 路线 1：一键导入你本机已有的 Git 仓库并打印 MCP 配置（推荐立即验证真实项目价值）
bash scripts/import-local.sh ~/code/my-app-1 ~/code/my-app-2

# 路线 2：Zero-Gitea 合成演示体验（无需已有仓库，参数为专用演示输出目录）
bash scripts/quickstart-local.sh /tmp/gitea-search-mcp-demo
```

> `quickstart-local.sh` 仅在指定输出目录生成合成演示仓，**不会扫描或导入**已有本地仓库；生成 `config.json` 时，**已有不同配置、软链接或非普通文件会被拒绝且保持不动**。安装后闭环核验见 **[docs/POST-INSTALL.md](docs/POST-INSTALL.md)**。

## 主流 MCP 客户端接入

**Claude Desktop / Cursor / Cline / Windsurf（标准 MCP JSON）**

```json
{
  "mcpServers": {
    "gitea-search": {
      "command": "node",
      "args": ["/path/to/gitea-search-mcp/bin/mcp-server"],
      "env": {
        "GITEA_MIRROR_ROOT": "/srv/gitea-mirror",
        "GITEA_OWNERS": "my-org,my-team"
      }
    }
  }
}
```

**Codex CLI（`~/.codex/config.toml`，不使用上面的 `mcpServers` JSON）**

```toml
[mcp_servers.gitea-search]
command = "node"
args = ["/path/to/gitea-search-mcp/bin/mcp-server"]

[mcp_servers.gitea-search.env]
GITEA_MIRROR_ROOT = "/srv/gitea-mirror"
GITEA_OWNERS = "my-org,my-team"
```

或一条命令写入同一配置（已用 `codex-cli 0.172.0` 在隔离 `CODEX_HOME` 下实测生成上述 TOML）：

```bash
codex mcp add gitea-search --env GITEA_MIRROR_ROOT=/srv/gitea-mirror --env GITEA_OWNERS=my-org,my-team -- node /path/to/gitea-search-mcp/bin/mcp-server
codex mcp list   # 核对；codex mcp get gitea-search 查看详情（env 值会被打码）
```

**DeepSeek Harness (DSH `cordis.patch.yml`)**

```yaml
- insert:
    - id: mcp-gitea-search
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: gitea-search
        transport: stdio                # 必填：缺失会静默不连接
        command: node
        args: ["/opt/gitea-search-mcp/bin/mcp-server"]
        cwd: /opt/gitea-search-mcp
        env:
          GITEA_MIRROR_ROOT: "/srv/gitea-mirror"
          GITEA_OWNERS: "my-org,my-team"
```

也可将 `mirror_root` 与 `owners` 写入 `~/.config/gitea-search-mcp/config.json` 共享使用；**Claude Desktop、Antigravity、VS Code Copilot (`servers`)、Cline (`autoApprove`)、Zed (`context_servers`)** 的专用注释模板与一键生成脚本见 **[extras/clients/](extras/clients/README.md)**，Linux 用户级定时同步与本机 HTTP 代理单元见 **[extras/systemd/](extras/systemd/README.md)**；宿主侧工具前缀规则见 **[docs/TOOL-NAMING.md](docs/TOOL-NAMING.md)**。

## MCP 工具一览

`tools/list` 仅暴露 5 个中性标准名，`tools/call` 同时透明兼容两族历史别名（保留至 `v3.0.0` 前）：

| 标准工具名 | 兼容旧名（`tools/call`） | 用途 |
|---|---|---|
| `search_code` | `search_gitea` / `search_gitorca` | 跨全仓全部分支检索代码内容、文件路径、提交信息 |
| `search_docs` | `search_gitea_docs` / `search_gitorca_docs`（另兼容 `*_semantic` / `*_hybrid`） | 默认分支 SQLite FTS5 + `jieba` 词法检索及可选只读向量/RRF 混合检索 |
| `read_file` | `read_gitea_file` / `read_gitorca_file` | 按 `owner/repo`、路径和可选 `ref` 按需切片精读 |
| `list_repositories` | `list_gitea_repos` / `list_gitorca_repos` | 列出本地已镜像仓库（`owner/repo`） |
| `sync_mirror` | — | 显式增量同步镜像与索引（唯一会写 Git 镜像与 FTS 索引的工具；其余四个不改镜像与索引，支持只读挂载） |

## 文档导航

| 文档 | 内容 |
|---|---|
| **[docs/GETTING-STARTED.md](docs/GETTING-STARTED.md)** | 新用户 3～10 分钟零门槛入门：裸镜像概念、三选一上手路线与各客户端接入 |
| **[docs/POST-INSTALL.md](docs/POST-INSTALL.md)** | 安装后闭环验收：配置核验、首次同步、MCP 探针与宿主调用确认 |
| **[docs/USAGE.md](docs/USAGE.md)** | 五工具（4 只读 + `sync_mirror`）与 `gts` CLI 参数速查及“先定位、再精读”范例 |
| **[docs/OPERATIONS.md](docs/OPERATIONS.md)** | Linux / macOS / Windows 部署、定时同步、环境变量全表与排障 |
| **[UPGRADING.md](UPGRADING.md)** | `v1.2.x` 老用户平滑升级、索引兼容与回滚指南 |
| **[docs/BOUNDARIES.md](docs/BOUNDARIES.md)** / **[docs/TOOL-NAMING.md](docs/TOOL-NAMING.md)** | 能力边界说明 / 三层工具命名与兼容别名模型 |
| **[CHANGELOG.md](CHANGELOG.md)** / **[CONTRIBUTING.md](https://github.com/offzen/gitea-search-mcp/blob/main/CONTRIBUTING.md)** | 版本变更记录 / 本地测试与贡献指南 |
| **[docs/dev/RELEASE.md](https://github.com/offzen/gitea-search-mcp/blob/main/docs/dev/RELEASE.md)** / **[docs/dev/ENGINEERING-NOTES.md](https://github.com/offzen/gitea-search-mcp/blob/main/docs/dev/ENGINEERING-NOTES.md)** | 维护者三步发版流 / 跨平台底层架构红线 |

## 许可证

SPDX-License-Identifier: Apache-2.0（详见 [LICENSE](LICENSE)）。

### Repository equality and ranking

For a local search, use `gts -r '=team/docs' query` or MCP `repo: "=team/docs"` to match one qualified repository. `=docs` matches that basename across configured owners. Equality ignores case and treats wildcards literally. Without `=`, substring and glob matching are unchanged. Equal RRF scores and best ranks favor the better lexical rank.

An offline index build adds a kind lookup for zero-hit diagnostics. Existing indexes retain the scan fallback until rebuilt or updated. Queries never migrate an index. The numeric runtime policy matrix lives in [config-contract.json](https://github.com/offzen/gitea-search-mcp/blob/main/test/config-contract.json).

In hybrid mode the bundled Python CLI sends repository, ref, path and backup status to the MCP process before reading stored raw bodies. The server selects lexical ranks with the same RRF and path filters used for display. Only selected hits need title and snippet rendering, within the original SQLite read snapshot. If vector retrieval fails, selection uses lexical order. External CLIs and older indexes without raw bodies retain eager rendering.
