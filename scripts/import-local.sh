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
_IMP_ERR_TMP=""
_IMP_REF_TMP=""
_IMP_CFG_TMP=""
_IMP_TXN_MODE=""
_IMP_TXN_DEST=""
_IMP_TXN_SYM_HEAD=""
_IMP_TXN_HEAD_OID=""
_cleanup_import_resources() {
  local _sig_rc="${1:-0}"
  trap '' INT TERM HUP EXIT
  if [ "${_IMP_TXN_MODE:-}" = "update" ] && [ -n "${_IMP_TXN_DEST:-}" ] && [ -d "${_IMP_TXN_DEST}" ]; then
    local _rb_cfg_ok=1
    _restore_import_config "$_IMP_TXN_DEST" "${_IMP_CFG_TMP:-}" || _rb_cfg_ok=0
    if ! _restore_import_refs "$_IMP_TXN_DEST" "${_IMP_REF_TMP:-}" "${_IMP_TXN_SYM_HEAD:-}" "${_IMP_TXN_HEAD_OID:-}" || [ "$_rb_cfg_ok" -ne 1 ]; then
      echo "IMPORT_ROLLBACK_FAILED: 中断或异常退出时无法完整回滚裸镜像引用与配置: ${_IMP_TXN_DEST}" >&2
    fi
    _IMP_TXN_MODE=""
  elif [ "${_IMP_TXN_MODE:-}" = "clone" ] && [ -n "${_IMP_TXN_DEST:-}" ] && [ -d "${_IMP_TXN_DEST}" ]; then
    rm -rf "${_IMP_TXN_DEST}" 2>/dev/null || true
    _IMP_TXN_MODE=""
  fi
  rm -f "${_IMP_ERR_TMP:-}" "${_IMP_REF_TMP:-}" "${_IMP_CFG_TMP:-}"
  if [ "$_sig_rc" -ne 0 ]; then
    exit "$_sig_rc"
  fi
}
trap '_cleanup_import_resources 0' EXIT
trap '_cleanup_import_resources 130' INT
trap '_cleanup_import_resources 143' TERM
trap '_cleanup_import_resources 129' HUP

_restore_import_config() {
  local d="$1" cfg_snap="$2"
  [ -n "$cfg_snap" ] && [ -f "$cfg_snap" ] || return 1
  rm -f "$d/config.lock" 2>/dev/null || true
  cat "$cfg_snap" > "$d/config" 2>/dev/null || cp -f "$cfg_snap" "$d/config" 2>/dev/null || return 1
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

_read_direct_symref_file() {
  local f="$1" raw="" sym_val="" link_target=""
  if [ -L "$f" ]; then
    link_target="$(readlink "$f" 2>/dev/null)" || return 2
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
  raw="$(cat "$f" 2>/dev/null)" || return 2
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

_snapshot_import_refs() {
  local d="$1" resolved="" loose_files="" loose_syms="" loose_file="" refs_prefix="" rel_part="" rel_ref="" sym_t="" sym_rc=0 rt_b64="" rt_snap_tmp="" rt_b64_raw=""
  resolved="$(git --git-dir="$d" for-each-ref --format='%(refname)	%(objectname)	%(symref)' 2>/dev/null)" || return 1
  if [ -d "$d/reftable" ]; then
    rt_snap_tmp="$(mktemp "${TMPDIR:-/tmp}/gts-imp-rt-snap.XXXXXX")" || return 1
    if ! tar -C "$d" -cf "$rt_snap_tmp" reftable 2>/dev/null || [ ! -s "$rt_snap_tmp" ]; then
      rm -f "$rt_snap_tmp"
      return 1
    fi
    rt_b64_raw="$(base64 < "$rt_snap_tmp" 2>/dev/null)" || { rm -f "$rt_snap_tmp"; return 1; }
    rm -f "$rt_snap_tmp"
    rt_b64="$(printf '%s' "$rt_b64_raw" | tr -d '\r\n')" || return 1
    [ -n "$rt_b64" ] || return 1
    printf '#REFTABLE_B64#\t%s\n' "$rt_b64"
    if [ -n "$resolved" ]; then
      printf '%s\n' "$resolved"
    fi
    return 0
  fi
  if [ -d "$d/refs" ]; then
    refs_prefix="$d/refs/"
    loose_files="$(find "$d/refs" \( -type f -o -type l \) 2>/dev/null)" || return 1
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
        sym_t="$(_read_direct_symref_file "$loose_file")" || sym_rc=$?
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

_restore_import_refs() {
  local d="$1" snap="$2" prev_sym="$3" prev_oid="${4:-}" cur_refs to_delete cur_ref direct_updates sym_pairs snap_ref snap_sym rt_b64="" rt_tmp="" rb_rc=0
  local tab_ch
  tab_ch="$(printf '\t')" || return 1
  [ -f "$snap" ] || return 1
  rt_b64="$(awk -F '\t' '!done && $1 == "#REFTABLE_B64#" { print $2; done = 1 }' "$snap")" || return 1
  if [ -n "$rt_b64" ] || [ -d "$d/reftable" ]; then
    [ -n "$rt_b64" ] || return 1
    rt_tmp="$(mktemp -d "${TMPDIR:-/tmp}/gts-imp-rt-rb.XXXXXX")" || return 1
    printf '%s' "$rt_b64" > "$rt_tmp/reftable.b64" || { rm -rf "$rt_tmp"; return 1; }
    if ! (base64 -d < "$rt_tmp/reftable.b64" > "$rt_tmp/reftable.tar" 2>/dev/null || base64 -D < "$rt_tmp/reftable.b64" > "$rt_tmp/reftable.tar" 2>/dev/null) \
      || ! tar -xf "$rt_tmp/reftable.tar" -C "$rt_tmp" 2>/dev/null \
      || [ ! -d "$rt_tmp/reftable" ]; then
      rm -rf "$rt_tmp"
      return 1
    fi
    rm -f "$rt_tmp/reftable.b64" "$rt_tmp/reftable.tar" 2>/dev/null || true
    rm -rf "$d/reftable.rb_old" 2>/dev/null || true
    if [ -e "$d/reftable" ] && ! mv "$d/reftable" "$d/reftable.rb_old" 2>/dev/null; then
      rm -rf "$rt_tmp"
      return 1
    fi
    if ! mv "$rt_tmp/reftable" "$d/reftable" 2>/dev/null; then
      [ -d "$d/reftable.rb_old" ] && mv "$d/reftable.rb_old" "$d/reftable" 2>/dev/null || true
      rm -rf "$rt_tmp"
      return 1
    fi
    rm -rf "$rt_tmp" "$d/reftable.rb_old" 2>/dev/null || true
    git --git-dir="$d" refs verify >/dev/null 2>&1 || return 1
    return 0
  fi
  cur_refs="$(_snapshot_import_refs "$d")" || return 1
  to_delete="$(
    {
      cat "$snap"
      printf '%s\n' "---POST---"
      if [ -n "$cur_refs" ]; then
        printf '%s\n' "$cur_refs"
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
  )" || { rb_rc=1; to_delete=""; }
  if [ -n "$to_delete" ]; then
    while IFS= read -r cur_ref; do
      [ -n "$cur_ref" ] || continue
      git --git-dir="$d" update-ref --no-deref -d "$cur_ref" >/dev/null 2>&1 || rb_rc=1
    done <<< "$to_delete"
  fi
  if [ -s "$snap" ]; then
    direct_updates="$(awk -F '\t' '$1 != "" && $1 != "#REFTABLE_B64#" && $2 != "" && $2 != "-" && $3 == "" { printf "update %s %s\n", $1, $2 }' "$snap")" || { rb_rc=1; direct_updates=""; }
    if [ -n "$direct_updates" ]; then
      printf '%s\n' "$direct_updates" | git --git-dir="$d" update-ref --no-deref --stdin >/dev/null 2>&1 || rb_rc=1
    fi
    sym_pairs="$(awk -F '\t' '$1 != "" && $1 != "#REFTABLE_B64#" && $3 != "" { printf "%s\t%s\n", $1, $3 }' "$snap")" || { rb_rc=1; sym_pairs=""; }
    if [ -n "$sym_pairs" ]; then
      while IFS="$tab_ch" read -r snap_ref snap_sym; do
        [ -n "$snap_ref" ] && [ -n "$snap_sym" ] || continue
        git --git-dir="$d" symbolic-ref "$snap_ref" "$snap_sym" >/dev/null 2>&1 || rb_rc=1
      done <<< "$sym_pairs"
    fi
  fi
  if [ -n "$prev_sym" ]; then
    git --git-dir="$d" symbolic-ref HEAD "$prev_sym" >/dev/null 2>&1 || rb_rc=1
  elif [ -n "$prev_oid" ]; then
    git --git-dir="$d" update-ref --no-deref HEAD "$prev_oid" >/dev/null 2>&1 || rb_rc=1
  fi
  return "$rb_rc"
}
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
  if [ ! -d "$dest" ] && { [ -e "$dest" ] || [ -L "$dest" ]; }; then
    echo "IMPORT_ERROR: 目标路径已存在且不是裸镜像目录，拒绝覆盖或删除: ${dest}" >&2
    exit 1
  fi
  if [ -d "$dest" ]; then
    if [ "$(git --git-dir="$dest" rev-parse --is-bare-repository 2>/dev/null || true)" != "true" ]; then
      echo "IMPORT_ERROR: 目标目录已存在且不是有效的裸 Git 仓库: ${dest}" >&2
      exit 1
    fi
    raw_cfg_urls="$(git --git-dir="$dest" config --get-all remote.origin.url 2>/dev/null || true)"
    existing_urls=""
    if [ -n "$raw_cfg_urls" ]; then
      existing_urls="$(git --git-dir="$dest" remote get-url --all origin 2>/dev/null || git --git-dir="$dest" remote get-url origin 2>/dev/null || printf '%s\n' "$raw_cfg_urls")"
    fi
    existing_url=""
    if [ -n "$existing_urls" ]; then
      while IFS= read -r _eu; do
        [ -n "$_eu" ] || continue
        [ -z "$existing_url" ] && existing_url="$_eu"
        _eu_clean="$(strip_url_userinfo "$_eu")"
        if [ "$_eu" != "$src" ] && [ "$_eu_clean" != "$clean_origin_url" ]; then
          echo "IMPORT_ERROR: 目标裸镜像已存在且指向不同源 (${dest} -> $(redact_url_userinfo "$_eu") != ${safe_src_disp})" >&2
          exit 1
        fi
      done <<< "$existing_urls"
    fi
    echo "[update] ${OWNER}/${repo_name} (${dest})"
    if [ -n "$existing_url" ] && [ "$existing_url" = "$src" ]; then
      ls_remote_target="origin"
    else
      ls_remote_target="$src"
    fi
    if [ "$clean_origin_url" != "$src" ]; then
      head_remote="$src"
    else
      head_remote="origin"
    fi
    _IMP_ERR_TMP="$(mktemp "${TMPDIR:-/tmp}/gts-imp-err.XXXXXX")"
    _IMP_REF_TMP="$(mktemp "${TMPDIR:-/tmp}/gts-imp-refs.XXXXXX")"
    _IMP_CFG_TMP="$(mktemp "${TMPDIR:-/tmp}/gts-imp-cfg.XXXXXX")"
    if [ ! -f "$dest/config" ] || [ ! -r "$dest/config" ] || ! cat "$dest/config" > "$_IMP_CFG_TMP"; then
      rm -f "$_IMP_ERR_TMP" "$_IMP_REF_TMP" "$_IMP_CFG_TMP"
      _IMP_ERR_TMP=""; _IMP_REF_TMP=""; _IMP_CFG_TMP=""
      echo "IMPORT_ERROR: 无法读取现有裸镜像配置快照: ${dest}" >&2
      exit 1
    fi
    head_sym_rc=0
    prev_sym_head="$(_read_direct_symref_file "$dest/HEAD")" || head_sym_rc=$?
    if [ "$head_sym_rc" -eq 2 ]; then
      rm -f "$_IMP_ERR_TMP" "$_IMP_REF_TMP" "$_IMP_CFG_TMP"
      _IMP_ERR_TMP=""; _IMP_REF_TMP=""; _IMP_CFG_TMP=""
      echo "IMPORT_ERROR: 无法读取现有裸镜像引用快照: ${dest}" >&2
      exit 1
    fi
    if [ -z "$prev_sym_head" ]; then
      prev_sym_head="$(git --git-dir="$dest" symbolic-ref --no-recurse -q HEAD 2>/dev/null || git --git-dir="$dest" symbolic-ref -q HEAD 2>/dev/null || true)"
    fi
    prev_head_oid=""
    if [ -z "$prev_sym_head" ]; then
      prev_head_oid="$(git --git-dir="$dest" rev-parse --verify -q HEAD 2>/dev/null || true)"
    fi
    if ! _snapshot_import_refs "$dest" > "$_IMP_REF_TMP" \
      || ! snap_has_refs="$(awk -F '\t' '$1 != "" && $1 != "#REFTABLE_B64#" { found = 1 } END { print found + 0 }' "$_IMP_REF_TMP")"; then
      rm -f "$_IMP_ERR_TMP" "$_IMP_REF_TMP" "$_IMP_CFG_TMP"
      _IMP_ERR_TMP=""; _IMP_REF_TMP=""; _IMP_CFG_TMP=""
      echo "IMPORT_ERROR: 无法读取现有裸镜像引用快照: ${dest}" >&2
      exit 1
    fi
    if ! pre_refs="$(git --git-dir="$dest" ls-remote -- "$ls_remote_target" 2>"$_IMP_ERR_TMP")"; then
      pre_err_txt="$(cat "$_IMP_ERR_TMP" 2>/dev/null || true)"
      rm -f "$_IMP_ERR_TMP" "$_IMP_REF_TMP" "$_IMP_CFG_TMP"
      _IMP_ERR_TMP=""; _IMP_REF_TMP=""; _IMP_CFG_TMP=""
      printf '%s\n' "$(redact_url_userinfo "${pre_err_txt:-$pre_refs}")" >&2
      exit 1
    fi
    rm -f "$_IMP_ERR_TMP"
    _IMP_ERR_TMP=""
    if ! remote_has_refs="$(awk '(length($1) == 40 || length($1) == 64) && $1 ~ /^[0-9a-fA-F]+$/ && $2 ~ /^refs\// { found = 1 } END { print found + 0 }' <<< "$pre_refs")"; then
      rm -f "$_IMP_REF_TMP" "$_IMP_CFG_TMP"
      _IMP_REF_TMP=""; _IMP_CFG_TMP=""
      echo "IMPORT_ERROR: 无法解析上游引用列表: ${dest}" >&2
      exit 1
    fi
    if [ "$remote_has_refs" -ne 1 ] && [ "$snap_has_refs" -eq 1 ]; then
      rm -f "$_IMP_REF_TMP" "$_IMP_CFG_TMP"
      _IMP_REF_TMP=""; _IMP_CFG_TMP=""
      echo "IMPORT_ERROR: 上游仓库当前为空（无任何分支/标签），拒绝 --prune 清空既有裸镜像引用: ${dest}" >&2
      exit 1
    fi
    _IMP_TXN_DEST="$dest"
    _IMP_TXN_SYM_HEAD="$prev_sym_head"
    _IMP_TXN_HEAD_OID="$prev_head_oid"
    _IMP_TXN_MODE="update"
    git --git-dir="$dest" config --replace-all gc.autoDetach false >/dev/null 2>&1 || true
    if ! git --git-dir="$dest" config --replace-all remote.origin.url "$clean_origin_url" >/dev/null 2>&1 \
      || ! git --git-dir="$dest" config --replace-all remote.origin.fetch '+refs/*:refs/*' >/dev/null 2>&1 \
      || ! git --git-dir="$dest" config --replace-all --bool remote.origin.mirror true >/dev/null 2>&1; then
      if ! _restore_import_config "$dest" "$_IMP_CFG_TMP"; then
        echo "IMPORT_ROLLBACK_FAILED: 远端配置失败后无法回滚裸镜像配置: ${dest}" >&2
      fi
      _IMP_TXN_MODE=""
      rm -f "$_IMP_REF_TMP" "$_IMP_CFG_TMP"
      _IMP_REF_TMP=""; _IMP_CFG_TMP=""
      echo "IMPORT_ERROR: 无法配置裸镜像 origin 镜像引用规格: ${dest}" >&2
      exit 1
    fi
    git --git-dir="$dest" config --unset-all remote.origin.tagOpt >/dev/null 2>&1 || true
    if ! git_err="$(git --git-dir="$dest" fetch --prune -- "$head_remote" "+refs/*:refs/*" 2>&1)"; then
      rb_cfg_ok=1
      _restore_import_config "$dest" "$_IMP_CFG_TMP" || rb_cfg_ok=0
      if ! _restore_import_refs "$dest" "$_IMP_REF_TMP" "$prev_sym_head" "$prev_head_oid" || [ "$rb_cfg_ok" -ne 1 ]; then
        echo "IMPORT_ROLLBACK_FAILED: 无法完整回滚裸镜像引用: ${dest}" >&2
      fi
      _IMP_TXN_MODE=""
      rm -f "$_IMP_REF_TMP" "$_IMP_CFG_TMP"
      _IMP_REF_TMP=""; _IMP_CFG_TMP=""
      printf '%s\n' "$(redact_url_userinfo "$git_err")" >&2
      exit 1
    fi
    if [ "$snap_has_refs" -eq 1 ] && ! git --git-dir="$dest" show-ref --quiet 2>/dev/null; then
      rb_ok=1
      _restore_import_config "$dest" "$_IMP_CFG_TMP" || rb_ok=0
      if ! _restore_import_refs "$dest" "$_IMP_REF_TMP" "$prev_sym_head" "$prev_head_oid" || [ "$rb_ok" -ne 1 ]; then
        rb_ok=0
        echo "IMPORT_ROLLBACK_FAILED: 上游变空后无法完整回滚既有裸镜像引用: ${dest}" >&2
      fi
      _IMP_TXN_MODE=""
      rm -f "$_IMP_REF_TMP" "$_IMP_CFG_TMP"
      _IMP_REF_TMP=""; _IMP_CFG_TMP=""
      [ "$rb_ok" -eq 1 ] && echo "IMPORT_ERROR: 上游仓库在拉取期间变为空仓，已回滚并保留既有裸镜像引用: ${dest}" >&2
      exit 1
    fi
    if ! head_err="$(sync_imported_head "$dest" "$head_remote")"; then
      rb_cfg_ok=1
      _restore_import_config "$dest" "$_IMP_CFG_TMP" || rb_cfg_ok=0
      if ! _restore_import_refs "$dest" "$_IMP_REF_TMP" "$prev_sym_head" "$prev_head_oid" || [ "$rb_cfg_ok" -ne 1 ]; then
        echo "IMPORT_ROLLBACK_FAILED: HEAD 校验失败后无法完整回滚裸镜像引用: ${dest}" >&2
      fi
      _IMP_TXN_MODE=""
      rm -f "$_IMP_REF_TMP" "$_IMP_CFG_TMP"
      _IMP_REF_TMP=""; _IMP_CFG_TMP=""
      echo "IMPORT_ERROR: 无法验证或更新默认分支 HEAD (${dest}: ${head_err})" >&2
      exit 1
    fi
    orig_track_head="$(_read_direct_symref_file "$dest/refs/remotes/origin/HEAD" 2>/dev/null || true)"
    if [ -z "$orig_track_head" ]; then
      orig_track_head="$(git --git-dir="$dest" symbolic-ref --no-recurse -q refs/remotes/origin/HEAD 2>/dev/null || git --git-dir="$dest" symbolic-ref -q refs/remotes/origin/HEAD 2>/dev/null || true)"
    fi
    case "$orig_track_head" in
      refs/remotes/origin/*)
        if ! git --git-dir="$dest" rev-parse --verify -q refs/remotes/origin/HEAD >/dev/null 2>&1; then
          git --git-dir="$dest" update-ref --no-deref -d refs/remotes/origin/HEAD >/dev/null 2>&1 || true
        fi
        ;;
    esac
    _IMP_TXN_MODE=""
    rm -f "$_IMP_REF_TMP" "$_IMP_CFG_TMP"
    _IMP_REF_TMP=""
    _IMP_CFG_TMP=""
  else
    echo "[clone]  ${safe_src_disp} -> ${dest}"
    if ! clone_stage_dir="$(mktemp -d "${OWNER_DIR}/.imp-clone-${repo_name}.XXXXXX" 2>/dev/null)"; then
      echo "IMPORT_ERROR: 无法在 ${OWNER_DIR} 下创建临时克隆目录" >&2
      exit 1
    fi
    clone_dest="${clone_stage_dir}/repo.tmp"
    _IMP_TXN_DEST="$clone_stage_dir"
    _IMP_TXN_MODE="clone"
    if ! git_err="$(git clone --mirror -- "$src" "$clone_dest" 2>&1)"; then
      rm -rf "$clone_stage_dir" 2>/dev/null || true
      _IMP_TXN_MODE=""
      printf '%s\n' "$(redact_url_userinfo "$git_err")" >&2
      exit 1
    fi
    if [ "$clean_origin_url" != "$src" ]; then
      if ! git --git-dir="$clone_dest" remote set-url origin "$clean_origin_url" >/dev/null 2>&1; then
        rm -rf "$clone_stage_dir" 2>/dev/null || true
        _IMP_TXN_MODE=""
        echo "IMPORT_ERROR: 无法清理新克隆裸镜像 origin 中的凭据 URL，已中止并移除: ${dest}" >&2
        exit 1
      fi
      head_remote="$src"
    else
      head_remote="origin"
    fi
    git --git-dir="$clone_dest" config gc.autoDetach false >/dev/null 2>&1 || true
    if ! head_err="$(sync_imported_head "$clone_dest" "$head_remote")"; then
      rm -rf "$clone_stage_dir" 2>/dev/null || true
      _IMP_TXN_MODE=""
      echo "IMPORT_ERROR: 无法验证克隆镜像的默认分支 HEAD (${dest}: ${head_err})" >&2
      exit 1
    fi
    if ! _publish_staged_clone "$clone_dest" "$dest"; then
      rm -rf "$clone_stage_dir" 2>/dev/null || true
      _IMP_TXN_MODE=""
      if [ -e "$dest" ] || [ -L "$dest" ]; then
        echo "IMPORT_ERROR: 目标路径已存在，拒绝覆盖或删除: ${dest}" >&2
      else
        echo "IMPORT_ERROR: 无法以排他原子重命名发布新克隆裸镜像: ${dest}" >&2
      fi
      exit 1
    fi
    _IMP_TXN_MODE=""
    rm -rf "$clone_stage_dir" 2>/dev/null || true
  fi
  IMPORTED=$((IMPORTED + 1))
  IMPORTED_CSV="${IMPORTED_CSV:+${IMPORTED_CSV},}${OWNER}/${repo_name}"
done

NOW_ISO="$(date -u +"%Y-%m-%dT%H:%M:%SZ")"
printf '%s\n' "$NOW_ISO" > "${MIRROR_ROOT}/last_sync"

INDEX_STATE="skipped"
if [ "$RUN_INDEX" -eq 1 ]; then
  PY_RUNNER="python3"
  _IMP_EXP_CLI="${GITEA_SEARCH_CLI:-${GTS_BIN:-${GITQ_BIN:-}}}"
  _IMP_HAS_EXP_VENV=0
  _IMP_EXP_VENV=""
  if [ -n "${GITEA_VENV_PATH+x}" ]; then
    _IMP_HAS_EXP_VENV=1
    _IMP_EXP_VENV="${GITEA_VENV_PATH}"
  elif [ -n "${GITQ_VENV_PATH+x}" ]; then
    _IMP_HAS_EXP_VENV=1
    _IMP_EXP_VENV="${GITQ_VENV_PATH}"
  fi
  if [ -n "$_IMP_EXP_VENV" ] || { [ -z "$_IMP_EXP_CLI" ] && [ "$_IMP_HAS_EXP_VENV" -eq 0 ] && [ -d "${PROJECT_DIR}/.venv" ] && [ ! -L "${PROJECT_DIR}/.venv" ]; }; then
    PY_RUNNER="$(python3 - "${PROJECT_DIR}" 9>&- <<'PY' || printf 'python3\n'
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
    [ -n "$PY_RUNNER" ] || PY_RUNNER="python3"
  fi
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
sys.path.insert(0, os.path.join(project, "lib"))
try:
    import config as _cfg
except ImportError:
    _cfg = None

env_cfg = {
    "GITEA_MIRROR_ROOT": mirror,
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

print(json.dumps({
    "mcpServers": {
        "gitea-search": {
            "command": "node",
            "args": [os.path.join(project, "bin", "mcp-server")],
            "env": env_cfg,
        }
    }
}, ensure_ascii=False, indent=2))
PY
