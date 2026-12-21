# MacinCloud iOS 发布示例

以 `TX088.macincloud.com`（用户 `user303039`）为例，用本机 Mac 上的 AI 控制远端 Mac 完成 iOS 包发布相关操作。

## 1. 本机一条命令启动控制面 + 反向隧道

```bash
npm install -g ai-macos-bridge
ssh-keygen -t ed25519
ssh-copy-id user303039@TX088.macincloud.com   # 首次配置免密
macbridge start --tunnel user303039@TX088.macincloud.com --code 123456
```

控制面默认只监听 `127.0.0.1:47833`，CLI 会同时守护 SSH 反向隧道并断线重连；终端会打印远端配对地址。

等价的手动方式：

```bash
macbridge start --host 127.0.0.1 --code 123456
# 另一个终端：
macbridge tunnel user303039@TX088.macincloud.com
```

## 3. 在远端安装 Agent

在 Windows App 的远端桌面里打开 Safari：

```text
http://127.0.0.1:47833/?code=123456
```

复制页面上的「安装为 LaunchAgent」命令，到远端「终端」里执行。此时 Agent 应该已经出现在本机控制台：

```bash
macbridge status
macbridge preflight --wait
```

preflight 会列出远端 macOS 版本、架构、Xcode、`xcrun altool`、`iTMSTransporter`、`Transporter.app`、GUI 控制台用户和磁盘空间。

## 4. 首次授权

在远端桌面里触发一次截图和 AppleScript，遇到 macOS 弹窗时点允许：

```bash
macbridge screenshot --wait
macbridge applescript --wait 'tell application "Finder" to activate'
```

如果截图失败或提示权限不足，到远端「系统设置 → 隐私与安全性」里开启屏幕录制、辅助功能和自动化。

## 5. 控制发布

能用命令行完成的步骤优先用 CLI，避免 GUI 点击。App Store 上传建议使用 App Store Connect API Key（`.p8` + Key ID + Issuer ID）而不是 Apple ID 密码 + 2FA：

```bash
# 在远端执行构建、归档、导出
macbridge run --wait --timeout 3600 'xcodebuild -version; echo build-step-placeholder'

# 上传 ipa（把路径和 API Key 参数替换为真实值）
macbridge run --wait --timeout 3600 \
  'xcrun altool --upload-app -f /path/to/App.ipa -t ios --api-key "$ASC_KEY_ID" --api-issuer "$ASC_ISSUER_ID"'

# 取回构建产物或日志
macbridge fetch --wait /path/to/App.ipa

# 只能点界面的步骤用 AppleScript / 截图兜底
macbridge applescript --wait 'tell application "Transporter" to activate'
macbridge screenshot --wait
```

长任务建议放到远端 `tmux` 或让 CLI 加 `--wait --timeout`；如果本机 AI 会话可能中断，可以先不 `--wait`，之后用：

```bash
macbridge job <任务 ID> --wait
```

## 6. 收尾

```bash
macbridge cancel <任务 ID>   # 取消任务
# 远端卸载 Agent：
# /bin/launchctl bootout gui/$(id -u)/com.macbridge.agent 2>/dev/null
# rm -rf "$HOME/Library/LaunchAgents/com.macbridge.agent.plist" "$HOME/Library/Application Support/MacBridge" "$HOME/Applications/MacBridge Agent.app"
```

发布结束后停止本机 `macbridge start` 和反向隧道进程。不要把配对码、配对 URL、token 或 App Store Connect 私钥贴进聊天记录。
