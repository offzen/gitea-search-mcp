#!/usr/bin/env bash
# ==============================================================================
# setup-macos.sh —— gitea-search-mcp 在 macOS 上的一键安装 + DSH 接入
#
# 与 Linux 版 setup.sh 的差异（macOS 特有）：
#   1. jieba 走独立 venv：系统 python3 是 Homebrew 装的，带 PEP-668 EXTERNALLY-MANAGED 标记，
#      `pip install --user` 会被拒。改用 venv + 项目自带的 GITEA_VENV_PATH 机制（兼容旧 GITQ_VENV_PATH）
#      （indexer.py 会把该 venv 的 site-packages 追加到 sys.path）。
#   2. 不装 /usr/local/bin 全局软链：macOS 的 /usr/local/bin 需要 sudo。
#      改为在 ~/bin 下建软链（若 PATH 里有），并提示用户。
#   3. 依赖检查增加 jq / zstd / node 绝对路径。
#
# 用法：
#   bash scripts/setup-macos.sh                # 安装 + 建索引
#   bash scripts/setup-macos.sh --install-dsh  # 额外把 MCP 写进 DSH profile
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"

MIRROR_ROOT="${GITEA_MIRROR_ROOT:-${GITEA_MIRROR_PATH:-${GITQ_MIRROR_ROOT:-$ROOT_DIR/mirror}}}"
OWNERS="${GITEA_OWNERS:-${GITEA_OWNER:-${GITQ_OWNER:-}}}"
VENV_DIR="${GITEA_VENV_PATH:-${GITQ_VENV_PATH:-${GITQ_VENV_DIR:-$ROOT_DIR/.venv}}}"
PROFILE="Auto"
INSTALL_DSH=0
while [ "$#" -gt 0 ]; do
  case "$1" in
    --install-dsh) INSTALL_DSH=1 ;;
    --profile) shift; PROFILE="${1:?--profile requires Auto, desktop, web, headless, or all}" ;;
    *) echo "Unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done
_valid_owners=()
IFS=',' read -r -a _owner_items <<< "$OWNERS"
for _o in "${_owner_items[@]+"${_owner_items[@]}"}"; do
  _o="$(printf '%s' "$_o" | sed 's/^[[:space:]]*//;s/[[:space:]]*$//')"
  [ -n "$_o" ] || continue
  _o_lc="$(printf '%s' "$_o" | tr 'A-Z' 'a-z')"
  case "$_o_lc" in
    myorg|example-org|your-org|your-owner)
      echo "CONFIG_ERROR: set GITEA_OWNERS to a real owner before installing." >&2
      exit 2
      ;;
  esac
  _valid_owners+=("$_o")
done
if [ "${#_valid_owners[@]}" -eq 0 ]; then
  echo "CONFIG_ERROR: set GITEA_OWNERS to a real owner before installing." >&2
  exit 2
fi

echo "=== gitea-search-mcp macOS 安装 ($ROOT_DIR) ==="

# ── 1. 依赖检查 ─────────────────────────────────────────────────────────────
echo -n "[1/6] 检查运行时依赖 ... "
missing=""
for c in python3 node git jq zstd npm; do
  command -v "$c" >/dev/null 2>&1 || missing="$missing $c"
done
if [ -n "$missing" ]; then
  echo "❌ 缺少:$missing"
  echo "   安装: brew install python3 node jq zstd"
  exit 1
fi
if ! node -e 'const [maj,min]=process.versions.node.split(".").map(Number); process.exit(maj>20||(maj===20&&min>=11)?0:1)'; then
  echo "❌ Node.js 版本过低 ($(node -v))，需 Node.js >= 20.11 (推荐 Node 22 LTS)"
  exit 1
fi
echo "✅ $(python3 --version | cut -d' ' -f2) / node $(node -v | cut -d' ' -f1) / $(git --version | cut -d' ' -f3) / jq / zstd"

# ── 2. SQLite FTS5 支持 ────────────────────────────────────────────────────
echo -n "[2/6] 检查 SQLite FTS5 ... "
if python3 -c "import sqlite3;c=sqlite3.connect(':memory:');c.execute('CREATE VIRTUAL TABLE t USING fts5(x)')" 2>/dev/null; then
  echo "✅"
else
  echo "❌ 当前 Python 的 SQLite 缺少 FTS5"
  exit 1
fi

# ── 3. jieba 装进独立 venv（绕过 PEP 668）──────────────────────────────────
echo -n "[3/6] 准备 jieba 中文分词 ... "
resolve_trusted_setup_venv_py() {
  python3 - "$ROOT_DIR" "$VENV_DIR" <<'PY'
import os, sys
root_dir, venv_dir = sys.argv[1], sys.argv[2]
sys.path.insert(0, os.path.join(root_dir, "lib"))
import config as _cfg
det = _cfg.resolve_trusted_venv_details(venv_dir)
if not det or not det.get("python_path"):
    sys.exit(1)
pip_cand = os.path.join(venv_dir, "bin", "pip")
if os.path.lexists(pip_cand) and not _cfg.is_trusted_venv_node(pip_cand, expect_dir=False):
    sys.exit(1)
print(det["python_path"])
PY
}
if python3 -c "import jieba" 2>/dev/null; then
  if [ -e "$VENV_DIR" ] || [ -L "$VENV_DIR" ]; then
    if ! resolve_trusted_setup_venv_py >/dev/null; then
      echo "❌ 检测到不受信的虚拟环境目录 (${VENV_DIR}：含软链、组/全局可写或非当前用户持有)，请删除后重试" >&2
      exit 1
    fi
  fi
  echo "✅ 系统 python 已装 jieba"
else
  VENV_PY=""
  if [ -e "$VENV_DIR" ] || [ -L "$VENV_DIR" ]; then
    if ! VENV_PY="$(resolve_trusted_setup_venv_py)"; then
      echo "❌ 检测到不受信的虚拟环境目录 (${VENV_DIR}：含软链、组/全局可写或非当前用户持有)，拒绝执行其解释器" >&2
      exit 1
    fi
  fi
  if [ -n "$VENV_PY" ] && "$VENV_PY" -c "import jieba" 2>/dev/null; then
    echo "✅ venv 已装 jieba ($VENV_DIR)"
  else
    if [ -z "$VENV_PY" ]; then
      python3 -m venv "$VENV_DIR"
      if ! VENV_PY="$(resolve_trusted_setup_venv_py)"; then
        echo "❌ 新建虚拟环境后未通过可信权限校验 ($VENV_DIR)" >&2
        exit 1
      fi
    fi
    "$VENV_PY" -m pip install --quiet --upgrade pip >/dev/null 2>&1 || true
    "$VENV_PY" -m pip install --quiet jieba
    echo "✅ 已装入 venv ($VENV_DIR)"
  fi
fi

# ── 4. Node 依赖（@modelcontextprotocol/sdk）──────────────────────────────
echo -n "[4/6] 安装 MCP SDK ... "
if [ -d "$ROOT_DIR/node_modules/@modelcontextprotocol/sdk" ]; then
  echo "✅ 已就绪"
else
  # npm cache 可能因权限失败，落到临时目录重试一次（完成后清理临时缓存目录）
  if ! (cd "$ROOT_DIR" && npm install --no-audit --no-fund --silent); then
    _npm_cache_tmp="$(umask 0077 && mktemp -d "${TMPDIR:-/tmp}/gts-npm-cache.XXXXXX")"
    _cleanup_setup_macos() {
      if [ -n "${_npm_cache_tmp:-}" ]; then rm -rf -- "$_npm_cache_tmp"; fi
    }
    trap '_cleanup_setup_macos' EXIT
    trap '_cleanup_setup_macos; exit 130' INT
    trap '_cleanup_setup_macos; exit 143' TERM
    (cd "$ROOT_DIR" && npm install --no-audit --no-fund --silent --cache "$_npm_cache_tmp")
    _cleanup_setup_macos
    _npm_cache_tmp=""
  fi
  echo "✅ 安装完成"
fi

# ── 5. 可执行权限 + 本地软链 ──────────────────────────────────────────────
echo -n "[5/6] 配置可执行权限与本地软链 ... "
chmod +x "$ROOT_DIR/bin/gts" "$ROOT_DIR/bin/mcp-server" "$ROOT_DIR/lib/indexer.py" \
         "$ROOT_DIR/lib/server.mjs" "$ROOT_DIR/scripts/dsh-session-health.mjs" \
         "$ROOT_DIR/scripts/setup-macos.sh"
ln -sf "$ROOT_DIR/bin/gts" "$ROOT_DIR/bin/gitq"
ln -sf "$ROOT_DIR/bin/gts" "$ROOT_DIR/bin/dsh-search"
ln -sf "$ROOT_DIR/bin/mcp-server" "$ROOT_DIR/bin/mcp-server-gitea-search"
# macOS: 往 ~/bin 放软链（用户自建目录，无需 sudo）
mkdir -p "$HOME/bin"
ln -sf "$ROOT_DIR/bin/gts" "$HOME/bin/gts"
ln -sf "$ROOT_DIR/bin/gts" "$HOME/bin/gitq"
ln -sf "$ROOT_DIR/bin/gts" "$HOME/bin/dsh-search"
ln -sf "$ROOT_DIR/bin/mcp-server" "$HOME/bin/mcp-server-gitea-search"
case ":$PATH:" in
  *":$HOME/bin:"*) echo "✅ ~/bin 已在 PATH" ;;
  *) echo "✅ 已建 ~/bin 软链（建议把 ~/bin 加入 PATH）" ;;
esac

# ── 6. 建索引 ──────────────────────────────────────────────────────────────
echo -n "[6/6] 构建 FTS5 索引 ... "
export GITEA_MIRROR_ROOT="$MIRROR_ROOT"
export GITEA_OWNERS="$OWNERS"
export GITEA_VENV_PATH="$VENV_DIR"
_has_mirror=0
for _o in "${_valid_owners[@]+"${_valid_owners[@]}"}"; do
  if [ -d "$MIRROR_ROOT/$_o" ] && [ -n "$(ls -A "$MIRROR_ROOT/$_o" 2>/dev/null)" ]; then
    _has_mirror=1
    break
  fi
done
if [ "$_has_mirror" -eq 1 ]; then
  python3 "$ROOT_DIR/lib/indexer.py" --build 2>&1 | tail -2
  echo "✅ 索引完成"
else
  echo "⚠️ 镜像目录为空，跳过（先按 docs/POST-INSTALL.md 显式同步；本安装器不支持 --make-demo）"
fi

cat <<EOF

=== 安装完成 ===

环境变量（写进 ~/.zshrc）：
  export GITEA_MIRROR_ROOT="$MIRROR_ROOT"
  export GITEA_OWNERS="$OWNERS"
  export GITEA_VENV_PATH="$VENV_DIR"

试一下：
  $ROOT_DIR/bin/gts --repos
  $ROOT_DIR/bin/gts -D "关键词"
  $ROOT_DIR/bin/gts "代码符号"

EOF

# ── 可选：写入显式选择的 DSH profile ─────────────────────────────────────
if [ "$INSTALL_DSH" = "1" ]; then
  echo "=== 接入 DSH profile ==="
  PROFILES_ROOT="${DSH_PROFILES_ROOT:-${DSH_HOME:-$HOME/.dsh}/profiles}"
  FOUND=()
  for f in "$PROFILES_ROOT"/*/cordis.patch.yml; do
    [ -f "$f" ] || continue
    FOUND+=("$(basename "$(dirname "$f")")")
  done
  case "$PROFILE" in
    all) TARGETS=("${FOUND[@]+"${FOUND[@]}"}") ;;
    Auto)
      [ "${#FOUND[@]}" -eq 1 ] || { echo "❌ Auto 需要恰好一个 profile；发现: ${FOUND[*]:-(none)}"; exit 2; }
      TARGETS=("${FOUND[0]}") ;;
    desktop|web|headless)
      [ -f "$PROFILES_ROOT/$PROFILE/cordis.patch.yml" ] || { echo "❌ 找不到 profile: $PROFILE"; exit 2; }
      TARGETS=("$PROFILE") ;;
    *) echo "❌ --profile 仅支持 Auto/desktop/web/headless/all"; exit 2 ;;
  esac
  NODE_BIN="$(command -v node)"
  for target in "${TARGETS[@]+"${TARGETS[@]}"}"; do
    python3 "$ROOT_DIR/scripts/profile-patch.py" \
      --file "$PROFILES_ROOT/$target/cordis.patch.yml" \
      --node "$NODE_BIN" --server "$ROOT_DIR/lib/server.mjs" --gts "$ROOT_DIR/bin/gts" \
      --mirror "$MIRROR_ROOT" --owners "$OWNERS" --venv "$VENV_DIR"
  done
  echo "✅ DSH profile 已更新；本脚本不会重启 DSH，请在用户批准的时机加载并做 MCP smoke。"
fi
