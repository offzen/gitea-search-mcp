#!/bin/bash
# respawn-mcp.sh —— 让改过的 server.mjs 生效：**点名 kill** MCP 子进程，由 dsh-mcp-client 自动 respawn。
#
# 为什么要有这个脚本：改完 server.mjs 后，已在跑的会话仍用旧代码，「改了」是假的；
# 而停止进程这件事本机踩过两次自伤（红线 2：`pkill -f` 会命中 bash 工具自身 `bash -c "<整段脚本>"`）。
# 所以把「枚举 → 单点确认 → kill 单个 PID → 轮询新 PID」固化成脚本，而不是每次手敲。
#
# 用法：
#   bash respawn-mcp.sh                        # 默认 = 本脚本所在仓库目录
#   bash respawn-mcp.sh /srv/gitea-tool        # 指定副本目录
#   bash respawn-mcp.sh --dry-run /srv/gitea-tool   # 只看命中哪个 PID，不 kill
#   TARGET_DIR=/srv/gitea-tool ssh <remote-host> 'bash -s' < respawn-mcp.sh   # 远端执行（cmdline 只有 `bash -s`，不会自我命中）
# 退出码：0=已换新进程；1=kill 后 30s 内没有新进程（**不要**重启 dsh.service，先看 DSH 日志）；3=没找到进程；4=目录不存在。
set -uo pipefail

DRY=0; SELFTEST=0; EXPLICIT_PID=""; ROTATE_ALL=0
while [ $# -gt 0 ]; do
  case "${1:-}" in
    --dry-run) DRY=1; shift ;;
    --selftest) SELFTEST=1; shift ;;
    --all) ROTATE_ALL=1; shift ;;
    --pid)
      [ $# -ge 2 ] || { echo "✗ --pid 需要指定数字 PID" >&2; exit 2; }
      case "$2" in
        ''|*[!0-9]*) echo "✗ 非法 --pid 参数：$2" >&2; exit 2 ;;
      esac
      EXPLICIT_PID="$2"
      shift 2
      ;;
    --) shift; break ;;
    -*) echo "✗ 未知选项：$1" >&2; exit 2 ;;
    *) break ;;
  esac
done
_self_src="${BASH_SOURCE[0]:-}"
_self_zero_base="$(basename "${0:-}")"
IS_PIPED_STDIN=0
if [ -z "$_self_src" ]; then
  case "$_self_zero_base" in
    bash|sh|dash|zsh|-bash|-sh|-dash|-zsh|"") IS_PIPED_STDIN=1 ;;
  esac
fi
if [ "$SELFTEST" != 1 ] && [ "$IS_PIPED_STDIN" = 1 ] && [ -z "${1:-}" ] && [ -z "${TARGET_DIR:-}" ]; then
  echo "✗ 通过 stdin (bash -s) 执行时必须显式传入目标目录参数或设置 TARGET_DIR，拒绝回退调用方当前目录" >&2
  exit 2
fi
# 默认目录 = 本脚本所在目录（若位于 scripts/ 子目录且上级含 lib/server.mjs，则自动取仓库根目录）
SELF_DIR=""
if [ "$IS_PIPED_STDIN" = 0 ]; then
  SELF_DIR=$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)
fi
DEFAULT_DIR="$SELF_DIR"
if [ -n "$SELF_DIR" ] && [ ! -f "$SELF_DIR/server.mjs" ] && [ -f "$SELF_DIR/../lib/server.mjs" ]; then
  DEFAULT_DIR=$(cd "$SELF_DIR/.." && pwd)
fi
TARGET_DIR="${1:-${TARGET_DIR:-$DEFAULT_DIR}}"

is_target_entrypoint() {
  local cand=$1 dir=$2
  case "$cand" in
    "$dir"/server.mjs|"$dir"/lib/server.mjs|"$dir"/bin/mcp-server|"$dir"/bin/mcp-server-gitea-search|"$dir"/src/index.js)
      return 0
      ;;
  esac
  return 1
}

pid_matches_dir() {
  local p=$1 dir=$2 arg idx=0 argv0="" skip_next=0 entry=""
  dir="${dir%/}"
  [ -n "$p" ] && [ -n "$dir" ] || return 1
  [ "$p" = "$$" ] && return 1
  [ "$p" = "$PPID" ] && return 1
  [ -r "/proc/$p/cmdline" ] || return 1
  while IFS= read -r -d '' arg; do
    if [ "$idx" -eq 0 ]; then
      argv0="$arg"
      case "$argv0" in
        node|*/node|nodejs|*/nodejs) ;;
        *) return 1 ;;
      esac
      idx=1
      continue
    fi
    if [ "$skip_next" -eq 1 ]; then
      skip_next=0
      idx=$((idx + 1))
      continue
    fi
    case "$arg" in
      --)
        IFS= read -r -d '' entry || true
        break
        ;;
      -e|--eval|-p|--print|-c|--check|-i|--interactive|-e*|--eval=*|-p*|--print=*)
        return 1
        ;;
      -r|--require|--import|--loader|--experimental-loader|--env-file|--env-file-if-exists|--watch-path|--redirect-warnings|--diagnostic-dir|--heapsnapshot-signal|--title|-C|--conditions|--input-type)
        skip_next=1
        ;;
      -*)
        ;;
      *)
        entry="$arg"
        break
        ;;
    esac
    idx=$((idx + 1))
  done < "/proc/$p/cmdline" 2>/dev/null || true
  if [ -n "$entry" ] && is_target_entrypoint "$entry" "$dir"; then
    return 0
  fi
  return 1
}

proc_signature() {
  local p=$1 st_raw after_comm st_time st_uid
  [ -r "/proc/$p/stat" ] || return 1
  st_raw=$(cat "/proc/$p/stat" 2>/dev/null) || return 1
  after_comm="${st_raw##*) }"
  [ "$after_comm" != "$st_raw" ] || return 1
  st_time=$(awk '{print $20}' <<< "$after_comm" 2>/dev/null) || return 1
  st_uid=$(stat -c '%u' "/proc/$p" 2>/dev/null) || return 1
  if [[ ! "$st_time" =~ ^[0-9]+$ ]] || [[ ! "$st_uid" =~ ^[0-9]+$ ]]; then
    return 1
  fi
  printf '%s:%s\n' "$st_time" "$st_uid"
}

find_pid_in() {   # $1=目录（用于 selftest 复用同一套匹配逻辑）
  local dir=$1 d p
  dir="${dir%/}"
  [ -n "$dir" ] || return 0
  for d in /proc/[0-9]*; do
    p=${d#/proc/}
    if pid_matches_dir "$p" "$dir"; then
      echo "$p"
    fi
  done
}

find_pid() { find_pid_in "$TARGET_DIR"; }

# ── 自证（2026-10-15 加，v2.0.1 扩展覆盖 bin/mcp-server）：匹配逻辑必须"在真数据上"被证明过 ──
# 起因：这类扫描两天内出了两次假阴性（模式串不匹配真实 cmdline、case 忘记锚定），
# 而假阴性表现为"未找到进程"= 看起来像"服务没起"，最难查。所以正负对照必须齐全：
#   ① 造一个真正执行 <tmp>/gitea-search/server.mjs 的 Node 入口进程 ⇒ 唯一命中它（不命中 -e 诱饵或自身）
#   ② 造一个真正执行 <tmp>/gitea-v2/bin/mcp-server 的进程 ⇒ 唯一命中它
#   ③ 造一个 `node -e ... <tmp>/gitea-search/server.mjs` 非入口位置参数诱饵 ⇒ 必须不命中
#   ④ 空目录 ⇒ 必须命中 0 个
if [ "$SELFTEST" = 1 ]; then
  T=$(umask 0077 && mktemp -d "${TMPDIR:-/tmp}/respawn-selftest.XXXXXX")
  HOLD=""; HOLD_V2=""; DECOY=""
  _cleanup_selftest() {
    if [ -n "${HOLD:-}" ]; then kill "$HOLD" 2>/dev/null || true; fi
    if [ -n "${HOLD_V2:-}" ]; then kill "$HOLD_V2" 2>/dev/null || true; fi
    if [ -n "${DECOY:-}" ]; then kill "$DECOY" 2>/dev/null || true; fi
    if [ -n "${T:-}" ]; then rm -rf -- "$T"; fi
  }
  trap '_cleanup_selftest' EXIT
  trap '_cleanup_selftest; exit 130' INT
  trap '_cleanup_selftest; exit 143' TERM
  mkdir -p "$T/gitea-search" "$T/gitea-v2/bin" "$T/gitea-empty"
  printf 'setTimeout(() => {}, 15000);\n' > "$T/gitea-search/server.mjs"
  printf '#!/usr/bin/env node\nsetTimeout(() => {}, 15000);\n' > "$T/gitea-v2/bin/mcp-server"
  chmod 0755 "$T/gitea-v2/bin/mcp-server"
  node "$T/gitea-search/server.mjs" & HOLD=$!
  node "$T/gitea-v2/bin/mcp-server" & HOLD_V2=$!
  node -e 'setTimeout(()=>{},15000)' "$T/gitea-search/server.mjs" & DECOY=$!
  sleep 1
  hits=$(find_pid_in "$T/gitea-search")
  hits_v2=$(find_pid_in "$T/gitea-v2")
  n=$(awk 'NF > 0 { c++ } END { print c + 0 }' <<< "$hits")
  n_v2=$(awk 'NF > 0 { c++ } END { print c + 0 }' <<< "$hits_v2")
  pass=0; fail=0
  say() { if [ "$1" = ok ]; then pass=$((pass+1)); echo "  ✓ $2"; else fail=$((fail+1)); echo "  ✗ $2"; fi; }
  [ "$n" = 1 ] && say ok "server.mjs 唯一命中真实入口且忽略 -e 位置参数诱饵（n=${n}）" || say no "server.mjs 应命中 1 个，实际 $n 个：$(echo $hits)"
  [ "$hits" = "$HOLD" ] && say ok "server.mjs 命中的正是 holder(pid=$HOLD, decoy=$DECOY 已排除)" || say no "命中 $hits ≠ holder $HOLD"
  [ "$n_v2" = 1 ] && [ "$hits_v2" = "$HOLD_V2" ] && say ok "bin/mcp-server 唯一命中 holder(pid=$HOLD_V2)" || say no "bin/mcp-server 命中异常：$hits_v2 ≠ $HOLD_V2"
  awk -v self="$$" '$0 == self { found = 1 } END { exit(found ? 0 : 1) }' <<< "$(printf '%s\n%s\n' "$hits" "$hits_v2")" && say no "把自己当成了目标（自匹配）" || say ok "没有自我命中（自身 cmdline 不含匹配串）"
  empty=$(find_pid_in "$T/gitea-empty"); [ -z "$empty" ] && say ok "空目录 ⇒ 0 命中（不会乱报）" || say no "空目录却命中：$empty"
  kill "$HOLD" "$HOLD_V2" "$DECOY" 2>/dev/null || true; rm -rf "$T"
  echo "自测结果：$pass 绿 / $fail 红"
  [ "$fail" = 0 ] && exit 0 || exit 1
fi

echo "目标目录：$TARGET_DIR"
[ -d "$TARGET_DIR" ] || { echo "✗ 目录不存在：$TARGET_DIR"; exit 4; }
if [ -f "$TARGET_DIR/lib/server.mjs" ]; then
  stat -c '  mtime=%y  %n' "$TARGET_DIR/lib/server.mjs" 2>/dev/null || true
elif [ -f "$TARGET_DIR/server.mjs" ]; then
  stat -c '  mtime=%y  %n' "$TARGET_DIR/server.mjs" 2>/dev/null || true
fi

ALL_MATCHED=$(find_pid)
if [ -n "$EXPLICIT_PID" ]; then
  if ! awk -v t="$EXPLICIT_PID" '$0 == t { found = 1 } END { exit(found ? 0 : 1) }' <<< "$ALL_MATCHED"; then
    echo "✗ 指定 --pid ${EXPLICIT_PID} 未运行 ${TARGET_DIR} 下的 MCP 入口，拒绝发送信号" >&2
    exit 3
  fi
  TARGET_PIDS=("$EXPLICIT_PID")
else
  TARGET_PIDS=()
  while IFS= read -r _p; do
    [ -n "$_p" ] && TARGET_PIDS+=("$_p")
  done <<< "$ALL_MATCHED"
  if [ "${#TARGET_PIDS[@]}" -eq 0 ]; then
    echo "✗ 未找到在跑的 MCP 子进程（不猜 PID）——服务可能没起，或该实例的 MCP 未配置"
    exit 3
  fi
  if [ "${#TARGET_PIDS[@]}" -gt 1 ] && [ "$ROTATE_ALL" != 1 ]; then
    echo "✗ 检测到 ${#TARGET_PIDS[@]} 个运行中的 MCP 子进程（${TARGET_PIDS[*]}），默认要求唯一匹配以防误杀共享宿主；请传 --pid <PID> 指定单个实例或传 --all 轮换全部实例" >&2
    for _mp in "${TARGET_PIDS[@]}"; do
      ps -o pid,ppid,lstart,cmd -p "$_mp" 2>/dev/null | tail -1 | sed 's/^/  /' >&2 || true
    done
    exit 5
  fi
fi

TARGET_SIGS=()
echo "命中："
for _tp in "${TARGET_PIDS[@]}"; do
  _sig=$(proc_signature "$_tp" || true)
  if [ -z "$_sig" ]; then
    echo "✗ 无法读取目标进程 ${_tp} 的内核启动签名，取消操作" >&2
    exit 3
  fi
  TARGET_SIGS+=("$_sig")
  ps -o pid,ppid,lstart,cmd -p "$_tp" | tail -1 | sed 's/^/  /'
done

if [ "$DRY" = 1 ]; then
  echo "（--dry-run：不 kill）"
  exit 0
fi

PRE_KILL_PIDS=()
while IFS= read -r _pp; do
  [ -n "$_pp" ] && PRE_KILL_PIDS+=("$_pp")
done <<< "$ALL_MATCHED"

for _idx in "${!TARGET_PIDS[@]}"; do
  OLD="${TARGET_PIDS[$_idx]}"
  EXP_SIG="${TARGET_SIGS[$_idx]}"
  CUR_SIG=$(proc_signature "$OLD" || true)
  if [ -z "$CUR_SIG" ] || [ "$CUR_SIG" != "$EXP_SIG" ] || ! pid_matches_dir "$OLD" "$TARGET_DIR"; then
    echo "✗ 目标进程 ${OLD} 在发送信号前身份或启动时间已变化，取消 kill" >&2
    exit 3
  fi
  echo "kill ${OLD}（SIGTERM，已核验入口与内核启动签名 ${EXP_SIG}）"
  kill -TERM "$OLD"
done

NEEDED_COUNT="${#TARGET_PIDS[@]}"
NEW_PIDS=()
_old_still_alive=1
for _ in $(seq 1 30); do
  sleep 1
  CUR_LIST=$(find_pid)
  NEW_PIDS=()
  _old_still_alive=0
  while IFS= read -r _cand; do
    [ -n "$_cand" ] || continue
    for _tp in "${TARGET_PIDS[@]}"; do
      if [ "$_cand" = "$_tp" ]; then _old_still_alive=1; fi
    done
    _was_pre=0
    for _op in "${PRE_KILL_PIDS[@]}"; do
      if [ "$_cand" = "$_op" ]; then _was_pre=1; break; fi
    done
    if [ "$_was_pre" -eq 0 ]; then
      NEW_PIDS+=("$_cand")
    fi
  done <<< "$CUR_LIST"
  if [ "$_old_still_alive" -eq 0 ] && [ "${#NEW_PIDS[@]}" -ge "$NEEDED_COUNT" ]; then
    break
  fi
done
if [ "${_old_still_alive}" -ne 0 ] || [ "${#NEW_PIDS[@]}" -lt "$NEEDED_COUNT" ]; then
  echo "✗ 30s 内新进程数不足（期望 >= ${NEEDED_COUNT}，实际 ${#NEW_PIDS[@]}：${NEW_PIDS[*]:-无}）"
  echo "  处置：不要重启 dsh.service；先看该实例 DSH 日志，再人工确认 MCP 配置（command 路径/可执行位）"
  exit 1
fi
NEW="${NEW_PIDS[*]}"
echo "新进程："
for _np in "${NEW_PIDS[@]}"; do
  ps -o pid,ppid,lstart,cmd -p "$_np" | tail -1 | sed 's/^/  /'
done
echo "OLD=${TARGET_PIDS[*]} NEW=${NEW}"
echo "复核：bash \"$TARGET_DIR/scripts/doctor-mcp.sh\" --verify"
