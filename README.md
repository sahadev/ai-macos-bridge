# MacBridge AI

[English](README.md) | [中文](README_CN.md)

Operate a remote macOS machine from AI tools on your local Mac.

MacBridge AI is a macOS fork of [ai-windows-bridge](https://github.com/sahadev/ai-windows-bridge): a local-first operation layer. The control plane runs on your local Mac (web console, CLI, HTTP API, with MCP planned next), while the remote macOS machine only runs a zero-AI-dependency polling bash agent. Your local AI can use it to run zsh scripts, execute AppleScript, capture screenshots, fetch build artifacts, and upload logs, closing the loop with command output and visual feedback.

## How it works

```text
Local Mac (control plane + AI)
  ├─ macbridge server / console / CLI
  ├─ state, screenshots, artifacts, job queue
  └─ inbound HTTP 127.0.0.1:47833
          ▲
          │ outbound polling from remote agent (LAN or SSH reverse tunnel)
          │
Remote macOS (execution surface)
  └─ bash polling agent (optionally a LaunchAgent in the Aqua GUI session)
       ├─ run scripts with /bin/zsh -l (30 min default timeout, cancellable)
       ├─ run AppleScript with /usr/bin/osascript
       ├─ capture screenshots with /usr/sbin/screencapture and upload them
       └─ upload/fetch artifacts and logs
```

- The remote side needs no Node.js, no AI runtime, and no dev setup beyond built-in bash/curl/base64.
- Running the agent as a LaunchAgent keeps it inside the logged-in GUI session, which is what screenshots, AppleScript, and GUI automation need. macOS privacy permissions still require a one-time approval on the remote desktop.
- When the remote Mac is not on the same LAN (for example MacinCloud), forward the control port over an SSH reverse tunnel instead of exposing the control plane to the internet.

## Quick start

On the control computer (Mac, Node.js 18+):

```bash
npm install -g ai-macos-bridge
macbridge start
```

The terminal prints a six-digit pairing code, the console URL, and pairing URLs for the remote macOS machine, for example:

```text
Pairing code: 123456
http://127.0.0.1:47833/console?code=123456
http://192.168.0.110:47833/?code=123456
```

### Remote Mac on the same LAN

1. Open the printed pairing URL in the remote Mac's browser and enter the six-digit pairing code.
2. The page offers two options:
   - **Run the agent temporarily**: copy the command into Terminal and keep the window open.
   - **Install as a LaunchAgent (recommended)**: copy the install command into Terminal; the agent starts at login inside the user's Aqua GUI session.
3. Back on the control Mac, use the console or CLI:

```bash
macbridge status
macbridge preflight --wait
macbridge run --wait "sw_vers; whoami"
macbridge screenshot --wait
```

### Remote Mac on MacinCloud or another network

First open an SSH reverse tunnel from the local Mac (the remote SSH port 22 is reachable; key-based or interactive password auth both work):

```bash
scripts/ssh-reverse-tunnel.sh user303039@TX088.macincloud.com
# equivalent to:
ssh -N -R 47833:127.0.0.1:47833 user303039@TX088.macincloud.com
```

Then, inside the Windows App desktop session on the remote Mac, open Safari at:

```text
http://127.0.0.1:47833/?code=<pairing code>
```

Generated agent commands automatically use `http://127.0.0.1:47833` and connect back to the local control plane through the tunnel. You can also run the page's command directly in the remote terminal.

## CLI

```bash
macbridge start [options]                     # start the control plane
macbridge status [--json]                     # counts for agents, jobs, screenshots, artifacts, logs
macbridge run [--wait] [--timeout sec] <zsh>  # run a zsh script with zsh -l on the remote Mac
macbridge applescript [--wait] <script>       # run AppleScript on the remote Mac
macbridge screenshot [--wait]                 # capture the remote main display and upload it
macbridge preflight [--wait]                  # inspect macOS/Xcode/tools/GUI session on the remote Mac
macbridge fetch [--wait] <remote path>        # upload a remote file into the control-plane artifacts dir
macbridge job <job-id> [--wait]               # inspect a job (wait until it finishes)
macbridge cancel <job-id>                     # cancel a queued or running job
```

`--wait` exits non-zero when the job fails, is cancelled, or times out, which makes it easy for AI clients and scripts to consume. Use `--timeout seconds` to override the 30-minute default (up to 24 hours).

## Remote macOS permissions (one-time manual approval)

macOS TCC privacy permissions cannot be granted silently over SSH or scripts. Do this once inside the remote Windows App desktop:

- **Screen Recording**: the first `macbridge screenshot` may trigger a prompt; click Allow, or enable it for the process running the agent (for example `bash` / `Terminal`) under System Settings → Privacy & Security → Screen Recording.
- **Accessibility / Automation**: AppleScript driving `System Events`, clicks, or keystrokes will prompt; allow it, or enable it under System Settings → Privacy & Security → Accessibility / Automation.
- Keep the remote Mac logged in and unlocked. `macbridge preflight --wait` reports the console user and GUI session check.
- On the remote side, run `caffeinate -dimsu` or disable idle sleep so long jobs are not interrupted.

## Runtime data

- Control Mac:
  - State and logs: `~/.local/state/macbridge/state/state.json`
  - Pairing token: `~/.local/state/macbridge/state/pairing-token`
  - Screenshots: `~/.local/state/macbridge/state/screenshots/`
  - Artifacts: `~/.local/state/macbridge/artifacts/`
- Remote Mac:
  - LaunchAgent agent script: `~/.local/share/macbridge/agent.sh`
  - LaunchAgent plist: `~/Library/LaunchAgents/com.macbridge.agent.plist`
  - Agent log: `~/Library/Logs/macbridge-agent.log`
  - Agent identity: `~/.local/state/macbridge/agent-id`

## Environment variables

- `MACBRIDGE_PORT`: control-plane port, default `47833`
- `MACBRIDGE_HOST`: listen address, default `0.0.0.0` (use `127.0.0.1` when only using a tunnel)
- `MACBRIDGE_PUBLIC_URL`: control-plane URL printed for remote pairing (tunnel/reverse proxy)
- `MACBRIDGE_DATA_DIR`: runtime data root
- `MACBRIDGE_STATE_DIR`: custom state directory
- `MACBRIDGE_ARTIFACTS_DIR`: custom artifacts directory
- `MACBRIDGE_PAIRING_CODE`: fixed six-digit browser pairing code
- `MACBRIDGE_AUTH_REQUIRED=1`: require token checks
- `MACBRIDGE_AUTH=token`: alternative way to require token checks
- `MACBRIDGE_PAIRING_TOKEN`: fixed internal token, also enables token checks
- `MACBRIDGE_AUTH_DISABLED=1`: force token checks off

Start options: `--port`, `--host`, `--public-url`, `--data-dir`, `--state-dir`, `--artifacts-dir`, `--code`, `--token`, `--auth <token|none>`.

## Uninstall the remote agent

```bash
/bin/launchctl bootout gui/$(id -u)/com.macbridge.agent 2>/dev/null
rm -f "$HOME/Library/LaunchAgents/com.macbridge.agent.plist" "$HOME/.local/share/macbridge/agent.sh"
```

## Security model

The control plane enables token authentication and six-digit pairing by default. Binding `0.0.0.0` is for LAN pairing; for public remote Macs such as MacinCloud, use the SSH reverse tunnel and `--host 127.0.0.1`, and do not expose the control plane directly to the internet. The remote agent can execute any queued script with the current macOS user's permissions, so treat the pairing code, pairing URL, and token like an SSH private key.

See [docs/security.md](docs/security.md) and [docs/protocol.md](docs/protocol.md).

## Status and direction

This seed version works end to end: control plane plus polling agent, zsh/AppleScript jobs, screenshots, artifact fetching, preflight checks, cancellation, and timeouts. Still missing: TLS, per-agent permissions, human approval gates, secret redaction, and the MCP tool layer. The next layer is exposing the same control plane through MCP tools for Codex, Claude, Cursor, and other local agents.

See [examples/macincloud-ios-release.md](examples/macincloud-ios-release.md) for the MacinCloud iOS release walkthrough.
