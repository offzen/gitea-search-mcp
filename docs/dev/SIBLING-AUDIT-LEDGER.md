# v2.0.4 同类兄弟缺陷横向审计台账（SA-01..SA-25）

> 本文归档 `v2.0.4` 对 `v0.1.1–v2.0.4` 历史审计缺陷所做的全仓同类排查（Class-Wide Sibling Audit）技术细节，不随 `npm pack` 对外分发，保持根目录 `CHANGELOG.md` 面向最终用户精简可读。

## 核心加固项摘要

1. **同名分支/标签消歧与 NUL 分隔输出（SA-01 / SA-11）**：
   - `lib/server.mjs` `read_file` 在省略 `ref` 时通过完整 `symbolic-ref HEAD`（`refs/heads/*`）锁定默认分支 OID，防止同名标签阴影覆盖；
   - `bin/gts` 路径模式（`ls-tree -r -z`）与文件列表模式（`git grep -l -z`）统一采用 NUL 分隔解析，防止含 `\`、`"` 或换行符的 POSIX 文件名被 Git C-quoting 破坏。
2. **会话导出线性时间私钥遮蔽与凭据规则对齐（SA-02 / SA-18）**：
   - `scripts/session-export-incremental.py` 复用线性时间 `O(n)` 私钥块状态机，对齐 N2 单行密钥规则与 `assistant/message` 字符串负载解析，并使用原子临时文件替换写入导出状态。
3. **SQLite 句柄闭合、`busy_timeout` 前置与符号链接防逃逸（SA-03 / SA-12 / SA-19）**：
   - `lib/indexer.py` 所有只读连接统一经 `contextlib.closing()` 闭合，并在任何 schema 检查之前设置 `PRAGMA busy_timeout=2000`；
   - `indexer.py` 与 `scripts/dsh-session-health.mjs` 遍历 DSH `sessions/` 目录时显式禁用符号链接跟随，保留真实 `node:sqlite` 错误并在 CLI 回退路径启用 `-bail`。
4. **子进程信号清理、Windows 版本排序与 UTF-8 控制台保护（SA-04 / SA-20..SA-25）**：
   - 生产与测试 Shell 脚本统一为临时文件与目录锁注册 `EXIT` / `INT` / `TERM` 清理 trap，兼容 macOS Bash 3.2 空数组与紧邻中文字符变量展开；
   - `bin/gts` 在 Windows 同步超时下使用 `taskkill /t /f` 终止整棵进程树，保持 Ubuntu 20.04 Python 3.8 基线路径零 `removeprefix` 调用；
   - `lib/server.mjs` 与 PowerShell 脚本按数值倒序探测 `Python3xx\Scripts\gts.exe`，所有 `.ps1` 文件保持 UTF-8 BOM，所有独立与内嵌 Python 入口统一调用 `reconfigure(encoding="utf-8")`；
   - `scripts/audit-usage.mjs` 在全部 4 个日志解析器中统一将 `read_file` 与 `sync_mirror` 排除出 `isZeroHit`。
5. **自动化防回退门禁**：
   - 由 `scripts/ci/check-static-invariants.py`（18 条 L1 静态不变量）与 `scripts/ci/run-mutation-check.py`（27+ 个靶向变异体）机械锁定。
