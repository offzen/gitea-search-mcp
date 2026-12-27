#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
indexer.py — gitea 镜像文档/会话 SQLite FTS5 全文索引构建与检索

为 /srv/gitea-mirror 中的 Markdown 文档、会话导出及文本文件提供毫秒级增量全文检索。
支持通过 Git blob_sha 增量比对，毫秒级跳过未变更文件。
"""

import argparse
import bisect
import contextlib
import fnmatch
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import time

# ── 跨平台兼容层（Windows 适配）──────────────────────────────────────
# fcntl / resource 是 POSIX 专属模块，在 Windows 上 import 即抛 ModuleNotFoundError，
# 会让 indexer.py 直接无法启动。这里改为条件导入，并在 Windows 侧提供等价实现：
#   - 文件锁：fcntl.flock  →  msvcrt.locking（Windows 的字节区间锁，语义等价：非阻塞、进程退出自动释放）
#   - 资源统计：resource.getrusage → 无等价物，返回 0（_read_cpu_ms 本来就有安全回退）
IS_WINDOWS = os.name == "nt"

if IS_WINDOWS:
    import msvcrt

    fcntl = None
    resource = None
else:
    import fcntl
    try:
        import resource
    except ImportError:  # 极少数非 Linux 的 POSIX（如某些 BSD 精简环境）
        resource = None


def _force_utf8_stdio():
    """保证 Windows/非 UTF-8 环境下 stdout/stderr 具有 UTF-8 输出能力，防 UnicodeEncodeError。"""
    for stream in (sys.stdout, sys.stderr):
        if stream is None:
            continue
        enc = (getattr(stream, "encoding", None) or "").lower().replace("-", "").replace("_", "")
        if enc in ("utf8", "utf8mb4"):
            continue
        rc = getattr(stream, "reconfigure", None)
        if rc is None:
            continue
        try:
            rc(encoding="utf-8", errors="backslashreplace")
        except (ValueError, OSError):
            pass

try:
    from config import resolve_config
except ImportError:  # packaged layouts import this module through gts_cli
    resolve_config = None

try:
    from mirror_state import read_sync_state, sync_summary
except ImportError:
    read_sync_state = sync_summary = None


def get_configured_owners(explicit_owner=None, config_path=None, project_dir=None):
    """获取 effective owners；缺失/占位配置返回空列表，由入口 fail closed。"""
    if resolve_config is None:
        return []
    effective = resolve_config(
        cli_owners=explicit_owner,
        config_path=config_path,
        project_dir=project_dir,
    )
    # 配置无效（显式配置文件缺失/畸形/占位 owners）一律视为未配置，不带着半截结果继续。
    return effective["owners"] if effective["valid"] else []

# 2026-10-21 阶段三方案C + v2.0.4 单一分类数据源：文档 + 高价值配置/脚本（源码默认走 git-grep，可经 GITEA_INDEX_EXTS 按需纳入）
EXT_BY_KIND = {
    "doc": frozenset({".md", ".markdown", ".txt", ".rst"}),
    "script": frozenset({".sh", ".bash", ".service", ".timer", ".socket"}),
    "config": frozenset({
        ".yml", ".yaml", ".conf", ".cfg", ".ini", ".toml", ".env",
        ".properties", ".json", ".sql",
    }),
}
DOC_EXTS = set(EXT_BY_KIND["doc"])
SCRIPT_EXTS = set(EXT_BY_KIND["script"])
CONFIG_EXTS = set(EXT_BY_KIND["config"] | EXT_BY_KIND["script"])
DEFAULT_EXTS = DOC_EXTS | CONFIG_EXTS

FTS_FALLBACK_STOPWORDS = frozenset({
    "的", "了", "吗", "呢", "啊", "吧", "在", "是", "有", "和", "与", "或",
    "怎么", "如何", "什么", "为什么", "哪些", "哪里", "请问", "一下",
})

MAX_FILE_BYTES = 500 * 1024  # 单文件最多索引前 500KB，防大文件打爆索引

GN = ["git", "--no-replace-objects", "-c", "core.pager=cat", "-c", "color.ui=false", "-c", "core.quotePath=false"]

# FTS5 tokenizer 规格：unicode61 + remove_diacritics 2（去掉变音符，如 café→cafe）。
# 用 chr 拼接规避外部对字面量 "unicode61" 的误改写，确保建表语句正确。
TOKENIZER_SPEC = "'" + "unicode" + "61" + " remove_diacritics 2'"

# ── jieba 预分词（解耦环境，优先系统库/全局安装）─────────────────────
_JIEBA = None
_JIEBA_TRIED = False
_WARNED_LEGACY_ENV = set()


def _write_stderr_utf8(text):
    stream = sys.stderr
    if stream is None:
        return
    enc = (getattr(stream, "encoding", None) or "").lower().replace("-", "").replace("_", "")
    if enc not in ("utf8", "utf8mb4"):
        rc = getattr(stream, "reconfigure", None)
        if rc is not None:
            try:
                rc(encoding="utf-8", errors="backslashreplace")
            except (ValueError, OSError):
                pass
    stream.write(text)


def _env_with_legacy(primary, legacy):
    val = os.environ.get(primary)
    if val is not None and val != "":
        return val
    leg = os.environ.get(legacy)
    if leg is not None and leg != "":
        if legacy not in _WARNED_LEGACY_ENV:
            _WARNED_LEGACY_ENV.add(legacy)
            _write_stderr_utf8(f"[gitea-search-mcp] ⚠️ 环境变量 {legacy} 已废弃，请改用 {primary}。\n")
        return leg
    return None


def _is_trusted_venv_path(p):
    try:
        st = os.lstat(p)
    except OSError:
        return False
    import stat as _stat
    if _stat.S_ISLNK(st.st_mode) or not _stat.S_ISDIR(st.st_mode):
        return False
    if os.name == "nt":
        if (getattr(st, "st_file_attributes", 0) & 0x400) != 0:
            return False
    else:
        if (st.st_mode & 0o022) != 0:
            return False
        getuid = getattr(os, "getuid", None)
        if getuid is not None:
            uid = getuid()
            if st.st_uid not in (0, uid):
                return False
    return True


def _get_jieba():
    global _JIEBA, _JIEBA_TRIED
    if _JIEBA_TRIED:
        return _JIEBA
    _JIEBA_TRIED = True
    # 如果指定了可信虚拟环境路径，优先将其 site-packages 加入 sys.path（拒绝符号链接/重解析点与组/全局可写目录）
    venv_cand = os.environ["GITEA_VENV_PATH"] if "GITEA_VENV_PATH" in os.environ else _env_with_legacy("GITEA_VENV_PATH", "GITQ_VENV_PATH")
    if venv_cand and _is_trusted_venv_path(venv_cand):
        import glob as _glob
        posix_lib = os.path.join(venv_cand, "lib")
        win_lib = os.path.join(venv_cand, "Lib")
        if os.path.lexists(posix_lib) and _is_trusted_venv_path(posix_lib):
            for sp in _glob.glob(os.path.join(posix_lib, "python*", "site-packages")):
                parent_py = os.path.dirname(sp)
                if _is_trusted_venv_path(parent_py) and _is_trusted_venv_path(sp) and sp not in sys.path:
                    sys.path.append(sp)
        if os.path.lexists(win_lib) and _is_trusted_venv_path(win_lib):
            win_sp = os.path.join(win_lib, "site-packages")
            if os.path.lexists(win_sp) and _is_trusted_venv_path(win_sp) and win_sp not in sys.path:
                sys.path.append(win_sp)
    try:
        import warnings
        with warnings.catch_warnings():
            warnings.filterwarnings("ignore", category=SyntaxWarning)
            warnings.filterwarnings("ignore", category=DeprecationWarning)
            warnings.filterwarnings("ignore", message=".*pkg_resources.*", category=UserWarning)
            import jieba  # noqa: F401
            jieba.setLogLevel(60)
            # 补充运维术语，避免切碎
            for w in ("沙盒", "镜像", "索引", "分词", "凭据", "证书", "反向代理",
                      "容器", "部署", "配置", "日志", "备份", "恢复", "集群",
                      "防火墙", "负载均衡", "会话", "检索", "文档", "脚本"):
                try:
                    jieba.add_word(w)
                except Exception:
                    pass
        _JIEBA = jieba
    except ImportError:
        _JIEBA = None
        _write_stderr_utf8("[indexer] 提示: 未安装 jieba 中文分词库 (可运行: apt install python3-jieba 或 pip install jieba)。当前将以标准模式处理中文。\n")
    except Exception:
        _JIEBA = None
    return _JIEBA


def pretokenize(text):
    """中文用 jieba 切词、空格连接；非中文原样保留。jieba 缺失时原样返回。"""
    if not text:
        return text
    jb = _get_jieba()
    if jb is None:
        return text
    try:
        return ' '.join(jb.cut(text))
    except Exception:
        return text


def _has_cjk(text):
    """判断字符串是否含 CJK 字符（U+3400–U+4DBF、U+4E00–U+9FFF、U+F900–U+FAFF）。

    用于 search_fts 在缺 jieba 时区分中英文查询：索引构建期靠 jieba 预切词写入 FTS5，
    若检索期缺 jieba，中文查询未经切词直接匹配会静默返回 0 命中（MCP 误判为真实无结果），
    而纯 ASCII 查询本身按 unicode61 分词、不依赖 jieba，可正常检索。
    """
    if not text:
        return False
    for ch in str(text):
        cp = ord(ch)
        if (0x3400 <= cp <= 0x4DBF) or (0x4E00 <= cp <= 0x9FFF) or (0xF900 <= cp <= 0xFAFF):
            return True
    return False


def _normalize_ext_token(tok):
    t = (tok or "").strip().lower()
    if not t:
        return None
    if not t.startswith("."):
        t = "." + t
    if "/" in t or "\\" in t or len(t) < 2:
        return None
    return t


def resolve_index_exts(base_exts=None):
    """解析有效索引扩展名集合：默认使用 DEFAULT_EXTS；
    设置 GITEA_INDEX_EXTS 时默认在基准集合上叠加（支持 +.py / .py 新增、-.sql 移除；以 '=' 开头则完全替换）。"""
    result = set(DEFAULT_EXTS if base_exts is None else base_exts)
    raw = (os.environ.get("GITEA_INDEX_EXTS") or "").strip()
    if not raw:
        return result
    if raw.startswith("="):
        result = set()
        raw = raw[1:]
    for item in raw.split(","):
        s = item.strip()
        if not s:
            continue
        op = "+"
        if s[0] in ("+", "-"):
            op = s[0]
            s = s[1:].strip()
        ext = _normalize_ext_token(s)
        if not ext:
            continue
        if op == "-":
            result.discard(ext)
        elif not (_sensitive_paths_enabled() and ext in SENSITIVE_EXTS):
            result.add(ext)
    return result


def _session_path_patterns():
    raw = (os.environ.get("GITEA_SESSION_PATHS") or "").strip()
    if not raw:
        return [], False
    replace_defaults = raw.startswith("=")
    if replace_defaults:
        raw = raw[1:]
    pats = []
    for item in raw.split(","):
        p = item.strip()
        if not p:
            continue
        if IS_WINDOWS:
            p = p.replace("\\", "/")
        pats.append(p)
    return pats, replace_defaults


def _matches_session_path(p_norm):
    extra_pats, replace_defaults = _session_path_patterns()
    if not replace_defaults:
        if p_norm.startswith("sessions/") or "/sessions/" in p_norm or p_norm.endswith("session-summaries.md"):
            return True
    base = os.path.basename(p_norm)
    for pat in extra_pats:
        if any(ch in pat for ch in "*?["):
            if fnmatch.fnmatchcase(p_norm, pat) or fnmatch.fnmatchcase(base, pat):
                return True
        else:
            clean = pat.strip("/")
            if not clean:
                continue
            if (
                p_norm == clean
                or p_norm.startswith(clean + "/")
                or ("/" + clean + "/") in p_norm
                or p_norm.endswith("/" + clean)
            ):
                return True
    return False


def _effective_ext(path_str):
    """提取用于索引准入与 kind 分类的有效扩展名。
    对命中 SAFE_TEMPLATE_SUFFIX_RE 的安全模板文件（如 .env.example、config.yaml.sample），
    剥除模板后缀后按内层扩展名识别，使配置模板也能进入 FTS5 索引（检索输出仍走脱敏护栏）。"""
    p_norm = (path_str or "").replace("\\", "/") if IS_WINDOWS else (path_str or "")
    base = os.path.basename(p_norm)
    if not base:
        return ""
    m = SAFE_TEMPLATE_SUFFIX_RE.search(base)
    if m:
        if m.group(0).lower() == ".schema.json":
            return ".json"
        stem = base[:m.start()]
        stem_low = stem.lower()
        if stem_low == ".env" or stem_low.endswith(".env"):
            return ".env"
        inner_ext = os.path.splitext(stem)[1].lower()
        if inner_ext:
            return inner_ext
        return ".conf"
    if base.lower() == ".env":
        return ".env"
    return os.path.splitext(base)[1].lower()


def classify_kind(path_str):
    """按路径与扩展名单一数据源给 kind 分类：doc / session / config / script / code。"""
    # 仅 Windows 侧归一化：POSIX 上 "\" 是合法文件名字符，"foo\.md" 是一个真实文件名，
    # 其扩展名就是 ".md"。若转成 "foo/.md"，splitext 会把它当成隐藏文件而返回 ""，
    # 导致 kind 落入 code 而非 doc，检索时漏召回。
    p_norm = (path_str or "").replace("\\", "/") if IS_WINDOWS else (path_str or "")
    if _matches_session_path(p_norm):
        return "session"
    ext = _effective_ext(p_norm)
    if ext in EXT_BY_KIND["doc"]:
        return "doc"
    if ext in EXT_BY_KIND["script"]:
        return "script"
    if ext in EXT_BY_KIND["config"]:
        return "config"
    return "code"


def get_db_path(mirror_root, create_dir=True):
    state_dir = os.path.join(mirror_root, "state")
    if create_dir:
        os.makedirs(state_dir, exist_ok=True)
    return os.path.join(state_dir, "gitea-fts.sqlite")


def get_perf_log_path(mirror_root, create_dir=False):
    custom = (os.environ.get("GITEA_PERF_LOG") or "").strip()
    if custom and custom.lower() not in ("0", "false", "off", "no", "none", "1", "true", "on", "yes", "auto"):
        parent = os.path.dirname(os.path.abspath(custom))
        if create_dir and parent:
            os.makedirs(parent, exist_ok=True)
        return custom
    state_dir = os.path.join(mirror_root, "state")
    if create_dir:
        os.makedirs(state_dir, exist_ok=True)
    return os.path.join(state_dir, "perf-metrics.jsonl")


def _perf_log_enabled():
    raw = (os.environ.get("GITEA_PERF_LOG") or "").strip().lower()
    return raw not in ("0", "false", "off", "no", "none")


def _snapshot_immutable_sigs(db_str, wal_path):
    """Capture (db_sig, wal_sig) from a single verified regular-file descriptor and fail closed if -wal is non-empty."""
    import stat as _stat
    flags = (
        os.O_RDONLY
        | getattr(os, "O_NOFOLLOW", 0)
        | getattr(os, "O_NONBLOCK", 0)
        | getattr(os, "O_BINARY", 0)
    )
    try:
        if os.name == "nt" and (getattr(os.lstat(db_str), "st_file_attributes", 0) & 0x400):
            raise OSError("database path is a reparse point")
        fd = os.open(db_str, flags)
        try:
            db_st = os.fstat(fd)
            if not _stat.S_ISREG(db_st.st_mode):
                raise OSError("database path is not a regular file")
            hdr_chg = os.read(fd, 40)[24:40]
        finally:
            os.close(fd)
    except OSError as exc:
        raise sqlite3.OperationalError(f"unable to stat database file: {exc}") from exc
    db_sig = (
        db_st.st_ino,
        db_st.st_size,
        getattr(db_st, "st_mtime_ns", int(db_st.st_mtime * 1e9)),
        getattr(db_st, "st_ctime_ns", int(db_st.st_ctime * 1e9)),
        hdr_chg,
    )
    try:
        wal_st = os.lstat(wal_path)
    except FileNotFoundError:
        return db_sig, ("absent", 0, 0)
    except OSError as exc:
        raise sqlite3.OperationalError(
            f"FTS_WAL_UNCHECKPOINTED: 检测到状态未知的 -wal ({exc}) 且只读环境无法挂载共享内存，拒绝返回可能过期的 ?immutable=1 主库快照"
        ) from exc
    if not _stat.S_ISREG(wal_st.st_mode) or (os.name == "nt" and (getattr(wal_st, "st_file_attributes", 0) & 0x400)):
        raise sqlite3.OperationalError(
            "FTS_WAL_UNCHECKPOINTED: 检测到非常规 -wal 节点且只读环境无法挂载共享内存，拒绝返回可能过期的 ?immutable=1 主库快照"
        )
    if wal_st.st_size != 0:
        raise sqlite3.OperationalError(
            "FTS_WAL_UNCHECKPOINTED: 检测到非空 -wal 且只读环境无法挂载共享内存，拒绝返回可能过期的 ?immutable=1 主库快照；"
            "请先在可写端执行 PRAGMA wal_checkpoint(TRUNCATE)"
        )
    return db_sig, ("empty", wal_st.st_ino, getattr(wal_st, "st_mtime_ns", int(wal_st.st_mtime * 1e9)))


class _ImmutableCursor:
    def __init__(self, raw_cursor, verifier):
        self._cur = raw_cursor
        self._verify = verifier

    def execute(self, *args, **kwargs):
        self._verify()
        self._cur.execute(*args, **kwargs)
        self._verify()
        return self

    def fetchone(self):
        row = self._cur.fetchone()
        self._verify()
        return row

    def fetchall(self):
        rows = self._cur.fetchall()
        self._verify()
        return rows

    def __iter__(self):
        for row in self._cur:
            self._verify()
            yield row
        self._verify()

    def close(self):
        return self._cur.close()

    def __getattr__(self, name):
        return getattr(self._cur, name)


class _ImmutableReadConnection:
    def __init__(self, raw_conn, verifier):
        self._conn = raw_conn
        self._verify = verifier

    def execute(self, *args, **kwargs):
        self._verify()
        cur = self._conn.execute(*args, **kwargs)
        self._verify()
        return _ImmutableCursor(cur, self._verify)

    def cursor(self, *args, **kwargs):
        return _ImmutableCursor(self._conn.cursor(*args, **kwargs), self._verify)

    def close(self):
        return self._conn.close()

    def __getattr__(self, name):
        return getattr(self._conn, name)


def _open_immutable_verified(uri_base, resolved_str, wal_path, timeout):
    sig0 = _snapshot_immutable_sigs(resolved_str, wal_path)

    def _verify():
        cur_sig = _snapshot_immutable_sigs(resolved_str, wal_path)
        if cur_sig != sig0:
            raise sqlite3.OperationalError(
                "FTS_WAL_UNCHECKPOINTED: ?immutable=1 读取期间检测到并发写入或 -wal 变更，拒绝返回不一致快照"
            )

    imm = sqlite3.connect(f"{uri_base}?immutable=1", uri=True, timeout=timeout)
    try:
        imm.execute("PRAGMA schema_version;").fetchone()
        _verify()
        return _ImmutableReadConnection(imm, _verify)
    except Exception:
        imm.close()
        raise


def _connect_readonly_db(db_path, timeout=2.0):
    """Open an existing SQLite index strictly read-only without creating directories or WAL/SHM files on ro mounts.

    sqlite3.connect('...?mode=ro') defers reading page 1 (and opening/creating -shm on WAL databases)
    until the first statement runs. Probing PRAGMA schema_version eagerly forces any read-only mount /
    0555 directory OperationalError to surface here so we can fall back cleanly to ?immutable=1.
    """
    resolved_db = Path(os.path.expanduser(str(db_path))).resolve()
    uri_base = resolved_db.as_uri()
    busy_ms = max(1, int(float(timeout) * 1000))
    resolved_str = str(resolved_db)
    parent = str(resolved_db.parent) or "."
    wal_path = resolved_str + "-wal"
    shm_path = resolved_str + "-shm"
    try:
        parent_ro = (os.stat(parent).st_mode & 0o222) == 0
    except OSError:
        parent_ro = False
    # Preemptively skip ?mode=ro ONLY when the parent directory lacks write permission AND -shm is absent
    # (prevents root CAP_DAC_OVERRIDE from creating a brand-new -shm inside a 0555 directory, while still
    # permitting ?mode=ro when a usable -shm already exists alongside -wal).
    if (parent_ro or not os.access(parent, os.W_OK)) and not os.path.exists(shm_path):
        return _open_immutable_verified(uri_base, resolved_str, wal_path, timeout)
    conn = None
    try:
        conn = sqlite3.connect(f"{uri_base}?mode=ro", uri=True, timeout=timeout)
        conn.execute(f"PRAGMA busy_timeout={busy_ms};")
        conn.execute("PRAGMA schema_version;").fetchone()
        return conn
    except sqlite3.OperationalError as exc:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
            conn = None
        err_low = str(exc).lower()
        if "locked" in err_low or "busy" in err_low:
            raise
        if (
            "readonly" in err_low
            or "read-only" in err_low
            or "unable to open database file" in err_low
        ):
            return _open_immutable_verified(uri_base, resolved_str, wal_path, timeout)
        raise
    except Exception:
        if conn is not None:
            try:
                conn.close()
            except Exception:
                pass
        raise


def _read_proc_io():
    """读取当前进程 /proc/self/io 磁盘与 VFS 读写计数（非 Linux 或无权限时安全回退全 0）。"""
    out = {
        "rchar": 0,
        "wchar": 0,
        "syscr": 0,
        "syscw": 0,
        "read_bytes": 0,
        "write_bytes": 0,
    }
    try:
        with open("/proc/self/io", "r", encoding="utf-8") as f:
            for line in f:
                if ":" not in line:
                    continue
                k, v = line.split(":", 1)
                k = k.strip()
                if k in out:
                    out[k] = int(v.strip())
    except Exception:
        pass
    return out


def _read_cpu_ms():
    """读取当前进程及已回收子进程的用户态+内核态 CPU 毫秒数。

    Windows 无 resource 模块，返回 (0.0, 0.0)；该指标仅用于性能遥测，不影响检索正确性。
    """
    if resource is None:
        return 0.0, 0.0
    try:
        ru_self = resource.getrusage(resource.RUSAGE_SELF)
        ru_child = resource.getrusage(resource.RUSAGE_CHILDREN)
        user_s = ru_self.ru_utime + ru_child.ru_utime
        sys_s = ru_self.ru_stime + ru_child.ru_stime
        return round(user_s * 1000.0, 2), round(sys_s * 1000.0, 2)
    except Exception:
        return 0.0, 0.0


class IoTracker:
    """
    轻量级耗时 + CPU + 磁盘 I/O 追踪器。
    同时记录：
      - elapsed_ms: 墙钟耗时 (ms)
      - cpu_user_ms / cpu_sys_ms / cpu_ms: 进程与子进程 CPU 时间 (ms)
      - rchar / wchar: VFS 逻辑读写字节（即使命中页缓存也能捕捉全表扫描！）
      - read_bytes / write_bytes: 块设备层真实磁盘读写字节
      - syscr / syscw: 读写系统调用次数
    """
    def __init__(self, op="operation"):
        self.op = op
        self.t0 = 0.0
        self.io0 = {}
        self.cpu0 = (0.0, 0.0)
        self.metrics = {}

    def __enter__(self):
        self.t0 = time.perf_counter()
        self.io0 = _read_proc_io()
        self.cpu0 = _read_cpu_ms()
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        elapsed_ms = round((time.perf_counter() - self.t0) * 1000.0, 2)
        io1 = _read_proc_io()
        cpu1 = _read_cpu_ms()
        u_ms = round(max(0.0, cpu1[0] - self.cpu0[0]), 2)
        s_ms = round(max(0.0, cpu1[1] - self.cpu0[1]), 2)
        self.metrics = {
            "elapsed_ms": elapsed_ms,
            "cpu_user_ms": u_ms,
            "cpu_sys_ms": s_ms,
            "cpu_ms": round(u_ms + s_ms, 2),
            "rchar": max(0, io1["rchar"] - self.io0.get("rchar", 0)),
            "wchar": max(0, io1["wchar"] - self.io0.get("wchar", 0)),
            "syscr": max(0, io1["syscr"] - self.io0.get("syscr", 0)),
            "syscw": max(0, io1["syscw"] - self.io0.get("syscw", 0)),
            "read_bytes": max(0, io1["read_bytes"] - self.io0.get("read_bytes", 0)),
            "write_bytes": max(0, io1["write_bytes"] - self.io0.get("write_bytes", 0)),
        }


def evaluate_perf_budget(op, metrics, context=None):
    """
    耗时与磁盘 I/O 自动判断机制：
    根据操作类型 (fts_search / index_incremental / index_build / session_export / doctor_probe)
    与上下文指标（如变更文档数、旧版会话数），判定 OK / WARN / CRITICAL 并给出根因提示。
    """
    ctx = dict(context or {})
    m = dict(metrics or {})
    elapsed_ms = float(m.get("elapsed_ms", 0.0))
    rchar = int(m.get("rchar", 0))
    wchar = int(m.get("wchar", 0))
    read_bytes = int(m.get("read_bytes", 0))
    write_bytes = int(m.get("write_bytes", 0))

    status = "OK"
    reasons = []
    hints = []

    def _escalate(level, reason, hint=None):
        nonlocal status
        order = {"OK": 0, "WARN": 1, "CRITICAL": 2}
        if order.get(level, 0) > order.get(status, 0):
            status = level
        reasons.append(reason)
        if hint and hint not in hints:
            hints.append(hint)

    if op == "fts_search":
        if elapsed_ms > 2000.0:
            _escalate("CRITICAL", f"fts_search 耗时过高 ({elapsed_ms:.1f}ms > 2000ms)",
                      "疑似 FTS5 全表扫描或 WAL 过大阻塞，请运行 gts --doctor 检查")
        elif elapsed_ms > 500.0:
            _escalate("WARN", f"fts_search 耗时偏高 ({elapsed_ms:.1f}ms > 500ms)",
                      "建议检查索引库体积与冷缓存状态")
        if rchar > 128 * 1024 * 1024 or read_bytes > 64 * 1024 * 1024:
            _escalate("CRITICAL", f"fts_search 读取 I/O 异常 (rchar={rchar}, read_bytes={read_bytes})",
                      "单次检索读取超 128MB，存在大表扫描风险")
        elif rchar > 32 * 1024 * 1024 or read_bytes > 16 * 1024 * 1024:
            _escalate("WARN", f"fts_search 读取 I/O 偏高 (rchar={rchar}, read_bytes={read_bytes})")

    elif op in ("index_incremental", "index_build"):
        changed = int(ctx.get("updated", 0)) + int(ctx.get("deleted", 0))
        if op == "index_incremental" and changed == 0:
            if elapsed_ms > 15000.0 or rchar > 256 * 1024 * 1024:
                _escalate("CRITICAL", f"无变更增量索引耗时/IO 异常 (elapsed={elapsed_ms:.1f}ms, rchar={rchar})",
                          "检查 repo_heads.head_commit 快跳门控是否失效")
            elif elapsed_ms > 5000.0 or rchar > 64 * 1024 * 1024:
                _escalate("WARN", f"无变更增量索引耗时/IO 偏高 (elapsed={elapsed_ms:.1f}ms, rchar={rchar})")
        elif changed > 0:
            ms_per_doc = elapsed_ms / changed
            rchar_per_doc = rchar / changed
            write_per_doc = max(write_bytes, wchar) / changed
            m["ms_per_doc"] = round(ms_per_doc, 2)
            m["rchar_per_doc"] = int(rchar_per_doc)
            m["write_per_doc"] = int(write_per_doc)
            if (changed >= 3 or elapsed_ms > 3000.0) and (
                ms_per_doc > 1000.0 or rchar_per_doc > 32 * 1024 * 1024 or write_per_doc > 10 * 1024 * 1024
            ):
                _escalate(
                    "CRITICAL",
                    f"单文档平均成本异常 (ms/doc={ms_per_doc:.1f}, rchar/doc={int(rchar_per_doc)}, write/doc={int(write_per_doc)})",
                    "典型无索引 FTS5 DELETE 全表扫描或逐文件子进程/事务风暴特征，请运行 gts --doctor",
                )
            elif (changed >= 3 or elapsed_ms > 1000.0) and (
                ms_per_doc > 200.0 or rchar_per_doc > 8 * 1024 * 1024 or write_per_doc > 2 * 1024 * 1024
            ):
                _escalate(
                    "WARN",
                    f"单文档平均成本偏高 (ms/doc={ms_per_doc:.1f}, rchar/doc={int(rchar_per_doc)}, write/doc={int(write_per_doc)})",
                    "建议检查 doc_rowid 映射与批量事务配置",
                )

    elif op == "session_export":
        legacy_cnt = int(ctx.get("legacy_sessions", 0))
        if legacy_cnt >= 50:
            _escalate(
                "CRITICAL",
                f"检测到 {legacy_cnt} 个旧版 (<v4) DSH 会话文件",
                "旧版会话会触发 DSH session_search 的 historicalCorpusRevision 全量冷迁移与 FTS5 锁表风暴，请立即运行: node scripts/dsh-session-health.mjs --fix",
            )
        elif legacy_cnt > 0:
            _escalate(
                "WARN",
                f"检测到 {legacy_cnt} 个旧版 (<v4) DSH 会话文件",
                "建议运行 node scripts/dsh-session-health.mjs --fix 升级为 v4 格式以避免 session_search 退化",
            )
        if elapsed_ms > 60000.0 or rchar > 1024 * 1024 * 1024:
            _escalate("CRITICAL", f"会话导出耗时/IO 过高 (elapsed={elapsed_ms:.1f}ms, rchar={rchar})")
        elif elapsed_ms > 15000.0 or rchar > 256 * 1024 * 1024:
            _escalate("WARN", f"会话导出耗时/IO 偏高 (elapsed={elapsed_ms:.1f}ms, rchar={rchar})")

    elif op == "doctor_probe":
        if elapsed_ms > 200.0:
            _escalate("CRITICAL", f"索引健康探针耗时异常 ({elapsed_ms:.1f}ms > 200ms)")
        elif elapsed_ms > 50.0:
            _escalate("WARN", f"索引健康探针耗时偏高 ({elapsed_ms:.1f}ms > 50ms)")

    return {
        "ts": int(time.time()),
        "op": op,
        "status": status,
        "metrics": m,
        "context": ctx,
        "reasons": reasons,
        "hints": hints,
    }


def record_perf_event(mirror_root, judgment, quiet=False):
    """将耗时与磁盘 I/O 判断结果写入 state/perf-metrics.jsonl，并在 WARN/CRITICAL 时向 stderr 告警。"""
    if not quiet and judgment.get("status") in ("WARN", "CRITICAL"):
        m = judgment.get("metrics", {})
        sys.stderr.write(
            f"[PERF-{judgment['status']}] op={judgment.get('op')} "
            f"elapsed={m.get('elapsed_ms', 0):.1f}ms cpu={m.get('cpu_ms', 0):.1f}ms "
            f"rchar={m.get('rchar', 0)} read_bytes={m.get('read_bytes', 0)} write_bytes={m.get('write_bytes', 0)} "
            f"reasons={'; '.join(judgment.get('reasons', []))}\n"
        )
        for h in judgment.get("hints", []):
            sys.stderr.write(f"  -> Hint: {h}\n")
    if not _perf_log_enabled():
        return judgment
    try:
        log_path = get_perf_log_path(mirror_root, create_dir=False)
        parent_dir = os.path.dirname(os.path.abspath(log_path)) or "."
        if not os.path.isdir(parent_dir) or not os.access(parent_dir, os.W_OK):
            return judgment
        if (os.stat(parent_dir).st_mode & 0o222) == 0:
            return judgment
        db_cand = get_db_path(mirror_root, create_dir=False)
        if os.path.exists(db_cand) and (os.stat(db_cand).st_mode & 0o222) == 0:
            return judgment
        line = json.dumps(judgment, ensure_ascii=False) + "\n"
        with open(log_path, "a", encoding="utf-8") as f:
            f.write(line)
        # 自动截断轮转：超过 256KB 时保留最近 400 条
        if os.path.getsize(log_path) > 256 * 1024:
            with open(log_path, "r", encoding="utf-8", errors="replace") as f:
                lines = f.readlines()[-400:]
            with open(log_path, "w", encoding="utf-8") as f:
                f.writelines(lines)
    except Exception:
        pass
    return judgment


class IndexLock:
    """构建文件锁，防止 cron 与手动触发并发冲突。

    POSIX 用 fcntl.flock；Windows 用 msvcrt.locking（字节区间锁）。
    两者语义一致：非阻塞抢锁，抢不到抛 RuntimeError，进程退出/句柄关闭自动释放。
    """
    def __init__(self, mirror_root):
        state_dir = os.path.join(mirror_root, "state")
        os.makedirs(state_dir, exist_ok=True)
        self.lock_path = os.path.join(state_dir, "indexer.lock")
        self.fd = None

    def _acquire(self):
        if IS_WINDOWS:
            # 锁定第 0 字节起的 1 个字节；LK_NBLCK = 非阻塞，失败抛 OSError。
            # 必须先 seek(0)，确保加锁区间与 _release() 解锁区间严格一致（从第 0 字节起）。
            self.fd.seek(0)
            msvcrt.locking(self.fd.fileno(), msvcrt.LK_NBLCK, 1)
        else:
            fcntl.flock(self.fd, fcntl.LOCK_EX | fcntl.LOCK_NB)

    def _release(self):
        if IS_WINDOWS:
            try:
                self.fd.seek(0)
                msvcrt.locking(self.fd.fileno(), msvcrt.LK_UNLCK, 1)
            except Exception:
                pass
        else:
            fcntl.flock(self.fd, fcntl.LOCK_UN)

    def __enter__(self):
        self.fd = open(self.lock_path, "a+")
        try:
            self._acquire()
        except (BlockingIOError, OSError):
            self.fd.close()
            self.fd = None
            raise RuntimeError(f"另一个构建进程正在运行 (lock: {self.lock_path})，本轮构建跳过以防冲突。")
        return self

    def __exit__(self, exc_type, exc_val, exc_tb):
        if self.fd:
            try:
                self._release()
            except Exception:
                pass
            self.fd.close()
            self.fd = None


INDEX_IDENTITY_VERSION = 2
SENSITIVE_FILTER_VERSION = 3


def _index_identity_version(conn):
    return int(conn.execute("PRAGMA user_version").fetchone()[0])


def _index_has_documents(conn):
    try:
        return conn.execute("SELECT 1 FROM docs_fts LIMIT 1").fetchone() is not None
    except sqlite3.OperationalError:
        return False


def _compute_policy_fp(exts):
    session_pats, session_replace = _session_path_patterns()
    sess_obj = {"pats": session_pats, "replace": bool(session_replace)}
    sess_fp = json.dumps(sess_obj, ensure_ascii=False, sort_keys=True)
    fp_obj = {
        "exts": sorted(exts),
        "sess": sess_obj,
        "v": 2,
    }
    if not _sensitive_paths_enabled():
        fp_obj["block_sensitive"] = False
    policy_fp = json.dumps(fp_obj, ensure_ascii=False, sort_keys=True)
    return policy_fp, sess_fp


def _default_policy_fp():
    return json.dumps(
        {
            "exts": sorted(DEFAULT_EXTS),
            "sess": {"pats": [], "replace": False},
        },
        ensure_ascii=False,
        sort_keys=True,
    )


def init_db(conn, identity_version=INDEX_IDENTITY_VERSION):
    with conn:
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA synchronous=NORMAL;")
        conn.execute("CREATE TABLE IF NOT EXISTS index_meta (key TEXT PRIMARY KEY, value TEXT)")
        conn.execute("""
            CREATE TABLE IF NOT EXISTS file_blobs (
                repo TEXT NOT NULL,
                ref TEXT NOT NULL,
                path TEXT NOT NULL,
                blob_sha TEXT NOT NULL,
                updated_at INTEGER,
                PRIMARY KEY (repo, ref, path)
            );
        """)
        # 记录每个仓分支的最新 commit sha 与已应用索引策略指纹，实现毫秒级每仓变更门控
        conn.execute("""
            CREATE TABLE IF NOT EXISTS repo_heads (
                repo TEXT NOT NULL,
                ref TEXT NOT NULL,
                head_commit TEXT NOT NULL,
                updated_at INTEGER,
                policy_fp TEXT,
                PRIMARY KEY (repo, ref)
            );
        """)
        repo_head_cols = {r[1] for r in conn.execute("PRAGMA table_info(repo_heads)")}
        if "policy_fp" not in repo_head_cols:
            conn.execute("ALTER TABLE repo_heads ADD COLUMN policy_fp TEXT")
            conn.execute("DELETE FROM index_meta WHERE key IN ('index_exts_fp', 'session_paths_fp')")
        # 2026-10-22 真实数据压测修复：FTS5 虚表没有 repo/ref/path 索引，
        # `DELETE ... WHERE repo/ref/path` 会全表扫描（每篇新文档都扫一遍全部 body，
        # 2.6 万文件单仓实测 O(n^2)：10 分钟才 1 万篇、300GB+ pread）。
        # 用普通表维护 (repo,ref,path)->rowid 映射后，删除只按 rowid 精确命中。
        conn.execute("""
            CREATE TABLE IF NOT EXISTS doc_rowid (
                repo TEXT NOT NULL,
                ref TEXT NOT NULL,
                path TEXT NOT NULL,
                rowid INTEGER NOT NULL,
                PRIMARY KEY (repo, ref, path)
            );
        """)
        # 2026-10-21 重建：修掉 tokenizer 字面量写错（原为 {{SECRET_...}} 占位符，
        # 靠 SQLite 未知 tokenizer 静默回退到 unicode61 才侥幸可用）；新增 kind 软分区列
        # 与 mtime 新鲜度列（mtime 来自 git 提交时间，供排序加权）。
        conn.execute("""
            CREATE VIRTUAL TABLE IF NOT EXISTS docs_fts USING fts5(
                repo,
                ref,
                path,
                title,
                body,
                kind UNINDEXED,
                mtime UNINDEXED,
                body_raw UNINDEXED,
                tokenize=%s
            );
        """ % TOKENIZER_SPEC)
        if identity_version is not None:
            conn.execute(f"PRAGMA user_version={int(identity_version)}")


def _infer_owner_identity(conn):
    """True when every indexed repo id is already ``owner/repo`` (identity v2 shape).

    A v1 index stored bare repo names, so it can never satisfy this. An index written by a
    build that was interrupted before ``user_version`` was stamped (the failure mode behind
    the 2.0.2 "INDEX_REBUILD_REQUIRED after a partial first build" report) always does, so it
    is safe to treat it as current instead of forcing a destructive ``--full`` rebuild.
    """
    try:
        rows = conn.execute(
            "SELECT repo FROM doc_rowid UNION SELECT repo FROM file_blobs UNION SELECT repo FROM repo_heads"
        ).fetchall()
    except sqlite3.OperationalError:
        return False
    return bool(rows) and all("/" in (r[0] or "") for r in rows)


def _require_current_index(conn, persist=False):
    version = _index_identity_version(conn)
    if version != INDEX_IDENTITY_VERSION and _index_has_documents(conn):
        if _infer_owner_identity(conn):
            if persist:
                with conn:
                    conn.execute(f"PRAGMA user_version={INDEX_IDENTITY_VERSION}")
            return
        raise RuntimeError(
            f"INDEX_REBUILD_REQUIRED: 索引身份版本 {version or 1} 不含 owner；"
            "请执行全量重建后再搜索或增量更新：gts --reindex --full"
        )


def extract_title(path_str, content, truncated=False):
    # 尝试从 markdown 提取第一个一级标题；若原文件在索引期被截断且该标题行恰好跨越截断点（无换行闭合），
    # 必须回退到文件名以避免在 search_docs.title 中泄漏半截未闭合凭据。
    match = re.search(r'^\s*#\s+(.+)$', content, re.MULTILINE)
    if match:
        if truncated and match.end() >= len(content.rstrip("\r\n")):
            return os.path.basename(path_str)
        return match.group(1).strip()
    # 兜底取文件名
    return os.path.basename(path_str)


_VALID_REPO_SEG_RE = re.compile(r"^[A-Za-z0-9._-]+$")


def list_repos(mirror_dir):
    if not os.path.isdir(mirror_dir):
        return []
    repos = []
    for e in sorted(os.listdir(mirror_dir)):
        if e.endswith(".git") and os.path.isdir(os.path.join(mirror_dir, e)):
            name = e[:-4]
            if name not in ("", ".", "..") and _VALID_REPO_SEG_RE.fullmatch(name):
                repos.append(name)
    return repos


def get_head_ref_and_sha(gitdir):
    """Read the exact head and a ref name that callers can pass back to Git."""
    git = GN + [f"--git-dir={gitdir}", "-c", "core.warnAmbiguousRefs=true"]
    fmt = "--format=%(refname)%09%(refname:short)%09%(objectname)"

    def heads(prefix):
        proc = subprocess.run(git + ["for-each-ref", fmt, prefix], capture_output=True,
                              text=True, encoding="utf-8", errors="replace", check=True)
        return {full: (display, oid) for full, display, oid in
                (row.split("\t") for row in proc.stdout.splitlines())}

    try:
        # The usual files backend only needs one Git subprocess per repository.
        with open(os.path.join(gitdir, "HEAD"), encoding="utf-8", errors="replace") as stream:
            raw_head = stream.read().strip()
        full = raw_head[5:] if raw_head.startswith("ref: ") else raw_head
        if full.startswith("refs/heads/"):
            match = heads(full).get(full)
            if match:
                return match
    except (OSError, ValueError, subprocess.CalledProcessError):
        pass
    try:
        branches = heads("refs/heads/")
        if branches:
            symbolic = subprocess.run(git + ["symbolic-ref", "-q", "HEAD"], capture_output=True,
                                      text=True, encoding="utf-8", errors="replace")
            for full in (symbolic.stdout.strip(), "refs/heads/main", "refs/heads/master"):
                if full in branches:
                    return branches[full]
            return branches[min(branches)]
    except (OSError, ValueError, subprocess.CalledProcessError):
        pass
    return "HEAD", None


def repo_has_any_refs(gitdir):
    """True/False 表示仓库是否存在任何 ref；无法判断（git 失败）时抛 IndexReadError。

    用于区分「刚创建、尚无提交的空仓库」（正常、应跳过）与「读取失败」（必须报错）。
    """
    try:
        p = subprocess.run(
            GN + [f"--git-dir={gitdir}", "for-each-ref", "--count=1", "--format=%(refname)"],
            capture_output=True, text=True, encoding="utf-8", errors="replace"
        )
    except Exception as exc:
        raise IndexReadError(
            f"INDEX_READ_FAILED: refs repo={os.path.basename(gitdir)} error={type(exc).__name__}"
        ) from exc
    if p.returncode != 0:
        raise IndexReadError(
            f"INDEX_READ_FAILED: refs repo={os.path.basename(gitdir)} rc={p.returncode}"
        )
    return bool(p.stdout.strip())


class IndexReadError(RuntimeError):
    """A repository could not be read completely enough to update its index."""


SENSITIVE_EXTS = {
    ".pem", ".key", ".p12", ".pfx", ".jks", ".kdbx", ".ppk", ".ovpn", ".token",
    ".tar", ".tgz", ".zip",
}
SENSITIVE_OR_ARCHIVE_EXT_RE = re.compile(
    r"\.(?:pem|key|p12|pfx|jks|kdbx|ppk|ovpn|token|tar|tar\.gz|tgz|tar\.bz2|tar\.zst|zip)\Z",
    re.I,
)
SAFE_TEMPLATE_SUFFIX_RE = re.compile(r"\.(?:example|sample|template|tpl|dist|schema\.json)\Z", re.I)
SENSITIVE_BASENAME_RE = re.compile(
    r"^(?:\.env(?:\.[\s\S]+)?|id_(?:rsa|ed25519|ecdsa|dsa)|\.(?:netrc|npmrc|pypirc|git-credentials|sync-token|admin-token|credentials\.ya?ml)|admin-credentials\.txt|infisical\.(?:json|token)|auth\.json|credentials\.json|\.mcp\.json|claude_desktop_config\.json|archive-viewer\.local\.json|service[-_]?account[\s\S]*\.json|\.(?:pgpass|htpasswd|dockercfg)|kubeconfig|[\s\S]*\.tfstate(?:\.backup)?)\Z",
    re.I,
)
# 路径感知条目：basename 太泛（credentials / config / config.json），必须连同父目录一起判断。
SENSITIVE_PATH_RE = re.compile(r"(?:^|/)(?:\.aws/credentials|\.docker/config\.json|\.kube/config)\Z", re.I)


def _sensitive_paths_enabled():
    flag = os.environ.get("GITEA_BLOCK_SENSITIVE_PATHS", "1").strip().lower()
    return flag not in ("0", "false", "off", "no", "none")


def _is_sensitive_normalized_view(norm_path):
    base = norm_path.rsplit("/", 1)[-1] if "/" in norm_path else norm_path
    if not base:
        return False
    if SENSITIVE_OR_ARCHIVE_EXT_RE.search(base):
        return True
    if SAFE_TEMPLATE_SUFFIX_RE.search(base):
        return False
    if SENSITIVE_PATH_RE.search(norm_path):
        return True
    return bool(SENSITIVE_BASENAME_RE.match(base))


def is_sensitive_path(fpath):
    """Return True if path matches credential/archive denylist (default on; opt-out via GITEA_BLOCK_SENSITIVE_PATHS=0)."""
    if not _sensitive_paths_enabled():
        return False
    if not fpath or not isinstance(fpath, str):
        return False
    trimmed = re.sub(r"[\r\n\0]+\Z", "", fpath)
    if not trimmed:
        return False
    norm = trimmed.replace("\\", "/").lstrip("/").rstrip("/")
    if _is_sensitive_normalized_view(norm):
        return True
    if "\\" in trimmed:
        posix_view = trimmed.lstrip("/").rstrip("/")
        if _is_sensitive_normalized_view(posix_view):
            return True
    return False


def _purge_sensitive_index_paths(conn, owners=None, only_set=None):
    key = "sensitive_filter_version"
    version = str(SENSITIVE_FILTER_VERSION)
    owner_scope = {str(o) for o in owners if str(o)} if owners else None
    only_lower = {item.lower() for item in only_set} if only_set else None
    current = conn.execute("SELECT value FROM index_meta WHERE key=?", (key,)).fetchone()
    with conn:
        if not _sensitive_paths_enabled():
            # A later enabled build must purge rows an opted-out build can add.
            if current:
                conn.execute("DELETE FROM index_meta WHERE key=?", (key,))
            if owner_scope:
                for o in owner_scope:
                    conn.execute("DELETE FROM index_meta WHERE key=?", (f"{key}:{o}",))
            return 0
        if only_lower is not None:
            if current == (version,):
                return 0
        elif owner_scope:
            owner_keys_ok = all(
                conn.execute("SELECT value FROM index_meta WHERE key=?", (f"{key}:{o}",)).fetchone() == (version,)
                for o in owner_scope
            )
            if current == (version,) and owner_keys_ok:
                return 0
        elif current == (version,):
            return 0

        def _in_scope(repo_id):
            if only_lower is not None and repo_id.lower() not in only_lower:
                return False
            return owner_scope is None or repo_id.partition("/")[0] in owner_scope

        docs = [
            (repo, ref, path, rowid)
            for repo, ref, path, rowid in conn.execute("SELECT repo, ref, path, rowid FROM doc_rowid")
            if _in_scope(repo) and is_sensitive_path(path)
        ]
        blobs = [
            (repo, ref, path)
            for repo, ref, path in conn.execute("SELECT repo, ref, path FROM file_blobs")
            if _in_scope(repo) and is_sensitive_path(path)
        ]
        conn.executemany("DELETE FROM docs_fts WHERE rowid=?", ((rowid,) for _, _, _, rowid in docs))
        conn.executemany("DELETE FROM doc_rowid WHERE repo=? AND ref=? AND path=?",
                         ((repo, ref, path) for repo, ref, path, _ in docs))
        conn.executemany("DELETE FROM file_blobs WHERE repo=? AND ref=? AND path=?", blobs)
        if only_lower is None:
            if owner_scope:
                for o in owner_scope:
                    conn.execute("INSERT OR REPLACE INTO index_meta (key, value) VALUES (?, ?)", (f"{key}:{o}", version))
                all_db_owners = {
                    r[0].partition("/")[0]
                    for r in conn.execute("SELECT DISTINCT repo FROM doc_rowid UNION SELECT DISTINCT repo FROM file_blobs")
                    if "/" in (r[0] or "")
                }
                if all_db_owners.issubset(owner_scope):
                    conn.execute("INSERT OR REPLACE INTO index_meta (key, value) VALUES (?, ?)", (key, version))
            else:
                conn.execute("INSERT OR REPLACE INTO index_meta (key, value) VALUES (?, ?)", (key, version))
    return len(docs)


def get_tree_entries(gitdir, ref, valid_exts):
    """
    通过 git ls-tree -r 一次性取回该分支下所有文件的 (path, blob_sha)
    输出格式: <mode> <type> <object> <file>
    """
    try:
        p = subprocess.run(
            GN + [f"--git-dir={gitdir}", "ls-tree", "-r", "-z", ref],
            capture_output=True
        )
    except Exception as exc:
        raise IndexReadError(
            f"INDEX_READ_FAILED: tree repo={os.path.basename(gitdir)} ref={ref} "
            f"error={type(exc).__name__}"
        ) from exc
    if p.returncode != 0:
        raise IndexReadError(
            f"INDEX_READ_FAILED: tree repo={os.path.basename(gitdir)} ref={ref} "
            f"rc={p.returncode}"
        )

    entries = {}
    for record in p.stdout.split(b"\0"):
        if not record:
            continue
        metadata, sep, path_bytes = record.partition(b"\t")
        parts = metadata.split()
        if not sep or len(parts) != 3:
            raise IndexReadError(
                f"INDEX_READ_FAILED: malformed tree repo={os.path.basename(gitdir)} ref={ref}"
            )
        if parts[1] == b"blob":
            blob_sha = parts[2].decode("ascii")
            fpath = path_bytes.decode("utf-8", "replace")
            if is_sensitive_path(fpath):
                continue
            ext = _effective_ext(fpath)
            if ext in valid_exts:
                entries[fpath] = blob_sha
    return entries


def get_head_commit_time(gitdir, ref):
    """该 ref 上最后一次提交的 epoch 秒；失败返回 0。用于 mtime 新鲜度排序。"""
    try:
        p = subprocess.run(
            GN + [f"--git-dir={gitdir}", "log", "-1", "--format=%ct", ref],
            capture_output=True, text=True, encoding="utf-8", errors="replace"
        )
        if p.returncode == 0 and p.stdout.strip():
            return int(p.stdout.strip())
    except Exception:
        pass
    return 0


_TRUNCATED_BODY_PREFIX = "\x00TRUNC\x00"


class BlobReader:
    """持久化 `git cat-file --batch` 读取器。

    2026-10-22 真实数据压测发现：原实现每个 blob 起一个 `git cat-file -p` 子进程，
    在 fleet-config-inventory（2.6 万文件）上每个子进程都要重读 pack/idx，
    实测 143M 次 read / 552GB rchar、单仓索引 >30 分钟。改为常驻 batch 进程后
    每个仓只起 1 个 git，读放大消失。
    """

    def __init__(self, gitdir):
        self.gitdir = gitdir
        self.p = None
        self.last_truncated = False

    def _ensure_open(self):
        if self.p is None or self.p.poll() is not None:
            self.close()
            self.p = subprocess.Popen(
                GN + [f"--git-dir={self.gitdir}", "cat-file", "--batch"],
                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            )

    def read(self, blob_sha):
        self.last_truncated = False
        try:
            self._ensure_open()
            self.p.stdin.write((blob_sha + "\n").encode())
            self.p.stdin.flush()
            header = self.p.stdout.readline()
            if not header:
                return None
            parts = header.split()
            if len(parts) != 3 or parts[1] != b"blob":
                # missing / 非 blob：仍需消费该对象体（--batch 对 missing 只回一行）
                if len(parts) == 3 and parts[1] != b"blob":
                    self.p.stdout.read(int(parts[2]) + 1)
                return None
            size = int(parts[2])
            was_truncated = size > MAX_FILE_BYTES
            keep = MAX_FILE_BYTES if was_truncated else size
            raw = self.p.stdout.read(keep)
            if len(raw) < keep:
                return None
            if size > keep:
                remain = size - keep
                while remain > 0:
                    chunk = self.p.stdout.read(min(remain, 1 << 20))
                    if not chunk:
                        return None
                    remain -= len(chunk)
            if self.p.stdout.read(1) != b"\n":  # 对象体后的换行
                return None
        except Exception:
            return None

        self.last_truncated = was_truncated
        if was_truncated:
            # 回退末尾可能被截断的不完整 UTF-8 多字节序列，防止凭空制造尾随 U+FFFD。
            while raw and (raw[-1] & 0xC0) == 0x80:
                raw = raw[:-1]
            if raw and raw[-1] >= 0xC0:
                raw = raw[:-1]
        return raw.decode("utf-8", "replace")

    def close(self):
        if self.p is None:
            return
        try:
            self.p.stdin.close()
        except Exception:
            pass
        try:
            self.p.wait(timeout=5)
        except Exception:
            try:
                self.p.kill()
                self.p.wait(timeout=5)
            except Exception:
                pass
        for stream in (self.p.stdout, self.p.stderr):
            if stream is not None:
                try:
                    stream.close()
                except Exception:
                    pass
        self.p = None


def _extract_sess_fp_from_policy(raw_policy_fp):
    if not raw_policy_fp or not isinstance(raw_policy_fp, str):
        return None
    try:
        parsed = json.loads(raw_policy_fp)
    except (ValueError, TypeError):
        return None
    if not isinstance(parsed, dict) or "sess" not in parsed:
        return None
    return json.dumps(parsed["sess"], ensure_ascii=False, sort_keys=True)


def index_repo(conn, gitdir, repo_id, exts, verbose=False, force=False, policy_fp=None, sess_fp=None):
    """Index one bare mirror using canonical owner/repo as its logical identity."""
    if not os.path.isdir(gitdir):
        return 0, 0, 0
    repo = repo_id
    if policy_fp is None or sess_fp is None:
        policy_fp, sess_fp = _compute_policy_fp(exts)

    ref, head_commit = get_head_ref_and_sha(gitdir)

    if head_commit is None:
        # 没有任何可解析的默认分支：要么是「尚无提交的空仓库」（Forgejo 新建仓被 mirror 后的常态），
        # 要么是读取失败。前者必须跳过而不是中止整轮索引（2.0.2 的 F1），后者仍然上报。
        if repo_has_any_refs(gitdir):
            raise IndexReadError(
                f"INDEX_READ_FAILED: no resolvable branch repo={repo} (refs exist but HEAD/main/master "
                f"and every local branch are unresolvable)"
            )
        # 零 ref ⇒ 仓库确实为空：清掉可能残留的旧索引行（含仅记录了 repo_heads 的纯代码仓），其余照常。
        had_rows = conn.execute(
            "SELECT 1 FROM doc_rowid WHERE repo=? UNION SELECT 1 FROM file_blobs WHERE repo=? UNION SELECT 1 FROM repo_heads WHERE repo=? LIMIT 1",
            (repo, repo, repo),
        ).fetchone()
        if had_rows:
            _delete_indexed_repo(conn, repo)
            conn.commit()
        if verbose:
            print(f"[{repo}] 空仓库（无任何 ref），已跳过索引")
        return 0, 0, 0

    # 2026-10-22 / 2.0.4 GS204-#1/#2 加固：head_commit + 每仓 policy_fp 联合变更门控
    # 仅当该仓默认分支 commit sha 与已应用的索引策略指纹均一致且非全量模式时才跳过 ls-tree；
    # 绝不在进入事务前清空 file_blobs，避免会话分类变更或跨 owner 共享索引时漏删或误跳过。
    cursor = conn.cursor()
    prev_row = cursor.execute(
        "SELECT head_commit, policy_fp FROM repo_heads WHERE repo=? AND ref=?",
        (repo, ref),
    ).fetchone()
    if not force and head_commit and prev_row and prev_row[0] == head_commit and prev_row[1] == policy_fp:
        return 0, 0, 0

    prev_sess_fp = _extract_sess_fp_from_policy(prev_row[1]) if prev_row else None
    reclassify_all = bool(force or (prev_row is not None and prev_sess_fp != sess_fp))

    tree_entries = get_tree_entries(gitdir, head_commit, exts)
    now = int(time.time())

    # 读取已有记录（必须在判空 tree_entries 之前查，防止“删光最后一篇可索引文档”或规则变化时漏删）
    cursor.execute("SELECT path, blob_sha FROM file_blobs WHERE repo=? AND ref=?", (repo, ref))
    existing = dict(cursor.fetchall())
    stale_refs = [
        r[0] for r in cursor.execute(
            """
            SELECT DISTINCT ref FROM (
                SELECT ref FROM doc_rowid WHERE repo=? AND ref!=?
                UNION
                SELECT ref FROM file_blobs WHERE repo=? AND ref!=?
                UNION
                SELECT ref FROM repo_heads WHERE repo=? AND ref!=?
            )
            """,
            (repo, ref, repo, ref, repo, ref),
        ).fetchall()
    ]

    if not tree_entries and not existing and not stale_refs:
        if head_commit:
            with conn:
                conn.execute(
                    "INSERT OR REPLACE INTO repo_heads(repo, ref, head_commit, updated_at, policy_fp) VALUES (?, ?, ?, ?, ?)",
                    (repo, ref, head_commit, now, policy_fp)
                )
        return 0, 0, 0

    to_update = []
    unchanged = 0
    for fpath, blob_sha in tree_entries.items():
        if not reclassify_all and fpath in existing and existing[fpath] == blob_sha:
            unchanged += 1
        else:
            to_update.append((fpath, blob_sha))

    deleted_paths = set(existing.keys()) - set(tree_entries.keys())

    # 若本轮 commit 仅修改了非索引扩展名文件（如源码），无需启动 git cat-file --batch 或查 commit 时间
    if not to_update and not deleted_paths and not stale_refs:
        if head_commit:
            with conn:
                conn.execute(
                    "INSERT OR REPLACE INTO repo_heads(repo, ref, head_commit, updated_at, policy_fp) VALUES (?, ?, ?, ?, ?)",
                    (repo, ref, head_commit, now, policy_fp)
                )
        return 0, 0, unchanged

    added_or_updated = 0
    deleted = 0
    savepoint = "index_repo"
    conn.execute(f"SAVEPOINT {savepoint}")
    try:
        # 1. 处理新增或修改（惰性常驻 batch 读取器 + 按批写入同一仓事务）
        if to_update:
            head_mtime = get_head_commit_time(gitdir, head_commit)
            has_body_raw_col = "body_raw" in {
                r[1] for r in conn.execute("PRAGMA table_info(docs_fts)")
            }
            reader = BlobReader(gitdir)
            batch = []
            BATCH_SIZE = 200

            def _flush_batch(items):
                if not items:
                    return 0
                for fpath, blob_sha, title_idx, body_idx, kind, content in items:
                    old_row = conn.execute(
                        "SELECT rowid FROM doc_rowid WHERE repo=? AND ref=? AND path=?",
                        (repo, ref, fpath),
                    ).fetchone()
                    if old_row:
                        conn.execute("DELETE FROM docs_fts WHERE rowid=?", (old_row[0],))
                    if has_body_raw_col:
                        cur = conn.execute("""
                            INSERT INTO docs_fts(repo, ref, path, title, body, kind, mtime, body_raw)
                            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
                        """, (repo, ref, fpath, title_idx, body_idx, kind, head_mtime, content))
                    else:
                        cur = conn.execute("""
                            INSERT INTO docs_fts(repo, ref, path, title, body, kind, mtime)
                            VALUES (?, ?, ?, ?, ?, ?, ?)
                        """, (repo, ref, fpath, title_idx, body_idx, kind, head_mtime))
                    new_rowid = cur.lastrowid
                    conn.execute("""
                        INSERT OR REPLACE INTO doc_rowid(repo, ref, path, rowid)
                        VALUES (?, ?, ?, ?)
                    """, (repo, ref, fpath, new_rowid))
                    conn.execute("""
                        INSERT OR REPLACE INTO file_blobs(repo, ref, path, blob_sha, updated_at)
                        VALUES (?, ?, ?, ?, ?)
                    """, (repo, ref, fpath, blob_sha, now))
                return len(items)

            try:
                for fpath, blob_sha in to_update:
                    content = reader.read(blob_sha)
                    if content is None:
                        raise IndexReadError(
                            f"INDEX_READ_FAILED: blob repo={repo} ref={ref} path={fpath}"
                        )
                    was_truncated = bool(getattr(reader, "last_truncated", False))
                    title = extract_title(fpath, content, truncated=was_truncated)
                    kind = classify_kind(fpath)
                    title_idx = pretokenize(title)
                    body_idx = pretokenize(content)
                    stored_body_raw = (_TRUNCATED_BODY_PREFIX + content) if was_truncated else content
                    batch.append((fpath, blob_sha, title_idx, body_idx, kind, stored_body_raw))
                    if len(batch) >= BATCH_SIZE:
                        added_or_updated += _flush_batch(batch)
                        batch.clear()
                if batch:
                    added_or_updated += _flush_batch(batch)
                    batch.clear()
            finally:
                reader.close()

        # 2. 处理已删除文件、默认分支改名残留及记录该仓最新 head_commit
        for dpath in deleted_paths:
            old_row = conn.execute(
                "SELECT rowid FROM doc_rowid WHERE repo=? AND ref=? AND path=?",
                (repo, ref, dpath),
            ).fetchone()
            if old_row:
                conn.execute("DELETE FROM docs_fts WHERE rowid=?", (old_row[0],))
            conn.execute("DELETE FROM doc_rowid WHERE repo=? AND ref=? AND path=?", (repo, ref, dpath))
            conn.execute("DELETE FROM file_blobs WHERE repo=? AND ref=? AND path=?", (repo, ref, dpath))
            deleted += 1

        for sref in stale_refs:
            stale_rows = conn.execute(
                "SELECT rowid FROM doc_rowid WHERE repo=? AND ref=?", (repo, sref)
            ).fetchall()
            for (srowid,) in stale_rows:
                conn.execute("DELETE FROM docs_fts WHERE rowid=?", (srowid,))
            conn.execute("DELETE FROM doc_rowid WHERE repo=? AND ref=?", (repo, sref))
            conn.execute("DELETE FROM file_blobs WHERE repo=? AND ref=?", (repo, sref))
            conn.execute("DELETE FROM repo_heads WHERE repo=? AND ref=?", (repo, sref))

        if head_commit:
            conn.execute(
                "INSERT OR REPLACE INTO repo_heads(repo, ref, head_commit, updated_at, policy_fp) VALUES (?, ?, ?, ?, ?)",
                (repo, ref, head_commit, now, policy_fp)
            )
        conn.execute(f"RELEASE {savepoint}")
    except BaseException:
        with contextlib.suppress(sqlite3.Error):
            conn.execute(f"ROLLBACK TO {savepoint}")
            conn.execute(f"RELEASE {savepoint}")
        raise

    if verbose and (added_or_updated > 0 or deleted > 0):
        print(f"[{repo}] 变更: +{added_or_updated}, -{deleted}, 未变: {unchanged}")

    return added_or_updated, deleted, unchanged


def _normalize_repo_pattern(pat):
    # Windows 接受 owner\repo；POSIX 保留反斜杠语义。
    return ((pat or "").strip().replace("\\", "/") if IS_WINDOWS else (pat or "").strip())


def _match_repo_any(repo_id, pats):
    for raw_p in pats:
        p = _normalize_repo_pattern(raw_p).lower()
        if not p:
            continue
        target = repo_id.lower() if "/" in p else repo_id.rsplit("/", 1)[-1].lower()
        if p.startswith("="):
            if target == p[1:]:
                return True
        elif any(ch in p for ch in "*?["):
            if fnmatch.fnmatchcase(target, p):
                return True
        elif p in target:
            return True
    return False


def _tokenize_fts_query_terms(raw_query, split_hyphens=False):
    """Tokenize query while preserving exact word* prefix attachment across jieba splits."""
    q = (raw_query or "").strip()
    if not q:
        return []
    # Only plain ASCII words. Identifiers, paths and mixed scripts need jieba.
    raw_tokens = q.split() if re.fullmatch(r"[a-zA-Z0-9 ]+", q) else pretokenize(q).split()
    merged = []
    for tok in raw_tokens:
        if tok == "*" and merged and not merged[-1].endswith("*"):
            merged[-1] = merged[-1] + "*"
        else:
            merged.append(tok)
    out = []
    for tok in merged:
        trailing_star = tok.endswith("*")
        if trailing_star:
            tok = tok.rstrip("*")
        tok = tok.strip(",.;:!?()[]{}")
        if not tok:
            continue
        if split_hyphens and "-" in tok and all(ord(ch) < 128 for ch in tok):
            subs = [s for s in tok.split("-") if s and any(ch.isalnum() for ch in s)]
            for idx, sub in enumerate(subs):
                out.append((sub, trailing_star and idx == len(subs) - 1))
            continue
        if not any(ch.isalnum() for ch in tok):
            continue
        out.append((tok, trailing_star))
    return out


def _build_fts_query_parts(raw_query):
    """
    将用户输入转化为安全的 FTS5 MATCH 表达式与用于摘要高亮的词项列表：
    1. 过滤掉分词后纯标点/连字符 token（避免 `docker-compose` 变成 `docker AND - AND compose` 抛语法错）；
    2. 保留末尾带 `*` 的前缀通配语义（如 `dock*` -> `"dock"*`），且绝不因后续词含子串而误把精确词升格为前缀；
    3. 对每个词项使用双引号包裹（避免 `AND/OR/NOT` 保留字或特殊字符导致语法异常）。
    """
    q = (raw_query or "").strip()
    if not q:
        return ['""'], []

    clean_tokens = []
    fts_parts = []
    for tok, is_prefix in _tokenize_fts_query_terms(q, split_hyphens=False):
        clean_tokens.append(tok)
        esc = tok.replace('"', '""')
        fts_parts.append(f'"{esc}"*' if is_prefix else f'"{esc}"')

    if not fts_parts:
        esc = q.replace('"', '""')
        return [f'"{esc}"'], [q]

    return fts_parts, clean_tokens


def build_fts_query(raw_query):
    parts, tokens = _build_fts_query_parts(raw_query)
    return ' AND '.join(parts), tokens


def _extract_fts_or_parts(raw_query):
    """为长多词查询构造有界 OR 回退表达式（剔除纯语气虚词，保留核心技术词项，对齐有无 jieba 连字符语义）。"""
    q = (raw_query or "").strip()
    if not q:
        return None, [], []
    or_parts = []
    core_tokens = []
    seen = set()
    seen_prefixes = []
    for tok, is_prefix in _tokenize_fts_query_terms(q, split_hyphens=True):
        if tok in FTS_FALLBACK_STOPWORDS:
            continue
        low = tok.lower()
        if low in seen or any(low.startswith(p) for p in seen_prefixes):
            continue
        if is_prefix and any(existing.startswith(low) for existing in seen):
            continue
        seen.add(low)
        if is_prefix:
            seen_prefixes.append(low)
        esc = tok.replace('"', '""')
        or_parts.append(f'"{esc}"*' if is_prefix else f'"{esc}"')
        core_tokens.append(tok)
    if len(or_parts) < 3:
        return None, [], core_tokens
    return ' OR '.join(or_parts), or_parts, core_tokens


def _delete_indexed_repo(conn, repo_id):
    """Atomically remove every indexed row belonging to one vanished repository."""
    savepoint = "prune_repo"
    conn.execute(f"SAVEPOINT {savepoint}")
    try:
        rowids = conn.execute(
            "SELECT rowid FROM doc_rowid WHERE repo=?", (repo_id,)
        ).fetchall()
        conn.executemany(
            "DELETE FROM docs_fts WHERE rowid=?", rowids
        )
        conn.execute("DELETE FROM doc_rowid WHERE repo=?", (repo_id,))
        conn.execute("DELETE FROM file_blobs WHERE repo=?", (repo_id,))
        conn.execute("DELETE FROM repo_heads WHERE repo=?", (repo_id,))
        conn.execute(f"RELEASE {savepoint}")
        return len(rowids)
    except BaseException:
        with contextlib.suppress(sqlite3.Error):
            conn.execute(f"ROLLBACK TO {savepoint}")
            conn.execute(f"RELEASE {savepoint}")
        raise


def _prune_vanished_repos(conn, mirror_root, owners, seen_repo_ids, verbose=False):
    """Prune vanished repos after a complete, unfiltered, trusted enumeration."""
    owner_scope = set(owners)
    indexed_repo_ids = {
        row[0] for row in conn.execute("""
            SELECT repo FROM doc_rowid
            UNION
            SELECT repo FROM file_blobs
            UNION
            SELECT repo FROM repo_heads
        """)
    }
    pruned_repos = 0
    pruned_docs = 0
    for repo_id in sorted(indexed_repo_ids - seen_repo_ids):
        owner, sep, repo_name = repo_id.partition("/")
        if not sep or owner not in owner_scope:
            continue
        # A path that appeared after enumeration, or an incomplete/broken mirror
        # entry, is not proof that the repository was deliberately removed.
        if os.path.lexists(os.path.join(mirror_root, owner, repo_name + ".git")):
            continue
        pruned_docs += _delete_indexed_repo(conn, repo_id)
        pruned_repos += 1
        if verbose:
            print(f"[{repo_id}] 已清理不再存在的仓库索引")
    return pruned_repos, pruned_docs


def _parse_exact_repo_set(only_repos):
    """Parse exact canonical owner/repo identities (no substring or glob expansion).

    When --only-repos is explicitly supplied (not None), fail closed if it resolves
    to zero valid owner/repo identities instead of silently falling back to an unrestricted scan/prune.
    """
    if only_repos is None:
        return set()
    items = only_repos.split(",") if isinstance(only_repos, str) else list(only_repos)
    out = set()
    for raw_item in items:
        s = _normalize_repo_pattern(str(raw_item))
        if not s:
            continue
        parts = s.split("/")
        if len(parts) != 2 or any(
            not p or p in (".", "..") or not _VALID_REPO_SEG_RE.fullmatch(p) for p in parts
        ):
            raise ValueError(f"CONFIG_ERROR: --only-repos requires canonical owner/repo entries, got {raw_item!r}")
        out.add(f"{parts[0]}/{parts[1]}")
    if not out:
        raise ValueError("CONFIG_ERROR: --only-repos must contain at least one valid owner/repo")
    return out


def _prune_excluded_repos(conn, owners, exclude_pats, verbose=False, only_set=None):
    """GITEA_EXCLUDE_REPOS 是显式配置：已建索引的仓一旦命中排除清单，其旧行必须清掉
    （不同于「枚举缺失」——那只是不可信证据，要等目录确实消失才 prune）。移除排除项后下一轮增量会重新纳入。"""
    if not exclude_pats:
        return 0, 0
    owner_scope = set(owners)
    indexed = {
        row[0] for row in conn.execute(
            "SELECT repo FROM doc_rowid UNION SELECT repo FROM file_blobs UNION SELECT repo FROM repo_heads"
        )
    }
    only_lower = {item.lower() for item in only_set} if only_set is not None else None
    pruned_repos = pruned_docs = 0
    for repo_id in sorted(indexed):
        if only_set is not None and repo_id not in only_set and repo_id.lower() not in only_lower:
            continue
        owner, sep, _name = repo_id.partition("/")
        if not sep or owner not in owner_scope or not _match_repo_any(repo_id, exclude_pats):
            continue
        pruned_docs += _delete_indexed_repo(conn, repo_id)
        pruned_repos += 1
        if verbose:
            print(f"[{repo_id}] 已按 GITEA_EXCLUDE_REPOS 清理索引")
    conn.commit()
    return pruned_repos, pruned_docs


def _remove_db_files(path, suffixes=("", "-wal", "-shm")):
    for suffix in suffixes:
        p = path + suffix
        try:
            if os.path.exists(p):
                os.remove(p)
        except OSError:
            pass


def _existing_index_is_usable(path):
    """旧库是否仍可正常读取（版本为当前 identity，或为空库）。"""
    if not os.path.exists(path):
        return False
    try:
        with contextlib.closing(_connect_readonly_db(path)) as probe:
            _require_current_index(probe)
            return _index_has_documents(probe)
    except (sqlite3.Error, OSError, Exception):
        return False


def _is_sqlite_locked_error(exc):
    msg = str(exc).lower()
    return isinstance(exc, sqlite3.OperationalError) and ("locked" in msg or "busy" in msg)


def _is_sqlite_corrupt_error(exc):
    msg = str(exc).lower()
    return isinstance(exc, sqlite3.DatabaseError) and (
        "malformed" in msg or "not a database" in msg or "corrupt" in msg
    )


def _retain_other_owners(conn, db_path, owners):
    """Seed a fresh schema with the rows outside the requested rebuild scope.

    Returns True only when the existing database is genuinely corrupt so publish
    can recover via clean file replacement; non-corruption read/permission errors
    abort the rebuild to prevent silently discarding other owners' rows.
    """
    if not os.path.isfile(db_path):
        return False
    conn.execute("PRAGMA busy_timeout=5000;")
    attached = False
    try:
        conn.execute("ATTACH DATABASE ? AS previous", (db_path,))
        attached = True
        tables = {r[0] for r in conn.execute("SELECT name FROM previous.sqlite_master")}
        if "docs_fts" not in tables:
            return False
        # Legacy unqualified identities cannot be attributed to an owner.
        placeholders = ",".join("?" for _ in owners)
        scope = ("instr(repo, '/') > 1 AND substr(repo, 1, instr(repo, '/') - 1) "
                 f"NOT IN ({placeholders})")
        with conn:
            for table in ("repo_heads", "file_blobs", "doc_rowid", "docs_fts"):
                if table not in tables:
                    continue
                # Old FTS schemas may lack kind, mtime or body_raw.
                old_cols = {r[1] for r in conn.execute(f"PRAGMA previous.table_info({table})")}
                cols = [r[1] for r in conn.execute(f"PRAGMA main.table_info({table})")
                        if r[1] in old_cols]
                if table == "docs_fts":
                    cols.insert(0, "rowid")
                names = ", ".join(cols)
                conn.execute(f"INSERT INTO main.{table} ({names}) "
                             f"SELECT {names} FROM previous.{table} WHERE {scope}", owners)
        return False
    except sqlite3.DatabaseError as exc:
        if _is_sqlite_locked_error(exc):
            raise IndexReadError(
                f"INDEX_LOCKED: 现有索引正被占用，无法保留其他 owner 行，已放弃全量重建: {exc}"
            ) from exc
        if not _is_sqlite_corrupt_error(exc):
            raise IndexReadError(
                f"INDEX_RETENTION_FAILED: 无法安全读取现有索引以保留其他 owner 行，已放弃全量重建: {exc}"
            ) from exc
        with contextlib.suppress(sqlite3.Error):
            conn.rollback()
        _write_stderr_utf8(
            f"[indexer] 警告: 现有索引已损坏（{exc}），已跳过旧 owner 行保留并执行干净重建。\n"
        )
        return True
    finally:
        if attached:
            with contextlib.suppress(sqlite3.Error):
                conn.execute("DETACH DATABASE previous")


def build_index(mirror_root, owners=None, repo_filter=None, exts=None, full=False,
                verbose=True, allow_global_prune=True, skip_repos=None, only_repos=None):
    # 缺 jieba 时默认 fail-closed：若无分词直接建库，中文会被当作整段连续字符写入 FTS5，
    # 且 repo_heads 仍会记录最新 commit sha，后续即使补装 jieba 增量索引也会因 sha 未变而跳过，
    # 造成持久化“伪空索引”。仅当显式设 GITEA_ALLOW_NO_JIEBA=1（兼容旧变量 GITQ_ALLOW_NO_JIEBA=1）时才允许降级建英文索引。
    if _get_jieba() is None and _env_with_legacy("GITEA_ALLOW_NO_JIEBA", "GITQ_ALLOW_NO_JIEBA") != "1":
        raise RuntimeError(
            "DEPENDENCY_MISSING: 构建文档索引需要 jieba 中文分词库，当前 Python 环境未安装"
            "（pip install jieba 或 apt install python3-jieba；若确认只需英文索引，设 GITEA_ALLOW_NO_JIEBA=1 降级）"
        )

    effective_exts = resolve_index_exts() if exts is None else set(exts)
    db_path = get_db_path(mirror_root, create_dir=True)

    with IndexLock(mirror_root):
        # 2.0.3：全量重建先写旁路库 gitea-fts.sqlite.new，成功后原子替换；
        # 中途失败/被杀时旧库原样保留、搜索不中断（旧实现先删库再重建）。
        atomic_full = bool(full and allow_global_prune and not repo_filter and not only_repos and not skip_repos)
        work_path = db_path + ".new" if atomic_full else db_path
        if atomic_full:
            _remove_db_files(work_path)

        conn = sqlite3.connect(work_path)
        try:
            return _build_index_locked(
                conn, work_path, db_path, atomic_full, mirror_root, owners, repo_filter,
                effective_exts, full, verbose, allow_global_prune,
                skip_repos=skip_repos, only_repos=only_repos,
            )
        except BaseException:
            try:
                conn.close()
            except Exception:
                pass
            if atomic_full:
                _remove_db_files(work_path)
            raise


def _install_kind_lookup(conn):
    """Maintain the diagnostic index in the same transaction as the rowid map."""
    if conn.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='doc_kind'").fetchone():
        return
    if "kind" not in {row[1] for row in conn.execute("PRAGMA table_info(docs_fts)")}:
        return
    with conn:
        conn.execute("BEGIN")
        conn.execute("CREATE TABLE doc_kind(repo TEXT, ref TEXT, path TEXT, kind TEXT, PRIMARY KEY(repo,ref,path))")
        conn.execute("INSERT OR REPLACE INTO doc_kind SELECT repo,ref,path,kind FROM docs_fts ORDER BY rowid ASC")
        conn.execute("CREATE INDEX doc_kind_lookup ON doc_kind(kind,repo)")
        conn.execute("""CREATE TRIGGER doc_kind_insert AFTER INSERT ON doc_rowid BEGIN
            INSERT OR REPLACE INTO doc_kind SELECT NEW.repo,NEW.ref,NEW.path,kind
            FROM docs_fts WHERE rowid=NEW.rowid;
        END""")
        conn.execute("""CREATE TRIGGER doc_kind_delete AFTER DELETE ON doc_rowid BEGIN
            DELETE FROM doc_kind WHERE repo=OLD.repo AND ref=OLD.ref AND path=OLD.path;
        END""")


def _build_index_locked(conn, work_path, db_path, atomic_full, mirror_root, owners, repo_filter,
                        exts, full, verbose, allow_global_prune, skip_repos=None, only_repos=None):
    # identity-v1 行已经丢失 owner，不能猜迁移。只有 --full 可替换旧库后建立 v2。
    init_db(conn, identity_version=None)
    try:
        # persist=True：由 2.0.2 中途失败留下的「全部是 owner/repo 形态但 user_version 未写」的库自愈为 v2。
        _require_current_index(conn, persist=True)
    except Exception:
        # On Windows an open sqlite3.Connection keeps the database file locked.
        # The caller must be able to follow a rejected incremental build with
        # the required full rebuild in the same process.
        conn.close()
        raise

    if not owners:
        owners = get_configured_owners()
    elif isinstance(owners, str):
        owners = [o.strip() for o in owners.split(",") if o.strip()]
    if not owners:
        raise ValueError("CONFIG_ERROR: owners are not configured")

    previous_corrupt = False
    if atomic_full:
        previous_corrupt = _retain_other_owners(conn, db_path, owners)

    # 旧库升级与一致性自愈：一次性为 docs_fts 补建 rowid 映射，并清理可能存在的历史重复行/孤儿行
    n_map = conn.execute("SELECT COUNT(*) FROM doc_rowid").fetchone()[0]
    n_docs = conn.execute("SELECT COUNT(*) FROM docs_fts").fetchone()[0]
    if (n_map == 0 and n_docs > 0) or (n_map != n_docs):
        rows = conn.execute("SELECT rowid, repo, ref, path FROM docs_fts ORDER BY rowid ASC").fetchall()
        latest = {}
        dup_rowids = []
        for r_id, r_repo, r_ref, r_path in rows:
            key = (r_repo, r_ref, r_path)
            if key in latest:
                dup_rowids.append(latest[key])
            latest[key] = r_id
        with conn:
            for d_id in dup_rowids:
                conn.execute("DELETE FROM docs_fts WHERE rowid=?", (d_id,))
            conn.execute("DELETE FROM doc_rowid")
            conn.executemany(
                "INSERT INTO doc_rowid(repo, ref, path, rowid) VALUES (?, ?, ?, ?)",
                [(k[0], k[1], k[2], v) for k, v in latest.items()],
            )
        if verbose:
            print(f"[migrate] 已同步 {len(latest)} 篇文档的 rowid 映射（清理重复行 {len(dup_rowids)} 条）")

    t0 = time.time()
    _install_kind_lookup(conn)
    op_name = "index_build" if full else "index_incremental"
    total_mod = 0
    only_set = _parse_exact_repo_set(only_repos)
    only_owners = {r.partition("/")[0] for r in only_set} if only_set else None
    total_del = _purge_sensitive_index_paths(conn, owners=owners, only_set=only_set or None)
    policy_fp, sess_fp = _compute_policy_fp(exts)
    total_same = 0
    total_repos_scanned = 0
    prune_trusted = bool(allow_global_prune) and not repo_filter and not only_set and not skip_repos
    seen_repo_ids = set()
    failures = []
    missing_owners = []
    skip_set = set()
    if skip_repos:
        if isinstance(skip_repos, str):
            skip_set = {s.strip() for s in skip_repos.split(",") if s.strip()}
        else:
            skip_set = {str(s).strip() for s in skip_repos if str(s).strip()}
    exclude_raw = os.environ.get("GITEA_EXCLUDE_REPOS", "").strip()
    exclude_pats = [p.strip() for p in exclude_raw.split(",") if p.strip()] if exclude_raw else []

    with IoTracker(op_name) as tracker:
        for owner in owners:
            if only_owners is not None and owner not in only_owners:
                continue
            mirror_dir = os.path.join(mirror_root, owner)
            if not os.path.isdir(mirror_dir):
                prune_trusted = False
                missing_owners.append(owner)
                continue
            all_r = list_repos(mirror_dir)
            if exclude_pats:
                all_r = [r for r in all_r if not _match_repo_any(f"{owner}/{r}", exclude_pats)]
            seen_repo_ids.update(f"{owner}/{r}" for r in all_r)
            if only_set:
                only_lower = {item.lower() for item in only_set}
                repos = [r for r in all_r if f"{owner}/{r}" in only_set or f"{owner}/{r}".lower() in only_lower]
            elif repo_filter:
                pats = [p for p in repo_filter.split(",") if p.strip()]
                repos = [r for r in all_r if _match_repo_any(f"{owner}/{r}", pats)]
            else:
                repos = all_r
            if skip_set:
                skip_lower = {item.lower() for item in skip_set}
                repos = [
                    r for r in repos
                    if f"{owner}/{r}" not in skip_set
                    and r not in skip_set
                    and f"{owner}/{r}".lower() not in skip_lower
                    and r.lower() not in skip_lower
                ]

            total_repos_scanned += len(repos)
            for r in repos:
                repo_id = f"{owner}/{r}"
                gitdir = os.path.join(mirror_dir, r + ".git")
                try:
                    mod, dele, same = index_repo(
                        conn, gitdir, repo_id, exts, verbose=verbose, force=full,
                        policy_fp=policy_fp, sess_fp=sess_fp,
                    )
                except IndexReadError as exc:
                    # 2.0.3：单仓读取失败只隔离该仓，其余仓继续索引；整轮结束后统一以非零状态上报。
                    failures.append(f"{repo_id}: {exc}")
                    continue
                total_mod += mod
                total_del += dele
                total_same += same

        # 显式排除清单：与枚举缺失不同，命中即清理既有行（不受 failures / prune_trusted 影响；--only-repos 时仅作用于目标仓）。
        _prune_excluded_repos(conn, owners, exclude_pats, verbose=verbose, only_set=only_set or None)

        # 有失败仓时不做全局 prune：失败不是「仓库已被删除」的证据。
        if prune_trusted and not failures:
            _prune_vanished_repos(
                conn, mirror_root, owners, seen_repo_ids, verbose=verbose
            )

    dur = time.time() - t0
    judgment = evaluate_perf_budget(
        op_name,
        tracker.metrics,
        {
            "repos": total_repos_scanned,
            "updated": total_mod,
            "deleted": total_del,
            "unchanged": total_same,
            "failed": len(failures),
            "full": bool(full),
        },
    )
    record_perf_event(mirror_root, judgment, quiet=not verbose)
    if verbose:
        m = judgment["metrics"]
        print(
            f"索引完成: 扫描 {total_repos_scanned} 仓 | 更新/新增 {total_mod} 篇 | 删除 {total_del} 篇 | "
            f"未变 {total_same} 篇 | 失败 {len(failures)} 仓 | 耗时 {dur:.2f}s (cpu={m.get('cpu_ms', 0):.1f}ms, "
            f"rchar={m.get('rchar', 0)}, write={m.get('write_bytes', 0)}, status={judgment['status']})"
        )

    # 索引内的 repo id 一律是 owner/repo，部分失败也可安全盖章；盖章后增量构建与搜索不再被
    # 「用户未完成的上一轮构建」卡死（2.0.2 的 F2）。
    with conn:
        conn.execute(f"PRAGMA user_version={INDEX_IDENTITY_VERSION}")

    def _checkpoint_wal(target_conn, label, require_clean=False):
        try:
            target_conn.execute("PRAGMA busy_timeout=100;")
            cp_row = target_conn.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
        except sqlite3.Error as exc:
            if require_clean:
                raise IndexReadError(f"INDEX_WAL_CHECKPOINT_FAILED: 无法归档临时索引 WAL ({label}): {exc}") from exc
            _write_stderr_utf8(f"[indexer] 提示: WAL checkpoint 未完成 ({label}: {exc})。\n")
            return False
        busy = int(cp_row[0]) if cp_row and cp_row[0] is not None else 0
        log_f = int(cp_row[1]) if cp_row and len(cp_row) > 1 and cp_row[1] is not None else 0
        ckpt_f = int(cp_row[2]) if cp_row and len(cp_row) > 2 and cp_row[2] is not None else 0
        if busy != 0 or (log_f > 0 and ckpt_f < log_f):
            if require_clean:
                raise IndexReadError(
                    f"INDEX_WAL_CHECKPOINT_BUSY: 临时索引 WAL 未能完整截断 (busy={busy}, log={log_f}, checkpointed={ckpt_f}): {label}"
                )
            _write_stderr_utf8(
                f"[indexer] 提示: 检测到并发读取持有快照，WAL 暂保留未截断帧 (busy={busy}, log={log_f}, checkpointed={ckpt_f})。\n"
            )
            return False
        return True

    if atomic_full:
        if missing_owners:
            raise IndexReadError(
                "INDEX_INPUT_INCOMPLETE: 配置的 owner 镜像目录不存在，已放弃全量重建并保留现有索引: "
                + ", ".join(missing_owners)
            )
        if not (failures and _existing_index_is_usable(db_path)):
            def _replace_db_file():
                _checkpoint_wal(conn, work_path, require_clean=True)
                conn.close()
                _remove_db_files(db_path, ("-wal", "-shm"))
                os.replace(work_path, db_path)
                _remove_db_files(work_path, ("-wal", "-shm"))

            if os.path.exists(db_path) and not previous_corrupt:
                # Publish as one SQLite write transaction. Existing WAL readers
                # keep their snapshot, including on systems locking open files.
                try:
                    raw_timeout = int(os.environ.get("GITEA_INDEX_PUBLISH_TIMEOUT_MS", "5000"))
                except ValueError:
                    raw_timeout = 5000
                timeout_ms = max(200, raw_timeout)
                try:
                    with contextlib.closing(sqlite3.connect(db_path, timeout=timeout_ms / 1000.0)) as live:
                        live.execute(f"PRAGMA busy_timeout={timeout_ms};")
                        mode_row = live.execute("PRAGMA journal_mode;").fetchone()
                        if not mode_row or str(mode_row[0]).lower() != "wal":
                            # Upgrading a non-WAL DB respects busy_timeout and fails boundedly
                            # when a DELETE-mode reader holds a shared lock, preventing backup()
                            # from retrying SQLITE_BUSY indefinitely.
                            live.execute("PRAGMA journal_mode=WAL;")
                        # Pre-verify write-lock availability under busy_timeout before backup().
                        live.execute("BEGIN IMMEDIATE")
                        live.rollback()
                        conn.backup(live)
                        _checkpoint_wal(live, db_path, require_clean=False)
                except sqlite3.DatabaseError as exc:
                    if _is_sqlite_locked_error(exc):
                        raise IndexReadError(
                            f"INDEX_PUBLISH_LOCKED: 无法发布新索引（数据库正被占用，已保留旧库）: {exc}"
                        ) from exc
                    if not _is_sqlite_corrupt_error(exc):
                        raise IndexReadError(
                            f"INDEX_PUBLISH_FAILED: 无法安全写入现有索引库（已保留旧库）: {exc}"
                        ) from exc
                    _write_stderr_utf8(
                        f"[indexer] 警告: 目标索引文件损坏（{exc}），改为直接替换文件。\n"
                    )
                    _replace_db_file()
            else:
                _replace_db_file()
        conn.close()
        _remove_db_files(work_path)
    else:
        _checkpoint_wal(conn, db_path, require_clean=False)
        conn.close()

    if failures:
        raise IndexReadError(
            f"INDEX_READ_FAILED: {len(failures)} 个仓索引失败（其余仓已正常处理）: "
            + "; ".join(failures[:5]) + (" ..." if len(failures) > 5 else "")
        )
    return total_mod, total_del, total_same


_PEM_BEGIN_RE = re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----")
_PEM_END_RE = re.compile(r"-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----")
_PEM_BODY_LINE_RE = re.compile(r"[A-Za-z0-9+/]+={0,2}")
_PEM_HEADER_LINE_RE = re.compile(r"^(?:Proc-Type|DEK-Info|Comment|Version|Hash|Charset)\s*:", re.I | re.ASCII)
_PEM_ASSIGNMENT_RE = re.compile(r"""^(?:(?:const|let|var)\s+)?[A-Za-z0-9_.]+\s*(?:\+?=|\()\s*(['"\x60])(.+?)\1\s*\)?$""", re.ASCII)
_LINE_RE = re.compile(r"[^\n]*\n?")
# Match JavaScript String.trim() at line edges.
_PEM_WHITESPACE = (
    " \t\r\n\f\v\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005"
    "\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)


def _unwrap_pem_line(line):
    s = (line or "").strip(_PEM_WHITESPACE)
    if not s or re.match(r"^#{2,}\s", s, flags=re.ASCII):
        return s
    s = re.sub(r"^(?:(?://|/\*|#|\*|--|;|>|-\s+)\s*)+", "", s, flags=re.ASCII)
    end_idx = len(s)
    while end_idx > 0:
        if end_idx >= 2 and s[end_idx - 2:end_idx] == "*/":
            end_idx -= 2
        elif s[end_idx - 1] in ",;+\\":
            end_idx -= 1
        else:
            break
    if end_idx != len(s):
        s = s[:end_idx]
    s = s.rstrip(_PEM_WHITESPACE)
    quoted = re.fullmatch(r"""(['"\x60])(.*)\1""", s) or _PEM_ASSIGNMENT_RE.fullmatch(s)
    if quoted:
        s = re.sub(r"(?:\\r)?\\n$", "", quoted[2])
    else:
        s = re.sub(r"^['\"`]", "", s)
        s = re.sub(r"(?:\\r)?\\n['\"`]?$", "", s)
        s = re.sub(r"['\"`]$", "", s)
    return s.strip(_PEM_WHITESPACE)


# Keep the continuation grammar in sync with lib/security.mjs.
def _looks_like_pem_base64(tok, has_context, bare=False):
    if re.fullmatch(r"=[A-Za-z0-9+/]{4}", tok):
        return True
    if not _PEM_BODY_LINE_RE.fullmatch(tok):
        return False
    if tok.endswith("=") and len(tok) >= 4:
        return True
    if bare and len(tok) >= 16:
        return True
    if len(tok) < 16 and (not has_context or len(tok) < 4 or len(tok) % 4 != 0):
        return False
    if re.fullmatch(r"[0-9a-f]+|[A-Z]?[a-z]+", tok):
        return False
    if "+" in tok:
        return True
    has_u = bool(re.search(r"[A-Z]", tok))
    has_l = bool(re.search(r"[a-z]", tok))
    has_d = bool(re.search(r"[0-9]", tok))
    if has_u and has_l and (has_d or "/" in tok):
        return True
    if has_u and re.fullmatch(r"[A-Z0-9]+", tok):
        return True
    return (len(tok) < 16 or len(tok) >= 24) and has_u and has_l


def _is_pem_continuation(trimmed, has_context):
    if _looks_like_pem_base64(trimmed, has_context, bare=True):
        return True
    unwrapped = _unwrap_pem_line(trimmed)
    return bool(_PEM_HEADER_LINE_RE.match(unwrapped)) or _looks_like_pem_base64(unwrapped, has_context)


def _redact_secrets_enabled():
    return os.environ.get("GITEA_REDACT_SECRETS", "").strip().lower() not in (
        "0", "false", "off", "no", "none"
    )


_HEX_BLOB_OID_RE = re.compile(r"^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$", re.ASCII)


def _body_matches_blob_oid(text, blob_sha):
    """Return True iff stored UTF-8 text hashes to the exact recorded Git blob OID."""
    if not isinstance(text, str) or not isinstance(blob_sha, str) or not _HEX_BLOB_OID_RE.match(blob_sha):
        return False
    raw = text.encode("utf-8")
    header = f"blob {len(raw)}\0".encode("ascii")
    algo = hashlib.sha256 if len(blob_sha) == 64 else hashlib.sha1
    h = algo()
    h.update(header)
    h.update(raw)
    return h.hexdigest() == blob_sha.lower()


def _load_legacy_blob_for_snippet(mirror_root, repo, ref, path_str, blob_sha=None):
    """Read the exact indexed blob so snippet masking has full-file context."""
    if not mirror_root or not repo or "/" not in repo:
        return None
    if not isinstance(blob_sha, str) or not re.fullmatch(r"(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})", blob_sha):
        return None
    owner, _, name = repo.partition("/")
    if not owner or not name or "/" in name or owner in (".", "..") or name in (".", ".."):
        return None
    gitdir = os.path.join(mirror_root, owner, name + ".git")
    if not os.path.isdir(gitdir):
        return None
    try:
        max_blob = int(os.environ.get("GITEA_MAX_BLOB_BYTES", "") or (32 * 1024 * 1024))
    except ValueError:
        max_blob = 32 * 1024 * 1024
    if max_blob <= 0:
        max_blob = 32 * 1024 * 1024
    try:
        cmd = ["git", "--no-replace-objects", f"--git-dir={gitdir}", "cat-file"]
        kind = subprocess.run(
            cmd + ["-t", blob_sha], capture_output=True, timeout=10,
        )
        if kind.returncode != 0 or kind.stdout.strip() != b"blob":
            return None
        sz = subprocess.run(
            cmd + ["-s", blob_sha], capture_output=True, timeout=10,
        )
        if sz.returncode != 0:
            return None
        size = int(sz.stdout.strip())
        if size < 0 or size > max_blob:
            return None
        blob = subprocess.run(
            cmd + ["blob", blob_sha], capture_output=True, timeout=15,
        )
        if blob.returncode != 0 or len(blob.stdout) != size:
            return None
        return blob.stdout.decode("utf-8", errors="replace")
    except (OSError, ValueError, subprocess.TimeoutExpired):
        return None


def _mask_private_key_blocks_with_count(raw):
    """在整篇原文上遮蔽私钥块并返回 (masked_text, block_count)，与 lib/security.mjs 1:1 对齐。"""
    if not _redact_secrets_enabled():
        return raw, 0
    if not raw or "PRIVATE KEY" not in raw:
        return raw, 0
    end_spans = [(m.start(), m.end()) for m in _PEM_END_RE.finditer(raw)]
    end_starts = [a for a, _ in end_spans]
    out = []
    pos = 0
    block_count = 0
    for m in _PEM_BEGIN_RE.finditer(raw):
        if m.start() < pos:
            continue
        idx = bisect.bisect_left(end_starts, m.end())
        start = m.start()
        if idx < len(end_spans):
            end = end_spans[idx][1]
        else:
            line_start = raw.rfind("\n", pos, start)
            start = pos if line_start == -1 else line_start + 1
            line_end = raw.find("\n", m.end())
            end = len(raw) if line_end == -1 else line_end + 1
            has_context = False
            for line_m in _LINE_RE.finditer(raw, end):
                if not line_m.group(0):
                    break
                line = line_m.group(0).strip(_PEM_WHITESPACE)
                if line and not _is_pem_continuation(line, has_context):
                    break
                if line:
                    has_context = True
                end = line_m.end()
        out.append(raw[pos:start])
        out.append("[SECRET_REDACTED:private_key]")
        if idx == len(end_spans) and raw[end - 1] == "\n":
            if end - 2 >= start and raw[end - 2] == "\r":
                out.append("\r\n")
            else:
                out.append("\n")
        pos = end
        block_count += 1
    if block_count == 0:
        return raw, 0
    out.append(raw[pos:])
    return "".join(out), block_count


def _mask_private_key_blocks(raw):
    """在整篇原文上遮蔽私钥块（BEGIN..END；无 END 时遮到首个非 PEM 正文行为止），
    必须先于截窗口/截摘要，否则窗口只含块的中段时规则无从匹配。遵守 GITEA_REDACT_SECRETS 开关。

    2.0.3 N1：全部 END 位置只收集一次并用二分定位，整体 O(n)。"""
    return _mask_private_key_blocks_with_count(raw)[0]


_PLACEHOLDER_RE = re.compile(
    r"^(?:REDACTED|SECRET_REDACTED|\[REDACTED[^\]]*\]|\[[A-Z0-9_:-]*REDACTED[^\]]*\]|<[^>]+>|\$\{?[\w.-]+\}?|\{\{[^}]+\}\}|your[_-]|changeme|placeholder|example|dummy|test[_-]?(?:key|token|secret|pass)|fake[_-]|null|none|true|false|x{6,}|\*{4,}|\.{3,})$",
    re.I | re.ASCII,
)
_ROOT_MOUNT_RE = re.compile(r"^/(?=[a-z_-]{2,16}(?:\.|$))[a-z]{2,}(?:[-_][a-z]+)*(?:\.[a-z]{1,8})?$", re.ASCII)
_REDACTED_MARKER_RE = re.compile(r"\[SECRET_REDACTED:([A-Za-z0-9_]+)\]")
_MARKER_RULE_MAP = {
    "private_key": "private_key_block",
    "url_password": "url_credentials",
    "jwt": "jwt_token",
}


def _looks_like_fs_path(trimmed, allow_root_mount):
    if re.match(r"^(?:\.\.?/|~/|[A-Za-z]:\\)", trimmed, flags=re.ASCII):
        return True
    if not trimmed.startswith("/"):
        return False
    if "+" in trimmed or "=" in trimmed:
        return False
    segments = [seg for seg in trimmed.split("/") if seg]
    if len(segments) < 2:
        return bool(allow_root_mount and _ROOT_MOUNT_RE.match(trimmed))
    first = segments[0]
    if re.search(r"[A-Z]", first) and re.search(r"[a-z]", first) and re.search(r"[0-9]", first):
        return False
    for seg in segments:
        if (
            len(seg) >= 12
            and re.search(r"[A-Z]", seg)
            and re.search(r"[a-z]", seg)
            and re.search(r"[0-9]", seg)
            and not re.match(r"^[A-Z][a-z][A-Za-z]*[0-9]{1,4}$", seg, flags=re.ASCII)
        ):
            return False
    return True


def _looks_like_placeholder_or_path(val, allow_root_mount=False):
    if not val:
        return True
    trimmed = val.strip(_PEM_WHITESPACE)
    if not trimmed:
        return True
    if _PLACEHOLDER_RE.match(trimmed):
        return True
    if _looks_like_fs_path(trimmed, allow_root_mount):
        return True
    if re.match(r"^\$[A-Za-z_][A-Za-z0-9_]*$", trimmed, flags=re.ASCII):
        return True
    if re.match(r"^\[[A-Z0-9_:-]+\]$", trimmed, flags=re.ASCII):
        return True
    return False


def _replace_url_creds(m):
    prefix, secret, suffix = m.group(1), m.group(2), m.group(3)
    if _looks_like_placeholder_or_path(secret, False):
        return None
    return f"{prefix}[SECRET_REDACTED:url_password]{suffix}"


_HWS_CHARS = r" \t\f\v\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff"
_HWS_CLASS = f"[{_HWS_CHARS}]"
_HWS_LEAD_RE = re.compile(rf"^{_HWS_CLASS}", re.ASCII)
_KV_AFTER_DELIM = rf"(?:{_HWS_CLASS}*\r?\n{_HWS_CLASS}+|{_HWS_CLASS}*)"
_CHILD_KEY_GUARD = rf"(?![A-Za-z0-9_.-]+{_HWS_CLASS}*:(?:{_HWS_CLASS}|\r|\n|$))"
_SECRET_KEY_UNION = r"api[_-]?key|secret[_-]?access[_-]?key|(?:access|auth|refresh|bearer)[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|passphrase|passwd|password|pass|pwd|token|secret"
_AUTH_PREFIX_RE = re.compile(
    rf"((?:Proxy-)?Authorization(?:\\{{0,4}}[\"'])?{_HWS_CLASS}*[:=]{_KV_AFTER_DELIM})",
    re.I | re.ASCII,
)
_AUTH_QUOTED_INNER_RE = re.compile(rf"^((?:Bearer|token|Basic){_HWS_CLASS}+)([^\r\n]+)$", re.I | re.ASCII)
_AUTH_SCHEME_AT_RE = re.compile(rf"(?:Bearer|token|Basic){_HWS_CLASS}+", re.I | re.ASCII)
_AUTH_BARE_AT_RE = re.compile(rf"[^\s\u2028\u2029'\"`<>\\}},;{_HWS_CHARS}]{{8,}}", re.ASCII)
_KV_PREFIX_RE = re.compile(
    rf"(?<![A-Za-z0-9_-])([_-]*)((?:[A-Za-z0-9]+[_-]+)*({_SECRET_KEY_UNION})(?:\\{{0,4}}[\"'])?{_HWS_CLASS}*[=:]{_KV_AFTER_DELIM})",
    re.I | re.ASCII,
)
_KV_COLON_AFTER_AT_RE = re.compile(rf"{_HWS_CLASS}*:", re.ASCII)
_KV_BARE_AT_RE = re.compile(rf"{_CHILD_KEY_GUARD}([^\s\u2028\u2029\"'`,;<>}}{{()[\]\\{_HWS_CHARS}]{{8,}})", re.ASCII)
_AMBIGUOUS_BARE_PREFIX_RE = re.compile(
    rf"^(?:token|pass|pwd|secret)(?:\\{{0,4}}[\"'])?{_HWS_CLASS}*[=:]{_KV_AFTER_DELIM}$",
    re.I | re.ASCII,
)
_YAML_SECRET_HEADER_RE = re.compile(
    rf"^([ \t]*)(-[ \t]+)?[\"']?(?:[A-Za-z0-9]+[_-]+)*({_SECRET_KEY_UNION}|(?:Proxy-)?Authorization)[\"']?{_HWS_CLASS}*:{_HWS_CLASS}*(?:([|>](?:[-+][1-9]?|[1-9][-+]?)?){_HWS_CLASS}*(?:#.*)?|(#.*)?)$",
    re.I | re.ASCII,
)
_HWS_SINGLE_RE = re.compile(rf"^{_HWS_CLASS}$", re.ASCII)
_YAML_PLAIN_INLINE_KEY_RE = re.compile(
    rf"^([ \t]*)(-[ \t]+)?([\"']?(?:[A-Za-z0-9]+[_-]+)*({_SECRET_KEY_UNION}|(?:Proxy-)?Authorization)[\"']?{_HWS_CLASS}*:{_HWS_CLASS}+)([^|>'\"" + r"\[{#\s][^\r\n]*)$",
    re.I | re.ASCII,
)


def _strip_yaml_inline_comment(raw_val):
    for p in range(1, len(raw_val)):
        if raw_val[p] == "#" and _HWS_SINGLE_RE.match(raw_val[p - 1]):
            return raw_val[:p].strip(_PEM_WHITESPACE)
    return raw_val.strip(_PEM_WHITESPACE)
_YAML_MAPPING_OR_SEQ_LINE_RE = re.compile(
    rf"^(?:-[ \t]+|[\"']?[A-Za-z0-9_.-]+[\"']?{_HWS_CLASS}*:(?:{_HWS_CLASS}|$)|[{{\[#])",
    re.ASCII,
)


_DQ_STOP_RE = re.compile(r'[\\"\r\n]')
_SQ_STOP_RE = re.compile(r"[\\'\r\n]")
_BS_RUN_RE = re.compile(r"\\+")


def _scan_quoted_value(src, pos, fail_until):
    n = len(src)
    if pos < 0 or pos >= n or (pos > 0 and src[pos - 1] == "\\"):
        return None
    k = 0
    while k <= 8 and pos + k < n and src[pos + k] == "\\":
        k += 1
    if k > 8 or pos + k >= n:
        return None
    q = src[pos + k]
    if q not in ('"', "'"):
        return None
    memo_key = (k, q)
    if fail_until.get(memo_key, -1) > pos:
        return None
    open_quote = src[pos:pos + k + 1]
    step = 2 * (k + 1)
    stop_re = _DQ_STOP_RE if q == '"' else _SQ_STOP_RE
    idx = pos + k + 1
    while idx < n:
        sm = stop_re.search(src, idx)
        if not sm:
            fail_until[memo_key] = n
            return None
        idx = sm.start()
        ch = src[idx]
        if ch in ("\r", "\n"):
            fail_until[memo_key] = idx
            return None
        if ch == "\\":
            bm = _BS_RUN_RE.match(src, idx)
            m = bm.end() if bm else idx + 1
            run = m - idx
            if m >= n or src[m] in ("\r", "\n"):
                fail_until[memo_key] = m
                return None
            if src[m] == q:
                if k == 0:
                    if run % 2 == 0:
                        return open_quote, src[pos + 1:m], m + 1
                    idx = m + 1
                    continue
                rem = run % step
                if rem == k:
                    return open_quote, src[pos + k + 1:m - k], m + 1
                if rem >= 2 * k:
                    idx = m + 1
                    continue
                fail_until[memo_key] = m
                return None
            idx = m + 1
            continue
        if k == 0:
            return q, src[pos + 1:idx], idx + 1
        fail_until[memo_key] = idx
        return None
    fail_until[memo_key] = n
    return None


def _apply_auth_header_rule(src):
    if "authorization" not in src.lower():
        return src, 0
    fail_until = {}
    parts = []
    last_emit = 0
    hits = 0
    pos_search = 0
    while True:
        m = _AUTH_PREFIX_RE.search(src, pos_search)
        if not m:
            break
        match_start = m.start()
        key_part = m.group(1)
        pos = m.end()
        replacement = None
        match_end = -1

        q_whole = _scan_quoted_value(src, pos, fail_until)
        if q_whole is not None:
            q_str, q_val, q_end = q_whole
            im = _AUTH_QUOTED_INNER_RE.match(q_val)
            if im and not _HWS_LEAD_RE.match(im.group(2)) and len(im.group(2)) >= 8 and not _looks_like_placeholder_or_path(im.group(2), False):
                replacement = f"{key_part}{q_str}{im.group(1)}[SECRET_REDACTED:auth_header]{q_str}"
                match_end = q_end
        if replacement is None:
            sm = _AUTH_SCHEME_AT_RE.match(src, pos)
            if sm:
                scheme = sm.group(0)
                after_scheme = sm.end()
                q_tok = _scan_quoted_value(src, after_scheme, fail_until)
                if q_tok is not None:
                    q_str, q_val, q_end = q_tok
                    if not _HWS_LEAD_RE.match(q_val) and len(q_val) >= 8 and not _looks_like_placeholder_or_path(q_val, False):
                        replacement = f"{key_part}{scheme}{q_str}[SECRET_REDACTED:auth_header]{q_str}"
                        match_end = q_end
                else:
                    bm = _AUTH_BARE_AT_RE.match(src, after_scheme)
                    if bm and not _looks_like_placeholder_or_path(bm.group(0), False):
                        replacement = f"{key_part}{scheme}[SECRET_REDACTED:auth_header]"
                        match_end = bm.end()
        if replacement is not None and replacement != src[match_start:match_end]:
            parts.append(src[last_emit:match_start])
            parts.append(replacement)
            last_emit = match_end
            pos_search = match_end
            hits += 1
        else:
            pos_search = pos if pos > match_start else match_start + 1
    if hits == 0:
        return src, 0
    parts.append(src[last_emit:])
    return "".join(parts), hits


def _apply_kv_secret_rule(src):
    fail_until = {}
    parts = []
    last_emit = 0
    hits = 0
    pos_search = 0
    n = len(src)
    while True:
        m = _KV_PREFIX_RE.search(src, pos_search)
        if not m:
            break
        match_start = m.start()
        lead = m.group(1)
        prefix = m.group(2)
        pos = m.end()
        replacement = None
        match_end = -1

        q_tok = _scan_quoted_value(src, pos, fail_until)
        if q_tok is not None:
            q_str, q_val, q_end = q_tok
            if not _KV_COLON_AFTER_AT_RE.match(src, q_end) and len(q_val) >= 6 and not _looks_like_placeholder_or_path(q_val, True):
                replacement = f"{lead}{prefix}{q_str}[SECRET_REDACTED:kv_secret]{q_str}"
                match_end = q_end
        else:
            bm = _KV_BARE_AT_RE.match(src, pos)
            if bm:
                secret = bm.group(1)
                cand_end = bm.end()
                next_ch = src[cand_end] if cand_end < n else ""
                is_code_expr = (
                    next_ch in ("(", "[")
                    or (bool(re.match(r"^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$", secret, flags=re.ASCII)) and not bool(re.search(r"\d", secret)))
                    or bool(re.match(r"^[a-z]+(?:_[a-z]+)+$", secret, flags=re.ASCII))
                    or (
                        bool(_AMBIGUOUS_BARE_PREFIX_RE.match(prefix))
                        and bool(re.match(r"^[A-Za-z_][A-Za-z0-9_-]*$", secret, flags=re.ASCII))
                        and not bool(re.search(r"\d", secret))
                    )
                )
                if not is_code_expr and not _looks_like_placeholder_or_path(secret, True):
                    replacement = f"{lead}{prefix}[SECRET_REDACTED:kv_secret]"
                    match_end = cand_end
        if replacement is not None and replacement != src[match_start:match_end]:
            parts.append(src[last_emit:match_start])
            parts.append(replacement)
            last_emit = match_end
            pos_search = match_end
            hits += 1
        else:
            pos_search = pos if pos > match_start else match_start + 1
    if hits == 0:
        return src, 0
    parts.append(src[last_emit:])
    return "".join(parts), hits


_SINGLE_LINE_REDACT_RULES = (
    ("private_key_header", re.compile(r"-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----", re.ASCII), lambda _m: "[SECRET_REDACTED:private_key_header]"),
    ("github_token", re.compile(r"\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b", re.ASCII), lambda _m: "[SECRET_REDACTED:github_token]"),
    ("gitlab_token", re.compile(r"\bglpat-[A-Za-z0-9_-]{20,}\b", re.ASCII), lambda _m: "[SECRET_REDACTED:gitlab_token]"),
    ("sk_api_key", re.compile(r"\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b", re.ASCII), lambda _m: "[SECRET_REDACTED:sk_api_key]"),
    ("aws_access_key", re.compile(r"\b(?:AKIA|ASIA)[0-9A-Z]{16}\b", re.ASCII), lambda _m: "[SECRET_REDACTED:aws_access_key]"),
    ("google_api_key", re.compile(r"\bAIza[0-9A-Za-z_-]{35}\b", re.ASCII), lambda _m: "[SECRET_REDACTED:google_api_key]"),
    ("slack_token", re.compile(r"\bxox[baprs]-[0-9A-Za-z-]{10,}\b", re.ASCII), lambda _m: "[SECRET_REDACTED:slack_token]"),
    ("telegram_bot_token", re.compile(r"\b\d{8,11}:AA[0-9A-Za-z_-]{33}\b", re.ASCII), lambda _m: "[SECRET_REDACTED:telegram_bot_token]"),
    ("jwt_token", re.compile(r"\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b", re.ASCII), lambda _m: "[SECRET_REDACTED:jwt]"),
    ("auth_header", None, _apply_auth_header_rule),
    ("url_credentials", re.compile(r"""((?:https?|postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?|amqp|ftp)://[^/\s:@]{1,64}:)([^/\s@]{6,})(@)""", re.I | re.ASCII), _replace_url_creds),
    ("kv_secret", None, _apply_kv_secret_rule),
)


def _mask_yaml_multiline_secrets(text):
    if "\n" not in text:
        return text, 0, []
    raw_lines = text.split("\n")
    n = len(raw_lines)
    crs = ["\r" if ln.endswith("\r") else "" for ln in raw_lines]
    lines = [ln[:-1] if crs[k] else ln for k, ln in enumerate(raw_lines)]
    count = 0
    rules = []
    i = 0
    while i < n:
        hm = _YAML_SECRET_HEADER_RE.match(lines[i])
        if hm:
            seq_base_ind = len(hm.group(1))
            key_ind = seq_base_ind + (len(hm.group(2)) if hm.group(2) else 0)
            is_auth = hm.group(3).lower().endswith("authorization")
            rid = "auth_header" if is_auth else "kv_secret"
            marker = f"[SECRET_REDACTED:{rid}]"
            block_ind = hm.group(4)
            if block_ind:
                j = i + 1
                redacted_any = False
                _dig_m = re.search(r"[1-9]", block_ind)
                scalar_ind = (key_ind + int(_dig_m.group(0))) if _dig_m else -1
                while j < n:
                    lj = lines[j]
                    tj = lj.strip(_PEM_WHITESPACE)
                    if not tj:
                        j += 1
                        continue
                    ind_m = re.match(r"^[ \t]*", lj)
                    ind_str = ind_m.group(0) if ind_m else ""
                    ind_len = len(ind_str)
                    if ind_len <= seq_base_ind:
                        break
                    if scalar_ind == -1:
                        if ind_len < key_ind or (ind_len == key_ind and _YAML_MAPPING_OR_SEQ_LINE_RE.match(tj)):
                            break
                        scalar_ind = ind_len
                    elif ind_len < scalar_ind:
                        break
                    if not _looks_like_placeholder_or_path(tj, not is_auth):
                        lines[j] = f"{ind_str}{marker}"
                        redacted_any = True
                    j += 1
                if redacted_any:
                    count += 1
                    if rid not in rules:
                        rules.append(rid)
                i = j
                continue
            first_idx = i + 1
            while first_idx < n and not lines[first_idx].strip(_PEM_WHITESPACE):
                first_idx += 1
            if first_idx < n:
                l1 = lines[first_idx]
                t1 = l1.strip(_PEM_WHITESPACE)
                ind1_m = re.match(r"^[ \t]*", l1)
                ind1 = ind1_m.group(0) if ind1_m else ""
                if t1 and len(ind1) > key_ind and not _YAML_MAPPING_OR_SEQ_LINE_RE.match(t1):
                    j = first_idx + 1
                    redacted_cont = False
                    had_leading_blank = first_idx > i + 1
                    while j < n:
                        lj = lines[j]
                        tj = lj.strip(_PEM_WHITESPACE)
                        if not tj:
                            j += 1
                            continue
                        indj_m = re.match(r"^[ \t]*", lj)
                        indj = indj_m.group(0) if indj_m else ""
                        if len(indj) <= key_ind or _YAML_MAPPING_OR_SEQ_LINE_RE.match(tj):
                            break
                        if not _looks_like_placeholder_or_path(tj, not is_auth):
                            lines[j] = f"{indj}{marker}"
                            redacted_cont = True
                        j += 1
                    if redacted_cont or had_leading_blank:
                        counted_here = False
                        if (had_leading_blank or len(t1) < 8) and not _looks_like_placeholder_or_path(t1, not is_auth):
                            lines[first_idx] = f"{ind1}{marker}"
                            count += 1
                            counted_here = True
                        if redacted_cont or counted_here:
                            if rid not in rules:
                                rules.append(rid)
                            i = j
                            continue
            i += 1
            continue
        im = _YAML_PLAIN_INLINE_KEY_RE.match(lines[i])
        if im and i + 1 < n:
            seq_base_ind = len(im.group(1))
            key_ind = seq_base_ind + (len(im.group(2)) if im.group(2) else 0)
            is_auth = im.group(4).lower().endswith("authorization")
            rid = "auth_header" if is_auth else "kv_secret"
            marker = f"[SECRET_REDACTED:{rid}]"
            first_val = _strip_yaml_inline_comment(im.group(5))
            first_cont = i + 1
            while first_cont < n and not lines[first_cont].strip(_PEM_WHITESPACE):
                first_cont += 1
            if first_val and first_cont < n:
                l1 = lines[first_cont]
                t1 = l1.strip(_PEM_WHITESPACE)
                ind1_m = re.match(r"^[ \t]*", l1)
                ind1 = ind1_m.group(0) if ind1_m else ""
                if t1 and len(ind1) > key_ind and not _YAML_MAPPING_OR_SEQ_LINE_RE.match(t1):
                    j = first_cont
                    redacted_cont = False
                    while j < n:
                        lj = lines[j]
                        tj = lj.strip(_PEM_WHITESPACE)
                        if not tj:
                            j += 1
                            continue
                        indj_m = re.match(r"^[ \t]*", lj)
                        indj = indj_m.group(0) if indj_m else ""
                        if len(indj) <= key_ind or _YAML_MAPPING_OR_SEQ_LINE_RE.match(tj):
                            break
                        if not _looks_like_placeholder_or_path(tj, not is_auth):
                            lines[j] = f"{indj}{marker}"
                            redacted_cont = True
                        j += 1
                    if redacted_cont:
                        if not _looks_like_placeholder_or_path(first_val, not is_auth):
                            auth_sch = re.match(r"^((?:Bearer|token|Basic)\s+)", first_val, re.I) if is_auth else None
                            sch_txt = auth_sch.group(1) if auth_sch else ""
                            lines[i] = f"{im.group(1)}{im.group(2) or ''}{im.group(3)}{sch_txt}{marker}"
                            count += 1
                        if rid not in rules:
                            rules.append(rid)
                        i = j
                        continue
        i += 1
    if count == 0 and not rules and all(lines[k] + crs[k] == raw_lines[k] for k in range(n)):
        return text, 0, []
    return "\n".join(lines[k] + crs[k] for k in range(n)), count, rules


def _redact_single_line_secrets(out):
    out, ym_count, ym_rules = _mask_yaml_multiline_secrets(out)
    count = ym_count
    rules = list(ym_rules)
    for rule_id, rx, repl_fn in _SINGLE_LINE_REDACT_RULES:
        if rx is None:
            out, hit_this = repl_fn(out)
            if hit_this > 0:
                count += hit_this
                if rule_id not in rules:
                    rules.append(rule_id)
            continue
        hit_this = 0

        def _sub(m, _fn=repl_fn):
            nonlocal hit_this
            replaced = _fn(m)
            if replaced is None or replaced == m.group(0):
                return m.group(0)
            hit_this += 1
            return replaced

        out = rx.sub(_sub, out)
        if hit_this > 0:
            count += hit_this
            if rule_id not in rules:
                rules.append(rule_id)
    return out, count, rules


def redact_secrets_text(raw):
    """在完整源文本上执行多行私钥块与单行凭据脱敏（先于截取摘要与高亮，对齐 lib/security.mjs）。"""
    s = "" if raw is None else str(raw)
    if not s or not _redact_secrets_enabled():
        return s, 0, []
    out, pk_count = _mask_private_key_blocks_with_count(s)
    count = 0
    rules = []
    if pk_count > 0:
        count += pk_count
        rules.append("private_key_block")
    out, sl_count, sl_rules = _redact_single_line_secrets(out)
    count += sl_count
    for rid in sl_rules:
        if rid not in rules:
            rules.append(rid)
    return out, count, rules


def _count_redacted_markers(*texts):
    count = 0
    rules = []
    for txt in texts:
        if not txt:
            continue
        for m in _REDACTED_MARKER_RE.finditer(txt):
            count += 1
            rid = _MARKER_RULE_MAP.get(m.group(1), m.group(1))
            if rid not in rules:
                rules.append(rid)
    return count, rules


_LITERAL_REDACT_SENTINEL_RE = re.compile(r"\x00LIT_REDACT:([A-Za-z0-9_]+)\x00")


def _extract_redacted_title(path_str, raw_doc, truncated=False):
    return _title_and_body(path_str, raw_doc, truncated)[0]


def _title_and_body(path_str, raw_doc, truncated=False):
    """Enforce pipeline order `Redact Full Document -> Extract Title` while preserving literal markers."""
    if not raw_doc:
        return redact_secrets_text(os.path.basename(path_str)), raw_doc, False
    if not _redact_secrets_enabled():
        return (extract_title(path_str, raw_doc, truncated=truncated), 0, []), raw_doc, False
    work = raw_doc
    had_lit = False
    if "[SECRET_REDACTED:" in work:
        work = _REDACTED_MARKER_RE.sub(lambda m: f"\x00LIT_REDACT:{m.group(1)}\x00", work)
        had_lit = True
    pre_title = extract_title(path_str, work, truncated=False)
    red_doc, doc_cnt, doc_rules = redact_secrets_text(work)
    post_title = extract_title(path_str, red_doc, truncated=False)
    cand_title, fn_cnt, fn_rules = redact_secrets_text(post_title)
    t_cnt, t_rules = _count_redacted_markers(cand_title)
    for rid in fn_rules:
        if rid not in t_rules:
            t_rules.append(rid)
    if doc_cnt > 0 and pre_title != post_title and t_cnt == 0 and fn_cnt == 0:
        t_cnt = 1
        for rid in doc_rules:
            if rid not in t_rules:
                t_rules.append(rid)
    if had_lit:
        cand_title = _LITERAL_REDACT_SENTINEL_RE.sub(r"[SECRET_REDACTED:\1]", cand_title)
    return (cand_title, max(t_cnt, fn_cnt), t_rules), red_doc, had_lit


def _render_hit(path, raw, tokens, truncated=False):
    title, body, literal = _title_and_body(path, raw, truncated)
    return title, _snippet_from_redacted(body, tokens, 120, True, literal)


def make_snippet(raw, tokens, width=120, return_meta=False):
    """先在完整原文上完成密钥脱敏，再折行、截取命中词附近片段并在非脱敏区加【】高亮。"""
    if not raw:
        return ("", 0, []) if return_meta else ""
    had_lit_markers = False
    if return_meta and _redact_secrets_enabled() and "[SECRET_REDACTED:" in raw:
        raw = _REDACTED_MARKER_RE.sub(lambda m: f"\x00LIT_REDACT:{m.group(1)}\x00", raw)
        had_lit_markers = True
    raw, _, _ = redact_secrets_text(raw)
    return _snippet_from_redacted(raw, tokens, width, return_meta, had_lit_markers)


def _snippet_from_redacted(raw, tokens, width, return_meta, had_lit_markers):
    if not raw:
        return ("", 0, []) if return_meta else ""
    text = re.sub(r'[\r\n]+', ' ', raw)
    marker_spans = sorted(
        (m.start(), m.end())
        for r_pat in (_REDACTED_MARKER_RE, _LITERAL_REDACT_SENTINEL_RE)
        for m in r_pat.finditer(text)
    )
    marker_starts = [ms for ms, _ in marker_spans]

    def _overlaps_marker(a, b):
        if not marker_spans or a >= b:
            return False
        idx = bisect.bisect_right(marker_starts, b - 1) - 1
        return idx >= 0 and marker_spans[idx][1] > a

    def _snap_marker_boundary(offset, pick_start=False):
        if not marker_spans:
            return offset
        idx = bisect.bisect_right(marker_starts, offset - 1) - 1
        if idx >= 0:
            ms, me = marker_spans[idx]
            if ms < offset < me:
                return ms if pick_start else me
        return offset

    low = text.lower()
    pos = -1
    hit_tok = ""
    for t in tokens:
        if not t:
            continue
        tl = t.lower()
        search_from = 0
        while True:
            i = low.find(tl, search_from)
            if i < 0:
                break
            if not _overlaps_marker(i, i + len(tl)):
                if pos < 0 or i < pos:
                    pos, hit_tok = i, t
                break
            search_from = i + 1
    if pos < 0:
        end0 = _snap_marker_boundary(min(len(text), width), pick_start=False)
        out_snip = text[:end0].strip()
    else:
        start = _snap_marker_boundary(max(0, pos - width // 3), pick_start=True)
        end = _snap_marker_boundary(min(len(text), pos + len(hit_tok) + width), pick_start=False)
        seg = text[start:end]
        # 仅在脱敏占位符之外的文本片段高亮命中 token，避免破坏 [SECRET_REDACTED:...] 标记
        protect_re = re.compile(r"(\[SECRET_REDACTED:[A-Za-z0-9_]+\]|\x00LIT_REDACT:[A-Za-z0-9_]+\x00)")
        parts = protect_re.split(seg)
        rebuilt = []
        for idx, chunk in enumerate(parts):
            if idx % 2 == 1:
                rebuilt.append(chunk)
                continue
            c = chunk
            for t in tokens:
                if not t:
                    continue
                c = re.sub(re.escape(t), lambda m: "【" + m.group(0) + "】", c, count=1, flags=re.IGNORECASE)
            rebuilt.append(c)
        seg = "".join(rebuilt)
        out_snip = ("..." if start > 0 else "") + seg.strip() + ("..." if end < len(text) else "")

    if not return_meta:
        return out_snip
    snip_cnt, snip_rules = _count_redacted_markers(out_snip)
    if had_lit_markers:
        out_snip = _LITERAL_REDACT_SENTINEL_RE.sub(r"[SECRET_REDACTED:\1]", out_snip)
    return out_snip, snip_cnt, snip_rules


def _perf_search_context(raw_query, hits, repo, kind):
    """性能事件的上下文只记长度与聚合维度；原始查询/仓过滤文本可能含私有标识，仅在显式设
    GITEA_AUDIT_INCLUDE_QUERY=1（与 Node 审计日志同一开关）时才记录截断原文。"""
    ctx = {"query_len": len(raw_query), "hits": hits, "repo_filtered": bool(repo), "kind": kind or ""}
    if os.environ.get("GITEA_AUDIT_INCLUDE_QUERY", "").strip().lower() in ("1", "true", "on", "yes"):
        ctx["query"] = raw_query[:64]
        ctx["repo"] = repo or ""
    return ctx


def get_repos_metadata(mirror_root, repo_ids=None):
    """用单次只读 SQLite 查询批量返回仓库默认分支、HEAD 短 SHA、索引时间与文档数（零 git 子进程）。"""
    db_path = get_db_path(mirror_root, create_dir=False)
    if not os.path.exists(db_path):
        return {"index_exists": False, "repos": {}}
    out = {}
    try:
        with contextlib.closing(_connect_readonly_db(db_path)) as conn:
            conn.execute("PRAGMA busy_timeout=2000;")
            for repo, ref, head_commit, updated_at in conn.execute(
                "SELECT repo, ref, head_commit, updated_at FROM repo_heads"
            ):
                out[repo] = {
                    "default_branch": ref,
                    "head_sha": (head_commit or "")[:12],
                    "last_indexed_at": int(updated_at) if updated_at else None,
                    "doc_count": 0,
                }
            for repo, cnt in conn.execute(
                "SELECT repo, COUNT(*) FROM doc_rowid GROUP BY repo"
            ):
                slot = out.setdefault(repo, {
                    "default_branch": None,
                    "head_sha": None,
                    "last_indexed_at": None,
                    "doc_count": 0,
                })
                slot["doc_count"] = int(cnt)
    except sqlite3.Error:
        return {"index_exists": True, "repos": {}}
    if repo_ids is not None:
        allow = set(repo_ids)
        out = {k: v for k, v in out.items() if k in allow}
    return {"index_exists": True, "repos": out}


def search_fts(mirror_root, query, repo=None, limit=20, kind=None, owners=None, *, select_ranks=None):
    """owners：当前宿主有效的 owner 集合。共享 mirror_root 的索引可能含其它 owner 的行，
    传入后查询必须与该集合取交集（与可选 repo 过滤叠加）；None 保持旧行为（不限 owner，仅供直接库调用）。"""
    db_path = get_db_path(mirror_root, create_dir=False)
    if not os.path.exists(db_path):
        return {"total": 0, "results": [], "error": "INDEX_NOT_BUILT: 索引尚未建立，请先执行 indexer.py 进行索引。"}

    # 缺 jieba 且 query 含 CJK 时必须显式返回 DEPENDENCY_MISSING 错误：
    # 索引库里的中文已按 jieba 分词后以空格分隔存储，若检索端缺 jieba，pretokenize() 原样返回整串中文，
    # FTS5 MATCH 会因分词粒度不一致而恒得 total=0 / results=[]，导致 MCP 把“缺依赖”伪装成“真实 0 命中”。
    # 纯 ASCII 查询不依赖 jieba 切词，保持原样检索。
    raw_query = (query or "").strip()
    if _has_cjk(raw_query) and _get_jieba() is None:
        return {
            "error": "DEPENDENCY_MISSING: 文档检索需要 jieba 中文分词库，当前 Python 环境未安装（pip install jieba 或 apt install python3-jieba）"
        }

    try:
        with contextlib.closing(_connect_readonly_db(db_path)) as conn:
            # 2026-10-21 / 2.0.4 SA-03：必须在任何 SQL/PRAGMA 读取（含 _require_current_index）之前
            # 设置 busy_timeout=2000，避免并发写入窗口立即抛 database is locked 并泄漏连接句柄。
            conn.execute("PRAGMA busy_timeout=2000;")
            _require_current_index(conn)
            conn.execute("BEGIN")  # Rank and hydrate snippets from the same read snapshot.
            cursor = conn.cursor()

            # 清洗/规范化 query 为 FTS5 合法表达式
            strict_parts, qtok = _build_fts_query_parts(raw_query)
            cols = {r[1] for r in cursor.execute("PRAGMA table_info(docs_fts)")}
            has_kind = "kind" in cols
            has_mtime = "mtime" in cols
            has_body_raw = "body_raw" in cols

            fetch_n = max(limit * 4, limit + 20)
            if fetch_n > 500:
                fetch_n = 500
            sel_snip = ("docs_fts.rowid" if has_body_raw
                        else "snippet(docs_fts, 4, '【', '】', '...', 32)")
            sel_kind = "docs_fts.kind AS kind" if has_kind else "NULL AS kind"
            sel_mtime = "docs_fts.mtime AS mtime" if has_mtime else "NULL AS mtime"
            sql = """
                SELECT
                    docs_fts.repo, docs_fts.ref, docs_fts.path, docs_fts.title,
                    %s AS snip,
                    bm25(docs_fts, 0, 0, 2, 5, 1) AS rank,
                    fb.blob_sha AS blob_sha,
                    %s,
                    %s,
                    CASE WHEN docs_fts.path LIKE 'backup/%%' THEN 1 ELSE 0 END AS is_backup,
                    docs_fts.rowid AS doc_id
                FROM docs_fts
                LEFT JOIN file_blobs fb
                  ON fb.repo = docs_fts.repo
                 AND fb.ref = docs_fts.ref
                 AND fb.path = docs_fts.path
            """ % (sel_snip, sel_kind, sel_mtime)
            match_scope = " WHERE docs_fts MATCH ?"
            params = [' AND '.join(strict_parts)]
            owner_scope = None
            if owners is not None:
                if isinstance(owners, str):
                    owners = [o.strip() for o in owners.split(",") if o.strip()]
                owner_scope = sorted({str(o) for o in owners if str(o)})
                if not owner_scope:
                    match_scope += " AND 0"
                else:
                    # 2.0.3 审计 #1：共享索引库不得返回已移出本宿主 owner 范围的行（owner 前缀精确比较，避免 LIKE 通配）。
                    clauses = []
                    for o in owner_scope:
                        clauses.append("substr(docs_fts.repo, 1, %d) = ?" % (len(o) + 1))
                        params.append(o + "/")
                    match_scope += " AND (%s)" % " OR ".join(clauses)
            if repo:
                repo_pats = [_normalize_repo_pattern(p) for p in str(repo).split(",") if _normalize_repo_pattern(p)]
                if repo_pats:
                    known = [r[0] for r in cursor.execute("SELECT DISTINCT repo FROM doc_rowid")]
                    if owner_scope is not None:
                        known = [r for r in known if r.partition("/")[0] in owner_scope]
                    matched = sorted(r for r in known if _match_repo_any(r, repo_pats))
                    if matched:
                        match_scope += " AND docs_fts.repo IN (%s)" % ",".join("?" * len(matched))
                        params.extend(matched)
                    else:
                        match_scope += " AND 0"
            if kind:
                kinds = [k.strip() for k in str(kind).split(',') if k.strip()]
                if kinds and has_kind:
                    match_scope += " AND docs_fts.kind IN (%s)" % ','.join('?' * len(kinds))
                    params.extend(kinds)

            sql += match_scope
            if has_mtime:
                sql += " ORDER BY is_backup ASC, rank ASC, mtime DESC LIMIT ?"
            else:
                sql += " ORDER BY is_backup ASC, rank ASC LIMIT ?"
            params.append(fetch_n)

            with IoTracker("fts_search") as tracker:
                used_or_fallback = False
                or_window_saturated = False
                try:
                    cursor.execute(sql, params)
                    rows = cursor.fetchall()
                except sqlite3.OperationalError as exc:
                    err_low = str(exc).lower()
                    if ("locked" in err_low) or ("busy" in err_low) or not (
                        "fts5: syntax error" in err_low
                        or "unterminated string" in err_low
                        or "malformed match" in err_low
                        or "unknown special query" in err_low
                    ):
                        return {"total": 0, "results": [], "error": f"FTS_QUERY_ERROR: FTS 查询错误: {exc}"}
                    # 如果 MATCH 语法由于特殊符号解析失败，降级为对原始查询词加引号字面匹配
                    escaped = '"' + raw_query.replace('"', '""') + '"'
                    params[0] = escaped
                    try:
                        cursor.execute(sql, params)
                        rows = cursor.fetchall()
                    except Exception as e:
                        return {"total": 0, "results": [], "error": f"FTS_QUERY_ERROR: FTS 查询错误: {e}"}

                # 2.0.4 C1 + GS204-#6：严格 AND 返回 0 命中且有效词项 >= 3 时，自动走有界 OR 回退；
                # 直接在同一只读快照内按 FTS5 真实词项/前缀语义统计每个候选命中的不同核心词数（杜绝原文子串误计），
                # 且保留 OperationalError 的 FTS_QUERY_ERROR 报错契约。
                if not rows:
                    or_expr, or_parts, core_tokens = _extract_fts_or_parts(raw_query)
                    if or_expr and len(or_parts) >= 3:
                        or_params = list(params)
                        or_params[0] = or_expr
                        or_limit = min(max(fetch_n * 2, 60), 500)
                        or_params[-1] = or_limit
                        try:
                            cursor.execute(sql, or_params)
                            cand_rows = cursor.fetchall()
                        except sqlite3.OperationalError as exc:
                            return {"total": 0, "results": [], "error": f"FTS_QUERY_ERROR: FTS 查询错误: {exc}"}
                        if cand_rows:
                            cand_ids = [int(crow[10]) for crow in cand_rows]
                            id_placeholders = ",".join("?" * len(cand_ids))
                            term_sql = f"SELECT rowid FROM docs_fts WHERE docs_fts MATCH ? AND rowid IN ({id_placeholders})"
                            hit_counts = {}
                            try:
                                for part_expr in or_parts:
                                    for (matched_id,) in cursor.execute(term_sql, [part_expr, *cand_ids]):
                                        hit_counts[int(matched_id)] = hit_counts.get(int(matched_id), 0) + 1
                            except sqlite3.OperationalError as exc:
                                return {"total": 0, "results": [], "error": f"FTS_QUERY_ERROR: FTS 查询错误: {exc}"}
                            scored_rows = []
                            for crow in cand_rows:
                                c_bkp = crow[9]
                                c_rank = crow[5]
                                c_mtime = crow[8]
                                c_doc_id = int(crow[10])
                                hit_cnt = hit_counts.get(c_doc_id, 0)
                                if hit_cnt >= 2:
                                    scored_rows.append((-hit_cnt, c_bkp, c_rank, -(c_mtime or 0), crow))
                            if scored_rows:
                                scored_rows.sort(key=lambda item: item[:4])
                                rows = [item[4] for item in scored_rows[:fetch_n]]
                                qtok = core_tokens
                                used_or_fallback = True
                                or_window_saturated = len(cand_rows) >= or_limit

                results = []
                candidates = []
                seen_blobs = set()
                has_more_seen = False
                q_tokens = [t for t in qtok if t]
                for row in rows:
                    r, _, p, _, _, _, blob_sha, *_ = row
                    if _sensitive_paths_enabled() and p and is_sensitive_path(p):
                        continue
                    # 内容级去重只在同一仓内折叠副本；相同 blob 出现在不同仓时仍须保留仓身份。
                    if blob_sha:
                        blob_key = (r, blob_sha)
                        if blob_key in seen_blobs:
                            continue
                        seen_blobs.add(blob_key)
                    if len(candidates) >= limit:
                        # 只需在既有 candidate window 内确认存在下一条唯一结果；不改变 legacy total/page。
                        has_more_seen = True
                        break
                    candidates.append(row)

                # Keep the original ranks for fusion and the same SQLite snapshot for hydration.
                selected = None
                if select_ranks and candidates and has_body_raw:
                    identities = [dict(repo=row[0], ref=row[1], path=row[2], is_backup=bool(row[9]))
                                  for row in candidates]
                    start_wait = time.perf_counter()
                    selected = select_ranks(identities)
                    tracker.t0 += time.perf_counter() - start_wait  # exclude vector wait from lexical time
                for pos, row in enumerate(candidates, 1):
                    r, ref, p, title, snip, rank, blob_sha, kind_v, mtime_v, is_backup, _doc_id = row
                    if selected is not None and pos not in selected:
                        results.append(identities[pos - 1])
                        continue
                    raw_title_before = title or ""
                    safe_title = raw_title_before
                    title_red_cnt = 0
                    title_red_rules = []
                    snip_red_cnt = 0
                    snip_red_rules = []
                    if has_body_raw:
                        raw_row = cursor.execute("SELECT body_raw FROM docs_fts WHERE rowid=?", (snip,)).fetchone()
                        snip = raw_row[0] if raw_row else None
                    if has_body_raw and snip is not None:
                        explicit_trunc = snip.startswith(_TRUNCATED_BODY_PREFIX)
                        clean_snip = snip[len(_TRUNCATED_BODY_PREFIX):] if explicit_trunc else snip
                        verified_complete = (not explicit_trunc) and _body_matches_blob_oid(clean_snip, blob_sha)
                        if _redact_secrets_enabled() and not verified_complete:
                            # Blob exceeded MAX_FILE_BYTES at index time (\x00TRUNC\x00) or legacy/decoded row
                            # cannot be cryptographically verified against its recorded Git blob OID:
                            # load complete blob so credentials crossing truncation boundaries are redacted on
                            # full source before title/snippet extraction, or fail closed on both fields.
                            full_blob = _load_legacy_blob_for_snippet(mirror_root, r, ref, p, blob_sha)
                            if full_blob is not None:
                                title_meta, snippet_meta = _render_hit(p, full_blob, q_tokens)
                                safe_title, title_red_cnt, title_red_rules = title_meta
                                rendered_snippet, snip_red_cnt, snip_red_rules = snippet_meta
                            else:
                                safe_title, title_red_cnt, title_red_rules = redact_secrets_text(os.path.basename(p))
                                rendered_snippet = "[SNIPPET_OMITTED:unverified_truncated_blob]"
                        else:
                            title_meta, snippet_meta = _render_hit(p, clean_snip, q_tokens, explicit_trunc)
                            safe_title, title_red_cnt, title_red_rules = title_meta
                            rendered_snippet, snip_red_cnt, snip_red_rules = snippet_meta
                    elif not _redact_secrets_enabled():
                        safe_title = raw_title_before
                        rendered_snippet = re.sub(r'[\r\n]+', ' ', snip or "").strip() if not has_body_raw else ""
                    else:
                        # 审计 #5：旧版 FTS 库无 body_raw 列时，SQLite snippet() 缺少多行私钥与完整上下文；
                        # 尝试从本地裸镜像读取完整文件并按全文脱敏后提取标题与摘要，若无法验证则 fail-closed 省略摘要并回退安全文件名标题。
                        legacy_raw = _load_legacy_blob_for_snippet(mirror_root, r, ref, p, blob_sha)
                        if legacy_raw is not None:
                            title_meta, snippet_meta = _render_hit(p, legacy_raw, q_tokens)
                            safe_title, title_red_cnt, title_red_rules = title_meta
                            rendered_snippet, snip_red_cnt, snip_red_rules = snippet_meta
                        else:
                            safe_title, title_red_cnt, title_red_rules = redact_secrets_text(os.path.basename(p))
                            rendered_snippet = "[SNIPPET_OMITTED:legacy_index_unverified]"
                    red_cnt = 0
                    red_rules = []
                    if _redact_secrets_enabled():
                        if title_red_cnt > 0:
                            red_cnt += title_red_cnt
                            for rid in title_red_rules:
                                if rid not in red_rules:
                                    red_rules.append(rid)
                        if snip_red_cnt > 0:
                            red_cnt += snip_red_cnt
                            for rid in snip_red_rules:
                                if rid not in red_rules:
                                    red_rules.append(rid)
                    rec_item = {
                        "repo": r,
                        "ref": ref,
                        "path": p,
                        "title": safe_title,
                        "snippet": rendered_snippet,
                        "score": round(rank, 4),
                        "kind": kind_v,
                        "is_backup": bool(is_backup),
                    }
                    if red_cnt > 0:
                        rec_item["redacted_count"] = red_cnt
                        rec_item["redacted_rules"] = red_rules
                    results.append(rec_item)

                term_diagnostic = {}
                if not results and not has_more_seen and len(strict_parts) == 2:
                    # Reuse the strict predicates, sensitive-path filter, and snapshot, without ranking or retrieving documents.
                    # Bound sensitive-path scanning to keep diagnostic overhead O(1) on large protected indexes.
                    # Positions identify terms without copying potentially sensitive query text to output.
                    diag_scan_limit = 256
                    sens_on = _sensitive_paths_enabled()
                    term_sql = (
                        f"SELECT docs_fts.path FROM docs_fts{match_scope} LIMIT {diag_scan_limit + 1}"
                        if sens_on
                        else f"SELECT 1 FROM docs_fts{match_scope} LIMIT 1"
                    )

                    def _term_status(term):
                        cursor.execute(term_sql, [term, *params[1:-1]])
                        if not sens_on:
                            return "present" if cursor.fetchone() is not None else "missing"
                        scanned = 0
                        while True:
                            batch = cursor.fetchmany(64)
                            if not batch:
                                return "missing"
                            for (cand_path,) in batch:
                                scanned += 1
                                if scanned > diag_scan_limit:
                                    return "undetermined"
                                if not (cand_path and is_sensitive_path(cand_path)):
                                    return "present"

                    term_statuses = [_term_status(term) for term in strict_parts]
                    if "undetermined" not in term_statuses:
                        term_diagnostic["missing_term_positions"] = [
                            position
                            for position, status in enumerate(term_statuses, start=1)
                            if status == "missing"
                        ]

                if not results and not has_more_seen and kind and has_kind:
                    # A kind filter with no hits: report the requested kinds that have no documents at all
                    # within the host's owner scope (ignoring query and repo), so callers stop rewording a
                    # query that cannot match. Runs only on this zero-hit path; at most one scan across kinds.
                    req_kinds = list(dict.fromkeys(k.strip() for k in str(kind).split(",") if k.strip()))
                    if req_kinds:
                        kind_params = []
                        scope_clause = ""
                        if owner_scope is not None:
                            if not owner_scope:
                                scope_clause = " AND 0"
                            else:
                                scope_clause = " AND (%s)" % " OR ".join(
                                    "substr(docs_fts.repo, 1, %d) = ?" % (len(o) + 1) for o in owner_scope
                                )
                                kind_params = [o + "/" for o in owner_scope]
                        if owner_scope is not None and not owner_scope:
                            unindexed = req_kinds
                        elif cursor.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='doc_kind'").fetchone():
                            marks = ",".join("?" * len(req_kinds))
                            present = {row[0] for row in cursor.execute(
                                f"SELECT DISTINCT kind FROM doc_kind AS docs_fts WHERE kind IN ({marks}){scope_clause}",
                                [*req_kinds, *kind_params],
                            )}
                            unindexed = [k for k in req_kinds if k not in present]
                        elif len(req_kinds) == 1:
                            kind_sql = f"SELECT 1 FROM docs_fts WHERE docs_fts.kind = ?{scope_clause} LIMIT 1"
                            unindexed = (
                                req_kinds
                                if cursor.execute(kind_sql, [req_kinds[0], *kind_params]).fetchone() is None
                                else []
                            )
                        else:
                            placeholders = ",".join("?" * len(req_kinds))
                            kind_sql = (
                                f"SELECT DISTINCT docs_fts.kind FROM docs_fts "
                                f"WHERE docs_fts.kind IN ({placeholders}){scope_clause}"
                            )
                            present = {
                                row[0]
                                for row in cursor.execute(kind_sql, [*req_kinds, *kind_params]).fetchall()
                            }
                            unindexed = [k for k in req_kinds if k not in present]
                        if unindexed:
                            term_diagnostic["unindexed_kinds"] = unindexed
    except RuntimeError as exc:
        return {"total": 0, "results": [], "error": str(exc)}
    except sqlite3.Error as exc:
        return {"total": 0, "results": [], "error": f"FTS_QUERY_ERROR: FTS 查询错误: {exc}"}
    judgment = evaluate_perf_budget(
        "fts_search",
        tracker.metrics,
        _perf_search_context(raw_query, len(results), repo, kind),
    )
    record_perf_event(mirror_root, judgment)
    candidate_window_saturated = len(rows) >= fetch_n or or_window_saturated
    if has_more_seen:
        total_relation, has_more = "gt", True
    elif candidate_window_saturated:
        total_relation, has_more = "gte", None
    else:
        total_relation, has_more = "eq", False
    return {
        "total": len(results),
        "returned": len(results),
        "has_more": has_more,
        "total_relation": total_relation,
        "match_mode": "partial_or_fallback" if used_or_fallback else "all_terms_and",
        "results": results,
        **term_diagnostic,
        "perf": {
            "status": judgment["status"],
            "elapsed_ms": tracker.metrics.get("elapsed_ms", 0.0),
            "rchar": tracker.metrics.get("rchar", 0),
            "read_bytes": tracker.metrics.get("read_bytes", 0),
        },
    }


def get_stats(mirror_root):
    db_path = get_db_path(mirror_root, create_dir=False)
    if not os.path.exists(db_path):
        return "索引库不存在。"
    try:
        with contextlib.closing(_connect_readonly_db(db_path)) as conn:
            conn.execute("PRAGMA busy_timeout=2000;")
            cur = conn.cursor()
            cur.execute("SELECT COUNT(*) FROM file_blobs;")
            cnt_files = cur.fetchone()[0]
            cur.execute("SELECT COUNT(DISTINCT repo) FROM file_blobs;")
            cnt_repos = cur.fetchone()[0]
        db_size = os.path.getsize(db_path) / (1024 * 1024)
    except (sqlite3.Error, OSError) as exc:
        if _is_sqlite_locked_error(exc):
            return f"FTS_DB_BUSY: 索引库当前被占用/锁住，请稍后重试 ({exc})"
        return f"FTS_QUERY_ERROR: 索引库状态读取异常: {exc}"
    return f"索引库状态: 共索引 {cnt_repos} 个仓库, {cnt_files} 篇文档 | 库文件大小: {db_size:.2f} MB"


def _percentile(sorted_vals, pct):
    if not sorted_vals:
        return 0.0
    idx = min(len(sorted_vals) - 1, max(0, int(round((pct / 100.0) * (len(sorted_vals) - 1)))))
    return sorted_vals[idx]


def get_perf_stats(mirror_root, limit=100, as_json=False):
    log_path = get_perf_log_path(mirror_root, create_dir=False)
    events = []
    if os.path.exists(log_path):
        try:
            with open(log_path, "r", encoding="utf-8", errors="replace") as f:
                for line in f.readlines()[-limit:]:
                    line = line.strip()
                    if not line:
                        continue
                    try:
                        events.append(json.loads(line))
                    except Exception:
                        pass
        except Exception:
            pass
    counts = {"OK": 0, "WARN": 0, "CRITICAL": 0}
    by_op = {}
    anomalies = []
    for ev in events:
        st = ev.get("status", "OK")
        counts[st] = counts.get(st, 0) + 1
        op = ev.get("op", "unknown")
        m = ev.get("metrics", {})
        slot = by_op.setdefault(op, {"elapsed_ms": [], "rchar": [], "read_bytes": [], "write_bytes": []})
        slot["elapsed_ms"].append(float(m.get("elapsed_ms", 0.0)))
        slot["rchar"].append(int(m.get("rchar", 0)))
        slot["read_bytes"].append(int(m.get("read_bytes", 0)))
        slot["write_bytes"].append(int(m.get("write_bytes", 0)))
        if st in ("WARN", "CRITICAL"):
            anomalies.append(ev)

    summary_ops = {}
    for op, vals in by_op.items():
        el = sorted(vals["elapsed_ms"])
        rc = sorted(vals["rchar"])
        rb = sorted(vals["read_bytes"])
        wb = sorted(vals["write_bytes"])
        summary_ops[op] = {
            "count": len(el),
            "p50_ms": round(_percentile(el, 50), 2),
            "p95_ms": round(_percentile(el, 95), 2),
            "max_ms": round(max(el) if el else 0.0, 2),
            "max_rchar": max(rc) if rc else 0,
            "max_read_bytes": max(rb) if rb else 0,
            "max_write_bytes": max(wb) if wb else 0,
        }

    payload = {
        "log_path": log_path,
        "total_events": len(events),
        "status_counts": counts,
        "operations": summary_ops,
        "recent_anomalies": anomalies[-10:],
    }
    if as_json:
        return json.dumps(payload, ensure_ascii=False, indent=2)
    lines = [
        f"=== 性能与磁盘 I/O 监测统计 (最近 {len(events)} 次操作) ===",
        f"状态分布: OK={counts.get('OK', 0)} | WARN={counts.get('WARN', 0)} | CRITICAL={counts.get('CRITICAL', 0)}",
    ]
    for op, s in sorted(summary_ops.items()):
        lines.append(
            f"  - {op}: {s['count']} 次 | P50={s['p50_ms']}ms P95={s['p95_ms']}ms Max={s['max_ms']}ms | "
            f"Max rchar={s['max_rchar']}B read={s['max_read_bytes']}B write={s['max_write_bytes']}B"
        )
    if anomalies:
        lines.append("最近告警记录:")
        for a in anomalies[-5:]:
            m = a.get("metrics", {})
            lines.append(
                f"  [{a.get('status')}] op={a.get('op')} elapsed={m.get('elapsed_ms', 0)}ms "
                f"rchar={m.get('rchar', 0)} reasons={'; '.join(a.get('reasons', []))}"
            )
    return "\n".join(lines)


def inspect_dsh_sessions_health(dsh_home=None):
    """
    预检测与运行期检测宿主 DSH 会话目录与 session-query.sqlite 状态：
      1. 统计 v1 / v2 / v3 / v4 会话目录数（非 v4 会导致 DSH session_search 触发全量 historicalCorpusRevision 冷迁移风暴）；
      2. 检查 session-query.sqlite 的 persisted_sessions 中是否存在带 64 位 corpusRevision 后缀的记录（length(revision) > 100）及 WAL 膨胀。
    """
    raw_candidates = [dsh_home] if dsh_home else [
        os.environ.get("DSH_HOME"),
        os.path.expanduser("~/.dsh"),
        "/var/lib/dsh/.dsh",
    ]
    resolved_home = None
    for c in raw_candidates:
        if not c:
            continue
        expanded = os.path.expanduser(c)
        if os.path.isdir(os.path.join(expanded, "sessions")):
            resolved_home = expanded
            break
    if not resolved_home:
        return {
            "found": False,
            "dsh_home": dsh_home or "",
            "status": "OK",
            "version_counts": {},
            "legacy_sessions": 0,
            "long_revisions": 0,
            "reasons": [],
            "hints": [],
        }

    sessions_dir = os.path.join(resolved_home, "sessions")
    v_counts = {"v4": 0, "v3": 0, "v2": 0, "v1": 0}
    try:
        proj_entries = list(os.scandir(sessions_dir))
    except OSError:
        proj_entries = []
    for p_ent in proj_entries:
        try:
            if not p_ent.is_dir(follow_symlinks=False):
                continue
            sess_entries = list(os.scandir(p_ent.path))
        except OSError:
            continue
        for s_ent in sess_entries:
            try:
                if not s_ent.is_dir(follow_symlinks=False):
                    continue
                files = set(os.listdir(s_ent.path))
            except OSError:
                continue
            if "session.v4.jsonl.zstd" in files or "session.v4.jsonl" in files:
                v_counts["v4"] += 1
            elif "session.v3.jsonl.zstd" in files or "session.v3.jsonl" in files:
                v_counts["v3"] += 1
            elif "session.v2.jsonl.zstd" in files or "session.v2.jsonl" in files:
                v_counts["v2"] += 1
            elif "session.jsonl.zstd" in files or "session.jsonl" in files:
                v_counts["v1"] += 1

    legacy_cnt = v_counts["v1"] + v_counts["v2"] + v_counts["v3"]
    sq_db = os.path.join(resolved_home, "session-query.sqlite")
    long_revs = 0
    persisted_cnt = 0
    sq_wal_mb = 0.0
    sq_err = None
    if os.path.exists(sq_db):
        if os.path.exists(sq_db + "-wal"):
            sq_wal_mb = round(os.path.getsize(sq_db + "-wal") / (1024 * 1024), 2)
        try:
            with contextlib.closing(_connect_readonly_db(sq_db, timeout=2.0)) as con:
                persisted_cnt = con.execute("SELECT COUNT(*) FROM persisted_sessions").fetchone()[0]
                long_revs = con.execute(
                    "SELECT COUNT(*) FROM persisted_sessions WHERE (length(revision) - length(replace(revision, ':', ''))) >= 5 OR length(revision) > 100"
                ).fetchone()[0]
        except Exception as exc:
            sq_err = str(exc)

    status = "OK"
    reasons = []
    hints = []
    if legacy_cnt >= 50 or long_revs >= 50:
        status = "CRITICAL"
        reasons.append(f"DSH 会话目录含 {legacy_cnt} 个旧版 (<v4) 会话, session-query.sqlite 含 {long_revs} 条长 revision")
        hints.append(f"请运行: node scripts/dsh-session-health.mjs --fix --dsh-home {resolved_home}")
    elif legacy_cnt > 0 or long_revs > 0 or sq_err:
        status = "WARN"
        if legacy_cnt > 0 or long_revs > 0:
            reasons.append(f"DSH 会话目录含 {legacy_cnt} 个旧版 (<v4) 会话, session-query.sqlite 含 {long_revs} 条长 revision")
            hints.append(f"建议运行: node scripts/dsh-session-health.mjs --fix --dsh-home {resolved_home}")
        if sq_err:
            reasons.append(f"session-query.sqlite 只读检查失败: {sq_err}")

    return {
        "found": True,
        "dsh_home": resolved_home,
        "status": status,
        "version_counts": v_counts,
        "legacy_sessions": legacy_cnt,
        "persisted_sessions": persisted_cnt,
        "long_revisions": long_revs,
        "session_query_wal_mb": sq_wal_mb,
        "reasons": reasons,
        "hints": hints,
    }


def run_doctor(mirror_root, dsh_home=None, as_json=False):
    """
    综合健康与 I/O 诊断 (--doctor)：
      1. 检查 gitea-fts.sqlite 四表 1:1 对齐 (file_blobs / docs_fts / docs_fts_data_docsize / doc_rowid) 与 WAL 大小；
      2. 执行带 IoTracker 的 doc_rowid 索引删除定位探针与 FTS5 检索探针；
      3. 检查宿主 DSH 会话格式版本分布 (<v4 预警) 与 session-query.sqlite 状态；
      4. 汇总近期 perf-metrics.jsonl 异常。
    """
    db_path = get_db_path(mirror_root, create_dir=False)
    fts_health = {
        "exists": os.path.exists(db_path),
        "db_path": db_path,
        "status": "OK",
        "counts": {},
        "aligned_1to1": False,
        "wal_mb": 0.0,
        "probe_metrics": {},
        "reasons": [],
        "hints": [],
    }
    if os.path.exists(db_path):
        if os.path.exists(db_path + "-wal"):
            fts_health["wal_mb"] = round(os.path.getsize(db_path + "-wal") / (1024 * 1024), 2)
        try:
            with contextlib.closing(_connect_readonly_db(db_path, timeout=2.0)) as con:
                con.execute("PRAGMA busy_timeout=2000;")
                c_blobs = con.execute("SELECT COUNT(*) FROM file_blobs").fetchone()[0]
                c_fts = con.execute("SELECT COUNT(*) FROM docs_fts").fetchone()[0]
                # 精确统计 docs_fts_docsize 行数
                c_docsize = con.execute("SELECT COUNT(*) FROM docs_fts_docsize").fetchone()[0]
                c_rowid = con.execute("SELECT COUNT(*) FROM doc_rowid").fetchone()[0]
                fts_health["counts"] = {
                    "file_blobs": c_blobs,
                    "docs_fts": c_fts,
                    "docs_fts_docsize": c_docsize,
                    "doc_rowid": c_rowid,
                }
                fts_health["aligned_1to1"] = (c_blobs == c_fts == c_docsize == c_rowid)
                if not fts_health["aligned_1to1"]:
                    fts_health["status"] = "CRITICAL"
                    fts_health["reasons"].append(f"FTS5 四表行数不对齐: {fts_health['counts']}")
                    fts_health["hints"].append("请运行 gts --reindex 触发自动对齐或 --full 全量重建")

                with IoTracker("doctor_probe") as probe_tracker:
                    con.execute("SELECT rowid FROM doc_rowid WHERE repo='__doctor_probe__' AND ref='main' AND path='README.md'").fetchone()
                    if c_fts > 0:
                        con.execute("SELECT rowid FROM docs_fts WHERE docs_fts MATCH '\"dsh\"' LIMIT 1").fetchall()
            probe_j = evaluate_perf_budget("doctor_probe", probe_tracker.metrics)
            fts_health["probe_metrics"] = probe_tracker.metrics
            if probe_j["status"] != "OK" and fts_health["status"] == "OK":
                fts_health["status"] = probe_j["status"]
                fts_health["reasons"].extend(probe_j["reasons"])
        except Exception as e:
            fts_health["status"] = "CRITICAL"
            fts_health["reasons"].append(f"索引库检查异常: {e}")

    dsh_health = inspect_dsh_sessions_health(dsh_home)
    sync_health = read_sync_state(mirror_root) if read_sync_state else {"status": "unknown", "last_attempt": None, "last_success": None, "invalid_records": []}
    sync_status = "WARN" if sync_health.get("status") in ("failed", "invalid") else "OK"
    order = {"OK": 0, "WARN": 1, "CRITICAL": 2}
    overall = "OK"
    for st in (fts_health["status"], dsh_health["status"], sync_status):
        if order.get(st, 0) > order.get(overall, 0):
            overall = st

    report = {
        "overall_status": overall,
        "fts_index": fts_health,
        "dsh_sessions": dsh_health,
        "mirror_sync": sync_health,
    }
    if as_json:
        return json.dumps(report, ensure_ascii=False, indent=2)

    lines = [
        f"=== gitea-search-mcp 健康与 I/O 诊断报告 (Overall: {overall}) ===",
        f"[1] FTS5 索引库 ({fts_health['status']}): {db_path}",
        f"[2] 镜像同步状态 ({sync_status}): {sync_summary(sync_health) if sync_summary else '同步状态未知'}",
    ]
    if fts_health["exists"]:
        pm = fts_health.get("probe_metrics", {})
        lines.append(
            f"    四表计数: {fts_health['counts']} | 1:1 对齐: {fts_health['aligned_1to1']} | WAL: {fts_health['wal_mb']} MB"
        )
        lines.append(
            f"    探针耗时: {pm.get('elapsed_ms', 0)}ms | CPU: {pm.get('cpu_ms', 0)}ms | "
            f"rchar: {pm.get('rchar', 0)}B | read_bytes: {pm.get('read_bytes', 0)}B"
        )
    else:
        lines.append("    (索引库尚未创建)")
    for r in fts_health["reasons"]:
        lines.append(f"    ! {r}")
    for h in fts_health["hints"]:
        lines.append(f"    -> {h}")

    lines.append(f"[3] 宿主 DSH 会话环境 ({dsh_health['status']}): {dsh_health.get('dsh_home') or '未检测到'}")
    if dsh_health["found"]:
        lines.append(
            f"    会话版本分布: {dsh_health['version_counts']} | 旧版 (<v4): {dsh_health['legacy_sessions']} | "
            f"persisted_sessions: {dsh_health['persisted_sessions']} (长 revision: {dsh_health['long_revisions']})"
        )
    for r in dsh_health["reasons"]:
        lines.append(f"    ! {r}")
    for h in dsh_health["hints"]:
        lines.append(f"    -> {h}")

    return "\n".join(lines)


def main():
    _force_utf8_stdio()
    parser = argparse.ArgumentParser(description="gitea 全文文档/会话 SQLite FTS5 索引工具")
    parser.add_argument("--build", action="store_true", help="构建或增量更新索引")
    parser.add_argument("--full", action="store_true", help="强制全量重新构建")
    parser.add_argument(
        "--no-global-prune", action="store_true",
        help="本轮枚举不完整或仅同步部分仓时，禁止清理未见仓库",
    )
    parser.add_argument(
        "--skip-repos", default=None,
        help="逗号分隔的本轮同步/校验失败仓（owner/repo 或裸名），跳过索引并保留其旧索引行",
    )
    parser.add_argument(
        "--only-repos", default=None,
        help="逗号分隔的精确 owner/repo 列表（供单仓同步/导入使用，不做子串或通配扩展）",
    )
    parser.add_argument("--stats", action="store_true", help="查看索引库状态统计")
    parser.add_argument("--perf-stats", action="store_true", help="查看性能与磁盘 I/O 监测统计")
    parser.add_argument("--doctor", action="store_true", help="运行索引与宿主 DSH 会话健康及 I/O 诊断")
    parser.add_argument("--config", help="显式配置文件路径")
    parser.add_argument("--mirror-root", help="显式镜像根目录（最高优先级）")
    parser.add_argument("--show-effective-config", action="store_true", help="显示最终配置及来源，不输出 token")
    parser.add_argument("--dsh-home", help="指定宿主 .dsh 目录路径（供 --doctor 检查）")
    parser.add_argument("-r", "--repo", help="限定仓库名/通配符")
    parser.add_argument("-q", "--query", help="执行全文检索测试")
    parser.add_argument("-n", "--limit", type=int, default=15, help="检索返回上限")
    parser.add_argument("--kind", help="限定内容类型（doc,session,config,script,code）")
    parser.add_argument("-o", "--owner", help="指定 owner（支持逗号分隔多个，默认取环境配置）")
    parser.add_argument("--json", action="store_true", help="输出 JSON 格式")
    args = parser.parse_args()

    if resolve_config is None:
        parser.error("未找到共享配置模块 lib/config.py")
    try:
        effective = resolve_config(
            cli_root=args.mirror_root,
            cli_owners=args.owner,
            config_path=args.config,
            project_dir=os.path.dirname(os.path.dirname(os.path.abspath(__file__))),
        )
    except ValueError as exc:
        parser.error(f"CONFIG_ERROR: {exc}")
    mirror_root = effective["mirror_root"]
    owners = effective["owners"]
    if args.show_effective_config:
        print(json.dumps(effective, ensure_ascii=False, indent=2))
        for warning in effective.get("warnings", []):
            print("CONFIG_WARNING: " + warning, file=sys.stderr)
        if not effective["valid"]:
            print("CONFIG_ERROR: " + "; ".join(effective["errors"]), file=sys.stderr)
        return
    if not effective["valid"]:
        parser.error("CONFIG_ERROR: " + "; ".join(effective["errors"]))

    if args.doctor:
        print(run_doctor(mirror_root, dsh_home=args.dsh_home, as_json=args.json))
        return

    if args.perf_stats:
        print(get_perf_stats(mirror_root, limit=args.limit or 100, as_json=args.json))
        return

    if args.stats:
        stats_out = get_stats(mirror_root)
        if stats_out.startswith(("FTS_DB_BUSY:", "FTS_QUERY_ERROR:")):
            print(f"错误: {stats_out}", file=sys.stderr)
            sys.exit(1)
        print(stats_out)
        return

    if args.query:
        res = search_fts(mirror_root, args.query, repo=args.repo, limit=args.limit, kind=args.kind,
                         owners=owners)
        if args.json:
            print(json.dumps(res, ensure_ascii=False, indent=2))
            if "error" in res:
                sys.exit(1)
        else:
            if "error" in res:
                print(f"错误: {res['error']}", file=sys.stderr)
                sys.exit(1)
            print(f"命中 {res['total']} 条文档:")
            for item in res["results"]:
                print(f"[{item['repo']}@{item['ref']}] {item['path']} ({item['title']})")
                print(f"  摘要: {item['snippet']}")
                print(f"  相关度得分: {item['score']}\n")
        return

    if args.build or len(sys.argv) == 1:
        try:
            build_index(
                mirror_root, owners=owners, repo_filter=args.repo, full=args.full,
                verbose=True, allow_global_prune=not args.no_global_prune,
                skip_repos=args.skip_repos, only_repos=args.only_repos,
            )
        except (IndexReadError, RuntimeError, ValueError) as exc:
            print(f"indexer: {exc}", file=sys.stderr)
            sys.exit(1)


if __name__ == "__main__":
    main()
