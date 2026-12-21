#!/usr/bin/env node
import { createServer } from 'node:http'
import { randomBytes, randomInt } from 'node:crypto'
import {
  createReadStream,
  createWriteStream,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  formatPairingCode,
  isSixDigitPairingCode,
  pairingCodeDecisions,
  resolveCredentialAuthorization,
  resolvePairingCodeDecision,
  secureMatches,
  shouldRequireTokenAuth,
} from './lib/auth.mjs'

const productName = 'MacBridge AI'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)))
const agentTemplatePath = path.join(root, 'agent', 'macbridge-agent.sh')
const defaultPort = 47833

function defaultDataDir() {
  if (process.env.MACBRIDGE_DATA_DIR) return path.resolve(process.env.MACBRIDGE_DATA_DIR)
  return path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'macbridge')
}

const stateDir = path.resolve(process.env.MACBRIDGE_STATE_DIR || path.join(defaultDataDir(), 'state'))
const artifactsDir = path.resolve(process.env.MACBRIDGE_ARTIFACTS_DIR || path.join(defaultDataDir(), 'artifacts'))
const screenshotsDir = path.join(stateDir, 'screenshots')
const statePath = path.join(stateDir, 'state.json')
const tokenPath = path.join(stateDir, 'pairing-token')
const port = normalizePort(process.env.MACBRIDGE_PORT)
const host = String(process.env.MACBRIDGE_HOST || '0.0.0.0').trim() || '0.0.0.0'
const publicBaseUrl = String(process.env.MACBRIDGE_PUBLIC_URL || '').trim().replace(/\/+$/, '')
const tunnelTarget = String(process.env.MACBRIDGE_TUNNEL_TARGET || '').trim()
const tokenAuthRequired = shouldRequireTokenAuth(process.env)
const sessionCookieName = 'macbridge_session'
const pairingAttemptLimit = 5
const pairingAttemptWindowMs = 60 * 1000
const failedPairingAttempts = new Map()

const state = loadState()
for (const key of ['agents', 'jobs', 'logs']) {
  if (!Array.isArray(state[key])) state[key] = []
}
normalizeState()

function loadState() {
  try {
    return JSON.parse(readFileSync(statePath, 'utf8'))
  } catch {
    return { agents: [], jobs: [], logs: [] }
  }
}

function normalizePort(value) {
  const parsed = Number(value || defaultPort)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error('MACBRIDGE_PORT 必须是 1 到 65535 之间的整数')
  }
  return parsed
}

function saveState() {
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`)
}

function ensurePairingToken() {
  try {
    const existing = readFileSync(tokenPath, 'utf8').trim()
    if (existing.length >= 24) return existing
  } catch {
    // Create a local pairing token on first run.
  }
  mkdirSync(stateDir, { recursive: true })
  const token = randomBytes(24).toString('base64url')
  writeFileSync(tokenPath, `${token}\n`, { mode: 0o600 })
  return token
}

function resolvePairingToken() {
  const explicit = String(process.env.MACBRIDGE_PAIRING_TOKEN || '').trim()
  if (!explicit) return ensurePairingToken()
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(tokenPath, `${explicit}\n`, { mode: 0o600 })
  return explicit
}

function resolvePairingCode() {
  const explicit = String(process.env.MACBRIDGE_PAIRING_CODE || '').trim()
  if (explicit) {
    if (!isSixDigitPairingCode(explicit)) throw new Error('MACBRIDGE_PAIRING_CODE 必须正好包含 6 位数字')
    return explicit
  }
  return formatPairingCode(randomInt(0, 1000000))
}

const pairingToken = tokenAuthRequired ? resolvePairingToken() : ''
const pairingCode = tokenAuthRequired ? resolvePairingCode() : ''

function lanAddresses() {
  const addresses = []
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal) addresses.push(entry.address)
    }
  }
  return addresses
}

function normalizeRemoteAddress(value) {
  if (!value) return null
  return String(value).replace(/^::ffff:/, '')
}

function defaultHostAddress(req) {
  const localAddress = normalizeRemoteAddress(req?.socket?.localAddress)
  if (localAddress && !localAddress.startsWith('127.')) return localAddress
  return lanAddresses()[0] || localAddress || '127.0.0.1'
}

function requestBaseUrl(req) {
  const forwardedProto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase()
  const protocol = forwardedProto === 'https' ? 'https' : 'http'
  const hostHeader = String(req.headers.host || '').trim()
  if (hostHeader) return `${protocol}://${hostHeader}`
  return `http://${defaultHostAddress(req)}:${port}`
}

function publicUrl(address = 'HOST_IP') {
  return `http://${address}:${port}`
}

function addTokenToUrl(url) {
  if (!tokenAuthRequired) return url
  const separator = url.includes('?') ? '&' : '?'
  return `${url}${separator}token=${encodeURIComponent(pairingToken)}`
}

function addPairingCodeToUrl(url) {
  if (!tokenAuthRequired) return url
  const separator = url.includes('?') ? '&' : '?'
  return `${url}${separator}code=${encodeURIComponent(pairingCode)}`
}

function publicPairingUrl(address = 'HOST_IP') {
  return addPairingCodeToUrl(`${publicUrl(address)}/`)
}

function publicConsoleUrl(address = '127.0.0.1') {
  return addPairingCodeToUrl(`${publicUrl(address)}/console`)
}

function htmlEscape(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
}

function headerValue(value) {
  return String(value).replace(/[\r\n"]/g, '_')
}

function shellQuote(value) {
  return `'${String(value).replaceAll("'", "'\\''")}'`
}

function singleQuotedBody(value) {
  return String(value).replaceAll("'", "'\\''")
}

function readCookie(req, name) {
  const cookies = String(req.headers.cookie || '').split(';')
  for (const cookie of cookies) {
    const separator = cookie.indexOf('=')
    if (separator < 0) continue
    const key = cookie.slice(0, separator).trim()
    if (key !== name) continue
    try {
      return decodeURIComponent(cookie.slice(separator + 1).trim())
    } catch {
      return ''
    }
  }
  return ''
}

function requestBearerToken(req) {
  const authHeader = String(req.headers.authorization || '')
  return authHeader.match(/^Bearer\s+(.+)$/i)?.[1] || ''
}

function isAuthorizedRequest(req, url) {
  return resolveCredentialAuthorization({
    authRequired: tokenAuthRequired,
    expectedToken: pairingToken,
    headerToken: String(req.headers['x-macbridge-token'] || ''),
    bearerToken: requestBearerToken(req),
    queryToken: String(url.searchParams.get('token') || ''),
    cookieToken: readCookie(req, sessionCookieName),
  })
}

function recentFailedPairingAttempts(address, now = Date.now()) {
  const attempts = (failedPairingAttempts.get(address) || []).filter(
    (attemptedAt) => now - attemptedAt < pairingAttemptWindowMs,
  )
  if (attempts.length > 0) failedPairingAttempts.set(address, attempts)
  else failedPairingAttempts.delete(address)
  return attempts
}

function isPairingRateLimited(address) {
  return recentFailedPairingAttempts(address).length >= pairingAttemptLimit
}

function recordFailedPairingAttempt(address) {
  const attempts = recentFailedPairingAttempts(address)
  attempts.push(Date.now())
  failedPairingAttempts.set(address, attempts)
}

function clearFailedPairingAttempts(address) {
  failedPairingAttempts.delete(address)
}

function pairingCodeRequest(req, url) {
  const address = normalizeRemoteAddress(req.socket.remoteAddress) || 'unknown'
  const providedCode = String(url.searchParams.get('code') || '').trim()
  return {
    address,
    decision: resolvePairingCodeDecision({
      authRequired: tokenAuthRequired,
      hasCode: url.searchParams.has('code'),
      codeMatches: secureMatches(pairingCode, providedCode),
      rateLimited: isPairingRateLimited(address),
    }),
  }
}

function sessionCookie() {
  return `${sessionCookieName}=${encodeURIComponent(pairingToken)}; Path=/; HttpOnly; SameSite=Strict`
}

function send(res, status, body, headers = {}) {
  const payload = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body, null, 2)
  res.writeHead(status, {
    'Content-Type': typeof body === 'string' ? 'text/html; charset=utf-8' : 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...headers,
  })
  res.end(payload)
}

function redirect(res, location, headers = {}) {
  res.writeHead(302, {
    Location: location,
    'Cache-Control': 'no-store',
    ...headers,
  })
  res.end()
}

function sendText(res, status, body, contentType = 'text/plain; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

function establishBrowserSession(res, pathname) {
  return redirect(res, pathname, { 'Set-Cookie': sessionCookie() })
}

function handleBrowserPage(req, res, url, render) {
  if (isAuthorizedRequest(req, url)) {
    if (url.searchParams.has('token') || url.searchParams.has('code')) {
      return establishBrowserSession(res, url.pathname)
    }
    return send(res, 200, render())
  }

  const pairingRequest = pairingCodeRequest(req, url)
  if (pairingRequest.decision === pairingCodeDecisions.accepted) {
    clearFailedPairingAttempts(pairingRequest.address)
    return establishBrowserSession(res, url.pathname)
  }
  if (pairingRequest.decision === pairingCodeDecisions.rateLimited) {
    return send(res, 429, renderPairingCodePage(req, '错误次数过多，请在一分钟后重试。'), {
      'Retry-After': '60',
    })
  }
  if (pairingRequest.decision === pairingCodeDecisions.rejected) {
    recordFailedPairingAttempt(pairingRequest.address)
    return send(res, 401, renderPairingCodePage(req, '配对码不正确。'))
  }
  return send(res, 200, renderPairingCodePage(req))
}

function renderPairingCodePage(req, errorMessage = '') {
  const urls = lanAddresses().map((address) => publicUrl(address))
  const action = new URL(req.url || '/', `http://${req.headers.host || `localhost:${port}`}`).pathname
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${productName}</title>
  <style>
    :root { color-scheme: light dark; font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
    body { margin: 0; min-height: 100vh; display: grid; place-items: center; background: #10141c; color: #edf3ff; }
    main { width: min(520px, calc(100vw - 40px)); border: 1px solid #344154; border-radius: 8px; padding: 28px; background: #171d27; }
    h1 { margin: 0 0 10px; font-size: 28px; }
    p { color: #aeb9c9; line-height: 1.55; }
    label { display: block; margin: 22px 0 8px; color: #dce7f8; font-weight: 700; }
    input { width: 100%; min-height: 58px; border: 1px solid #52637a; border-radius: 6px; padding: 10px 14px; background: #0b0f16; color: #edf3ff; font: 32px ui-monospace, SFMono-Regular, Consolas, monospace; }
    button { width: 100%; min-height: 48px; margin-top: 12px; border: 0; border-radius: 6px; background: #8ee6c8; color: #07110e; font: 700 16px ui-sans-serif, system-ui, sans-serif; cursor: pointer; }
    .error { color: #ffb6ae; }
    .addresses { margin-top: 22px; font-size: 13px; overflow-wrap: anywhere; }
  </style>
</head>
<body>
  <main>
    <h1>${productName}</h1>
    <p>请输入控制电脑上显示的 6 位配对码。</p>
    ${errorMessage ? `<p class="error" role="alert">${htmlEscape(errorMessage)}</p>` : ''}
    <form method="get" action="${htmlEscape(action)}">
      <label for="code">配对码</label>
      <input id="code" name="code" type="text" inputmode="numeric" pattern="[0-9]{6}" maxlength="6" autocomplete="one-time-code" autofocus required />
      <button type="submit">连接</button>
    </form>
    <p class="addresses">可见的局域网地址：${htmlEscape(urls.join(', ') || '无')}</p>
  </main>
</body>
</html>`
}

function agentScript(baseUrl, token) {
  const template = readFileSync(agentTemplatePath, 'utf8')
  return template
    .replaceAll('__BASE_URL__', singleQuotedBody(baseUrl))
    .replaceAll('__TOKEN__', singleQuotedBody(token))
}

function withTokenQuery(url, token) {
  if (!token) return url
  const separator = url.includes('?') ? '&' : '?'
  return `${url}${separator}token=${encodeURIComponent(token)}`
}

function agentCommand(baseUrl, token) {
  const url = withTokenQuery(`${baseUrl}/run_agent.sh`, token)
  return `curl -fsSL ${shellQuote(url)} -o /tmp/macbridge-agent.sh && /bin/bash /tmp/macbridge-agent.sh`
}

function installAgentCommand(baseUrl, token) {
  const url = withTokenQuery(`${baseUrl}/run_install_agent.sh`, token)
  return `curl -fsSL ${shellQuote(url)} -o /tmp/macbridge-install.sh && /bin/bash /tmp/macbridge-install.sh`
}

function installAgentScript(baseUrl, token) {
  const agentUrl = withTokenQuery(`${baseUrl}/run_agent.sh`, token)
  return `#!/bin/bash
set -euo pipefail
AGENT_URL=${shellQuote(agentUrl)}
AGENT_DIR="$HOME/Library/Application Support/MacBridge"
AGENT_SCRIPT="$AGENT_DIR/agent.sh"
APP="$HOME/Applications/MacBridge Agent.app"
APP_BIN="$APP/Contents/MacOS/MacBridgeAgent"
LAUNCHER_SRC="$AGENT_DIR/launcher.swift"
PLIST="$HOME/Library/LaunchAgents/com.macbridge.agent.plist"
LOG_PATH="$HOME/Library/Logs/macbridge-agent.log"
LABEL="com.macbridge.agent"
UID_NUM="$(id -u)"
mkdir -p "$AGENT_DIR" "$HOME/Library/LaunchAgents" "$HOME/Library/Logs" "$HOME/Applications"
/usr/bin/curl --fail --silent --show-error "$AGENT_URL" -o "$AGENT_SCRIPT"
/bin/chmod 700 "$AGENT_SCRIPT"
USE_APP=0
SWIFTC="$(/usr/bin/xcrun --find swiftc 2>/dev/null || true)"
if [ -n "$SWIFTC" ] && [ -x "$SWIFTC" ]; then
  mkdir -p "$APP/Contents/MacOS"
  cat > "$APP/Contents/Info.plist" <<'INFO_EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key>
  <string>MacBridge Agent</string>
  <key>CFBundleDisplayName</key>
  <string>MacBridge Agent</string>
  <key>CFBundleIdentifier</key>
  <string>com.macbridge.agent</string>
  <key>CFBundleExecutable</key>
  <string>MacBridgeAgent</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>0.1.0</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSAppleEventsUsageDescription</key>
  <string>MacBridge Agent 使用 AppleScript 自动化远端 macOS 应用。</string>
</dict>
</plist>
INFO_EOF
  cat > "$LAUNCHER_SRC" <<'SWIFT_EOF'
import Foundation
import CoreGraphics
import ApplicationServices

if CommandLine.arguments.contains("--request-permissions") {
    _ = CGRequestScreenCaptureAccess()
    let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
    _ = AXIsProcessTrustedWithOptions(options)
    exit(0)
}

let home = FileManager.default.homeDirectoryForCurrentUser
let scriptPath = home.appendingPathComponent("Library/Application Support/MacBridge/agent.sh").path
let process = Process()
process.executableURL = URL(fileURLWithPath: "/bin/bash")
process.arguments = [scriptPath]

func terminateAgent() {
    if process.isRunning { process.terminate() }
}
let signalQueue = DispatchQueue(label: "com.macbridge.agent.signals")
var signalSources: [DispatchSourceSignal] = []
for sig in [SIGTERM, SIGINT] {
    signal(sig, SIG_IGN)
    let source = DispatchSource.makeSignalSource(signal: sig, queue: signalQueue)
    source.setEventHandler { terminateAgent() }
    source.resume()
    signalSources.append(source)
}

do {
    try process.run()
    process.waitUntilExit()
    exit(process.terminationStatus)
} catch {
    FileHandle.standardError.write(Data(("MacBridge Agent launcher error: " + String(describing: error) + "\\n").utf8))
    exit(1)
}
SWIFT_EOF
  SDK_PATH="$(/usr/bin/xcrun --show-sdk-path 2>/dev/null || true)"
  if "$SWIFTC" -O -swift-version 5 -sdk "$SDK_PATH" -o "$APP_BIN" "$LAUNCHER_SRC" 2>"$AGENT_DIR/swiftc.log"; then
    /usr/bin/codesign --force --deep --sign - "$APP" >/dev/null 2>&1 || true
    USE_APP=1
  else
    echo "提示：编译 MacBridge Agent.app 失败，退回脚本模式；详情：$AGENT_DIR/swiftc.log" >&2
  fi
fi
if [ "$USE_APP" = "1" ]; then
  PROGRAM_ARGS="<string>$APP_BIN</string>"
  PERMISSION_TARGET="$APP"
else
  PROGRAM_ARGS="<string>/bin/bash</string><string>$AGENT_SCRIPT</string>"
  PERMISSION_TARGET="/bin/bash"
fi
cat > "$PLIST" <<PLIST_EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    $PROGRAM_ARGS
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key>
    <string>/opt/homebrew/bin:/opt/homebrew/sbin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin</string>
  </dict>
  <key>LimitLoadToSessionType</key>
  <string>Aqua</string>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>$LOG_PATH</string>
  <key>StandardErrorPath</key>
  <string>$LOG_PATH</string>
</dict>
</plist>
PLIST_EOF
/bin/launchctl bootout "gui/$UID_NUM/$LABEL" >/dev/null 2>&1 || true
/bin/launchctl bootstrap "gui/$UID_NUM" "$PLIST"
/bin/launchctl enable "gui/$UID_NUM/$LABEL" >/dev/null 2>&1 || true
/bin/launchctl kickstart -k "gui/$UID_NUM/$LABEL" >/dev/null 2>&1 || true
echo "MacBridge Agent 已安装为 LaunchAgent 并启动。"
echo "权限授权对象：$PERMISSION_TARGET"
echo "日志：$LOG_PATH"
echo "卸载：/bin/launchctl bootout gui/$UID_NUM/$LABEL 2>/dev/null; rm -rf \"$APP\" \"$AGENT_DIR\" \"$PLIST\""
`
}

function browserLocaleHelpers() {
  return `
    const jobStatusLabels = Object.freeze({
      queued: '排队中',
      running: '运行中',
      cancelling: '取消中',
      cancelled: '已取消',
      success: '成功',
      failed: '失败',
    });
    function jobStatusLabel(status) {
      return jobStatusLabels[String(status || '')] || String(status || '');
    }
  `
}

function renderPage(req) {
  const base = requestBaseUrl(req)
  const tempCommand = agentCommand(base, pairingToken)
  const persistCommand = installAgentCommand(base, pairingToken)
  const tunnelDetails = tunnelTarget
    ? `<p>当前通过 SSH 反向隧道连接到控制面目标 <code>${htmlEscape(tunnelTarget)}</code>。远端浏览器的 <code>127.0.0.1:${port}</code> 已转发到控制电脑上的 MacBridge AI。</p>`
    : `<p>在控制电脑上执行以下任一命令，把本机控制面端口反向转发到远端 Mac 的 127.0.0.1：</p>
      <pre>macbridge start --tunnel user@remote-host
# 或使用已启动的控制面：
macbridge tunnel user@remote-host
# 等价于：
ssh -N -R ${port}:127.0.0.1:${port} user@remote-host</pre>
      <p>保持这条 SSH 连接打开，然后在远端 Mac 的浏览器打开 <code>http://127.0.0.1:${port}/?code=${htmlEscape(pairingCode || '')}</code>。页面上的 Agent 命令会自动使用同一个可达地址。</p>`
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${productName}</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #f5f7fb;
      --surface: #ffffff;
      --surface-2: #edf2f8;
      --text: #151922;
      --muted: #5f6b7a;
      --line: #d7dee9;
      --primary: #1769e0;
      --primary-text: #ffffff;
      font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--text); }
    main { max-width: 920px; margin: 0 auto; padding: 28px 20px 56px; }
    section, details { background: var(--surface); border: 1px solid var(--line); border-radius: 8px; padding: 18px; margin-top: 16px; }
    h1 { margin: 0 0 10px; font-size: clamp(30px, 6vw, 52px); line-height: 0.98; }
    h2 { margin: 0 0 12px; font-size: 20px; }
    p { line-height: 1.55; }
    a { color: #1769e0; }
    code, pre, textarea { font-family: ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace; }
    pre { white-space: pre-wrap; overflow-wrap: anywhere; background: #10141c; color: #edf3ff; border-radius: 8px; padding: 14px; }
    button { border: 1px solid #b7c1d1; background: var(--surface); color: var(--text); border-radius: 6px; padding: 9px 12px; cursor: pointer; margin: 0 8px 8px 0; font: inherit; }
    button.primary { border-color: var(--primary); background: var(--primary); color: var(--primary-text); font-weight: 800; }
    button.copy-main { min-height: 52px; padding: 0 20px; font-size: 16px; }
    summary { cursor: pointer; font-weight: 800; }
    .muted { color: var(--muted); }
  </style>
</head>
<body>
  <main>
    <h1>${productName}</h1>
    <p>把一台 macOS 电脑接入控制面。远端不需要安装 AI 运行时，只需要在终端里运行下面的命令。</p>
    <p class="muted">当前控制面地址：<code>${htmlEscape(base)}</code></p>

    <section>
      <h2>1. 临时运行 Agent（前台）</h2>
      <p>在远端 Mac 的终端里运行。保持终端窗口打开，控制面即可操作这台 Mac。</p>
      <pre id="tempCommand">${htmlEscape(tempCommand)}</pre>
      <button class="primary copy-main" onclick="copyText('tempCommand', this)">复制临时 Agent 命令</button>
    </section>

    <section>
      <h2>2. 安装为 LaunchAgent（推荐，常驻 GUI 会话）</h2>
      <p>安装后 Agent 会在当前用户的 Aqua 图形会话里运行并开机自启，适合截图、AppleScript 和 GUI 自动化。</p>
      <pre id="persistCommand">${htmlEscape(persistCommand)}</pre>
      <button class="primary copy-main" onclick="copyText('persistCommand', this)">复制安装命令</button>
      <p class="muted">卸载：<code>/bin/launchctl bootout gui/$(id -u)/com.macbridge.agent 2&gt;/dev/null; rm -rf "$HOME/Library/LaunchAgents/com.macbridge.agent.plist" "$HOME/Library/Application Support/MacBridge" "$HOME/Applications/MacBridge Agent.app"</code></p>
    </section>

    <details ${tunnelTarget ? 'open' : ''}>
      <summary>远端 Mac 不在同一局域网？用 SSH 反向隧道</summary>
      ${tunnelDetails}
    </details>

    <details>
      <summary>权限提示</summary>
      <p>第一次截图或做 GUI 自动化时，macOS 会在远端桌面弹出屏幕录制、辅助功能或自动化的授权提示。请在 Windows App 里点允许；如果没有弹出，去「系统设置 → 隐私与安全性」里手动授权。</p>
    </details>
  </main>
  <script>
    async function copyText(id, button) {
      const text = document.getElementById(id).textContent;
      let copied = false;
      try {
        await navigator.clipboard.writeText(text);
        copied = true;
      } catch (error) {
        const area = document.createElement('textarea');
        area.value = text;
        document.body.appendChild(area);
        area.select();
        copied = document.execCommand('copy');
        area.remove();
      }
      const original = button.textContent;
      button.textContent = copied ? '已复制' : '复制失败，请手动选择文本';
      setTimeout(() => { button.textContent = original; }, 1600);
    }
  </script>
</body>
</html>`
}

function renderConsolePage() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${productName} 控制台</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: #0f1318;
      --surface: #171d25;
      --surface-2: #202836;
      --text: #edf3f7;
      --muted: #9aa8b6;
      --line: #303a48;
      --primary: #8ee6c8;
      --primary-text: #07110e;
      font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--text); }
    main { max-width: 1320px; margin: 0 auto; padding: 28px 20px 56px; }
    header { display: flex; align-items: end; justify-content: space-between; gap: 18px; margin-bottom: 18px; }
    h1 { margin: 0; font-size: clamp(34px, 6vw, 64px); line-height: 0.95; }
    h2 { margin: 0 0 12px; font-size: 20px; }
    p { line-height: 1.55; }
    a { color: var(--primary); }
    button, select { border: 1px solid var(--line); background: var(--surface-2); color: var(--text); border-radius: 6px; padding: 9px 12px; cursor: pointer; margin: 0 8px 8px 0; font: inherit; }
    button.primary { border-color: var(--primary); background: var(--primary); color: var(--primary-text); font-weight: 800; }
    textarea { width: 100%; min-height: 112px; border: 1px solid var(--line); border-radius: 8px; padding: 10px; background: #0c1015; color: var(--text); font: inherit; }
    code, pre, textarea { font-family: ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace; }
    pre { white-space: pre-wrap; overflow-wrap: anywhere; background: #0c1015; color: #e8f2ee; border-radius: 8px; padding: 12px; }
    section { background: var(--surface); border: 1px solid var(--line); border-radius: 8px; padding: 16px; min-width: 0; }
    .muted { color: var(--muted); }
    .console-grid { display: grid; grid-template-columns: minmax(340px, 0.78fr) minmax(0, 1.22fr); gap: 16px; align-items: start; }
    .stack { display: grid; gap: 16px; }
    .metrics { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; margin-bottom: 16px; }
    .metric { background: var(--surface-2); border: 1px solid var(--line); border-radius: 8px; padding: 12px; }
    .metric strong { display: block; font-size: 26px; }
    .pairing-code { text-align: right; }
    .pairing-code strong { display: block; margin: 3px 0 5px; font: 700 28px ui-monospace, SFMono-Regular, Consolas, monospace; }
    .item { border: 1px solid var(--line); border-radius: 8px; padding: 12px; margin-top: 10px; background: rgba(255, 255, 255, 0.02); }
    .item p { margin-bottom: 0; }
    .log { max-height: 340px; overflow: auto; }
    .shots { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
    img.shot { max-width: 100%; height: auto; border: 1px solid var(--line); border-radius: 6px; }
    @media (max-width: 920px) {
      header, .console-grid, .metrics { grid-template-columns: 1fr; display: grid; }
      .pairing-code { text-align: left; }
    }
  </style>
</head>
<body>
  <main>
    <header>
      <div>
        <p class="muted">Mac 控制台</p>
        <h1>操作已连接的 macOS。</h1>
        ${tunnelTarget ? `<p class="muted">SSH 反向隧道：${htmlEscape(tunnelTarget)}</p>` : ''}
      </div>
      <div class="pairing-code">
        <span class="muted">macOS 配对码</span>
        <strong>${htmlEscape(pairingCode || '无需配对')}</strong>
        <a href="/">打开配对页面</a>
      </div>
    </header>

    <div class="metrics">
      <div class="metric"><span class="muted">Agent</span><strong id="metricAgents">0</strong></div>
      <div class="metric"><span class="muted">任务</span><strong id="metricJobs">0</strong></div>
      <div class="metric"><span class="muted">截图</span><strong id="metricScreenshots">0</strong></div>
      <div class="metric"><span class="muted">产物</span><strong id="metricArtifacts">0</strong></div>
    </div>

    <div class="console-grid">
      <div class="stack">
        <section>
          <h2>已连接 Agent</h2>
          <div id="agents" class="muted">加载中……</div>
          <p>
            <button onclick="refreshStatus()">刷新</button>
            <button onclick="testAgent()">测试 Agent</button>
            <button onclick="preflightAgent()">环境预检</button>
            <button class="primary" onclick="captureScreenshot()">截取屏幕</button>
          </p>
        </section>

        <section>
          <h2>运行脚本</h2>
          <p>
            <select id="scriptKind">
              <option value="shell">zsh 脚本</option>
              <option value="applescript">AppleScript</option>
            </select>
          </p>
          <textarea id="customScript" placeholder="输入要在已连接 macOS Agent 上运行的 zsh 脚本或 AppleScript"></textarea>
          <p><button class="primary" onclick="runScript()">运行</button></p>
        </section>
      </div>

      <div class="stack">
        <section>
          <h2>截图</h2>
          <div id="screenshots" class="muted">加载中……</div>
        </section>

        <section>
          <h2>任务</h2>
          <div id="jobs" class="muted">加载中……</div>
        </section>

        <section>
          <h2>产物</h2>
          <div id="artifacts" class="muted">加载中……</div>
        </section>

        <section>
          <h2>已上传日志</h2>
          <div id="logs" class="muted">加载中……</div>
        </section>
      </div>
    </div>
  </main>
  <script>
    ${browserLocaleHelpers()}
    async function api(path, options = {}) {
      const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
      const response = await fetch(path, { ...options, headers });
      const text = await response.text();
      let payload;
      try { payload = JSON.parse(text); } catch { payload = text; }
      if (!response.ok) throw new Error(typeof payload === 'string' ? payload : payload.error || response.statusText);
      return payload;
    }
    function escapeHtml(value) {
      return String(value).replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
    }
    function formatBytes(value) {
      const bytes = Number(value || 0);
      if (bytes < 1024) return bytes + ' B';
      if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' KB';
      return (bytes / 1024 / 1024).toFixed(1) + ' MB';
    }
    function isCancellableAgentJob(job) {
      return String(job.command || '').startsWith('[agent]') && ['queued', 'running', 'cancelling'].includes(job.status);
    }
    function renderStatus(status) {
      document.getElementById('metricAgents').textContent = status.agents.length;
      document.getElementById('metricJobs').textContent = status.jobs.length;
      document.getElementById('metricScreenshots').textContent = status.screenshots.length;
      document.getElementById('metricArtifacts').textContent = status.artifacts.length;

      const agents = document.getElementById('agents');
      if (!status.agents.length) {
        agents.textContent = '暂无已连接的 Agent。';
      } else {
        agents.innerHTML = status.agents.map((agent) => '<div class="item"><strong>' +
          escapeHtml(agent.username || '') + '@' + escapeHtml(agent.computerName || '') +
          '</strong><br>ID: ' + escapeHtml(agent.id) +
          '<br>系统：macOS ' + escapeHtml(agent.osVersion || '未知') + ' / ' + escapeHtml(agent.arch || '未知') +
          '<br>控制面地址：' + escapeHtml(agent.baseUrl || '未知') +
          '<br>最近在线：' + escapeHtml(agent.lastSeenAt || '') +
          '<br>排队任务：' + escapeHtml((agent.queue || []).length) + '</div>').join('');
      }

      const screenshots = document.getElementById('screenshots');
      if (!status.screenshots.length) {
        screenshots.textContent = '暂无截图。';
      } else {
        screenshots.innerHTML = '<div class="shots">' + status.screenshots.slice(0, 8).map((shot) => '<div class="item"><strong>' +
          escapeHtml(shot.name) + '</strong><br><span class="muted">' + formatBytes(shot.size) +
          ' - ' + escapeHtml(shot.mtime) + '</span><p><a href="' + escapeHtml(shot.href) +
          '" target="_blank">打开</a></p><img class="shot" alt="macOS 截图" src="' +
          escapeHtml(shot.href) + '" /></div>').join('') + '</div>';
      }

      const jobs = document.getElementById('jobs');
      if (!status.jobs.length) {
        jobs.textContent = '暂无任务。';
      } else {
        jobs.innerHTML = status.jobs.map((job) => '<div class="item"><strong>' + escapeHtml(jobStatusLabel(job.status)) +
          '</strong> ' + escapeHtml(job.command) + '<br><span class="muted">' + escapeHtml(job.startedAt) +
          (job.finishedAt ? ' - ' + escapeHtml(job.finishedAt) : '') + (job.exitCode == null ? '' : '，退出码=' + escapeHtml(job.exitCode)) + '</span>' +
          (isCancellableAgentJob(job) ? '<p><button onclick="cancelAgentJob(\\'' + escapeHtml(job.id) + '\\')">取消 Agent 任务</button></p>' : '') +
          '<pre class="log">' + escapeHtml(job.log || '') + '</pre></div>').join('');
      }

      const artifacts = document.getElementById('artifacts');
      if (!status.artifacts.length) {
        artifacts.textContent = '暂无产物。把文件放到产物目录，或用 CLI fetch 从远端取回。';
      } else {
        artifacts.innerHTML = status.artifacts.map((artifact) => '<div class="item"><strong>' +
          escapeHtml(artifact.name) + '</strong><br><span class="muted">' + formatBytes(artifact.size) +
          ' - ' + escapeHtml(artifact.mtime) + '</span><p><a href="' + escapeHtml(artifact.href) +
          '" target="_blank">下载</a></p></div>').join('');
      }

      const logs = document.getElementById('logs');
      if (!status.logs.length) {
        logs.textContent = '暂无已上传日志。';
      } else {
        logs.innerHTML = status.logs.map((entry) => '<div class="item"><strong>' +
          escapeHtml(entry.source) + '</strong> 退出码=' + escapeHtml(entry.exitCode) + ' ' +
          escapeHtml(entry.username || '') + '@' + escapeHtml(entry.computerName || '') +
          '<br><span class="muted">' + escapeHtml(entry.receivedAt) + '，来源：' +
          escapeHtml(entry.remoteAddress || '') + '</span><pre class="log">' +
          escapeHtml(entry.log || '') + '</pre></div>').join('');
      }
    }
    async function refreshStatus() {
      renderStatus(await api('/api/status'));
    }
    async function testAgent() {
      const result = await api('/api/agent/test', { method: 'POST', body: '{}' });
      alert('Agent 测试任务已加入队列：' + result.id);
      await refreshStatus();
    }
    async function preflightAgent() {
      const result = await api('/api/agent/preflight', { method: 'POST', body: '{}' });
      alert('环境预检任务已加入队列：' + result.id);
      await refreshStatus();
    }
    async function captureScreenshot() {
      const result = await api('/api/agent/capture-screenshot', { method: 'POST', body: '{}' });
      alert('截图任务已加入队列：' + result.id);
      await refreshStatus();
    }
    async function runScript() {
      const kind = document.getElementById('scriptKind').value;
      const textarea = document.getElementById('customScript');
      const script = textarea.value.trim();
      if (!script) {
        alert(kind === 'applescript' ? '请先输入 AppleScript。' : '请先输入 zsh 脚本。');
        return;
      }
      const endpoint = kind === 'applescript' ? '/api/agent/run-applescript' : '/api/agent/run-command';
      const title = kind === 'applescript' ? '控制台 AppleScript' : '控制台 zsh';
      const result = await api(endpoint, {
        method: 'POST',
        body: JSON.stringify({ title, script }),
      });
      alert('任务已加入队列：' + result.id);
      await refreshStatus();
    }
    async function cancelAgentJob(jobId) {
      await api('/api/agent/cancel', { method: 'POST', body: JSON.stringify({ jobId }) });
      await refreshStatus();
    }
    refreshStatus();
    setInterval(refreshStatus, 3000);
  </script>
</body>
</html>`
}

function parseBody(req, maxBytes = 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', (chunk) => {
      data += chunk
      if (data.length > maxBytes) {
        reject(new Error('请求体过大'))
        req.destroy()
      }
    })
    req.on('end', () => {
      if (!data) return resolve({})
      try {
        resolve(JSON.parse(data))
      } catch (error) {
        const fallback = parseLenientAgentPayload(data)
        if (fallback) return resolve(fallback)
        reject(error)
      }
    })
    req.on('error', reject)
  })
}

function parseLenientAgentPayload(data) {
  const agentId = data.match(/"agentId"\s*:\s*"([^"]+)"/)?.[1]
  const commandId = data.match(/"commandId"\s*:\s*"([^"]+)"/)?.[1]
  const exitCodeMatches = [...data.matchAll(/"exitCode"\s*:\s*(-?\d+)/g)]
  const exitCodeValue = exitCodeMatches.at(-1)?.[1]
  if (!agentId && !commandId) return null
  return {
    agentId: agentId || '',
    commandId: commandId || '',
    exitCode: exitCodeValue == null ? undefined : Number(exitCodeValue),
    logBase64: '',
  }
}

function stripInvalidJsonControls(data) {
  return String(data).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
}

function normalizeState() {
  let changed = false
  for (const job of state.jobs) {
    if (job.command?.startsWith('[agent]') && typeof job.cancelRequested !== 'boolean') {
      job.cancelRequested = false
      changed = true
    }
  }
  if (changed) saveState()
}

function decodeText(payload, name) {
  const encoded = payload[`${name}Base64`]
  if (typeof encoded === 'string' && encoded.length > 0) {
    return Buffer.from(encoded, 'base64').toString('utf8')
  }
  return payload[name] == null ? '' : String(payload[name])
}

function listFiles(dir, hrefPrefix) {
  if (!existsSync(dir)) return []
  return readdirSync(dir)
    .filter((name) => !name.startsWith('.'))
    .map((name) => {
      const filePath = path.join(dir, name)
      try {
        const stat = statSync(filePath)
        if (!stat.isFile()) return null
        return {
          name,
          size: stat.size,
          mtime: stat.mtime.toISOString(),
          href: `${hrefPrefix}/${encodeURIComponent(name)}`,
        }
      } catch {
        return null
      }
    })
    .filter(Boolean)
    .sort((a, b) => String(b.mtime).localeCompare(String(a.mtime)))
}

function artifacts() {
  return listFiles(artifactsDir, '/artifacts')
}

function screenshots() {
  return listFiles(screenshotsDir, '/screenshots')
}

function storeLog(payload, requestAddress) {
  const logText =
    typeof payload.log === 'string'
      ? payload.log
      : payload.log == null
        ? ''
        : JSON.stringify(payload.log, null, 2)
  const log = {
    source: String(payload.source || 'agent').trim(),
    username: String(payload.username || '').trim(),
    computerName: String(payload.computerName || '').trim(),
    exitCode: payload.exitCode ?? null,
    remoteAddress: requestAddress,
    receivedAt: new Date().toISOString(),
    log: logText,
    diagnostics: payload.diagnostics ?? null,
  }
  state.logs.unshift(log)
  state.logs = state.logs.slice(0, 30)
  saveState()
  return log
}

function upsertAgent(payload, requestAddress) {
  const agent = {
    id: String(payload.agentId || '').trim(),
    username: decodeText(payload, 'username').trim(),
    computerName: decodeText(payload, 'computerName').trim(),
    osVersion: decodeText(payload, 'osVersion').trim(),
    arch: decodeText(payload, 'arch').trim(),
    remoteAddress: requestAddress,
    baseUrl: String(payload.baseUrl || '').trim(),
    startedAt: String(payload.startedAt || new Date().toISOString()),
    lastSeenAt: new Date().toISOString(),
    queue: [],
  }
  if (!agent.id) throw new Error('缺少 agentId')
  const index = state.agents.findIndex((candidate) => candidate.id === agent.id)
  if (index >= 0) state.agents[index] = { ...state.agents[index], ...agent, queue: state.agents[index].queue || [] }
  else state.agents.unshift(agent)
  saveState()
  return state.agents.find((candidate) => candidate.id === agent.id)
}

function findAgent(agentId) {
  const agent = state.agents.find((candidate) => candidate.id === agentId)
  if (!agent) throw new Error(`未知 Agent：${agentId}`)
  if (!Array.isArray(agent.queue)) agent.queue = []
  return agent
}

function defaultAgent() {
  const agent = [...state.agents].sort((a, b) => String(b.lastSeenAt).localeCompare(String(a.lastSeenAt)))[0]
  if (!agent) throw new Error('没有已连接的 Agent')
  if (!Array.isArray(agent.queue)) agent.queue = []
  return agent
}

function agentBaseUrl(agent) {
  return agent.baseUrl || `http://127.0.0.1:${port}`
}

function touchAgent(agentId) {
  const agent = state.agents.find((candidate) => candidate.id === agentId)
  if (agent) agent.lastSeenAt = new Date().toISOString()
  return agent
}

function normalizeTimeoutMs(value, fallback = 30 * 60 * 1000) {
  const ms = Number(value)
  if (!Number.isFinite(ms) || ms < 1000) return fallback
  return Math.min(Math.round(ms), 24 * 60 * 60 * 1000)
}

function queueAgentCommand(agent, title, script, options = {}) {
  const id = `${Date.now()}-${Math.random().toString(16).slice(2)}`
  const job = {
    id,
    command: `[agent] ${title}`,
    status: 'queued',
    startedAt: new Date().toISOString(),
    finishedAt: null,
    exitCode: null,
    cancelRequested: false,
    log: '',
  }
  state.jobs.unshift(job)
  state.jobs = state.jobs.slice(0, 50)
  agent.queue.push({ id, title, script, timeoutMs: normalizeTimeoutMs(options.timeoutMs) })
  saveState()
  return job
}

function setAgentJobProgress(payload) {
  touchAgent(String(payload.agentId || ''))
  const job = state.jobs.find((candidate) => candidate.id === payload.commandId)
  if (!job) return null
  if (['success', 'failed', 'cancelled'].includes(job.status)) return job
  job.status = job.cancelRequested ? 'cancelling' : 'running'
  const log = decodeText(payload, 'log')
  if (log.length > 0) job.log = log
  if (job.log.length > 200000) job.log = job.log.slice(-200000)
  saveState()
  return job
}

function setAgentJobResult(payload) {
  touchAgent(String(payload.agentId || ''))
  const job = state.jobs.find((candidate) => candidate.id === payload.commandId)
  if (!job) return null
  const parsedExitCode = Number(payload.exitCode)
  const exitCode = Number.isFinite(parsedExitCode) ? parsedExitCode : 1
  job.status = job.cancelRequested ? 'cancelled' : exitCode === 0 ? 'success' : 'failed'
  job.exitCode = exitCode
  job.finishedAt = new Date().toISOString()
  job.log = decodeText(payload, 'log').slice(-200000)
  saveState()
  return job
}

function cancelAgentJob(jobId) {
  const job = state.jobs.find((candidate) => candidate.id === jobId)
  if (!job) throw new Error(`未知任务：${jobId}`)
  for (const agent of state.agents) {
    if (!Array.isArray(agent.queue)) continue
    agent.queue = agent.queue.filter((command) => command.id !== jobId)
  }
  job.cancelRequested = true
  if (job.status === 'queued') {
    job.status = 'cancelled'
    job.exitCode = 130
    job.finishedAt = new Date().toISOString()
  } else if (job.status === 'running') {
    job.status = 'cancelling'
  }
  saveState()
  return job
}

function agentTestScript() {
  return [
    'echo "hostname: $(hostname)"',
    'echo "user: $(whoami)"',
    'echo "pwd: $PWD"',
    'sw_vers',
    'echo "arch: $(uname -m)"',
    'echo "PATH: $PATH"',
  ].join('\n')
}

function agentPreflightScript() {
  return [
    'echo "== 系统 =="',
    'sw_vers',
    'echo "架构：$(uname -m)"',
    'echo "用户：$(whoami)@$(hostname)"',
    'echo "控制台用户：$(stat -f%Su /dev/console)"',
    'echo "工作目录：$PWD"',
    'echo',
    'echo "== 命令 =="',
    'for name in git curl ssh tmux osascript screencapture xcode-select xcodebuild xcrun security plutil python3 node npm brew swiftc; do',
    '  cmd_path=$(command -v "$name" 2>/dev/null || true)',
    '  if [ -n "$cmd_path" ]; then echo "$name => $cmd_path"; else echo "$name => 缺失"; fi',
    'done',
    'echo',
    'echo "== Xcode / 签名工具 =="',
    'echo "xcode-select: $(xcode-select -p 2>&1)"',
    'xcodebuild -version 2>&1 | head -3',
    'for tool in altool iTMSTransporter notarytool; do',
    '  found=$(xcrun --find "$tool" 2>/dev/null || true)',
    '  echo "xcrun $tool => ${found:-不可用}"',
    'done',
    'for app in "/Applications/Xcode.app" "/Applications/Xcode-beta.app" "/Applications/Transporter.app"; do',
    '  if [ -d "$app" ]; then echo "已安装：$app"; fi',
    'done',
    'echo',
    'echo "== 磁盘 =="',
    'df -h "$HOME" | tail -1',
    'echo',
    'echo "== 界面会话 =="',
    "console_user=$(who | awk '$2 == \"console\" { print $1; exit }')",
    'if [ -z "$console_user" ]; then console_user="$(stat -f%Su /dev/console)"; fi',
    'echo "GUI 控制台用户：${console_user:-未知}"',
    'if launchctl print "gui/$(id -u)" >/dev/null 2>&1; then echo "当前用户的 GUI 域 gui/$(id -u) 可用。"; else echo "警告：当前用户没有可用的 GUI 域，GUI 操作可能不可用。"; fi',
  ].join('\n')
}

function agentCaptureScreenshotScript(commandId, baseUrl) {
  const uploadPrefix = `${baseUrl}/api/agent/screenshot-upload?jobId=${encodeURIComponent(commandId)}&filename=`
  const uploadSuffix = tokenAuthRequired ? `&token=${encodeURIComponent(pairingToken)}` : ''
  return [
    'set -e',
    'dir="${TMPDIR:-/tmp}/macbridge-screenshots"',
    'mkdir -p "$dir"',
    'ts=$(date +%Y%m%d-%H%M%S)',
    'file="$dir/macbridge-screenshot-$ts.png"',
    '/usr/sbin/screencapture -x "$file" || { echo "screencapture 执行失败，请检查屏幕录制权限。" >&2; exit 1; }',
    'if [ ! -s "$file" ]; then echo "截图失败：未生成截图，请在远程 Mac 系统设置中为运行 Agent 的程序授予屏幕录制权限。" >&2; exit 1; fi',
    'size=$(stat -f%z "$file")',
    'echo "截图已生成：${file}（${size} 字节）"',
    'name=$(basename "$file")',
    `curl --fail --silent --show-error --request POST --connect-timeout 30 --max-time 300 --header 'Content-Type: image/png' --data-binary "@$file" ${shellQuote(uploadPrefix)}"$name"${shellQuote(uploadSuffix)}`,
    'echo',
    'echo "截图已上传。"',
  ].join('\n')
}

function agentAppleScriptJob(script) {
  let delimiter = 'MACBRIDGE_APPLESCRIPT_EOF'
  while (script.includes(delimiter)) delimiter += '_X'
  return [`/usr/bin/osascript - <<'${delimiter}'`, script, delimiter].join('\n')
}

function agentFetchArtifactScript(remotePath, baseUrl) {
  const uploadPrefix = `${baseUrl}/api/agent/artifact-upload?filename=`
  const uploadSuffix = tokenAuthRequired ? `&token=${encodeURIComponent(pairingToken)}` : ''
  return [
    'set -e',
    `src=${shellQuote(remotePath)}`,
    'if [ ! -f "$src" ]; then echo "找不到文件：$src" >&2; exit 1; fi',
    'name=$(basename "$src" | sed "s/[^A-Za-z0-9._-]/_/g")',
    '[ -n "$name" ] || name=artifact.bin',
    'size=$(stat -f%z "$src")',
    'echo "正在上传产物：${src}（${size} 字节）"',
    `curl --fail --silent --show-error --request POST --connect-timeout 30 --max-time 3600 --header 'Content-Type: application/octet-stream' --data-binary "@$src" ${shellQuote(uploadPrefix)}"$name"${shellQuote(uploadSuffix)}`,
    'echo',
    'echo "产物已上传到控制面。"',
  ].join('\n')
}

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || `localhost:${port}`}`)

    if (req.method === 'GET' && url.pathname === '/') {
      return handleBrowserPage(req, res, url, () => renderPage(req))
    }

    if (req.method === 'GET' && url.pathname === '/console') {
      return handleBrowserPage(req, res, url, renderConsolePage)
    }

    if (!isAuthorizedRequest(req, url)) {
      return send(res, 401, { error: '未授权。请先在浏览器中配对，或提供 MacBridge 内部 token。' })
    }

    if (req.method === 'GET' && url.pathname === '/run_agent.sh') {
      const base = requestBaseUrl(req)
      console.log(`正在向 ${normalizeRemoteAddress(req.socket.remoteAddress)} 提供 macOS Agent 脚本（${base}）`)
      return sendText(res, 200, agentScript(base, pairingToken), 'text/x-shellscript; charset=utf-8')
    }

    if (req.method === 'GET' && url.pathname === '/run_install_agent.sh') {
      const base = requestBaseUrl(req)
      console.log(`正在向 ${normalizeRemoteAddress(req.socket.remoteAddress)} 提供 LaunchAgent 安装脚本（${base}）`)
      return sendText(res, 200, installAgentScript(base, pairingToken), 'text/x-shellscript; charset=utf-8')
    }

    if (req.method === 'GET' && url.pathname === '/api/status') {
      return send(res, 200, {
        agents: state.agents,
        jobs: state.jobs,
        logs: state.logs,
        artifacts: artifacts(),
        screenshots: screenshots(),
        tunnel: { configured: Boolean(tunnelTarget), target: tunnelTarget || null },
      })
    }

    if (req.method === 'POST' && url.pathname === '/api/log') {
      const body = await parseBody(req, 4 * 1024 * 1024)
      const log = storeLog(body, normalizeRemoteAddress(req.socket.remoteAddress))
      console.log(`已收到 macOS 日志：${log.source}，退出码=${log.exitCode}`)
      return send(res, 200, { ok: true })
    }

    if (req.method === 'POST' && url.pathname === '/api/agent/register') {
      const body = await parseBody(req)
      const agent = upsertAgent(body, normalizeRemoteAddress(req.socket.remoteAddress))
      console.log(`Agent 已连接：${agent.id}（${agent.username}@${agent.computerName}）`)
      return send(res, 200, { ok: true })
    }

    if (req.method === 'GET' && url.pathname === '/api/agent/next') {
      const agent = findAgent(url.searchParams.get('agentId') || '')
      agent.lastSeenAt = new Date().toISOString()
      const command = agent.queue.shift() || null
      if (command) {
        const job = state.jobs.find((candidate) => candidate.id === command.id)
        if (job) job.status = 'running'
      }
      saveState()
      const format = String(url.searchParams.get('format') || '').toLowerCase()
      if (format === 'shell' || format === 'base64') {
        if (!command) return sendText(res, 200, '')
        const lines = [
          `JOB_ID=${command.id}`,
          `JOB_TITLE_B64=${Buffer.from(command.title || '', 'utf8').toString('base64')}`,
          `JOB_TIMEOUT_MS=${normalizeTimeoutMs(command.timeoutMs)}`,
          `JOB_SCRIPT_B64=${Buffer.from(command.script || '', 'utf8').toString('base64')}`,
        ]
        return sendText(res, 200, `${lines.join('\n')}\n`)
      }
      return send(res, 200, command || {})
    }

    if (req.method === 'POST' && url.pathname === '/api/agent/progress') {
      const body = await parseBody(req, 4 * 1024 * 1024)
      const job = setAgentJobProgress(body)
      return send(res, 200, { ok: true, cancel: Boolean(job?.cancelRequested) })
    }

    if (req.method === 'POST' && url.pathname === '/api/agent/result') {
      const body = await parseBody(req, 4 * 1024 * 1024)
      setAgentJobResult(body)
      return send(res, 200, { ok: true })
    }

    if (req.method === 'POST' && url.pathname === '/api/agent/cancel') {
      const body = await parseBody(req)
      const job = cancelAgentJob(String(body.jobId || ''))
      return send(res, 200, { ok: true, job })
    }

    if (req.method === 'POST' && url.pathname === '/api/agent/test') {
      const job = queueAgentCommand(defaultAgent(), '测试 Agent', agentTestScript(), { timeoutMs: 2 * 60 * 1000 })
      return send(res, 200, job)
    }

    if (req.method === 'POST' && url.pathname === '/api/agent/preflight') {
      const job = queueAgentCommand(defaultAgent(), '环境预检', agentPreflightScript(), { timeoutMs: 5 * 60 * 1000 })
      return send(res, 200, job)
    }

    if (req.method === 'POST' && url.pathname === '/api/agent/capture-screenshot') {
      const agent = defaultAgent()
      const job = queueAgentCommand(agent, '截取屏幕', '', { timeoutMs: 5 * 60 * 1000 })
      agent.queue[agent.queue.length - 1].script = agentCaptureScreenshotScript(job.id, agentBaseUrl(agent))
      saveState()
      return send(res, 200, job)
    }

    if (req.method === 'POST' && url.pathname === '/api/agent/run-command') {
      const body = await parseBody(req)
      const script = String(body.script || '').trim()
      if (!script) return send(res, 400, { error: '缺少脚本' })
      const title = String(body.title || '自定义 zsh').trim().slice(0, 80) || '自定义 zsh'
      const job = queueAgentCommand(defaultAgent(), title, script, { timeoutMs: body.timeoutMs })
      return send(res, 200, job)
    }

    if (req.method === 'POST' && url.pathname === '/api/agent/run-applescript') {
      const body = await parseBody(req)
      const script = String(body.script || '').trim()
      if (!script) return send(res, 400, { error: '缺少 AppleScript' })
      const title = String(body.title || 'AppleScript').trim().slice(0, 80) || 'AppleScript'
      const job = queueAgentCommand(defaultAgent(), title, agentAppleScriptJob(script), { timeoutMs: body.timeoutMs })
      return send(res, 200, job)
    }

    if (req.method === 'POST' && url.pathname === '/api/agent/fetch-artifact') {
      const body = await parseBody(req)
      const remotePath = String(body.path || '').trim()
      if (!remotePath) return send(res, 400, { error: '缺少远端路径' })
      const agent = defaultAgent()
      const job = queueAgentCommand(agent, `取回产物 ${path.basename(remotePath)}`, agentFetchArtifactScript(remotePath, agentBaseUrl(agent)), {
        timeoutMs: 2 * 60 * 60 * 1000,
      })
      return send(res, 200, job)
    }

    if (req.method === 'GET' && url.pathname.startsWith('/artifacts/')) {
      const filename = path.basename(decodeURIComponent(url.pathname.slice('/artifacts/'.length)))
      const filePath = path.join(artifactsDir, filename)
      if (!filename || !existsSync(filePath)) return send(res, 404, { error: '找不到产物' })
      const stat = statSync(filePath)
      if (!stat.isFile()) return send(res, 404, { error: '找不到产物' })
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': stat.size,
        'Content-Disposition': `attachment; filename="${headerValue(filename)}"`,
        'Cache-Control': 'no-store',
      })
      createReadStream(filePath).pipe(res)
      return
    }

    if (req.method === 'GET' && url.pathname.startsWith('/screenshots/')) {
      const filename = path.basename(decodeURIComponent(url.pathname.slice('/screenshots/'.length)))
      const filePath = path.join(screenshotsDir, filename)
      if (!filename || !existsSync(filePath)) return send(res, 404, { error: '找不到截图' })
      const stat = statSync(filePath)
      if (!stat.isFile()) return send(res, 404, { error: '找不到截图' })
      res.writeHead(200, {
        'Content-Type': 'image/png',
        'Content-Length': stat.size,
        'Cache-Control': 'no-store',
      })
      createReadStream(filePath).pipe(res)
      return
    }

    if (req.method === 'POST' && url.pathname === '/api/agent/screenshot-upload') {
      const filename = path.basename(url.searchParams.get('filename') || '')
      if (!filename) return send(res, 400, { error: '缺少文件名' })
      mkdirSync(screenshotsDir, { recursive: true })
      const outPath = path.join(screenshotsDir, filename)
      const writer = createWriteStream(outPath)
      req.pipe(writer)
      writer.on('finish', () => {
        console.log(`已收到 macOS 截图：${outPath}`)
        send(res, 200, { ok: true, path: outPath })
      })
      writer.on('error', (error) => send(res, 500, { error: error.message }))
      return
    }

    if (req.method === 'POST' && url.pathname === '/api/agent/artifact-upload') {
      const filename = path.basename(url.searchParams.get('filename') || '')
      if (!filename) return send(res, 400, { error: '缺少文件名' })
      mkdirSync(artifactsDir, { recursive: true })
      const outPath = path.join(artifactsDir, filename)
      const writer = createWriteStream(outPath)
      req.pipe(writer)
      writer.on('finish', () => {
        console.log(`已收到 macOS 产物：${outPath}`)
        send(res, 200, { ok: true, path: outPath })
      })
      writer.on('error', (error) => send(res, 500, { error: error.message }))
      return
    }

    return send(res, 404, { error: '找不到请求的资源' })
  } catch (error) {
    console.error(error)
    return send(res, 500, { error: error.message || String(error) })
  }
})

server.listen(port, host, () => {
  mkdirSync(artifactsDir, { recursive: true })
  console.log(`${productName} 服务已启动。`)
  console.log(`状态目录：${stateDir}`)
  console.log(`产物目录：${artifactsDir}`)
  console.log(`认证：${tokenAuthRequired ? '已启用 6 位配对码' : '已通过显式配置关闭'}`)
  if (tokenAuthRequired) console.log(`配对码：${pairingCode}`)
  if (tunnelTarget) console.log(`SSH 反向隧道：${tunnelTarget}`)
  console.log('')
  console.log('在控制电脑上打开控制台：')
  console.log(`  ${publicConsoleUrl()}`)
  console.log('')
  console.log('在远端 macOS 上打开以下配对地址：')
  if (publicBaseUrl) {
    console.log(`  ${addPairingCodeToUrl(`${publicBaseUrl}/`)}  （--public-url）`)
  }
  if (tunnelTarget) {
    console.log(`  ${addPairingCodeToUrl(`${publicUrl('127.0.0.1')}/`)}  （经 SSH 反向隧道 ${tunnelTarget}）`)
  } else if (!publicBaseUrl) {
    console.log(`  ${addPairingCodeToUrl(`${publicUrl('127.0.0.1')}/`)}  （本机）`)
    for (const address of lanAddresses()) {
      console.log(`  ${publicPairingUrl(address)}`)
    }
  }
  console.log('')
  if (!tunnelTarget) {
    console.log(`跨网络（例如 MacinCloud）：macbridge start --tunnel user@remote-host`)
  }
  console.log('控制 macOS 期间请保持此进程运行。')
})
