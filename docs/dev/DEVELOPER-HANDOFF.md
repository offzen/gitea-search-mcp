# 开发者接手指南 · v2.0.5

当前 [package.json](../../package.json) 和 [pyproject.toml](../../pyproject.toml) 声明的版本均为 2.0.5。排查问题时请同时记录提交号、操作系统、Git 版本和有效配置；同一版本号在不同环境或可选配置下可能对应不同的搜索与索引行为。

## 先跑通一次请求

在仓库根目录运行以下 Bash 命令。使用独立 Python 虚拟环境和新的临时目录，Node ≥ 20.11，Python ≥ 3.10 且 SQLite 支持 FTS5，Git ≥ 2.25。CI 的完整回归还会用到 zstd。

```bash
work=$(mktemp -d)
python3 -m venv "$work/venv"
source "$work/venv/bin/activate"
python -m pip install jieba PyYAML
npm ci --ignore-scripts --no-audit --no-fund

export GITEA_SEARCH_CONFIG="$work/config.json"
export GITEA_MIRROR_ROOT="$work/mirror" GITEA_OWNERS=local
export GITEA_SEARCH_CLI="$PWD/bin/gts"
bash scripts/quickstart-local.sh "$GITEA_MIRROR_ROOT"

python bin/gts --show-effective-config
python bin/gts --repos --detail --json
python bin/gts -D --json -- BM25
node bin/mcp-server --dump-schema --compact
node scripts/probe-stdio.mjs bin/mcp-server BM25
```

验收时，仓库清单应包含 `local/demo-project`，FTS 应命中默认分支的 `ARCHITECTURE.md`。探针经 stdio 初始化服务，列出五个工具，再分别以标准名和兼容别名执行代码搜索。若 CLI 已有命中而宿主仍失败，先比较宿主传入的环境、CLI 路径与工作目录，再查看 MCP 的 stderr。Windows 优先使用 Python 包生成的 `gts.exe`，未安装 `gts.exe` 时由 MCP 服务端自动校验本机可信 Python ≥ 3.10 直跑 `bin/gts`；平台安装见[运维手册](../OPERATIONS.md)，宿主模板与 systemd 单元见 [extras/](../../extras/)。

## 进程、入口与数据所有权

```mermaid
flowchart TD
    Host["MCP 宿主"] --> Node["Node stdio 服务"]
    Node --> CLI["Python CLI · bin/gts"]
    Node -->|"read_file"| Mirror["本地 Git 裸镜像"]
    CLI -->|"枚举和代码搜索"| Mirror
    CLI -->|"文档查询或重建"| FTS["Python 索引器"]
    CLI -->|"显式同步"| Sync["Bash 同步脚本"]
    Forge["Gitea / Forgejo"] --> Sync
    Sync -->|"更新 refs 和 HEAD"| Mirror
    Sync -->|"索引阶段"| FTS
    Mirror -->|"默认分支的树和 blob"| FTS
    FTS --> DB["SQLite FTS5"]
```

| 从哪里开始读 | 所负责的决定 |
|---|---|
| [bin/mcp-server](../../bin/mcp-server) → [src/index.js](../../src/index.js) → [lib/server.mjs](../../lib/server.mjs) | 普通启动走 `startStdioServer`（通过 `initialize` 下发 `SERVER_INSTRUCTIONS`）。导出 schema 单独走 `dumpSchema`（支持 `--compact` 与 `--compact-desc`），读取包版本，有 Node 依赖即可运行。两种模式均使用 `getExposedTools()`。 |
| [lib/config.mjs](../../lib/config.mjs) 和 [lib/config.py](../../lib/config.py) | 镜像根、owner、非敏感同步连接项 `gitea.{url,remote,git_user}` 与可选只读向量配置 `vector.*` 按显式参数、环境、配置文件取值，并汇总 `runtime_policy` 及每项来源（凭据仅暴露布尔标记）。缺省镜像根有平台默认值，owner 必须配置。显式配置文件无效会留下错误。Node 在首次初始化后缓存有效配置。 |
| [lib/vector-embed.mjs](../../lib/vector-embed.mjs)、[lib/vector-store.mjs](../../lib/vector-store.mjs)、[lib/vector-rrf.mjs](../../lib/vector-rrf.mjs) | 严格只读的外部查询向量化（`tei`/`openai`）、外部向量检索（`qdrant`/`http`，支持本地裸镜像 `owner/repo` 与裸仓名白名单映射及禁止重定向）与三维 `owner/repo\0ref\0path` RRF 融合；不包含离线建库管线。 |
| [bin/gts](../../bin/gts) 和 [gts_cli.py](../../gts_cli.py) | 前者解析参数、选择仓库、运行 Git 或调用索引器。后者是 Python 安装入口，负责找到随包安装的脚本。调仓库过滤从前者开始，调安装后找不到脚本从后者开始。 |
| [lib/indexer.py](../../lib/indexer.py) | 拥有 SQLite 表结构、写锁、版本迁移、每仓索引策略指纹（`repo_heads.policy_fp`）、分词、全文前置脱敏和排序。镜像根下的 `state/gitea-fts.sqlite` 可被多个 owner 共享且只读查询路径不创建目录。 |
| [scripts/sync.sh](../../scripts/sync.sh) | 枚举远端仓库、更新裸镜像、校验默认 HEAD、触发索引并记录状态。原生支持逗号分隔多 owner（共享同一把全局锁并在末尾统一跑一次增量索引）以及 `-r` 单仓局部同步（向索引器传 `--only-repos` 精确限定范围）。 |
| [lib/security.mjs](../../lib/security.mjs)、[lib/audit.mjs](../../lib/audit.mjs)、[lib/next-actions.mjs](../../lib/next-actions.mjs) | Node 与索引端在截取摘要、高亮或超长行裁剪之前先完成全文/全行敏感内容脱敏与敏感路径过滤，按配置记录审计事件、生成错误提示。调整策略时要同时检查 `lib/security.mjs` 与 `lib/indexer.py` 双端一致性。 |

`createServer` 在 MCP `initialize` 中通告使用准则 `instructions`，并通过 `tools/list` 公开五个标准工具名（设 `GITEA_COMPACT_TOOL_DESC=1` 可切换紧凑工具说明）。`tools/call` 将旧名映射到标准名，把取消信号传给处理函数，再把结果封装成 `content[0].text` 和可选的 `isError`。stdio 的 stdout 专供 JSON-RPC。定位时把协议输出、子进程的 JSON、诊断用的 stderr 分开看。当 `<mirror_root>/state` 已存在且可写时，FTS 搜索默认追加本地 `perf-metrics.jsonl`（设 `GITEA_PERF_LOG=0` 可关），MCP 审计日志默认关闭（`GITEA_AUDIT_LOG` 开启），只有 `sync_mirror` 会通过 MCP 更新 Git 镜像与 FTS 索引。

## 从一次调用追到数据

| 工具 | 调用路径 | 人工审核要确认的行为 |
|---|---|---|
| `search_code` | `searchCode → buildSearchArgs → gts → search_repo` | 默认枚举本地 heads，标签需 `include_tags`。先过滤 ref，再用对象 ID（OID）搜索；内容模式以 `_stream_grep_nz` 按 NUL/LF 严格分帧（支持含换行/制表符路径，并对含控制字符或以 `"` 开头的路径在单行文本输出做可逆 JSON 表示）。两个分支指向同一 OID 时只扫描一次，内容和路径命中仍保留各自的 ref。 |
| `read_file` | `readFile → resolveRepo → resolveRefOid → git cat-file -s / git show` | 在一次调用内按同一 OID 测大小和读内容，首行返回 `(lines X-Y of Z)`，可选 `line_numbers: true` 输出带 `N→ ` 行号且计入 `MAX_READ_BYTES`。先在完整行上完成凭据脱敏再按字节预算分页或裁剪超长单行。多 owner 同名仓裸名报 `AMBIGUOUS_REPO`。跨调用要复查同一快照，可显式传提交 OID。 |
| `search_docs` | `searchDocs → gts -D --json → search_fts`（及可选 `embedQuery + VectorStore.search → fuseRrf`） | 默认 `mode="lexical"` 以只读连接查询已索引的默认分支与有效扩展名（安全模板如 `.env.example` 剥后缀入库，`GITEA_INDEX_EXTS` / `GITEA_SESSION_PATHS` 变更通过每仓 `repo_heads.policy_fp` 触发增量重扫）；`>= 3` 个有效词在 `AND` 零命中时有界回退 `OR`（按 FTS5 真实词项/前缀语义验证至少命中 2 个不同词，标注 `partial_or_fallback`）。启用 `vector.enabled=true` 时支持 `semantic` / `hybrid`（按 `owner/repo\0ref\0path` 三维 RRF 融合，外部故障降级词法并标 `VECTOR_DEGRADED`）。全文与外部摘要均经过敏感路径过滤与凭据脱敏。 |
| `list_repositories` | `listRepositories → gts --repos [--detail] --json → pick_repos` | 枚举配置 owner 的本地 `<owner>/<repo>.git`；`detail: true` 以单次只读 SQLite 会话读取 `default_branch`、`head_sha`、`doc_count`、`last_indexed_at`，并结合 `state/last_ok` / `state/last_status` 计算镜像级 `stale`（零额外 `git` 子进程，未建库时不创建 `state/`）。远端新建仓是否已发现，要看同步枚举来源。 |
| `sync_mirror` | `syncMirror → gts --sync-only [-r repo] --json → run_sync → sync.sh` | CLI 把解析后的 root、多 owner 列表与可选单仓 `repo` 传给脚本，脚本对 `-r` 同时以 `--only-repos` 收窄增量索引范围，并以本轮 stdout 的 `SYNC_STATUS_RECORD` 生成 JSON，区分完整成功、`PARTIAL_SYNC`、`SYNC_BUSY`、`SYNC_DEGRADED` 和彻底失败。 |

**代码搜索的退出码要和结果一起读。** CLI 正常命中为 0，普通 Git 搜索干净零命中为 1，显式 repo 筛选后无仓则返回 0 和 `repo_unmatched`。有仓读取失败时返回 2 并在 JSON 中附 `errors`。MCP 对“仍有命中且有结构化仓错误”返回命中并标记 `PARTIAL_RESULT`，无可用命中时报告失败。更改参数转发时保留 `--name=value` 与查询前的 `--`。

**FTS 的 total 是本页条数。** 当前候选窗口为 `min(500, max(limit * 4, limit + 20))`。排序阶段只为新库选择 rowid，经过去重后才对入选行取 `body_raw` 生成摘要，两步共享一个读事务。MCP 会再做路径过滤，所以显示篇数还可能更少。[FTS 结果契约测试](../../test/fts-result-contract.test.py)

| total_relation | has_more | 调用方可作的判断 |
|---|---|---|
| `eq` | `false` | 候选已读尽，此次查询的唯一结果均已返回。 |
| `gt` | `true` | 窗口内已观测到至少一个额外唯一结果。 |
| `gte` | `null` | 窗口已满，去重后无法判定窗外还有多少结果。 |

## 写入、发布与失败恢复

**同步先确定枚举范围，再决定清理权限。** API 分页积累到临时文件，读取终止空页后才接受完整结果。后页拉取失败、无效页、连续重复页或页数超限会使该次 API 枚举失败；脚本再按所选模式尝试其他来源。退到缓存或磁盘时，已知仓仍可刷新，但新仓可能缺席。局部同步、降级、单仓失败或作业计数异常都会向索引器传 `--no-global-prune`；`-r` 局部同步进一步传 `--only-repos` 限定精确 `owner/repo` 集合，可识别的 fetch、clone、HEAD 失败仓另外进入 `--skip-repos`。[同步阶段测试](../../test/sync-stage6-contract.test.mjs)

**Git 更新和索引发布有各自的成功条件。** 镜像可能已收到新提交，而 FTS 仍服务旧快照。先看 `<root>/state/last_status` 的 `sync_scope`、`enum_source`、`degraded`、`sync_status`、`index_status`。如索引失败，再看 `state/index-last.log`。`last_sync` 记录走到收尾的尝试；全范围已知作业成功且索引未报失败时才刷新 `state/last_ok`。缓存降级或索引器缺失而跳过时，也可能刷新该时间戳。同步锁冲突由脚本返回 75，上层显示 `SYNC_BUSY`。[同步状态解析](../../lib/mirror_state.py)

**重建前先判断写入哪一个库。** `build_index` 持有 `state/indexer.lock`。只有全量构建、允许全局清理且没有 repo 过滤或跳过列表时才在 `.new` 工作库构建。指定 owner 做全量重建时，`_retain_other_owners` 从旧库拷入作用域外、可识别 owner 的记录，并保持 FTS rowid 与映射一致。旧索引中的裸仓名无法可靠恢复 owner，需要从镜像重建。

| 状态 | 发布或恢复行为 |
|---|---|
| 增量构建，某仓有文件变化或策略指纹变化 | `repo_heads` 按 `(ref, head_commit, policy_fp)` 联合门控跳过未变仓；`GITEA_INDEX_EXTS` 或 `GITEA_SESSION_PATHS` 变化时保留 `file_blobs` 原有清单并在单仓 savepoint 内重分类保留项、差集删除消失项、原子更新 `docs_fts`、`doc_rowid`、`file_blobs` 和 `repo_heads`。树或 blob 读取失败会回滚该仓 savepoint 并保留先前四表 1:1 对齐数据，其他仓可继续。 |
| 旁路全量构建成功 | 正式库已存在时以 SQLite `backup` 发布，已打开的 WAL 读事务可读完旧快照；正式库尚不存在时关闭工作连接，再用 `os.replace` 发布。 |
| 旁路构建缺少指定 owner 目录 | 放弃发布并清理旁路库。应先核对挂载和 owner 配置。 |
| 旁路构建有单仓读取失败 | 若已有可用库则保留它；若没有可用旧库，可发布健康仓的结果，整轮仍以错误结束。下一轮修复输入后可重试。 |

这些状态可通过[带活动读者的 owner 局部全量重建测试](../../test/owner-qualified-repos.test.py)和[索引恢复测试](../../test/indexer-resilience.test.py)逐项核查。显式配置的排除清单另有清理逻辑，审核“失踪仓可以删除”的条件时应分别检查这两处。

## 接手后的后续演进审查点

下面是可以独立评估的后续演进方向。先在临时镜像建立可观察的基线，再调整实现。

| 优先顺序与位置 | 当前行为及影响 | 改进的验收条件 |
|---|---|---|
| 1 · 同步缺索引器提示，`sync.sh` / `syncMirror` | 索引脚本缺失时记录 `index_status=skipped`，完成提示可能让调用者以为文档可立即搜到。 | 用临时部署缺件的用例同时比较退出码、CLI JSON、MCP 文案和上次可用索引。先决定“仅 Git 更新成功”如何对调用方呈现，再修改状态映射。[同步失败回归](../../test/sync-index-failure.test.mjs) |
| 2 · 代码搜索仓库筛选提示，`searchCode` / `searchDocs` | CLI 返回 `repo_unmatched` 和 `note`。文档搜索会显示该原因，代码搜索的零命中路径给出通用提示。仓名拼错容易被理解为查询词不存在。 | 在非空镜像中比较“未知仓”和“已知仓无关键词”两次调用。前者应能指出仓名问题，两者都保持普通零命中语义。[CLI 范围测试](../../test/repo-zero-hit.test.py) |
| 3 · 多分支搜索内存，`search_repo` | 同一 tip 的 Git 调用已复用，但内容与路径模式仍把各 ref 的命中追加到 `recs`。相同 tip 的分支增多时，返回前的中间列表也会增大。 | 固定文件和提交，只改变共享 tip 的分支数。记录 Git 调用数、峰值内存、返回顺序和 `capped`。延迟展开结果的改动必须保留 ref、计数和截断含义。[同 tip 回归](../../test/audit-203-core.test.mjs) |
| 4 · FTS 重复文档较多的仓，`search_fts` | 有界窗口限制 SQL 候选量，也可能漏看窗外的唯一文档。增大窗口会增加排序、扫描和读事务的成本。 | 使用同仓重复 blob、跨仓副本和大正文三组样本。比较返回的唯一结果、`total_relation`、耗时及读取量，再决定是否按需扩窗。[分页展示测试](../../test/fts-pagination-metadata.test.mjs) |

若要拆分组件，适合先从上述第 1 项的同步状态映射，或第 2 项的零命中结果渲染着手。这两处都有可观测的 CLI 和 MCP 输出。索引事务、跨平台进程取消、输出上限适合分别提交审核，便于定位行为变化。进程回收、Windows 启动器与平台路径约定见[工程说明](ENGINEERING-NOTES.md)，历史跨模块同类缺陷清单见[同类缺陷审计台账](SIBLING-AUDIT-LEDGER.md)。

## 变更如何验证

从仓库根执行；先跑与改动对应的组，再检查整条用户路径（完整分层体系见[测试手册](TESTING.md)）。

```bash
# 协议、v2.0.4/v2.0.5 增强与只读向量接口、Git 引用、FTS 展示
node --test test/dump-schema.test.mjs test/tool-aliases.test.mjs \
  test/v204-enhancements.test.mjs test/vector-search.test.mjs \
  test/v205-stage-b.test.mjs test/audit-203-core.test.mjs \
  test/git-error-not-zero-hit.test.mjs test/fts-pagination-metadata.test.mjs \
  test/read-window-byte-continuity.test.mjs

# 索引发布、兼容与恢复
python3 test/owner-qualified-repos.test.py
python3 test/indexer-resilience.test.py
python3 test/fts-result-contract.test.py

# 枚举覆盖、失败传播、静态不变量及开发文档链接
node --test test/sync-stage6-contract.test.mjs test/sync-index-failure.test.mjs
npm run test:shellcheck
npm run test:invariants
python3 test/documentation-contract.test.py

# 干净检出上的完整测试、变异校验、打包和仓库卫生检查
python3 scripts/collect-test-counts.py
npm run test:mutate
npm run test:pack
npm run test:hygiene
```

[GitHub Linux/macOS 工作流](../../.github/workflows/ci.yml)包含指定 Git 2.25.1 的搜索/读取验证，[GitHub Windows 工作流](../../.github/workflows/windows-ci.yml)验证原生启动器和进程行为：两者的自动 `push` / `pull_request` 触发目标均为 `main`（定稿分支如 `release/vX.Y.Z` 通过向 `main` 发起 PR 触发，推送 `v*` tag 时由 [`release.yml`](../../.github/workflows/release.yml) 经 `workflow_call` 在同一 tag SHA 上编排运行）；私有 Forgejo 的 [`gate2` Linux 工作流](../../.gitea/workflows/ci.yml)额外覆盖 `dev/**`、`release/**`、`fix/**` 推送及发往 `main` / `release/**` 的 PR。审核开发分支时应列出实际执行的命令、平台和跳过项。发行包与发布流程另见[维护者发版手册](RELEASE.md)。
