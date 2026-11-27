#!/usr/bin/env bash
# SPDX-License-Identifier: Apache-2.0
# render-configs.sh —— 根据你的本机路径一键生成 5 大 MCP 客户端的无注释纯净 JSON 配置并校验语法。
#
# 用法：
#   bash extras/clients/render-configs.sh --mirror-root /srv/gitea-mirror --owners my-org,my-team
#   bash extras/clients/render-configs.sh --mirror-root ~/git-mirror --owners local --out-dir /tmp/mcp-configs
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]:-$0}")" && pwd)"
PROJECT_DIR="$(cd "${SCRIPT_DIR}/../.." && pwd)"

MIRROR_ROOT="${GITEA_MIRROR_ROOT:-}"
OWNERS="${GITEA_OWNERS:-}"
NODE_BIN=""
OUT_DIR="${SCRIPT_DIR}/rendered"

usage() {
  cat <<'EOF'
Usage: bash extras/clients/render-configs.sh --mirror-root <dir> --owners <org1[,org2]> [options]

一键生成可直接复制粘贴的纯净 JSON 客户端配置（Claude Desktop / Antigravity / VS Code / Cline / Zed），
自动填入 node 与 mcp-server 绝对路径并执行前置环境与 JSON 语法校验。

Options:
  -m, --mirror-root <dir>  裸镜像根目录（必填，或通过环境变量 GITEA_MIRROR_ROOT 传入）
  -o, --owners <csv>       Gitea/镜像 owner 列表，逗号分隔（必填，或通过 GITEA_OWNERS 传入）
  --node <path>            指定 node 可执行文件绝对路径（默认自动探测 command -v node）
  --out-dir <dir>          输出目录（默认：extras/clients/rendered）
  -h, --help               显示本帮助
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    -m|--mirror-root)
      [ $# -ge 2 ] || { echo "CONFIG_ERROR: --mirror-root 需要参数" >&2; exit 2; }
      MIRROR_ROOT="$2"
      shift 2
      ;;
    -o|--owners)
      [ $# -ge 2 ] || { echo "CONFIG_ERROR: --owners 需要参数" >&2; exit 2; }
      OWNERS="$2"
      shift 2
      ;;
    --node)
      [ $# -ge 2 ] || { echo "CONFIG_ERROR: --node 需要参数" >&2; exit 2; }
      NODE_BIN="$2"
      shift 2
      ;;
    --out-dir)
      [ $# -ge 2 ] || { echo "CONFIG_ERROR: --out-dir 需要参数" >&2; exit 2; }
      OUT_DIR="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "CONFIG_ERROR: 未知参数: $1（使用 --help 查看用法）" >&2
      exit 2
      ;;
  esac
done

if [ -z "$MIRROR_ROOT" ] || [ -z "$OWNERS" ]; then
  echo "CONFIG_ERROR: 必须指定 --mirror-root 与 --owners" >&2
  usage >&2
  exit 2
fi

case "$OWNERS" in
  myorg|your-org|example-org|your-owner)
    echo "CONFIG_ERROR: --owners 不能使用示例占位词 '${OWNERS}'" >&2
    exit 2
    ;;
esac

if [ -z "$NODE_BIN" ]; then
  NODE_BIN="$(command -v node 2>/dev/null || true)"
fi
if [ -z "$NODE_BIN" ] || [ ! -x "$NODE_BIN" ]; then
  echo "CONFIG_ERROR: 找不到可执行的 node，请安装 Node.js >= 20.11 或通过 --node 指定绝对路径" >&2
  exit 1
fi

MCP_SERVER_BIN="${PROJECT_DIR}/bin/mcp-server"
if [ ! -f "$MCP_SERVER_BIN" ]; then
  echo "CONFIG_ERROR: 找不到入口文件 ${MCP_SERVER_BIN}" >&2
  exit 1
fi

mkdir -p "$OUT_DIR"

python3 - "$NODE_BIN" "$MCP_SERVER_BIN" "$MIRROR_ROOT" "$OWNERS" "$OUT_DIR" <<'PY'
import json
import os
import pathlib
import sys

for s in (sys.stdout, sys.stderr):
    if s is not None and hasattr(s, "reconfigure"):
        try:
            s.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass

node_bin, server_bin, mirror_root, owners, out_dir_raw = sys.argv[1:6]
mirror_abs = os.path.abspath(os.path.expanduser(mirror_root))
out_dir = pathlib.Path(out_dir_raw).resolve()
out_dir.mkdir(parents=True, exist_ok=True)

base_env = {
    "GITEA_MIRROR_ROOT": mirror_abs,
    "GITEA_OWNERS": owners,
}

configs = {
    "01-claude-desktop.json": {
        "mcpServers": {
            "gitea-search": {
                "command": node_bin,
                "args": [server_bin],
                "env": dict(base_env),
            }
        }
    },
    "02-antigravity.json": {
        "mcpServers": {
            "gitea-search": {
                "type": "stdio",
                "command": node_bin,
                "args": [server_bin],
                "env": dict(base_env),
            }
        }
    },
    "03-vscode-copilot.json": {
        "inputs": [],
        "servers": {
            "gitea-search": {
                "type": "stdio",
                "command": node_bin,
                "args": [server_bin],
                "env": dict(base_env),
            }
        },
    },
    "04-cline.json": {
        "mcpServers": {
            "gitea-search": {
                "command": node_bin,
                "args": [server_bin],
                "env": dict(base_env),
                "disabled": False,
                "timeout": 60,
                "autoApprove": [
                    "search_code",
                    "search_docs",
                    "read_file",
                    "list_repositories",
                ],
                "alwaysAllow": [
                    "search_code",
                    "search_docs",
                    "read_file",
                    "list_repositories",
                ],
            }
        }
    },
    "05-zed.json": {
        "context_servers": {
            "gitea-search": {
                "command": {
                    "path": node_bin,
                    "args": [server_bin],
                    "env": dict(base_env),
                },
                "settings": {},
            }
        }
    },
}

for filename, payload in configs.items():
    target = out_dir / filename
    raw = json.dumps(payload, ensure_ascii=False, indent=2) + "\n"
    json.loads(raw)
    target.write_text(raw, encoding="utf-8")

place_guide = out_dir / "PLACE-THEM-HERE.txt"
place_guide.write_text(
    "Rendered MCP Client Configurations\n"
    "==================================\n\n"
    "1. 01-claude-desktop.json\n"
    "   - macOS:   ~/Library/Application Support/Claude/claude_desktop_config.json\n"
    "   - Linux:   ~/.config/Claude/claude_desktop_config.json\n"
    "   - Windows: %APPDATA%\\Claude\\claude_desktop_config.json\n\n"
    "2. 02-antigravity.json\n"
    "   - All OS:  ~/.gemini/config/mcp_config.json (then click Refresh in Installed MCP Servers)\n\n"
    "3. 03-vscode-copilot.json\n"
    "   - User:    ~/.config/Code/User/mcp.json (macOS: ~/Library/Application Support/Code/User/mcp.json)\n"
    "   - Project: <workspace>/.vscode/mcp.json\n\n"
    "4. 04-cline.json\n"
    "   - Cline Panel -> MCP Servers -> Installed -> Configure MCP Servers\n\n"
    "5. 05-zed.json\n"
    "   - macOS/Linux: ~/.config/zed/settings.json\n"
    "   - Windows:     %APPDATA%\\Zed\\settings.json\n",
    encoding="utf-8",
)
print(f"RENDER_OK: generated {len(configs)} validated JSON files in {out_dir}")
PY
