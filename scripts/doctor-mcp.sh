#!/usr/bin/env bash
set -euo pipefail
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")/.." && pwd)"
usage() {
  cat <<'EOF'
Usage: bash scripts/doctor-mcp.sh [--verify] [--query WORD]
       [--entrypoint CMD [--entrypoint-arg ARG]...]
Checks the standalone or operator-specified MCP stdio entrypoint and performs a read-only SQLite FTS5 user_version check;
it never modifies config or rebuilds indexes, and cannot inspect the host's registered tools.
EOF
}
QUERY=gitea
ENTRYPOINT=''
ENTRYPOINT_ARGS=()
while (($#)); do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    --verify) shift ;;
    --query) (($# >= 2)) && [[ "${2}" == *[![:space:]]* ]] || { echo '--query requires a non-empty value' >&2; exit 2; }; QUERY="$2"; shift 2 ;;
    --entrypoint) [[ ${2:-} ]] || { echo '--entrypoint requires a command or path' >&2; exit 2; }; ENTRYPOINT="$2"; shift 2 ;;
    --entrypoint-arg) (($# >= 2)) || { echo '--entrypoint-arg requires a value' >&2; exit 2; }; ENTRYPOINT_ARGS+=("$2"); shift 2 ;;
    *) usage >&2; exit 2 ;;
  esac
done
if [[ -z "$ENTRYPOINT" && -n "${ENTRYPOINT_ARGS[0]+x}" ]]; then
  echo '--entrypoint-arg requires --entrypoint' >&2
  exit 2
fi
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
if [[ -z "$ENTRYPOINT" ]]; then
  if [[ -n "$VENV_DIR_AUTO" ]]; then
    export GITEA_VENV_PATH="$VENV_DIR_AUTO"
  fi
  if [[ -n "$EXPLICIT_CLI" ]] || [[ -x "$GTS" ]]; then
    export GITEA_SEARCH_CLI="$GTS"
    export GTS_BIN="$GTS"
  fi
fi
printf 'MCP bare tool names:\n  search_code\n  search_docs\n  read_file\n  list_repositories\n  sync_mirror\n'
printf 'Legacy tool aliases accepted on tools/call: search_gitea*, search_gitorca*\n'
printf 'Host naming examples (not guaranteed): mcp__gitea-search__search_code\n'
if [[ -n "$ENTRYPOINT" ]]; then
  printf 'Checking operator-specified entrypoint; local config and credential checks use the current shell environment, before wrapper injection.\n'
else
  printf 'Checking standalone server; this does not verify host registration.\n'
fi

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

if [[ -n "$ENTRYPOINT" ]]; then
  node -e 'process.stdout.write(Buffer.from(JSON.stringify(process.argv.slice(1)), "utf8").toString("base64"));' \
    -- "$ENTRYPOINT" "$QUERY" ${ENTRYPOINT_ARGS[@]+"${ENTRYPOINT_ARGS[@]}"} \
    | node "$ROOT_DIR/scripts/probe-stdio.mjs" --entrypoint-stdin
else
  node "$ROOT_DIR/scripts/probe-stdio.mjs" "$ROOT_DIR/bin/mcp-server" "$QUERY"
fi

# Read-only vector health probe when vector.enabled=true (zero output when disabled; secrets read only from os.environ).
python3 - "$ROOT_DIR/lib" <<'PY'
import json, os, sys, urllib.error, urllib.parse, urllib.request
for _s in (sys.stdout, sys.stderr):
    if _s is not None and hasattr(_s, "reconfigure"):
        try:
            _s.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass
sys.path.insert(0, sys.argv[1])
from config import resolve_config
cfg = resolve_config(project_dir=os.path.dirname(sys.argv[1]))
vec = cfg.get("vector") or {}
if not vec.get("enabled"):
    sys.exit(0)
print("Vector query adapter (opt-in) read-only health check:")
ekey = (os.environ.get('GITEA_EMBED_API_KEY') or '').strip()
skey = (os.environ.get('GITEA_VECTOR_API_KEY') or '').strip()
print(f"  Credentials (current shell): GITEA_EMBED_API_KEY={'set' if ekey else 'unset'}, "
      f"GITEA_VECTOR_API_KEY={'set' if skey else 'unset'}")
if not cfg.get("valid"):
    print("  WARN: config invalid: " + "; ".join(cfg.get("errors") or []))
    sys.exit(0)
class _NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        raise urllib.error.HTTPError(req.full_url, code, "redirects disabled", headers, fp)
def _safe_err(exc):
    if isinstance(exc, urllib.error.HTTPError):
        return f"HTTP {exc.code}"
    if isinstance(exc, urllib.error.URLError):
        return f"URLError ({type(exc.reason).__name__})"
    return type(exc).__name__
opener = urllib.request.build_opener(_NoRedirect)
emb = vec["embedding"]
store = vec["store"]
ping_vec = None
try:
    headers = {"Content-Type": "application/json"}
    if any(ch in ekey for ch in ("\r", "\n", "\x00")):
        print(f"  WARN: Embedding ({emb['provider']}) probe failed: invalid GITEA_EMBED_API_KEY header characters")
    else:
        if ekey:
            headers["Authorization"] = f"Bearer {ekey}"
        body = {"model": emb["model"], "input": ["ping"]} if emb["provider"] == "openai" else {"inputs": ["ping"], "truncate": True}
        req = urllib.request.Request(emb["query_url"], data=json.dumps(body).encode("utf-8"), headers=headers, method="POST")
        with opener.open(req, timeout=min(10.0, emb.get("timeout_ms", 15000) / 1000.0)) as r:
            data = json.loads(r.read(8 * 1024 * 1024).decode("utf-8", errors="replace"))
        v = data["data"][0]["embedding"] if emb["provider"] == "openai" else (data[0] if isinstance(data, list) and data and isinstance(data[0], list) else data)
        dim_ok = isinstance(v, list) and len(v) == int(emb["dimension"])
        if dim_ok:
            ping_vec = v
        print(f"  Embedding ({emb['provider']}): {'OK' if dim_ok else 'WARN'} (dim={len(v) if isinstance(v, list) else '?'}, expected={emb['dimension']})")
except Exception as exc:
    print(f"  WARN: Embedding ({emb['provider']}) probe failed: {_safe_err(exc)}")
try:
    if any(ch in skey for ch in ("\r", "\n", "\x00")):
        print(f"  WARN: VectorStore ({store.get('provider')}) probe failed: invalid GITEA_VECTOR_API_KEY header characters")
    elif store.get("provider") == "http":
        headers = {"Content-Type": "application/json"}
        if skey:
            headers["Authorization"] = f"Bearer {skey}"
        payload = {"query": "ping", "vector": ping_vec or [0.0] * int(emb["dimension"]), "limit": 1, "repos": [], "kinds": []}
        req = urllib.request.Request(store["url"], data=json.dumps(payload).encode("utf-8"), headers=headers, method="POST")
        with opener.open(req, timeout=min(10.0, store.get("timeout_ms", 15000) / 1000.0)) as r:
            info = json.loads(r.read(8 * 1024 * 1024).decode("utf-8", errors="replace"))
        ok_shape = isinstance(info, list) or (isinstance(info, dict) and isinstance(info.get("results", info.get("hits")), list))
        print(f"  VectorStore (http): {'OK' if ok_shape else 'WARN'}")
    else:
        headers = {}
        if skey:
            headers["api-key"] = skey
        col = urllib.parse.quote(store["collection"], safe="")
        req = urllib.request.Request(f"{store['url'].rstrip('/')}/collections/{col}", headers=headers, method="GET")
        with opener.open(req, timeout=min(10.0, store.get("timeout_ms", 15000) / 1000.0)) as r:
            info = json.loads(r.read(8 * 1024 * 1024).decode("utf-8", errors="replace")).get("result") or {}
        vecs_cfg = ((info.get("config") or {}).get("params") or {}).get("vectors")
        size = vecs_cfg.get("size") if isinstance(vecs_cfg, dict) and "size" in vecs_cfg else None
        pts = info.get("points_count")
        dim_ok = size is None or int(size) == int(emb["dimension"])
        print(f"  Qdrant ({store['collection']}): {'OK' if dim_ok else 'WARN'} (points={pts}, size={size}, expected={emb['dimension']})")
except Exception as exc:
    print(f"  WARN: VectorStore ({store.get('provider')}) probe failed: {_safe_err(exc)}")
PY

printf '\nIf the probe passes, reload your MCP host (Claude Desktop / Cursor / Cline / DSH) and verify its actual tool table.\n'
