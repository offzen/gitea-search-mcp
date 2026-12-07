#!/bin/bash
# ─────────────────────────────────────────────────────────────────────────────
# gitea 全量镜像同步 (sync.sh)
#
# 目的：把私有 Gitea（git.example.com，全部仓在 myorg/ 名下）完整镜像到本机，
#       给 gitq / gitea-search MCP 一个「本地、可枚举、全分支」的检索面。
#       —— Gitea 服务端没开 repo indexer（app.ini 无 REPO_INDEXER_ENABLED），
#          所以网页/API 搜不到内容；镜像 + git grep 是唯一能搜全分支的路子。
#
# 用法：
#   sync.sh                 # 增量同步全部仓（新仓 clone --mirror，已有仓 remote update --prune）
#   sync.sh -q              # 安静模式（只报错和汇总），给 cron 用
#   sync.sh -j 12           # 并发度（默认 6）
#   sync.sh -r incidents    # 只同步指定仓（可重复给）
#   sync.sh --list          # 只列出源上的仓名，不下载
#
# 并发与退出码（v2.0.3）：
#   全局锁 $ROOT/state/sync.lock（flock；无 flock 时 mkdir 锁）——另一轮同步进行中则退出 75（SYNC_BUSY），
#   cron 不再需要外层 flock；0=全部成功；1=有仓失败/索引失败；2=参数/配置错误；75=同步忙。
#   远端空仓库（本地镜像也从未有过任何对象）视为成功，首次提交后下一轮自动纳入检索；
#   已有历史的镜像遇到远端被清空仍 fail closed。GITQ_EMPTY_REMOTE=fail 恢复「空远端一律失败」。
#   索引输出写入 $ROOT/state/index-last.log。
#
# 环境变量覆盖：GITEA_MIRROR_ROOT (或 GITQ_MIRROR_ROOT) / GITEA_OWNERS (或 GITQ_OWNER) /
#              GITQ_REMOTE / GITQ_JOBS / GITQ_ENUM(auto|api|ssh) /
#              GITQ_TRANSPORT(auto|ssh|https) / GITEA_TOKEN (或 GITQ_API_TOKEN) /
#              GITEA_URL (或 GITQ_API_BASE) / GITQ_SSH_HOST …
# 通用性：token 与 ssh 只需其一——枚举 auto 会 api→ssh 两路试；克隆 auto 先 ssh、
#         ssh 失败且有 token 时该仓改走 https（详见下方 GITQ_TRANSPORT 注释）。
#
# 状态文件：
#   $ROOT/state/last_status   每轮都写：time/host/ok/fail/total/dur/degraded/enum_source/cache_stale
#   $ROOT/state/last_ok       只在本轮全成功时刷新 ⇒ 巡检按它断言新鲜度（maxAgeHours）
#   $ROOT/last_sync           每轮刷新（保留兼容）
#   $ROOT/state/repos.cache   最近一次成功枚举的仓名（api/ssh 任一成功即刷新），
#                             供下次不可达时救急；超 $GITQ_CACHE_MAXAGE_H 标 cache_stale=1
# ─────────────────────────────────────────────────────────────────────────────
set -uo pipefail

for _sync_arg in "$@"; do
  if [ "$_sync_arg" = "-h" ] || [ "$_sync_arg" = "--help" ]; then
    sed -n '2,22p' "$0"
    exit 0
  fi
done

_sync_trim_ws() {
  local v="$1"
  v="${v#"${v%%[![:space:]]*}"}"
  v="${v%"${v##*[![:space:]]}"}"
  printf '%s' "$v"
}

GITEA_MIRROR_ROOT=$(_sync_trim_ws "${GITEA_MIRROR_ROOT:-}")
GITEA_MIRROR_PATH=$(_sync_trim_ws "${GITEA_MIRROR_PATH:-}")
GITQ_MIRROR_ROOT=$(_sync_trim_ws "${GITQ_MIRROR_ROOT:-}")
GITEA_OWNERS=$(_sync_trim_ws "${GITEA_OWNERS:-}")
GITEA_OWNER=$(_sync_trim_ws "${GITEA_OWNER:-}")
GITQ_OWNER=$(_sync_trim_ws "${GITQ_OWNER:-}")
GITEA_REMOTE=$(_sync_trim_ws "${GITEA_REMOTE:-}")
GITQ_REMOTE=$(_sync_trim_ws "${GITQ_REMOTE:-}")
GITEA_URL=$(_sync_trim_ws "${GITEA_URL:-}")
GITEA_API_BASE=$(_sync_trim_ws "${GITEA_API_BASE:-}")
GITQ_API_BASE=$(_sync_trim_ws "${GITQ_API_BASE:-}")
GITEA_GIT_USER=$(_sync_trim_ws "${GITEA_GIT_USER:-}")
GITQ_GIT_USER=$(_sync_trim_ws "${GITQ_GIT_USER:-}")

_SYNC_SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
if [ -f "$_SYNC_SELF_DIR/../lib/config.py" ]; then
  _SYNC_CFG_PY="${GITQ_PYTHON:-}"
  if [ -z "$_SYNC_CFG_PY" ] || [ ! -x "$_SYNC_CFG_PY" ]; then
    _SYNC_CFG_PY="$(command -v python3 2>/dev/null || command -v python 2>/dev/null || true)"
  fi
  if [ -n "$_SYNC_CFG_PY" ] && { [ "${GITEA_CONFIG_PREVALIDATED:-0}" != "1" ] || [ -n "${GITEA_SEARCH_CONFIG:-}" ]; }; then
    if _SYNC_CFG_OUT="$("$_SYNC_CFG_PY" - "$_SYNC_SELF_DIR/.." <<'SYNC_CFG_EOF'
import os, sys
proj = sys.argv[1]
sys.path.insert(0, os.path.join(proj, "lib"))
from config import resolve_config
cfg = resolve_config(project_dir=proj)
has_exp = bool((os.environ.get("GITEA_SEARCH_CONFIG") or "").strip())
if not cfg.get("valid"):
    errs = cfg.get("errors") or []
    non_owner_errs = [e for e in errs if e != "owners are not configured"]
    if non_owner_errs or has_exp:
        for e in errs:
            sys.stderr.write(f"CONFIG_ERROR: {e}\n")
        sys.exit(2)
if cfg.get("config_path"):
    def emit(k, v):
        s = str(v or "")
        if not s or "\n" in s or "\r" in s:
            return
        sys.stdout.write(f"{k}\t{s}\n")
    srcs = cfg.get("sources") or {}
    if srcs.get("mirror_root") not in (None, "default", "missing"):
        emit("mirror_root", cfg.get("mirror_root") or "")
    if cfg.get("owners"):
        emit("owners", ",".join(cfg["owners"]))
    gcfg = cfg.get("gitea") or {}
    gsrcs = gcfg.get("sources") or {}
    if gsrcs.get("url") and gsrcs.get("url") != "default":
        emit("url", gcfg.get("url") or "")
    if gsrcs.get("remote") and gsrcs.get("remote") != "default":
        emit("remote", gcfg.get("remote") or "")
    if gsrcs.get("git_user") and gsrcs.get("git_user") != "default":
        emit("git_user", gcfg.get("git_user") or "")
SYNC_CFG_EOF
)"; then
      while IFS='	' read -r _cfg_k _cfg_v; do
        [ -n "$_cfg_k" ] || continue
        case "$_cfg_k" in
          mirror_root)
            if [ -z "${GITEA_MIRROR_ROOT}${GITEA_MIRROR_PATH}${GITQ_MIRROR_ROOT}" ]; then
              GITEA_MIRROR_ROOT="$_cfg_v"
              export GITEA_MIRROR_ROOT
            fi
            ;;
          owners)
            if [ -z "${GITEA_OWNERS}${GITEA_OWNER}${GITQ_OWNER}" ]; then
              GITEA_OWNERS="$_cfg_v"
              export GITEA_OWNERS
            fi
            ;;
          url)
            if [ -z "${GITEA_URL}${GITEA_API_BASE}${GITQ_API_BASE}" ]; then
              GITEA_URL="$_cfg_v"
            fi
            ;;
          remote)
            if [ -z "${GITEA_REMOTE}${GITQ_REMOTE}" ]; then
              GITEA_REMOTE="$_cfg_v"
            fi
            ;;
          git_user)
            if [ -z "${GITEA_GIT_USER}${GITQ_GIT_USER}" ]; then
              GITEA_GIT_USER="$_cfg_v"
            fi
            ;;
        esac
      done <<SYNC_CFG_LINES
$_SYNC_CFG_OUT
SYNC_CFG_LINES
    else
      _sync_cfg_rc=$?
      exit "$_sync_cfg_rc"
    fi
  fi
fi

ROOT=${GITEA_MIRROR_ROOT:-${GITEA_MIRROR_PATH:-${GITQ_MIRROR_ROOT:-/srv/gitea-mirror}}}
RAW_OWNER=${GITEA_OWNERS:-${GITEA_OWNER:-${GITQ_OWNER:-myorg}}}
OWNER=$RAW_OWNER
REMOTE=${GITEA_REMOTE:-${GITQ_REMOTE:-gitea}}          # ~/.ssh/config 里的 ssh 别名
JOBS=${GITQ_JOBS:-6}
# 枚举源：
#   GITQ_ENUM=auto    → 先 api（有 token 就试，兼容 User 与 Org 端点）再 ssh（若配置了 GITQ_SSH_HOST）；任一成功即用
#   GITQ_ENUM=api     → 只走 Gitea HTTP API（需 GITEA_TOKEN / GITQ_API_TOKEN）
#   GITQ_ENUM=ssh     → 只走 ssh 管理端目录枚举（需配置 GITQ_SSH_HOST）
#   两路都失败 → 用缓存（state/repos.cache，若在 GITQ_CACHE_MAXAGE_H 内）→ 再退本地镜像目录
ENUM=${GITQ_ENUM:-auto}
API_BASE=${GITEA_URL:-${GITEA_API_BASE:-${GITQ_API_BASE:-https://git.example.com}}}
API_BASE=${API_BASE%/}
API_TOKEN=${GITEA_TOKEN:-${GITEA_API_TOKEN:-${GITQ_API_TOKEN:-}}}
if [ -z "$API_TOKEN" ]; then
  for _tf in "$(dirname "$(readlink -f "$0" 2>/dev/null || echo "$0")")/.sync-token" "/srv/gitea-tool/.sync-token" "$ROOT/.sync-token"; do
    if [ -s "$_tf" ]; then
      API_TOKEN=$(tr -d '\r\n ' < "$_tf" 2>/dev/null || true)
      break
    fi
  done
fi
SSH_ADMIN_HOST=${GITEA_SSH_HOST:-${GITQ_SSH_HOST:-}}
SSH_REPO_ROOT=${GITEA_SSH_REPO_ROOT:-${GITQ_SSH_REPO_ROOT:-/srv/git/repositories}}
SSH_GITEA_CONTAINER=${GITEA_SSH_CONTAINER:-${GITQ_SSH_CONTAINER:-}}
# 克隆/更新通道（token OR ssh 通用性）：
#   GITQ_TRANSPORT=auto  → 默认：有 ssh 别名用 ssh；仅当本轮 ssh 克隆失败且有 token 时，该仓改走 https
#   GITQ_TRANSPORT=ssh   → 强制 ssh（$REMOTE:$OWNER/x.git）
#   GITQ_TRANSPORT=https → 强制 https（用 $API_TOKEN 作密码：https://<user>:<token>@host/...）
#   —— token 与 ssh 只需其一即可完成镜像（https 只要 token，ssh 只要私钥）。
TRANSPORT=${GITQ_TRANSPORT:-auto}
GIT_USER=${GITEA_GIT_USER:-${GITQ_GIT_USER:-git}}           # https 通道的 Gitea 用户名（一般就是 git）

# 解析 HTTP(S) URL 为规范化 origin（小写 scheme://host[:port]，去掉默认端口与 userinfo）和路径前缀。
# 兼容 Bash 3.2：不使用 ${var,,}。
_parse_http_url_origin() {
  local raw="$1" rest scheme auth hostport path_part
  case "$raw" in
    [Hh][Tt][Tt][Pp]://*)
      scheme="http"
      rest="${raw#*://}"
      ;;
    [Hh][Tt][Tt][Pp][Ss]://*)
      scheme="https"
      rest="${raw#*://}"
      ;;
    *) return 1 ;;
  esac
  auth="${rest%%/*}"
  auth="${auth%%\?*}"
  auth="${auth%%#*}"
  hostport="${auth##*@}"
  hostport=$(printf '%s' "$hostport" | tr 'A-Z' 'a-z') || return 1
  [ -n "$hostport" ] || return 1
  if [ "$scheme" = "https" ]; then
    hostport="${hostport%:443}"
  elif [ "$scheme" = "http" ]; then
    hostport="${hostport%:80}"
  fi
  case "$rest" in
    */*)
      path_part="/${rest#*/}"
      path_part="${path_part%%\?*}"
      path_part="${path_part%%#*}"
      ;;
    *) path_part="" ;;
  esac
  printf '%s://%s\t%s\n' "$scheme" "$hostport" "$path_part"
}

EXPECTED_AUTH_ORIGIN=""
EXPECTED_AUTH_PATH_PREFIX=""
if _parsed_api=$(_parse_http_url_origin "$API_BASE"); then
  EXPECTED_AUTH_ORIGIN="${_parsed_api%%	*}"
  EXPECTED_AUTH_PATH_PREFIX="${_parsed_api#*	}"
  while [ "${EXPECTED_AUTH_PATH_PREFIX%/}" != "$EXPECTED_AUTH_PATH_PREFIX" ]; do
    EXPECTED_AUTH_PATH_PREFIX="${EXPECTED_AUTH_PATH_PREFIX%/}"
  done
fi
if [ -n "$EXPECTED_AUTH_ORIGIN" ]; then
  CACHE_SCOPE_API="${EXPECTED_AUTH_ORIGIN}${EXPECTED_AUTH_PATH_PREFIX}"
else
  CACHE_SCOPE_API="$API_BASE"
fi
_compute_owner_cache_file() {
  local _cur_owner="$1" _slug _hash
  _slug=$(printf '%s' "${CACHE_SCOPE_API#*://}_${_cur_owner}" | tr -cs 'A-Za-z0-9._-' '_' | sed 's/^_//;s/_$//')
  if [ -n "$EXPECTED_AUTH_PATH_PREFIX" ] && command -v cksum >/dev/null 2>&1; then
    _hash=$(printf '%s' "${CACHE_SCOPE_API}|${_cur_owner}" | cksum | awk '{print $1}')
    _slug="${_slug}_${_hash}"
  fi
  [ -n "$_slug" ] || _slug="default"
  printf '%s\n' "${GITQ_REPOS_CACHE:-$ROOT/state/repos.${_slug}.cache}"
}
CACHE_FILE=$(_compute_owner_cache_file "$OWNER")
CACHE_MAXAGE_H=${GITQ_CACHE_MAXAGE_H:-24}   # 缓存仓名列表最长可用小时数（超期只用于救急）
HOST=$(hostname -s 2>/dev/null || hostname 2>/dev/null || echo unknown)
export GIT_TERMINAL_PROMPT=0
# 固定 ssh 连接超时与禁用 ControlMaster 复用套接字，避免远端半死不活或并发 cron 卡死。
export GIT_SSH_COMMAND="ssh -o BatchMode=yes -o ControlMaster=no -o ControlPath=none -o ConnectTimeout=8 -o ServerAliveInterval=15 -o ServerAliveCountMax=3"

QUIET=0; LIST_ONLY=0; ONLY=(); DEGRADED=0
repos=()
while [ $# -gt 0 ]; do
  case "$1" in
    -q|--quiet) QUIET=1; shift ;;
    -j|--jobs)  JOBS=${2:?-j 需要一个数字}; shift 2 ;;
    -r|--repo)  ONLY+=("${2:?-r 需要一个仓名}"); shift 2 ;;
    --list|--list-only) LIST_ONLY=1; shift ;;
    -h|--help)  sed -n '2,22p' "$0"; exit 0 ;;
    *) echo "未知参数: $1（-h 看用法）" >&2; exit 2 ;;
  esac
done

_parsed_owners=()
_rem_owners="${RAW_OWNER},"
while [ -n "$_rem_owners" ]; do
  _part_o="${_rem_owners%%,*}"
  _rem_owners="${_rem_owners#*,}"
  _part_o="${_part_o#"${_part_o%%[![:space:]]*}"}"
  _part_o="${_part_o%"${_part_o##*[![:space:]]}"}"
  [ -n "$_part_o" ] || continue
  case "$_part_o" in
    .|..|*[!A-Za-z0-9._-]*)
      echo "CONFIG_ERROR: 非法 owner 名称: ${_part_o}" >&2
      exit 2
      ;;
  esac
  _dup_o=0
  for _existing_o in "${_parsed_owners[@]+"${_parsed_owners[@]}"}"; do
    if [ "$_existing_o" = "$_part_o" ]; then _dup_o=1; break; fi
  done
  [ "$_dup_o" -eq 0 ] && _parsed_owners+=("$_part_o")
done
if [ "${#_parsed_owners[@]}" -eq 0 ]; then
  echo "CONFIG_ERROR: GITEA_OWNERS 不能为空" >&2
  exit 2
fi

_raw_only=("${ONLY[@]+"${ONLY[@]}"}")
ONLY=()
for _raw_r in "${_raw_only[@]+"${_raw_only[@]}"}"; do
  _rem_r="${_raw_r},"
  while [ -n "$_rem_r" ]; do
    _part_r="${_rem_r%%,*}"
    _rem_r="${_rem_r#*,}"
    _part_r="${_part_r#"${_part_r%%[![:space:]]*}"}"
    _part_r="${_part_r%"${_part_r##*[![:space:]]}"}"
    [ -n "$_part_r" ] || continue
    case "$_part_r" in
      */*)
        _ro="${_part_r%%/*}"
        _rn="${_part_r#*/}"
        case "$_ro" in
          ""|.|..|*[!A-Za-z0-9._-]*)
            echo "CONFIG_ERROR: 非法仓库过滤参数: ${_part_r}" >&2
            exit 2
            ;;
        esac
        case "$_rn" in
          ""|.|..|*/*|*[!A-Za-z0-9._-]*)
            echo "CONFIG_ERROR: 非法仓库过滤参数: ${_part_r}" >&2
            exit 2
            ;;
        esac
        ;;
      .|..|*[!A-Za-z0-9._-]*)
        echo "CONFIG_ERROR: 非法仓库过滤参数: ${_part_r}" >&2
        exit 2
        ;;
    esac
    ONLY+=("$_part_r")
  done
done

MULTI_OWNER=0
if [ "${#_parsed_owners[@]}" -eq 1 ]; then
  OWNER="${_parsed_owners[0]}"
  CACHE_FILE=$(_compute_owner_cache_file "$OWNER")
  _norm_only=()
  for _item_r in "${ONLY[@]+"${ONLY[@]}"}"; do
    case "$_item_r" in
      */*)
        _item_o="${_item_r%%/*}"
        _item_n="${_item_r#*/}"
        if [ "$_item_o" != "$OWNER" ]; then
          echo "CONFIG_ERROR: -r ${_item_r} 不属于当前配置的 owner (${OWNER})" >&2
          exit 2
        fi
        _norm_only+=("$_item_n")
        ;;
      *)
        _norm_only+=("$_item_r")
        ;;
    esac
  done
  ONLY=("${_norm_only[@]+"${_norm_only[@]}"}")
else
  MULTI_OWNER=1
fi

# 兼容 bash 3.2（macOS 自带）：无 mapfile
_fill_repos() { repos=(); while IFS= read -r _lr; do [ -n "$_lr" ] && repos+=("$_lr"); done; }
# 审计 #6：统一超时包装 —— GNU timeout 默认会另建进程组（导致 MCP 取消时 kill(-gts_pid) 漏杀 git），
# 因此在首次调用 `_run_timeout` 时按需探测 GNU timeout `--foreground`（避免 --list-only API 枚举误触外部 timeout）；
# 支持时传入 `--foreground -k 5` 让 git 留在宿主进程组；不支持或无 GNU timeout（如 macOS）时使用同进程组软超时封装。
# 注意：watcher 子 shell 必须重定向 >/dev/null 2>&1 </dev/null 并在 trap 中终止内部 sleep，
# 否则在命令替换中 sleep 会继承 stdout 管道写端导致死等。
_shell_timeout() {
  local secs="$1"; shift
  "$@" <&0 &
  local pid=$!
  (
    trap 'kill -TERM "$spid" 2>/dev/null || true; exit 0' TERM INT
    sleep "$secs" >/dev/null 2>&1 &
    spid=$!
    if wait "$spid" 2>/dev/null; then
      kill -TERM "$pid" 2>/dev/null || true
      sleep 2 >/dev/null 2>&1 || true
      kill -9 "$pid" 2>/dev/null || true
    fi
  ) >/dev/null 2>&1 </dev/null &
  local watcher=$!
  local rc=0
  wait "$pid" 2>/dev/null || rc=$?
  kill -TERM "$watcher" 2>/dev/null || true
  wait "$watcher" 2>/dev/null || true
  return $rc
}
export -f _shell_timeout
if ! command -v timeout >/dev/null 2>&1; then
  timeout() {
    _shell_timeout "$@"
  }
  export -f timeout
fi
_run_timeout() {
  local secs="$1"; shift
  if [ -z "${_TIMEOUT_MODE:-}" ]; then
    if command -v timeout >/dev/null 2>&1 && command timeout --foreground 1 true >/dev/null 2>&1; then
      _TIMEOUT_MODE="gnu_fg"
    else
      _TIMEOUT_MODE="shell"
    fi
  fi
  if [ "$_TIMEOUT_MODE" = "gnu_fg" ]; then
    command timeout --foreground -k 5 "$secs" "$@"
  else
    _shell_timeout "$secs" "$@"
  fi
}
export -f _run_timeout
say() {
  [ "$QUIET" = 1 ] && return 0
  if [ "$LIST_ONLY" = 1 ]; then
    echo "$@" >&2
  else
    echo "$@"
  fi
}
log() {
  local _lf="${GITQ_LOG:-$ROOT/sync.log}" _ld=""
  _ld=$(dirname "$_lf") || return 0
  [ -n "$_ld" ] && [ -d "$_ld" ] && [ -w "$_ld" ] || return 0
  echo "$(date '+%F %T') [$HOST] $*" >> "$_lf"
}
export -f log
export HOST GITQ_LOG

# ── 1) 枚举仓名 ──────────────────────────────────────────────────────────────
# 权威来源两个，任一可用即可（token 与 ssh 通用性）：
#   api → Gitea HTTP API（支持 /api/v1/users/$OWNER/repos 与 /api/v1/orgs/$OWNER/repos）
#   ssh → 可选 ssh 管理端枚举仓库目录（需显式配置 GITQ_SSH_HOST）
# 缓存 = 最近一次成功枚举（任一来源），供本次不可达时救急（可能过期，见 cache_stale）。
ENUM_SOURCE=""        # 本轮实际用的来源：api / ssh / cache / disk / (empty=未枚举)
ENUM_ISSUE=""
CACHE_STALE=0         # 1 = 用的是过期缓存救急
_fetch_gitea_endpoint_repos() {
  local ep="$1" page=1 out rows tmp previous="" tmp_dir
  if [ -d "$ROOT" ] && [ -w "$ROOT" ]; then
    tmp_dir="$ROOT"
  else
    tmp_dir="${TMPDIR:-/tmp}"
  fi
  tmp=$(mktemp "$tmp_dir/.enum.api.XXXXXX") || return 1
  while :; do
    if [ -n "$API_TOKEN" ]; then
      # Use a here-string (not `printf ... | curl`) so `set -o pipefail` never fails with SIGPIPE (141)
      # when curl exits before draining stdin, while still keeping API_TOKEN out of process argv.
      out=$(curl -fsS --connect-timeout 8 --max-time 30 -H @- \
          "$API_BASE/api/v1/$ep?limit=50&page=$page" \
          <<< "Authorization: token $API_TOKEN" 2>/dev/null) || {
        rm -f "$tmp"
        [ "$page" -eq 1 ] && return 1
        return 2
      }
    else
      out=$(curl -fsS --connect-timeout 8 --max-time 30 \
          "$API_BASE/api/v1/$ep?limit=50&page=$page" 2>/dev/null) || {
        rm -f "$tmp"
        [ "$page" -eq 1 ] && return 1
        return 2
      }
    fi
    # Only a single, valid empty array proves the enumeration has ended.
    # Parse names and wiki flags once per page, including on jq 1.6.
    if ! rows=$(printf '%s' "$out" | jq -rs '
      if length != 1 or (.[0] | type) != "array" then error("invalid page")
      else .[0][] | if (.name | type) == "string" and (.name | length) > 0
        and (.name != ".") and (.name != "..")
        and (.name | test("^[A-Za-z0-9._-]+$"))
        then .name, (if .has_wiki == true then .name + ".wiki" else empty end)
        else error("invalid repository") end end'); then
      rm -f "$tmp"
      return 3
    fi
    [ -n "$rows" ] || break
    if [ "$rows" = "$previous" ]; then rm -f "$tmp"; return 4; fi
    if [ "$page" -gt 200 ]; then rm -f "$tmp"; return 5; fi
    previous=$rows
    printf '%s\n' "$rows" >> "$tmp" || { rm -f "$tmp"; return 1; }
    page=$((page + 1))
  done
  cat "$tmp"
  rm -f "$tmp"
}
list_from_gitea_api() {
  [ -n "$API_TOKEN" ] || [ "$ENUM" = "api" ] || return 1
  local got="" user_rc=0 org_rc=0
  got=$(_fetch_gitea_endpoint_repos "users/$OWNER/repos") || user_rc=$?
  if [ -z "$got" ]; then
    got=$(_fetch_gitea_endpoint_repos "orgs/$OWNER/repos") || org_rc=$?
    if [ -z "$got" ]; then
      # A broken later page must never be reclassified as an empty owner.
      [ "$user_rc" -lt 2 ] || return "$user_rc"
      [ "$org_rc" -lt 2 ] || return "$org_rc"
      [ "$user_rc" -eq 0 ] || [ "$org_rc" -eq 0 ] || return 1
      return 0
    fi
  fi
  printf '%s\n' "$got" | awk '!seen[$0]++'
}
list_from_gitea_ssh() {
  [ -n "$SSH_ADMIN_HOST" ] || return 1
  case "$SSH_REPO_ROOT" in
    ""|*[!A-Za-z0-9._/-]*) return 1 ;;
  esac
  local remote_cmd
  if [ -n "$SSH_GITEA_CONTAINER" ]; then
    case "$SSH_GITEA_CONTAINER" in
      *[!A-Za-z0-9._-]*) return 1 ;;
    esac
    remote_cmd="docker exec -- $SSH_GITEA_CONTAINER sh -c 'ls -d -- $SSH_REPO_ROOT/$OWNER/*.git'"
  else
    remote_cmd="ls -d -- $SSH_REPO_ROOT/$OWNER/*.git"
  fi
  _run_timeout 30 ssh -o ControlMaster=no -o ControlPath=none -o ConnectTimeout=8 -o BatchMode=yes -- "$SSH_ADMIN_HOST" "$remote_cmd" 2>/dev/null \
    | sed -e 's#.*/##' -e 's#\.git$##' | grep -E '^[A-Za-z0-9._-]+$' | grep -vxE '\.|\.\.'
}
list_from_cache() {
  [ -f "$CACHE_FILE" ] || return 1
  local header
  header=$(head -n 1 "$CACHE_FILE" 2>/dev/null || true)
  # 审计 #12：仅接受显式声明且与当前 owner + forge origin 一致的缓存；
  # 旧版无归属头或其它 owner/forge 的缓存一律拒绝，由调用方退回当前 owner 的磁盘清单。
  case "$header" in
    "# gitea repos cache; owner=${OWNER}; api=${CACHE_SCOPE_API};"*) ;;
    *) return 1 ;;
  esac
  grep -v '^#' "$CACHE_FILE" 2>/dev/null | grep -E '^[A-Za-z0-9._-]+$' | grep -vxE '\.|\.\.'
}
list_from_disk() {
  ls -d "$ROOT/$OWNER"/*.git 2>/dev/null | sed -e 's#.*/##' -e 's#\.git$##' | grep -E '^[A-Za-z0-9._-]+$' | grep -vxE '\.|\.\.'
}
# API 完整翻页后允许得到空仓单；其他来源的空输出继续回退。
# 只有成功的 API/SSH 枚举能替换缓存，切勿用中途失败的分页前缀覆盖上次完整清单。
try_enum() {
  local fn=$1 label=$2 got
  local rc=0
  got=$("$fn" 2>/dev/null) || rc=$?
  if [ "$rc" -ne 0 ]; then
    if [ "$label" = api ]; then
      case "$rc" in
        2) ENUM_ISSUE=page_fetch_failed ;;
        3) ENUM_ISSUE=invalid_page ;;
        4) ENUM_ISSUE=repeated_page ;;
        5) ENUM_ISSUE=page_limit ;;
      esac
    fi
    return 1
  fi
  [ "$label" = api ] || [ -n "$got" ] || return 1
  _fill_repos <<< "$got"
  ENUM_SOURCE=$label
  if [ "$label" = api ] || [ "$label" = ssh ]; then
    local cache_dir="" tmp_cache=""
    cache_dir=$(dirname "$CACHE_FILE") || cache_dir=""
    if [ -n "$cache_dir" ]; then
      mkdir -p "$cache_dir" 2>/dev/null || true
      tmp_cache=$(mktemp "$cache_dir/.repos.cache.XXXXXX" 2>/dev/null || true)
    fi
    if [ -n "$tmp_cache" ]; then
      if { echo "# gitea repos cache; owner=${OWNER}; api=${CACHE_SCOPE_API}; source=$label; at=$(date '+%F %T')"; printf '%s\n' "$got"; } \
        > "$tmp_cache" 2>/dev/null; then
        mv -f "$tmp_cache" "$CACHE_FILE" 2>/dev/null || rm -f "$tmp_cache"
      else
        rm -f "$tmp_cache"
      fi
    fi
    CACHE_STALE=0
  fi
  return 0
}
# 按 GITQ_ENUM 决定尝试顺序，成功则把仓名写入全局数组 repos。
resolve_repos() {
  local order=()
  case "$ENUM" in
    api) order=(api) ;;
    ssh) order=(ssh) ;;
    *)   order=(api ssh) ;;   # auto：先 api（有 token 才试）再 ssh
  esac
  for src in "${order[@]}"; do
    case "$src" in
      api) try_enum list_from_gitea_api api && return 0 ;;
      ssh) try_enum list_from_gitea_ssh ssh && return 0 ;;
    esac
  done
  # 两路都不可达 → 先试缓存（救急），再退本地磁盘
  if try_enum list_from_cache cache; then
    local age_h="" c_mtime="" now_s=""
    c_mtime=$(stat -c %Y "$CACHE_FILE" 2>/dev/null || stat -f %m "$CACHE_FILE" 2>/dev/null) || c_mtime=""
    now_s=$(date +%s 2>/dev/null) || now_s=""
    if [[ "$c_mtime" =~ ^[0-9]+$ ]] && [[ "$now_s" =~ ^[0-9]+$ ]] && [ "$c_mtime" -gt 0 ]; then
      age_h=$(awk -v m="$c_mtime" -v now="$now_s" 'BEGIN{printf "%d",(now-m)/3600}' 2>/dev/null) || age_h=""
    fi
    if [[ ! "$age_h" =~ ^-?[0-9]+$ ]]; then
      CACHE_STALE=1
      age_h="unknown"
      say "!! 枚举源不可达，用的是年龄未知的缓存（按过期处理，可能漏新仓）"
    elif [ "$age_h" -gt "$CACHE_MAXAGE_H" ]; then
      CACHE_STALE=1
      say "!! 枚举源不可达，用的是 ${age_h}h 前的缓存（超 ${CACHE_MAXAGE_H}h，可能漏新仓）"
    else
      say "!! 枚举源不可达，用的是 ${age_h}h 前的缓存（可能漏新仓）"
    fi
    log "WARN 枚举降级：用缓存(age=${age_h}h stale=$CACHE_STALE)"
    DEGRADED=1
    return 0
  fi
  if [ "$ENUM" = auto ]; then
    say "!! 无法枚举 Gitea 仓库（api/ssh 均不可达），退回本地镜像目录（新仓不会被发现）"
  else
    say "!! 无法枚举 Gitea 仓库（GITQ_ENUM=$ENUM 不可达），退回本地镜像目录（新仓不会被发现）"
  fi
  log "WARN 枚举失败，退回本地镜像目录"
  DEGRADED=1
  ENUM_SOURCE=disk
  _fill_repos <<< "$(list_from_disk)"
  [ ${#repos[@]} -gt 0 ]
}

# 多 owner --list：按 owner 依次枚举并输出 canonical owner/repo，不截断也不混同。
if [ "$MULTI_OWNER" -eq 1 ] && [ "$LIST_ONLY" = 1 ]; then
  _list_any=0
  for _mo in "${_parsed_owners[@]}"; do
    _mo_out=""
    _mo_rc=0
    _mo_out=$(GITEA_OWNERS="$_mo" GITEA_OWNER="$_mo" GITQ_OWNER="$_mo" bash "$0" -q --list) || _mo_rc=$?
    if [ "$_mo_rc" -eq 2 ]; then
      exit 2
    fi
    if [ -n "$_mo_out" ]; then
      while IFS= read -r _mo_repo; do
        [ -n "$_mo_repo" ] || continue
        printf '%s/%s\n' "$_mo" "$_mo_repo"
        _list_any=1
      done <<< "$_mo_out"
    fi
  done
  exit 0
fi

# 多 owner -r 预校验（在加锁前拒绝歧义或越界 owner/repo）
if [ "$MULTI_OWNER" -eq 1 ] && [ "${#ONLY[@]}" -gt 0 ]; then
  for _item_r in "${ONLY[@]}"; do
    case "$_item_r" in
      */*)
        _item_o="${_item_r%%/*}"
        _matched_o=0
        for _mo in "${_parsed_owners[@]}"; do
          if [ "$_mo" = "$_item_o" ]; then _matched_o=1; break; fi
        done
        if [ "$_matched_o" -eq 0 ]; then
          echo "CONFIG_ERROR: -r ${_item_r} 不在配置的 GITEA_OWNERS (${RAW_OWNER}) 中" >&2
          exit 2
        fi
        ;;
      *)
        _disk_hits=()
        _item_lc=$(printf '%s' "$_item_r" | tr 'A-Z' 'a-z')
        for _mo in "${_parsed_owners[@]}"; do
          for _cand_d in "$ROOT/$_mo"/*.git; do
            [ -e "$_cand_d" ] || [ -L "$_cand_d" ] || continue
            _cand_lc=$(basename "$_cand_d" .git | tr 'A-Z' 'a-z')
            if [ "$_cand_lc" = "$_item_lc" ]; then
              _disk_hits+=("$_mo")
              break
            fi
          done
        done
        if [ "${#_disk_hits[@]}" -gt 1 ]; then
          echo "AMBIGUOUS_REPO: 裸仓名 ${_item_r} 在多个 owner 下存在，请使用 owner/repo" >&2
          exit 2
        elif [ "${#_disk_hits[@]}" -eq 0 ]; then
          echo "AMBIGUOUS_REPO: 多 owner 模式下同步本地尚不存在的仓库 ${_item_r} 请使用 owner/repo" >&2
          exit 2
        fi
        ;;
    esac
  done
fi

# 审计 #10：非 --list 单 owner 模式下在枚举之前就建立镜像根与 owner/state 目录并验证可写，
# 避免纯 API 首次同步时因为 $ROOT 尚未创建导致枚举阶段 mktemp 失败而误报「没有可同步的仓」。
if [ "$MULTI_OWNER" -eq 0 ]; then
  if [ "$LIST_ONLY" != 1 ]; then
    if ! mkdir -p "$ROOT/$OWNER" "$ROOT/state" 2>/dev/null || [ ! -w "$ROOT" ] || [ ! -w "$ROOT/$OWNER" ]; then
      echo "MIRROR_ROOT_NOT_WRITABLE: 无法创建或写入镜像目录 ${ROOT}/${OWNER}" >&2
      exit 1
    fi
  fi

  if [ ${#ONLY[@]} -gt 0 ]; then
    repos=("${ONLY[@]}")
    ENUM_SOURCE=only
  elif [ "$LIST_ONLY" = 1 ]; then
    resolve_repos || _fill_repos <<< "$(list_from_disk)"
    printf '%s\n' "${repos[@]+"${repos[@]}"}"
    exit 0
  else
    if ! resolve_repos; then
      _fill_repos <<< "$(list_from_disk)"
    fi
  fi
  if [ ${#repos[@]} -eq 0 ] && [ "$ENUM_SOURCE" != api ]; then
    echo "没有可同步的仓" >&2
    if [ "${GITQ_DEFER_INDEX_AND_STATE:-0}" = "1" ]; then
      printf 'SYNC_CHILD_RESULT ok=0 fail=1 total=1 degraded=%d enum_source=%s cache_stale=%d enum_issue=%s sync_status=empty_failed failed_repos=\n' \
        "$DEGRADED" "${ENUM_SOURCE:-none}" "$CACHE_STALE" "${ENUM_ISSUE:-}"
    fi
    exit 1
  fi
else
  if ! mkdir -p "$ROOT/state" 2>/dev/null || [ ! -w "$ROOT" ]; then
    echo "MIRROR_ROOT_NOT_WRITABLE: 无法创建或写入镜像目录 ${ROOT}" >&2
    exit 1
  fi
fi

# ── 全局同步锁（2.0.3）──────────────────────────────────────────────────────
# cron 与 MCP `sync:true`（gts --sync）、或多个 agent 同时触发时，两轮同步会在同一批仓库上并发
# `git remote update`，并让后到的索引构建撞 IndexLock 而被记成「假失败」。抢不到锁即退出 75（SYNC_BUSY），
# 由调用方决定沿用当前镜像继续检索。
# 锁优先级：1) flock(1)；2) python3 fcntl.flock（同 fd 9 语义，进程退出自动释放）；
#          3) 加固后的 mkdir 目录锁（初始化窗口视作忙、校验归属后再回收/退出清理）。
SYNC_LOCK_DIR_HELD=""
SYNC_RECLAIM_DIR_HELD=""
SYNC_TAKEOVER_DIR_HELD=""
GITQ_ASKPASS=""
OUT=""
_OWN_WORKER_DIR=0
SYNC_LOCK_OWNER="$$:$(date +%s 2>/dev/null || echo 0):$RANDOM:$RANDOM"
_release_sync_takeover_dir() {
  if [ -n "$SYNC_TAKEOVER_DIR_HELD" ]; then
    local _cur_takeover
    _cur_takeover=$(cat "$SYNC_TAKEOVER_DIR_HELD/owner" 2>/dev/null || true)
    if [ "$_cur_takeover" = "$SYNC_LOCK_OWNER" ]; then
      rm -rf "$SYNC_TAKEOVER_DIR_HELD"
    fi
    SYNC_TAKEOVER_DIR_HELD=""
  fi
}
_release_sync_lock_dir() {
  if [ -n "${SYNC_RECLAIM_DIR_HELD:-}" ]; then
    local _cur_reclaim
    _cur_reclaim=$(cat "$SYNC_RECLAIM_DIR_HELD/owner" 2>/dev/null || true)
    if [ "$_cur_reclaim" = "$SYNC_LOCK_OWNER" ]; then
      rm -rf "$SYNC_RECLAIM_DIR_HELD"
    fi
    SYNC_RECLAIM_DIR_HELD=""
  fi
  if [ -n "${SYNC_LOCK_DIR_HELD:-}" ]; then
    local _cur_owner
    _cur_owner=$(cat "$SYNC_LOCK_DIR_HELD/owner" 2>/dev/null || true)
    if [ "$_cur_owner" = "$SYNC_LOCK_OWNER" ]; then
      rm -rf "$SYNC_LOCK_DIR_HELD"
    fi
    SYNC_LOCK_DIR_HELD=""
  fi
  _release_sync_takeover_dir
}
_cleanup_sync_resources() {
  trap '' INT TERM HUP
  if [ -n "${GITQ_WORKER_DIR:-}" ] && [ -d "${GITQ_WORKER_DIR}" ]; then
    local _w_iter=0 _w_alive=0 _w_step=1 _wf="" _wpid=""
    while [ "$_w_iter" -lt 60 ]; do
      _w_alive=0
      for _wf in "$GITQ_WORKER_DIR"/*; do
        [ -e "$_wf" ] || continue
        _wpid="${_wf##*/}"
        if kill -0 "$_wpid" 2>/dev/null; then
          _w_alive=1
          break
        else
          rm -f "$_wf" 2>/dev/null || true
        fi
      done
      [ "$_w_alive" -eq 0 ] && break
      if sleep 0.05 2>/dev/null; then
        _w_step=1
      else
        sleep 1 2>/dev/null || true
        _w_step=20
      fi
      _w_iter=$((_w_iter + _w_step))
    done
    if [ "${_OWN_WORKER_DIR:-0}" -eq 1 ]; then
      rm -rf "$GITQ_WORKER_DIR" 2>/dev/null || true
      GITQ_WORKER_DIR=""
      _OWN_WORKER_DIR=0
    fi
  fi
  [ -n "${OUT:-}" ] && rm -f "$OUT"
  [ -n "${GITQ_ASKPASS:-}" ] && rm -f "$GITQ_ASKPASS"
  _release_sync_lock_dir
}
trap '_cleanup_sync_resources' EXIT
trap '_cleanup_sync_resources; exit 130' INT
trap '_cleanup_sync_resources; exit 143' TERM
trap '_cleanup_sync_resources; exit 129' HUP
mkdir -p "$ROOT/state" 2>/dev/null || true
_lock_acquired=0
if [ "${GITQ_PARENT_LOCK_HELD:-0}" = "1" ]; then
  _lock_acquired=1
elif command -v flock >/dev/null 2>&1; then
  exec 9>"$ROOT/state/sync.lock" || { echo "SYNC_LOCK_FAILED: 无法创建同步锁 $ROOT/state/sync.lock" >&2; exit 1; }
  if ! flock -n 9; then
    echo "SYNC_BUSY: 另一轮同步正在进行（锁 ${ROOT}/state/sync.lock），本次不重复执行" >&2
    exit 75
  fi
  _lock_acquired=1
elif command -v perl >/dev/null 2>&1; then
  exec 9>"$ROOT/state/sync.lock" || { echo "SYNC_LOCK_FAILED: 无法创建同步锁 $ROOT/state/sync.lock" >&2; exit 1; }
  _perl_lock_res=$(perl -MFcntl=:flock -e 'open(my $fh, ">&=", 9) or exit 2; flock($fh, LOCK_EX|LOCK_NB) or do { print "FLOCK_BUSY\n"; exit 75 }; print "FLOCK_OK\n"' 2>/dev/null)
  _perl_lock_rc=$?
  if [ "$_perl_lock_res" = "FLOCK_BUSY" ] || [ "$_perl_lock_rc" -eq 75 ]; then
    echo "SYNC_BUSY: 另一轮同步正在进行（锁 ${ROOT}/state/sync.lock），本次不重复执行" >&2
    exit 75
  elif [ "$_perl_lock_res" = "FLOCK_OK" ]; then
    _lock_acquired=1
  fi
fi
if [ "$_lock_acquired" -ne 1 ] && command -v python3 >/dev/null 2>&1; then
  exec 9>"$ROOT/state/sync.lock" || { echo "SYNC_LOCK_FAILED: 无法创建同步锁 $ROOT/state/sync.lock" >&2; exit 1; }
  _py_lock_res=$(python3 -c '
import fcntl, sys
try:
    fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
    print("FLOCK_OK")
except BlockingIOError:
    print("FLOCK_BUSY")
    sys.exit(75)
' 2>/dev/null)
  _py_lock_rc=$?
  if [ "$_py_lock_res" = "FLOCK_BUSY" ] || [ "$_py_lock_rc" -eq 75 ]; then
    echo "SYNC_BUSY: 另一轮同步正在进行（锁 ${ROOT}/state/sync.lock），本次不重复执行" >&2
    exit 75
  elif [ "$_py_lock_res" = "FLOCK_OK" ]; then
    _lock_acquired=1
  fi
fi
if [ "$_lock_acquired" -ne 1 ]; then
  _lock_dir="$ROOT/state/sync.lock.d"
  _reclaim_dir="${_lock_dir}.reclaim"
  _lock_grace_s=15
  _lock_is_live_or_init() {
    local _d="$1" _p _m _now
    [ -d "$_d" ] || return 1
    _p=$(cat "$_d/pid" 2>/dev/null || true)
    case "$_p" in
      ''|*[!0-9]*|0) ;;
      *)
        if kill -0 "$_p" 2>/dev/null; then
          return 0
        fi
        ;;
    esac
    if [ -z "$_p" ]; then
      _m=$(stat -c %Y "$_d" 2>/dev/null || stat -f %m "$_d" 2>/dev/null || echo 0)
      _now=$(date +%s 2>/dev/null || echo 0)
      if [ "${_m:-0}" -gt 0 ] && [ $(( _now - _m )) -lt "$_lock_grace_s" ]; then
        return 0
      fi
    fi
    return 1
  }
  _parse_takeover_gen() {
    local _suf="$1"
    case "$_suf" in
      ''|*[!0-9]*) return 1 ;;
    esac
    _suf="${_suf#"${_suf%%[!0]*}"}"
    printf '%s\n' "${_suf:-0}"
  }
  _cleanup_orphan_takeover_dirs() {
    local _skip_base="${1:-}" _cand
    for _cand in "${_reclaim_dir}.takeover."*; do
      [ -d "$_cand" ] || continue
      [ "$_cand" = "$SYNC_TAKEOVER_DIR_HELD" ] && continue
      if [ -n "$_skip_base" ]; then
        case "$_cand" in
          "$_skip_base"|"$_skip_base".*) continue ;;
        esac
      fi
      if ! _lock_is_live_or_init "$_cand"; then
        rm -rf "$_cand"
      fi
    done
  }
  _reclaim_instance_token() {
    local _owner _identity
    [ -d "$_reclaim_dir" ] || return 1
    _owner=$(cat "$_reclaim_dir/owner" 2>/dev/null || true)
    if [ -n "$_owner" ]; then
      printf '%s\n' "${_owner//[^a-zA-Z0-9_.-]/_}"
    else
      _identity=$(stat -c '%i-%Y' "$_reclaim_dir" 2>/dev/null || stat -f '%i-%m' "$_reclaim_dir" 2>/dev/null) || return 1
      printf 'noowner-%s\n' "$_identity"
    fi
  }
  if mkdir "$_lock_dir" 2>/dev/null; then
    if [ -n "${GITQ_TEST_LOCK_PAUSE_FILE:-}" ]; then
      # 测试用受控屏障（仅当显式设置且目录锁路径生效时触发）
      _wait_i=0
      while [ -f "$GITQ_TEST_LOCK_PAUSE_FILE" ] && [ "$_wait_i" -lt 100 ]; do
        sleep 0.05
        _wait_i=$((_wait_i + 1))
      done
    fi
    if ! printf '%s\n' "$$" > "$_lock_dir/.pid.$$" ||
       ! mv -f "$_lock_dir/.pid.$$" "$_lock_dir/pid" ||
       ! printf '%s\n' "$SYNC_LOCK_OWNER" > "$_lock_dir/.owner.$$" ||
       ! mv -f "$_lock_dir/.owner.$$" "$_lock_dir/owner"; then
      rm -rf "$_lock_dir"
      echo "SYNC_BUSY: 无法初始化同步锁" >&2
      exit 75
    fi
    SYNC_LOCK_DIR_HELD="$_lock_dir"
    if [ ! -d "$_reclaim_dir" ]; then
      _cleanup_orphan_takeover_dirs
    fi
  else
    if _lock_is_live_or_init "$_lock_dir"; then
      echo "SYNC_BUSY: 另一轮同步正在进行或初始化锁（${_lock_dir}），本次不重复执行" >&2
      exit 75
    fi
    if [ -n "${GITQ_TEST_RECLAIM_PAUSE_FILE:-}" ]; then
      # 测试用受控屏障：让多个竞争者在都观察到同一陈旧锁后同步起跑
      [ -n "${GITQ_TEST_RECLAIM_READY_DIR:-}" ] && : > "${GITQ_TEST_RECLAIM_READY_DIR}/ready.$$"
      _wait_i=0
      while [ -f "$GITQ_TEST_RECLAIM_PAUSE_FILE" ] && [ "$_wait_i" -lt 200 ]; do
        sleep 0.05
        _wait_i=$((_wait_i + 1))
      done
    fi
    # 审计 #13：用独立的 .reclaim 原子目录锁串行化陈旧锁回收，并在拿到回收权后重新核对持有者，
    # 防止两个同时观察到死锁的同步者先后按固定路径 mv 移走对方刚建立的新锁。
    _takeover_base=""
    _takeover_gen=0
    if ! mkdir "$_reclaim_dir" 2>/dev/null; then
      _reclaim_token=$(_reclaim_instance_token) || _reclaim_token=""
      if [ -z "$_reclaim_token" ] || _lock_is_live_or_init "$_reclaim_dir"; then
        echo "SYNC_BUSY: 另一轮同步正在回收同步锁，本次不重复执行" >&2
        exit 75
      fi
      if [ -n "${GITQ_TEST_RECLAIM_STALE_PAUSE_FILE:-}" ]; then
        [ -n "${GITQ_TEST_RECLAIM_STALE_READY_DIR:-}" ] && : > "${GITQ_TEST_RECLAIM_STALE_READY_DIR}/ready.$$"
        _wait_i=0
        while [ -f "$GITQ_TEST_RECLAIM_STALE_PAUSE_FILE" ] && [ "$_wait_i" -lt 200 ]; do
          sleep 0.05
          _wait_i=$((_wait_i + 1))
        done
      fi
      _takeover_base="${_reclaim_dir}.takeover.${_reclaim_token}"
      _takeover_gen=0
      _takeover_has_existing=0
      for _cand in "$_takeover_base" "$_takeover_base".*; do
        [ -d "$_cand" ] || continue
        if [ "$_cand" = "$_takeover_base" ]; then
          _cand_gen=0
        else
          _cand_suf="${_cand#"$_takeover_base".}"
          _cand_gen=$(_parse_takeover_gen "$_cand_suf") || continue
        fi
        if _lock_is_live_or_init "$_cand"; then
          echo "SYNC_BUSY: 另一轮同步正在接管回收锁（${_cand}），本次不重复执行" >&2
          exit 75
        fi
        _takeover_has_existing=1
        if [ "$_cand_gen" -ge "$_takeover_gen" ]; then
          _takeover_gen=$((_cand_gen + 1))
        fi
      done
      if [ "$_takeover_has_existing" -eq 0 ]; then
        _takeover_dir="$_takeover_base"
      else
        _takeover_dir="${_takeover_base}.${_takeover_gen}"
      fi
      if [ -n "${GITQ_TEST_TAKEOVER_STALE_PAUSE_FILE:-}" ]; then
        [ -n "${GITQ_TEST_TAKEOVER_STALE_READY_DIR:-}" ] && : > "${GITQ_TEST_TAKEOVER_STALE_READY_DIR}/ready.$$"
        _wait_i=0
        while [ -f "$GITQ_TEST_TAKEOVER_STALE_PAUSE_FILE" ] && [ "$_wait_i" -lt 200 ]; do
          sleep 0.05
          _wait_i=$((_wait_i + 1))
        done
      fi
      if ! mkdir "$_takeover_dir" 2>/dev/null; then
        echo "SYNC_BUSY: 无法独占回收锁实例（${_takeover_dir}）" >&2
        exit 75
      fi
      if ! printf '%s\n' "$$" > "$_takeover_dir/.pid.$$" ||
         ! mv -f "$_takeover_dir/.pid.$$" "$_takeover_dir/pid" ||
         ! printf '%s\n' "$SYNC_LOCK_OWNER" > "$_takeover_dir/.owner.$$" ||
         ! mv -f "$_takeover_dir/.owner.$$" "$_takeover_dir/owner"; then
        rm -rf "$_takeover_dir"
        echo "SYNC_BUSY: 无法初始化回收接管锁" >&2
        exit 75
      fi
      SYNC_TAKEOVER_DIR_HELD="$_takeover_dir"
      for _cand in "$_takeover_base" "$_takeover_base".*; do
        [ -d "$_cand" ] || continue
        [ "$_cand" = "$_takeover_dir" ] && continue
        if [ "$_cand" = "$_takeover_base" ]; then
          _cand_gen=0
        else
          _cand_suf="${_cand#"$_takeover_base".}"
          _cand_gen=$(_parse_takeover_gen "$_cand_suf") || continue
        fi
        if [ "$_cand_gen" -gt "$_takeover_gen" ] || _lock_is_live_or_init "$_cand"; then
          echo "SYNC_BUSY: 回收锁接管权已被其它同步者取得，本次不重复执行" >&2
          exit 75
        fi
      done
      if _lock_is_live_or_init "$_reclaim_dir" || [ "$(_reclaim_instance_token)" != "$_reclaim_token" ]; then
        echo "SYNC_BUSY: 回收锁实例已变化，本次不重复执行" >&2
        exit 75
      fi
      _stale_reclaim="${_reclaim_dir}.stale.$$"
      if ! mv "$_reclaim_dir" "$_stale_reclaim" 2>/dev/null; then
        echo "SYNC_BUSY: 另一轮同步正在回收同步锁，本次不重复执行" >&2
        exit 75
      fi
      rm -rf "$_stale_reclaim"
      mkdir "$_reclaim_dir" 2>/dev/null || { echo "SYNC_BUSY: 无法获取回收锁" >&2; exit 75; }
    fi
    if ! printf '%s\n' "$SYNC_LOCK_OWNER" > "$_reclaim_dir/.owner.$$" ||
       ! mv -f "$_reclaim_dir/.owner.$$" "$_reclaim_dir/owner" ||
       ! printf '%s\n' "$$" > "$_reclaim_dir/.pid.$$" ||
       ! mv -f "$_reclaim_dir/.pid.$$" "$_reclaim_dir/pid"; then
      rm -rf "$_reclaim_dir"
      SYNC_RECLAIM_DIR_HELD=""
      echo "SYNC_BUSY: 无法初始化回收锁" >&2
      exit 75
    fi
    SYNC_RECLAIM_DIR_HELD="$_reclaim_dir"
    if [ -n "$_takeover_base" ]; then
      for _cand in "$_takeover_base" "$_takeover_base".*; do
        [ -d "$_cand" ] || continue
        [ "$_cand" = "$SYNC_TAKEOVER_DIR_HELD" ] && continue
        if [ "$_cand" = "$_takeover_base" ]; then
          _cand_gen=0
        else
          _cand_suf="${_cand#"$_takeover_base".}"
          _cand_gen=$(_parse_takeover_gen "$_cand_suf") || continue
        fi
        if [ "$_cand_gen" -lt "$_takeover_gen" ] && ! _lock_is_live_or_init "$_cand"; then
          rm -rf "$_cand"
        fi
      done
    fi
    _cleanup_orphan_takeover_dirs "$_takeover_base"
    _release_sync_takeover_dir
    if _lock_is_live_or_init "$_lock_dir"; then
      rm -rf "$_reclaim_dir"
      SYNC_RECLAIM_DIR_HELD=""
      echo "SYNC_BUSY: 同步锁已被其它同步者接管，本次不重复执行" >&2
      exit 75
    fi
    if [ -d "$_lock_dir" ]; then
      _stale_dir="${_lock_dir}.stale.$$"
      if ! mv "$_lock_dir" "$_stale_dir" 2>/dev/null; then
        rm -rf "$_reclaim_dir"
        SYNC_RECLAIM_DIR_HELD=""
        echo "SYNC_BUSY: 无法回收同步锁（其它同步者已接管）" >&2
        exit 75
      fi
      rm -rf "$_stale_dir"
    fi
    if ! mkdir "$_lock_dir" 2>/dev/null; then
      rm -rf "$_reclaim_dir"
      SYNC_RECLAIM_DIR_HELD=""
      echo "SYNC_BUSY: 无法获取同步锁" >&2
      exit 75
    fi
    if ! printf '%s\n' "$$" > "$_lock_dir/.pid.$$" ||
       ! mv -f "$_lock_dir/.pid.$$" "$_lock_dir/pid" ||
       ! printf '%s\n' "$SYNC_LOCK_OWNER" > "$_lock_dir/.owner.$$" ||
       ! mv -f "$_lock_dir/.owner.$$" "$_lock_dir/owner"; then
      rm -rf "$_lock_dir" "$_reclaim_dir"
      SYNC_RECLAIM_DIR_HELD=""
      echo "SYNC_BUSY: 无法初始化同步锁" >&2
      exit 75
    fi
    SYNC_LOCK_DIR_HELD="$_lock_dir"
    rm -rf "$_reclaim_dir"
    SYNC_RECLAIM_DIR_HELD=""
  fi
fi

_git_remote_url() {
  local d=$1 remote_name=$2 url=""
  url=$(git --git-dir="$d" remote get-url -- "$remote_name" 2>/dev/null || true)
  if [ -z "$url" ] && [ -f "$d/config" ]; then
    url=$(awk -v r="$remote_name" '
      /^\[/ { in_sec = ($0 == "[remote \"" r "\"]") }
      in_sec && /^[[:space:]]*url[[:space:]]*=/ {
        sub(/^[[:space:]]*url[[:space:]]*=[[:space:]]*/, "")
        sub(/[[:space:]]*$/, "")
        print; exit
      }
    ' "$d/config" 2>/dev/null || true)
  fi
  [ -n "$url" ] || return 1
  printf '%s\n' "$url"
}

# 审计 #4：仅当镜像 remote URL 是 HTTP(S) 且其规范化 origin（及可选路径前缀）严格匹配 API_BASE 时，
# 才允许为 git 挂载 HTTPS Token 凭据 helper；指向其它主机或非 HTTP(S) 协议的 remote 绝不递交凭据。
_remote_url_matches_api_origin() {
  local d=$1 remote_name=$2 url parsed u_origin u_path
  [ -n "${EXPECTED_AUTH_ORIGIN:-}" ] || return 1
  url=$(_git_remote_url "$d" "$remote_name") || return 1
  parsed=$(_parse_http_url_origin "$url") || return 1
  u_origin="${parsed%%	*}"
  u_path="${parsed#*	}"
  [ "$u_origin" = "$EXPECTED_AUTH_ORIGIN" ] || return 1
  if [ -n "${EXPECTED_AUTH_PATH_PREFIX:-}" ]; then
    case "$u_path" in
      "$EXPECTED_AUTH_PATH_PREFIX"|"$EXPECTED_AUTH_PATH_PREFIX"/*) ;;
      *) return 1 ;;
    esac
  fi
  return 0
}

_run_git_for_mirror() {
  local d=$1 remote_name=$2
  shift 2
  if [ -n "${API_TOKEN:-}" ] && [ -n "$remote_name" ] && _remote_url_matches_api_origin "$d" "$remote_name"; then
    run_git_with_https_auth "$@"
  else
    "$@"
  fi
}

# ── 2) 单仓同步 ──────────────────────────────────────────────────────────────
# fetch/clone 成功后，以远端明确声明且已抓取到本地的默认分支收敛 bare mirror HEAD。
# 只输出固定错误码，避免把可能含凭据的 remote URL / Git stderr 带进日志。
converge_default_head() {
  local d=$1 remotes remote_name="" remote_count=0 name
  local remote_head tab line field value target="" remote_oid="" local_oid
  local sym_count=0 oid_count=0 invalid=0 oid_len remote_oid_lc local_oid_lc all_refs local_objects

  remotes=$(git --git-dir="$d" remote 2>/dev/null) || {
    echo "HEAD_UNVERIFIED_REMOTE_LIST"
    return 1
  }
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    remote_count=$((remote_count + 1))
    remote_name=$name
  done <<< "$remotes"
  [ "$remote_count" -eq 1 ] || {
    echo "HEAD_UNVERIFIED_REMOTE_COUNT"
    return 1
  }

  remote_head=$(GIT_TERMINAL_PROMPT=0 _run_git_for_mirror "$d" "$remote_name" _run_timeout 300 \
      git --git-dir="$d" ls-remote --symref -- "$remote_name" HEAD 2>/dev/null) || {
    echo "HEAD_UNVERIFIED_REMOTE_UNREACHABLE"
    return 1
  }

  tab=$(printf '\t')
  while IFS= read -r line; do
    case "$line" in
      *"$tab"*) ;;
      *) continue ;;
    esac
    field=${line%%"$tab"*}
    value=${line#*"$tab"}
    [ "$value" = HEAD ] || continue
    case "$field" in
      "ref: refs/heads/"*)
        sym_count=$((sym_count + 1))
        target=${field#ref: }
        ;;
      *)
        case "$field" in
          *[!0123456789abcdefABCDEF]*) invalid=1 ;;
          *)
            oid_len=${#field}
            if [ "$oid_len" -eq 40 ] || [ "$oid_len" -eq 64 ]; then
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

  # 2.0.3：远端是「尚无提交的空仓库」（没有任何 ref；HEAD 要么不输出，要么只有未出生的符号引用）时，
  # 没有默认分支可收敛，视为成功。旧逻辑把它记成 FAIL head，导致每轮同步都失败、state/last_ok 永不刷新。
  if [ "$invalid" -eq 0 ] && [ "$oid_count" -eq 0 ] && [ "$sym_count" -le 1 ]; then
    all_refs=$(GIT_TERMINAL_PROMPT=0 _run_git_for_mirror "$d" "$remote_name" _run_timeout 300 \
        git --git-dir="$d" ls-remote -- "$remote_name" 2>/dev/null) || {
      echo "HEAD_UNVERIFIED_REMOTE_UNREACHABLE"
      return 1
    }
    if [ -z "$all_refs" ] && [ "${GITQ_EMPTY_REMOTE:-ok}" != fail ]; then
      # 仅当本地镜像从未有过任何对象（全新空仓库）才放行；若镜像里已有历史、而远端突然变空
      # （被清空 / 指错实例），仍然 fail closed 并保留原 HEAD（见 test/sync-default-head.test.mjs C4）。
      # GITQ_EMPTY_REMOTE=fail 可恢复 2.0.2 的「空远端一律失败」行为。
      local cnt_raw=""
      cnt_raw=$(git --git-dir="$d" count-objects -v 2>/dev/null) || {
        echo "HEAD_UNVERIFIED_LOCAL_SNAPSHOT"
        return 1
      }
      local_objects=$(printf '%s\n' "$cnt_raw" | awk '/^(count|in-pack):/ { s += $2 } END { print s + 0 }') || {
        echo "HEAD_UNVERIFIED_LOCAL_SNAPSHOT"
        return 1
      }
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
  if ! remote_oid_lc=$(printf '%s' "$remote_oid" | tr 'ABCDEF' 'abcdef') \
    || ! local_oid_lc=$(printf '%s' "$local_oid" | tr 'ABCDEF' 'abcdef') \
    || [ -z "$remote_oid_lc" ] || [ -z "$local_oid_lc" ]; then
    echo "HEAD_UNVERIFIED_LOCAL_REF"
    return 1
  fi
  [ "$local_oid_lc" = "$remote_oid_lc" ] || {
    echo "HEAD_UNVERIFIED_LOCAL_REF"
    return 1
  }

  git --git-dir="$d" symbolic-ref HEAD "$target" >/dev/null 2>&1 || {
    echo "HEAD_UNVERIFIED_UPDATE"
    return 1
  }
}

run_git_with_https_auth() {
  # 审计 #20：Git 2.25-2.30 不支持 GIT_CONFIG_COUNT；使用全版本兼容的 `git -c credential.useHttpPath=true`
  # 显式向 git（及其 git-remote-https 子进程）注入路径上下文，确保子路径部署的私有 forge 认证与路径校验均有效。
  # v2.0.7 A2（X-06）：token 路径在实际的 git 之后、子命令之前注入 `-c credential.helper=`，清空凭据助手列表：
  # 助手既不会先 `get` 出一份旧凭据绕过 askpass 的 origin 校验，也不会在认证成功后 `store` 持久化 token。
  local _args=() _injected=0 _arg
  for _arg in "$@"; do
    _args+=("$_arg")
    if [ "$_injected" -eq 0 ] && [ "$_arg" = "git" ]; then
      _args+=(-c credential.helper=)
      if [ -n "${EXPECTED_AUTH_PATH_PREFIX:-}" ]; then
        _args+=(-c credential.useHttpPath=true)
      fi
      _injected=1
    fi
  done
  if [ "$_injected" -ne 1 ]; then
    echo "CREDENTIAL_HELPER_FAILED: run_git_with_https_auth 需要 git 命令" >&2
    return 1
  fi
  GIT_ASKPASS="$GITQ_ASKPASS" GIT_ASKPASS_REQUIRE=force \
    GITQ_ASKPASS_USER="$GIT_USER" GITQ_ASKPASS_TOKEN="$API_TOKEN" \
    GITQ_ASKPASS_ORIGIN="$EXPECTED_AUTH_ORIGIN" \
    GITQ_ASKPASS_PATH_PREFIX="${EXPECTED_AUTH_PATH_PREFIX:-}" \
    "${_args[@]}"
}

_read_direct_symref_file() {
  local f="$1" raw="" sym_val="" link_target=""
  if [ -L "$f" ]; then
    link_target=$(readlink "$f" 2>/dev/null) || return 2
    case "$link_target" in
      refs/heads/.invalid) return 1 ;;
      refs/*)
        if git check-ref-format "$link_target" >/dev/null 2>&1; then
          printf '%s\n' "$link_target"
          return 0
        fi
        return 1
        ;;
    esac
    if [ -e "$f" ] && [ ! -r "$f" ]; then
      return 2
    fi
    return 1
  fi
  [ -e "$f" ] || return 1
  [ -f "$f" ] && [ -r "$f" ] || return 2
  raw=$(cat "$f" 2>/dev/null) || return 2
  case "$raw" in
    ref:*)
      sym_val="${raw#ref:}"
      sym_val="${sym_val#"${sym_val%%[![:space:]]*}"}"
      sym_val="${sym_val%"${sym_val##*[![:space:]]}"}"
      case "$sym_val" in
        ""|refs/heads/.invalid) return 1 ;;
      esac
      if git check-ref-format "$sym_val" >/dev/null 2>&1; then
        printf '%s\n' "$sym_val"
        return 0
      fi
      return 1
      ;;
  esac
  return 1
}

_snapshot_mirror_refs() {
  local gitdir="$1" resolved="" loose_files="" loose_syms="" loose_file="" refs_prefix="" rel_part="" rel_ref="" sym_t="" sym_rc=0 rt_b64="" rt_snap_tmp="" rt_b64_raw=""
  resolved=$(git --git-dir="$gitdir" for-each-ref --format='%(refname)	%(objectname)	%(symref)' 2>/dev/null) || return 1
  if [ -d "$gitdir/reftable" ]; then
    rt_snap_tmp=$(mktemp "${TMPDIR:-/tmp}/gts-rt-snap.XXXXXX") || return 1
    if ! tar -C "$gitdir" -cf "$rt_snap_tmp" reftable 2>/dev/null || [ ! -s "$rt_snap_tmp" ]; then
      rm -f "$rt_snap_tmp"
      return 1
    fi
    rt_b64_raw=$(base64 < "$rt_snap_tmp" 2>/dev/null) || { rm -f "$rt_snap_tmp"; return 1; }
    rm -f "$rt_snap_tmp"
    rt_b64=$(printf '%s' "$rt_b64_raw" | tr -d '\r\n') || return 1
    [ -n "$rt_b64" ] || return 1
    printf '#REFTABLE_B64#\t%s\n' "$rt_b64"
    if [ -n "$resolved" ]; then
      printf '%s\n' "$resolved"
    fi
    return 0
  fi
  if [ -d "$gitdir/refs" ]; then
    refs_prefix="$gitdir/refs/"
    loose_files=$(find "$gitdir/refs" \( -type f -o -type l \) 2>/dev/null) || return 1
    if [ -n "$loose_files" ]; then
      while IFS= read -r loose_file; do
        [ -n "$loose_file" ] || continue
        if [ ! -L "$loose_file" ] && [ -e "$loose_file" ] && [ ! -r "$loose_file" ]; then
          return 1
        fi
        rel_part=${loose_file#"$refs_prefix"}
        rel_ref="refs/$rel_part"
        git check-ref-format "$rel_ref" >/dev/null 2>&1 || continue
        sym_rc=0
        sym_t=$(_read_direct_symref_file "$loose_file") || sym_rc=$?
        [ "$sym_rc" -eq 2 ] && return 1
        [ -n "$sym_t" ] || continue
        loose_syms="${loose_syms}${loose_syms:+
}${rel_ref}	-	${sym_t}"
      done <<< "$loose_files"
    fi
  fi
  {
    if [ -n "$loose_syms" ]; then
      printf '%s\n' "$loose_syms"
    fi
    printf '%s\n' "---RESOLVED---"
    if [ -n "$resolved" ]; then
      printf '%s\n' "$resolved"
    fi
  } | awk -F '\t' '
    $0 == "---RESOLVED---" { in_res = 1; next }
    !in_res && $1 != "" { seen_sym[$1] = 1; print $0; next }
    in_res && $1 != "" && !($1 in seen_sym) { print $0 }
  ' || return 1
}

_restore_mirror_refs() {
  local gitdir="$1" snap="$2" sym_head="$3" head_oid="$4"
  local rb_rc=0 post_refs="" to_delete="" cur_ref="" direct_updates="" sym_pairs="" snap_ref="" snap_sym="" rt_b64="" rt_tmp=""
  local tab_ch
  tab_ch=$(printf '\t') || return 1
  rt_b64=$(awk -F '\t' '!done && $1 == "#REFTABLE_B64#" { print $2; done = 1 }' <<< "$snap") || return 1
  if [ -n "$rt_b64" ] || [ -d "$gitdir/reftable" ]; then
    [ -n "$rt_b64" ] || return 1
    rt_tmp=$(mktemp -d "${TMPDIR:-/tmp}/gts-rt-rb.XXXXXX") || return 1
    printf '%s' "$rt_b64" > "$rt_tmp/reftable.b64" || { rm -rf "$rt_tmp"; return 1; }
    if ! (base64 -d < "$rt_tmp/reftable.b64" > "$rt_tmp/reftable.tar" 2>/dev/null || base64 -D < "$rt_tmp/reftable.b64" > "$rt_tmp/reftable.tar" 2>/dev/null) \
      || ! tar -xf "$rt_tmp/reftable.tar" -C "$rt_tmp" 2>/dev/null \
      || [ ! -d "$rt_tmp/reftable" ]; then
      rm -rf "$rt_tmp"
      return 1
    fi
    rm -f "$rt_tmp/reftable.b64" "$rt_tmp/reftable.tar" 2>/dev/null || true
    rm -rf "$gitdir/reftable.rb_old" 2>/dev/null || true
    if [ -e "$gitdir/reftable" ] && ! mv "$gitdir/reftable" "$gitdir/reftable.rb_old" 2>/dev/null; then
      rm -rf "$rt_tmp"
      return 1
    fi
    if ! mv "$rt_tmp/reftable" "$gitdir/reftable" 2>/dev/null; then
      [ -d "$gitdir/reftable.rb_old" ] && mv "$gitdir/reftable.rb_old" "$gitdir/reftable" 2>/dev/null || true
      rm -rf "$rt_tmp"
      return 1
    fi
    rm -rf "$rt_tmp" "$gitdir/reftable.rb_old" 2>/dev/null || true
    git --git-dir="$gitdir" refs verify >/dev/null 2>&1 || return 1
    return 0
  fi
  post_refs=$(_snapshot_mirror_refs "$gitdir") || return 1
  to_delete=$(
    {
      if [ -n "$snap" ]; then
        printf '%s\n' "$snap"
      fi
      printf '%s\n' "---POST---"
      if [ -n "$post_refs" ]; then
        printf '%s\n' "$post_refs"
      fi
    } | awk -F '\t' '
      $0 == "---POST---" { in_post = 1; next }
      !in_post && $1 != "" && $1 != "#REFTABLE_B64#" {
        snap_kind[$1] = ($3 != "" ? "sym" : "dir")
        next
      }
      in_post && $1 != "" && $1 != "#REFTABLE_B64#" {
        cur_kind = ($3 != "" ? "sym" : "dir")
        sk = ($1 in snap_kind) ? snap_kind[$1] : "none"
        if (sk == "none" || sk != cur_kind) print $1
      }
    '
  ) || { rb_rc=1; to_delete=""; }
  if [ -n "$to_delete" ]; then
    while IFS= read -r cur_ref; do
      [ -n "$cur_ref" ] || continue
      git --git-dir="$gitdir" update-ref --no-deref -d "$cur_ref" >/dev/null 2>&1 || rb_rc=1
    done <<< "$to_delete"
  fi
  direct_updates=$(awk -F '\t' '$1 != "" && $1 != "#REFTABLE_B64#" && $2 != "" && $2 != "-" && $3 == "" { printf "update %s %s\n", $1, $2 }' <<< "$snap") || { rb_rc=1; direct_updates=""; }
  if [ -n "$direct_updates" ]; then
    printf '%s\n' "$direct_updates" | git --git-dir="$gitdir" update-ref --no-deref --stdin >/dev/null 2>&1 || rb_rc=1
  fi
  sym_pairs=$(awk -F '\t' '$1 != "" && $1 != "#REFTABLE_B64#" && $3 != "" { printf "%s\t%s\n", $1, $3 }' <<< "$snap") || { rb_rc=1; sym_pairs=""; }
  if [ -n "$sym_pairs" ]; then
    while IFS="$tab_ch" read -r snap_ref snap_sym; do
      [ -n "$snap_ref" ] && [ -n "$snap_sym" ] || continue
      git --git-dir="$gitdir" symbolic-ref "$snap_ref" "$snap_sym" >/dev/null 2>&1 || rb_rc=1
    done <<< "$sym_pairs"
  fi
  if [ -n "$sym_head" ]; then
    git --git-dir="$gitdir" symbolic-ref HEAD "$sym_head" >/dev/null 2>&1 || rb_rc=1
  elif [ -n "$head_oid" ]; then
    git --git-dir="$gitdir" update-ref --no-deref HEAD "$head_oid" >/dev/null 2>&1 || rb_rc=1
  fi
  return "$rb_rc"
}

_path_dev_ino() {
  local p="$1" out=""
  out=$(stat -c '%d:%i' -- "$p" 2>/dev/null || stat -f '%d:%i' -- "$p" 2>/dev/null || ls -di -- "$p" 2>/dev/null | awk 'NR==1 { print $1 }') || return 1
  if [ -n "$out" ]; then
    printf '%s\n' "$out"
    return 0
  fi
  return 1
}

_publish_staged_clone() {
  local src="$1" dst="$2" src_ino="" dst_ino="" _rem_path="" _pdir="" _py_cand="" _py_out=""
  [ -d "$src" ] && [ ! -L "$src" ] || return 1
  src_ino=$(_path_dev_ino "$src") || return 1
  [ ! -e "$dst" ] && [ ! -L "$dst" ] || return 1

  _rem_path="${PATH:-}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:"
  if [ -n "${GITQ_PYTHON:-}" ] && [ -x "${GITQ_PYTHON}" ]; then
    case "${GITQ_PYTHON}" in
      /*) _rem_path="${_rem_path}$(dirname "${GITQ_PYTHON}"):" ;;
    esac
  fi
  while [ -n "$_rem_path" ]; do
    _pdir="${_rem_path%%:*}"
    _rem_path="${_rem_path#*:}"
    case "$_pdir" in
      /*) ;;
      *) continue ;;
    esac
    for _py_cand in "$_pdir/python3" "$_pdir/python3.exe" "$_pdir/python.exe"; do
      [ -x "$_py_cand" ] || continue
      _py_out=$("$_py_cand" -c '
import ctypes, os, platform, sys
src_arg, dst_arg = sys.argv[1], sys.argv[2]
if sys.platform == "win32":
    fn = ctypes.windll.kernel32.MoveFileExW
    fn.argtypes = [ctypes.c_wchar_p, ctypes.c_wchar_p, ctypes.c_uint32]
    fn.restype = ctypes.c_int
    ok = fn(src_arg, dst_arg, 0) != 0
else:
    s, d = os.fsencode(src_arg), os.fsencode(dst_arg)
    libc = ctypes.CDLL(None, use_errno=True)
    if sys.platform == "darwin" and hasattr(libc, "renamex_np"):
        fn = libc.renamex_np
        fn.argtypes = [ctypes.c_char_p, ctypes.c_char_p, ctypes.c_uint]
        fn.restype = ctypes.c_int
        ok = fn(s, d, 4) == 0
    elif sys.platform.startswith("linux") and hasattr(libc, "renameat2"):
        fn = libc.renameat2
        fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
        fn.restype = ctypes.c_int
        ok = fn(-100, s, -100, d, 1) == 0
    elif sys.platform.startswith("linux") and hasattr(libc, "syscall"):
        nr = {"x86_64": 316, "amd64": 316, "aarch64": 276, "arm64": 276, "riscv64": 276, "loongarch64": 276}.get(platform.machine().lower())
        if nr is None:
            ok = False
        else:
            sc = libc.syscall
            sc.argtypes = [ctypes.c_long, ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint]
            sc.restype = ctypes.c_long
            ok = sc(nr, -100, s, -100, d, 1) == 0
    else:
        ok = False
sys.stdout.write("EXCL_OK\n" if ok else "EXCL_ERR\n")
sys.exit(0 if ok else 1)
' "$src" "$dst" 2>/dev/null || true)
      case "$_py_out" in
        *"EXCL_ERR"*)
          return 1
          ;;
        *"EXCL_OK"*)
          dst_ino=$(_path_dev_ino "$dst" 2>/dev/null || true)
          if [ ! -e "$src" ] && [ ! -L "$src" ] && [ -n "$dst_ino" ] && [ "$dst_ino" = "$src_ino" ] && [ -d "$dst" ] && [ ! -L "$dst" ]; then
            return 0
          fi
          return 1
          ;;
      esac
      if [ ! -d "$src" ] || [ -L "$src" ] || [ -e "$dst" ] || [ -L "$dst" ]; then
        return 1
      fi
    done
  done
  return 1
}

_sync_worker_trap() {
  local _sig_rc="${1:-0}"
  trap '' INT TERM HUP EXIT
  if [ "${_SYNC_TXN_MODE:-}" = "fetch" ] && [ -n "${_SYNC_TXN_DIR:-}" ] && [ -d "${_SYNC_TXN_DIR}" ]; then
    local _rb_msg="INTERRUPTED"
    if ! _restore_mirror_refs "$_SYNC_TXN_DIR" "${_SYNC_TXN_SNAP:-}" "${_SYNC_TXN_SYM_HEAD:-}" "${_SYNC_TXN_HEAD_OID:-}"; then
      _rb_msg="INTERRUPTED;ROLLBACK_FAILED"
    fi
    _SYNC_TXN_MODE=""
    [ -n "${_SYNC_TXN_REPO:-}" ] && echo "FAIL fetch ${_SYNC_TXN_REPO} :: ${_rb_msg}"
  elif [ "${_SYNC_TXN_MODE:-}" = "clone" ] && [ -n "${_SYNC_TXN_DIR:-}" ]; then
    rm -rf "${_SYNC_TXN_DIR}" 2>/dev/null || true
    _SYNC_TXN_MODE=""
    [ -n "${_SYNC_TXN_REPO:-}" ] && echo "FAIL clone ${_SYNC_TXN_REPO} :: INTERRUPTED"
  fi
  [ -n "${GITQ_WORKER_DIR:-}" ] && rm -f "${GITQ_WORKER_DIR}/$$" 2>/dev/null || true
  if [ "$_sig_rc" -ne 0 ]; then
    exit "$_sig_rc"
  fi
}

sync_one() {
  local r=$1
  # 注意：不要写 `local r=$1 d=$ROOT/$OWNER/$r.git` —— local/declare 会先把整行
  # 参数展开再赋值，$r 取到的是外层（未定义）的值，目录名会变成裸 ".git"（踩过）。
  local d="$ROOT/$OWNER/$r.git"
  local out rc=0 low lc cand action head_error
  local remote_name="" remote_count=0 rname remotes_out="" local_refs_snap="" local_objects=0 pre_refs="" pre_rc=0 prev_sym_head="" prev_head_oid=""
  _SYNC_TXN_MODE=""
  _SYNC_TXN_DIR=""
  _SYNC_TXN_SNAP=""
  _SYNC_TXN_SYM_HEAD=""
  _SYNC_TXN_HEAD_OID=""
  _SYNC_TXN_REPO="$r"
  trap '_sync_worker_trap 0' EXIT
  trap '_sync_worker_trap 130' INT
  trap '_sync_worker_trap 143' TERM
  trap '_sync_worker_trap 129' HUP
  case "$r" in
    ""|.|..|*[!A-Za-z0-9._-]*)
      echo "FAIL invalid $r :: INVALID_REPO_NAME"
      return 1
      ;;
  esac
  if [ ! -e "$d" ] && [ ! -L "$d" ]; then
    # 2026-10-14：历史镜像目录可能是大小写变体（API 给规范名，磁盘是早期按别的方式建的，
    # 如 ha-s3-env vs HA-s3-ENV）。大小写不敏感找现有目录并**原地更新**，避免每轮克隆出重复目录。
    lc=$(printf '%s' "$r" | tr 'A-Z' 'a-z') || return 1
    [ -n "$lc" ] || return 1
    for cand in "$ROOT/$OWNER"/*.git; do
      [ -e "$cand" ] || [ -L "$cand" ] || continue
      low=$(basename "$cand" .git | tr 'A-Z' 'a-z') || continue
      [ -n "$low" ] || continue
      if [ "$low" = "$lc" ]; then d="$cand"; break; fi
    done
  fi
  if [ ! -d "$d" ] && { [ -e "$d" ] || [ -L "$d" ]; }; then
    echo "FAIL clone $r :: DESTINATION_EXISTS_NOT_DIR"
    return 1
  fi
  local clone_stage_dir="" clone_dest="" work_d="$d"
  if [ -d "$d" ]; then
    action=fetch
    if ! remotes_out=$(git --git-dir="$d" remote 2>/dev/null); then
      echo "FAIL head $r :: HEAD_UNVERIFIED_REMOTE_LIST"
      return 1
    fi
    while IFS= read -r rname; do
      [ -n "$rname" ] || continue
      remote_count=$((remote_count + 1))
      remote_name=$rname
    done <<< "$remotes_out"
    # 审计 #19：非单 remote 镜像在任何远端写操作（remote update --prune）之前就 fail closed，
    # 避免把本地 refs 移动或修剪掉后再报错 HEAD_UNVERIFIED_REMOTE_COUNT。
    if [ "$remote_count" -ne 1 ]; then
      echo "FAIL head $r :: HEAD_UNVERIFIED_REMOTE_COUNT"
      return 1
    fi

    # 审计 #2：对已有历史仓，在破坏性 `remote update --prune` 之前先记录本地 ref 快照并核实远端是否已变空；
    # 若本地枚举失败或远端确已变空，直接 fail closed 而不执行 prune，避免把旧分支 ref 修剪掉导致历史检索和读取不可用。
    local local_cnt_raw="" local_has_refs=0 remote_has_refs=0 _rem_url="" head_sym_rc=0
    prev_sym_head=$(_read_direct_symref_file "$d/HEAD") || head_sym_rc=$?
    if [ "$head_sym_rc" -eq 2 ]; then
      echo "FAIL head $r :: HEAD_UNVERIFIED_LOCAL_SNAPSHOT"
      return 1
    fi
    if [ -z "$prev_sym_head" ]; then
      prev_sym_head=$(git --git-dir="$d" symbolic-ref --no-recurse -q HEAD 2>/dev/null || git --git-dir="$d" symbolic-ref -q HEAD 2>/dev/null || true)
    fi
    if [ -z "$prev_sym_head" ]; then
      prev_head_oid=$(git --git-dir="$d" rev-parse --verify -q HEAD 2>/dev/null || true)
    fi
    if ! local_refs_snap=$(_snapshot_mirror_refs "$d") \
      || ! local_cnt_raw=$(git --git-dir="$d" count-objects -v 2>/dev/null) \
      || ! local_has_refs=$(awk -F '\t' '$1 != "" && $1 != "#REFTABLE_B64#" { found = 1 } END { print found + 0 }' <<< "$local_refs_snap") \
      || ! local_objects=$(printf '%s\n' "$local_cnt_raw" | awk '/^(count|in-pack):/ { s += $2 } END { print s + 0 }'); then
      echo "FAIL head $r :: HEAD_UNVERIFIED_LOCAL_SNAPSHOT"
      return 1
    fi
    if [ -n "$remote_name" ] && { [ "$local_has_refs" -eq 1 ] || [ "${local_objects:-0}" != "0" ]; }; then
      pre_rc=0
      pre_refs=$(GIT_TERMINAL_PROMPT=0 _run_git_for_mirror "$d" "$remote_name" _run_timeout 300 \
        git --git-dir="$d" ls-remote -- "$remote_name" 2>/dev/null) || pre_rc=$?
      if [ "$pre_rc" -ne 0 ]; then
        echo "FAIL fetch $r :: preflight ls-remote failed (rc=$pre_rc)"
        return 1
      fi
      if ! remote_has_refs=$(awk '(length($1) == 40 || length($1) == 64) && $1 ~ /^[0-9a-fA-F]+$/ && $2 ~ /^refs\// { found = 1 } END { print found + 0 }' <<< "$pre_refs"); then
        echo "FAIL head $r :: HEAD_UNVERIFIED_REMOTE_HEAD"
        return 1
      fi
      if [ "$remote_has_refs" -ne 1 ]; then
        echo "FAIL head $r :: HEAD_UNVERIFIED_REMOTE_HEAD"
        return 1
      fi
    fi

    # 2.0.3 N8：fd 9（flock 同步锁）会被 git 子进程继承；自动 gc 若以守护进程脱离，会在 sync.sh 退出后继续占锁，
    # 让后续同步误报 SYNC_BUSY。把镜像库设为前台 gc（仍受下面 300s 超时约束）。写入仓库本地配置，与 Git 版本无关。
    git --git-dir="$d" config gc.autoDetach false >/dev/null 2>&1 || true
    _SYNC_TXN_DIR="$d"
    _SYNC_TXN_SNAP="$local_refs_snap"
    _SYNC_TXN_SYM_HEAD="$prev_sym_head"
    _SYNC_TXN_HEAD_OID="$prev_head_oid"
    _SYNC_TXN_MODE="fetch"
    if [ -n "${GITQ_WORKER_DIR:-}" ] && [ -d "${GITQ_WORKER_DIR}" ]; then
      : > "${GITQ_WORKER_DIR}/$$" 2>/dev/null || true
    fi
    if [ -n "$API_TOKEN" ] && [ -n "$remote_name" ]; then
      if _remote_url_matches_api_origin "$d" "$remote_name"; then
        out=$(run_git_with_https_auth _run_timeout 300 git --git-dir="$d" remote update --prune 2>&1) || rc=1
      else
        _rem_url=$(_git_remote_url "$d" "$remote_name" 2>/dev/null || true)
        case "$_rem_url" in
          [Hh][Tt][Tt][Pp]://*| [Hh][Tt][Tt][Pp][Ss]://*)
            log "WARN remote-origin-mismatch ${r}（已跳过 HTTPS 凭据绑定）"
            ;;
        esac
        out=$(_run_timeout 300 git --git-dir="$d" remote update --prune 2>&1) || rc=1
      fi
    else
      out=$(_run_timeout 300 git --git-dir="$d" remote update --prune 2>&1) || rc=1
    fi
    if [ "$rc" = 1 ]; then
      local _safe_fetch_out="$out"
      [ -n "$API_TOKEN" ] && _safe_fetch_out="${_safe_fetch_out//"$API_TOKEN"/[REDACTED]}"
      _safe_fetch_out=$(printf '%s' "$_safe_fetch_out" | sed -E 's#(://[^/@[:space:]]+:)[^/@[:space:]]+@#\1[REDACTED]@#g; s#(://)[^/:@[:space:]]+@#\1[REDACTED]@#g' | tail -2 | tr '\n' ' ')
      if ! _restore_mirror_refs "$d" "$local_refs_snap" "$prev_sym_head" "$prev_head_oid"; then
        _safe_fetch_out="${_safe_fetch_out};ROLLBACK_FAILED"
      fi
      _SYNC_TXN_MODE=""
      [ -n "${GITQ_WORKER_DIR:-}" ] && rm -f "${GITQ_WORKER_DIR}/$$" 2>/dev/null || true
      echo "FAIL fetch $r :: $_safe_fetch_out"
    fi
  else
    action=clone
    if ! mkdir -p "$ROOT/$OWNER" 2>/dev/null || [ ! -d "$ROOT/$OWNER" ] \
      || ! clone_stage_dir=$(mktemp -d "$ROOT/$OWNER/.clone-stage-${r}.XXXXXX" 2>/dev/null); then
      echo "FAIL clone $r :: STAGE_DIR_CREATE_FAILED"
      return 1
    fi
    clone_dest="$clone_stage_dir/repo.tmp"
    work_d="$clone_dest"
    _SYNC_TXN_DIR="$clone_stage_dir"
    _SYNC_TXN_MODE="clone"
    if [ -n "${GITQ_WORKER_DIR:-}" ] && [ -d "${GITQ_WORKER_DIR}" ]; then
      : > "${GITQ_WORKER_DIR}/$$" 2>/dev/null || true
    fi
    # 通道（token OR ssh 通用性）：ssh 优先；ssh 失败且有 token 时，该仓改走 http(s)。
    local scheme="${API_BASE%%://*}"
    [ "$scheme" = "$API_BASE" ] && scheme="https"
    local hostpart="${API_BASE#*://}"
    local host_auth="${hostpart%%/*}"
    local host_rest=""
    case "$hostpart" in
      */*) host_rest="/${hostpart#*/}" ;;
    esac
    hostpart="${host_auth##*@}${host_rest}"
    src_ssh="$REMOTE:$OWNER/$r.git"
    if [ -n "$API_TOKEN" ]; then
      src_https="$scheme://$GIT_USER@$hostpart/$OWNER/$r.git"
    else
      src_https="$scheme://$hostpart/$OWNER/$r.git"
    fi
    if [ "$TRANSPORT" = https ] && [ -n "$API_TOKEN" ]; then
      out=$(run_git_with_https_auth _run_timeout 300 git clone --mirror -q "$src_https" "$clone_dest" 2>&1) || rc=1
    elif [ "$TRANSPORT" = https ]; then
      out=$(_run_timeout 300 git clone --mirror -q "$src_https" "$clone_dest" 2>&1) || rc=1
    elif [ "$TRANSPORT" = auto ] && [ -n "$API_TOKEN" ]; then
      # 先试 ssh（网内快）；失败再试 https（token 兜底）
      out=$(_run_timeout 300 git clone --mirror -q "$src_ssh" "$clone_dest" 2>&1) || rc=1
      if [ $rc = 1 ]; then
        rm -rf "$clone_dest" 2>/dev/null || true
        log "INFO clone $r 经 ssh 失败，改走 https(token)"
        # 审计 #11：必须先清零 rc，按最后一次实际尝试（HTTPS 回退）决定成败，成功后继续 HEAD 校验。
        rc=0
        out=$(run_git_with_https_auth _run_timeout 300 git clone --mirror -q "$src_https" "$clone_dest" 2>&1) || rc=1
      fi
    else
      out=$(_run_timeout 300 git clone --mirror -q "$src_ssh" "$clone_dest" 2>&1) || rc=1
    fi
    if [ "$rc" = 1 ]; then
      rm -rf "$clone_stage_dir" 2>/dev/null || true
      _SYNC_TXN_MODE=""
      [ -n "${GITQ_WORKER_DIR:-}" ] && rm -f "${GITQ_WORKER_DIR}/$$" 2>/dev/null || true
      local _safe_clone_out="$out"
      [ -n "$API_TOKEN" ] && _safe_clone_out="${_safe_clone_out//"$API_TOKEN"/[REDACTED]}"
      _safe_clone_out=$(printf '%s' "$_safe_clone_out" | sed -E 's#(://[^/@[:space:]]+:)[^/@[:space:]]+@#\1[REDACTED]@#g; s#(://)[^/:@[:space:]]+@#\1[REDACTED]@#g' | tail -2 | tr '\n' ' ')
      echo "FAIL clone $r :: $_safe_clone_out"
    fi
  fi
  if [ "$rc" -eq 0 ] && [ "$action" = clone ] && [ -d "$work_d" ]; then
    git --git-dir="$work_d" config gc.autoDetach false >/dev/null 2>&1 || true
  fi
  if [ "$rc" -eq 0 ]; then
    if head_error=$(converge_default_head "$work_d"); then
      if [ "$action" = clone ]; then
        if ! _publish_staged_clone "$clone_dest" "$d"; then
          rm -rf "$clone_stage_dir" 2>/dev/null || true
          _SYNC_TXN_MODE=""
          [ -n "${GITQ_WORKER_DIR:-}" ] && rm -f "${GITQ_WORKER_DIR}/$$" 2>/dev/null || true
          if [ -e "$d" ] || [ -L "$d" ]; then
            echo "FAIL clone $r :: DESTINATION_CONFLICT"
          else
            echo "FAIL clone $r :: PUBLISH_EXCLUSIVE_RENAME_FAILED"
          fi
          return 1
        fi
        _SYNC_TXN_MODE=""
        rm -rf "$clone_stage_dir" 2>/dev/null || true
      fi
      _SYNC_TXN_MODE=""
      [ -n "${GITQ_WORKER_DIR:-}" ] && rm -f "${GITQ_WORKER_DIR}/$$" 2>/dev/null || true
      echo "ok   $action $r"
    else
      # 审计 #2（竞态兜底）：若远端在预检后、fetch 期间变更或变空导致 HEAD 无法核验，按抓取前快照完整回滚本地引用并检查回滚状态；
      # 新克隆仓若 HEAD 校验失败，仅移除 mktemp 专属临时目录，绝不触碰最终目标路径。
      if [ "$action" = fetch ]; then
        if ! _restore_mirror_refs "$d" "$local_refs_snap" "$prev_sym_head" "$prev_head_oid"; then
          head_error="${head_error};ROLLBACK_FAILED"
        fi
      elif [ "$action" = clone ] && [ -n "$clone_stage_dir" ]; then
        rm -rf "$clone_stage_dir" 2>/dev/null || true
      fi
      _SYNC_TXN_MODE=""
      [ -n "${GITQ_WORKER_DIR:-}" ] && rm -f "${GITQ_WORKER_DIR}/$$" 2>/dev/null || true
      echo "FAIL head $r :: $head_error"
      rc=1
    fi
  fi
  return $rc
}
export -f _parse_http_url_origin _git_remote_url _remote_url_matches_api_origin _run_git_for_mirror
export -f converge_default_head run_git_with_https_auth _read_direct_symref_file _snapshot_mirror_refs _restore_mirror_refs _path_dev_ino _publish_staged_clone _sync_worker_trap sync_one
export ROOT OWNER REMOTE TRANSPORT API_TOKEN GIT_USER API_BASE GITQ_EMPTY_REMOTE
export EXPECTED_AUTH_ORIGIN EXPECTED_AUTH_PATH_PREFIX

GITQ_ASKPASS=$(mktemp "$ROOT/.git-askpass.XXXXXX") || {
  echo "CREDENTIAL_HELPER_FAILED: 无法创建 Git askpass" >&2
  exit 1
}
chmod 700 "$GITQ_ASKPASS" || {
  rm -f "$GITQ_ASKPASS"
  echo "CREDENTIAL_HELPER_FAILED: 无法保护 Git askpass" >&2
  exit 1
}
cat > "$GITQ_ASKPASS" <<'ASKPASS_EOF' || {
#!/bin/sh
# 审计 #4：仅向严格匹配 GITQ_ASKPASS_ORIGIN（及可选路径前缀）的 Git Username/Password 提示提供凭据；
# 未知提示、跨主机、跨协议（http vs https）或越界路径一律静默拒绝（无输出且退出 1）。
prompt="$1"
kind=""
case "$prompt" in
  "Username for '"*"'"*) kind="user" ;;
  "Password for '"*"'"*) kind="pass" ;;
  *) exit 1 ;;
esac
rest="${prompt#*\'}"
url="${rest%%\'*}"
[ -n "$url" ] && [ -n "${GITQ_ASKPASS_ORIGIN:-}" ] || exit 1
case "$url" in
  [Hh][Tt][Tt][Pp]://*) scheme="http"; body="${url#*://}" ;;
  [Hh][Tt][Tt][Pp][Ss]://*) scheme="https"; body="${url#*://}" ;;
  *) exit 1 ;;
esac
auth="${body%%/*}"
auth="${auth%%\?*}"
auth="${auth%%#*}"
hostport=$(printf '%s' "${auth##*@}" | tr 'A-Z' 'a-z')
[ -n "$hostport" ] || exit 1
if [ "$scheme" = "https" ]; then
  hostport="${hostport%:443}"
elif [ "$scheme" = "http" ]; then
  hostport="${hostport%:80}"
fi
origin="${scheme}://${hostport}"
[ "$origin" = "$GITQ_ASKPASS_ORIGIN" ] || exit 1
if [ -n "${GITQ_ASKPASS_PATH_PREFIX:-}" ]; then
  case "$body" in
    */*)
      upath="/${body#*/}"
      upath="${upath%%\?*}"
      upath="${upath%%#*}"
      case "$upath" in
        "$GITQ_ASKPASS_PATH_PREFIX"|"$GITQ_ASKPASS_PATH_PREFIX"/*) ;;
        *) exit 1 ;;
      esac
      ;;
    *) exit 1 ;;
  esac
fi
if [ "$kind" = "user" ]; then
  printf '%s\n' "$GITQ_ASKPASS_USER"
else
  printf '%s\n' "$GITQ_ASKPASS_TOKEN"
fi
ASKPASS_EOF
  rm -f "$GITQ_ASKPASS"
  echo "CREDENTIAL_HELPER_FAILED: 无法写入 Git askpass" >&2
  exit 1
}
export GITQ_ASKPASS
if [ -z "${GITQ_WORKER_DIR:-}" ] || [ ! -d "${GITQ_WORKER_DIR}" ]; then
  GITQ_WORKER_DIR=$(mktemp -d "${TMPDIR:-/tmp}/gitq-workers.XXXXXX" 2>/dev/null || mktemp -d "$ROOT/state/.workers.XXXXXX") || {
    echo "SYNC_EXECUTOR_FAILED: 无法创建工作进程跟踪目录" >&2
    exit 1
  }
  _OWN_WORKER_DIR=1
fi
export GITQ_WORKER_DIR

case "$JOBS" in
  ''|*[!0-9]*|0)
    echo "CONFIG_ERROR: GITQ_JOBS/-j 必须是正整数" >&2
    exit 2
    ;;
esac

start=$(date +%s)
fail=0
ok=0
total_repos=0
sync_status=ok
failed_repos=""
target_repos_csv=""
owners_failed_csv=""

if [ "$MULTI_OWNER" -eq 1 ]; then
  # 2.0.4 A2：在单一全局同步锁保护下按 owner 顺序复用单 owner 同步引擎，最后统一执行一次增量索引与状态落盘。
  for _mo in "${_parsed_owners[@]}"; do
    _child_args=(-j "$JOBS")
    [ "$QUIET" = 1 ] && _child_args+=(-q)
    if [ "${#ONLY[@]}" -gt 0 ]; then
      _mo_only=()
      for _item_r in "${ONLY[@]}"; do
        case "$_item_r" in
          */*)
            if [ "${_item_r%%/*}" = "$_mo" ]; then
              _mo_only+=("${_item_r#*/}")
            fi
            ;;
          *)
            _item_lc=$(printf '%s' "$_item_r" | tr 'A-Z' 'a-z')
            for _cand_d in "$ROOT/$_mo"/*.git; do
              [ -e "$_cand_d" ] || [ -L "$_cand_d" ] || continue
              _cand_lc=$(basename "$_cand_d" .git | tr 'A-Z' 'a-z')
              if [ "$_cand_lc" = "$_item_lc" ]; then
                _mo_only+=("$(basename "$_cand_d" .git)")
                break
              fi
            done
            ;;
        esac
      done
      [ "${#_mo_only[@]}" -gt 0 ] || continue
      for _mr in "${_mo_only[@]}"; do
        _child_args+=(-r "$_mr")
        target_repos_csv="${target_repos_csv:+${target_repos_csv},}${_mo}/${_mr}"
      done
    fi
    _child_out=""
    _child_rc=0
    _child_out=$(
      GITEA_OWNERS="$_mo" GITEA_OWNER="$_mo" GITQ_OWNER="$_mo" \
      GITQ_PARENT_LOCK_HELD=1 GITQ_DEFER_INDEX_AND_STATE=1 \
      bash "$0" "${_child_args[@]}"
    ) || _child_rc=$?
    _child_rec=""
    while IFS= read -r _cline; do
      case "$_cline" in
        SYNC_CHILD_RESULT\ *) _child_rec="${_cline#SYNC_CHILD_RESULT }" ;;
        *) [ "$QUIET" = 1 ] || printf '%s\n' "$_cline" ;;
      esac
    done <<< "$_child_out"
    if [ -n "$_child_rec" ]; then
      _c_ok=0; _c_fail=0; _c_tot=0; _c_deg=0; _c_src=""; _c_stale=0; _c_issue=""; _c_st="ok"; _c_frepos=""
      _kv_arr=()
      IFS=' ' read -r -a _kv_arr <<< "$_child_rec"
      for _kv in "${_kv_arr[@]+"${_kv_arr[@]}"}"; do
        case "$_kv" in
          ok=*) _c_ok="${_kv#ok=}" ;;
          fail=*) _c_fail="${_kv#fail=}" ;;
          total=*) _c_tot="${_kv#total=}" ;;
          degraded=*) _c_deg="${_kv#degraded=}" ;;
          enum_source=*) _c_src="${_kv#enum_source=}" ;;
          cache_stale=*) _c_stale="${_kv#cache_stale=}" ;;
          enum_issue=*) _c_issue="${_kv#enum_issue=}" ;;
          sync_status=*) _c_st="${_kv#sync_status=}" ;;
          failed_repos=*) _c_frepos="${_kv#failed_repos=}" ;;
        esac
      done
      ok=$((ok + _c_ok))
      fail=$((fail + _c_fail))
      total_repos=$((total_repos + _c_tot))
      [ "$_c_deg" = "1" ] && DEGRADED=1
      [ "$_c_stale" = "1" ] && CACHE_STALE=1
      [ -n "$_c_issue" ] && [ -z "$ENUM_ISSUE" ] && ENUM_ISSUE="$_c_issue"
      if [ -z "$ENUM_SOURCE" ]; then
        ENUM_SOURCE="$_c_src"
      elif [ -n "$_c_src" ] && [ "$ENUM_SOURCE" != "$_c_src" ]; then
        if [ "$_c_src" = "disk" ] || [ "$ENUM_SOURCE" = "disk" ]; then
          ENUM_SOURCE="disk"
        elif [ "$_c_src" = "cache" ] || [ "$ENUM_SOURCE" = "cache" ]; then
          ENUM_SOURCE="cache"
        fi
      fi
      [ "$_c_st" != "ok" ] && sync_status="$_c_st"
      if [ -n "$_c_frepos" ]; then
        failed_repos="${failed_repos:+${failed_repos},}${_c_frepos}"
      fi
      if [ "$_child_rc" -ne 0 ] || [ "$_c_fail" -gt 0 ] || [ "$_c_st" != "ok" ]; then
        owners_failed_csv="${owners_failed_csv:+${owners_failed_csv},}${_mo}"
      fi
    else
      fail=$((fail + 1))
      total_repos=$((total_repos + 1))
      owners_failed_csv="${owners_failed_csv:+${owners_failed_csv},}${_mo}"
      [ "$_child_rc" -eq 2 ] && exit 2
    fi
  done
  OWNER="$RAW_OWNER"
else
  if [ "${#ONLY[@]}" -gt 0 ]; then
    for _only_r in "${ONLY[@]}"; do
      target_repos_csv="${target_repos_csv:+${target_repos_csv},}${OWNER}/${_only_r}"
    done
  fi
  say "== 同步 $REMOTE:$OWNER —— ${#repos[@]} 个仓，并发 ${JOBS}，目标 $ROOT/$OWNER =="
  total_repos="${#repos[@]}"
  # 2026-10-08：临时文件改 mktemp + trap —— 原先固定写 $ROOT/.sync.out，
  # cron 一旦重叠（无锁时真发生过）两轮会互相覆盖这个文件，ok/fail 计数与日志都会串。
  OUT=$(mktemp "$ROOT/.sync.out.XXXXXX") || {
    echo "SYNC_EXECUTOR_FAILED: 无法创建同步临时文件" >&2
    exit 1
  }
  [ -n "$OUT" ] && [ -f "$OUT" ] || {
    echo "SYNC_EXECUTOR_FAILED: 同步临时文件无效" >&2
    exit 1
  }
  xargs_rc=0
  # 审计 #6：不关闭锁描述符 fd 9，避免工作进程仍在写镜像时外层锁被提前释放；
  # 搭配 `_run_timeout`（GNU timeout --foreground）确保取消时 sync.sh 与所有 git 工作进程同组退出并原子释放锁。
  if [ "${#repos[@]}" -gt 0 ]; then
    printf '%s\n' "${repos[@]+"${repos[@]}"}" | xargs -P "$JOBS" -I{} bash -uo pipefail -c 'sync_one "$@"' _ {} > "$OUT" 2>&1 || xargs_rc=$?
  fi
  fail=$(grep -c '^FAIL[[:space:]]' "$OUT" 2>/dev/null || true)
  ok=$(grep -c '^ok[[:space:]]' "$OUT" 2>/dev/null || true)
  accounted=$((ok + fail))
  if [ "$accounted" -ne "${#repos[@]}" ]; then
    sync_status=unaccounted
    unaccounted=$(( ${#repos[@]} - ok ))
    [ "$unaccounted" -gt 0 ] || unaccounted=1
    [ "$fail" -ge "$unaccounted" ] || fail=$unaccounted
    echo "SYNC_ACCOUNTING_FAILED: expected=${#repos[@]} ok=$ok accounted=$accounted" >&2
  elif [ "$xargs_rc" -ne 0 ] && [ "$xargs_rc" -ne 123 ]; then
    sync_status=executor_failed
    echo "SYNC_EXECUTOR_FAILED: xargs rc=$xargs_rc" >&2
  fi

  # 防御：正常绝不会出现 $ROOT/$OWNER/.git（那是仓名解析成空的症状），出现就报警
  if [ -d "$ROOT/$OWNER/.git" ]; then
    echo "!! 异常：$ROOT/$OWNER/.git 存在（仓名为空的痕迹），请检查后再重跑" >&2
    log "ERROR 出现 $ROOT/$OWNER/.git，仓名解析异常"
  fi

  if [ "$QUIET" = 1 ]; then
    [ "$fail" -gt 0 ] && grep '^FAIL' "$OUT" >&2
  else
    cat "$OUT"
  fi

  # 审计 #2：对本轮 fetch/clone/HEAD 校验失败的仓，显式通知索引器跳过，防止覆盖或清除其旧文档。
  failed_repos=$(awk -v o="$OWNER" '/^FAIL[[:space:]]+(fetch|clone|head)[[:space:]]+/ { r=$3; if (!seen[r]++) { out = (out ? out "," : "") o "/" r } } END { print out }' "$OUT" 2>/dev/null || true)
  if [ "$fail" -gt 0 ] || [ "$sync_status" != ok ]; then
    owners_failed_csv="$OWNER"
  fi
fi

if [ "${GITQ_DEFER_INDEX_AND_STATE:-0}" = "1" ]; then
  printf 'SYNC_CHILD_RESULT ok=%d fail=%d total=%d degraded=%d enum_source=%s cache_stale=%d enum_issue=%s sync_status=%s failed_repos=%s\n' \
    "$ok" "$fail" "$total_repos" "$DEGRADED" "${ENUM_SOURCE:-none}" "$CACHE_STALE" "${ENUM_ISSUE:-}" "$sync_status" "$failed_repos"
  if [ "$fail" -gt 0 ] || [ "$sync_status" != ok ]; then
    exit 1
  fi
  exit 0
fi

# 增量刷新 SQLite FTS5 索引（文档与导出会话全文检索）。索引结果属于整轮成功契约，
# 必须先于 last_status/last_ok 确定，不能把「fetch 成功、索引失败」记成完整成功。
index_status=skipped
index_rc=0
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
INDEXER="$SCRIPT_DIR/../lib/indexer.py"
if [ -f "$INDEXER" ]; then
  index_status=ok
  INDEX_ARGS=(--build)
  # 只有权威完整枚举且每仓 fetch/HEAD 验证全成功，才允许索引器做全局 stale-repo prune。
  # -r 局部同步、cache/disk 降级或部分仓失败都必须显式 fail closed。
  if [ ${#ONLY[@]} -gt 0 ] || [ "$DEGRADED" -ne 0 ] || [ "$fail" -gt 0 ] || [ "$sync_status" != ok ]; then
    INDEX_ARGS+=(--no-global-prune)
  fi
  if [ -n "$target_repos_csv" ]; then
    INDEX_ARGS+=(--only-repos "$target_repos_csv")
  fi
  if [ -n "$failed_repos" ]; then
    INDEX_ARGS+=(--skip-repos "$failed_repos")
  fi
  # 2.0.3：索引输出落盘到 state/index-last.log（原先整体丢进 /dev/null，失败时无从诊断）。
  mkdir -p "$ROOT/state" 2>/dev/null || true
  INDEX_LOG="$ROOT/state/index-last.log"
  SYNC_PY="${GITQ_PYTHON:-}"
  if [ -z "$SYNC_PY" ]; then
    _SYNC_EXP_CLI="${GITEA_SEARCH_CLI:-${GTS_BIN:-${GITQ_BIN:-}}}"
    _SYNC_HAS_EXP_VENV=0
    _SYNC_EXP_VENV=""
    if [ -n "${GITEA_VENV_PATH+x}" ]; then
      _SYNC_HAS_EXP_VENV=1
      _SYNC_EXP_VENV="$GITEA_VENV_PATH"
    elif [ -n "${GITQ_VENV_PATH+x}" ]; then
      _SYNC_HAS_EXP_VENV=1
      _SYNC_EXP_VENV="$GITQ_VENV_PATH"
    fi
    if [ -n "$_SYNC_EXP_VENV" ] || { [ -z "$_SYNC_EXP_CLI" ] && [ "$_SYNC_HAS_EXP_VENV" -eq 0 ] && [ -d "$SCRIPT_DIR/../.venv" ] && [ ! -L "$SCRIPT_DIR/../.venv" ]; }; then
      SYNC_PY="$(python3 - "$SCRIPT_DIR/.." 2>/dev/null 9>&- <<'VENV_PROBE_EOF' || printf 'python3\n'
import os, stat, sys
proj = sys.argv[1]
lib_cfg = os.path.join(proj, "lib")
if os.path.isfile(os.path.join(lib_cfg, "config.py")):
    sys.path.insert(0, lib_cfg)
    import config as _cfg
    resolve_venv = _cfg.resolve_trusted_venv_details
else:
    def _ok(p, is_dir=True):
        try:
            st = os.lstat(p)
        except OSError:
            return False
        if stat.S_ISLNK(st.st_mode):
            return False
        if is_dir and not stat.S_ISDIR(st.st_mode):
            return False
        if not is_dir and not stat.S_ISREG(st.st_mode):
            return False
        if os.name != "nt" and ((st.st_mode & 0o022) != 0 or st.st_uid not in (0, os.getuid())):
            return False
        return True
    def resolve_venv(vd):
        if not vd or not _ok(vd, True):
            return None
        sub = os.path.join(vd, "Scripts" if os.name == "nt" else "bin")
        if not _ok(sub, True):
            return None
        exe = os.path.join(sub, "python.exe" if os.name == "nt" else "python3")
        rp = os.path.realpath(exe)
        if not _ok(rp, False) or not os.access(rp, os.X_OK) or not _ok(os.path.dirname(rp), True):
            return None
        return {"python_path": os.path.abspath(exe)}
exp_cli = bool(os.environ.get("GITEA_SEARCH_CLI") or os.environ.get("GTS_BIN") or os.environ.get("GITQ_BIN"))
has_exp_venv = ("GITEA_VENV_PATH" in os.environ) or ("GITQ_VENV_PATH" in os.environ)
exp_venv = os.environ["GITEA_VENV_PATH"] if "GITEA_VENV_PATH" in os.environ else os.environ.get("GITQ_VENV_PATH", "")
if exp_venv:
    det = resolve_venv(os.path.abspath(os.path.expanduser(exp_venv)))
    if det and det.get("python_path"):
        print(det["python_path"])
        sys.exit(0)
elif not exp_cli and not has_exp_venv:
    det = resolve_venv(os.path.join(proj, ".venv"))
    if det and det.get("python_path"):
        print(det["python_path"])
        sys.exit(0)
print("python3")
VENV_PROBE_EOF
)"
    fi
  fi
  [ -n "$SYNC_PY" ] || SYNC_PY="python3"
  GITEA_MIRROR_ROOT="$ROOT" GITQ_MIRROR_ROOT="$ROOT" GITEA_OWNERS="$RAW_OWNER" GITQ_OWNER="$RAW_OWNER" \
    "$SYNC_PY" "$INDEXER" "${INDEX_ARGS[@]}" >"$INDEX_LOG" 2>&1 9>&-
  index_rc=$?
  if [ "$index_rc" -ne 0 ]; then
    index_status=failed
    index_error="INDEX_UPDATE_FAILED: 索引更新失败 rc=$index_rc"
    echo "$index_error" >&2
    tail -n 3 "$INDEX_LOG" 2>/dev/null | sed 's/^/  index-log: /' >&2
    log "$index_error"
  fi
else
  log "WARN 未找到索引核心 ${INDEXER}，本轮跳过增量索引"
fi

dur=$(( $(date +%s) - start ))
sync_scope=full
[ ${#ONLY[@]} -gt 0 ] && sync_scope=partial
date '+%F %T' > "$ROOT/last_sync"
# 机器可读状态（供巡检/排障）：last_status 每轮都写；state/last_ok 仅在全量同步（sync_scope=full）
# 且已知仓处理成功、索引状态为 ok 或 skipped 时刷新。枚举是否完整须另看 degraded/enum_source。
# 巡检按它断言新鲜度 ⇒「同步静默停摆/一直失败」能被及时发现。
mkdir -p "$ROOT/state"
mtime=$(stat -c %Y "$ROOT/state/last_ok" 2>/dev/null || stat -f %m "$ROOT/state/last_ok" 2>/dev/null || echo 0)
if [ "$mtime" -gt 0 ]; then
  last_ok_age_h=$(awk -v m="$mtime" -v now="$(date +%s)" 'BEGIN{printf "%.1f",(now-m)/3600}' 2>/dev/null)
else
  last_ok_age_h="none"   # 本机还没有过成功的 last_ok（首轮），别把 systime() 当年龄
fi
[ -z "$last_ok_age_h" ] && last_ok_age_h="unknown"
status_record=$(printf 'time=%s host=%s ok=%d fail=%d total=%d dur=%ds degraded=%d enum_source=%s cache_stale=%d transport=%s sync_scope=%s sync_status=%s last_ok_age_h=%s index_status=%s index_rc=%d' \
    "$(date '+%F %T')" "$HOST" "$ok" "$fail" "$total_repos" "$dur" "$DEGRADED" \
    "${ENUM_SOURCE:-none}" "$CACHE_STALE" "$TRANSPORT" "$sync_scope" "$sync_status" "$last_ok_age_h" "$index_status" "$index_rc")
if [ "$DEGRADED" = 1 ] && [ -n "$ENUM_ISSUE" ]; then
  status_record="$status_record enum_issue=$ENUM_ISSUE"
fi
if [ -n "$owners_failed_csv" ]; then
  status_record="$status_record owners_failed=$owners_failed_csv"
fi
printf '%s\n' "$status_record" > "$ROOT/state/last_status"
if [ "${GITQ_SYNC_STATUS_STDOUT:-0}" = 1 ]; then
  printf 'SYNC_STATUS_RECORD %s\n' "$status_record"
fi
[ "$sync_scope" = full ] && [ "$fail" -eq 0 ] && [ "$sync_status" = ok ] && [ "$index_status" != failed ] && date '+%F %T' > "$ROOT/state/last_ok"
summary="完成：成功 ${ok}，失败 ${fail}，用时 ${dur}s（${total_repos} 个仓，枚举源=${ENUM_SOURCE:-none}）"
if [ "$DEGRADED" = 1 ]; then
  _issue_note=""
  [ -n "$ENUM_ISSUE" ] && _issue_note="，原因=${ENUM_ISSUE}"
  case "${ENUM_SOURCE:-}" in
    cache) [ "$CACHE_STALE" = 1 ] && summary="${summary}【枚举降级：用过期缓存${_issue_note}，新仓可能未被发现】" \
                                || summary="${summary}【枚举降级：用缓存${_issue_note}，新仓可能未被发现】" ;;
    disk)  summary="${summary}【枚举降级：按本地目录同步${_issue_note}，新仓不会被发现】" ;;
    *)     summary="${summary}【枚举降级${_issue_note}】" ;;
  esac
fi
say "$summary"
log "$summary"
# 只在「整轮全失败」或「枚举降级」时进 journal —— 避免任何一个仓抖动都刷警（告警疲劳）
if [ "$fail" -gt 0 ] && [ "$fail" -eq "$total_repos" ]; then
  logger -t gitea-mirror "镜像同步整轮失败（${fail}/${total_repos}）—— 远端可能不可达，详见 /var/log/gitea-mirror.log" 2>/dev/null || true
fi
if [ "$DEGRADED" = 1 ]; then
  logger -t gitea-mirror "枚举降级：Gitea 仓枚举失败，本轮按本地目录同步，新仓可能未被发现" 2>/dev/null || true
fi

if [ "$fail" -gt 0 ] || [ "$sync_status" != ok ] || [ "$index_status" = failed ]; then
  exit 1
fi
exit 0
