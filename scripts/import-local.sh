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
case "$OWNER" in
  ""|myorg|your-org|example-org|your-owner|.|..|*/*|*[[:cntrl:][:space:]]*)
    echo "CONFIG_ERROR: 非法或占位 owner 名称 '${OWNER}'；请用 --owner 指定有效名称（例如 local 或团队名）" >&2
    exit 2
    ;;
esac

mkdir -p "${MIRROR_ROOT}/${OWNER}" "${MIRROR_ROOT}/state"
MIRROR_ROOT="$(cd "${MIRROR_ROOT}" && pwd)"
OWNER_DIR="${MIRROR_ROOT}/${OWNER}"

derive_repo_name() {
  local src="$1" clean base
  clean="${src%/}"
  clean="${clean%%\?*}"
  clean="${clean%%#*}"
  if [ -d "$src" ]; then
    clean="$(cd "$src" && pwd)"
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
  if [[ ! "$src" =~ ^(https?|ssh|git|file):// && ! "$src" =~ ^[^/]+@[^:]+:.+ ]]; then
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

  dest="${OWNER_DIR}/${repo_name}.git"
  if [ -d "$dest" ]; then
    existing_url="$(git --git-dir="$dest" remote get-url origin 2>/dev/null || true)"
    if [ -n "$existing_url" ] && [ "$existing_url" != "$src" ]; then
      echo "IMPORT_ERROR: 目标裸镜像已存在且指向不同源 (${dest} -> ${existing_url} != ${src})" >&2
      exit 1
    fi
    echo "[update] ${OWNER}/${repo_name} (${dest})"
    git --git-dir="$dest" config gc.autoDetach false >/dev/null 2>&1 || true
    git --git-dir="$dest" remote update --prune
  else
    echo "[clone]  ${src} -> ${dest}"
    git clone --mirror -- "$src" "$dest"
    git --git-dir="$dest" config gc.autoDetach false >/dev/null 2>&1 || true
  fi
  IMPORTED=$((IMPORTED + 1))
  IMPORTED_CSV="${IMPORTED_CSV:+${IMPORTED_CSV},}${OWNER}/${repo_name}"
done

date -u +"%Y-%m-%dT%H:%M:%SZ" > "${MIRROR_ROOT}/last_sync"

if [ "$RUN_INDEX" -eq 1 ]; then
  echo "[index]  构建 SQLite FTS5 索引 (${MIRROR_ROOT}, owner=${OWNER}) ..."
  GITEA_MIRROR_ROOT="${MIRROR_ROOT}" GITEA_OWNERS="${OWNER}" \
    python3 "${PROJECT_DIR}/lib/indexer.py" --mirror-root "${MIRROR_ROOT}" -o "${OWNER}" --build --no-global-prune --only-repos "${IMPORTED_CSV}"
fi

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
