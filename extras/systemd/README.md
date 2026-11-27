# Systemd 用户级单元模板（`extras/systemd/`）

本目录提供两套可选的 Linux `systemd --user` 单元模板（无需以 `root` 身份运行服务）：

1. **`gitea-search-sync.service` + `gitea-search-sync.timer`**：每 30 分钟后台执行增量裸镜像同步与 SQLite FTS5 索引刷新（`v2.0.4` 起原生支持 `GITEA_OWNERS=org1,org2` 多组织同步，且已将 `SYNC_BUSY` 退出码 `75` 列入 `SuccessExitStatus` 避免误告警）。
2. **`gitea-search-mcp-proxy.service`**：仅当客户端不支持本地 `stdio`（如 Open WebUI、LibreChat、n8n、Dify）时，使用 `mcp-proxy` 将服务包装为仅监听 `127.0.0.1:8123` 且带 `X-API-Key` 鉴权的本机 HTTP 端点。

## 1. 启用定时镜像同步（推荐）

```bash
mkdir -p ~/.config/gitea-search-mcp ~/.config/systemd/user

cat > ~/.config/gitea-search-mcp/sync.env <<'EOF'
GITEA_URL=https://git.example.com
GITEA_MIRROR_ROOT=/srv/gitea-mirror
GITEA_OWNERS=acme-team
GITQ_TRANSPORT=https
EOF
chmod 600 ~/.config/gitea-search-mcp/sync.env

# 将只读 Token 存入镜像根目录 .sync-token（权限 0600）
# printf '%s\n' '你的只读Token' > /srv/gitea-mirror/.sync-token && chmod 600 /srv/gitea-mirror/.sync-token

cp extras/systemd/gitea-search-sync.service extras/systemd/gitea-search-sync.timer ~/.config/systemd/user/
# 编辑 ~/.config/systemd/user/gitea-search-sync.service 将 %h/code/gitea-search-mcp 改为实际安装目录

systemctl --user daemon-reload
systemctl --user enable --now gitea-search-sync.timer
systemctl --user list-timers gitea-search-sync.timer
```

## 2. 启用本机 HTTP 代理（仅纯 HTTP/SSE 宿主需要）

> ⚠️ **安全必读**：
> - `mcp-proxy` 默认监听 `"::"`（全网卡），模板已强制指定 `--host 127.0.0.1`，**切勿删除**。
> - `--apiKey` 参数经 shell 展开后在单机 `/proc/<pid>/cmdline`（`ps aux`）中对同机其他系统用户可见；本模板仅适用于**单人独享机器**，且不提供多租户请求级 owner 隔离。
> - 单元默认开启 `ProtectSystem=strict` 与 `ProtectHome=read-only`：`v2.0.4+` 纯静态只读检索可经 `?immutable=1` 直接读取只读挂载上的 SQLite WAL 索引（无需写 `-shm`）；若需要调用 `sync_mirror` 或与后台 `gitea-search-sync.timer` 并发共享 WAL 索引，请将 `ReadWritePaths=` 中的路径改为你的真实 `GITEA_MIRROR_ROOT`。

安装与验证步骤详见 [`gitea-search-mcp-proxy.service`](gitea-search-mcp-proxy.service) 顶部注释。改完单元文件后可用以下命令做静态语法校验：

```bash
systemd-analyze --user verify ~/.config/systemd/user/gitea-search-mcp-proxy.service
```
