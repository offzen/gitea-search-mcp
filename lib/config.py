#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Shared effective-configuration resolver for Python entry points."""

import ipaddress
import json
import math
import os
import re
import stat
import sys
from pathlib import Path
from urllib.parse import parse_qsl, urlsplit

PLACEHOLDER_OWNERS = {"myorg", "example-org", "your-org", "your-owner"}
_SUPPORTED_TOP_LEVEL_KEYS = {"gitea", "storage", "mirror_root", "owners", "vector"}
_SUPPORTED_KEY_TREE = {
    "gitea": {
        "owners": None,
        "url": None,
        "remote": None,
        "git_user": None,
    },
    "storage": {"mirror_root": None},
    "vector": {
        "enabled": None,
        "default_mode": None,
        "rrf_k": None,
        "embedding": {
            "provider": None,
            "query_url": None,
            "model": None,
            "dimension": None,
            "query_prefix": None,
            "max_input_chars": None,
            "timeout_ms": None,
        },
        "store": {
            "provider": None,
            "url": None,
            "collection": None,
            "repo_filter_mode": None,
            "timeout_ms": None,
        },
    },
}

_FORBIDDEN_VECTOR_SECRET_KEYS = {
    "api_key", "apikey", "token", "secret", "password", "passwd",
    "authorization", "bearer", "access_key", "private_key",
}
_VECTOR_MODES = {"lexical", "semantic", "hybrid"}
_EMBED_PROVIDERS = {"tei", "openai"}
_STORE_PROVIDERS = {"qdrant", "http"}
_REPO_FILTER_MODES = {"auto", "qualified", "bare"}
_COLLECTION_RE = re.compile(r"^[A-Za-z0-9._-]+$")
_GIT_USER_RE = re.compile(r"^[A-Za-z0-9._][A-Za-z0-9._-]*$")
_SCHEME_RE = re.compile(r"^([A-Za-z][A-Za-z0-9+.-]*):\/\/")
_WS_OR_CTRL_RE = re.compile(r"[\s\x00-\x1f\x7f]")
_INT_ENV_RE = re.compile(r"^-?[0-9]+$")
_ASCII_DIGITS_RE = re.compile(r"^[0-9]+$")
_POS_NUM_RE = re.compile(r"^(?:[0-9]+(?:\.[0-9]+)?|\.[0-9]+)$")
_MAX_SAFE_INT = 9007199254740991
_MAX_TIMEOUT_MS = 600000
_DISABLED_POLICY_VALUES = {"0", "false", "off", "no", "none"}
_ENABLED_POLICY_VALUES = {"1", "true", "yes", "on"}
_DEFAULT_INDEX_EXTS = (
    ".bash", ".cfg", ".conf", ".env", ".ini", ".json", ".markdown", ".md",
    ".properties", ".rst", ".service", ".sh", ".socket", ".sql", ".timer",
    ".toml", ".txt", ".yaml", ".yml",
)
_SENSITIVE_INDEX_EXTS = {
    ".pem", ".key", ".p12", ".pfx", ".jks", ".kdbx", ".ppk", ".ovpn", ".token",
    ".tar", ".tgz", ".zip",
}
_DEFAULT_SESSION_PATHS = ("sessions/", "session-summaries.md")

_WARNED_LEGACY_ENV = set()
_WARNED_MIGRATIONS = set()


def _write_stderr_utf8(text):
    stream = sys.stderr
    if stream is None:
        return
    enc = (getattr(stream, "encoding", None) or "").lower().replace("-", "").replace("_", "")
    if enc not in ("utf8", "utf8mb4"):
        rc = getattr(stream, "reconfigure", None)
        if rc is not None:
            try:
                rc(encoding="utf-8", errors="backslashreplace")
            except (ValueError, OSError):
                pass
    stream.write(text)


def _warn_once(store, key, message):
    if key in store:
        return
    store.add(key)
    _write_stderr_utf8(f"[gitea-search-mcp] ⚠️ {message}\n")


def _safe_config_key(path):
    return path if path and all(ch.isalnum() or ch in "_.-" for ch in path) else "<invalid-key-name>"


def _collect_unknown_paths(obj, schema, prefix, out):
    for key, value in obj.items():
        full_key = f"{prefix}.{key}" if prefix else str(key)
        if key not in schema:
            out.append(full_key)
            continue
        child_schema = schema[key]
        if child_schema and isinstance(value, dict):
            _collect_unknown_paths(value, child_schema, full_key, out)


def _config_warnings(data):
    """Report ignored config key paths without ever echoing their values."""
    if not isinstance(data, dict):
        return []
    paths = []
    for key, value in data.items():
        if key not in _SUPPORTED_TOP_LEVEL_KEYS:
            paths.append(str(key))
            continue
        section_schema = _SUPPORTED_KEY_TREE.get(key)
        if section_schema and isinstance(value, dict):
            _collect_unknown_paths(value, section_schema, key, paths)
    return [
        f'config: key "{_safe_config_key(path)}" is not supported and is ignored'
        for path in sorted(paths)
    ]


def _platform_data_base():
    if os.name == "nt":
        return os.environ.get("LOCALAPPDATA") or str(Path.home() / "AppData" / "Local")
    if sys_platform() == "darwin":
        return str(Path.home() / "Library" / "Application Support")
    return os.environ.get("XDG_DATA_HOME") or str(Path.home() / ".local" / "share")


def _platform_default_root():
    base = Path(_platform_data_base())
    preferred = str(base / "gitea-search-mcp" / "mirror")
    legacy = str(base / "dsh-gitea-search" / "mirror")
    if not os.path.exists(preferred) and os.path.exists(legacy):
        notice = f"config: using legacy default mirror directory {legacy}; migrate to {preferred}"
        _warn_once(_WARNED_MIGRATIONS, f"mirror:{legacy}", notice)
        return legacy, notice
    return preferred, None


def sys_platform():
    return sys.platform


def _config_candidates(explicit_config=None, project_dir=None):
    out = []
    if explicit_config:
        out.append((Path(explicit_config).expanduser(), "explicit-config", False))
    env_path = os.environ.get("GITEA_SEARCH_CONFIG")
    if env_path and not explicit_config:
        out.append((Path(env_path).expanduser(), "env-config", False))
    out.append((Path.home() / ".config" / "gitea-search-mcp" / "config.json", "user-config", False))
    out.append((Path.home() / ".config" / "dsh-gitea-search" / "config.json", "user-config", True))
    if project_dir:
        out.append((Path(project_dir) / "config.json", "project-config", False))
    return out


def _json_type(value):
    """JSON type name shared (verbatim) with lib/config.mjs so both sides emit identical errors."""
    if value is None:
        return "null"
    if isinstance(value, bool):
        return "boolean"
    if isinstance(value, (int, float)):
        return "number"
    if isinstance(value, str):
        return "string"
    if isinstance(value, list):
        return "array"
    return "object"


def _is_strict_int(value):
    if isinstance(value, bool):
        return False
    if isinstance(value, int):
        return abs(value) <= _MAX_SAFE_INT
    if isinstance(value, float):
        return math.isfinite(value) and value.is_integer() and abs(int(value)) <= _MAX_SAFE_INT
    return False


def _as_int(value):
    return int(value)


_SECRET_QUERY_KEY_RE = re.compile(
    r"(?:^|[_.-])(?:token|key|apikey|secret|pass(?:word|wd)?|pwd|auth(?:orization)?|bearer|cred(?:ential)?s?|sig(?:nature)?)s?(?:$|[_.-])",
    re.IGNORECASE,
)
_SECRET_QUERY_VAL_RE = re.compile(
    r"(?:^(?:sk|rk|pk)-[A-Za-z0-9_-]{8,}|^(?:gh[pousr]|github_pat)_[A-Za-z0-9_]{8,}|^glpat-[A-Za-z0-9_-]{8,}|^xox[baprs]-|^AKIA[0-9A-Z]{16}|^AIza[0-9A-Za-z_-]{20,}|^Bearer\s+)",
    re.IGNORECASE,
)


def _validate_http_url(raw, label, prefix):
    s = str(raw).strip()
    if not s:
        return None
    if _WS_OR_CTRL_RE.search(s):
        return f'{prefix}"{label}" must be a valid http(s) URL without whitespace'
    if "#" in s:
        return f'{prefix}"{label}" must not contain URL fragments (#)'
    m = _SCHEME_RE.match(s)
    if not m or m.group(1).lower() not in ("http", "https"):
        return f'{prefix}"{label}" must use http:// or https://'
    after_scheme = s[len(m.group(0)):]
    authority = re.split(r"[/?#]", after_scheme, maxsplit=1)[0]
    if not authority:
        return f'{prefix}"{label}" must include a hostname'
    if "@" in authority:
        return f'{prefix}"{label}" must not contain embedded credentials (userinfo@)'
    try:
        parsed = urlsplit(s)
        _ = parsed.port
    except ValueError:
        return f'{prefix}"{label}" is not a valid http(s) URL'
    if not parsed.hostname:
        return f'{prefix}"{label}" must include a hostname'
    if parsed.username or parsed.password:
        return f'{prefix}"{label}" must not contain embedded credentials (userinfo@)'
    if parsed.query:
        for qk, qv in parse_qsl(parsed.query, keep_blank_values=True):
            norm_qk = re.sub(r"([a-z0-9])([A-Z])", r"\1_\2", str(qk or ""))
            if _SECRET_QUERY_KEY_RE.search(norm_qk) or _SECRET_QUERY_VAL_RE.search(str(qv or "")):
                return f'{prefix}"{label}" must not contain embedded credentials in query parameters'
    host = parsed.hostname
    if ":" in host:
        try:
            ipaddress.IPv6Address(host)
        except ValueError:
            return f'{prefix}"{label}" is not a valid http(s) URL'
    else:
        raw_host = authority.split(":", 1)[0]
        if not re.fullmatch(r"[A-Za-z0-9._\-\u0080-\U0010ffff]+", raw_host):
            return f'{prefix}"{label}" is not a valid http(s) URL'
        if any(ord(ch) > 127 for ch in raw_host):
            try:
                for lbl in raw_host.rstrip(".").split("."):
                    if lbl:
                        lbl.encode("idna")
            except UnicodeError:
                return f'{prefix}"{label}" is not a valid http(s) URL'
        labels = host.rstrip(".").split(".")
        if labels and _ASCII_DIGITS_RE.fullmatch(labels[-1]):
            try:
                if len(labels) != 4 or any(not _ASCII_DIGITS_RE.fullmatch(p) for p in labels):
                    return f'{prefix}"{label}" is not a valid http(s) URL'
                ipaddress.IPv4Address(host.rstrip("."))
            except ValueError:
                return f'{prefix}"{label}" is not a valid http(s) URL'
    return None


def _validate_remote(raw, label, prefix):
    s = str(raw).strip()
    if not s:
        return None
    if _WS_OR_CTRL_RE.search(s):
        return f'{prefix}"{label}" must not contain whitespace or control characters'
    if s.startswith("-"):
        return f'{prefix}"{label}" must not start with "-"'
    if ":" in s:
        return f'{prefix}"{label}" must be an SSH host or alias without ":" or URL scheme'
    return None


def _validate_git_user(raw, label, prefix):
    s = str(raw).strip()
    if not s:
        return None
    if not _GIT_USER_RE.fullmatch(s):
        return f'{prefix}"{label}" must match ^[A-Za-z0-9._][A-Za-z0-9._-]*$'
    return None


def _collect_forbidden_secret_keys(node, prefix_path, out):
    if isinstance(node, list):
        for idx, item in enumerate(node):
            if isinstance(item, (dict, list)):
                _collect_forbidden_secret_keys(item, f"{prefix_path}.{idx}", out)
        return
    if not isinstance(node, dict):
        return
    for key in sorted(node.keys()):
        value = node[key]
        full_key = f"{prefix_path}.{key}"
        if str(key).lower() in _FORBIDDEN_VECTOR_SECRET_KEYS:
            out.append(full_key)
            continue
        if isinstance(value, (dict, list)):
            _collect_forbidden_secret_keys(value, full_key, out)


def _validate_vector_section(vector, prefix, errors):
    secret_keys = []
    _collect_forbidden_secret_keys(vector, "vector", secret_keys)
    for key_path in secret_keys:
        errors.append(
            f'{prefix}"{_safe_config_key(key_path)}" is not allowed in config.json; '
            "inject secrets via environment variables (GITEA_EMBED_API_KEY / GITEA_VECTOR_API_KEY)"
        )

    enabled = vector.get("enabled")
    if enabled is not None and not isinstance(enabled, bool):
        errors.append(f'{prefix}"vector.enabled" must be a boolean, got {_json_type(enabled)}')

    default_mode = vector.get("default_mode")
    if default_mode is not None:
        if not isinstance(default_mode, str):
            errors.append(f'{prefix}"vector.default_mode" must be a string, got {_json_type(default_mode)}')
        elif default_mode not in _VECTOR_MODES:
            errors.append(f'{prefix}"vector.default_mode" must be one of lexical, semantic, hybrid')

    rrf_k = vector.get("rrf_k")
    if rrf_k is not None:
        if not _is_strict_int(rrf_k) or _as_int(rrf_k) < 1:
            errors.append(f'{prefix}"vector.rrf_k" must be an integer >= 1')

    for sub in ("embedding", "store"):
        val = vector.get(sub)
        if val is not None and not isinstance(val, dict):
            errors.append(f'{prefix}"vector.{sub}" must be an object, got {_json_type(val)}')

    emb = vector.get("embedding") if isinstance(vector.get("embedding"), dict) else {}
    provider = emb.get("provider")
    if provider is not None:
        if not isinstance(provider, str):
            errors.append(f'{prefix}"vector.embedding.provider" must be a string, got {_json_type(provider)}')
        elif provider not in _EMBED_PROVIDERS:
            errors.append(f'{prefix}"vector.embedding.provider" must be one of tei, openai')

    query_url = emb.get("query_url")
    if query_url is not None:
        if not isinstance(query_url, str):
            errors.append(f'{prefix}"vector.embedding.query_url" must be a string, got {_json_type(query_url)}')
        else:
            url_err = _validate_http_url(query_url, "vector.embedding.query_url", prefix)
            if url_err:
                errors.append(url_err)

    for field, val in (
        ("vector.embedding.model", emb.get("model")),
        ("vector.embedding.query_prefix", emb.get("query_prefix")),
    ):
        if val is not None and not isinstance(val, str):
            errors.append(f'{prefix}"{field}" must be a string, got {_json_type(val)}')

    for field, val, min_v in (
        ("vector.embedding.dimension", emb.get("dimension"), 1),
        ("vector.embedding.max_input_chars", emb.get("max_input_chars"), 1),
    ):
        if val is not None and (not _is_strict_int(val) or _as_int(val) < min_v):
            errors.append(f'{prefix}"{field}" must be an integer >= {min_v}')
    emb_timeout = emb.get("timeout_ms")
    if emb_timeout is not None and (not _is_strict_int(emb_timeout) or _as_int(emb_timeout) < 100 or _as_int(emb_timeout) > _MAX_TIMEOUT_MS):
        errors.append(f'{prefix}"vector.embedding.timeout_ms" must be an integer between 100 and {_MAX_TIMEOUT_MS}')

    store = vector.get("store") if isinstance(vector.get("store"), dict) else {}
    store_provider = store.get("provider")
    if store_provider is not None:
        if not isinstance(store_provider, str):
            errors.append(f'{prefix}"vector.store.provider" must be a string, got {_json_type(store_provider)}')
        elif store_provider not in _STORE_PROVIDERS:
            errors.append(f'{prefix}"vector.store.provider" must be one of qdrant, http')

    store_url = store.get("url")
    if store_url is not None:
        if not isinstance(store_url, str):
            errors.append(f'{prefix}"vector.store.url" must be a string, got {_json_type(store_url)}')
        else:
            url_err = _validate_http_url(store_url, "vector.store.url", prefix)
            if url_err:
                errors.append(url_err)

    collection = store.get("collection")
    if collection is not None:
        if not isinstance(collection, str):
            errors.append(f'{prefix}"vector.store.collection" must be a string, got {_json_type(collection)}')
        elif collection.strip() and not _COLLECTION_RE.fullmatch(collection.strip()):
            errors.append(f'{prefix}"vector.store.collection" must match ^[A-Za-z0-9._-]+$')

    repo_filter_mode = store.get("repo_filter_mode")
    if repo_filter_mode is not None:
        if not isinstance(repo_filter_mode, str):
            errors.append(f'{prefix}"vector.store.repo_filter_mode" must be a string, got {_json_type(repo_filter_mode)}')
        elif repo_filter_mode not in _REPO_FILTER_MODES:
            errors.append(f'{prefix}"vector.store.repo_filter_mode" must be one of auto, qualified, bare')

    store_timeout = store.get("timeout_ms")
    if store_timeout is not None and (not _is_strict_int(store_timeout) or _as_int(store_timeout) < 100 or _as_int(store_timeout) > _MAX_TIMEOUT_MS):
        errors.append(f'{prefix}"vector.store.timeout_ms" must be an integer between 100 and {_MAX_TIMEOUT_MS}')


def _read_config(explicit_config=None, project_dir=None):
    """Return (data, path, source, errors, migration_warning); never raises for a bad/missing config file.

    Contract (single source of truth, mirrored in lib/config.mjs):
      * an explicitly requested file (--config / GITEA_SEARCH_CONFIG) that is missing or not a
        regular file is an error and NEVER falls back to the user/project config;
      * fallback to user/project config only happens when nothing was requested explicitly;
      * unreadable / non-JSON / wrongly-typed content is reported in ``errors``.
    """
    preferred_user_config = os.path.abspath(str(Path.home() / ".config" / "gitea-search-mcp" / "config.json"))
    for path, source, is_legacy_user in _config_candidates(explicit_config, project_dir):
        full = os.path.abspath(str(path))
        explicit = source in ("explicit-config", "env-config")
        if not os.path.isfile(full):
            if explicit:
                origin = "--config" if source == "explicit-config" else "GITEA_SEARCH_CONFIG"
                kind = "is not a regular file" if os.path.exists(full) else "does not exist"
                return {}, None, source, [
                    f"{origin} points to a config file that {kind}: {full} "
                    "(an explicitly specified config never falls back to user/project config)"
                ], None
            continue
        try:
            raw_txt = Path(full).read_text(encoding="utf-8-sig")
        except (OSError, UnicodeDecodeError):
            return {}, full, source, [f"invalid config file {full}: unable to read file"], None
        try:
            data = json.loads(raw_txt)
        except ValueError:
            return {}, full, source, [f"invalid config file {full}: malformed JSON syntax"], None
        errors = _validate_config(data, full)
        if errors:
            return {}, full, source, errors, None
        migration_warning = None
        if is_legacy_user:
            migration_warning = f"config: using legacy user config path {full}; migrate to {preferred_user_config}"
            _warn_once(_WARNED_MIGRATIONS, f"user-config:{full}", migration_warning)
        return data, full, source, [], migration_warning
    return {}, None, None, [], None


def _validate_config(data, full):
    """Structural validation of a parsed config file; returns a list of error strings."""
    prefix = f"invalid config file {full}: "
    if not isinstance(data, dict):
        return [prefix + f"top-level value must be a JSON object, got {_json_type(data)}"]
    errors = []
    for section in ("storage", "gitea", "vector"):
        value = data.get(section)
        if value is not None and not isinstance(value, dict):
            errors.append(prefix + f'"{section}" must be an object, got {_json_type(value)}')
    storage = data.get("storage") if isinstance(data.get("storage"), dict) else {}
    gitea = data.get("gitea") if isinstance(data.get("gitea"), dict) else {}
    for label, value in (("storage.mirror_root", storage.get("mirror_root")), ("mirror_root", data.get("mirror_root"))):
        if value is not None and not isinstance(value, str):
            errors.append(prefix + f'"{label}" must be a string, got {_json_type(value)}')
    for label, value in (("gitea.owners", gitea.get("owners")), ("owners", data.get("owners"))):
        if value is None or isinstance(value, str):
            continue
        if not isinstance(value, list):
            errors.append(prefix + f'"{label}" must be a string or an array of strings, got {_json_type(value)}')
            continue
        for index, item in enumerate(value):
            if not isinstance(item, str):
                errors.append(prefix + f'"{label}" items must be strings, item {index} is {_json_type(item)}')
                break
    gitea_url = gitea.get("url")
    if gitea_url is not None:
        if not isinstance(gitea_url, str):
            errors.append(prefix + f'"gitea.url" must be a string, got {_json_type(gitea_url)}')
        else:
            url_err = _validate_http_url(gitea_url, "gitea.url", prefix)
            if url_err:
                errors.append(url_err)
    gitea_remote = gitea.get("remote")
    if gitea_remote is not None:
        if not isinstance(gitea_remote, str):
            errors.append(prefix + f'"gitea.remote" must be a string, got {_json_type(gitea_remote)}')
        else:
            rem_err = _validate_remote(gitea_remote, "gitea.remote", prefix)
            if rem_err:
                errors.append(rem_err)
    gitea_user = gitea.get("git_user")
    if gitea_user is not None:
        if not isinstance(gitea_user, str):
            errors.append(prefix + f'"gitea.git_user" must be a string, got {_json_type(gitea_user)}')
        else:
            usr_err = _validate_git_user(gitea_user, "gitea.git_user", prefix)
            if usr_err:
                errors.append(usr_err)
    if isinstance(data.get("vector"), dict):
        _validate_vector_section(data["vector"], prefix, errors)
    return errors


def _split_csv(raw):
    if isinstance(raw, list):
        values = raw
    else:
        values = str(raw or "").split(",")
    return [str(v).strip() for v in values if str(v).strip()]


def _pick_owners(layers):
    """First layer whose *normalized* list is non-empty wins.

    Single cross-language contract: an empty array / empty string / ``" , "`` is an empty set,
    equivalent to "not set", so the next layer is consulted (lib/config.mjs does the same).
    """
    for raw, source in layers:
        names = _split_csv(raw)
        if names:
            return names, source
    return [], "missing"


def _parse_bool_env(name, errors):
    raw = os.environ.get(name)
    if raw is None or not str(raw).strip():
        return None
    norm = str(raw).strip().lower()
    if norm in ("1", "true", "yes", "on"):
        return True
    if norm in ("0", "false", "no", "off"):
        return False
    errors.append(f"invalid env {name}: must be a boolean (1/true/0/false)")
    return None


def _parse_int_env(name, min_v, errors):
    raw = os.environ.get(name)
    trimmed = (raw or "").strip(_POLICY_NUMERIC_WHITESPACE)
    if not trimmed:
        return None
    if not _INT_ENV_RE.fullmatch(trimmed):
        errors.append(f"invalid env {name}: must be an integer >= {min_v}")
        return None
    # Avoid Python's integer conversion limit, including long zero padding.
    digits = trimmed.lstrip("-").lstrip("0") or "0"
    num = int(digits, 10) if len(digits) <= len(str(_MAX_SAFE_INT)) else _MAX_SAFE_INT + 1
    if trimmed.startswith("-") or num > _MAX_SAFE_INT or num < min_v:
        errors.append(f"invalid env {name}: must be an integer >= {min_v}")
        return None
    return num


def _resolve_vector_config(loaded_data, file_source, errors):
    file_vec = loaded_data.get("vector") if isinstance(loaded_data.get("vector"), dict) else {}
    file_emb = file_vec.get("embedding") if isinstance(file_vec.get("embedding"), dict) else {}
    file_store = file_vec.get("store") if isinstance(file_vec.get("store"), dict) else {}
    sources = {}

    env_enabled = _parse_bool_env("GITEA_VECTOR_ENABLED", errors)
    if env_enabled is not None:
        enabled = env_enabled
        sources["enabled"] = "env"
    elif isinstance(file_vec.get("enabled"), bool):
        enabled = file_vec["enabled"]
        sources["enabled"] = file_source
    else:
        enabled = False
        sources["enabled"] = "default"

    env_mode_raw = (os.environ.get("GITEA_VECTOR_DEFAULT_MODE") or "").strip()
    if env_mode_raw:
        if env_mode_raw not in _VECTOR_MODES:
            errors.append("invalid env GITEA_VECTOR_DEFAULT_MODE: must be one of lexical, semantic, hybrid")
            default_mode = "hybrid" if enabled else "lexical"
        else:
            default_mode = env_mode_raw
        sources["default_mode"] = "env"
    elif isinstance(file_vec.get("default_mode"), str) and file_vec.get("default_mode"):
        default_mode = file_vec["default_mode"]
        sources["default_mode"] = file_source
    else:
        default_mode = "hybrid" if enabled else "lexical"
        sources["default_mode"] = "default"

    if _is_strict_int(file_vec.get("rrf_k")):
        rrf_k = _as_int(file_vec["rrf_k"])
        sources["rrf_k"] = file_source
    else:
        rrf_k = 60
        sources["rrf_k"] = "default"

    env_emb_provider = (os.environ.get("GITEA_EMBED_PROVIDER") or "").strip()
    if env_emb_provider:
        if env_emb_provider not in _EMBED_PROVIDERS:
            errors.append("invalid env GITEA_EMBED_PROVIDER: must be one of tei, openai")
            emb_provider = "tei"
        else:
            emb_provider = env_emb_provider
        sources["embedding.provider"] = "env"
    elif isinstance(file_emb.get("provider"), str) and file_emb.get("provider"):
        emb_provider = file_emb["provider"]
        sources["embedding.provider"] = file_source
    else:
        emb_provider = "tei"
        sources["embedding.provider"] = "default"

    env_query_url = (os.environ.get("GITEA_EMBED_QUERY_URL") or "").strip()
    had_query_url_err = False
    if env_query_url:
        err = _validate_http_url(env_query_url, "GITEA_EMBED_QUERY_URL", "invalid env: ")
        if err:
            errors.append(err)
            had_query_url_err = True
            query_url = ""
        else:
            query_url = env_query_url
        sources["embedding.query_url"] = "env"
    elif isinstance(file_emb.get("query_url"), str) and file_emb.get("query_url").strip():
        raw_file_qurl = file_emb["query_url"].strip()
        if _validate_http_url(raw_file_qurl, "vector.embedding.query_url", ""):
            had_query_url_err = True
            query_url = ""
        else:
            query_url = raw_file_qurl
        sources["embedding.query_url"] = file_source
    else:
        query_url = ""
        sources["embedding.query_url"] = "default"

    env_model = (os.environ.get("GITEA_EMBED_MODEL") or "").strip()
    if env_model:
        model = env_model
        sources["embedding.model"] = "env"
    elif isinstance(file_emb.get("model"), str) and file_emb.get("model").strip():
        model = file_emb["model"].strip()
        sources["embedding.model"] = file_source
    else:
        model = "bge-small-zh-v1.5"
        sources["embedding.model"] = "default"

    env_dim = _parse_int_env("GITEA_EMBED_DIMENSION", 1, errors)
    if env_dim is not None:
        dimension = env_dim
        sources["embedding.dimension"] = "env"
    elif _is_strict_int(file_emb.get("dimension")):
        dimension = _as_int(file_emb["dimension"])
        sources["embedding.dimension"] = file_source
    else:
        dimension = 512
        sources["embedding.dimension"] = "default"

    if "GITEA_EMBED_QUERY_PREFIX" in os.environ:
        query_prefix = str(os.environ["GITEA_EMBED_QUERY_PREFIX"])
        sources["embedding.query_prefix"] = "env"
    elif isinstance(file_emb.get("query_prefix"), str):
        query_prefix = file_emb["query_prefix"]
        sources["embedding.query_prefix"] = file_source
    else:
        query_prefix = ""
        sources["embedding.query_prefix"] = "default"

    max_input_chars = _as_int(file_emb["max_input_chars"]) if _is_strict_int(file_emb.get("max_input_chars")) else 1200
    emb_timeout_ms = _as_int(file_emb["timeout_ms"]) if _is_strict_int(file_emb.get("timeout_ms")) else 15000

    env_store_provider = (os.environ.get("GITEA_VECTOR_STORE") or "").strip()
    if env_store_provider:
        if env_store_provider not in _STORE_PROVIDERS:
            errors.append("invalid env GITEA_VECTOR_STORE: must be one of qdrant, http")
            store_provider = "qdrant"
        else:
            store_provider = env_store_provider
        sources["store.provider"] = "env"
    elif isinstance(file_store.get("provider"), str) and file_store.get("provider"):
        store_provider = file_store["provider"]
        sources["store.provider"] = file_source
    else:
        store_provider = "qdrant"
        sources["store.provider"] = "default"

    env_store_url = (os.environ.get("GITEA_VECTOR_URL") or "").strip()
    had_store_url_err = False
    if env_store_url:
        err = _validate_http_url(env_store_url, "GITEA_VECTOR_URL", "invalid env: ")
        if err:
            errors.append(err)
            had_store_url_err = True
            store_url = ""
        else:
            store_url = env_store_url
        sources["store.url"] = "env"
    elif isinstance(file_store.get("url"), str) and file_store.get("url").strip():
        raw_file_surl = file_store["url"].strip()
        if _validate_http_url(raw_file_surl, "vector.store.url", ""):
            had_store_url_err = True
            store_url = ""
        else:
            store_url = raw_file_surl
        sources["store.url"] = file_source
    else:
        store_url = ""
        sources["store.url"] = "default"

    env_collection = (os.environ.get("GITEA_VECTOR_COLLECTION") or "").strip()
    if env_collection:
        if not _COLLECTION_RE.fullmatch(env_collection):
            errors.append("invalid env GITEA_VECTOR_COLLECTION: must match ^[A-Za-z0-9._-]+$")
        collection = env_collection
        sources["store.collection"] = "env"
    elif isinstance(file_store.get("collection"), str) and file_store.get("collection").strip():
        collection = file_store["collection"].strip()
        sources["store.collection"] = file_source
    else:
        collection = "gitea_docs_v2"
        sources["store.collection"] = "default"

    env_repo_filter_mode = (os.environ.get("GITEA_VECTOR_REPO_FILTER_MODE") or "").strip()
    if env_repo_filter_mode:
        if env_repo_filter_mode not in _REPO_FILTER_MODES:
            errors.append("invalid env GITEA_VECTOR_REPO_FILTER_MODE: must be one of auto, qualified, bare")
            repo_filter_mode = "auto"
        else:
            repo_filter_mode = env_repo_filter_mode
        sources["store.repo_filter_mode"] = "env"
    elif isinstance(file_store.get("repo_filter_mode"), str) and file_store.get("repo_filter_mode"):
        repo_filter_mode = file_store["repo_filter_mode"]
        sources["store.repo_filter_mode"] = file_source
    else:
        repo_filter_mode = "auto"
        sources["store.repo_filter_mode"] = "default"

    store_timeout_ms = _as_int(file_store["timeout_ms"]) if _is_strict_int(file_store.get("timeout_ms")) else 15000

    if enabled:
        if not query_url and not had_query_url_err:
            errors.append("vector.embedding.query_url is required when vector.enabled is true")
        if not store_url and not had_store_url_err:
            errors.append("vector.store.url is required when vector.enabled is true")

    return {
        "enabled": enabled,
        "default_mode": default_mode,
        "rrf_k": rrf_k,
        "embedding": {
            "provider": emb_provider,
            "query_url": query_url,
            "model": model,
            "dimension": dimension,
            "query_prefix": query_prefix,
            "max_input_chars": max_input_chars,
            "timeout_ms": emb_timeout_ms,
            "api_key_configured": bool((os.environ.get("GITEA_EMBED_API_KEY") or "").strip()),
        },
        "store": {
            "provider": store_provider,
            "url": store_url,
            "collection": collection,
            "repo_filter_mode": repo_filter_mode,
            "timeout_ms": store_timeout_ms,
            "api_key_configured": bool((os.environ.get("GITEA_VECTOR_API_KEY") or "").strip()),
        },
        "sources": sources,
    }


def _has_sync_token_file(mirror_root):
    if not mirror_root:
        return False
    token_path = os.path.join(mirror_root, ".sync-token")
    try:
        lst = os.lstat(token_path)
        if stat.S_ISLNK(lst.st_mode) or not stat.S_ISREG(lst.st_mode) or lst.st_size <= 0:
            return False
        with open(token_path, "rb") as fh:
            raw = fh.read(min(lst.st_size, 4096))
        txt = raw.decode("utf-8", "replace")
        return bool(re.sub(r"[\r\n ]+", "", txt))
    except OSError:
        return False


def _first_non_empty_env(keys):
    for key in keys:
        val = (os.environ.get(key) or "").strip()
        if val:
            return key, val
    return None, ""


def _resolve_gitea_connection(loaded_data, file_source, resolved_mirror_root, errors):
    file_gitea = loaded_data.get("gitea") if isinstance(loaded_data.get("gitea"), dict) else {}
    sources = {}

    env_url_key, env_url_val = _first_non_empty_env(("GITEA_URL", "GITEA_API_BASE", "GITQ_API_BASE"))
    if env_url_key:
        err = _validate_http_url(env_url_val, env_url_key, "invalid env: ")
        if err:
            errors.append(err)
            url = ""
        else:
            url = env_url_val.rstrip("/")
        sources["url"] = "env"
    elif isinstance(file_gitea.get("url"), str) and file_gitea.get("url").strip():
        raw_file_url = file_gitea["url"].strip()
        url = "" if _validate_http_url(raw_file_url, "gitea.url", "") else raw_file_url.rstrip("/")
        sources["url"] = file_source
    else:
        url = ""
        sources["url"] = "default"

    env_rem_key, env_rem_val = _first_non_empty_env(("GITEA_REMOTE", "GITQ_REMOTE"))
    if env_rem_key:
        err = _validate_remote(env_rem_val, env_rem_key, "invalid env: ")
        if err:
            errors.append(err)
            remote = "gitea"
        else:
            remote = env_rem_val
        sources["remote"] = "env"
    elif isinstance(file_gitea.get("remote"), str) and file_gitea.get("remote").strip():
        raw_file_rem = file_gitea["remote"].strip()
        remote = "gitea" if _validate_remote(raw_file_rem, "gitea.remote", "") else raw_file_rem
        sources["remote"] = file_source
    else:
        remote = "gitea"
        sources["remote"] = "default"

    env_usr_key, env_usr_val = _first_non_empty_env(("GITEA_GIT_USER", "GITQ_GIT_USER"))
    if env_usr_key:
        err = _validate_git_user(env_usr_val, env_usr_key, "invalid env: ")
        if err:
            errors.append(err)
            git_user = "git"
        else:
            git_user = env_usr_val
        sources["git_user"] = "env"
    elif isinstance(file_gitea.get("git_user"), str) and file_gitea.get("git_user").strip():
        raw_file_usr = file_gitea["git_user"].strip()
        git_user = "git" if _validate_git_user(raw_file_usr, "gitea.git_user", "") else raw_file_usr
        sources["git_user"] = file_source
    else:
        git_user = "git"
        sources["git_user"] = "default"

    env_tok_key, _ = _first_non_empty_env(("GITEA_TOKEN", "GITEA_API_TOKEN", "GITQ_API_TOKEN"))
    token_configured = False
    if env_tok_key:
        token_configured = True
        sources["token"] = "env"
    elif _has_sync_token_file(resolved_mirror_root):
        token_configured = True
        sources["token"] = "sync-token-file"
    else:
        sources["token"] = "unset"

    return {
        "url": url,
        "remote": remote,
        "git_user": git_user,
        "token_configured": token_configured,
        "sources": sources,
    }


# Match JavaScript String.trim() rather than Python's broader str.strip().
_POLICY_NUMERIC_WHITESPACE = (
    "\t\n\v\f\r \xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006"
    "\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"
)


def _parse_policy_pos_int(warnings, primary_key, legacy_key, default_val, clamp_max=None):
    used_key = primary_key if os.environ.get(primary_key) else legacy_key
    raw = os.environ.get(used_key) if used_key else None
    if not raw:
        return default_val, "default"
    trimmed = raw.strip(_POLICY_NUMERIC_WHITESPACE)
    digits = trimmed.lstrip("0")
    # Bound conversion before int() to avoid Python's digit limit on huge env values.
    if _ASCII_DIGITS_RE.fullmatch(trimmed) and 0 < len(digits) <= len(str(_MAX_SAFE_INT)):
        num = int(digits, 10)
        if num <= _MAX_SAFE_INT:
            return (min(num, clamp_max) if clamp_max is not None else num), "env"
    warnings.append(f"invalid env {used_key}: expected positive integer; falling back to default")
    return default_val, "default"


def _parse_policy_pos_number(warnings, key, default_val):
    raw = os.environ.get(key)
    if not raw:
        return default_val, "default"
    trimmed = raw.strip(_POLICY_NUMERIC_WHITESPACE)
    if _POS_NUM_RE.fullmatch(trimmed):
        num = float(trimmed)
        if 0 < num <= _MAX_SAFE_INT:
            return (int(num) if num.is_integer() else num), "env"
    warnings.append(f"invalid env {key}: expected positive number; falling back to default")
    return default_val, "default"


def _parse_policy_opt_out_bool(key):
    raw = (os.environ.get(key) or "").strip()
    if not raw:
        return True, "default"
    return (raw.lower() not in _DISABLED_POLICY_VALUES), "env"


def _parse_policy_opt_in_bool(primary_key, legacy_key=None):
    primary = (os.environ.get(primary_key) or "").strip()
    raw = primary or ((os.environ.get(legacy_key) or "").strip() if legacy_key else "")
    if not raw:
        return False, "default"
    return (raw.lower() in _ENABLED_POLICY_VALUES), "env"


def _normalize_ext_token(tok):
    t = str(tok or "").strip().lower()
    if not t:
        return None
    if not t.startswith("."):
        t = "." + t
    if "/" in t or "\\" in t or len(t) < 2:
        return None
    return t


def _resolve_effective_index_exts(block_sensitive_paths):
    raw_orig = (os.environ.get("GITEA_INDEX_EXTS") or "").strip()
    if not raw_orig:
        return list(_DEFAULT_INDEX_EXTS), "default"
    raw = raw_orig
    result = set(_DEFAULT_INDEX_EXTS)
    if raw.startswith("="):
        result = set()
        raw = raw[1:]
    for item in raw.split(","):
        s = item.strip()
        if not s:
            continue
        op = "+"
        if s[0] in ("+", "-"):
            op = s[0]
            s = s[1:].strip()
        ext = _normalize_ext_token(s)
        if not ext:
            continue
        if op == "-":
            result.discard(ext)
        elif not (block_sensitive_paths and ext in _SENSITIVE_INDEX_EXTS):
            result.add(ext)
    return sorted(result), "env"


def _resolve_effective_session_paths():
    raw_orig = (os.environ.get("GITEA_SESSION_PATHS") or "").strip()
    if not raw_orig:
        return list(_DEFAULT_SESSION_PATHS), "default"
    raw = raw_orig
    replace_defaults = raw.startswith("=")
    if replace_defaults:
        raw = raw[1:]
    extra = []
    is_win = os.name == "nt"
    for item in raw.split(","):
        p = item.strip()
        if not p:
            continue
        if is_win:
            p = p.replace("\\", "/")
        extra.append(p)
    return (extra if replace_defaults else [*_DEFAULT_SESSION_PATHS, *extra]), "env"


def _resolve_runtime_policy(warnings, errors):
    sources = {}
    redact_secrets, s_redact = _parse_policy_opt_out_bool("GITEA_REDACT_SECRETS")
    sources["redact_secrets"] = s_redact
    block_sensitive_paths, s_block = _parse_policy_opt_out_bool("GITEA_BLOCK_SENSITIVE_PATHS")
    sources["block_sensitive_paths"] = s_block
    compact_tool_desc, s_compact = _parse_policy_opt_in_bool("GITEA_COMPACT_TOOL_DESC")
    sources["compact_tool_desc"] = s_compact

    max_results, s_max_res = _parse_policy_pos_int(warnings, "GITEA_MAX_RESULTS", "GITQ_MAX_RESULTS", 200, 1000)
    sources["max_results"] = s_max_res
    max_search_bytes, s_max_search = _parse_policy_pos_int(warnings, "GITEA_MAX_SEARCH_BYTES", "GITQ_MAX_SEARCH_BYTES", 131072)
    sources["max_search_bytes"] = s_max_search
    max_line_bytes, s_max_line = _parse_policy_pos_int(warnings, "GITEA_MAX_LINE_BYTES", "GITQ_MAX_LINE_BYTES", 2000)
    max_line_key = "GITEA_MAX_LINE_BYTES" if os.environ.get("GITEA_MAX_LINE_BYTES") else ("GITQ_MAX_LINE_BYTES" if os.environ.get("GITQ_MAX_LINE_BYTES") else "")
    if max_line_key and s_max_line == "env" and max_line_bytes < 200:
        errors.append("invalid env " + max_line_key + ": must be at least 200 bytes")
    sources["max_line_bytes"] = s_max_line
    max_read_bytes, s_max_read = _parse_policy_pos_int(warnings, "GITEA_MAX_READ_BYTES", "GITQ_MAX_READ_BYTES", 60000)
    sources["max_read_bytes"] = s_max_read
    read_default_lines, s_read_lines = _parse_policy_pos_int(warnings, "GITEA_READ_DEFAULT_LINES", "GITQ_READ_DEFAULT_LINES", 400)
    sources["read_default_lines"] = s_read_lines
    max_blob_bytes, s_max_blob = _parse_policy_pos_int(warnings, "GITEA_MAX_BLOB_BYTES", None, 33554432)
    sources["max_blob_bytes"] = s_max_blob
    max_child_output_bytes, s_max_child = _parse_policy_pos_int(warnings, "GITEA_MAX_CHILD_OUTPUT_BYTES", None, 67108864)
    sources["max_child_output_bytes"] = s_max_child
    max_concurrency, s_max_conc = _parse_policy_pos_int(warnings, "GITEA_MAX_CONCURRENCY", None, 4, 64)
    sources["max_concurrency"] = s_max_conc
    sync_timeout_sec, s_sync_timeout = _parse_policy_pos_number(warnings, "GITEA_SYNC_TIMEOUT", 900)
    sources["sync_timeout_sec"] = s_sync_timeout

    index_exts, s_index_exts = _resolve_effective_index_exts(block_sensitive_paths)
    sources["index_exts"] = s_index_exts
    session_paths, s_session_paths = _resolve_effective_session_paths()
    sources["session_paths"] = s_session_paths
    exclude_repos = _split_csv(os.environ.get("GITEA_EXCLUDE_REPOS"))
    sources["exclude_repos"] = "env" if exclude_repos else "default"

    raw_allow_primary = os.environ.get("GITEA_ALLOW_NO_JIEBA")
    eff_allow_raw = (
        raw_allow_primary
        if (raw_allow_primary is not None and raw_allow_primary != "")
        else (os.environ.get("GITQ_ALLOW_NO_JIEBA") or "")
    )
    allow_no_jieba = eff_allow_raw == "1"
    sources["allow_no_jieba"] = "env" if eff_allow_raw != "" else "default"
    perf_log_enabled, s_perf_log = _parse_policy_opt_out_bool("GITEA_PERF_LOG")
    sources["perf_log_enabled"] = s_perf_log

    audit_raw = (os.environ.get("GITEA_AUDIT_LOG") or "").strip()
    audit_log_enabled = (audit_raw.lower() not in _DISABLED_POLICY_VALUES) if audit_raw else False
    sources["audit_log_enabled"] = "env" if audit_raw else "default"
    audit_include_query, s_audit_query = _parse_policy_opt_in_bool("GITEA_AUDIT_INCLUDE_QUERY")
    sources["audit_include_query"] = s_audit_query

    return {
        "redact_secrets": redact_secrets,
        "block_sensitive_paths": block_sensitive_paths,
        "compact_tool_desc": compact_tool_desc,
        "max_results": max_results,
        "max_search_bytes": max_search_bytes,
        "max_line_bytes": max_line_bytes,
        "max_read_bytes": max_read_bytes,
        "read_default_lines": read_default_lines,
        "max_blob_bytes": max_blob_bytes,
        "max_child_output_bytes": max_child_output_bytes,
        "max_concurrency": max_concurrency,
        "sync_timeout_sec": sync_timeout_sec,
        "index_exts": index_exts,
        "session_paths": session_paths,
        "exclude_repos": exclude_repos,
        "allow_no_jieba": allow_no_jieba,
        "perf_log_enabled": perf_log_enabled,
        "audit_log_enabled": audit_log_enabled,
        "audit_include_query": audit_include_query,
        "sources": sources,
    }


def resolve_config(cli_root=None, cli_owners=None, config_path=None, project_dir=None):
    cfg, loaded_path, file_source, file_errors, migration_warning = _read_config(config_path, project_dir)
    storage = cfg.get("storage") or {}
    gitea = cfg.get("gitea") or {}
    file_root = storage.get("mirror_root") or cfg.get("mirror_root")

    primary_env_root = os.environ.get("GITEA_MIRROR_ROOT") or os.environ.get("GITEA_MIRROR_PATH")
    legacy_env_root = None if primary_env_root else os.environ.get("GITQ_MIRROR_ROOT")
    if legacy_env_root:
        _warn_once(_WARNED_LEGACY_ENV, "GITQ_MIRROR_ROOT", "环境变量 GITQ_MIRROR_ROOT 已废弃，请改用 GITEA_MIRROR_ROOT。")
    env_root = primary_env_root or legacy_env_root

    primary_env_owners = os.environ.get("GITEA_OWNERS") or os.environ.get("GITEA_OWNER")
    legacy_env_owners = None if primary_env_owners else os.environ.get("GITQ_OWNER")
    if legacy_env_owners:
        _warn_once(_WARNED_LEGACY_ENV, "GITQ_OWNER", "环境变量 GITQ_OWNER 已废弃，请改用 GITEA_OWNERS。")
    env_owners = primary_env_owners or legacy_env_owners

    warnings = _config_warnings(cfg)
    if migration_warning:
        warnings.append(migration_warning)

    if cli_root:
        root, root_source = cli_root, "cli"
    elif env_root:
        root, root_source = env_root, "env"
    elif file_root:
        root, root_source = file_root, file_source
    else:
        root, mirror_warning = _platform_default_root()
        root_source = "platform-default"
        if mirror_warning:
            warnings.append(mirror_warning)

    owners, owners_source = _pick_owners([
        (cli_owners, "cli"),
        (env_owners, "env"),
        (gitea.get("owners"), file_source),
        (cfg.get("owners"), file_source),
    ])

    errors = list(file_errors)
    if not owners:
        if not errors:
            errors.append("owners are not configured")
    elif any(owner.lower() in PLACEHOLDER_OWNERS for owner in owners):
        errors.append("owners contain a placeholder value")

    abs_mirror_root = os.path.abspath(os.path.expanduser(str(root)))
    gitea_conn = _resolve_gitea_connection(cfg, file_source, abs_mirror_root, errors)
    vector = _resolve_vector_config(cfg, file_source, errors)
    runtime_policy = _resolve_runtime_policy(warnings, errors)

    return {
        "mirror_root": abs_mirror_root,
        "owners": owners,
        "sources": {"mirror_root": root_source, "owners": owners_source},
        "config_path": loaded_path,
        "valid": not errors,
        "errors": errors,
        "warnings": warnings,
        "gitea": gitea_conn,
        "vector": vector,
        "runtime_policy": runtime_policy,
    }


def require_config(**kwargs):
    resolved = resolve_config(**kwargs)
    if not resolved["valid"]:
        raise ValueError("CONFIG_ERROR: " + "; ".join(resolved["errors"]))
    return resolved


def is_trusted_venv_node(path_str, expect_dir=True):
    """Verify a .venv path node is owned by root/current uid, non-symlink/non-reparse, and not group/world-writable."""
    try:
        st = os.lstat(path_str)
    except OSError:
        return False
    if stat.S_ISLNK(st.st_mode):
        return False
    if os.name == "nt" and (getattr(st, "st_file_attributes", 0) & 0x400) != 0:
        return False
    if expect_dir and not stat.S_ISDIR(st.st_mode):
        return False
    if not expect_dir and not stat.S_ISREG(st.st_mode):
        return False
    if os.name != "nt":
        if (st.st_mode & 0o022) != 0:
            return False
        getuid = getattr(os, "getuid", None)
        if getuid is not None and st.st_uid not in (0, getuid()):
            return False
    return True


def is_trusted_venv_interpreter(exe_path):
    """Validate a venv Python interpreter (allowing standard POSIX venv symlinks only to trusted root/self targets)."""
    try:
        lst = os.lstat(exe_path)
    except OSError:
        return False
    if os.name == "nt":
        return is_trusted_venv_node(exe_path, expect_dir=False)
    getuid = getattr(os, "getuid", None)
    uid = getuid() if getuid is not None else None
    if uid is not None and lst.st_uid not in (0, uid):
        return False
    if not stat.S_ISLNK(lst.st_mode):
        return stat.S_ISREG(lst.st_mode) and (lst.st_mode & 0o022) == 0 and os.access(exe_path, os.X_OK)
    rp = os.path.realpath(exe_path)
    if not is_trusted_venv_node(rp, expect_dir=False) or not os.access(rp, os.X_OK):
        return False
    parent_dir = os.path.dirname(rp)
    return bool(parent_dir) and is_trusted_venv_node(parent_dir, expect_dir=True)


def resolve_trusted_venv_details(venv_dir):
    """Validate full .venv directory chain (including lib/python*/site-packages) matching lib/server.mjs 1:1."""
    if not venv_dir or not is_trusted_venv_node(venv_dir, expect_dir=True):
        return None
    is_win = os.name == "nt"
    sub_dir = os.path.join(venv_dir, "Scripts" if is_win else "bin")
    has_sub = False
    if os.path.lexists(sub_dir):
        if not is_trusted_venv_node(sub_dir, expect_dir=True):
            return None
        has_sub = True
    lib_dir = os.path.join(venv_dir, "Lib" if is_win else "lib")
    has_lib = False
    if os.path.lexists(lib_dir):
        if not is_trusted_venv_node(lib_dir, expect_dir=True):
            return None
        has_lib = True
        if is_win:
            sp = os.path.join(lib_dir, "site-packages")
            if os.path.lexists(sp) and not is_trusted_venv_node(sp, expect_dir=True):
                return None
        else:
            try:
                entries = os.listdir(lib_dir)
            except OSError:
                return None
            for name in entries:
                if not name.lower().startswith("python3"):
                    continue
                py_sub = os.path.join(lib_dir, name)
                if not is_trusted_venv_node(py_sub, expect_dir=True):
                    return None
                sp = os.path.join(py_sub, "site-packages")
                if os.path.lexists(sp) and not is_trusted_venv_node(sp, expect_dir=True):
                    return None
    if not has_sub and not has_lib:
        return None
    cli_path = ""
    py_path = ""
    if has_sub:
        if not is_win:
            sib_ok = True
            for py_name in ("python3", "python"):
                py_sib = os.path.join(sub_dir, py_name)
                if os.path.lexists(py_sib) and not is_trusted_venv_interpreter(py_sib):
                    sib_ok = False
                    break
        else:
            py_win = os.path.join(sub_dir, "python.exe")
            sib_ok = (not os.path.lexists(py_win)) or is_trusted_venv_node(py_win, expect_dir=False)
        cli_cand = os.path.join(sub_dir, "gts.exe" if is_win else "gts")
        if sib_ok and is_trusted_venv_node(cli_cand, expect_dir=False) and os.access(cli_cand, os.X_OK):
            shebang_ok = True
            if not is_win:
                try:
                    with open(cli_cand, "rb") as fh:
                        head_buf = fh.read(256)
                except OSError:
                    shebang_ok = False
                    head_buf = b""
                if shebang_ok and head_buf.startswith(b"#!"):
                    first_line = head_buf.decode("utf-8", errors="replace").splitlines()[0][2:].strip()
                    parts = [p for p in first_line.split() if p]
                    tok0 = parts[0] if parts else ""
                    if not tok0 or not os.path.isabs(tok0) or not is_trusted_venv_interpreter(tok0):
                        shebang_ok = False
                    elif os.path.basename(tok0) == "env":
                        arg_idx = 1
                        while arg_idx < len(parts) and parts[arg_idx].startswith("-"):
                            if parts[arg_idx].startswith("-S") or parts[arg_idx] == "--split-string":
                                shebang_ok = False
                                break
                            arg_idx += 1
                        if shebang_ok:
                            env_cmd = parts[arg_idx] if arg_idx < len(parts) else ""
                            if not env_cmd or "=" in env_cmd:
                                shebang_ok = False
                            elif "/" in env_cmd and (not os.path.isabs(env_cmd) or not is_trusted_venv_interpreter(env_cmd)):
                                shebang_ok = False
            if shebang_ok:
                cli_path = os.path.abspath(cli_cand)
        py_cand = os.path.join(sub_dir, "python.exe" if is_win else "python3")
        if sib_ok and is_trusted_venv_interpreter(py_cand):
            py_path = os.path.abspath(py_cand)
    return {
        "venv_dir": os.path.abspath(venv_dir),
        "cli_path": cli_path,
        "python_path": py_path,
    }
