# MacBridge AI

[English](README.md) | [中文](README_CN.md)

通过本机 AI 操作一台远端 macOS 电脑。

MacBridge AI 是从 [ai-windows-bridge](https://github.com/sahadev/ai-windows-bridge) fork 出来的 macOS 版本：一个本地优先的操作层。控制面跑在你的本机 Mac 上（Web 控制台 + CLI + API，后续规划 MCP），远端 macOS 只运行一个零 AI 依赖的轮询 bash Agent。本机 AI 可以借它执行 zsh 脚本、跑 AppleScript、截屏、取回构建产物、上传日志，再通过命令输出和屏幕截图形成闭环。

## 工作方式

```text
本机 Mac（控制面 + AI）
  ├─ macbridge server / console / CLI
  ├─ 状态、截图、产物、任务队列
  └─ 入站 HTTP 127.0.0.1:47833
          ▲
          │ 远端 Agent 出站轮询（局域网直连或 SSH 反向隧道）
          │
远端 macOS（执行面）
  └─ bash 轮询 Agent（可装成 LaunchAgent，常驻 Aqua 图形会话）
       ├─ /bin/zsh -l 执行脚本（默认 30 分钟超时，可取消）
       ├─ /usr/bin/osascript 执行 AppleScript
       ├─ /usr/sbin/screencapture 截图并回传
       └─ 上传/下载产物、上报日志
```

- 远端不需要安装 Node.js、AI 运行时或开发环境，只要有系统自带的 bash/curl/base64。
- 远端 Mac 用 `LaunchAgent` 运行时，Agent 处于已登录的图形会话中，适合截图、AppleScript 和 GUI 自动化（第一次使用仍需在远端桌面完成 macOS 隐私授权）。
- 控制面与远端不在同一局域网时（例如 MacinCloud），用 SSH 反向隧道把控制面端口映射到远端 `127.0.0.1`，不需要把控制面暴露到公网。

## 快速开始

在控制电脑（Mac，Node.js 18+）上：

```bash
npm install -g ai-macos-bridge
macbridge start
```

终端会打印 6 位配对码、控制台 URL 和给远端 macOS 的配对地址，例如：

```text
配对码：123456
http://127.0.0.1:47833/console?code=123456
http://192.168.0.110:47833/?code=123456
```

### 远端 Mac 在同一局域网

1. 在远端 Mac 浏览器打开终端打印的配对地址，输入 6 位配对码。
2. 页面提供两种方式：
   - **临时运行 Agent**：复制命令到终端执行，保持窗口打开。
   - **安装为 LaunchAgent（推荐）**：复制安装命令到终端执行，Agent 会常驻当前用户的 Aqua 图形会话并开机自启。
3. 回到控制电脑，使用控制台或 CLI：

```bash
macbridge status
macbridge preflight --wait
macbridge run --wait "sw_vers; whoami"
macbridge screenshot --wait
```

### 远端 Mac 在 MacinCloud 等跨网络环境

本机先建立 SSH 反向隧道（远端 22 端口已可用，用免密密钥或交互密码均可）：

```bash
scripts/ssh-reverse-tunnel.sh user303039@TX088.macincloud.com
# 等价于：
ssh -N -R 47833:127.0.0.1:47833 user303039@TX088.macincloud.com
```

然后在远端 Mac 的 Windows App 桌面里，用 Safari 打开：

```text
http://127.0.0.1:47833/?code=<配对码>
```

页面上的 Agent 命令会自动使用 `http://127.0.0.1:47833`，经隧道回连本机控制面。也可以先在远端终端里直接运行页面给出的命令完成配对与安装。

## 常用 CLI

```bash
macbridge start [options]                     # 启动控制面
macbridge status [--json]                     # 查看 Agent、任务、截图、产物、日志计数
macbridge run [--wait] [--timeout 秒] <zsh>   # 在远端 zsh -l 里执行脚本
macbridge applescript [--wait] <script>       # 在远端执行 AppleScript
macbridge screenshot [--wait]                 # 截取远端主屏幕并回传
macbridge preflight [--wait]                  # 远端环境预检（系统、Xcode、工具、GUI 会话）
macbridge fetch [--wait] <远端文件路径>        # 把远端文件上传到控制面产物目录
macbridge job <任务 ID> [--wait]              # 查看任务状态与日志（--wait 直到结束）
macbridge cancel <任务 ID>                    # 取消排队或运行中的任务
```

`--wait` 在任务失败、取消或超时时以非零状态码退出，方便 AI/脚本直接判断。脚本支持用 `--timeout 秒` 指定超时（默认 1800 秒，最长 24 小时）。

## 远端 macOS 权限（首次需要手动授权）

macOS 的 TCC 隐私授权无法通过 SSH 或脚本静默授予，需要在远端 Windows App 桌面里操作一次：

- **屏幕录制**：第一次 `macbridge screenshot` 时可能弹出授权提示，点允许；或到「系统设置 → 隐私与安全性 → 屏幕录制」里为运行 Agent 的程序（例如 `bash` / `Terminal`）打开开关。
- **辅助功能 / 自动化**：使用 AppleScript 操作 `System Events`、点击或键入时会弹出提示，点允许；或到「系统设置 → 隐私与安全性 → 辅助功能 / 自动化」里授权。
- 保持远端 Mac 处于已登录且未锁屏的桌面会话；`macbridge preflight --wait` 会输出控制台用户和 GUI 会话检查结果。
- 建议在远端执行 `caffeinate -dimsu` 或关闭自动休眠，避免长任务期间休眠。

## 运行时数据

- 控制电脑：
  - 状态与日志：`~/.local/state/macbridge/state/state.json`
  - 配对 token：`~/.local/state/macbridge/state/pairing-token`
  - 截图：`~/.local/state/macbridge/state/screenshots/`
  - 产物：`~/.local/state/macbridge/artifacts/`
- 远端 Mac：
  - LaunchAgent 安装路径：`~/.local/share/macbridge/agent.sh`
  - LaunchAgent plist：`~/Library/LaunchAgents/com.macbridge.agent.plist`
  - 日志：`~/Library/Logs/macbridge-agent.log`
  - Agent 标识：`~/.local/state/macbridge/agent-id`

## 环境变量

- `MACBRIDGE_PORT`：控制面端口，默认 `47833`
- `MACBRIDGE_HOST`：监听地址，默认 `0.0.0.0`（只用隧道时建议改为 `127.0.0.1`）
- `MACBRIDGE_PUBLIC_URL`：打印给远端的控制面地址（经隧道/反向代理时使用）
- `MACBRIDGE_DATA_DIR`：运行时数据根目录
- `MACBRIDGE_STATE_DIR`：自定义状态目录
- `MACBRIDGE_ARTIFACTS_DIR`：自定义产物目录
- `MACBRIDGE_PAIRING_CODE`：指定固定的 6 位浏览器配对码
- `MACBRIDGE_AUTH_REQUIRED=1`：启用 token 校验
- `MACBRIDGE_AUTH=token`：另一种启用 token 校验的写法
- `MACBRIDGE_PAIRING_TOKEN`：指定固定 token，并自动启用 token 校验
- `MACBRIDGE_AUTH_DISABLED=1`：强制关闭 token 校验

启动选项：`--port`、`--host`、`--public-url`、`--data-dir`、`--state-dir`、`--artifacts-dir`、`--code`、`--token`、`--auth <token|none>`。

## 卸载远端 Agent

```bash
/bin/launchctl bootout gui/$(id -u)/com.macbridge.agent 2>/dev/null
rm -f "$HOME/Library/LaunchAgents/com.macbridge.agent.plist" "$HOME/.local/share/macbridge/agent.sh"
```

## 安全模型

控制面默认启用 token 认证和 6 位配对码。默认监听 `0.0.0.0` 是为了局域网配对；跨公网（如 MacinCloud）时请使用 SSH 反向隧道并配合 `--host 127.0.0.1`，不要把控制面直接暴露在公网。远端 Agent 以当前 macOS 用户权限执行任意排队脚本，请像对待 SSH 私钥一样对待配对码、配对 URL 和 token。

详见 [docs/security.md](docs/security.md) 和 [docs/protocol.md](docs/protocol.md)。

## 当前状态与后续方向

当前版本是可用的种子版本：控制面 + 轮询 Agent、zsh/AppleScript 任务、截图、产物回传、环境预检、取消/超时已打通；仍然缺少 TLS、按 Agent 授权、命令审批门禁、日志脱敏和 MCP 工具层。下一步方向是把同一套控制面通过 MCP 暴露给 Codex、Claude、Cursor 等本机 AI 工具。

MacinCloud iOS 发布场景的完整操作示例见 [examples/macincloud-ios-release.md](examples/macincloud-ios-release.md)。
