# 跨网络控制：SSH 反向隧道

MacBridge AI 默认面向局域网；当控制电脑与远端 macOS 不在同一网络（例如 MacinCloud、云主机、家里的另一台 Mac）时，推荐使用内置的 SSH 反向隧道功能。

## 原理

```text
本地 Mac 127.0.0.1:47833  ◀── ssh -N -R 47833:127.0.0.1:47833 user@remote ──  远端 Mac 127.0.0.1:47833
       控制面 + AI                                                                   浏览器 / Agent
```

SSH 的 `-R` 会在远端只监听 `127.0.0.1:47833`，把连接通过加密隧道转发回本机控制面。

- 控制面不暴露到公网或局域网：`--tunnel` 模式下若未显式指定 `--host`，默认绑定 `127.0.0.1`。
- 远端 Agent 只需要访问远端自己的 `127.0.0.1:47833`。
- 隧道断线由 CLI 自动重连；远端端口被占用/转发被禁用时 ssh 会以非零状态退出并打印原因。

## 一条命令启动

```bash
macbridge start --tunnel user@remote-host --code 123456
```

终端会打印控制台地址和远端配对地址。在远端 Mac 的浏览器打开：

```text
http://127.0.0.1:47833/?code=123456
```

页面上的 Agent 命令会自动使用 `http://127.0.0.1:47833`。

也可以分开运行：

```bash
macbridge start --host 127.0.0.1 --code 123456
macbridge tunnel user@remote-host --port 47833
```

## 常用参数

| 参数 | 说明 |
|-|-|
| `--tunnel <user@host>` | 启动控制面并建立隧道；目标也可以是 `~/.ssh/config` 中的别名 |
| `--tunnel-retry <秒>` | 断线重连间隔，默认 `5`；`0` 关闭重连 |
| `--ssh-port <n>` | SSH 端口，默认 `22` |
| `--ssh-identity <path>` | SSH 私钥路径 |
| `--ssh-proxy <address>` | 通过 HTTP/SOCKS5 代理连 SSH：`127.0.0.1:7890`、`http://host:port`、`socks5://host:port` |
| `--ssh-option <opt>` | 追加 `ssh -o` 选项，可重复（如 `ConnectTimeout=10`、`IPQoS=throughput`） |

## 首次配置

建议先在控制电脑上配置 SSH 免密（交互密码也可用）：

```bash
ssh-keygen -t ed25519
ssh-copy-id user@remote-host
ssh user@remote-host 'echo ok'
```

如果 SSH 的 22 端口直连超时但代理可用：

```bash
macbridge start --tunnel user@remote-host --ssh-proxy 127.0.0.1:7890
```

## 常见问题

| 现象 | 处理 |
|-|-|
| `remote port forwarding failed for listen port 47833` | 远端 47833 已被占用或 sshd 禁用端口转发；换 `--port` 或联系远端管理员 |
| `Operation timed out` / `Connection reset` | 网络或代理问题；用 `--ssh-proxy`，或重试；`--tunnel-retry` 会自动重连 |
| 远端浏览器打不开 `127.0.0.1:47833` | 确认本机 `macbridge start --tunnel ...` 进程仍在运行；在远端终端用 `curl -sS -o /dev/null -w '%{http_code}\n' http://127.0.0.1:47833/` 验证 |
| 无法免密且每次重连都弹密码 | 先 `ssh-copy-id`，或使用 `~/.ssh/config` 配置私钥 |
| 远端 Mac 的 sshd 不允许转发 | 改用 Tailscale：两台机加入同一 tailnet，`macbridge start --host 0.0.0.0 --public-url http://<tailscale-ip>:47833` |

## 安全注意

- 只使用你有权限控制的远端主机；隧道只监听远端 loopback。
- 停止 `macbridge start --tunnel` 会同时关闭控制面和隧道子进程。
- API key、配对 token 等敏感凭据不要提交到仓库或发送到聊天；本机不保留不需要的凭据。
