#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
session-export-incremental.py —— DSH 会话增量导出为 Markdown（供 Gitea 镜像 → FTS5 索引）

特性：
  1. **支持 v1~v4**：按会话目录里最高版本的 session.vN.jsonl.zstd 选取。
  2. **增量导出**：按「工作区指纹 = 排序后的 (会话目录名, zstd mtime)」比对状态文件，
     指纹未变的会话/工作区跳过，避免每轮全量重写。
  3. **活跃会话跳过**：检测 session.lock 是否被进程持有（flock 非阻塞探测），
     正在写入的活跃会话跳过且不写指纹，下一轮自动补导。
  4. **只导真对话消息**：user/message 仅在 data.source.kind=="user" 时导出正文，同时导出
     assistant/message 最终文本回复（跳过系统注入 runtime-context / agent-instructions /
     skill-catalog 与 reasoning 思维链块）。
  5. **自动敏感信息脱敏（REDACT）**。

用法：
  python3 session-export-incremental.py                     # 默认导出 ~/.dsh/sessions
  python3 session-export-incremental.py --instance default --src ~/.dsh/sessions --out <dir>
  python3 session-export-incremental.py --force             # 忽略指纹，全量重导（首次/修复用）
  python3 session-export-incremental.py --dry-run           # 只报告会做什么，不写文件
退出码：0=成功；1=部分会话解压/导出失败（未盖状态戳，下轮重试）；2=参数/环境错误。
"""
import argparse
import glob
import hashlib
import json
import os
import re
import subprocess
import sys
import time
from datetime import datetime


def _force_utf8_stdio():
    """Windows 控制台/管道默认 codepage（cp1252/cp936）下打印中文会抛 UnicodeEncodeError；统一重配 UTF-8。"""
    for s in (sys.stdout, sys.stderr):
        if s is not None and hasattr(s, "reconfigure"):
            try:
                s.reconfigure(encoding="utf-8", errors="replace")
            except Exception:
                pass


_force_utf8_stdio()

_CUR_DIR = os.path.dirname(os.path.realpath(__file__))
for _p in (os.path.join(_CUR_DIR, "..", "lib"), os.path.join(_CUR_DIR, "..", "gitea-search"), _CUR_DIR):
    _np = os.path.normpath(_p)
    if _np not in sys.path and os.path.isdir(_np):
        sys.path.insert(0, _np)
try:
    import indexer as _indexer
except ImportError:
    _indexer = None

_SECRET_KEYS = (r'(?:[A-Za-z0-9]+[_-]+)*'
                r'(?:api[_-]?key|access[_-]?key|secret[_-]?access[_-]?key|secret[_-]?key|private[_-]?key|client[_-]?secret|'
                r'auth[_-]?token|access[_-]?token|refresh[_-]?token|bearer[_-]?token|passphrase|passwd|password|pass|pwd|token|secret)')


_EXACT_MARKER_RE = re.compile(r'^\[(?:REDACTED|SECRET_REDACTED:[A-Za-z0-9_]+)\]$', re.ASCII)


def _replace_fallback_url(m):
    prefix, val = m.group(1), m.group(2)
    if _EXACT_MARKER_RE.match(val):
        return m.group(0)
    return f'{prefix}[REDACTED]@'


_HWS_CHARS = r' \t\f\v\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000\ufeff'
_HWS_CLASS = f'[{_HWS_CHARS}]'
_HWS_LEAD_RE = re.compile(rf'^{_HWS_CLASS}', re.ASCII)
_KV_AFTER_DELIM = rf'(?:{_HWS_CLASS}*\r?\n{_HWS_CLASS}+|{_HWS_CLASS}*)'
_CHILD_KEY_GUARD = rf'(?![A-Za-z0-9_.-]+{_HWS_CLASS}*:(?:{_HWS_CLASS}|\r|\n|$))'
_FB_KV_PREFIX_RE = re.compile(
    r'(?<![A-Za-z0-9_-])([_-]*["\']?)(' + _SECRET_KEYS + rf'(?:\\{{0,4}}["\'])?{_HWS_CLASS}*[=:]{_KV_AFTER_DELIM})',
    re.I | re.ASCII,
)
_FB_KV_COLON_AFTER_RE = re.compile(rf'{_HWS_CLASS}*:', re.ASCII)
_FB_KV_BARE_RE = re.compile(rf'{_CHILD_KEY_GUARD}([^\s\u2028\u2029"\'`,;<>}}{{()[\]\\{_HWS_CHARS}]{{8,}})', re.ASCII)
_FB_AUTH_PREFIX_RE = re.compile(
    rf'((?:Proxy-)?Authorization(?:\\{{0,4}}["\'])?{_HWS_CLASS}*[:=]{_KV_AFTER_DELIM})',
    re.I | re.ASCII,
)
_FB_AUTH_QUOTED_INNER_RE = re.compile(rf'^((?:Bearer|token|Basic){_HWS_CLASS}+)([^\r\n]+)$', re.I | re.ASCII)
_FB_AUTH_SCHEME_RE = re.compile(rf'(?:Bearer|token|Basic){_HWS_CLASS}+', re.I | re.ASCII)
_FB_AUTH_BARE_RE = re.compile(rf'[^\s\u2028\u2029{_HWS_CHARS}]+', re.ASCII)
_FB_HWS_SINGLE_RE = re.compile(rf'^{_HWS_CLASS}$', re.ASCII)
_YAML_SECRET_HEADER_RE = re.compile(
    rf'^([ \t]*)(-[ \t]+)?["\']?(?:{_SECRET_KEYS}|(?:Proxy-)?Authorization)["\']?{_HWS_CLASS}*:{_HWS_CLASS}*'
    rf'(?:([|>](?:[-+][1-9]?|[1-9][-+]?)?){_HWS_CLASS}*(?:#.*)?|(#.*)?)$',
    re.I | re.ASCII,
)
_YAML_PLAIN_INLINE_KEY_RE = re.compile(
    rf'^([ \t]*)(-[ \t]+)?(["\']?(?:{_SECRET_KEYS}|(?:Proxy-)?Authorization)["\']?{_HWS_CLASS}*:{_HWS_CLASS}+)'
    r'([^|>\'"\[{#\s][^\r\n]*)$',
    re.I | re.ASCII,
)
_YAML_MAPPING_OR_SEQ_LINE_RE = re.compile(
    rf'^(?:-[ \t]+|["\']?[A-Za-z0-9_.-]+["\']?{_HWS_CLASS}*:(?:{_HWS_CLASS}|$)|[{{\[#])',
    re.ASCII,
)


def _strip_fb_yaml_inline_comment(raw_val):
    for p in range(1, len(raw_val)):
        if raw_val[p] == '#' and _FB_HWS_SINGLE_RE.match(raw_val[p - 1]):
            return raw_val[:p].strip()
    return raw_val.strip()


_FB_DQ_STOP_RE = re.compile(r'[\\"\r\n]')
_FB_SQ_STOP_RE = re.compile(r"[\\'\r\n]")
_FB_BS_RUN_RE = re.compile(r'\\+')


def _scan_quoted_fallback(src, pos, fail_until):
    n = len(src)
    if pos < 0 or pos >= n or (pos > 0 and src[pos - 1] == '\\'):
        return None
    k = 0
    while k <= 8 and pos + k < n and src[pos + k] == '\\':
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
    stop_re = _FB_DQ_STOP_RE if q == '"' else _FB_SQ_STOP_RE
    idx = pos + k + 1
    while idx < n:
        sm = stop_re.search(src, idx)
        if not sm:
            fail_until[memo_key] = n
            return None
        idx = sm.start()
        ch = src[idx]
        if ch in ('\r', '\n'):
            fail_until[memo_key] = idx
            return None
        if ch == '\\':
            bm = _FB_BS_RUN_RE.match(src, idx)
            m = bm.end() if bm else idx + 1
            run = m - idx
            if m >= n or src[m] in ('\r', '\n'):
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


def _apply_fallback_kv(src):
    fail_until = {}
    parts = []
    last_emit = 0
    pos_search = 0
    while True:
        m = _FB_KV_PREFIX_RE.search(src, pos_search)
        if not m:
            break
        match_start = m.start()
        lead, prefix = m.group(1), m.group(2)
        pos = m.end()
        replacement = None
        match_end = -1
        q_tok = _scan_quoted_fallback(src, pos, fail_until)
        if q_tok is not None:
            q_str, q_val, q_end = q_tok
            if not _FB_KV_COLON_AFTER_RE.match(src, q_end) and q_val and not _EXACT_MARKER_RE.match(q_val):
                replacement = f'{lead}{prefix}{q_str}[REDACTED]{q_str}'
                match_end = q_end
        else:
            bm = _FB_KV_BARE_RE.match(src, pos)
            if bm and not _EXACT_MARKER_RE.match(bm.group(1)):
                replacement = f'{lead}{prefix}[REDACTED]'
                match_end = bm.end()
        if replacement is not None and replacement != src[match_start:match_end]:
            parts.append(src[last_emit:match_start])
            parts.append(replacement)
            last_emit = match_end
            pos_search = match_end
        else:
            pos_search = pos if pos > match_start else match_start + 1
    if last_emit == 0:
        return src
    parts.append(src[last_emit:])
    return ''.join(parts)


def _apply_fallback_auth(src):
    if 'authorization' not in src.lower():
        return src
    fail_until = {}
    parts = []
    last_emit = 0
    pos_search = 0
    while True:
        m = _FB_AUTH_PREFIX_RE.search(src, pos_search)
        if not m:
            break
        match_start = m.start()
        key_part = m.group(1)
        pos = m.end()
        replacement = None
        match_end = -1
        q_whole = _scan_quoted_fallback(src, pos, fail_until)
        if q_whole is not None:
            q_str, q_val, q_end = q_whole
            im = _FB_AUTH_QUOTED_INNER_RE.match(q_val)
            if im and not _HWS_LEAD_RE.match(im.group(2)) and not _EXACT_MARKER_RE.match(im.group(2)):
                replacement = f'{key_part}{q_str}{im.group(1)}[REDACTED]{q_str}'
                match_end = q_end
        if replacement is None:
            sm = _FB_AUTH_SCHEME_RE.match(src, pos)
            if sm:
                scheme = sm.group(0)
                after_scheme = sm.end()
                q_tok = _scan_quoted_fallback(src, after_scheme, fail_until)
                if q_tok is not None:
                    q_str, q_val, q_end = q_tok
                    if not _HWS_LEAD_RE.match(q_val) and q_val and not _EXACT_MARKER_RE.match(q_val):
                        replacement = f'{key_part}{scheme}{q_str}[REDACTED]{q_str}'
                        match_end = q_end
                else:
                    bm = _FB_AUTH_BARE_RE.match(src, after_scheme)
                    if bm and not _EXACT_MARKER_RE.match(bm.group(0)):
                        replacement = f'{key_part}{scheme}[REDACTED]'
                        match_end = bm.end()
        if replacement is not None and replacement != src[match_start:match_end]:
            parts.append(src[last_emit:match_start])
            parts.append(replacement)
            last_emit = match_end
            pos_search = match_end
        else:
            pos_search = pos if pos > match_start else match_start + 1
    if last_emit == 0:
        return src
    parts.append(src[last_emit:])
    return ''.join(parts)


# 锚定前导边界（确定性单遍前向扫描引号/转义引号，零反斜杠或 NBSP 回溯）并预编译，完整保留 Unicode 水平空白与缩进换行/块标量、
# 禁止跨行吞噬 YAML 子键且不误伤 Base64 尾缀 '='、覆盖深层转义 JSON、短引号密码、路径密码与 URL 凭据。
REDACT = [
    (_apply_fallback_kv, None),
    (_apply_fallback_auth, None),
    (re.compile(r'(?<![\w./-])([\w./-]*)\.admin-token', re.I), r'\1/[ADMIN_TOKEN]'),
    (re.compile(r'token=[A-Za-z0-9_-]{20,}'), 'token=[REDACTED]'),
    # 2.0.4 SA-02：多行/未闭合/PGP 私钥块统一先由 O(n) 状态机 _mask_private_key_blocks 遮蔽（消除 O(n²) 贪婪回溯与未闭合泄漏）；
    # 以下仅兜底孤立头尾。
    (re.compile(r'-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----'), '[KEY_HEADER_REDACTED]'),
    (re.compile(r'-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----'), '[KEY_FOOTER_REDACTED]'),
    (re.compile(r'ssh-rsa AAAA[A-Za-z0-9+/=]+'), 'ssh-rsa [REDACTED]'),
    (re.compile(r'gh[pousr]_[A-Za-z0-9]{20,}'), '[GITHUB_TOKEN_REDACTED]'),
    (re.compile(r'github_pat_[A-Za-z0-9_]{20,}'), '[GITHUB_PAT_REDACTED]'),
    (re.compile(r'glpat-[A-Za-z0-9_-]{20,}'), '[GITLAB_TOKEN_REDACTED]'),
    (re.compile(r'\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{16,}'), '[API_KEY_REDACTED]'),
    (re.compile(r'\b(?:AKIA|ASIA)[A-Z0-9]{16}\b'), '[AWS_KEY_REDACTED]'),
    (re.compile(r'\bAIza[0-9A-Za-z_-]{35}\b'), '[GOOGLE_API_KEY_REDACTED]'),
    (re.compile(r'\bxox[abprs]-[A-Za-z0-9-]{10,}'), '[SLACK_TOKEN_REDACTED]'),
    (re.compile(r'\b\d{8,11}:AA[0-9A-Za-z_-]{33}\b'), '[TELEGRAM_TOKEN_REDACTED]'),
    (re.compile(r'\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}'), '[JWT_REDACTED]'),
    (re.compile(r'(://[^/\s:@]+:)([^@\s/]+)@', re.I), _replace_fallback_url),
]


def _unwrap_pem_fallback_line(line):
    s = (line or '').strip()
    if not s or re.match(r'^#{2,}\s', s):
        return s
    s = re.sub(r'^(?:(?://|/\*|#|\*|--|;|>|-\s+)\s*)+', '', s)
    end_idx = len(s)
    while end_idx > 0:
        if end_idx >= 2 and s[end_idx - 2:end_idx] == '*/':
            end_idx -= 2
        elif s[end_idx - 1] in ',;+\\':
            end_idx -= 1
        else:
            break
    if end_idx != len(s):
        s = s[:end_idx]
    s = s.rstrip()
    s = re.sub(r'^(?:(?:const|let|var)\s+)?[A-Za-z0-9_.]+\s*(?:\+?=|\()\s*', '', s)
    s = re.sub(r"^['\"`]", '', s)
    s = re.sub(r"(?:\\r)?\\n['\"`)]?$", '', s)
    s = re.sub(r"['\"`)]$", '', s)
    return s.strip()


def _mask_pem_linear_fallback(raw):
    """Standalone O(n) PEM/PGP private-key masker used only if lib/indexer.py is unavailable."""
    if not raw or 'PRIVATE KEY' not in raw:
        return raw
    import bisect
    begin_re = re.compile(r'-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----')
    end_re = re.compile(r'-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----')
    line_re = re.compile(r'[^\n]*\n?')
    body_re = re.compile(r'^(?:[A-Za-z0-9+/]{16,}={0,2}|[A-Za-z0-9+/]{4,}={1,2}|=[A-Za-z0-9+/]{4}|(?:Proc-Type|DEK-Info|Comment|Version|Hash|Charset)\s*:.*)$', re.I)
    end_spans = [(m.start(), m.end()) for m in end_re.finditer(raw)]
    end_starts = [a for a, _ in end_spans]
    out, pos = [], 0
    for m in begin_re.finditer(raw):
        if m.start() < pos:
            continue
        idx = bisect.bisect_left(end_starts, m.end())
        start = m.start()
        if idx < len(end_spans):
            end = end_spans[idx][1]
        else:
            line_start = raw.rfind('\n', pos, start)
            start = pos if line_start == -1 else line_start + 1
            line_end = raw.find('\n', m.end())
            end = len(raw) if line_end == -1 else line_end + 1
            for lm in line_re.finditer(raw, end):
                if not lm.group(0):
                    break
                stripped = lm.group(0).strip()
                if stripped and not body_re.match(_unwrap_pem_fallback_line(stripped)):
                    break
                end = lm.end()
        out.append(raw[pos:start])
        out.append('[SSH_KEY_REDACTED]')
        if idx == len(end_spans) and raw[end - 1] == '\n':
            out.append('\n')
        pos = end
    out.append(raw[pos:])
    return ''.join(out)


def _mask_yaml_multiline_fallback(text):
    if '\n' not in text:
        return text
    raw_lines = text.split('\n')
    n = len(raw_lines)
    crs = ['\r' if ln.endswith('\r') else '' for ln in raw_lines]
    lines = [ln[:-1] if crs[k] else ln for k, ln in enumerate(raw_lines)]
    i = 0
    while i < n:
        hm = _YAML_SECRET_HEADER_RE.match(lines[i])
        if hm:
            seq_base_ind = len(hm.group(1))
            key_ind = seq_base_ind + (len(hm.group(2)) if hm.group(2) else 0)
            block_ind = hm.group(3)
            if block_ind:
                j = i + 1
                _dig_m = re.search(r'[1-9]', block_ind)
                scalar_ind = (key_ind + int(_dig_m.group(0))) if _dig_m else -1
                while j < n:
                    lj = lines[j]
                    tj = lj.strip()
                    if not tj:
                        j += 1
                        continue
                    ind_m = re.match(r'^[ \t]*', lj)
                    ind_str = ind_m.group(0) if ind_m else ''
                    ind_len = len(ind_str)
                    if ind_len <= seq_base_ind:
                        break
                    if scalar_ind == -1:
                        if ind_len < key_ind or (ind_len == key_ind and _YAML_MAPPING_OR_SEQ_LINE_RE.match(tj)):
                            break
                        scalar_ind = ind_len
                    elif ind_len < scalar_ind:
                        break
                    if not _EXACT_MARKER_RE.match(tj):
                        lines[j] = f'{ind_str}[REDACTED]'
                    j += 1
                i = j
                continue
            first_idx = i + 1
            while first_idx < n and not lines[first_idx].strip():
                first_idx += 1
            if first_idx < n:
                l1 = lines[first_idx]
                t1 = l1.strip()
                ind1_m = re.match(r'^[ \t]*', l1)
                ind1 = ind1_m.group(0) if ind1_m else ''
                if t1 and len(ind1) > key_ind and not _YAML_MAPPING_OR_SEQ_LINE_RE.match(t1):
                    j = first_idx + 1
                    redacted_cont = False
                    had_leading_blank = first_idx > i + 1
                    while j < n:
                        lj = lines[j]
                        tj = lj.strip()
                        if not tj:
                            j += 1
                            continue
                        indj_m = re.match(r'^[ \t]*', lj)
                        indj = indj_m.group(0) if indj_m else ''
                        if len(indj) <= key_ind or _YAML_MAPPING_OR_SEQ_LINE_RE.match(tj):
                            break
                        if not _EXACT_MARKER_RE.match(tj):
                            lines[j] = f'{indj}[REDACTED]'
                            redacted_cont = True
                        j += 1
                    if redacted_cont or had_leading_blank:
                        counted_here = False
                        if (had_leading_blank or len(t1) < 8) and not _EXACT_MARKER_RE.match(t1):
                            lines[first_idx] = f'{ind1}[REDACTED]'
                            counted_here = True
                        if redacted_cont or counted_here:
                            i = j
                            continue
            i += 1
            continue
        im = _YAML_PLAIN_INLINE_KEY_RE.match(lines[i])
        if im and i + 1 < n:
            seq_base_ind = len(im.group(1))
            key_ind = seq_base_ind + (len(im.group(2)) if im.group(2) else 0)
            first_val = _strip_fb_yaml_inline_comment(im.group(4))
            first_cont = i + 1
            while first_cont < n and not lines[first_cont].strip():
                first_cont += 1
            if first_val and first_cont < n:
                l1 = lines[first_cont]
                t1 = l1.strip()
                ind1_m = re.match(r'^[ \t]*', l1)
                ind1 = ind1_m.group(0) if ind1_m else ''
                if t1 and len(ind1) > key_ind and not _YAML_MAPPING_OR_SEQ_LINE_RE.match(t1):
                    j = first_cont
                    redacted_cont = False
                    while j < n:
                        lj = lines[j]
                        tj = lj.strip()
                        if not tj:
                            j += 1
                            continue
                        indj_m = re.match(r'^[ \t]*', lj)
                        indj = indj_m.group(0) if indj_m else ''
                        if len(indj) <= key_ind or _YAML_MAPPING_OR_SEQ_LINE_RE.match(tj):
                            break
                        if not _EXACT_MARKER_RE.match(tj):
                            lines[j] = f'{indj}[REDACTED]'
                            redacted_cont = True
                        j += 1
                    if redacted_cont:
                        if not _EXACT_MARKER_RE.match(first_val):
                            auth_sch = re.match(r'^((?:Bearer|token|Basic)\s+)', first_val, re.I)
                            sch_txt = auth_sch.group(1) if auth_sch else ''
                            lines[i] = f"{im.group(1)}{im.group(2) or ''}{im.group(3)}{sch_txt}[REDACTED]"
                        i = j
                        continue
        i += 1
    return '\n'.join(lines[k] + crs[k] for k in range(n))


def redact(text):
    if _indexer and hasattr(_indexer, '_mask_private_key_blocks'):
        # 始终启用脱敏（导出落盘提交到 Git，不受检索侧 GITEA_REDACT_SECRETS=0 影响），
        # 先跑 lib/indexer.py 规则，再统一叠加会话归档专属严苛规则（含短引号密码、短 Authorization、路径密码与 URL 凭据）。
        prev = os.environ.get('GITEA_REDACT_SECRETS')
        forced = prev is not None and prev.strip().lower() in ('0', 'false', 'off', 'no', 'none')
        try:
            if forced:
                os.environ['GITEA_REDACT_SECRETS'] = '1'
            try:
                text = _indexer._mask_private_key_blocks(text)
                if hasattr(_indexer, '_redact_single_line_secrets'):
                    text, _, _ = _indexer._redact_single_line_secrets(text)
            except Exception:
                text = _mask_pem_linear_fallback(text)
                text = _mask_yaml_multiline_fallback(text)
        finally:
            if forced:
                os.environ['GITEA_REDACT_SECRETS'] = prev
    else:
        text = _mask_pem_linear_fallback(text)
        text = _mask_yaml_multiline_fallback(text)
    for pat, repl in REDACT:
        if repl is None and callable(pat):
            text = pat(text)
        else:
            text = pat.sub(repl, text) if hasattr(pat, 'sub') else re.sub(pat, repl, text)
    return text


def decomp(path):
    """解压 zstd；路径可能以 -- 开头（工作区目录名），必须加 '--' 防被当选项。

    2.0.3：失败返回 None（调用方据此不写状态指纹、以非零退出码上报）；
    旧实现返回空串，导致 zstd 缺失/解压出错的会话被盖上「已导出」戳而永远不再重试。
    """
    try:
        out = subprocess.check_output(
            ['zstd', '-dc', '--', path], stderr=subprocess.DEVNULL, timeout=60
        ).decode('utf-8', 'replace')
    except Exception:
        return None
    return out if out.strip() else None


def pick_session_file(sdir):
    """按最高版本选 session.vN.jsonl.zstd（v1=session.jsonl.zstd）。"""
    cands = []
    for f in os.listdir(sdir):
        m = re.match(r'^session(?:\.v(\d+))?\.jsonl\.zstd$', f)
        if not m:
            continue
        ver = int(m.group(1) or 1)
        p = os.path.join(sdir, f)
        try:
            if os.path.getsize(p) > 0:
                cands.append((ver, p))
        except OSError:
            continue
    if not cands:
        return None
    cands.sort(key=lambda x: x[0])
    return cands[-1][1]


def is_active(sdir):
    """会话是否正在写入。

    DSH 结束会话后可能保留 session.lock 文件，若仅判 `os.path.exists(session.lock)`
    会将已结束会话的陈旧锁文件误判为「活跃」导致跳过导出。
    正确判据 = 锁文件是否真被进程持有（POSIX flock / Windows msvcrt.locking 非阻塞试获取）。
    """
    lock = os.path.join(sdir, 'session.lock')
    if not os.path.exists(lock):
        return False
    if os.name == 'nt':
        try:
            import msvcrt
        except ImportError:
            return True
        try:
            fh = open(lock, 'r+b')
        except OSError:
            return False
        try:
            try:
                fh.seek(0)
                msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError:
                return True
            else:
                try:
                    fh.seek(0)
                    msvcrt.locking(fh.fileno(), msvcrt.LK_UNLCK, 1)
                except OSError:
                    pass
                return False
        finally:
            fh.close()
    try:
        import fcntl
    except ImportError:            # 非 POSIX：退回旧行为（保守）
        return True
    try:
        fd = os.open(lock, os.O_RDONLY)
    except OSError:
        return False               # 打不开（权限/竞态）⇒ 不阻塞导出
    try:
        try:
            fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError:
            return True            # 被持有 ⇒ 真活跃
        else:
            fcntl.flock(fd, fcntl.LOCK_UN)
            return False           # 能拿到 ⇒ 陈旧锁
    finally:
        os.close(fd)


def msg_text(o):
    """从一条 event 提取 (role, text)；非用户/助手正文返回 None。"""
    t = o.get('type', '')
    data = o.get('data', {}) or {}
    # 真用户消息：type=user/message 且 source.kind=user
    if t == 'user/message':
        src = data.get('source', {}) or {}
        kind = src.get('kind', 'user')
        if kind != 'user':
            return None  # 系统注入，不导正文
        text = data.get('text')
        if text is None:
            c = data.get('content')
            if c is None:
                msg = data.get('message')
                if isinstance(msg, dict):
                    c = msg.get('content')
                    if c is None:
                        text = msg.get('text')
                elif isinstance(msg, str):
                    text = msg
            if isinstance(c, list):
                text = ' '.join(
                    x.get('text', '') for x in c if isinstance(x, dict)
                )
            elif isinstance(c, str):
                text = c
        return ('user', text) if text else None
    if t == 'assistant/message':
        text = data.get('text')
        if text is None:
            c = data.get('content')
            if c is None:
                msg = data.get('message')
                if isinstance(msg, dict):
                    c = msg.get('content')
                    if c is None:
                        text = msg.get('text')
                elif isinstance(msg, str):
                    text = msg
            if isinstance(c, list):
                # 仅提取最终文本块（跳过 reasoning 思维链块，避免导出文件体积膨胀 3~5 倍）
                parts = [
                    x.get('text', '')
                    for x in c
                    if isinstance(x, dict) and x.get('type') in (None, 'text') and x.get('text')
                ]
                text = '\n\n'.join(parts)
            elif isinstance(c, str):
                text = c
        return ('assistant', text) if text else None
    return None


def normalize_sid(raw_id):
    """统一归一化会话 ID：剥除可选 session- 前缀后保留 13 字符（8+1+4=12 位 hex，48-bit 熵），消除 4-hex 碰撞与标题/文件名不一致。"""
    s = os.path.basename(str(raw_id or '')).strip()
    if s.startswith('session-'):
        s = s[len('session-'):]
    return f'session-{s[:13]}' if s else 'session-unknown'


def export_single_session(sd, z, mt, out_path, instance, workspace_name, dry_run):
    """把单个会话导出为一个独立的 .md 文件（细粒度索引模式）。"""
    content = decomp(z)
    if content is None:
        return None
    raw_lines = content.strip().split('\n')
    sid = normalize_sid(sd)
    created, cwd = '', ''
    try:
        meta = json.loads(raw_lines[0])
        sid = normalize_sid(meta.get('id') or sd)
        created = meta.get('createdAt', '')
        cwd = meta.get('cwd', '')
        if isinstance(created, (int, float)) and created > 1e12:
            created = datetime.fromtimestamp(created / 1000).isoformat()[:19]
    except Exception:
        pass

    lines = []
    lines.append(f'# DSH 会话: {sid}\n\n')
    lines.append(f'> 工作区: {workspace_name} | 实例: {instance} | 导出时间: {datetime.now().isoformat()[:19]}\n')
    lines.append(f'> 创建时间: {created} | 工作目录: {cwd}\n')
    lines.append('> ⚠️ 完整版：仅含真用户消息与助手正文（系统注入不导正文）\n\n---\n\n')

    mc = 0
    for line in raw_lines[1:]:
        try:
            o = json.loads(line)
        except Exception:
            continue
        got = msg_text(o)
        if not got:
            continue
        role, text = got
        if isinstance(text, list):
            text = ' '.join(str(x) for x in text)
        lines.append(f'**{role}**:\n{redact(str(text))}\n\n')
        mc += 1

    lines.append(f'*共 {mc} 条消息*\n')
    body = ''.join(lines)
    if dry_run:
        print(f'  [dry-run] 会写 {out_path}（{mc} 条消息, {len(body)} 字节）')
        return mc
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    tmp = out_path + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        f.write(body)
    os.replace(tmp, out_path)
    return mc


def export_workspace(pd, out_path, instance, sessions, dry_run):
    """把某个工作区（--xxx--）的会话写成一个 .md。sessions=[(sid_dir, zpath, mtime)]"""
    lines = []
    lines.append(f'# DSH 会话完整导出 ({instance}): {os.path.basename(pd).strip("-")}\n')
    lines.append(
        f'> 导出时间: {datetime.now().isoformat()[:19]} | 会话数: {len(sessions)}\n'
    )
    lines.append('> ⚠️ 完整版：无截断；仅含真用户消息与助手正文（系统注入不导正文）\n\n---\n\n')
    total_msgs = 0
    for si, (sd, z, _mt) in enumerate(sessions, 1):
        content = decomp(z)
        if content is None:
            return None  # 任一会话解压失败：整个工作区不写文件、不盖指纹，留待下轮重试
        raw_lines = content.strip().split('\n')
        sid, created, cwd = normalize_sid(sd), '', ''
        try:
            meta = json.loads(raw_lines[0])
            sid = normalize_sid(meta.get('id') or sd)
            created = meta.get('createdAt', '')
            cwd = meta.get('cwd', '')
            if isinstance(created, (int, float)) and created > 1e12:
                created = datetime.fromtimestamp(created / 1000).isoformat()[:19]
        except Exception:
            pass
        lines.append(f'## 会话 {si}: `{sid}`\n\n')
        lines.append(f'*创建: {created} | 工作目录: {cwd}*\n\n')
        mc = 0
        for line in raw_lines[1:]:
            try:
                o = json.loads(line)
            except Exception:
                continue
            got = msg_text(o)
            if not got:
                continue
            role, text = got
            if isinstance(text, list):
                text = ' '.join(str(x) for x in text)
            lines.append(f'**{role}**:\n{redact(str(text))}\n\n')
            mc += 1
        lines.append(f'*共 {mc} 条消息*\n\n---\n\n')
        total_msgs += mc

    body = ''.join(lines)
    if dry_run:
        print(f'  [dry-run] 会写 {out_path}（{len(sessions)} 会话, {total_msgs} 条消息, {len(body)} 字节）')
        return total_msgs
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    tmp = out_path + '.tmp'
    with open(tmp, 'w', encoding='utf-8') as f:
        f.write(body)
    os.replace(tmp, out_path)  # 原子替换，避免半截文件
    print(f'  {out_path}: {len(sessions)} 会话, {total_msgs} 条消息')
    return total_msgs


def main():
    ap = argparse.ArgumentParser(description="DSH 会话增量导出工具")
    ap.add_argument('--instance', default=os.environ.get('DSH_INSTANCE', 'default'))
    ap.add_argument('--src', default=os.environ.get('DSH_SESSIONS_SRC', '~/.dsh/sessions'))
    ap.add_argument('--out', default=os.environ.get('DSH_SESSIONS_OUT', '~/dsh-session-export/sessions'))
    ap.add_argument('--mode', choices=['per-session', 'per-workspace'], default='per-session',
                    help='导出模式：per-session(细粒度单会话独立文件，默认) 或 per-workspace(工作区聚合单文件)')
    ap.add_argument('--force', action='store_true', help='忽略指纹全量重导')
    ap.add_argument('--dry-run', action='store_true')
    args = ap.parse_args()
    args.src = os.path.expanduser(args.src)
    args.out = os.path.expanduser(args.out)

    if not os.path.isdir(args.src):
        print(f'源目录不存在: {args.src}', file=sys.stderr)
        return 2
    os.makedirs(args.out, exist_ok=True)
    state_file = f".export-state-{args.mode}.json"
    state_path = os.path.join(args.out, state_file)
    state = {}
    if not args.force and os.path.exists(state_path):
        try:
            with open(state_path, encoding='utf-8') as f:
                state = json.load(f)
        except Exception:
            state = {}

    grand = 0
    skipped_items = 0
    active_sessions = 0
    exported_count = 0
    legacy_sessions = 0
    failed_items = []
    t0 = time.perf_counter()
    tracker = _indexer.IoTracker("session_export") if _indexer and hasattr(_indexer, "IoTracker") else None
    if tracker:
        tracker.__enter__()
    # 使用 os.scandir 显式指定 follow_symlinks=False，杜绝软链环导致的递归死循环
    try:
        workspaces = sorted(
            e.path for e in os.scandir(args.src)
            if e.is_dir(follow_symlinks=False) and e.name.endswith('--')
        )
    except OSError:
        workspaces = []

    for pd in workspaces:
        proj = os.path.basename(pd).strip('-')
        try:
            sdirs = sorted(
                e.path for e in os.scandir(pd)
                if e.is_dir(follow_symlinks=False)
            )
        except OSError:
            continue
        if not sdirs:
            continue

        sessions = []
        for sd in sdirs:
            if is_active(sd):
                active_sessions += 1
                continue  # 活跃会话跳过、不进指纹 → 下轮补导
            z = pick_session_file(sd)
            if not z:
                continue
            zbase = os.path.basename(z)
            if not zbase.startswith('session.v4.'):
                legacy_sessions += 1
            try:
                mt = os.path.getmtime(z)
            except OSError:
                continue
            sessions.append((sd, z, mt))

        if not sessions:
            continue

        if args.mode == 'per-session':
            # 格式版本号 v2：纳入 assistant/message (data.message.content)，旧状态 int(mt) 自动重导
            fmt_ver = 2
            for sd, z, mt in sessions:
                sid = normalize_sid(sd)
                item_key = f"{proj}/{sid}"
                stamp = f"{int(mt)}:v{fmt_ver}"
                if not args.force and state.get(item_key) == stamp:
                    skipped_items += 1
                    continue
                out_path = os.path.join(args.out, proj, f"{sid}.md")
                n_msgs = export_single_session(sd, z, mt, out_path, args.instance, proj, args.dry_run)
                if n_msgs is None:
                    failed_items.append(item_key)
                    continue
                grand += n_msgs
                exported_count += 1
                state[item_key] = stamp
        else:
            # 工作区指纹：会话目录名 + zstd mtime
            fp_src = '|'.join(
                f'{os.path.basename(sd)}:{int(mt)}' for sd, _z, mt in sorted(sessions)
            )
            fingerprint = hashlib.sha1(fp_src.encode()).hexdigest()
            if not args.force and state.get(proj) == fingerprint:
                skipped_items += 1
                continue
            out_path = os.path.join(args.out, f'{proj}.md')
            n_msgs = export_workspace(pd, out_path, args.instance, sessions, args.dry_run)
            if n_msgs is None:
                failed_items.append(proj)
                continue
            grand += n_msgs
            exported_count += 1
            state[proj] = fingerprint

    if not args.dry_run:
        state_tmp = state_path + '.tmp'
        with open(state_tmp, 'w', encoding='utf-8') as f:
            json.dump(state, f, ensure_ascii=False, indent=1)
        os.replace(state_tmp, state_path)

    elapsed_ms = round((time.perf_counter() - t0) * 1000.0, 2)
    perf_status = "OK"
    rchar = 0
    write_b = 0
    if tracker:
        tracker.__exit__(None, None, None)
        rchar = tracker.metrics.get("rchar", 0)
        write_b = tracker.metrics.get("write_bytes", 0)
        judgment = _indexer.evaluate_perf_budget(
            "session_export",
            tracker.metrics,
            {
                "instance": args.instance,
                "exported": exported_count,
                "skipped": skipped_items,
                "active_skipped": active_sessions,
                "legacy_sessions": legacy_sessions,
            },
        )
        perf_status = judgment["status"]
        mirror_root = (
            os.environ.get("GITEA_MIRROR_ROOT")
            or os.environ.get("GITEA_MIRROR_PATH")
            or os.environ.get("GITQ_MIRROR_ROOT")
            or "/srv/gitea-mirror"
        )
        if os.path.isdir(mirror_root):
            _indexer.record_perf_event(mirror_root, judgment)
        elif perf_status in ("WARN", "CRITICAL"):
            sys.stderr.write(
                f"[PERF-{perf_status}] op=session_export legacy_sessions={legacy_sessions} "
                f"elapsed={elapsed_ms}ms reasons={'; '.join(judgment.get('reasons', []))}\n"
            )

    print(
        f'\n=== {args.instance} [{args.mode}]: {len(workspaces)} 工作区, 导出 {exported_count} 篇, '
        f'跳过未变 {skipped_items}, 活跃跳过 {active_sessions} 会话, 旧版(<v4)会话 {legacy_sessions}, '
        f'累计消息 {grand} 条 | 失败 {len(failed_items)} | 耗时 {elapsed_ms:.1f}ms (rchar={rchar}B, write={write_b}B, status={perf_status}) ==='
    )
    if failed_items:
        print(f'EXPORT_FAILED: {len(failed_items)} 个会话/工作区解压失败，未写状态指纹，下轮将重试（'
              f'检查 zstd 是否在 PATH 且会话文件完整）：' + ', '.join(failed_items[:10]), file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
