# Agent Protocol

MacBridge AI uses a Mac-hosted HTTP polling protocol. The control plane runs on the Mac that hosts the AI tools; the remote macOS machine runs a polling shell agent.

## Pairing

1. The control computer starts `macbridge start` (or `server.mjs` in a checkout).
2. MacBridge prints a six-digit pairing code, the local console URL, and pairing URLs.
3. The remote macOS machine opens the pairing URL in a browser. For cross-network machines such as MacinCloud, use `macbridge start --tunnel user@host` (which starts the control plane on `127.0.0.1` and supervises `ssh -N -R 47833:127.0.0.1:47833 user@host`) and open `http://127.0.0.1:47833/?code=<code>`. The token/pairing protocol is unchanged; the tunnel only forwards the remote loopback port to the local control plane.
4. The pairing page generates either a foreground agent command or a LaunchAgent install command. Both embed the internal token and the control-plane URL reachable from that browser.
5. The agent posts registration data to `/api/agent/register` and keeps the agent in `<data-dir>/state/state.json`.

## Authentication

Authentication is enabled by default. The browser-facing pairing flow accepts a six-digit code, rate-limits failures, then exchanges a valid code for an HttpOnly session cookie containing the strong internal token. The six-digit code alone never authorizes API, file, or agent callback routes.

When token mode is enabled, requests are authorized when one of these values matches the pairing token:

- `X-MacBridge-Token: <token>`
- `Authorization: Bearer <token>`
- `?token=<token>`

The internal token remains available to generated agent commands so scripts can be downloaded without manual credential input. `MACBRIDGE_PAIRING_CODE`, `MACBRIDGE_AUTH_REQUIRED=1`, `MACBRIDGE_AUTH=token`, and `MACBRIDGE_PAIRING_TOKEN` remain supported for explicit configuration. Use `MACBRIDGE_AUTH_DISABLED=1` or `macbridge start --auth none` only on an isolated, trusted network.

## Agent Transport

The macOS agent (`agent/macbridge-agent.sh`) is a bash script generated with the base URL and token embedded. It talks to the control plane with `curl` and avoids any remote AI runtime or JSON tooling:

1. `POST /api/agent/register` with `agentId`, base64-encoded `usernameBase64`, `computerNameBase64`, `osVersionBase64`, `archBase64`, `baseUrl`, and `startedAt`.
2. `GET /api/agent/next?agentId=<id>&format=shell`. With `format=shell`, the response is plain text lines with base64-encoded title and script (`JOB_ID`, `JOB_TITLE_B64`, `JOB_TIMEOUT_MS`, `JOB_SCRIPT_B64`), or an empty body when the queue is empty. Without `format=shell`, the response is the JSON job object.
3. The agent decodes and writes the script to a temporary file, then runs it with `/bin/zsh -l` in the background process group.
4. Every three seconds it posts output snapshots to `POST /api/agent/progress` using `logBase64`; if the response contains `"cancel": true`, the process group is terminated and the job finishes with exit code 130.
5. On timeout the process group is terminated with exit code 124.
6. The agent posts the final exit code and log to `POST /api/agent/result` using `logBase64`.

Base64 is used for arbitrary text fields and job scripts so the shell agent does not need `jq` or a JSON parser. JSON endpoints also accept plain string fields for compatibility with API clients.

## Job Lifecycle

1. The control Mac queues a command through `/api/agent/*`.
2. The macOS agent polls `/api/agent/next`.
3. The agent runs the zsh script in a login shell and streams progress snapshots.
4. The agent posts final exit code and logs.
5. The control plane updates the job state.

Job states:

- `queued`
- `running`
- `cancelling`
- `cancelled`
- `success`
- `failed`

## Current API Surface

- `GET /api/status`
- `GET /run_agent.sh`
- `GET /run_install_agent.sh`
- `POST /api/agent/register`
- `GET /api/agent/next`
- `POST /api/agent/progress`
- `POST /api/agent/result`
- `POST /api/agent/cancel`
- `POST /api/agent/test`
- `POST /api/agent/preflight`
- `POST /api/agent/capture-screenshot`
- `POST /api/agent/run-command`
- `POST /api/agent/run-applescript`
- `POST /api/agent/fetch-artifact`
- `POST /api/agent/screenshot-upload`
- `POST /api/agent/artifact-upload`
- `POST /api/log`
- `GET /artifacts/:filename`
- `GET /screenshots/:filename`

## MCP Direction

The next product layer should expose the same control plane through MCP tools:

- `list_macos_agents`
- `run_macos_shell`
- `run_macos_applescript`
- `capture_macos_screenshot`
- `fetch_macos_artifact`
- `get_macos_job`
- `cancel_macos_job`
- `read_macos_logs`
