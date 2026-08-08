# WinBridge AI

[English](README.md) | [中文](README_CN.md)

通过 Mac 侧 AI 操作一台 Windows 电脑。

WinBridge AI 是一个本地优先的 Mac 到 Windows 操作层。它不是单一的构建或安
装工具，而是让 Mac 侧 AI 获得一个真实可用的 Windows 执行面：执行命令和脚本、
检查系统环境、移动文件、启动进程、安装软件、捕获截图、收集日志，并通过命令
输出或屏幕状态形成反馈闭环。Windows 端不需要预先安装 AI 运行环境，也不需要
先配置完整开发环境。你只需要在 Mac 上启动 WinBridge AI，然后在 Windows 浏览
器里打开 Mac 打印出来的配对地址，复制页面里的命令到 PowerShell 运行，之后就
可以从 Mac 控制 Windows。

## 当前状态

这个仓库是从 GitMemo 的 Windows 控制和构建辅助工具中抽出来的独立产品种子版
本。当前版本适合可信局域网内的操作、开发、调试、构建、QA 和验证流程，还不
是面向公网远程控制的完整安全产品。

## 快速开始

在控制端（Mac、Linux，或安装了 Node.js 18+ 的 Windows）安装 CLI：

```bash
npm install -g ai-windows-bridge
```

启动 WinBridge AI：

```bash
winbridge start
```

在源码仓库内使用时，也可以运行 `npm start`。

终端会打印 6 位配对码、控制台 URL，以及一个或多个 Windows 配对 URL，例如：

```text
Pairing code: 123456
http://127.0.0.1:47832/console?code=123456
http://192.168.0.110:47832/?code=123456
```

在 Mac 上打开控制台：

```text
http://127.0.0.1:47832/console
```

控制台可以看到已连接的 LAN Agent、截图、双方消息、Jobs、上传日志和命令输出。
你也可以在这里给 Windows 页面发消息、执行 PowerShell、请求截图，以及启动任务
模板。

在 Windows 电脑上：

1. 用 Windows 浏览器打开终端打印的 URL；如果打开的是基础地址，输入 6 位配对码。
2. 页面第一块就是 **Copy and run this Agent command**。
3. 点击 **Copy Agent Command**。
4. 把复制出来的命令粘贴到 Windows PowerShell 并运行。
5. 保持这个 PowerShell 窗口打开，Mac 才能继续控制 Windows。
6. 如果需要从 Windows 告诉 Mac 当前发生了什么，可以使用 **Send a message to Mac**。

这个页面还会提供几个可选命令：

- 启动不依赖 SSH 的轮询式 Windows Agent；
- 可选：初始化 OpenSSH Server；
- 可选：安装 Windows 构建环境。

当 Windows Agent 显示已连接后，回到 Mac 控制台，或使用 CLI：

```bash
winbridge status
winbridge run "hostname; whoami"
winbridge screenshot
```

也就是说，正常使用流程是：

```text
Mac 启动 server -> Mac 打开 /console -> Windows 浏览器打开配对 URL -> Windows 复制并运行 Agent 命令 -> Mac 控制 Windows
```

## 运行时数据

通过 npm 全局安装时，运行时数据不会写入 npm 包目录，而是保存在用户数据目录：

- macOS/Linux：`~/.local/state/winbridge/`
- Windows：`%LOCALAPPDATA%\winbridge\`
- 状态和日志：`<data-dir>/state/state.json`
- 配对 token：`<data-dir>/state/pairing-token`
- 截图：`<data-dir>/state/screenshots/`
- 分发给 Windows 的文件：`<data-dir>/artifacts/`

可以使用 `winbridge start --data-dir <path>` 或 `WINBRIDGE_DATA_DIR` 指定数据根目录。
也可以继续单独指定 `WINBRIDGE_STATE_DIR` 和 `WINBRIDGE_ARTIFACTS_DIR`。

如果要让 Windows 安装某个构建产物，可以把安装包放到 `<data-dir>/artifacts/`，然后在 Web
控制台点击 **Install Latest Artifact**，或在 Mac 上运行：

```bash
winbridge install-artifact
```

## 环境变量

- `WINBRIDGE_PORT`：server 端口，默认 `47832`
- `WINBRIDGE_HOST`：监听地址，默认 `0.0.0.0`
- `WINBRIDGE_DATA_DIR`：运行时数据根目录
- `WINBRIDGE_STATE_DIR`：自定义状态目录
- `WINBRIDGE_ARTIFACTS_DIR`：自定义 artifact 目录
- `WINBRIDGE_SSH_KEY`：自定义 SSH 私钥路径
- `WINBRIDGE_PAIRING_CODE`：指定固定的 6 位浏览器配对码
- `WINBRIDGE_AUTH_REQUIRED=1`：启用 token 校验，保护 Web 控制台、API 和 Windows Agent 回调
- `WINBRIDGE_AUTH=token`：另一种启用 token 校验的写法
- `WINBRIDGE_PAIRING_TOKEN`：指定固定 token，并自动启用 token 校验
- `WINBRIDGE_AUTH_DISABLED=1`：强制关闭 token 校验，即使同时存在其他认证环境变量

## 产品方向

WinBridge AI 的目标是成为一个通用的 Mac 到 Windows AI 操作层。核心定位不
是“构建自动化”，而是：一旦 Windows 机器建立连接，Mac 侧 AI 就应该能做当前
Windows 用户权限、PowerShell/脚本、文件、进程、已安装工具和屏幕反馈所允许
的事情。

典型能力包括：

- 让 AI 工具执行 Windows 命令；
- 检查系统状态、环境变量、文件、进程和日志；
- 在权限允许时上传、下载、创建、编辑、删除文件；
- 启动应用、安装器、测试、脚本和诊断工具；
- 捕获截图，让 AI 理解 Windows 桌面的可见状态；
- 安装软件或构建产物，但这只是其中一个使用场景；
- 运行构建、QA、问题复现、修复和运维模板；
- 后续通过 MCP 暴露给 Codex、Claude、Cursor 等 Agent。

它的边界取决于连接后的 Windows Agent 拥有的权限和可自动化能力。WinBridge
AI 不应该被描述成单一用途的构建或安装工具；构建和安装只是“从 Mac 操作
Windows”的具体示例。

## 安全模型

WinBridge AI 默认绑定到 `0.0.0.0`，这样同一局域网里的 Windows 机器才能访问
Mac 上的控制服务。认证默认开启，用户只需要输入 6 位配对码；服务端会把短码
换成 HttpOnly 浏览器会话，CLI、API 和 Windows Agent 则继续在内部使用高强度
token。连续输入错误配对码会触发限流。

如果是在隔离且可信的网络中，确实需要关闭认证，可以这样启动：

```bash
winbridge start --auth none
```

配对码和配对 URL 仍属于敏感信息，不要发到公开聊天、工单或日志里。无论是否
启用认证，都建议只在可信网络中使用，任务结束后停止 server。

如果要在可信局域网之外使用，请先阅读 [docs/security.md](docs/security.md)。

## 网站

独立产品网站位于 [website/](website/)。当前是静态站点，也可以直接打开：

```bash
open website/index.html
```

线上地址：

[https://sahadev.github.io/ai-windows-bridge/](https://sahadev.github.io/ai-windows-bridge/)
