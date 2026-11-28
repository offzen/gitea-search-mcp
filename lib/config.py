#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Shared effective-configuration resolver for Python entry points."""

import json
import os
import stat
import sys
from pathlib import Path

PLACEHOLDER_OWNERS = {"myorg", "example-org", "your-org", "your-owner"}
_SUPPORTED_TOP_LEVEL_KEYS = {"gitea", "storage", "mirror_root", "owners"}
_SUPPORTED_SECTION_KEYS = {"gitea": {"owners"}, "storage": {"mirror_root"}}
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


def _config_warnings(data):
    """Report ignored config key paths without ever echoing their values."""
    if not isinstance(data, dict):
        return []
    paths = []
    for key, value in data.items():
        if key not in _SUPPORTED_TOP_LEVEL_KEYS:
            paths.append(str(key))
            continue
        if key in _SUPPORTED_SECTION_KEYS and isinstance(value, dict):
            for child in value:
                if child not in _SUPPORTED_SECTION_KEYS[key]:
                    paths.append(f"{key}.{child}")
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
            data = json.loads(Path(full).read_text(encoding="utf-8-sig"))
        except (OSError, ValueError) as exc:  # JSONDecodeError and UnicodeDecodeError are ValueErrors
            return {}, full, source, [f"invalid config file {full}: {exc}"], None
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
    for section in ("storage", "gitea"):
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
    return errors


def _owners(raw):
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
        names = _owners(raw)
        if names:
            return names, source
    return [], "missing"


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

    return {
        "mirror_root": os.path.abspath(os.path.expanduser(str(root))),
        "owners": owners,
        "sources": {"mirror_root": root_source, "owners": owners_source},
        "config_path": loaded_path,
        "valid": not errors,
        "errors": errors,
        "warnings": warnings,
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
