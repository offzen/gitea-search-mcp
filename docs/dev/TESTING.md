# 标准化功能测试与质量门禁指南（TESTING）

本文定义 `gitea-search-mcp` 的**五层标准化测试流程**，将已知风险、边界条件与跨平台兼容性固化为可重复执行的自动化门禁，减少对临场人工/多模型摸排的依赖。

## 五层测试金字塔

| 层级 | 触发时机 | 标准入口 | 核心目标 |
|---|---|---|---|
| **L1 静态分析与卫生** | 每次提交 / PR | `npm run test:shellcheck`、`npm run test:invariants`、`npm run test:hygiene` | 拦截 Bash 引号/未定义变量/`SC2034`、23 项全仓同类结构不变量（`INV-01..INV-23`）、公开树与未发布提交历史敏感串及脏文件 |
| **L2 单元、契约、属性与故障注入** | 每次提交 / PR | `python3 scripts/collect-test-counts.py`（自动含 `test/property-*.test.*`） | 验证核心逻辑、MCP 契约、脱敏双端一致性、SQLite/Git/API 故障矩阵与 4 表不变式 |
| **L3 最低依赖与多平台隔离 CI** | PR / 发版前 | U2 `gate2`（[linux-gate.sh](../../scripts/ci/linux-gate.sh)）+ GitHub `ci.yml`（含 `ubuntu:20.04` 原生 Git 2.25.1 / `jq 1.6` + `macos-latest`）+ `windows-ci.yml` | 验证真实最低依赖、跨 OS 路径/CRLF/文件锁与四格打包（`wheel` / `sdist` / `npm .tgz`） |
| **L4 实机与隔离冒烟** | 改动涉及安装器/同步/索引/MCP 入口或发版前 | Linux 隔离冒烟（`probe-stdio.mjs` + `doctor-mcp.sh --verify`）+ Windows 实机全套与隔离桌面冒烟 | 验证真实 PE `gts.exe`、MCP stdio 握手、诊断脚本与现役数据零破坏 |
| **L5 覆盖率、变异测试与对抗审计** | 每次小版本发版前 | `npm run test:coverage`、`npm run test:mutate` + 外部模型对抗审计 | 暴露未覆盖分支与“弱断言假绿灯”；新发现必须沉淀为 L2 回归测试 |

---

## 常用本地命令

```bash
# L1: ShellCheck 静态检查 + 公开树卫生
npm run test:shellcheck
npm run test:hygiene

# L2: 全量 Node + Python（含属性测试）+ 31 项 E2E（带计数底线防静默跳过）
PYTHONDONTWRITEBYTECODE=1 python3 scripts/collect-test-counts.py
bash scripts/respawn-mcp.sh --selftest

# L3: 树外打包核验
npm run test:pack

# L5: 覆盖率与核心模块定向变异测试（纯临时副本执行，不改工作树）
npm run test:coverage
npm run test:mutate
```

---

## 必覆盖的故障注入与属性不变式

新增功能或修复缺陷时，优先对照以下矩阵补充自动化用例：

1. **脱敏与输入安全（[test/property-invariants.test.mjs](../../test/property-invariants.test.mjs)）**：
   - 随机 PEM 块、嵌套引号/注释、base64 载荷与 token 金丝雀：`lib/security.mjs` 与 `lib/indexer.py` 双端输出一致、零金丝雀泄漏、线性时间不退化。
   - 随机 `ref` 与仓内路径：`-` 开头、`..`、控制字符、`:`、UTF-8 与反斜杠不得绕过校验或触发 Git 选项注入。
2. **索引状态机与故障恢复（[test/property-indexer-state.test.py](../../test/property-indexer-state.test.py)、[test/owner-qualified-repos.test.py](../../test/owner-qualified-repos.test.py)）**：
   - 随机序列执行增/改/删仓、同名 tag 碰撞、单 owner 局部 `--reindex --full`、增量 `--reindex` 与损坏库自愈：每步后 `docs_fts`、`doc_rowid`、`file_blobs` 严格 1:1 对齐，且非目标 owner 数据零丢失。
   - `DELETE` 日志模式活跃读者下，发布索引必须有界失败（`INDEX_PUBLISH_LOCKED`）而非无限挂死。
3. **Git 与 API 边界（[test/audit-203-core.test.mjs](../../test/audit-203-core.test.mjs)、[test/sync-stage6-contract.test.mjs](../../test/sync-stage6-contract.test.mjs)）**：
   - 分支/标签同名、附注 tag（零额外 `rev-parse`）、blob tag（安全跳过）、20 同 tip 分支（仅 1 次 `git grep`）。
   - API 分页：合法空数组 `[]`、重复页、HTTP 200 错误体、第 2 页失败、超 200 页上限，均须保留既有完整缓存并上报 `enum_issue`。

---

## 变异测试与外部模型对抗审计准则

- **变异测试（`npm run test:mutate`）**：针对 `lib/config.mjs`、`lib/security.mjs`、`lib/indexer.py`、`lib/server.mjs`、`lib/vector-rrf.mjs`、`lib/vector-circuit.mjs`、`bin/gts`、`scripts/sync.sh`、`scripts/import-local.sh`、`scripts/dsh-session-health.mjs`、`scripts/doctor-mcp.ps1`、`scripts/audit-usage.mjs` 与 `scripts/session-export-incremental.py` 共 13 个核心模块/脚本的守卫条件，在隔离临时副本中逐一注入定向变异并运行快速单测；任何“存活变异体（SURVIVED）”代表断言存在盲区，发版前应补齐回归用例将其杀死。 v2.0.6 增加 `lib/indexer.py` 的 FTS 敏感路径诊断截断和 `lib/vector-circuit.mjs` 的向量冷却两项定向变异。
- **对抗审计闭环规则**：使用不同模型做发版前审计时，不接受纯口头推断；每条高/中危结论都必须附带**最小可执行复现用例（红测）**，修复后直接合入 L2 测试套成为永久防线。
