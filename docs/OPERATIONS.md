# 部署与运维手册（OPERATIONS）

> 适用范围：`gitea-search-mcp`（原 `dsh-gitea-search`；本地 bare 裸镜像 + `git grep` 代码检索 + SQLite FTS5 全文检索 + 通用 MCP 服务）。  
> 快速入门见 [`README.md`](../README.md)；从 `v1.2.x` 升级见 [`UPGRADING.md`](../UPGRADING.md)；安装后闭环验收见 [`POST-INSTALL.md`](POST-INSTALL.md)；日常检索见 [`USAGE.md`](USAGE.md)；能力边界见 [`BOUNDARIES.md`](BOUNDARIES.md)。

---

## 1. 多场景部署与定时同步

### 1.1 场景 A：Zero-Gitea 本地演示（单机链路验证）

无需搭建 Gitea、Token 或 SSH 密钥。脚本参数是**专用输出目录**，不是待扫描的源码目录：

```bash
bash scripts/quickstart-local.sh /tmp/gitea-search-mcp-demo
bin/gts -D "Architecture"
```

该脚本会在输出目录创建合成的 `local/demo-project.git` bare 仓、构建 SQLite FTS5 索引、在当前 checkout 根目录新建 `config.json`（已有不同配置或软链接会被拒绝覆盖），并打印通用 `mcpServers` JSON 示例。它不会递归探测或导入已有本地 Git 仓库。若演示结束后不再使用该配置，删除脚本生成的项目根 `config.json` 即可。

---

### 1.2 场景 B：标准生产环境部署（连接 Gitea / Forgejo）

#### 步骤 1：一键安装依赖与环境预检

- **Linux (Debian / Ubuntu / RHEL / Alpine)**：
  ```bash
  export GITEA_OWNERS="my-org"
  bash scripts/setup.sh
  # 可选接入指定 DSH profile：
  bash scripts/setup.sh --install-dsh --profile desktop
  ```
- **macOS (12+，兼容系统 Bash 3.2 与 BSD 工具链)**：
  ```bash
  export GITEA_OWNERS="my-org"
  bash scripts/setup-macos.sh
  # 可选接入：--install-dsh --profile desktop|web|headless
  ```

两个 POSIX 安装器均拒绝缺失或占位 owner（如 `myorg`）；`--profile Auto` 仅在恰好发现唯一 profile 时生效，只有显式 `--profile all` 才会修改全部候选。

#### 步骤 2：只读凭据配置（最小特权原则）

连接私有 Gitea / Forgejo 实例时，请使用**只读 Access Token 或只读 Deploy Key**：
- 在 Gitea 用户设置 -> 应用（Applications）中生成 Token，仅勾选 `repo:read`（及可选 `organization:read`）；
- 严禁授予 `repo:write` 或 `admin` 权限。
- 同步 worker 及其 git / ssh / 代理 / 凭据助手子进程可从环境读取该 token（X-01 已知限制，计划 v2.1 修复，见 [§4.1](#41-已知限制)）。

#### 步骤 3：首次同步与周期性 Cron 刷新

确认 `GITEA_URL`、`GITEA_TOKEN`、`GITEA_MIRROR_ROOT` 与 `GITEA_OWNERS` 后，显式执行首次同步：

```bash
bash scripts/sync.sh -q
```

`sync.sh` 同步成功后会自动调用 `lib/indexer.py --build` 更新 FTS5 索引（输出写入 `$GITEA_MIRROR_ROOT/state/index-last.log`），无需重复手动建索引。`v2.0.3+` 起 `sync.sh` 自带全局锁（`state/sync.lock`）：Cron 与 MCP `sync_mirror`（或 `gts --sync`）同时触发时，后到者以退出码 `75`（`SYNC_BUSY`）让路，无需再套外层 `flock`；`v2.0.4` 起 `sync.sh` 原生支持逗号分隔多 owner（如 `GITEA_OWNERS="my-org,core-team"`）。生产环境推荐配置宿主机 Cron 或使用 [`../extras/systemd/`](../extras/systemd/README.md) 中的 `systemd --user` 定时器增量刷新：

```cron
17 * * * * /opt/gitea-search-mcp/scripts/sync.sh -q >> /var/log/gitea-mirror.log 2>&1
```

> 退出码：`0` 全部成功；`1` 有仓同步失败或索引失败；`2` 参数/配置错误；`75` 另一轮同步进行中（正常让路，监控不应据此告警）。尚无任何提交的**全新空仓库**（本地镜像也从未有过对象）视为成功，首次提交后下一轮自动纳入检索；已有历史的镜像遇到远端被清空仍 fail closed 并保留原 `HEAD`（设 `GITQ_EMPTY_REMOTE=fail` 可恢复 2.0.2 的「空远端一律失败」）。

完成同步后，按 [`POST-INSTALL.md`](POST-INSTALL.md) 依次运行 `onboarding`、`doctor-mcp` 并重载宿主验证端到端检索。

如需复现 MCP 宿主的启动方式，可显式指定宿主使用的入口和参数。

```bash
bash scripts/doctor-mcp.sh --entrypoint /path/to/host-wrapper --entrypoint-arg 'literal argument'
```

```powershell
.\scripts\doctor-mcp.ps1 -Entrypoint 'C:\path\host-wrapper.exe' -EntrypointArgs @('literal argument')
```

探针直接以独立参数启动入口，支持可执行路径、`PATH` 上的命令和 Node 脚本。通过相对路径运行当前目录的 Node 脚本时，请显式带上路径分隔符，例如 `./host-wrapper.mjs`。显式提供的查询至少包含一个非空白字符，省略查询时使用 `gitea`。Windows PowerShell 包装脚本可通过显式指定 `powershell.exe` 及 `-File` 参数启动。探针验证 stdio 初始化、工具列表和代码检索。宿主的实际工具注册仍需在宿主内确认。探针仅使用操作者传入的入口，不从 MCP 客户端配置取命令。

向量配置启用时，本地健康检查仅显示当前 shell 中 `GITEA_EMBED_API_KEY` 与 `GITEA_VECTOR_API_KEY` 的 `set` 或 `unset` 状态。该检查发生在包装脚本注入凭据的环境之外。允许匿名访问的本地或隧道端点可保持 `unset`。通过包装脚本注入凭据时，可在 POSIX 主机上使用权限为 `0600` 的独立环境文件。


---

### 1.3 原生 Windows 环境部署

Windows `CreateProcess` 只认 PE 二进制（`.exe` / `.com`），不支持 POSIX shebang 脚本。生产与日常 CLI 推荐通过 `pip install ".[fts]"` 或一键脚本生成原生 `Scripts\gts.exe` 启动器；`v2.0.5+` 同时支持在未安装 `gts.exe` 时由 MCP 服务端自动探测并校验本机 Python ≥ 3.10 解释器（以 `shell: false` 直跑包内 `bin\gts`），实现三端 `npx <.tgz>` 免额外编译启动（底层原理见 [`docs/dev/ENGINEERING-NOTES.md`](https://github.com/offzen/gitea-search-mcp/blob/main/docs/dev/ENGINEERING-NOTES.md)）。

#### 方式 A：PowerShell 一键安装（推荐，免管理员权限）

安装器要求 Python ≥ 3.10、Node ≥ 20.11 及 `npm.cmd`。默认执行 `pip install ".[fts]"` 安装 `jieba`，运行 `npm ci` 验证 MCP SDK 可导入后才按需注册 profile：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\setup-windows.ps1 -Owners my-org -MirrorRoot C:\gitea-mirror -WhatIf
# 复核计划后去掉 -WhatIf；接入 DSH 时加 -RegisterDsh -Profile desktop|web|headless
# 隔离测试可用 -DshHome C:\temp\isolated-dsh；仅跳过初次建库可用 -SkipIndex
```

#### 方式 B：标准 `pip` 或 `PyInstaller` 打包

```powershell
# 标准 pip 安装（生成 <Python>\Scripts\gts.exe；无管理员权限可加 --user）
python -m pip install ".[fts]"
gts --help

# 可选：PyInstaller 单目录打包（适合目标机不装完整 Python）
pip install pyinstaller
pyinstaller --onedir --name gts --hidden-import=indexer --hidden-import=config --hidden-import=mirror_state --paths=lib bin\gts
```

> ⚠️ **Windows 路径与变量注意项**：`GITEA_SEARCH_CLI`（兼容 `GTS_BIN`）必须是**单个可执行文件的完整路径**（如 `C:\path\to\Scripts\gts.exe`），严禁写成 `"python bin\gts"` 等带空格的参数组合（会导致 `ENOENT`）。`scripts/sync.sh` 为 Bash 脚本，Windows 下请通过 Git Bash 或既有 Git 镜像流程运行同步。

---

## 2. DSH Profile 接线规范（`cordis.patch.yml`）

通用 MCP 客户端（Claude Desktop / Cursor / Cline / Windsurf / Codex）请直接使用 [`README.md`](../README.md#主流-mcp-客户端接入) 中的标准 JSON。DeepSeek Harness (DSH) 使用 `cordis.patch.yml` 时须遵守三项硬性规范：
1. 顶层必须是 YAML 数组（`- insert:`）；
2. `config` 为扁平对象，严禁嵌套 `servers:`；
3. **必须显式声明 `transport: stdio`**（省略会导致静默不连接）。

```yaml
# ~/.dsh/profiles/<profile>/cordis.patch.yml
- insert:
    - id: mcp-gitea-search
      name: '@deepseek-ai/dsh-mcp-client'
      config:
        serverName: gitea-search          # 实际调用名以宿主工具注册表为准
        transport: stdio                  # 必填项
        command: node
        args: ["/opt/gitea-search-mcp/bin/mcp-server"]
        cwd: /opt/gitea-search-mcp
        env:
          GITEA_MIRROR_ROOT: "/srv/gitea-mirror"
          GITEA_OWNERS: "my-org,core-team"
```

若已将 `mirror_root`、`owners` 以及可选同步连接项 `gitea.{url, remote, git_user}` 写入 `~/.config/gitea-search-mcp/config.json`，宿主 MCP 的 `env` 块可以省略（只读 Token 可放在 `<mirror_root>/.sync-token` 或通过宿主秘密注入 `GITEA_TOKEN`，从而让 `sync_mirror` 直接完成完整 API 仓库枚举，避免回退 `enum_source=disk`/`cache` 触发 `SYNC_DEGRADED`）。

---

## 3. 配置参数全表参考

### 3.1 配置文件 `config.json`

`lib/server.mjs`、`bin/gts`、`lib/indexer.py` 与直接调用的 `scripts/sync.sh` 共用同一解析优先级（在选定 `config.json` 通过 JSON 语法与字段安全校验的前提下；若配置文件自身格式非法或含内嵌凭据等违例字段，将优先 fail-closed 报错拒绝继续运行）：
**CLI 参数 > 环境变量 > 显式 `--config` / `GITEA_SEARCH_CONFIG` > `~/.config/gitea-search-mcp/config.json`（不存在时自动回退旧 `~/.config/dsh-gitea-search/config.json`） > 项目根 `config.json` > 平台默认镜像目录**。`owners` 无默认值，缺失或为 `myorg` 等占位值时 fail-closed。

```json
{
  "gitea": {
    "owners": ["my-org", "core-team"],
    "url": "https://git.example.com",
    "remote": "gitea",
    "git_user": "git"
  },
  "storage": {
    "mirror_root": "/srv/gitea-mirror"
  },
  "vector": {
    "enabled": false,
    "default_mode": "lexical",
    "rrf_k": 60,
    "embedding": {
      "provider": "tei",
      "query_url": "http://127.0.0.1:8899/embed",
      "model": "bge-small-zh-v1.5",
      "dimension": 512,
      "query_prefix": "",
      "max_input_chars": 1200,
      "timeout_ms": 15000
    },
    "store": {
      "provider": "qdrant",
      "url": "http://127.0.0.1:6333",
      "collection": "gitea_docs_v2",
      "repo_filter_mode": "auto",
      "timeout_ms": 15000
    }
  }
}
```

- **零明文凭据边界**：`gitea.url`、`vector.embedding.query_url` 与 `vector.store.url` 仅接受不含内嵌凭据（`userinfo@`）的 `http(s)://` 地址；`gitea.token` 在 `config.json` 中继续保持不支持并忽略告警（不读取、不回显，请改用 `GITEA_TOKEN` 或 `<mirror_root>/.sync-token`），而 `vector.*` 下出现任何 `api_key` / `token` / `password` / `secret` 等敏感键名会直接 fail-closed 拒绝启动（向量密钥仅从环境变量 `GITEA_EMBED_API_KEY` / `GITEA_VECTOR_API_KEY` 读取）。
- **全量自解释检查（`--show-effective-config`）**：运行 `gts --show-effective-config` 或 `node bin/mcp-server --show-effective-config` 可查看 `mirror_root`、`owners`、`gitea`、`vector` 与 `runtime_policy`（输出护栏、索引后缀、会话目录、审计开关等）的最终生效值及各自 `sources` 来源字典；所有凭据仅输出 `token_configured` / `api_key_configured` 布尔标记，绝不输出密钥原文。

### 3.2 环境变量对照表

| 标准环境变量 | 兼容历史变量 | 默认值 | 作用说明 |
|---|---|---|---|
| `GITEA_SEARCH_CONFIG` | — | — | 显式指定共享 `config.json` 路径（缺失即报错，不静默回退） |
| `GITEA_MIRROR_ROOT` | `GITEA_MIRROR_PATH` / `GITQ_MIRROR_ROOT` | 平台用户数据目录 | 裸镜像与 SQLite 索引根目录 |
| `GITEA_OWNERS` | `GITEA_OWNER` / `GITQ_OWNER` | **必填（无默认值）** | 索引与同步的组织/用户名（逗号分隔多 owner） |
| `GITEA_SEARCH_CLI` | `GTS_BIN` / `GITQ_BIN` | 自动探测 | 显式指定 `gts` / `gts.exe` 路径（缺失即报错，不回退 PATH） |
| `GITEA_VENV_PATH` | `GITQ_VENV_PATH` | — | 指定含 `jieba` 的 Python 虚拟环境路径 |
| `GITEA_ALLOW_NO_JIEBA` | `GITQ_ALLOW_NO_JIEBA` | `0` | 设为 `1` 时显式允许无 `jieba` 环境仅建英文索引 |
| `GITEA_URL` | `GITEA_API_BASE` / `GITQ_API_BASE` | `https://git.example.com`（或 `config.json` `gitea.url`） | `sync.sh` / `sync_mirror` 访问的 Gitea / Forgejo 实例地址（禁止内嵌 `userinfo@`） |
| `GITEA_TOKEN` | `GITEA_API_TOKEN` / `GITQ_API_TOKEN` | —（可放 `<mirror_root>/.sync-token`） | `sync.sh` 使用的只读 API Token；v2.0.8 起 MCP 服务端的只读子进程（`search_code`、`search_docs`、`list_repositories`、`read_file` 经 `run()` 启动的调用）以及 `gts --help` 身份探测、Windows Python 版本探测不再继承这些变量及 `API_TOKEN`、`GITQ_ASKPASS_TOKEN`（Windows 按不区分大小写匹配）；`sync_mirror` 子进程照常收到。所有服务端子进程默认剥离 `_TOKEN` / `_API_KEY` 后缀变量（POSIX 大小写敏感，Windows 不敏感），仅显式 `sync_mirror` 放行凭据；`ps`、`taskkill` 与 zstd 同样使用过滤环境 |
| `GITEA_REMOTE` / `GITEA_SSH_HOST` | `GITQ_REMOTE` / `GITQ_SSH_HOST` | `gitea`（或 `config.json` `gitea.remote`）/ — | `sync.sh` SSH 克隆别名（`~/.ssh/config`）与可选 SSH 管理端枚举主机 |
| `GITEA_GIT_USER` | `GITQ_GIT_USER` | `git`（或 `config.json` `gitea.git_user`） | `sync.sh` HTTPS 克隆通道使用的用户名 |
| `GITQ_ENUM` / `GITQ_TRANSPORT` / `GITQ_JOBS` | — | `auto` / `auto` / `6` | `sync.sh` 仓库枚举（`auto`/`api`/`ssh`）、克隆通道（`auto`/`ssh`/`https`）与并发度 |
| `GITQ_EMPTY_REMOTE` | — | `ok` | `sync.sh` 对「全新空远端仓库」的处理：`ok` 视为成功；`fail` 恢复 2.0.2 的 fail-closed 行为（v2.0.3） |
| `GITEA_MAX_RESULTS` | `GITQ_MAX_RESULTS` | `200`（硬上限 `1000`） | 单次搜索返回条数硬夹上限（工具默认请求 `5`） |
| `GITEA_MAX_LINE_BYTES` | `GITQ_MAX_LINE_BYTES` | `2000`（最小 `200`） | 单行最大字节数；低于 200 的正整数配置报 CONFIG_ERROR，普通命中行按 UTF-8 边界安全截断，过长建议行整行省略（**无运行时提示**） |
| `GITEA_MAX_SEARCH_BYTES` | `GITQ_MAX_SEARCH_BYTES` | `131072`（128 KiB） | MCP 搜索正文 UTF-8 字节上限，包含首行、错误文本、换行和提示行（预算规则见 §4 第 1 条）。低于 256B 时状态码可能被截断，建议不低于 1024B |
| `GITEA_MAX_READ_BYTES` | `GITQ_MAX_READ_BYTES` | `60000`（60 KB） | `read_file` 单次读取字节上限 |
| `GITEA_MAX_BLOB_BYTES` | — | `33554432`（32 MiB） | `read_file` 可读取的单个文件大小上限，超出返回 `FILE_TOO_LARGE`（v2.0.3） |
| `GITEA_MAX_CHILD_OUTPUT_BYTES` | — | `67108864`（64 MiB） | 单个子进程（`gts` / `git`）输出上限，超出即终止并返回 `OUTPUT_TOO_LARGE`（v2.0.3） |
| `GITEA_MAX_CONCURRENCY` | — | `4`（上限 `64`） | MCP 同时运行的 `gts` / `git` 子进程数，超出排队；取消的请求在排队期即退出（v2.0.3） |
| `GITEA_SYNC_TIMEOUT` | — | `900`（秒） | `sync_mirror` / `gts --sync` / `gts --sync-only` 中同步脚本的超时；超时后整个进程组被终止（v2.0.3） |
| `GITEA_INDEX_PUBLISH_TIMEOUT_MS` | — | `5000`（毫秒，下限 `200`） | `--reindex --full` 发布新索引时等待获取 SQLite 写锁的超时上限；超时返回 `INDEX_PUBLISH_LOCKED`（保留其它 owner 旧行阶段遇锁返回 `INDEX_LOCKED`）并完整保留原索引库 |
| `GITEA_READ_DEFAULT_LINES` | `GITQ_READ_DEFAULT_LINES` | `400` | `read_file` 默认返回行数 |
| `GITEA_REDACT_SECRETS` | — | 开启 | 设 `0`/`false`/`off` 关闭「输出前自动脱敏疑似密钥」（`search_code` / `search_docs` / `read_file` 均在截取摘要、关键词高亮或超长行字节裁剪之前对完整上下文执行脱敏；`lib/security.mjs` & `lib/indexer.py`） |
| `GITEA_BLOCK_SENSITIVE_PATHS` | — | 开启 | 设 `0`/`false`/`off` 关闭敏感路径护栏：默认不索引、不返回 `.env*`、`id_rsa`、`*.pem`/`*.key`、`credentials.json`、`auth.json`、`.mcp.json`、`claude_desktop_config.json`、`archive-viewer.local.json`、`.aws/credentials`、`.docker/config.json`、`.dockercfg`、`.kube/config`、`kubeconfig`、`.pgpass`、`.htpasswd`、`*.tfstate[.backup]`、归档（`*.tar*`/`*.zip`）等；`*.example`/`*.sample`/`*.template` 模板文件不受影响（开关变更纳入每仓 `repo_heads.policy_fp`，下次增量 `--reindex` 自动收敛） |
| `GITEA_EXCLUDE_REPOS` | — | — | 索引时排除的仓库（逗号分隔，`owner/repo`、裸名子串或 `*` 通配）；用于排除归档/噪声仓，仅影响 FTS 索引，`search_code` 仍可搜 |
| `GITEA_INDEX_EXTS` | — | 默认文档/配置/脚本集 | 扩展或裁剪 FTS5 索引后缀（默认叠加，如 `+.py,+.ts,-.sql`；以 `=` 开头如 `=.md,.rst` 则替换默认集；变更通过每仓 `repo_heads.policy_fp` 在下次增量 `--reindex` 时按仓原子生效，多组织共享索引互不干扰，无需 `--full`） |
| `GITEA_SESSION_PATHS` | — | `sessions/,session-summaries.md` | 额外识别为 `kind="session"` 的目录名或通配列表（逗号分隔，如 `会话记录,复盘`；以 `=` 开头则替换默认规则；变更在每仓事务内保留清单重分类并同步清理已删文档） |
| `GITEA_COMPACT_TOOL_DESC` | — | `0` | 设为 `1` 时 `tools/list` 返回精简版工具描述，为上下文极度敏感的宿主进一步节省工具表 Token |
| `GITEA_PERF_LOG` | — | 开启（仅当 `state/` 已存在且可写） | 控制 FTS 检索与索引构建的本地 I/O 监测日志：设 `0`/`false`/`off` 关闭写入，或填显式 `.jsonl` 路径；未建库或只读挂载镜像根时自动跳过落盘，绝不创建目录 |
| `GITEA_AUDIT_LOG` | — | 关闭（空 / `0`） | 可选审计埋点：设 `1`/`auto` 写入用户状态目录按月轮转 JSONL，或填显式 `.jsonl` 路径 |
| `GITEA_AUDIT_INCLUDE_QUERY` | — | `0`（脱敏） | 设为 `1` 时才在服务端审计日志（`audit-YYYY-MM.jsonl`）和 FTS 性能日志（`state/perf-metrics.jsonl`）中记录截断后的原始 `query`/过滤词；默认两处均不落盘原始查询（审计日志仅记长度与 SHA-256 前 8 位，性能日志仅记 `query_len` 与聚合维度） |
| `GITEA_AUDIT_CLIENT` / `GITEA_AUDIT_SESSION_ID` | — | 自动识别 | 可选覆写审计日志中的宿主客户端名称与进程会话关联 ID |
| `GITEA_VECTOR_ENABLED` / `GITEA_VECTOR_DEFAULT_MODE` | — | `0` / 开启时 `hybrid`（关闭时 `lexical`） | 启用外部只读向量/混合检索适配层，及省略 `search_docs.mode` 时的默认模式（`lexical`/`semantic`/`hybrid`） |
| `GITEA_EMBED_PROVIDER` / `GITEA_EMBED_QUERY_URL` | — | `tei` / —（启用向量必填） | 查询向量化协议（`tei` 或 `openai`）与只读 HTTP 端点（禁止内嵌凭据、禁止重定向） |
| `GITEA_EMBED_MODEL` / `GITEA_EMBED_DIMENSION` / `GITEA_EMBED_QUERY_PREFIX` | — | `bge-small-zh-v1.5` / `512` / `""` | 查询 Embedding 模型名、预期返回向量维度（严格校验）与可选查询前缀 |
| `GITEA_VECTOR_STORE` / `GITEA_VECTOR_URL` / `GITEA_VECTOR_COLLECTION` | — | `qdrant` / — / `gitea_docs_v2` | 外部只读向量库协议（`qdrant` 或通用 JSON `http`）、服务端点与集合名 |
| `GITEA_VECTOR_REPO_FILTER_MODE` | — | `auto` | 外部向量集合仓名过滤模式：`auto`（兼容 `owner/repo` 与裸仓名集合）/ `qualified` / `bare` |
| `GITEA_EMBED_API_KEY` / `GITEA_VECTOR_API_KEY` | — | —（仅限环境变量） | 查询 Embedding Bearer Token 与向量服务鉴权密钥（严禁写入 `config.json`，`resolveConfig` 零回显） |

运行策略的数值环境变量若设置了非空无效值，会回退默认值并在 `gts --show-effective-config` 的 JSON `warnings` 和 stderr 的 `CONFIG_WARNING:` 中报告变量名。来源仍为 `default`，诊断省略变量值。空字符串会跳过该变量并按原优先级考虑旧变量名；只有空白的非空值按无效值处理。


---

## 4. 输出有界化与跨平台安全护栏

1. **四层上下文防爆窗护栏（`lib/server.mjs`）**：
   - 条数硬夹（默认返回 Top 5，最大硬夹至 `GITEA_MAX_RESULTS`）；
   - 单行 UTF-8 字节安全截断（默认 2000B，退续位不产生 `U+FFFD` 乱码）；
   - 单次搜索总字节预算熔断（默认 128 KiB，`GITEA_MAX_SEARCH_BYTES`）。v2.0.7 起的预算规则：
     - 首行、换行分隔符、状态行与提示行全部计入 UTF-8 字节预算；恰好装满时保留全部结果且不加提示；
     - 一条 `search_code` 命中、一篇 `search_docs` 文档（标题和摘要）是一个单元，放不下就整体丢弃，不会只剩标题；
     - 状态行先于结果计入预算，优先级从高到低为：错误码行、`SYNC_MOVED`、`REPO_NOT_IN_MIRROR` 或未匹配仓提示、输出护栏提示、脱敏和安全提示。预算很小时，首行先改为只含计数的短格式，状态行再按优先级从低到高缩写为状态码，仍放不下才省略；
     - 首行的“返回 N 条 / 篇”在预算完成后生成，N 等于实际保留的条目数，并与审计 `returned_count` 一致（一条都放不下时 N 与 `returned_count` 均为 0）；
     - 字节上限优先于一切：预算低于 256B 时连状态码都可能只剩按 UTF-8 字符边界截断的前缀，超长错误文本同样按该上限截断。建议不低于 1024B；
     - 截断时的护栏提示给出调大 `GITEA_MAX_SEARCH_BYTES` 的指引，`search_code` 另提示可用 `files_only=true` 只列文件；
   - `read_file` 窗口化切片读取（默认 400 行 / 60 KB 上限）。
2. **凭据泄露护栏（默认开启，`lib/security.mjs`）**：返回给 MCP 客户端的文本先做高置信度密钥脱敏（含跨分页/单行命中的多行私钥块上下文识别，命中处替换并在结果里标注 `已自动脱敏 N 处`；`search_code` 按 `git grep` 实际命中的固定 commit OID 核查整文件，旧 FTS 索引按已记录的 `blob_sha` 核查，无法核实时自动省略正文/摘要），敏感路径（见 `GITEA_BLOCK_SENSITIVE_PATHS`）既不进 FTS 索引也不在搜索/读取中返回；`search_code` / `read_file` / `list_repositories` / `search_docs` 声明 `readOnlyHint: true, destructiveHint: false, openWorldHint: false`（Codex 等宿主因此可免审批自动放行）；唯一会写镜像的 `sync_mirror` 声明 `readOnlyHint: false, destructiveHint: true, openWorldHint: true`（`remote update --prune` 会修剪上游已删除的本地 ref）。单行规则覆盖 `*_PASSWORD` / `*_SECRET` / `*_TOKEN` / `*_PASS` 形态的键、JSON 带引号键（含 `"Authorization": "Bearer ..."`）与 PGP 私钥块，且 `search_docs` 在整篇文档完成脱敏后再提取标题与摘要窗口；赋值语境下会放行多段本地路径及短小写根挂载名/文件名（如 `private_key=/identity`、`/tls.key`），其余前导斜杠高熵或歧义字符串按保守策略脱敏。覆盖是“尽力而为”的高置信度规则，不是完备的 DLP。`GITEA_REDACT_SECRETS=0` / `GITEA_BLOCK_SENSITIVE_PATHS=0` 可分别关闭。
3. **资源与生命周期护栏（v2.0.3）**：
   - `read_file` 先取对象大小，超过 `GITEA_MAX_BLOB_BYTES` 直接 `FILE_TOO_LARGE`；任一子进程输出超过 `GITEA_MAX_CHILD_OUTPUT_BYTES` 即终止并返回 `OUTPUT_TOO_LARGE`，不再整块读入 Node 内存；
   - 工具调用并发受 `GITEA_MAX_CONCURRENCY` 限制（超出排队，排队中被取消的请求不会启动子进程）；
   - 尊重 MCP 请求取消：POSIX 上子进程运行在独立进程组，取消 / 超时 / 宿主断开 / 服务退出时整组终止（`gts` → `git grep` / `sync.sh` 不留孤儿）；
   - stdin EOF（v2.0.8，只改错误映射）：客户端关闭输入时，在途只读请求的结果为 `CANCELLED`（EOF 文案），排队或已获槽未启动的请求为 `SHUTTING_DOWN`，执行槽封口后不再启动新子进程。清理信号、退出方式与时机、活动 `sync_mirror` 的信号与结果文本（含回滚）、超时 / 输出超限 / 客户端取消这些 EOF 前已确定的结果均与 v2.0.7 相同。**不承诺**：回包时限与送达（与 v2.0.7 相同，stdout 仍可写时由现有流程写出）、EOF 后继续交付结果、向量 HTTP 分支的取消。以下子操作保持 v2.0.7 行为：`read_file` 的 ref / 路径建议辅助调用被 EOF 终止或封口时静默丢弃建议，仍返回已确定的 `REF_NOT_FOUND` / `PATH_NOT_FOUND`；`search_docs(mode="hybrid")` 向量分支成功、词法分支被 EOF 终止或封口时返回 `FTS_DEGRADED` 与向量结果。两者都不输出 `rc=null`；
   - `ref` 白名单（拒绝以 `-` 开头及 `:`、空白、控制字符），防止被 `git` 当作选项解析。
4. **Windows 子进程与跨平台执行护栏**：
   - 原生 `.exe` / `.com` 始终以 `shell: false` 直执行，完全绕过 `cmd.exe`；
   - 仅 `.cmd` / `.bat` 降级入口经 `cmd /d /s /c`：进入 shell 前先**拒绝 NUL、CR/LF** 以及会触发二次解析的 `% ! ^ & | < >`，其余参数再按 Windows 引号规则逐一定界（`/s` 仅控制外层引号剥离，不单独构成注入防护）；
   - `PATH` 自动探测只接受绝对路径目录（拒绝空项、`.` 与相对目录），防止不可信工作目录同名程序植入；
   - 索引锁在 POSIX 采用 `fcntl.flock`，在 Windows 采用显式 `seek(0)` 对齐的 `msvcrt.locking` 字节区间排他锁。


### 4.1 已知限制

- **X-01：同步 worker 环境可读 API token（计划 v2.1 修复）**：`scripts/sync.sh` 仍把 `API_TOKEN` 导出到同步 worker 的环境。worker 及其启动的 `git`、`ssh`、代理和凭据助手子进程都能从环境读到该 token。v2.0.7 的 A2 只对匹配 `GITEA_URL` 的 token 路径屏蔽凭据助手（`-c credential.helper=`），不清除环境变量。v2.0.8 的 C11 只收窄 MCP 服务端只读与探测子进程的环境，**不改变** `sync.sh` 及其 worker 继承 token 的行为。缓解：使用只读、最小权限的 token（见 §1.2 步骤 2）；同步主机不配置、不运行不可信的 git 扩展（自定义凭据助手、`core.sshCommand`、代理命令、钩子等）。完整的凭据传递重构计划在 v2.1。
- **外部向量端点由部署方信任，不在 SSRF 防护范围**：`vector.embedding.query_url` 与 `vector.store.url` 由部署方配置，服务端按配置原样请求。适配器只拒绝 HTTP 重定向（`redirect: 'error'`）、内嵌凭据（`userinfo@`）和超限响应，不拦截环回、私网或链路本地地址，也不防 DNS 重绑定。只配置你信任的端点，并且不要让不可信方修改 `config.json` 或 `GITEA_*` 向量环境变量。
- **`search_docs(mode="semantic")` 不给仓名建议（v2.0.8）**：`repo` 未匹配时，`lexical` 与使用词法结果的 `hybrid` 会附 `Did you mean`；`semantic` 走独立的向量仓过滤路径，本版不给建议（见 §5.1）。

---

## 5. FTS5 索引原理与故障排查

### 5.1 索引性能与一致性机制

- **高性能增量构建**：每个仓库复用单个常驻 `git cat-file --batch` 管道（`BlobReader`），通过每仓 `(head_commit, policy_fp)` 联合门控跳过未变动且索引规则未变的仓库（稳态增量扫描仅需秒级，多 owner 共享同一索引库时各自独立收敛规则变更），并用独立 `doc_rowid` B-Tree 表将文档增删改定位压至 $O(\log N)$。升级后若新增了敏感路径排除规则，增量构建会通过 `index_meta.sensitive_filter_version` 自动清理旧库残留行，无需全量重建；只读查询路径均以 SQLite 只读模式（`?mode=ro` / 只读挂载回退 `?immutable=1`）打开索引库，不在未建库目录创建 `state/`。
- **容错构建（v2.0.3）**：空仓库（零 ref）被跳过并清理其旧索引行；`HEAD` 悬空时回退到第一个本地分支；单仓读取失败只隔离该仓，其余照常索引，整轮结束后以 `INDEX_READ_FAILED: N 个仓索引失败…` 非零退出。`gts --reindex --full` 先写 `gitea-fts.sqlite.new` 再原子替换，失败或被中断时旧索引原样保留、搜索不中断。
- **四表 1:1 一致性自检**：健康索引满足 `file_blobs == docs_fts == docs_fts_docsize == doc_rowid`。随时可通过 `gts --fts-stats` 或 `gts --doctor --json` 检查；若异常或从 `≤ v1.2.2` 升级触发 `INDEX_REBUILD_REQUIRED`，执行 `gts --reindex --full` 即可全量重建。

- **双词查询零命中诊断**：`search_docs` 对**分词后为 2 个有效词项**的查询保留 AND。零命中时，FTS5 在相同 owner、repo 和 kind 范围内检查这两个有效词项，显示缺失词项的位置，或提示两个分词各自命中但没有共同出现（若 2 个原始词经 jieba 分词后达到 ≥ 3 个有效词项，仍按既有有界 OR 回退处理）。CLI JSON 的 `missing_term_positions` 使用从 1 开始的词项位置，空数组表示两个分词各自都有命中。启用敏感路径过滤时，每个词最多检查 256 条候选路径。扫描达到上限且仍无法确定结果时，省略该字段。

- **向量服务熔断与恢复（v2.1.0）**：向量检索按调用阶段、端点、Qdrant 集合及当前凭据隔离故障。每次向量请求的 embedding 与 store 阶段共享最多 30 秒等待预算；单个上游调用最多 15 秒，每阶段每请求最多 2 次上游调用，具备剩余调用预算的单腿阶段可对合格错误重试一次，两次调用间隔至少 250 毫秒。Qdrant grouped 查询的主查询与 supplement/fallback 共用 store 两次调用上限，每条腿最多一次，不因其中一腿瞬态失败再消耗另一腿预算。只对 timeout、HTTP 408/5xx 与连接重置重试；401/403、拒绝连接、无效参数、主动取消及 429 不重试。401 立即开路；embedding 的 403 立即开路；HTTP store 的 403 连续 3 次开路；连接拒绝/重置、timeout、408、每个具体 5xx 状态分别连续 2 次开路。按阶段调用的最终结果计数。不同计数类别会中断前一类别的连续记录，主动取消和无效输入不计入。例：503、500、503 不开路，紧接着再出现 503 才开路。请求、阶段和退避均使用单调时钟（但 **HTTP-date 格式的 `Retry-After` 解析使用墙钟**，非单调时钟）。429 单次开路并遵守 `Retry-After`（数值秒溢出与远期 HTTP-date 均统一封顶 `3600` 秒），并发 429 只可延长冷却、不可缩短；冷却至少 60 秒。如果需要的等待超过本次剩余预算，请求立即结束，不再调用上游。每次派发前重新检查熔断状态，包括重试和 Qdrant 第二次调用。开路期不访问上游；冷却后同阶段/端点最多一个半开探测、至多一次上游调用（Qdrant 半开探针走 ungrouped `limit*4`、`enforceMinScore:false`、`groupedServerSide:false`），成功关闭，失败至少再开路 60 秒（例外：真实派发上游请求前即因预算耗尽退出时释放半开探针槽而不误重开；退避期或晚醒导致预算耗尽时，保留并按底层可重试错误 `cause` 计入连续失败）。同 epoch 下按**完成顺序**（而非发起顺序）更新连续失败计数（streak）。成功请求清零该阶段失败计数。最多保留 256 个熔断状态。达到上限时优先淘汰空闲且已关闭或冷却已到期的记录，必要时也会淘汰仍在冷却的空闲记录，该键可提前重试。如果所有记录都在处理请求，新键照常请求，当前调用不记录熔断状态。熔断期间，`hybrid` 会报告 `VECTOR_DEGRADED` 并使用 FTS5，`semantic` 会返回 `VECTOR_UNAVAILABLE`。
- **`search_docs` 仓名建议（v2.0.8）**：`repo` 未匹配时，`gts -D --json` 输出 `repo_suggestions`（`rc=0`），与代码检索共用 `GITEA_OWNERS` 可见清单、编辑距离算法、最多三项的限额与脱敏；MCP 在 `lexical` 与使用词法结果的 `hybrid`（含降级）中以普通说明行显示 `Did you mean`，小预算时整行省略（**无运行时提示**）。**已知限制**：`mode="semantic"` 走独立的向量仓过滤路径，本版不给仓名建议，计划在后续版本评估。
- **hybrid 降级计时（v2.0.8）**：`VECTOR_DEGRADED`（向量启用但失败，含超时与熔断短路）与 `FTS_DEGRADED` 的首行耗时改为服务端经过时间（单调时钟，覆盖并行段的等待），并分列词法内部耗时与向量分支耗时（失败时为到失败为止的时长），各阶段不相加。FTS 未给出内部耗时时只显示经过时间。向量未启用的降级、`semantic` 与双路成功的耗时口径不变；审计字段 `internal_ms` / `embed_ms` / `vector_ms` 不变。
- **缩减 `GITEA_OWNERS` 重建索引警示（`A3`）**：`gts --reindex --full --owners <子集>` 在现有 SQLite 库上**不会删除**其他旧 owner 的历史行；缩减 `owners` 范围时，必须重建干净的新索引库后再原子替换现役库。

### 5.2 常见故障速查表

| 故障现象 | 常见原因与排查处置 |
|---|---|
| **已推送远端的代码/文档搜不到** | 尚未同步本地镜像：执行 `bash scripts/sync.sh -q`（自动更新索引），并用 `gts --doctor --json` 检查 `mirror_sync` 状态。 |
| **中文关键词检索报错 `DEPENDENCY_MISSING` 或 0 命中** | Python 环境缺少 `jieba` 或尚未建库：执行 `python3 -m pip install '.[fts]'` 后运行 `gts --reindex`。 |
| **旧索引报错 `INDEX_REBUILD_REQUIRED`** | 本地索引仍为 `v1.2.2` 及更早的裸仓名格式（`user_version=0/1`）：运行 `gts --reindex --full` 重建 `owner/repo` 索引。`v2.0.2` 因构建中途失败而遗留的索引（行均为 `owner/repo`）会在下次增量构建时自动恢复，无需 `--full`。 |
| **`INDEX_UPDATE_FAILED` / `INDEX_READ_FAILED`** | 看 `$GITEA_MIRROR_ROOT/state/index-last.log` 末尾：会列出失败的仓与阶段；其余仓已正常索引，修复后下一轮增量自动补齐。 |
| **`sync.sh` 退出 `75` / 结果里出现 `SYNC_BUSY`** | 另一轮同步正在进行（锁 `state/sync.lock`），属正常让路；若长期如此，检查是否有挂死的同步进程（`state/sync.lock` 由该进程持有）。 |
| **`sync_mirror` 返回 `SYNC_DEGRADED`** | 已知仓已同步成功，但本轮 API/SSH 仓库枚举不可用而回退到缓存（`cache`）或本地目录（`disk`），新推送仓库可能未被发现；检查 `GITEA_URL` / `GITEA_TOKEN` 或 SSH 连通性后重试。 |
| **`FILE_TOO_LARGE` / `OUTPUT_TOO_LARGE`** | 资源护栏触发：用 `search_code` 定位片段；确需放宽再调大 `GITEA_MAX_BLOB_BYTES` / `GITEA_MAX_CHILD_OUTPUT_BYTES`。 |
| **`PARTIAL_RESULT(GIT_SEARCH_FAILED)`** | 个别镜像仓损坏或不可读：按失败详情中的仓名运行 `git --git-dir=<root>/<owner>/<repo>.git fsck` 或重新 `clone --mirror`。 |
| **Node 20.11~22.14 报缺 `sqlite3` / `zstd`** | 低版本 Node 回退依赖系统 CLI：安装系统 `sqlite3` 与 `zstd` 包，或升级至 Node 22.15+ LTS。 |
| **Windows 报 `找不到可执行的 gts CLI`** | 安装 Python ≥ 3.10 与 `jieba`（包内 `bin\gts` 会自动经已校验的 Python 直跑），或执行 `python -m pip install ".[fts]"` 生成 `Scripts\gts.exe`（亦可将 `$env:GITEA_SEARCH_CLI` 设为单个 `.exe` 完整路径）。 |
| **修改配置或升级代码后宿主未生效** | MCP 为宿主常驻子进程：重载宿主（Linux 下亦可运行 `bash scripts/respawn-mcp.sh` 平滑重启子进程）。 |
| **DSH `session-query.sqlite-wal` 体积过大** | 运行 `node scripts/dsh-session-health.mjs --fix` 执行在线 `PRAGMA wal_checkpoint(TRUNCATE)`。 |
| **只读挂载（`0555`/`ro`）下的 FTS5 WAL 索引读取** | `indexer.py` 每次构建结束执行 `PRAGMA wal_checkpoint(TRUNCATE)` 并核验 `(busy, log, checkpointed)`；仅当 `-wal` 不存在或已截断为 `0` 字节时，只读挂载（无 `-shm`）才会使用 `?immutable=1` 零写盘读取主库快照。若存在非空 `-wal` 且只读环境无法建立 `-shm` 共享内存，读取端与 `doctor-mcp` 均严格 fail-closed 报错 `FTS_WAL_UNCHECKPOINTED`（绝不返回可能过期的旧主库快照），请先在写入端待并发读结束后执行 `sqlite3 gitea-fts.sqlite "PRAGMA wal_checkpoint(TRUNCATE);"`。 |

### 5.3 本地回归验证命令（源码仓库内执行）

```bash
npm test             # Node 跨平台单元与协议契约测试（node --test）
npm run test:python  # Python 核心回归与文档/配置契约测试
npm run test:e2e     # 31 项合成裸镜像与 MCP 全链路验收
npm run test:all     # 一键运行上述三层完整测试集
npm run test:pack    # 树外验证 npm pack 打包产物完整性与 stdio 探针
npm run test:hygiene # 公开树敏感凭据/内网坐标与干净工作区扫描
```

### 5.4 调用审计埋点、调试分析组件（`gts-audit`）与伴生可视化调试

默认完全关闭（零磁盘 I/O）。需要审计宿主调用频率、阶段分布与省时收益时，可组合使用双层能力：

1. **服务端 JSONL 审计埋点（可选开启，稳定契约 `schema: 1`）**：在宿主的 MCP `env` 中设置 `GITEA_AUDIT_LOG=1`（按月写入用户状态目录 `audit-YYYY-MM.jsonl`，或指定显式 `.jsonl` 文件路径）。默认仅记录工具名、耗时、命中数、输出字节、护栏截断标志与脱敏后的 `query_len` / `query_sha8`；仅在显式设 `GITEA_AUDIT_INCLUDE_QUERY=1` 时记录截断原始查询词。
   - **公开 JSONL 契约（`schema: 1`）**：每行一条 JSON 记录，固定包含 `schema`、`ts`、`started_ts`、`proc_session_id`、`pid`、`ppid`、`client`、`tool`、`raw_tool`、`deprecated_alias`、`args_meta`、`elapsed_ms`、`resp_bytes`、`truncated`、`is_error`，以及可选字段 `matched_total`（匹配总数）、`returned_count`（实际返回数）、`zero_hit_reason`（零命中原因）、`paginated`（发生分页）、`guardrail_truncated`（护栏裁剪）、`client_version`、`internal_ms`、`search_mode`（`lexical`/`semantic`/`hybrid`）、`vector_degraded`、`embed_ms`、`vector_ms`、`hits`、`hit_repos`（命中仓库名，至多 10 个）、`redacted_hits`（本次输出被自动脱敏的处数）、`blocked_sensitive`（被敏感路径护栏屏蔽的命中数）；敏感统计与向量耗时字段仅在适用且非空时出现，均不含任何密钥或文件内容。任何外部看板、脚本或伴生 UI 均可直接消费该 JSONL 流，无需导入服务端内部模块。
2. **离线调试分析 CLI（`scripts/audit-usage.mjs` / `gts-audit`）**：同时聚合服务端审计日志与本机宿主会话转录（T3/Antigravity、DSH v4、Codex），自动剥离 lazy MCP schema 读取开销，按「检索意图簇（Search Episode）」聚类去重并输出三档（保守 / 基线 / 乐观）净省时估算。质量指标 `zero_returned_with_hits_calls` 统计审计日志中 `hits > 0` 且 `returned_count = 0` 的成功检索：

```bash
# 自动探测默认状态目录与本机宿主会话目录
node scripts/audit-usage.mjs

# 显式指定自定义宿主目录并导出 Markdown / JSON 报表
node scripts/audit-usage.mjs --dsh-home ~/.dsh --t3-dir ~/.t3/userdata/providers --since 7d --markdown
node scripts/audit-usage.mjs --audit-log ~/.local/state/gitea-search-mcp --json
```

3. **在线可视化检索调试（独立伴生客户端）**：`gitea-search-mcp` 坚持纯 stdio MCP Server 边界，不内置 Web 面板或 HTTP 端口；如需在浏览器中做实时 `tools/call` JSON-RPC 报文调试、耗时观察或与向量栈做多路排名对比，可使用独立的零依赖只读 MCP 客户端伴生工具（如 `agent-archive-viewer`）通过标准 stdio 挂载本服务：

```bash
# 方式 A：一键探测本地仓库（自动识别项目 .venv 与 gitea-search-v2 协议配置）并启动
archive-viewer mcp link /path/to/gitea-search-mcp --mirror-root /path/to/git-mirror --owners my-org
archive-viewer

# 方式 B：纯环境变量零落盘启动
HOST=127.0.0.1 PORT=3080 \
  MCP_CMD=node \
  MCP_ARGS_JSON='["/path/to/gitea-search-mcp/bin/mcp-server"]' \
  MCP_PROFILE=gitea-search-v2 \
  archive-viewer
```

> 分工建议：**`gts-audit`** 负责离线历史维度的调用覆盖率、阶段分布与净省时估算；独立 Web Inspector 负责在线交互式的单次召回质量与原始 JSON-RPC 报文调试。
