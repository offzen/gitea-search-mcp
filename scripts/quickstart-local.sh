#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# quickstart-local.sh: Zero-Gitea Quickstart
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"
TMP_SRC=""
_cleanup_quickstart() {
  if [[ -n "${TMP_SRC:-}" ]]; then rm -rf -- "${TMP_SRC}"; fi
}
trap '_cleanup_quickstart' EXIT
trap '_cleanup_quickstart; exit 130' INT
trap '_cleanup_quickstart; exit 143' TERM
TARGET_DIR="${1:-/tmp/local-git-mirror}"
OWNER="local"
MIRROR_PATH="${TARGET_DIR}/${OWNER}"
# Reuse the resolver's explicit-config path; direct first runs keep the project default.
CONFIG_FILE="${GITEA_SEARCH_CONFIG:-${PROJECT_DIR}/config.json}"

config_publish() {
  python3 - "$1" "$CONFIG_FILE" "$TARGET_DIR" "$OWNER" << 'PY'
import json
import os
import stat
import sys

mode, path, mirror, owner = sys.argv[1:5]
body = (json.dumps({"mirror_root": mirror, "owners": [owner]}, indent=2) + "\n").encode("utf-8")

def refuse(reason):
    print(f"ERROR: refusing to overwrite existing config: {path} ({reason})", file=sys.stderr)
    print("Set GITEA_SEARCH_CONFIG to a new path; the existing config is left untouched.", file=sys.stderr)
    sys.exit(2)

def existing_same():
    try:
        current = os.lstat(path)
    except FileNotFoundError:
        return False
    if not stat.S_ISREG(current.st_mode):
        refuse("symlink or non-regular file")
    # Do not follow a symlink swapped in after lstat, or block on a raced FIFO.
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    try:
        fd = os.open(path, flags)
        with os.fdopen(fd, "rb") as handle:
            opened = os.fstat(handle.fileno())
            if (opened.st_dev, opened.st_ino) != (current.st_dev, current.st_ino):
                refuse("config changed concurrently")
            same = handle.read(len(body) + 1) == body
    except OSError:
        refuse("unreadable or changed concurrently")
    if not same:
        refuse("different content")
    return True

try:
    if mode == "check":
        if not existing_same() and not os.path.isdir(os.path.dirname(path) or "."):
            raise OSError("config directory does not exist")
    else:
        flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0)
        try:
            fd = os.open(path, flags, 0o600)
        except FileExistsError:
            if not existing_same():
                refuse("config changed concurrently")
            print(f"OK: config.json already up to date (unchanged): {path}")
        else:
            created = os.fstat(fd)
            try:
                with os.fdopen(fd, "wb") as handle:
                    handle.write(body)
            except Exception:
                try:
                    current = os.lstat(path)
                    if (current.st_dev, current.st_ino) == (created.st_dev, created.st_ino):
                        os.unlink(path)
                except OSError:
                    pass
                raise
            print(f"OK: config.json saved: {path}")
except OSError as error:
    print(f"ERROR: config handling failed: {error}", file=sys.stderr)
    sys.exit(1)
PY
}

# Refuse conflicting caller configuration before creating or updating a mirror.
config_publish check

echo "=================================================="
echo " gitea-search-mcp Local Mode (Zero-Gitea Quickstart)"
echo " Target: ${TARGET_DIR}"
echo "=================================================="

mkdir -p "${MIRROR_PATH}"

DEMO_REPO="${MIRROR_PATH}/demo-project.git"
if [[ ! -d "${DEMO_REPO}" ]]; then
  echo "[1/4] Creating demo bare repo (demo-project.git) ..."
  TMP_SRC="$(umask 0077 && mktemp -d /tmp/demo-src-XXXXXX)"
  git -C "${TMP_SRC}" init -q
  git -C "${TMP_SRC}" symbolic-ref HEAD refs/heads/main
  cat << 'MD' > "${TMP_SRC}/README.md"
# Demo Project for Local Code and Doc Search
Demo project for cross repo search without Gitea server.
MD
  cat << 'DOC' > "${TMP_SRC}/ARCHITECTURE.md"
# Architecture
- Engine: Bare Git and SQLite FTS5
- Tokenizer: Jieba and BM25
- Interface: MCP Stdio
DOC
  git -C "${TMP_SRC}" add .
  git -C "${TMP_SRC}" -c user.name="LocalUser" -c user.email="local@example.com" commit -q -m "init demo project"
  git clone -q --bare "${TMP_SRC}" "${DEMO_REPO}"
  rm -rf "${TMP_SRC}"
  echo "OK: demo bare repo ready: ${DEMO_REPO}"
else
  echo "[1/4] demo bare repo exists."
fi

NOW_ISO="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
printf '%s\n' "$NOW_ISO" > "${TARGET_DIR}/last_sync"

echo "[2/4] Generating config.json ..."
config_publish create

echo "[3/4] Building FTS5 index ..."
PY_RUNNER="python3"
_QS_EXP_CLI="${GITEA_SEARCH_CLI:-${GTS_BIN:-${GITQ_BIN:-}}}"
_QS_HAS_EXP_VENV=0
_QS_EXP_VENV=""
if [[ -n "${GITEA_VENV_PATH+x}" ]]; then
  _QS_HAS_EXP_VENV=1
  _QS_EXP_VENV="${GITEA_VENV_PATH}"
elif [[ -n "${GITQ_VENV_PATH+x}" ]]; then
  _QS_HAS_EXP_VENV=1
  _QS_EXP_VENV="${GITQ_VENV_PATH}"
fi
if [[ -n "${_QS_EXP_VENV}" || ( -z "${_QS_EXP_CLI}" && "${_QS_HAS_EXP_VENV}" -eq 0 && -d "${PROJECT_DIR}/.venv" && ! -L "${PROJECT_DIR}/.venv" ) ]]; then
  PY_RUNNER="$(python3 - "${PROJECT_DIR}" <<'PY' || printf 'python3\n'
import os, sys
proj = sys.argv[1]
sys.path.insert(0, os.path.join(proj, "lib"))
try:
    import config as _cfg
except ImportError:
    _cfg = None
exp_cli = bool(os.environ.get("GITEA_SEARCH_CLI") or os.environ.get("GTS_BIN") or os.environ.get("GITQ_BIN"))
has_exp_venv = ("GITEA_VENV_PATH" in os.environ) or ("GITQ_VENV_PATH" in os.environ)
exp_venv = os.environ["GITEA_VENV_PATH"] if "GITEA_VENV_PATH" in os.environ else os.environ.get("GITQ_VENV_PATH", "")
if _cfg is not None and exp_venv:
    det = _cfg.resolve_trusted_venv_details(os.path.abspath(os.path.expanduser(exp_venv)))
    if det and det["python_path"]:
        print(det["python_path"])
        sys.exit(0)
elif _cfg is not None and not exp_cli and not has_exp_venv:
    det = _cfg.resolve_trusted_venv_details(os.path.join(proj, ".venv"))
    if det and det["python_path"]:
        print(det["python_path"])
        sys.exit(0)
print("python3")
PY
)"
  [[ -n "${PY_RUNNER}" ]] || PY_RUNNER="python3"
fi
env GITEA_MIRROR_ROOT="${TARGET_DIR}" GITQ_MIRROR_ROOT="${TARGET_DIR}" GITEA_OWNERS="${OWNER}" GITQ_OWNER="${OWNER}" "$PY_RUNNER" "${PROJECT_DIR}/lib/indexer.py" --build
mkdir -p "${TARGET_DIR}/state"
printf '%s\n' "$NOW_ISO" > "${TARGET_DIR}/state/last_ok"
printf 'time=%s ok=1 fail=0 total=1 degraded=0 enum_source=local cache_stale=0 sync_scope=full sync_status=ok index_status=ok\n' "$NOW_ISO" > "${TARGET_DIR}/state/last_status"

echo "[4/4] Local mode ready!"
echo "--------------------------------------------------"
echo "MCP Configuration:"
python3 - "$PROJECT_DIR" "$CONFIG_FILE" "$TARGET_DIR" "$OWNER" << 'PY'
import json
import os
import sys

for s in (sys.stdout, sys.stderr):
    if s is not None and hasattr(s, "reconfigure"):
        try:
            s.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

project, config, mirror, owner = sys.argv[1:5]
sys.path.insert(0, os.path.join(project, "lib"))
try:
    import config as _cfg
except ImportError:
    _cfg = None

env_cfg = {
    "GITEA_SEARCH_CONFIG": os.path.abspath(config),
    "GITEA_MIRROR_ROOT": os.path.abspath(mirror),
    "GITEA_OWNERS": owner,
}
has_exp_venv = ("GITEA_VENV_PATH" in os.environ) or ("GITQ_VENV_PATH" in os.environ)
explicit_venv = os.environ["GITEA_VENV_PATH"] if "GITEA_VENV_PATH" in os.environ else os.environ.get("GITQ_VENV_PATH", "")
explicit_cli = os.environ.get("GITEA_SEARCH_CLI") or os.environ.get("GTS_BIN") or os.environ.get("GITQ_BIN")
has_exp_cli = bool(explicit_cli)
if explicit_venv:
    env_cfg["GITEA_VENV_PATH"] = os.path.abspath(os.path.expanduser(explicit_venv))
elif has_exp_venv:
    env_cfg["GITEA_VENV_PATH"] = ""
if explicit_cli:
    env_cfg["GITEA_SEARCH_CLI"] = os.path.abspath(os.path.expanduser(explicit_cli))
if _cfg is not None and not has_exp_venv and not has_exp_cli:
    det = _cfg.resolve_trusted_venv_details(os.path.join(project, ".venv"))
    if det:
        env_cfg["GITEA_VENV_PATH"] = det["venv_dir"]
        if det["cli_path"]:
            env_cfg["GITEA_SEARCH_CLI"] = det["cli_path"]

print(json.dumps({"mcpServers": {"gitea-search": {
    "command": "node",
    "args": [os.path.join(project, "bin", "mcp-server")],
    "cwd": project,
    "env": env_cfg,
}}}, ensure_ascii=False, indent=2))
PY
echo "--------------------------------------------------"
