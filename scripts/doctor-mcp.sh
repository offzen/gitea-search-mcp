#!/usr/bin/env bash
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/.." && pwd)"
usage() {
  cat <<'EOF'
Usage: bash scripts/doctor-mcp.sh [--verify] [--query WORD]
Checks the standalone MCP stdio server and performs a read-only SQLite FTS5 user_version check;
it never modifies config or rebuilds indexes, and cannot inspect the host's registered tools.
EOF
}
QUERY=gitea
while (($#)); do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --verify) shift ;;
    --query) (($# >= 2)) || { echo '--query requires a value' >&2; exit 2; }; QUERY="$2"; shift 2 ;;
    *) usage >&2; exit 2 ;;
  esac
done
HAS_EXPLICIT_CLI=0
if [[ -n "${GITEA_SEARCH_CLI:-${GTS_BIN:-${GITQ_BIN:-}}}" ]]; then HAS_EXPLICIT_CLI=1; fi
HAS_EXPLICIT_VENV=0
if [[ -n "${GITEA_VENV_PATH+x}" || -n "${GITQ_VENV_PATH+x}" ]]; then HAS_EXPLICIT_VENV=1; fi
EXPLICIT_CLI="${GITEA_SEARCH_CLI:-${GTS_BIN:-${GITQ_BIN:-}}}"
TRUSTED_VENV=""
if [[ "$HAS_EXPLICIT_CLI" -eq 0 && "$HAS_EXPLICIT_VENV" -eq 0 && -d "$ROOT_DIR/.venv" && ! -L "$ROOT_DIR/.venv" ]]; then
  TRUSTED_VENV="$(python3 - "$ROOT_DIR" <<'VENV_PROBE_EOF'
import os, sys
for _s in (sys.stdout, sys.stderr):
    if _s is not None and hasattr(_s, "reconfigure"):
        try:
            _s.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
root = sys.argv[1]
sys.path.insert(0, os.path.join(root, "lib"))
try:
    import config as _cfg
except ImportError:
    sys.exit(0)
det = _cfg.resolve_trusted_venv_details(os.path.join(root, ".venv"))
if det:
    print(f"{det['venv_dir']}\t{det['cli_path']}")
VENV_PROBE_EOF
)"
fi
VENV_DIR_AUTO="${TRUSTED_VENV%%$'\t'*}"
VENV_CLI_AUTO="${TRUSTED_VENV#*$'\t'}"
if [[ -n "$EXPLICIT_CLI" ]]; then
  GTS="$EXPLICIT_CLI"
elif [[ -n "$VENV_CLI_AUTO" && "$VENV_CLI_AUTO" != "$TRUSTED_VENV" ]]; then
  GTS="$VENV_CLI_AUTO"
else
  GTS="$(command -v gts || true)"
  if [[ -z "$GTS" ]]; then GTS="$ROOT_DIR/bin/gts"; fi
fi
# shellcheck disable=SC2088
if [[ "$GTS" == "~" ]]; then GTS="$HOME"; elif [[ "$GTS" == "~/"* ]]; then GTS="$HOME/${GTS:2}"; fi
if [[ -n "$VENV_DIR_AUTO" ]]; then
  export GITEA_VENV_PATH="$VENV_DIR_AUTO"
fi
if [[ -n "$EXPLICIT_CLI" ]] || [[ -x "$GTS" ]]; then
  export GITEA_SEARCH_CLI="$GTS"
  export GTS_BIN="$GTS"
fi
printf 'MCP bare tool names:\n  search_code\n  search_docs\n  read_file\n  list_repositories\n  sync_mirror\n'
printf 'Legacy tool aliases accepted on tools/call: search_gitea*, search_gitorca*\n'
printf 'Host naming examples (not guaranteed): mcp__gitea-search__search_code\n'
printf 'Checking standalone server; this does not verify host registration.\n'

# Read-only SQLite FTS5 index PRAGMA user_version precheck (never mutates files).
MIRROR_ROOT_CHECK="${GITEA_MIRROR_ROOT:-${GITEA_MIRROR_PATH:-${GITQ_MIRROR_ROOT:-}}}"
# shellcheck disable=SC2088
if [[ "$MIRROR_ROOT_CHECK" == "~" ]]; then
  MIRROR_ROOT_CHECK="$HOME"
elif [[ "$MIRROR_ROOT_CHECK" == "~/"* ]]; then
  MIRROR_ROOT_CHECK="$HOME/${MIRROR_ROOT_CHECK:2}"
fi
if [[ -z "$MIRROR_ROOT_CHECK" ]] && [[ -x "$GTS" ]]; then
  MIRROR_ROOT_CHECK="$("$GTS" --show-effective-config 2>/dev/null | python3 -c 'import json,sys; d=json.load(sys.stdin); print(d.get("mirror_root",""))' 2>/dev/null || true)"
fi
if [[ -n "$MIRROR_ROOT_CHECK" ]] && [[ -f "$MIRROR_ROOT_CHECK/state/gitea-fts.sqlite" ]]; then
  python3 - "$MIRROR_ROOT_CHECK/state/gitea-fts.sqlite" <<'PY'
import contextlib, os, pathlib, sqlite3, sys
for _s in (sys.stdout, sys.stderr):
    if _s is not None and hasattr(_s, "reconfigure"):
        try:
            _s.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
db_path = pathlib.Path(os.path.expanduser(sys.argv[1])).resolve()
def _snap_sigs(db_p, wal_p):
    import stat as _st
    fl = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_BINARY", 0)
    try:
        fd = os.open(str(db_p), fl)
        try:
            st_db = os.fstat(fd)
            if not _st.S_ISREG(st_db.st_mode):
                raise OSError("database path is not a regular file")
            hdr_chg = os.read(fd, 40)[24:40]
        finally:
            os.close(fd)
    except OSError as exc:
        raise sqlite3.OperationalError(f"unable to stat database file: {exc}") from exc
    db_sig = (
        st_db.st_ino,
        st_db.st_size,
        getattr(st_db, "st_mtime_ns", int(st_db.st_mtime * 1e9)),
        getattr(st_db, "st_ctime_ns", int(st_db.st_ctime * 1e9)),
        hdr_chg,
    )
    try:
        st_w = os.lstat(wal_p)
    except FileNotFoundError:
        return db_sig, ("absent", 0, 0)
    except OSError as exc:
        raise sqlite3.OperationalError(f"FTS_WAL_UNCHECKPOINTED: unverifiable -wal ({exc})") from exc
    if not _st.S_ISREG(st_w.st_mode) or st_w.st_size != 0:
        raise sqlite3.OperationalError("FTS_WAL_UNCHECKPOINTED: non-empty or non-regular -wal on read-only mount without -shm")
    return db_sig, ("empty", st_w.st_ino, getattr(st_w, "st_mtime_ns", int(st_w.st_mtime * 1e9)))
class _ImmCur:
    def __init__(self, cur, v):
        self._c, self._v = cur, v
    def fetchone(self):
        r = self._c.fetchone(); self._v(); return r
    def fetchall(self):
        r = self._c.fetchall(); self._v(); return r
class _ImmCon:
    def __init__(self, con, v):
        self._c, self._v = con, v
    def execute(self, *a, **kw):
        self._v(); cur = self._c.execute(*a, **kw); self._v(); return _ImmCur(cur, self._v)
    def close(self):
        return self._c.close()
def _open_imm(u, p, wal):
    sig0 = _snap_sigs(p, wal)
    def _v():
        if _snap_sigs(p, wal) != sig0:
            raise sqlite3.OperationalError("FTS_WAL_UNCHECKPOINTED: concurrent write or -wal mutation during immutable read")
    imm = sqlite3.connect(u + "?immutable=1", uri=True, timeout=2.0)
    try:
        imm.execute("PRAGMA schema_version").fetchone()
        _v()
        return _ImmCon(imm, _v)
    except Exception:
        imm.close()
        raise
def _open_ro(p):
    u = p.as_uri()
    wal = pathlib.Path(str(p) + "-wal")
    shm = pathlib.Path(str(p) + "-shm")
    try:
        parent_ro = (os.stat(p.parent).st_mode & 0o222) == 0
    except OSError:
        parent_ro = False
    if (parent_ro or not os.access(p.parent, os.W_OK)) and not shm.exists():
        return _open_imm(u, p, wal)
    c = None
    try:
        c = sqlite3.connect(u + "?mode=ro", uri=True, timeout=2.0)
        c.execute("PRAGMA busy_timeout=2000;")
        c.execute("PRAGMA schema_version").fetchone()
        return c
    except sqlite3.OperationalError as exc:
        if c is not None:
            c.close()
        low = str(exc).lower()
        if "locked" in low or "busy" in low:
            raise
        if "readonly" in low or "read-only" in low or "unable to open database file" in low:
            return _open_imm(u, p, wal)
        raise
    except Exception:
        if c is not None:
            c.close()
        raise
try:
    with contextlib.closing(_open_ro(db_path)) as con:
        version = int(con.execute("PRAGMA user_version").fetchone()[0])
        try:
            has_docs = con.execute("SELECT 1 FROM docs_fts LIMIT 1").fetchone() is not None
        except sqlite3.OperationalError as _oe:
            if "FTS_WAL_UNCHECKPOINTED" in str(_oe) or "locked" in str(_oe).lower() or "busy" in str(_oe).lower():
                raise
            has_docs = False
        inferred_v2 = False
        if version == 0 and has_docs:
            try:
                rows = con.execute(
                    "SELECT repo FROM doc_rowid UNION SELECT repo FROM file_blobs UNION SELECT repo FROM repo_heads"
                ).fetchall()
                inferred_v2 = bool(rows) and all("/" in (r[0] or "") for r in rows)
            except sqlite3.OperationalError as _oe:
                if "FTS_WAL_UNCHECKPOINTED" in str(_oe) or "locked" in str(_oe).lower() or "busy" in str(_oe).lower():
                    raise
                inferred_v2 = False
        con.execute("PRAGMA schema_version").fetchone()
    if version != 2 and has_docs and not inferred_v2:
        print(f"WARN: SQLite FTS5 index {db_path} has PRAGMA user_version={version} (expected 2); 需执行一次全量重建：gts --reindex --full")
    else:
        state = "OK" if version == 2 else ("v2-inferred" if inferred_v2 else "empty")
        print(f"SQLite FTS5 index identity: user_version={version} ({state}) [{db_path}]")
except Exception as exc:
    print(f"WARN: unable to inspect SQLite FTS5 index {db_path} read-only: {exc}")
PY
else
  printf 'SQLite FTS5 index check: no local index found (read-only check skipped).\n'
fi

node "$ROOT_DIR/scripts/probe-stdio.mjs" "$ROOT_DIR/bin/mcp-server" "$QUERY"
printf '\nIf the probe passes, reload your MCP host (Claude Desktop / Cursor / Cline / DSH) and verify its actual tool table.\n'
