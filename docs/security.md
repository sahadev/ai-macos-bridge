# Security Model

MacBridge AI is a local-first control bridge. The control Mac runs the control plane and the remote macOS machine runs a polling bash agent. Any connected agent can execute queued zsh scripts and AppleScript, so access to the pairing URL and internal token must be treated as sensitive.

## Defaults

- The server listens on `0.0.0.0` so macOS machines on the same LAN can reach it. When started with `--tunnel <user@host>`, it defaults to listening on `127.0.0.1` only; use `--host 127.0.0.1` for manual tunnel setups.
- Authentication is enabled by default.
- Users enter a six-digit pairing code; successful browser pairing creates an HttpOnly, SameSite session cookie backed by the strong internal token.
- Failed pairing attempts are limited to five per remote address per minute.
- A local pairing token is generated at `<data-dir>/state/pairing-token`.
- Web console, API routes, file routes, and agent callbacks require the token.
- The token is embedded into generated agent commands and scripts.
- Runtime state, logs, screenshots, and artifacts stay under the user data directory (`~/.local/state/macbridge` on macOS/Linux).
- The remote LaunchAgent keeps the generated agent script at `~/Library/Application Support/MacBridge/agent.sh` with mode `700` (run through `~/Applications/MacBridge Agent.app` when available so macOS TCC shows one stable app); the script contains the token.

## Operator Rules

- Use MacBridge AI only on networks you trust, or keep the control plane on `127.0.0.1` and reach it through an SSH reverse tunnel (`macbridge start --tunnel user@host`, recommended for MacinCloud and other public remote Macs). See [tunnel.md](tunnel.md).
- Do not paste the pairing code, pairing URL, agent command, or token into chats, tickets, logs, or public documents.
- Stop the server when the remote session is complete.
- On the remote Mac, uninstall the LaunchAgent when finished: `/bin/launchctl bootout gui/$(id -u)/com.macbridge.agent 2>/dev/null; rm -rf "$HOME/Library/LaunchAgents/com.macbridge.agent.plist" "$HOME/Library/Application Support/MacBridge" "$HOME/Applications/MacBridge Agent.app"`.
- Delete `<data-dir>/state/pairing-token` to rotate the local token, then reinstall or restart the remote agent.
- macOS TCC permissions (Screen Recording, Accessibility, Automation) are powerful. Grant them only to the agent/shell you intend to use and revoke them when done.

## Explicit Token Configuration

The default generates both a strong internal token and a six-digit browser code. You can provide a stable browser code when automating startup:

```bash
macbridge start --code 123456
```

You can also provide a stable internal token:

```bash
MACBRIDGE_PAIRING_TOKEN="choose-a-long-random-token" macbridge start
```

Equivalent CLI form:

```bash
macbridge start --token "choose-a-long-random-token"
```

## Explicit Bypass

Only use this on an isolated, trusted network:

```bash
MACBRIDGE_AUTH_DISABLED=1 npm start
```

## Not Yet Implemented

- TLS for non-LAN operation.
- Per-agent permissions or command allowlists.
- Signed persistent agent identity.
- Secret redaction in logs.
- Human approval gates for dangerous commands.

Those should land before positioning this as a remote internet control product.
