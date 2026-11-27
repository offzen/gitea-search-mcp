#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# import-local.sh —— 将一个或多个本地已有 Git 仓库（或远端 Git URL）一键导入为标准裸镜像并构建 FTS5 索引。
#
# 用法：
#   bash scripts/import-local.sh ~/code/repo-a ~/code/repo-b
#   bash scripts/import-local.sh --mirror-root ~/git-mirror --owner my-work https://github.com/org/repo.git
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/.." && pwd)"

MIRROR_ROOT="${GITEA_MIRROR_ROOT:-${HOME}/git-mirror}"
RAW_DEFAULT_OWNER="${GITEA_OWNERS:-local}"
OWNER="${RAW_DEFAULT_OWNER%%,*}"

usage() {
  cat <<'EOF'
Usage: bash scripts/import-local.sh [options] <repo-path-or-url>...

将本地已有 Git 仓库或远端 Git URL 镜像到 <mirror_root>/<owner>/<repo>.git，
构建 SQLite FTS5 全文索引，并打印可直接粘贴的 MCP 客户端配置（不修改任何已有 config.json）。

Options:
  -m, --mirror-root <dir>  指定裸镜像根目录（默认：$GITEA_MIRROR_ROOT 或 ~/git-mirror）
  -o, --owner <name>       指定镜像归属 owner 目录名（默认：$GITEA_OWNERS 首项或 local）
  --no-index               仅导入/更新裸镜像，跳过 FTS5 索引构建
  -h, --help               显示本帮助
EOF
}

RUN_INDEX=1
SOURCES=()
while [ $# -gt 0 ]; do
  case "$1" in
    -m|--mirror-root)
      [ $# -ge 2 ] || { echo "CONFIG_ERROR: --mirror-root 需要目录参数" >&2; exit 2; }
      MIRROR_ROOT="$2"
      shift 2
      ;;
    -o|--owner)
      [ $# -ge 2 ] || { echo "CONFIG_ERROR: --owner 需要名称参数" >&2; exit 2; }
      OWNER="$2"
      shift 2
      ;;
    --no-index)
      RUN_INDEX=0
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --)
      shift
      while [ $# -gt 0 ]; do SOURCES+=("$1"); shift; done
      ;;
    -*)
      echo "CONFIG_ERROR: 未知选项: $1（使用 --help 查看用法）" >&2
      exit 2
      ;;
    *)
      SOURCES+=("$1")
      shift
      ;;
  esac
done

if [ "${#SOURCES[@]}" -eq 0 ]; then
  usage >&2
  exit 2
fi

OWNER="${OWNER#"${OWNER%%[![:space:]]*}"}"
OWNER="${OWNER%"${OWNER##*[![:space:]]}"}"
OWNER_LC="$(printf '%s' "$OWNER" | tr 'A-Z' 'a-z')"
case "$OWNER_LC" in
  ""|myorg|your-org|example-org|your-owner)
    echo "CONFIG_ERROR: 非法或占位 owner 名称 '${OWNER}'；请用 --owner 指定有效名称（例如 local 或团队名）" >&2
    exit 2
    ;;
esac
case "$OWNER" in
  .|..|*[!A-Za-z0-9._-]*)
    echo "CONFIG_ERROR: 非法 owner 名称 '${OWNER}'（仅允许字母/数字/._-）" >&2
    exit 2
    ;;
esac

mkdir -p "${MIRROR_ROOT}/${OWNER}" "${MIRROR_ROOT}/state"
MIRROR_ROOT="$(cd "${MIRROR_ROOT}" && pwd)"
OWNER_DIR="${MIRROR_ROOT}/${OWNER}"
export GIT_TERMINAL_PROMPT=0

redact_url_userinfo() {
  printf '%s' "$1" | sed -E 's#(://[^/@[:space:]]+:)[^/@[:space:]]+@#\1[REDACTED]@#g; s#(://)[^/:@[:space:]]+@#\1[REDACTED]@#g'
}

strip_url_userinfo() {
  printf '%s' "$1" | sed -E 's#(://)[^/@[:space:]]+@#\1#'
}

sync_imported_head() {
  local d="$1" remote_target="$2" remote_head line field rest target="" remote_oid="" sym_count=0 oid_count=0 invalid=0
  local all_refs local_objects local_oid remote_oid_lc local_oid_lc
  remote_head=$(git --git-dir="$d" ls-remote --symref -- "$remote_target" HEAD 2>/dev/null) || {
    echo "HEAD_UNVERIFIED_REMOTE_UNREACHABLE"
    return 1
  }
  while IFS= read -r line; do
    [ -z "$line" ] && continue
    case "$line" in
      *'	HEAD') field=${line%'	HEAD'} ;;
      *) invalid=1; continue ;;
    esac
    case "$field" in
      ref:\ refs/heads/*)
        sym_count=$((sym_count + 1))
        rest=${field#ref: refs/heads/}
        [ -z "$rest" ] && invalid=1
        target=${field#ref: }
        ;;
      *)
        case "$field" in
          *[!0123456789abcdefABCDEF]*) invalid=1 ;;
          *)
            if [ "${#field}" -eq 40 ] || [ "${#field}" -eq 64 ]; then
              oid_count=$((oid_count + 1))
              remote_oid=$field
            else
              invalid=1
            fi
            ;;
        esac
        ;;
    esac
  done <<< "$remote_head"

  if [ "$invalid" -eq 0 ] && [ "$oid_count" -eq 0 ] && [ "$sym_count" -le 1 ]; then
    all_refs=$(git --git-dir="$d" ls-remote -- "$remote_target" 2>/dev/null) || {
      echo "HEAD_UNVERIFIED_REMOTE_UNREACHABLE"
      return 1
    }
    if [ -z "$all_refs" ]; then
      local_objects=$(git --git-dir="$d" count-objects -v 2>/dev/null | awk '/^(count|in-pack):/ { s += $2 } END { print s + 0 }')
      [ "${local_objects:-1}" = 0 ] && return 0
    fi
  fi

  if [ "$invalid" -ne 0 ] || [ "$sym_count" -ne 1 ] || [ "$oid_count" -ne 1 ] || [ -z "$target" ]; then
    echo "HEAD_UNVERIFIED_REMOTE_HEAD"
    return 1
  fi
  git check-ref-format "$target" >/dev/null 2>&1 || {
    echo "HEAD_UNVERIFIED_REMOTE_HEAD"
    return 1
  }
  local_oid=$(git --git-dir="$d" show-ref --verify --hash "$target" 2>/dev/null) || {
    echo "HEAD_UNVERIFIED_LOCAL_REF"
    return 1
  }
  remote_oid_lc=$(printf '%s' "$remote_oid" | tr 'ABCDEF' 'abcdef')
  local_oid_lc=$(printf '%s' "$local_oid" | tr 'ABCDEF' 'abcdef')
  [ "$local_oid_lc" = "$remote_oid_lc" ] || {
    echo "HEAD_UNVERIFIED_LOCAL_REF"
    return 1
  }
  git --git-dir="$d" symbolic-ref HEAD "$target" >/dev/null 2>&1 || {
    echo "HEAD_UNVERIFIED_UPDATE"
    return 1
  }
}

LOCK_FILE="${MIRROR_ROOT}/state/sync.lock"
if command -v flock >/dev/null 2>&1; then
  exec 9>"$LOCK_FILE"
  if ! flock -n 9; then
    echo "SYNC_BUSY: 镜像根目录正被另一同步/导入进程占用 (${LOCK_FILE})" >&2
    exit 75
  fi
elif command -v python3 >/dev/null 2>&1; then
  exec 9>"$LOCK_FILE"
  if ! python3 -c 'import fcntl,sys; fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)' 2>/dev/null; then
    echo "SYNC_BUSY: 镜像根目录正被另一同步/导入进程占用 (${LOCK_FILE})" >&2
    exit 75
  fi
fi

derive_repo_name() {
  local src="$1" clean base
  clean="${src%/}"
  clean="${clean%%\?*}"
  clean="${clean%%#*}"
  if [ -d "$src" ]; then
    clean="$(cd "$src" && pwd)"
  elif [[ "$clean" =~ ^[A-Za-z0-9._-]+@[^:/]+:.+ || ( ! "$clean" =~ ^(https?|ssh|git|file):// && ! "$clean" =~ ^[A-Za-z]:[\\/] && "$clean" =~ ^[A-Za-z0-9._-]+:[^/].* ) ]]; then
    clean="${clean#*:}"
  fi
  base="$(basename "$clean")"
  if [ "$base" = ".git" ]; then
    base="$(basename "$(dirname "$clean")")"
  fi
  base="${base%.git}"
  printf '%s\n' "$base"
}

IMPORTED=0
IMPORTED_CSV=""
for src in "${SOURCES[@]}"; do
  is_remote_url=0
  if [[ "$src" =~ ^(https?|ssh|git|file):// ]] || [[ "$src" =~ ^[^/[:space:]]+@[^:/[:space:]]+:.+ ]] || [[ ! "$src" =~ ^[A-Za-z]:[\\/] && "$src" =~ ^[A-Za-z0-9._-]+:[A-Za-z0-9._/-]+$ && ! -e "$src" ]]; then
    is_remote_url=1
  fi
  if [ "$is_remote_url" -eq 0 ]; then
    if [ ! -e "$src" ]; then
      echo "IMPORT_ERROR: 本地路径不存在: ${src}" >&2
      exit 1
    fi
    src="$(cd "$src" && pwd)"
    if ! git -C "$src" rev-parse --git-dir >/dev/null 2>&1; then
      echo "IMPORT_ERROR: 不是有效的 Git 仓库: ${src}" >&2
      exit 1
    fi
  fi

  repo_name="$(derive_repo_name "$src")"
  case "$repo_name" in
    ""|.|..|*/*|*[!A-Za-z0-9._-]*)
      echo "IMPORT_ERROR: 推导出的仓库名 '${repo_name}' 含非法字符（仅允许字母/数字/._-）" >&2
      exit 1
      ;;
  esac

  safe_src_disp="$(redact_url_userinfo "$src")"
  clean_origin_url="$(strip_url_userinfo "$src")"
  dest="${OWNER_DIR}/${repo_name}.git"
  if [ -d "$dest" ]; then
    existing_url="$(git --git-dir="$dest" remote get-url origin 2>/dev/null || true)"
    existing_clean="$(strip_url_userinfo "$existing_url")"
    if [ -n "$existing_url" ] && [ "$existing_url" != "$src" ] && [ "$existing_clean" != "$clean_origin_url" ]; then
      echo "IMPORT_ERROR: 目标裸镜像已存在且指向不同源 (${dest} -> $(redact_url_userinfo "$existing_url") != ${safe_src_disp})" >&2
      exit 1
    fi
    if [ -n "$existing_url" ] && [ "$existing_url" != "$existing_clean" ]; then
      if ! git --git-dir="$dest" remote set-url origin "$existing_clean" >/dev/null 2>&1; then
        echo "IMPORT_ERROR: 无法清理裸镜像 origin 中的凭据 URL: ${dest}" >&2
        exit 1
      fi
    fi
    echo "[update] ${OWNER}/${repo_name} (${dest})"
    git --git-dir="$dest" config gc.autoDetach false >/dev/null 2>&1 || true
    if [ "$clean_origin_url" != "$src" ]; then
      if ! git_err="$(git --git-dir="$dest" fetch --prune -- "$src" "+refs/*:refs/*" 2>&1)"; then
        printf '%s\n' "$(redact_url_userinfo "$git_err")" >&2
        exit 1
      fi
      head_remote="$src"
    else
      if ! git_err="$(git --git-dir="$dest" remote update --prune 2>&1)"; then
        printf '%s\n' "$(redact_url_userinfo "$git_err")" >&2
        exit 1
      fi
      head_remote="origin"
    fi
    if ! head_err="$(sync_imported_head "$dest" "$head_remote")"; then
      echo "IMPORT_ERROR: 无法验证或更新默认分支 HEAD (${dest}: ${head_err})" >&2
      exit 1
    fi
  else
    echo "[clone]  ${safe_src_disp} -> ${dest}"
    if ! git_err="$(git clone --mirror -- "$src" "$dest" 2>&1)"; then
      printf '%s\n' "$(redact_url_userinfo "$git_err")" >&2
      exit 1
    fi
    if [ "$clean_origin_url" != "$src" ]; then
      if ! git --git-dir="$dest" remote set-url origin "$clean_origin_url" >/dev/null 2>&1; then
        rm -rf "$dest"
        echo "IMPORT_ERROR: 无法清理新克隆裸镜像 origin 中的凭据 URL，已中止并移除: ${dest}" >&2
        exit 1
      fi
      head_remote="$src"
    else
      head_remote="origin"
    fi
    git --git-dir="$dest" config gc.autoDetach false >/dev/null 2>&1 || true
    if ! head_err="$(sync_imported_head "$dest" "$head_remote")"; then
      echo "IMPORT_ERROR: 无法验证克隆镜像的默认分支 HEAD (${dest}: ${head_err})" >&2
      exit 1
    fi
  fi
  IMPORTED=$((IMPORTED + 1))
  IMPORTED_CSV="${IMPORTED_CSV:+${IMPORTED_CSV},}${OWNER}/${repo_name}"
done

NOW_ISO="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
printf '%s\n' "$NOW_ISO" > "${MIRROR_ROOT}/last_sync"

INDEX_STATE="skipped"
PY_RUNNER="python3"
if [ -x "${PROJECT_DIR}/.venv/bin/python3" ]; then
  PY_RUNNER="${PROJECT_DIR}/.venv/bin/python3"
fi
if [ "$RUN_INDEX" -eq 1 ]; then
  echo "[index]  构建 SQLite FTS5 索引 (${MIRROR_ROOT}, owner=${OWNER}) ..."
  GITEA_MIRROR_ROOT="${MIRROR_ROOT}" GITEA_OWNERS="${OWNER}" \
    "$PY_RUNNER" "${PROJECT_DIR}/lib/indexer.py" --mirror-root "${MIRROR_ROOT}" -o "${OWNER}" --build --no-global-prune --only-repos "${IMPORTED_CSV}" 9>&-
  INDEX_STATE="ok"
fi
printf '%s\n' "$NOW_ISO" > "${MIRROR_ROOT}/state/last_ok"
printf 'time=%s ok=%d fail=0 total=%d degraded=0 enum_source=local cache_stale=0 sync_scope=targeted sync_status=ok index_status=%s\n' \
  "$NOW_ISO" "$IMPORTED" "$IMPORTED" "$INDEX_STATE" > "${MIRROR_ROOT}/state/last_status"

echo ""
echo "✅ 已就绪：共处理 ${IMPORTED} 个仓库（镜像根：${MIRROR_ROOT}，owner：${OWNER}）"
echo "可直接粘贴以下 MCP 配置到客户端（或查看 extras/clients/ 下的各宿主专属模板）："
python3 - "${PROJECT_DIR}" "${MIRROR_ROOT}" "${OWNER}" <<'PY'
import json
import os
import sys

for s in (sys.stdout, sys.stderr):
    if s is not None and hasattr(s, "reconfigure"):
        try:
            s.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

project, mirror, owner = sys.argv[1:4]
print(json.dumps({
    "mcpServers": {
        "gitea-search": {
            "command": "node",
            "args": [os.path.join(project, "bin", "mcp-server")],
            "env": {
                "GITEA_MIRROR_ROOT": mirror,
                "GITEA_OWNERS": owner,
            },
        }
    }
}, ensure_ascii=False, indent=2))
PY
