# 能力范围与不支持事项

本文是用户侧功能边界速查；具体安装步骤见 [`POST-INSTALL.md`](POST-INSTALL.md)，从 `v1.2.x` 升级见 [`UPGRADING.md`](../UPGRADING.md)。

## 支持的范围

- `search_code`（兼容旧名 `search_gitea` / `search_gitorca`）检索已同步到本地 bare mirror 的仓库，默认覆盖全部本地分支，传入 `include_tags: true` 可同时检索本地标签；尚未推送或尚未同步的内容不可见。
- `search_docs`（兼容旧名 `search_gitea_docs` / `search_gitorca_docs` 及语义/混合别名 `search_gitea_{semantic,hybrid}` / `search_gitorca_{semantic,hybrid}`）默认用 SQLite FTS5 词法检索当前已建索引的文档、会话、配置与脚本（`scope: default-branches`，中文查询依赖 Python 3.10+ 与 `jieba`）；可选通过 `config.json` 或环境变量接入外部只读 Embedding（`tei` / `openai`）与外部向量服务（`qdrant` / `http`，BYO Index）开启 `mode: "semantic"` 或 `mode: "hybrid"`（三维 `owner/repo\0ref\0path` RRF 融合，兼容完整 `owner/repo` 与裸仓名白名单映射，外部故障时 `hybrid` 自动降级词法并标注 `VECTOR_DEGRADED`）。
- `read_file`（兼容旧名 `read_gitea_file` / `read_gitorca_file`）按仓库（推荐 `owner/repo`）、ref 和仓内路径读取；建议先搜索定位，再小窗口读取。单文件超过 `GITEA_MAX_BLOB_BYTES`（默认 32 MiB）不可读（`FILE_TOO_LARGE`）；`ref` 必须是普通修订名。
- `list_repositories`（兼容旧名 `list_gitea_repos` / `list_gitorca_repos`）展示本地镜像仓，不会查询远端实时仓库清单。
- `sync_mirror`（`v2.0.3` 新增，无旧别名）显式触发本地镜像增量同步与 FTS 索引更新，是唯一会修改 Git 裸镜像与 FTS 索引表的工具；支持从 `config.json` 读取非敏感连接项 `gitea.{url, remote, git_user}`，受全局同步锁保护并显式上报 `SYNC_BUSY` / `SYNC_DEGRADED` / `PARTIAL_SYNC`。其余四个查询/读取工具均以只读方式访问 Git 对象、SQLite 索引与外部向量接口，不在未建库或只读挂载目录上创建 `state/`（仅当 `<mirror_root>/state` 已存在且可写时，`search_docs` 默认追加本地 `perf-metrics.jsonl` 性能统计，可通过 `GITEA_PERF_LOG=0` 关闭）。
- `bin/mcp-server --dump-schema [--compact] [--compact-desc]` 纯静态导出 OpenAI/Function Calling 兼容 JSON Schema，不读配置/镜像、不 spawn 子进程；`gts --show-effective-config` 与 `bin/mcp-server --show-effective-config` 输出最终生效配置、运行时策略与来源字典（密钥仅输出布尔标记）。

## 不会自动发生的操作

- 安装器不会替你决定何时同步远端、何时重载宿主，也不会重启 DSH。
- `onboarding` 与 `doctor-mcp` 只做检查/打印建议（含只读 SQLite `PRAGMA user_version` 检查）；不修改 profile、建立索引或触发同步。
- `sync_mirror` 会触发镜像同步与索引更新，是唯一会变更仓库与索引数据的工具；不要在循环中使用。`search_code` 不再接受 `sync`。并发调用是安全的（`sync.sh` 全局锁，后到者沿用当前镜像并标注 `SYNC_BUSY`），但每次都会占用并发名额与同步时间。
- MCP stdio 探针检查的是单独启动的 server，不等于宿主配置已加载或 GUI 工具已注册。

## 明确不提供

- 不提供无 Python 降级模式（Zero-Python fallback）：Python 3.10+ 与 `jieba` 为明确必备依赖，缺失时 fail-closed 并返回明确安装指引。
- 不内置 GitHub / GitLab 多源镜像同步器：`scripts/sync.sh` 仅面向 Gitea / Forgejo API；其他 Git 源可通过 `scripts/import-local.sh` 一键导入，或手工 `git clone --mirror` 到 `<root>/<owner>/<repo>.git` 后执行 `gts --reindex` 接入检索。
- 不支持搜索未推送到镜像的本地工作区源码；请先推送并完成镜像同步。
- 不承诺宿主侧工具名、前缀或 GUI 展示名固定；以当前宿主工具表为准。
- 不内置离线向量切块与建库管线（不包含 `vector_chunker` / `vector_indexer` / `gts --embed-sync` 或本地 `sqlite-vec`）：向量检索仅作为只读 HTTP 查询消费接口对接外部已建索引服务（BYO Index）。
- 不对外部向量端点做 SSRF 防护：嵌入与向量库地址由部署方配置并信任，适配器只拒绝重定向与内嵌凭据，不拦截环回、私网地址或 DNS 重绑定（见 [`OPERATIONS.md` §4.1](OPERATIONS.md#41-已知限制)）。
- Windows 原生 PowerShell 不直接运行 `scripts/sync.sh`；需要 Git Bash 或另行配置的镜像获取流程。
- npm `.tgz` 包已内置 `bin/gts` 与 `lib/*.py`（Linux/macOS 直跑，Windows 未安装原生 `gts.exe` 时自动选用已校验的 Python ≥ 3.10 以 `shell: false` 直跑包内 `bin/gts`，支持三端 `npx <.tgz>` 启动 MCP 服务），但不会在系统 `PATH` 注册全局 `gts` / `gts.exe` 启动器或自动安装 `jieba`；全局 CLI 与中文分词依赖仍通过 `pip install '.[fts]'` 安装。
- 不提供跨所有 refs 的 FTS 文档索引；需要非默认分支时使用 `search_code` 并按 `ref` 读取。
- 空仓库（尚无任何提交）不会进入索引，也不会产生检索结果；首次提交并同步后自动纳入。
- `search_code` 在部分仓失败时返回带 `PARTIAL_RESULT` 标注的命中，**不保证覆盖全部仓库**；`全库命中 ≥ N` 表示下界。
