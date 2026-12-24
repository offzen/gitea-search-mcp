// SPDX-License-Identifier: Apache-2.0
/**
 * lib/security.mjs — Output secret redaction and sensitive-path denylist guard
 * for gitea-search-mcp (prevents accidental credential exposure on search/read).
 *
 * Enabled by default (fail-safe). Controls via environment variables:
 *   GITEA_REDACT_SECRETS=0|false|off        -> opt-out of output secret redaction
 *   GITEA_BLOCK_SENSITIVE_PATHS=0|false|off -> opt-out of sensitive-path blocking
 */
import path from 'node:path';

const DISABLED_VALUES = new Set(['0', 'false', 'off', 'no', 'none']);

function isEnvEnabled(env, key, defaultValue = true) {
  const raw = env?.[key];
  if (raw === undefined || raw === null || String(raw).trim() === '') return defaultValue;
  return !DISABLED_VALUES.has(String(raw).trim().toLowerCase());
}

const SAFE_TEMPLATE_SUFFIX_RE = /\.(?:example|sample|template|tpl|dist|schema\.json)$/i;
const SENSITIVE_BASENAME_RE = new RegExp(
  [
    '^\\.env(?:\\.[\\s\\S]+)?$',
    '^id_(?:rsa|ed25519|ecdsa|dsa)$',
    '^\\.(?:netrc|npmrc|pypirc|git-credentials|sync-token|admin-token|credentials\\.ya?ml)$',
    '^admin-credentials\\.txt$',
    '^infisical\\.(?:json|token)$',
    '^auth\\.json$',
    '^credentials\\.json$',
    '^\\.mcp\\.json$',
    '^claude_desktop_config\\.json$',
    '^archive-viewer\\.local\\.json$',
    '^service[-_]?account[\\s\\S]*\\.json$',
    '^\\.(?:pgpass|htpasswd|dockercfg)$',
    '^kubeconfig$',
    '[\\s\\S]*\\.tfstate(?:\\.backup)?$',
  ].join('|'),
  'i',
);
// 路径感知条目：basename 太泛（credentials / config / config.json），必须连同父目录一起判断。
const SENSITIVE_PATH_RE = /(?:^|\/)(?:\.aws\/credentials|\.docker\/config\.json|\.kube\/config)$/i;
const SENSITIVE_EXT_RE = /\.(?:pem|key|p12|pfx|jks|kdbx|ppk|ovpn|token)$/i;
const ARCHIVE_EXT_RE = /\.(?:tar|tar\.gz|tgz|tar\.bz2|tar\.zst|zip)$/i;

function isSensitiveNormalizedView(normalized) {
  const base = path.posix.basename(normalized);
  if (!base) return false;
  if (SENSITIVE_EXT_RE.test(base) || ARCHIVE_EXT_RE.test(base)) return true;
  if (SAFE_TEMPLATE_SUFFIX_RE.test(base)) return false;
  if (SENSITIVE_PATH_RE.test(normalized)) return true;
  return SENSITIVE_BASENAME_RE.test(base);
}

/**
 * Determine whether a repository-relative path points to a sensitive credential
 * or archive file that should not be indexed or returned by default.
 */
function isSensitivePath(filePath) {
  if (!filePath || typeof filePath !== 'string') return false;
  const trimmedCtrl = filePath.replace(/[\r\n\0]+$/g, '');
  if (!trimmedCtrl) return false;
  const normalized = trimmedCtrl.replace(/\\/g, '/').replace(/^\/+/, '').replace(/\/+$/, '');
  if (isSensitiveNormalizedView(normalized)) return true;
  if (trimmedCtrl.includes('\\')) {
    const posixView = trimmedCtrl.replace(/^\/+/, '').replace(/\/+$/, '');
    if (isSensitiveNormalizedView(posixView)) return true;
  }
  return false;
}

const PLACEHOLDER_RE = /^(?:REDACTED|SECRET_REDACTED|\[REDACTED[^\]]*\]|\[[A-Z0-9_:-]*REDACTED[^\]]*\]|<[^>]+>|\$\{?[\w.-]+\}?|\{\{[^}]+\}\}|your[_-]|changeme|placeholder|example|dummy|test[_-]?(?:key|token|secret|pass)|fake[_-]|null|none|true|false|x{6,}|\*{4,}|\.{3,})$/i;

function looksLikeFilesystemPath(trimmed, allowRootMount) {
  // Relative paths, home paths, and Windows drive paths cannot collide with standard base64 tokens.
  if (/^(?:\.\.?\/|~\/|[A-Za-z]:\\)/.test(trimmed)) return true;
  if (!trimmed.startsWith('/')) return false;
  if (/[+=]/.test(trimmed)) return false;
  const segments = trimmed.split('/').filter(Boolean);
  if (segments.length < 2) {
    // In assignments, accept a 2–16 character lowercase mount name, with optional
    // hyphens/underscores and a 1–8 letter lowercase extension.
    return allowRootMount && /^\/(?=[a-z_-]{2,16}(?:\.|$))[a-z]{2,}(?:[-_][a-z]+)*(?:\.[a-z]{1,8})?$/.test(trimmed);
  }
  if (/[A-Z]/.test(segments[0]) && /[a-z]/.test(segments[0]) && /[0-9]/.test(segments[0])) return false;
  if (segments.some((seg) => (
    seg.length >= 12
    && /[A-Z]/.test(seg)
    && /[a-z]/.test(seg)
    && /[0-9]/.test(seg)
    && !/^[A-Z][a-z][A-Za-z]*[0-9]{1,4}$/.test(seg)
  ))) {
    return false;
  }
  return true;
}

function looksLikePlaceholderOrPath(val, allowRootMount = false) {
  if (!val) return true;
  const trimmed = val.trim();
  if (!trimmed) return true;
  if (PLACEHOLDER_RE.test(trimmed)) return true;
  // Local filesystem paths (e.g. private_key=/etc/ssl/..., token=/run/secrets/...)
  if (looksLikeFilesystemPath(trimmed, allowRootMount)) return true;
  // Pure variable references or interpolation expressions
  if (/^\$[A-Za-z_][A-Za-z0-9_]*$/.test(trimmed)) return true;
  if (/^\[[A-Z0-9_:-]+\]$/.test(trimmed)) return true;
  return false;
}

const HWS_CHARS = ' \\t\\f\\v\\u00a0\\u1680\\u2000-\\u200a\\u202f\\u205f\\u3000\\ufeff';
const HWS_CLASS = `[${HWS_CHARS}]`;
const HWS_LEAD_RE = new RegExp(`^${HWS_CLASS}`);
const HWS_SINGLE_RE = new RegExp(`^${HWS_CLASS}$`);
const KV_AFTER_DELIM = `(?:${HWS_CLASS}*\\r?\\n${HWS_CLASS}+|${HWS_CLASS}*)`;
const CHILD_KEY_GUARD = `(?![A-Za-z0-9_.-]+${HWS_CLASS}*:(?:${HWS_CLASS}|\\r|\\n|$))`;
const SECRET_KEY_UNION = 'api[_-]?key|secret[_-]?access[_-]?key|(?:access|auth|refresh|bearer)[_-]?token|client[_-]?secret|secret[_-]?key|private[_-]?key|passphrase|passwd|password|pass|pwd|token|secret';
const AUTH_PREFIX_RE = new RegExp(
  `((?:Proxy-)?Authorization(?:\\\\{0,4}["'])?${HWS_CLASS}*[:=]${KV_AFTER_DELIM})`,
  'gi',
);
const AUTH_QUOTED_INNER_RE = new RegExp(`^((?:Bearer|token|Basic)${HWS_CLASS}+)([^\\r\\n]+)$`, 'i');
const AUTH_SCHEME_STICKY_RE = new RegExp(`(?:Bearer|token|Basic)${HWS_CLASS}+`, 'yi');
const AUTH_BARE_STICKY_RE = new RegExp(`[^\\s'"\`<>\\\\},;${HWS_CHARS}]{8,}`, 'y');
const KV_PREFIX_RE = new RegExp(
  `(?<![A-Za-z0-9_-])([_-]*)((?:[A-Za-z0-9]+[_-]+)*(${SECRET_KEY_UNION})(?:\\\\{0,4}["'])?${HWS_CLASS}*[=:]${KV_AFTER_DELIM})`,
  'gi',
);
const KV_COLON_AFTER_STICKY_RE = new RegExp(`${HWS_CLASS}*:`, 'y');
const KV_BARE_STICKY_RE = new RegExp(`${CHILD_KEY_GUARD}([^\\s"'\`,;<>}{()[\\]\\\\${HWS_CHARS}]{8,})`, 'y');
const AMBIGUOUS_BARE_PREFIX_RE = new RegExp(
  `^(?:token|pass|pwd|secret)(?:\\\\{0,4}["'])?${HWS_CLASS}*[=:]${KV_AFTER_DELIM}$`,
  'i',
);
const YAML_SECRET_HEADER_RE = new RegExp(
  `^([ \\t]*)(-[ \\t]+)?["']?(?:[A-Za-z0-9]+[_-]+)*(${SECRET_KEY_UNION}|(?:Proxy-)?Authorization)["']?${HWS_CLASS}*:${HWS_CLASS}*(?:([|>](?:[-+][1-9]?|[1-9][-+]?)?)${HWS_CLASS}*(?:#.*)?|(#.*)?)$`,
  'i',
);
const YAML_PLAIN_INLINE_KEY_RE = new RegExp(
  `^([ \\t]*)(-[ \\t]+)?(["']?(?:[A-Za-z0-9]+[_-]+)*(${SECRET_KEY_UNION}|(?:Proxy-)?Authorization)["']?${HWS_CLASS}*:${HWS_CLASS}+)([^|>'"\\[{#\\s][^\\r\\n]*)$`,
  'i',
);
const YAML_MAPPING_OR_SEQ_LINE_RE = new RegExp(
  `^(?:-[ \\t]+|["']?[A-Za-z0-9_.-]+["']?${HWS_CLASS}*:(?:${HWS_CLASS}|$)|[{[#])`,
);

function codePointLen(s) {
  let count = 0;
  for (let i = 0; i < s.length; i += 1) {
    const code = s.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < s.length) {
      const next = s.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
    count += 1;
  }
  return count;
}

function stripYamlInlineComment(rawVal) {
  for (let p = 1; p < rawVal.length; p += 1) {
    if (rawVal[p] === '#' && HWS_SINGLE_RE.test(rawVal[p - 1])) {
      return rawVal.slice(0, p).trim();
    }
  }
  return rawVal.trim();
}

/**
 * Deterministic forward-only scanner for quoted (`"..."` / `'...'`) and stringified-JSON
 * escaped-quoted (`\"...\"`, `\\\"...\\\"`, up to 8 slashes) single-line values.
 * Memoizes unclosed `(k, q)` dead zones so worst-case work across any input is O(n).
 */
function scanQuotedValue(src, pos, failUntil) {
  if (pos < 0 || pos >= src.length || (pos > 0 && src[pos - 1] === '\\')) return null;
  let k = 0;
  while (k <= 8 && pos + k < src.length && src[pos + k] === '\\') k += 1;
  if (k > 8 || pos + k >= src.length) return null;
  const q = src[pos + k];
  if (q !== '"' && q !== "'") return null;
  const memoKey = `${k}:${q}`;
  if ((failUntil.get(memoKey) ?? -1) > pos) return null;
  const openQuote = src.slice(pos, pos + k + 1);
  const step = 2 * (k + 1);
  let idx = pos + k + 1;
  while (idx < src.length) {
    const ch = src[idx];
    if (ch === '\r' || ch === '\n') {
      failUntil.set(memoKey, idx);
      return null;
    }
    if (ch === '\\') {
      let m = idx;
      while (m < src.length && src[m] === '\\') m += 1;
      const run = m - idx;
      if (m >= src.length || src[m] === '\r' || src[m] === '\n') {
        failUntil.set(memoKey, m);
        return null;
      }
      if (src[m] === q) {
        if (k === 0) {
          if (run % 2 === 0) return { quote: q, value: src.slice(pos + 1, m), endPos: m + 1 };
          idx = m + 1;
          continue;
        }
        const rem = run % step;
        if (rem === k) return { quote: openQuote, value: src.slice(pos + k + 1, m - k), endPos: m + 1 };
        if (rem >= 2 * k) {
          idx = m + 1;
          continue;
        }
        failUntil.set(memoKey, m);
        return null;
      }
      idx = m + 1;
      continue;
    }
    if (ch === q) {
      if (k === 0) return { quote: q, value: src.slice(pos + 1, idx), endPos: idx + 1 };
      failUntil.set(memoKey, idx);
      return null;
    }
    idx += 1;
  }
  failUntil.set(memoKey, src.length);
  return null;
}

function applyAuthHeaderRule(src, onHit) {
  if (!/authorization/i.test(src)) return src;
  AUTH_PREFIX_RE.lastIndex = 0;
  const failUntil = new Map();
  let out = '';
  let lastEmit = 0;
  let m;
  while ((m = AUTH_PREFIX_RE.exec(src)) !== null) {
    const matchStart = m.index;
    if (matchStart < lastEmit) continue;
    const keyPart = m[1];
    const pos = matchStart + keyPart.length;
    let replacement = null;
    let matchEnd = -1;

    const qWhole = scanQuotedValue(src, pos, failUntil);
    if (qWhole) {
      const im = AUTH_QUOTED_INNER_RE.exec(qWhole.value);
      if (im && !HWS_LEAD_RE.test(im[2]) && codePointLen(im[2]) >= 8 && !looksLikePlaceholderOrPath(im[2], false)) {
        replacement = `${keyPart}${qWhole.quote}${im[1]}[SECRET_REDACTED:auth_header]${qWhole.quote}`;
        matchEnd = qWhole.endPos;
      }
    }
    if (replacement === null) {
      AUTH_SCHEME_STICKY_RE.lastIndex = pos;
      const sm = AUTH_SCHEME_STICKY_RE.exec(src);
      if (sm) {
        const scheme = sm[0];
        const afterScheme = pos + scheme.length;
        const qTok = scanQuotedValue(src, afterScheme, failUntil);
        if (qTok) {
          if (!HWS_LEAD_RE.test(qTok.value) && codePointLen(qTok.value) >= 8 && !looksLikePlaceholderOrPath(qTok.value, false)) {
            replacement = `${keyPart}${scheme}${qTok.quote}[SECRET_REDACTED:auth_header]${qTok.quote}`;
            matchEnd = qTok.endPos;
          }
        } else {
          AUTH_BARE_STICKY_RE.lastIndex = afterScheme;
          const bm = AUTH_BARE_STICKY_RE.exec(src);
          if (bm && codePointLen(bm[0]) >= 8 && !looksLikePlaceholderOrPath(bm[0], false)) {
            replacement = `${keyPart}${scheme}[SECRET_REDACTED:auth_header]`;
            matchEnd = afterScheme + bm[0].length;
          }
        }
      }
    }
    if (replacement !== null && replacement !== src.slice(matchStart, matchEnd)) {
      out += src.slice(lastEmit, matchStart) + replacement;
      lastEmit = matchEnd;
      AUTH_PREFIX_RE.lastIndex = matchEnd;
      if (onHit) onHit(matchStart, matchEnd);
    }
  }
  return lastEmit === 0 ? src : out + src.slice(lastEmit);
}

function applyKvSecretRule(src, onHit) {
  KV_PREFIX_RE.lastIndex = 0;
  const failUntil = new Map();
  let out = '';
  let lastEmit = 0;
  let m;
  while ((m = KV_PREFIX_RE.exec(src)) !== null) {
    const matchStart = m.index;
    if (matchStart < lastEmit) continue;
    const lead = m[1];
    const prefix = m[2];
    const pos = matchStart + m[0].length;
    let replacement = null;
    let matchEnd = -1;

    const qTok = scanQuotedValue(src, pos, failUntil);
    if (qTok) {
      KV_COLON_AFTER_STICKY_RE.lastIndex = qTok.endPos;
      const isKey = KV_COLON_AFTER_STICKY_RE.test(src);
      if (!isKey && codePointLen(qTok.value) >= 6 && !looksLikePlaceholderOrPath(qTok.value, true)) {
        replacement = `${lead}${prefix}${qTok.quote}[SECRET_REDACTED:kv_secret]${qTok.quote}`;
        matchEnd = qTok.endPos;
      }
    } else {
      KV_BARE_STICKY_RE.lastIndex = pos;
      const bm = KV_BARE_STICKY_RE.exec(src);
      if (bm && codePointLen(bm[1]) >= 8) {
        const secret = bm[1];
        const candEnd = pos + bm[0].length;
        const next = src[candEnd];
        const isCodeExpr = (
          next === '('
          || next === '['
          || (/^[A-Za-z_]\w*(?:\.[A-Za-z_]\w*)+$/.test(secret) && !/\d/.test(secret))
          || /^[a-z]+(?:_[a-z]+)+$/.test(secret)
          || (AMBIGUOUS_BARE_PREFIX_RE.test(prefix) && /^[A-Za-z_][A-Za-z0-9_-]*$/.test(secret) && !/\d/.test(secret))
        );
        if (!isCodeExpr && !looksLikePlaceholderOrPath(secret, true)) {
          replacement = `${lead}${prefix}[SECRET_REDACTED:kv_secret]`;
          matchEnd = candEnd;
        }
      }
    }
    if (replacement !== null && replacement !== src.slice(matchStart, matchEnd)) {
      out += src.slice(lastEmit, matchStart) + replacement;
      lastEmit = matchEnd;
      KV_PREFIX_RE.lastIndex = matchEnd;
      if (onHit) onHit(matchStart, matchEnd);
    }
  }
  return lastEmit === 0 ? src : out + src.slice(lastEmit);
}

const REDACT_RULES = [
  {
    id: 'private_key_header',
    re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g,
    replace: () => '[SECRET_REDACTED:private_key_header]',
  },
  {
    id: 'github_token',
    re: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g,
    replace: () => '[SECRET_REDACTED:github_token]',
  },
  {
    id: 'gitlab_token',
    re: /\bglpat-[A-Za-z0-9_-]{20,}\b/g,
    replace: () => '[SECRET_REDACTED:gitlab_token]',
  },
  {
    id: 'sk_api_key',
    re: /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}\b/g,
    replace: () => '[SECRET_REDACTED:sk_api_key]',
  },
  {
    id: 'aws_access_key',
    re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
    replace: () => '[SECRET_REDACTED:aws_access_key]',
  },
  {
    id: 'google_api_key',
    re: /\bAIza[0-9A-Za-z_-]{35}\b/g,
    replace: () => '[SECRET_REDACTED:google_api_key]',
  },
  {
    id: 'slack_token',
    re: /\bxox[baprs]-[0-9A-Za-z-]{10,}\b/g,
    replace: () => '[SECRET_REDACTED:slack_token]',
  },
  {
    id: 'telegram_bot_token',
    re: /\b\d{8,11}:AA[0-9A-Za-z_-]{33}\b/g,
    replace: () => '[SECRET_REDACTED:telegram_bot_token]',
  },
  {
    id: 'jwt_token',
    re: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g,
    replace: () => '[SECRET_REDACTED:jwt]',
  },
  {
    id: 'auth_header',
    apply: applyAuthHeaderRule,
  },
  {
    id: 'url_credentials',
    re: /((?:https?|postgres(?:ql)?|mysql|redis|mongodb(?:\+srv)?|amqp|ftp):\/\/[^/\s:@]{1,64}:)([^/\s@]{6,})(@)/gi,
    replace: (match, prefix, secret, suffix) => {
      if (looksLikePlaceholderOrPath(secret)) return null;
      return `${prefix}[SECRET_REDACTED:url_password]${suffix}`;
    },
  },
  {
    id: 'kv_secret',
    apply: applyKvSecretRule,
  },
];

function maskPrivateKeyBlocks(str) {
  if (!str || !str.includes('PRIVATE KEY')) return { text: str, count: 0 };
  PEM_BEGIN_GLOBAL_RE.lastIndex = 0;
  PEM_END_GLOBAL_RE.lastIndex = 0;
  const begins = [];
  const ends = [];
  let m;
  while ((m = PEM_BEGIN_GLOBAL_RE.exec(str)) !== null) {
    begins.push([m.index, m.index + m[0].length]);
  }
  if (!begins.length) return { text: str, count: 0 };
  while ((m = PEM_END_GLOBAL_RE.exec(str)) !== null) {
    ends.push([m.index, m.index + m[0].length]);
  }
  const parts = [];
  let pos = 0;
  let endPtr = 0;
  let count = 0;
  for (const [bStart, bEnd] of begins) {
    if (bStart < pos) continue;
    while (endPtr < ends.length && ends[endPtr][0] < bEnd) endPtr += 1;
    if (endPtr < ends.length) {
      const eEnd = ends[endPtr][1];
      parts.push(str.slice(pos, bStart), '[SECRET_REDACTED:private_key]');
      pos = eEnd;
      count += 1;
      continue;
    }
    // Unclosed BEGIN: align 1:1 with lib/indexer.py _mask_private_key_blocks in O(n)
    const prevNl = str.lastIndexOf('\n', bStart - 1);
    const uStart = prevNl < pos ? pos : prevNl + 1;
    const firstNl = str.indexOf('\n', bEnd);
    let uEnd = firstNl === -1 ? str.length : firstNl + 1;
    let hasContext = false;
    let cursor = uEnd;
    while (cursor < str.length) {
      const nextNl = str.indexOf('\n', cursor);
      const lineEnd = nextNl === -1 ? str.length : nextNl + 1;
      const rawLine = str.slice(cursor, lineEnd);
      const trimmed = rawLine.trim();
      if (trimmed && !isPemContinuation(trimmed, unwrapPemLine(trimmed), hasContext)) break;
      if (trimmed) hasContext = true;
      uEnd = lineEnd;
      cursor = lineEnd;
    }
    parts.push(str.slice(pos, uStart), '[SECRET_REDACTED:private_key]');
    if (uEnd > uStart && str[uEnd - 1] === '\n') {
      if (uEnd - 2 >= uStart && str[uEnd - 2] === '\r') parts.push('\r\n');
      else parts.push('\n');
    }
    pos = uEnd;
    count += 1;
  }
  if (count === 0) return { text: str, count: 0 };
  parts.push(str.slice(pos));
  return { text: parts.join(''), count };
}

function maskYamlMultilineSecrets(str) {
  if (!str || !str.includes('\n')) return { text: str, count: 0, rules: [], ranges: [] };
  const rawLines = str.split('\n');
  const n = rawLines.length;
  const crs = new Array(n);
  const lines = new Array(n);
  for (let k = 0; k < n; k += 1) {
    const ln = rawLines[k];
    if (ln.endsWith('\r')) {
      crs[k] = '\r';
      lines[k] = ln.slice(0, -1);
    } else {
      crs[k] = '';
      lines[k] = ln;
    }
  }
  let count = 0;
  const rules = new Set();
  const ranges = [];
  let i = 0;
  while (i < n) {
    const hm = YAML_SECRET_HEADER_RE.exec(lines[i]);
    if (hm) {
      const seqBaseInd = hm[1].length;
      const keyInd = seqBaseInd + (hm[2] ? hm[2].length : 0);
      const isAuth = hm[3].toLowerCase().endsWith('authorization');
      const rid = isAuth ? 'auth_header' : 'kv_secret';
      const marker = `[SECRET_REDACTED:${rid}]`;
      const blockInd = hm[4];
      if (blockInd) {
        let j = i + 1;
        let rFirst = -1;
        let rLast = -1;
        const digM = /[1-9]/.exec(blockInd);
        let scalarInd = digM ? (keyInd + Number(digM[0])) : -1;
        while (j < n) {
          const lj = lines[j];
          const tj = lj.trim();
          if (!tj) {
            j += 1;
            continue;
          }
          const indStr = (lj.match(/^[ \t]*/) || [''])[0];
          const indLen = indStr.length;
          if (indLen <= seqBaseInd) break;
          if (scalarInd === -1) {
            if (indLen < keyInd || (indLen === keyInd && YAML_MAPPING_OR_SEQ_LINE_RE.test(tj))) break;
            scalarInd = indLen;
          } else if (indLen < scalarInd) {
            break;
          }
          if (!looksLikePlaceholderOrPath(tj, !isAuth)) {
            lines[j] = `${indStr}${marker}`;
            if (rFirst === -1) rFirst = j;
            rLast = j;
          }
          j += 1;
        }
        if (rFirst !== -1) {
          count += 1;
          rules.add(rid);
          ranges.push([rFirst, rLast, rid, true]);
        }
        i = j;
        continue;
      }
      let firstIdx = i + 1;
      while (firstIdx < n && !lines[firstIdx].trim()) firstIdx += 1;
      if (firstIdx < n) {
        const l1 = lines[firstIdx];
        const t1 = l1.trim();
        const ind1 = (l1.match(/^[ \t]*/) || [''])[0];
        if (t1 && ind1.length > keyInd && !YAML_MAPPING_OR_SEQ_LINE_RE.test(t1)) {
          let j = firstIdx + 1;
          let rContLast = -1;
          const hadLeadingBlank = firstIdx > i + 1;
          while (j < n) {
            const lj = lines[j];
            const tj = lj.trim();
            if (!tj) {
              j += 1;
              continue;
            }
            const indj = (lj.match(/^[ \t]*/) || [''])[0];
            if (indj.length <= keyInd || YAML_MAPPING_OR_SEQ_LINE_RE.test(tj)) break;
            if (!looksLikePlaceholderOrPath(tj, !isAuth)) {
              lines[j] = `${indj}${marker}`;
              rContLast = j;
            }
            j += 1;
          }
          if (rContLast !== -1 || hadLeadingBlank) {
            let countedHere = false;
            if ((hadLeadingBlank || codePointLen(t1) < 8) && !looksLikePlaceholderOrPath(t1, !isAuth)) {
              lines[firstIdx] = `${ind1}${marker}`;
              count += 1;
              countedHere = true;
              if (rContLast === -1) rContLast = firstIdx;
            }
            if (rContLast !== -1) {
              rules.add(rid);
              ranges.push([countedHere ? firstIdx : (firstIdx + 1), rContLast, rid, countedHere]);
              i = j;
              continue;
            }
          }
        }
      }
      i += 1;
      continue;
    }
    const im = YAML_PLAIN_INLINE_KEY_RE.exec(lines[i]);
    if (im && i + 1 < n) {
      const seqBaseInd = im[1].length;
      const keyInd = seqBaseInd + (im[2] ? im[2].length : 0);
      const isAuth = im[4].toLowerCase().endsWith('authorization');
      const rid = isAuth ? 'auth_header' : 'kv_secret';
      const marker = `[SECRET_REDACTED:${rid}]`;
      const firstVal = stripYamlInlineComment(im[5]);
      let firstCont = i + 1;
      while (firstCont < n && !lines[firstCont].trim()) firstCont += 1;
      if (firstVal && firstCont < n) {
        const l1 = lines[firstCont];
        const t1 = l1.trim();
        const ind1 = (l1.match(/^[ \t]*/) || [''])[0];
        if (t1 && ind1.length > keyInd && !YAML_MAPPING_OR_SEQ_LINE_RE.test(t1)) {
          let j = firstCont;
          let rContLast = -1;
          while (j < n) {
            const lj = lines[j];
            const tj = lj.trim();
            if (!tj) {
              j += 1;
              continue;
            }
            const indj = (lj.match(/^[ \t]*/) || [''])[0];
            if (indj.length <= keyInd || YAML_MAPPING_OR_SEQ_LINE_RE.test(tj)) break;
            if (!looksLikePlaceholderOrPath(tj, !isAuth)) {
              lines[j] = `${indj}${marker}`;
              rContLast = j;
            }
            j += 1;
          }
          if (rContLast !== -1) {
            let countedHere = false;
            if (!looksLikePlaceholderOrPath(firstVal, !isAuth)) {
              const authSch = isAuth ? /^((?:Bearer|token|Basic)\s+)/i.exec(firstVal) : null;
              lines[i] = `${im[1]}${im[2] || ''}${im[3]}${authSch ? authSch[1] : ''}${marker}`;
              count += 1;
              countedHere = true;
            }
            rules.add(rid);
            ranges.push([countedHere ? i : firstCont, rContLast, rid, countedHere]);
            i = j;
            continue;
          }
        }
      }
    }
    i += 1;
  }
  if (ranges.length === 0) {
    return { text: str, count: 0, rules: [], ranges };
  }
  const outLines = new Array(n);
  for (let k = 0; k < n; k += 1) outLines[k] = lines[k] + crs[k];
  return { text: outLines.join('\n'), count, rules: [...rules], ranges };
}

function findLineForOffset(lineEnds, offset) {
  let lo = 0;
  let hi = lineEnds.length - 1;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (offset <= lineEnds[mid]) hi = mid;
    else lo = mid + 1;
  }
  return lo;
}

/**
 * Redact high-confidence secrets from text before returning to an MCP client.
 * Returns { text, count, rules } without ever logging or exposing raw values.
 */
function redactSecrets(text, opts = {}) {
  const str = typeof text === 'string' ? text : String(text ?? '');
  const enabled = opts.enabled !== undefined
    ? Boolean(opts.enabled)
    : isEnvEnabled(opts.env || process.env, 'GITEA_REDACT_SECRETS', true);
  if (!enabled || !str) return { text: str, count: 0, rules: [] };

  const pk = maskPrivateKeyBlocks(str);
  const ym = maskYamlMultilineSecrets(pk.text);
  let out = ym.text;
  let count = pk.count + ym.count;
  const hitRules = new Set();
  if (pk.count > 0) hitRules.add('private_key_block');
  for (const r of ym.rules) hitRules.add(r);

  for (const rule of REDACT_RULES) {
    if (rule.apply) {
      out = rule.apply(out, () => {
        count += 1;
        hitRules.add(rule.id);
      });
      continue;
    }
    out = out.replace(rule.re, (...args) => {
      const replaced = rule.replace(...args);
      if (replaced === null || replaced === args[0]) return args[0];
      count += 1;
      hitRules.add(rule.id);
      return replaced;
    });
  }

  return { text: out, count, rules: [...hitRules] };
}

/**
 * Redact secrets across a full line array while strictly preserving 1:1 line indices
 * for paginated `read_file` and line-numbered `search_code` rendering.
 */
function redactSecretsByLine(rawLines, opts = {}) {
  const lines = Array.isArray(rawLines) ? rawLines.map((l) => String(l ?? '')) : [];
  const enabled = opts.enabled !== undefined
    ? Boolean(opts.enabled)
    : isEnvEnabled(opts.env || process.env, 'GITEA_REDACT_SECRETS', true);
  if (!enabled || !lines.length) {
    return {
      lines,
      pkIndices: new Set(),
      pkRanges: [],
      yamlRanges: [],
      lineHits: new Map(),
    };
  }
  const pkInfo = findPrivateKeyLineIndices(lines);
  const afterPk = pkInfo.indices.size > 0
    ? lines.map((ln, idx) => (pkInfo.indices.has(idx) ? '[SECRET_REDACTED:private_key]' : ln))
    : lines;
  const joined = afterPk.join('\n');
  const ym = maskYamlMultilineSecrets(joined);
  let out = ym.text;
  const lineHits = new Map();
  const addLineHit = (lineIdx, ruleId) => {
    let cur = lineHits.get(lineIdx);
    if (!cur) {
      cur = { count: 0, rules: new Set() };
      lineHits.set(lineIdx, cur);
    }
    cur.count += 1;
    cur.rules.add(ruleId);
  };

  for (const rule of REDACT_RULES) {
    if (rule.apply) {
      const curSplit = out.split('\n');
      const lineEnds = new Array(curSplit.length);
      let acc = 0;
      for (let k = 0; k < curSplit.length; k += 1) {
        acc += curSplit[k].length;
        lineEnds[k] = acc;
        acc += 1;
      }
      out = rule.apply(out, (matchStart, matchEnd) => {
        const endPos = Math.max(matchStart, matchEnd - 1);
        addLineHit(findLineForOffset(lineEnds, endPos), rule.id);
      });
      continue;
    }
    rule.re.lastIndex = 0;
    if (!rule.re.test(out)) {
      rule.re.lastIndex = 0;
      continue;
    }
    rule.re.lastIndex = 0;
    const curSplit = out.split('\n');
    const lineEnds = new Array(curSplit.length);
    let acc = 0;
    for (let k = 0; k < curSplit.length; k += 1) {
      acc += curSplit[k].length;
      lineEnds[k] = acc;
      acc += 1;
    }
    out = out.replace(rule.re, (...args) => {
      const replaced = rule.replace(...args);
      if (replaced === null || replaced === args[0]) return args[0];
      const matchStr = args[0];
      const matchOffset = args[args.length - 2];
      const endPos = Math.max(matchOffset, matchOffset + matchStr.length - 1);
      const targetLine = findLineForOffset(lineEnds, endPos);
      addLineHit(targetLine, rule.id);
      return replaced;
    });
  }

  return {
    lines: out.split('\n'),
    pkIndices: pkInfo.indices,
    pkRanges: pkInfo.ranges,
    yamlRanges: ym.ranges,
    lineHits,
  };
}

const PEM_BEGIN_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
const PEM_END_RE = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/;
const PEM_BEGIN_GLOBAL_RE = /-----BEGIN [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_END_GLOBAL_RE = /-----END [A-Z0-9 ]*PRIVATE KEY(?: BLOCK)?-----/g;
const PEM_HEADER_RE = /^(?:Proc-Type|DEK-Info|Comment|Version|Hash|Charset)[ \t\r\f\v]*:/i;
const PEM_BODY_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const PEM_ASSIGNMENT_RE = /^(?:(?:const|let|var)[ \t\r\f\v]+)?[\w.]+[ \t\r\f\v]*(?:\+?=|\()[ \t\r\f\v]*(['"`])([^\n]+?)\1[ \t\r\f\v]*\)?$/;

/**
 * Strip common source/YAML/comment line framing (single comment prefix, quotes/backticks,
 * escaped trailing \r\n, trailing , ; + \) so embedded multiline PEM blocks are recognized.
 * Deliberately ignores Markdown headings (## / ###) to keep N8 pruning fast on docs.
 */
function unwrapPemLine(line) {
  let s = String(line ?? '').trim();
  if (!s || /^#{2,}[ \t\r\f\v]/.test(s)) return s;
  s = s.replace(/^(?:(?:\/\/|\/\*|#|\*|--|;|>|-[ \t\r\f\v]+)[ \t\r\f\v]*)+/, '');
  let endIdx = s.length;
  while (endIdx > 0) {
    if (endIdx >= 2 && s[endIdx - 2] === '*' && s[endIdx - 1] === '/') endIdx -= 2;
    else if (',;+\\'.includes(s[endIdx - 1])) endIdx -= 1;
    else break;
  }
  if (endIdx !== s.length) s = s.slice(0, endIdx);
  s = s.trimEnd();
  const quoted = s.match(/^(['"`])([^\n]*)\1$/) || PEM_ASSIGNMENT_RE.exec(s);
  if (quoted) {
    s = quoted[2].replace(/(?:\\r)?\\n$/, '');
  } else {
    s = s.replace(/^['"`]/, '').replace(/(?:\\r)?\\n['"`]?$/, '').replace(/['"`]$/, '');
  }
  return s.trim();
}

// Keep the continuation grammar in sync with lib/indexer.py. Short, unpadded
// chunks require earlier body/header context and stronger evidence than a word.
function looksLikeBase64Body(token, hasContext, bare = false) {
  if (/^=[A-Za-z0-9+/]{4}$/.test(token)) return true; // PGP checksum
  if (!PEM_BODY_RE.test(token)) return false;
  if (token.endsWith('=') && token.length >= 4) return true;
  if (bare && token.length >= 16) return true;
  if (token.length < 16 && (!hasContext || token.length < 4 || token.length % 4 !== 0)) return false;
  if (/^[0-9a-f]+$/.test(token) || /^[A-Z]?[a-z]+$/.test(token)) return false;
  if (token.includes('+')) return true;
  const hasUpper = /[A-Z]/.test(token);
  const hasLower = /[a-z]/.test(token);
  const hasDigit = /[0-9]/.test(token);
  const hasSlash = token.includes('/');
  if (hasUpper && hasLower && (hasDigit || hasSlash)) return true;
  if (hasUpper && /^[A-Z0-9]+$/.test(token)) return true;
  return (token.length < 16 || token.length >= 24) && hasUpper && hasLower;
}

function isPemContinuation(trimmed, unwrapped, hasContext) {
  return looksLikeBase64Body(trimmed, hasContext, true)
    || PEM_HEADER_RE.test(unwrapped)
    || (unwrapped !== trimmed && looksLikeBase64Body(unwrapped, hasContext));
}

/**
 * Identify 0-based line indices belonging to multiline PEM private-key blocks
 * across a full file, BEFORE any pagination or line-level snippet slicing.
 * Closed blocks cover [BEGIN .. END]; unclosed blocks cover BEGIN plus
 * subsequent PEM headers/base64 body lines until the first non-PEM line.
 */
function findPrivateKeyLineIndices(lines) {
  const indices = new Set();
  const ranges = [];
  if (!Array.isArray(lines) || !lines.length) return { indices, ranges };

  const n = lines.length;
  // 2.0.3 N1 + 2.0.4 F-02：按 (line, start, end) 一次性收集全部 BEGIN/END 偏移，
  // 指针单向前移保持 O(n)，同时处理同一行内 END 后紧跟新 BEGIN 的场景（与 lib/indexer.py 1:1 对齐）。
  const begins = [];
  const ends = [];
  for (let i = 0; i < n; i += 1) {
    const line = String(lines[i] ?? '');
    if (PEM_BEGIN_RE.test(line)) {
      PEM_BEGIN_GLOBAL_RE.lastIndex = 0;
      let m;
      while ((m = PEM_BEGIN_GLOBAL_RE.exec(line)) !== null) {
        begins.push({ line: i, start: m.index, end: m.index + m[0].length });
      }
    }
    if (PEM_END_RE.test(line)) {
      PEM_END_GLOBAL_RE.lastIndex = 0;
      let m;
      while ((m = PEM_END_GLOBAL_RE.exec(line)) !== null) {
        ends.push({ line: i, start: m.index, end: m.index + m[0].length });
      }
    }
  }
  let endPtr = 0;
  let curLine = 0;
  let curCol = 0;

  for (const b of begins) {
    if (b.line < curLine || (b.line === curLine && b.start < curCol)) continue;
    while (
      endPtr < ends.length
      && (ends[endPtr].line < b.line || (ends[endPtr].line === b.line && ends[endPtr].start < b.end))
    ) {
      endPtr += 1;
    }
    if (endPtr < ends.length) {
      const e = ends[endPtr];
      for (let k = b.line; k <= e.line; k += 1) indices.add(k);
      ranges.push([b.line, e.line]);
      curLine = e.line;
      curCol = e.end;
      continue;
    }
    // 之后再无 END：BEGIN 加紧随其后的 PEM 头/base64 正文行（含源码引号/注释包裹），遇到首个非 PEM 行为止。
    let last = b.line;
    let hasContext = false;
    indices.add(b.line);
    for (let j = b.line + 1; j < n; j += 1) {
      const trimmed = String(lines[j] ?? '').trim();
      if (trimmed && !isPemContinuation(trimmed, unwrapPemLine(trimmed), hasContext)) break;
      if (trimmed) hasContext = true;
      last = j;
      indices.add(j);
    }
    ranges.push([b.line, last]);
    curLine = last + 1;
    curCol = 0;
  }
  return { indices, ranges };
}

const PEM_HINT_RE = /PRIVATE KEY|^\s*-----|^\s*[A-Za-z0-9+/=]+\s*$|^\s*(?:Proc-Type|DEK-Info|Comment|Version|Hash|Charset)\s*:/i;
const PEM_UNWRAPPED_MARKER_RE = /PRIVATE KEY|^-----|^(?:Proc-Type|DEK-Info|Comment|Version|Hash|Charset)\s*:/i;
const INLINE_BASE64_CHUNK_RE = /[A-Za-z0-9+/]{16,}={0,2}/g;

/**
 * 命中行是否「可能属于」某个多行私钥块：覆盖裸 PEM 行、带源码/YAML 引号/注释/尾随标点包裹的行，
 * 以及行内赋值/拼接中的高熵 base64 片段（如 `pem += "MIIEvQ...\n";`）；
 * 同时排除普通代码标识符、十六进制 SHA 与路径，保持 N8 剪枝收益。
 */
function mightBePemBlockLine(text) {
  const s = String(text ?? '');
  if (PEM_HINT_RE.test(s)) return true;
  const trimmed = s.trim();
  if (!trimmed) return true;
  const unwrapped = unwrapPemLine(trimmed);
  if (isPemContinuation(trimmed, unwrapped, true) || PEM_UNWRAPPED_MARKER_RE.test(unwrapped)) return true;
  INLINE_BASE64_CHUNK_RE.lastIndex = 0;
  let m;
  while ((m = INLINE_BASE64_CHUNK_RE.exec(s)) !== null) {
    const tok = m[0];
    if (/^[A-Za-z]+$/.test(tok)) continue;
    if (looksLikeBase64Body(tok, false)) return true;
  }
  return false;
}

function getSecurityPolicy(env = process.env) {
  return {
    redactSecrets: isEnvEnabled(env, 'GITEA_REDACT_SECRETS', true),
    blockSensitivePaths: isEnvEnabled(env, 'GITEA_BLOCK_SENSITIVE_PATHS', true),
  };
}

/**
 * v2.0.8 C11：只读/探测子进程不继承已知 Gitea 凭据变量。
 * 返回过滤后的浅拷贝，绝不修改入参（process.env 保持不变，token_configured 语义不受影响）。
 * Windows 环境变量名不区分大小写（`Gitea_Token` 与 `GITEA_TOKEN` 是同一变量），按大写比较；
 * POSIX 区分大小写，只按精确名匹配。sync_mirror 主调用不经过本函数。
 */
const CREDENTIAL_ENV_KEYS = Object.freeze(['GITEA_TOKEN', 'GITEA_API_TOKEN', 'GITQ_API_TOKEN', 'API_TOKEN', 'GITQ_ASKPASS_TOKEN']);
const CREDENTIAL_ENV_KEYS_UPPER = new Set(CREDENTIAL_ENV_KEYS);

function stripCredentialEnv(env = process.env, isWin = process.platform === 'win32') {
  const out = {};
  for (const [k, v] of Object.entries(env || {})) {
    const credentialKey = isWin ? k.toUpperCase() : k;
    if (CREDENTIAL_ENV_KEYS_UPPER.has(credentialKey) || /(?:_TOKEN|_API_KEY)$/.test(credentialKey)) continue;
    out[k] = v;
  }
  return out;
}

export {
  CREDENTIAL_ENV_KEYS,
  stripCredentialEnv,
  REDACT_RULES,
  findPrivateKeyLineIndices,
  mightBePemBlockLine,
  getSecurityPolicy,
  isEnvEnabled,
  isSensitivePath,
  redactSecrets,
  redactSecretsByLine,
};
