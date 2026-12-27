# 标准化功能测试与质量门禁指南（TESTING）

本文定义 `gitea-search-mcp` 的**五层标准化测试流程**，将已知风险、边界条件与跨平台兼容性固化为可重复执行的自动化门禁，减少对临场人工/多模型摸排的依赖。

## 五层测试金字塔

| 层级 | 触发时机 | 标准入口 | 核心目标 |
|---|---|---|---|
| **L1 静态分析与卫生** | 每次提交 / PR | `npm run test:shellcheck`、`npm run test:invariants`、`npm run test:hygiene` | 拦截 Bash 引号/未定义变量/`SC2034`、24 项全仓同类结构不变量（`INV-01..INV-23` 与 v2.0.9 门禁登记表 `INV-27`）、公开树与未发布提交历史敏感串及脏文件 |
| **L2 单元、契约、属性与故障注入** | 每次提交 / PR | `python3 scripts/collect-test-counts.py`（自动含 `test/property-*.test.*`） | 验证核心逻辑、MCP 契约、脱敏双端一致性、SQLite/Git/API 故障矩阵与 4 表不变式 |
| **L3 最低依赖与多平台隔离 CI** | PR / 发版前 | U2 `gate2`（[linux-gate.sh](../../scripts/ci/linux-gate.sh)）+ GitHub `ci.yml`（含 `ubuntu:20.04` 原生 Git 2.25.1 / `jq 1.6` + `macos-latest`）+ `windows-ci.yml` | 验证真实最低依赖、跨 OS 路径/CRLF/文件锁与四格打包（`wheel` / `sdist` / `npm .tgz`） |
| **L4 实机与隔离冒烟** | 改动涉及安装器/同步/索引/MCP 入口或发版前 | Linux 隔离冒烟（`probe-stdio.mjs` + `doctor-mcp.sh --verify`）+ Windows 实机全套与隔离桌面冒烟 | 验证真实 PE `gts.exe`、MCP stdio 握手、诊断脚本与现役数据零破坏 |
| **L5 覆盖率、变异测试与对抗审计** | 每次小版本发版前 | `npm run test:coverage`、`npm run test:mutate` + 外部模型对抗审计 | 暴露未覆盖分支与“弱断言假绿灯”；新发现必须沉淀为 L2 回归测试 |

---

## 常用本地命令

M1 结构门禁的运行命令为 `node --expose-internals scripts/ci/check-m1-structure.cjs`。
它使用 Node 随附的私有 Acorn 模块 `internal/deps/acorn/acorn/dist/acorn`，仅供开发门禁使用。
遇到 `MODULE_NOT_FOUND` 时，先核对命令是否传入 `--expose-internals`，再记录 `node --version` 并确认当前 Node 构建仍提供该模块。
模块加载失败属于门禁环境故障，不能计为门禁通过或变异击杀。

v2.0.8 私有门禁按实测通过数减 2 设 Node 下限。Linux 门禁机入口为
`scripts/ci/linux-gate.sh`，启用 `--linux-gate` 后下限为 455（实测 457/463）。
macOS 的 `ci.yml` 保留既有 Node 通过数下限 446，本轮没有按实测数减 2 重定下限。
2026-12-16 私有验证仓库 run `49799217356` 在**中间历史候选**
`cac3e089ab674819dc5639a3862fa65261285cb0` 上通过两次（不绑定已发布的 `v2.1.0` `f7e8a344163a0ab2cdc18c4ae21a2b8d6226cb44`；发版前须以最新候选重跑或引用对应 run）：

| attempt / job ID | runner | Node | Python | Node pass / total | skip | floor / margin | Python / E2E |
|---|---|---|---|---|---|---|---|
| 1 / `153426678477` | `darwin-arm64` | 22.24.0 | 3.12.10 | 475 / 482 | 7 | 446 / 29 | 13 套件 / 31 项 |
| 2 / `153443324677` | `darwin-arm64` | 22.23.5 | 3.12.10 | 475 / 482 | 7 | 446 / 29 | 13 套件 / 31 项 |

两轮都只执行 `test-macos`；私有仓未启用 `run_all_platforms=true`，因此 Ubuntu 的 `test`、
`git-minimum`、`package` job 均跳过，伴随 Windows CI run `49799217470` 的四个 Windows job 也全部跳过。
这些结果不能作为该候选的 Windows、Ubuntu 最低依赖或打包/卫生门禁通过证据。

macOS job 在套件前检出固定基线 `c2a611c1ad350281e2d74f28fad26c552392d88b`、安装其 Node 依赖，
并导出 `GS_P1_BASELINE_ENTRY` 运行 `P1-D-baseline`；然后执行 ShellCheck、静态不变量、
Node/Python/E2E 全套及必跑用例逐项核验，另有 `ci-macos-v7-04` 对两个 V7-04 用例逐 ID 核验。
两轮的必跑清单均为 57 项 Node、3 项 Python、34 个来源选择器通过，V7-04 两项均通过。
F11 锁竞争用例用 Python `fcntl.flock`（Unix `flock(2)` 文件锁）持锁，可在没有 `flock(1)` 的
macOS 上验证 `sync.sh` 的 Perl/Python `flock(2)` 回退路径。
`respawn-mcp.sh --selftest` 只在 Linux 门禁运行，因为其进程枚举依赖 Linux `/proc`。
上述原生 CI 结果绑定实现候选 OID，后续文档提交不自动继承为同一 OID 的 CI 结果。

原生 Windows 使用 `python scripts/collect-test-counts.py --native-node-out win.tap`。
它运行 npm 全套，直接调用独立 TAP 检查，并要求 W7-2、W8-6 至 W8-9 和 PowerShell 显式入口实际通过。
任一步失败均返回非零。已有 TAP 不覆盖。另行保留 stderr、退出码、Python 和静态检查结果。
WSL2 在 Linux 家目录全新检出并执行 `npm ci`，不得链接 Windows 的 node_modules。
运行 `timeout 120 python3 scripts/collect-test-counts.py --native-node-out wsl.tap`，
串行覆盖 M1（含进程环境）、中止信号、响应预算、向量熔断和重试。超时或 TAP 不完整均阻断。

如需单独复核已有 Windows 原生 TAP，用
`python scripts/collect-test-counts.py --windows-node-tap out-full/node-full-tap.txt`
核对 TAP，下限为 318（实测 320/463），同时核对原生运行的各套件退出码。`TEST_COUNTS` 输出
`node_margin`，表示通过数减下限。增加测试时同步更新对应入口下限。Linux、Windows 与 macOS 下限均已有对应 runner 实测记录；runner 镜像升级后需重新核验计数余量。
`--windows-node-tap` 只接受单次 TAP 运行：恰好一个 TAP 头且须为 `TAP version 13`（缺头即失败；须位于全部顶层用例与计划之前，前面允许 npm 横幅等非 TAP 行）、一条位于顶层用例 1..N 之后的顶层计划 `1..N`，node 汇总须为输出末尾连续完整的 footer（`# tests/suites/pass/fail/cancelled/skipped/todo/duration_ms` 各一次），计划与汇总之间只允许 `# ` 诊断行；截断、拼接或汇总后另有输出均失败。`python3 scripts/collect-test-counts.py --selftest-windows-tap` 用合成对照自检该解析器（独立运行，Linux 门禁执行）。
缺少 jieba 或 PyYAML 时门禁失败。

v2.0.9 D3：总数下限只作第二道防线，Linux 门禁和 macOS CI 在全量套件前打印 `RUNNER_IDENTITY`（OS、Node、Python 版本，`package-lock.json` 与 `pyproject.toml` 的 sha256，环境变量 `GS_RUNNER_ID` 给出的主机代号），下限只在指定的干净 runner 上测定。macOS CI 通过 `collect-test-counts.py --print-runner-identity` 输出同一身份格式。主防线是必跑用例清单，见[必跑用例清单](#必跑用例清单v209-d3)。改动 `PATH` 的测试用 `sys.executable` 取真实解释器（`realPython()`），pyenv/asdf 的 shell shim 不再造成假红。

公开卫生扫描：内部主机与域名模式只经 `GITEA_HYGIENE_FORBIDDEN_REGEX` 从私有配置传入，脚本本身不硬编码；该规则也扫描 `scripts/check-public-hygiene.py` 自身。发布前以 `--require-env-rules` 运行，变量未设置、为空或无法编译时以退出码 2 失败。内置规则另报告 `sk-` 型 API key（明显的测试占位串除外）；`--selftest-rules` 用运行时拼装的合成正例与占位串核对内置规则后退出。

```bash
# L1: ShellCheck 静态检查 + 公开树卫生
npm run test:shellcheck
npm run test:hygiene
python3 scripts/check-public-hygiene.py --selftest-rules

# L2: 全量 Node + Python（含属性测试）+ 31 项 E2E（带计数底线防静默跳过）
PYTHONDONTWRITEBYTECODE=1 python3 scripts/collect-test-counts.py
# Linux only: /proc 进程枚举自检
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

## stdin EOF 用例与 P1 变异证据接口（v2.0.8）

[test/eof-shutdown.test.mjs](../../test/eof-shutdown.test.mjs) 用原始 stdio 会话与跨平台假 `gts`（`GTS_BIN` 指向夹具，启动记入 `starts.log`，同步收到 SIGTERM 记入 `signals.log`）覆盖场景 A/B/C/D，单元场景 C2、C-queue、D-unit、E、helper 直接调用 `_internal`。

| 环境变量 | 作用 |
|---|---|
| `GS_P1_SERVER_ENTRY=<树>/lib/server.mjs` | 被测入口（默认本树） |
| `GS_P1_EXPECT=baseline` | 改为断言 `c2a611c` 基线签名（A：`UNKNOWN_FAILURE … rc=null`；B：`GIT_SEARCH_FAILED … rc=null`；C：EOF 后排队子进程被启动）；单元场景与 D-baseline 跳过 |
| `GS_P1_BASELINE_ENTRY=<c2a611c 检出>/lib/server.mjs` | 候选模式下启用 `P1-D-baseline`：同夹具先后跑基线与候选，断言 `sync_mirror` 文本、信号、退出状态逐项相等；未设置时该用例显式 skip。Linux 门禁 `linux-gate.sh` 在套件之前检出固定基线并导出该变量（基线入口缺失以退出码 69 失败），套件后再单独运行 `P1-D-baseline`，跳过、失败或缺失均使门禁失败；macOS `ci.yml::test-macos` 同样在套件前检出该完整 OID、安装基线依赖并导出变量，在全量套件及必跑清单中强制该用例通过（基线缺失直接失败） |
| `GS_TEST_SLOT_TRACE=1`（服务端测试接口） | 请求进入 `acquireSlot` 等待队列后 stderr 写 `[gitea-search-mcp] test-trace slot-queued waiting=<N>`；场景 C 以此确认排队（ping 往返只能说明已分派）。默认关闭；开启时增加 stderr I/O，不改变调度与协议响应 |

单元场景的子进程环境删除全部 `GITEA_*`、`GITQ_*`、`GTS_*`、`GS_*` 变量。

**P1 必跑变异体**（已由 C5-min 注册进 `run-mutation-check.py`，见下节；以下为锁定的注入点与击杀判据，均靠响应内容或启动观测断言，不靠超时）：

| ID | 注入（`lib/server.mjs`） | 击杀用例与失败断言 |
|---|---|---|
| ① `p1-eof-mark` | `markEofAborted` 内 `p._eofAborted = true;` 删除（保留封口） | P1-A `EOF_CANCEL_RE('search_docs')`、P1-B `EOF_CANCEL_RE('search_code')`（恢复 `rc=null`）；P1-D-unit、P1-E 对照段 `eofShutdown` |
| ② `p1-slot-seal` | `const slotsSealed = () => _eofStarted;` 改为 `() => false`（保留在途标记） | P1-C `the queued child must never start` / `SHUTDOWN_RE('search_code')`；P1-C2、P1-C-queue |
| ③ `p1-sync-by-opkind` | `if (p._opKind !== 'read') continue;` 改为 `if (p._gracefulCancel) continue;` | Linux：P1-D-unit `isWin=true: an active sync must not be relabelled as cancelled`；Windows 原生 runner：P1-D `an active sync_mirror must never be relabelled at EOF` 与 P1-D-baseline 文本相等 |

证据须含：变异体 ID、注入前后 diff、失败用例名与断言、同 OID 未变异全通过记录、`c2a611c` 同夹具基线记录。

**C5-min 本版变异体**（v2.0.8；只覆盖本版新改动，不回补 B1、query 校验、A2 与 P9-32 旧代码）。共 6 个，每个用 `--test-name-pattern` 锁定击杀用例；击杀判据见下文“击杀判据（C5 复核修正）”：

| ID | 注入 | 锁定用例与失败断言 |
|---|---|---|
| `p1-eof-mark` | `lib/server.mjs` 删除 `p._eofAborted = true;` | `^P1-(A\|B\|D-unit\|E) `：P1-A/B `EOF_CANCEL_RE`，P1-D-unit / P1-E `eofShutdown` |
| `p1-slot-seal` | `lib/server.mjs` `slotsSealed` 恒为 `false` | `^P1-C2? `：P1-C 排队子进程未启动 / `SHUTDOWN_RE`，P1-C2、P1-C queued waiters |
| `p1-sync-by-opkind` | `lib/server.mjs` 以 `_gracefulCancel` 代替 `_opKind` 排除同步 | `^P1-D-unit `：`isWin=true: an active sync must not be relabelled as cancelled`（Linux 强制 `isWin`；Windows 原生 runner 上的 P1-D 仍必需） |
| `p2-elapsed-wall-clock` | `lib/server.mjs` hybrid 经过时间改用向量分支耗时 | `^P2-timing-fast-vector-failure:`：`elapsed must include waiting for the lexical child` |
| `p5-docs-repo-suggestions` | `bin/gts` 文档分支 `repo_suggestions` 恒为空 | `^P5 gts -D --json `：`repo_suggestions` 与代码检索逐项相等 |
| `c11-read-env-filter` | `lib/server.mjs` 只读子进程继承完整 `process.env` | `^C11 run\(\): read child has no credential env`（`isWin=false/true` 两例）：首个失败断言为 `assertNoCanary` 的 `assert.ok`（`test/c11-readonly-env.test.mjs:54`），消息 `read child: credential canary leaked via GITEA_TOKEN`；其后的 `read child must not inherit …` 不会执行 |

`--only` 遇到未注册的 ID 直接以退出码 2 失败（此前静默忽略）；运行先打印 `MUTATION_SELECTED count=N ids=…`，结束打印 `MUTATION_EXECUTED selected=N executed=M`，两数不等以退出码 2 失败；每个击杀额外打印 `killed-by: <用例名>` 及断言位置、`operator`、消息首行、`expected` / `actual`（node 省略的键记 `<absent>`）。本版门禁只跑上述 6 个 ID：

**击杀判据（C5 复核修正）**：`node --test` 统一加 `--test-reporter=tap`（Node ≥ 23 非 TTY 默认也是 `spec`）。记 `KILLED` 须同时满足：运行器退出码 1；TAP 完整（恰好一条顶层计划 `1..N`，等于顶层用例数且位于全部顶层用例之后；输出以完整 node 汇总按序结尾：`# tests/suites/pass/fail/cancelled/skipped/todo/duration_ms` 各一次，计划与汇总之间只允许 `# ` 诊断行；`pass+fail+cancelled+skipped+todo = tests`，`tests` 含嵌套子测试故不与 N 比较；任意层级的 `---` YAML 诊断块都以对应缩进的 `...` 结束，缺结束行即不完整，且在用例分析之前判定；每个嵌套层级的同级用例之后恰好一条本层计划 `<缩进>1..k`，k 等于该层用例数，计划之后不得再有同级用例；汇总 `# fail` 等于解析出的失败点数（任意层级的 `not ok`，不含 `# SKIP` / `# TODO`、`type: 'suite'` 及 `cancelledByParent` / `aborted` / `testTimeoutFailure` 失败类型，与 node 运行器计数一致），不符即 `INVALID(incomplete_tap)`；`cancelled` 为 0）；无 `Bail out!`；全部失败叶子用例为 `failureType: testCodeFailure` 的 `ERR_ASSERTION`，且栈中有位于测试文件（`test_cmd` 所列文件或 `test/` 下）的帧。以下一律不计击杀：用例或门禁超时（`TIMEOUT`）、信号（`INVALID(child_signal=…)` / `INVALID(signal=…)`）、其他退出码（`INVALID(abnormal_exit=…)`）、`Bail out!`（`INVALID(tap_bailout)`）、不完整 TAP（`INVALID(incomplete_tap)`）、`uncaughtException` / `unhandledRejection` / 测试结束后的异步活动（`INVALID(async_crash)`）、夹具基础设施失败（`INVALID(fixture_infra_failure)`）、非断言异常、无法归属的断言（`INVALID(unattributed_assertion)`）。

夹具子进程：P1 单元场景 `runIsolated` 与 P5 真实 `gts` 的 `spawnSync` 结果经 [scripts/ci/fixtures/child-exit.mjs](../../scripts/ci/fixtures/child-exit.mjs) `requireCleanExit` 检查，超时、信号、启动失败或非零退出抛 `ERR_FIXTURE_INFRA`（非 `ERR_ASSERTION`）；P1 原始 stdio 场景的 `closeAndCollect` 经同一文件的 `awaitChildExit` 先等服务端退出：退出超时、信号终止、无退出状态或退出码不在调用方声明的预期集合内（默认仅 `0`，各平台相同）时，`awaitChildExit` 在任何 `onlyFrame` 帧断言之前抛 `ERR_FIXTURE_INFRA`，服务端崩溃（如 exit=1）后的缺帧不会抢先记为断言；只返回预期退出，`assertExit` 与 P1-D-baseline 对照仍按基线比较完整退出状态。P5 用例名中的 `rc=0` 因此由夹具检查保证，`gts` 非零退出不再计为该变异的击杀。

未变异基线：每个不同的 `test_cmd` 须退出 0、TAP 完整、至少 1 个通过、0 失败、0 取消，否则以退出码 2 停止。`--evidence-dir <目录>` 按 ID 写 `baseline.stdout.tap`、`mutated.stdout.tap`、对应 stderr、`mutant.diff`、`result.json`（状态、退出码、基线汇总、断言位置/消息/expected/actual），并写 `summary.json`（所选与实际执行 ID 数）；写出或打印前脱敏（含 `killed-by` 测试标题与断言位置）：名称形似凭据（`TOKEN`、`SECRET`、`PASSWORD` 等）且值不短于 8 字符的宿主环境变量值替换为 `<redacted:变量名>`；设置了 `GITEA_HYGIENE_FORBIDDEN_REGEX` 时其匹配（内部主机模式）替换为 `<redacted:internal-host>`，该变量无法编译时以退出码 2 停止；私有 IPv4 字面量（10/8、172.16/12、192.168/16、100.64/10、169.254/16）替换为 `<redacted:private-ip>`。

合成故障对照：`python3 scripts/ci/mutation-fault-controls.py --timeout 10 --evidence-dir <目录>` 用同一沙箱、基线与分类链路运行 [scripts/ci/fixtures/mutation-fault-fixture.mjs](../../scripts/ci/fixtures/mutation-fault-fixture.mjs)（不在默认测试 glob 内）。共选 14 个故障对照（`FAULT_CONTROLS_SELECTED count=14`）。只有正对照 `assert`、`async-eof-assert`、脱敏对照 `canary` 及下述由其真实输出原样或嵌套重分类的合成行可为 `KILLED`；`nested-timeout` / `nested-signal` / `nested-exit` 须为 `INVALID(fixture_infra_failure)`，`test-timeout` 与 `hang` 为 `TIMEOUT`，`runner-signal` 为 `INVALID(child_signal=SIGKILL)`，`runner-exit` 为 `INVALID(no_case_tap_failure)`，`uncaught` 与 `async-after-end` 为 `INVALID(async_crash)`；`async-eof-*` 用真实异步子进程按 `closeAndCollect` 同一顺序（关 stdin → `awaitChildExit` → 帧断言），`async-eof-assert`（正常退出缺帧，正对照）为 `KILLED`，`async-eof-signal`（EOF 时被 SIGKILL 且缺帧）与 `async-eof-exit1`（EOF 时以退出码 1 退出且缺帧，由 `awaitChildExit` 在帧断言之前拒绝）均为 `INVALID(fixture_infra_failure)`；不完整 TAP、截断汇总与 `Bail out!` 由正对照真实输出截去终止计划、在 `# cancelled` 行后截断、前插 `Bail out!` 合成（node 运行器本身不产生这些输出），须为 `INVALID(incomplete_tap)` / `INVALID(incomplete_tap)` / `INVALID(tap_bailout)`；两个正对照（`fault-assert`、`fault-async-eof-assert`）的真实输出原样重分类须仍为 `KILLED`，逐个删去其中任一 YAML `...` 结束行须为 `INVALID(incomplete_tap)`；嵌套 TAP 对照对每个正对照各加 5 行：`-nested`（真实输出整体下移一层、置于合成失败父用例之下，汇总 tests/fail 各加 1）须为 `KILLED`，`-nested-plan-wrong`（嵌套计划加 1）、`-nested-plan-missing`（删去嵌套计划）、`-nested-fail-count`（嵌套输出的 `# fail` 减 1、`# pass` 加 1）、`-fail-count`（未嵌套输出的 `# fail` 与 `# tests` 各加 1）须为 `INVALID(incomplete_tap)`（两个正对照合计 10 行）。任一不符或出现故障击杀即退出 1。

v2.0.9 D5：`hang` 的挂起时长由控制器经 `GS_FAULT_HANG_MS` 传给夹具，取值 `(timeout + 15) × 1000`，夹具用可被信号终止的定时等待；挂起时长不大于 `timeout + 10` 秒时控制器拒绝运行（退出码 2），`--timeout` 小于 1 同样拒绝。`run-mutation-check.py` 在超时后杀掉整个进程组，控制器另核对 `hang` 运行的进程组已不存在（否则 `FAULT_CONTROLS_RESIDUAL`）。脱敏（关闭 R9）：控制器的常规诊断和证据（含 `synthetic-*/stdout.tap`、`fault-controls.json`）使用共用脱敏函数，JSON 字符串在序列化转义前脱敏。配置、I/O 和内部错误输出固定诊断到 stderr，并以非零状态退出；`canary` 对照由控制器在运行时生成 `GS_FAULT_CANARY_TOKEN`，夹具在 stdout、stderr 和断言消息中各输出一次，运行结束后扫描终端输出与证据目录，出现原文即 `FAULT_CONTROLS_CANARY_LEAK`，证据中没有 `<redacted:GS_FAULT_CANARY_TOKEN>` 即 `FAULT_CONTROLS_CANARY_NOT_EXERCISED`，两者都退出 1。[test/fault-controls-redaction.test.py](../../test/fault-controls-redaction.test.py) 固化正反样本，变异体 `d5-redact-bypass` 让 `safe()` 不再脱敏，须被其击杀。

本版门禁只跑上述 6 个 ID：

```bash
python3 scripts/ci/run-mutation-check.py --timeout 120 --evidence-dir <目录> \
  --only p1-eof-mark,p1-slot-seal,p1-sync-by-opkind,p2-elapsed-wall-clock,p5-docs-repo-suggestions,c11-read-env-filter
```

## `search_docs` 仓名建议用例（v2.0.8 P5）

- [test/vector-search.test.mjs](../../test/vector-search.test.mjs) `P5 gts -D --json …`（真实 `gts`，POSIX）：`repo` 未匹配时 `rc=0`，`repo_suggestions` 与同参数的代码检索逐项相等（同一算法与限额），不越出 `GITEA_OWNERS`（`team-b` 近似名不出现），通配符无建议，匹配时不输出该字段。
- 同文件 `P5 MCP search_docs lexical and degraded hybrid …`：真实 `gts` 下 lexical 与向量未启用降级的 hybrid 显示 owner 范围内 `Did you mean`；`search_docs hybrid/semantic/…` 用例补充双路成功 hybrid 有建议、纯 semantic 无建议（已知限制）。
- [test/search-budget.test.mjs](../../test/search-budget.test.mjs) `P5 stdio: …`（假 CLI）：非法项丢弃、最多 3 项、秘密形态脱敏；从 16B 到全量逐 8B 扫描预算，lexical 与降级 hybrid 均不越 B1 上限，建议行整行保留或整行省略，小预算下先于 `REPO_NOT_IN_MIRROR` 状态省略。
- 同文件 `P5-fix stdio: …`（复核 HOLD 修正）：建议仓名形似状态码（`team-a/REPO_NOT_IN_MIRROR`、`team-a/KIND_NOT_INDEXED`）时，lexical、向量未启用 hybrid 与真实向量失败（嵌入端口拒绝连接）后回落词法的 hybrid 三种情形检查 16、64、72、128、160 B 以及完整响应字节数和少 1 B 的边界：建议行与全量响应中的整行完全相等或完全省略；`REPO_NOT_IN_MIRROR` 状态仅来自真实状态行且至多一行；不出现由建议行升级的 `KIND_NOT_INDEXED` 状态；不越 B1 上限。建议行在 `lexicalEmptyHints` 中显式标为普通说明（`plain`），渲染端不按内容识别状态。

## hybrid 降级计时用例（v2.0.8 P2）

[test/hybrid-degrade-timing.test.mjs](../../test/hybrid-degrade-timing.test.mjs) 用 node 假 `gts`（按控制文件延迟并输出给定 JSON）与本地嵌入/Qdrant 替身覆盖：`P2-timing-slow-vector-timeout`（嵌入超时）、`P2-timing-fast-vector-failure`（向量快速失败、词法慢：经过时间为墙钟而非阶段和）、`P2-timing-circuit-short-circuit`（熔断短路不发嵌入请求）、`P2-timing-reverse-fts-degraded`、`P2-timing-no-perf-and-vector-off`、`P2-timing-b1-budget`（新首行纳入 B1 预算）。POSIX 执行，Windows 显式 skip。

复核修正（P2 HOLD 两项）：`P2-timing-vector-clock-excludes-lexical-sync-prelude` 用进程内同步忙等模拟词法分支首个 await 前的前置耗时，断言向量分支 `branchMs`（成功、失败、同步抛错）从实际调用 `runVectorDocs` 起算并检查 hybrid 接线；`P2-contract-normTiming` 断言归一化逻辑（`scripts/ci/norm-timing.mjs`）只作用于候选 hybrid 降级首行的三个计时字段，正文与提示行的同形数值、前导零 / 两位小数 / 无小数等非法格式、非降级首行均不归一化。

`scripts/ci/compare-query-contract.mjs` 只在候选的别名与标准调用比较中归一化 hybrid 降级首行新增的耗时数值（`；耗时 Xms`、`向量失败 Zms`、`（向量 Zms`）；与基线的比较不做归一化。v2.0.8 基线固定为 `c2a611c1ad350281e2d74f28fad26c552392d88b`，参数 `--expect-baseline-version 2.0.7 --docs-description baseline`。

v2.0.8 C6：[linux-gate.sh](../../scripts/ci/linux-gate.sh) 从本地 Git 对象（U2 克隆或含基线的离线 bundle）克隆并检出上述完整 OID 到临时目录、`npm ci` 后执行比较器，附加 `--expect-baseline-oid c2a611c1ad350281e2d74f28fad26c552392d88b`：比较器先核对基线检出 HEAD 完整 OID 相等且已跟踪文件无改动，不符即失败（退出码 3）；本地缺少基线提交时门禁以退出码 69 失败，不跳过。静态断言见 [test/linux-gate-static.test.mjs](../../test/linux-gate-static.test.mjs)。

## 变异测试与外部模型对抗审计准则

- **变异测试（`npm run test:mutate`）**：针对 `lib/config.mjs`、`lib/security.mjs`、`lib/indexer.py`、`lib/server.mjs`、`lib/vector-rrf.mjs`、`lib/vector-circuit.mjs`、`lib/vector-retry.mjs`、`lib/process-runtime.mjs`、`bin/gts`、`scripts/sync.sh`、`scripts/import-local.sh`、`scripts/dsh-session-health.mjs`、`scripts/doctor-mcp.ps1`、`scripts/audit-usage.mjs`、`scripts/session-export-incremental.py`、`scripts/ci/mutation-fault-controls.py`、`lib/endpoint-url.mjs`、`lib/line-clipping.mjs`、`lib/mcp-response.mjs` 共 19 个核心模块/脚本的守卫条件；当前注册 88 个靶向变异体，均在隔离临时副本中执行。
- **对抗审计闭环规则**：使用不同模型做发版前审计时，不接受纯口头推断；每条高/中危结论都必须附带**最小可执行复现用例（红测）**，修复后直接合入 L2 测试套成为永久防线。

## 只读子进程凭据过滤用例（v2.0.8 C11）

[test/c11-readonly-env.test.mjs](../../test/c11-readonly-env.test.mjs) 用每次随机生成的合成 canary 设置 `GITEA_TOKEN`、`GITEA_API_TOKEN`、`GITQ_API_TOKEN`、`API_TOKEN`、`GITQ_ASKPASS_TOKEN`，断言消息只给变量名：

- `run()`：捕获 `spawn` 选项，`isWin=false/true`（含 `.cmd` shell 分支）下只读子进程环境不含上述变量，`opKind: 'sync'` 对照组逐项收到；POSIX 上用混合大小写键（`Gitea_Token` 等）验证强制 `isWin` 时不区分大小写过滤；真实 `spawn` 的 node 子进程分别在只读与同步模式下自报可见变量；`process.env` 保持不变。
- 绕过 `run()` 的探测：`looksLikeGtsCli` 用真实 POSIX 脚本（仅无凭据时自称 gitea）及注入 `spawnSyncFn`；`probeTrustedWinPython` 注入 `spawnSyncFn`，含混合大小写键。
- `node bin/mcp-server --show-effective-config`：`GITEA_TOKEN` / `GITEA_API_TOKEN` / `GITQ_API_TOKEN` 仍计 `token_configured: true`、`sources.token: env`；未设置或只设 `API_TOKEN` / `GITQ_ASKPASS_TOKEN` 为 `false`（基线语义）；输出不含 canary。Windows 原生混合大小写键 `Gitea_Token` 用例仅在 win32 执行（POSIX 显式 skip），由 Windows 原生 runner 提供证据。

C5-min 建议注入点：`createRunImpl` 内 `o.opKind === 'sync' ? process.env : stripCredentialEnv(...)` 改为恒 `process.env`（击杀 `C11 run(): read child …`）；`stripCredentialEnv` 内 `isWin ? k.toUpperCase() : k` 改为 `k`（击杀 Windows 大小写用例）。

## 必跑用例清单（v2.0.9 D3）

[scripts/ci/required-tests.json](../../scripts/ci/required-tests.json) 只存完整测试名：`node`（node 用例名）、`python`（unittest 的 `Class.method`）与 `skip_allowlist`（每项须有 `name` 和 `reason`）。[scripts/ci/check-required-tests.py](../../scripts/ci/check-required-tests.py) 在 Linux `linux-gate.sh` 与 macOS `ci.yml::test-macos` 中执行：

- 清单必须覆盖三类来源：`linux-gate.sh` 的每个 `--test-name-pattern` 选择器；`run-mutation-check.py` 每个变异体 `test_cmd` 指定的 node 选择器与 unittest 名称；以及脚本内置的两个 shim 敏感用例（`Audit #13`、`F7`）。node 选择器按来源原样运行（同一模式、同一文件）展开，每个选择器至少匹配 1 个用例，展开出的全部用例名都必须在清单中；
- 对清单内每个名称，全量运行中缺失、`# SKIP`、`# TODO` 或 `not ok` 都失败；全量运行中任何未在 `skip_allowlist` 中的 SKIP 都失败；`skip_allowlist` 与清单不得相交；
- 全量 TAP 与 Python 详细日志由 `collect-test-counts.py --node-tap-out/--python-log-out` 写出；`--selftest` 用合成样本核对上述每条失败条件（Linux 门禁先运行），`--emit` 打印展开结果，用于更新清单。

## 门禁登记表（v2.0.9 W2）

[scripts/ci/gates.json](../../scripts/ci/gates.json) 登记三个 workflow 的全部 step（`gate:<id>`、`setup` 或 `publish`）与全部门禁及其入口，由静态不变量 INV-27 核对：

- step 与登记表双向一一对应；分类按内容复核（运行测试、门禁脚本或断言型控制流的 step 必须是门禁；`setup` 只限 `setup_actions` 中的 action 与 `setup_patterns` 中的安装命令；`publish` 只限 `release.yml`）；
- `auto` 入口核对登记命令、`continue-on-error` 和原样记录的 `if:` 条件。对带 `run` 的门禁 step 和完整 `linux-gate.sh` 另核对 `run_sha256`。摘要取 YAML 解析后的 `run` 或 Python 文本读取的脚本内容，以 UTF-8 编码计算 SHA-256，保留文本末尾换行。脚本体改动时同批审阅脚本差异和摘要，实际命令执行及标记顺序由远端运行证据验收；
- 每个门禁 step 结尾打印 `GATE_OK id=<id>`（pwsh step 先按 runner 包装器规则在 `$LASTEXITCODE` 非零时退出），`linux-gate.sh` 每个门禁通过后打印 `GATE_OK id=<id>`，其集合必须等于登记表中 linux-gate 入口的集合；
- `scripts/ci/` 下每个文件、`package.json` 中 `test:*` 引用的脚本都必须登记为门禁脚本或 `helpers`。

### 手动门禁

以下门禁**目前不自动执行**，在发布阶段手动运行，并按发布方案附执行证据（命令、候选 OID、汇总行、证据目录）。

| id | 入口 | 阶段 | 汇总行 |
|---|---|---|---|
| `linux-gate` | `bash scripts/ci/linux-gate.sh`（U2 gate2 主机） | release | 各门禁的 `GATE_OK id=…` |
| `mutation` | `python3 scripts/ci/run-mutation-check.py --evidence-dir <目录>` | release | `MUTATION_SUMMARY`，`survived=0` |
| `fault-controls` | `python3 scripts/ci/mutation-fault-controls.py --timeout 10 --evidence-dir <目录>` | release | `FAULT_CONTROLS_EXECUTED selected=N executed=N matched=N killed_faults=0 ok=true leaks=0 marker_seen=true`（单行同时覆盖执行与脱敏，impl-r1 #5） |
| `coverage` | `bash scripts/ci/run-coverage.sh` | release | 覆盖率报告 |

> **口径补充（W0-DOCS）**：
> - 上述手动门禁表在 `scripts/ci/gates.json` 中登记的 `summary_regex` 字段由私有校验脚本 `check-gate-evidence.py`（L313, L437）消费；公开仓仅作登记、不含该消费端。
> - `test:python` / `collect-test-counts.py` 的 `PYTHON_SUITES` 覆盖 **13 套件**（`v2.1.0` 基线静态 `def test_` 为 **`109`** 个方法，非历史估算的 `90 例` / `14 套`）。
> - `test/documentation-contract.test.py` 的 `[2.0.8]` 契约断言按单条 bullet 绑定“标记 ↔ 规则描述”（`B2`），不依赖全段子串共现，但仍属结构/关键标记断言，不替代人工语义复核。
