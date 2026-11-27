# v2.0.4 同类兄弟缺陷横向审计台账（SA-01..SA-25 & GS204-#1..#8）

> 本文归档 `v2.0.4` 对 `v0.1.1–v2.0.4` 历史审计缺陷及 GS204 发版前静态审计所做的全仓同类排查（Class-Wide Sibling Audit）技术细节，不随 `npm pack` 对外分发，保持根目录 `CHANGELOG.md` 面向最终用户精简可读。

## 核心加固项摘要

1. **同名分支/标签消歧与 `git grep -n -z` 精确字节分帧（SA-01 / SA-11 / GS204-#5）**：
   - `lib/server.mjs` `read_file` 在省略 `ref` 时通过完整 `symbolic-ref HEAD`（`refs/heads/*`）锁定默认分支 OID，防止同名标签阴影覆盖；
   - `bin/gts` 路径模式（`ls-tree -r -z`）、文件列表模式（`git grep -l -z`）及内容/计数模式（`git grep -n -z` → `_stream_grep_nz`）统一采用 NUL 分隔解析，并在单行文本输出中对含控制字符或以 `"` 开头的路径做可逆 JSON 表示，防止含 `\`、`"`、`\t` 或 `\n` 的合法 Git 文件名错位、生造记录或转义歧义。
2. **展示变换前全文/全行凭据脱敏与双端规则一致（SA-02 / SA-18 / GS204-#4）**：
   - `lib/indexer.py`（`redact_secrets_text` + `make_snippet`）与 `lib/server.mjs`（`read_file`）统一在折行、截取摘要窗口、`【...】` 高亮和超长单行字节裁剪之前对完整上下文执行脱敏，并通过属性测试验证 Node/Python 双端 120 组随机输入输出一致；
   - `scripts/session-export-incremental.py` 复用线性时间 `O(n)` 私钥块状态机，对齐 N2 单行密钥规则与 `assistant/message` 字符串负载解析，并使用原子临时文件替换写入导出状态。
3. **每仓原子策略指纹、精确单仓索引范围与只读 SQLite 护栏（SA-03 / SA-12 / SA-19 / GS204-#1..#3, #6, #7）**：
   - `lib/indexer.py` 将 `GITEA_INDEX_EXTS` / `GITEA_SESSION_PATHS` 规则指纹绑定至每仓 `repo_heads.policy_fp` 并在单仓 `SAVEPOINT` 内保留 `file_blobs` 差集更新，修复会话规则变更同时删文件残留索引及多 owner 共享索引全局指纹跨组织误跳过问题；
   - `scripts/sync.sh -r` 与 `scripts/import-local.sh` 统一向 `lib/indexer.py` 传递 `--only-repos` 精确 `owner/repo` 列表，避免局部同步扩散重扫其他仓库；
   - `search_fts` 有界 `OR` 回退改为在同一只读快照内按 FTS5 真实词项/前缀语义统计命中核心词数并保留 `FTS_QUERY_ERROR:` 契约；所有只读查询入口均使用 `create_dir=False` 与 `_connect_readonly_db`（`?mode=ro` / `?immutable=1`）并通过 `contextlib.closing()` 闭合句柄；
   - `indexer.py` 与 `scripts/dsh-session-health.mjs` 遍历 DSH `sessions/` 目录时显式禁用符号链接跟随，保留真实 `node:sqlite` 错误并在 CLI 回退路径启用 `-bail`。
4. **子进程信号清理、Windows 版本排序与 UTF-8 控制台保护（SA-04 / SA-20..SA-25）**：
   - 生产与测试 Shell 脚本统一为临时文件与目录锁注册 `EXIT` / `INT` / `TERM` 清理 trap，兼容 macOS Bash 3.2 空数组与紧邻中文字符变量展开；
   - `bin/gts` 在 Windows 同步超时下使用 `taskkill /t /f` 终止整棵进程树，保持 Ubuntu 20.04 Python 3.8 基线路径零 `removeprefix` 调用；
   - `lib/server.mjs` 与 PowerShell 脚本按数值倒序探测 `Python3xx\Scripts\gts.exe`，所有 `.ps1` 文件保持 UTF-8 BOM，所有独立与内嵌 Python 入口统一调用 `reconfigure(encoding="utf-8")`；
   - `scripts/audit-usage.mjs` 在全部 4 个日志解析器中统一将 `read_file` 与 `sync_mirror` 排除出 `isZeroHit`。
5. **多维发版前二审收口（F-01..F-20）**：
   - **线性复杂度与双端 1:1 安全护栏**：`kv_secret` 负向后行排除 `[A-Za-z0-9_-]` 并支持带转义引号密钥值，`unwrapPemLine` 改为无回溯尾部剥离，消除蛇形标识符与分号串 $\Theta(N^2)$ ReDoS；`findPrivateKeyLineIndices` 按 `(line, start, end)` 追踪同行 `END`+`BEGIN` 多把私钥块；`isSensitivePath`/`is_sensitive_path` 同时覆盖反斜杠归一化视图、POSIX 字面反斜杠文件名（如 `.env.prod\notes.md`）与末尾/内嵌控制字符，并在 `search_fts` 增加读取期兜底过滤；
   - **同步、只读 SQLite 与跨平台一致性**：`sync.sh` 强制校验 `^[A-Za-z0-9._-]+$` 仓名与 owner、禁用 SSH `ControlMaster`、剥离 URL userinfo 并向 `indexer.py` 显式透传 `--mirror-root` 与 `.venv` 解释器；`_connect_readonly_db` 与 `doctor-mcp.{sh,ps1}` 对 `locked`/`busy` 拒绝误降级 `?immutable=1`、在存在非空 `-wal` 时优先走 `?mode=ro` 读取已提交 WAL 帧、识别 `v2-inferred` 中断索引并保护只读权限位下零写盘；PowerShell 脚本统一设置 UTF-8 `OutputEncoding` 并隔离原生命令 stderr 告警；`dsh-session-health.mjs --fix` 仅对磁盘已验证 `v4` 文件改写 `revision`，在目录不可读、单会话迁移失败、WAL checkpoint `busy != 0` 或 SQLite 异常时保持原记录并以非零退出码上报。
   - **GPT 二审增量收口（GPT-01..GPT-12）**：`bin/gts` + `lib/server.mjs` 对超 64 KiB 截断命中行与 `lib/indexer.py` 对超 500 KiB 截断 Blob 统一先读取完整对象完成脱敏再裁剪（超 `GITEA_MAX_BLOB_BYTES` 时 fail-closed 省略正文）；`import-local.sh` 脱敏纯用户名 Token URL（`https://token@host/...`）、强制校核 origin 凭据清理并在重导入时同步上游默认分支 `HEAD`；`_retain_other_owners` 与原子发布仅在真实库文件损坏时走替换恢复，其余读取/权限异常一律中止以保护跨 owner 数据；`redactSecrets` 闭合私钥块与双端 PEM 行尾剥离全面改为 $O(n)$ 单次切片；`sync_mirror(repo)` / `--only-repos` 对空过滤集 fail-closed；双端对齐 `.pem` 隐藏文件名拦截与字面量 `[SECRET_REDACTED:...]` 摘要计数；`run-mutation-check.py` 对齐基线与变异体超时预算并将超时归入 `TIMEOUT` 非击杀。
   - **SA01-03 增量复核收口（SA-01..SA-03）**：`get_stats`（`gts --fts-stats` / `indexer.py --stats`）补齐 `(sqlite3.Error, OSError)` 保护并返回结构化 `FTS_DB_BUSY:` / `FTS_QUERY_ERROR:` 诊断而非裸崩，`_existing_index_is_usable` 与 `doctor-mcp.{sh,ps1}` 统一闭合只读连接句柄；`INV-22` 经 AST 校验所有 `_connect_readonly_db` 调用方必须显式捕获 `sqlite3.Error` / `Exception`，并新增 `SA01-M01` 变异体、YAML 短横线列表项脱敏双端正反用例与以 `"` 开头路径可逆 JSON 展示的文档契约断言。
6. **自动化防回退门禁**：
   - 由 `scripts/ci/check-static-invariants.py`（22 条 L1 静态不变量 `INV-01..INV-22`，含未闭合 `BEGIN` 洪泛线性耗时探针、`_connect_readonly_db` 调用方异常捕获 AST 门禁、`extras/clients/*.sh` 与 Python 3.8 AST 注解门禁）、`scripts/ci/run-mutation-check.py`（统一超时预算验证未变异沙箱全绿基线 + 37 个靶向变异体，禁止超时冒充击杀）、`test/documentation-contract.test.py`（校验 `npm pack` 随包文档零跨排除目录相对链接）与 `test/gs204-audit.test.mjs` 机械锁定。
