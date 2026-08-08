#!/usr/bin/env node
import { createServer } from 'node:http'
import { spawn, spawnSync } from 'node:child_process'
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

const productName = 'WinBridge AI'
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)))
const scriptsDir = path.join(root, 'scripts')

function defaultDataDir() {
  if (process.env.WINBRIDGE_DATA_DIR) return path.resolve(process.env.WINBRIDGE_DATA_DIR)
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'winbridge')
  }
  return path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'winbridge')
}

const stateDir = path.resolve(process.env.WINBRIDGE_STATE_DIR || path.join(defaultDataDir(), 'state'))
const artifactsDir = path.resolve(process.env.WINBRIDGE_ARTIFACTS_DIR || path.join(defaultDataDir(), 'artifacts'))
const screenshotsDir = path.join(stateDir, 'screenshots')
const statePath = path.join(stateDir, 'state.json')
const tokenPath = path.join(stateDir, 'pairing-token')
const port = normalizePort(process.env.WINBRIDGE_PORT)
const host = String(process.env.WINBRIDGE_HOST || '0.0.0.0').trim() || '0.0.0.0'
const keyPath = process.env.WINBRIDGE_SSH_KEY || path.join(stateDir, 'ssh', 'winbridge_windows_ed25519')
const publicKeyPath = `${keyPath}.pub`
const tokenAuthRequired = shouldRequireTokenAuth(process.env)
const sessionCookieName = 'winbridge_session'
const pairingAttemptLimit = 5
const pairingAttemptWindowMs = 60 * 1000
const failedPairingAttempts = new Map()

const state = loadState()
for (const key of ['devices', 'jobs', 'logs', 'agents', 'messages']) {
  if (!Array.isArray(state[key])) state[key] = []
}
normalizeState()

function loadState() {
  try {
    return JSON.parse(readFileSync(statePath, 'utf8'))
  } catch {
    return { devices: [], jobs: [], logs: [], agents: [], messages: [] }
  }
}

function normalizePort(value) {
  const parsed = Number(value || 47832)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error('WINBRIDGE_PORT 必须是 1 到 65535 之间的整数')
  }
  return parsed
}

function saveState() {
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`)
}

function ensureKey() {
  if (!existsSync(keyPath)) {
    mkdirSync(path.dirname(keyPath), { recursive: true })
    const result = spawnSync('ssh-keygen', ['-t', 'ed25519', '-f', keyPath, '-N', '', '-C', 'winbridge-windows-remote'], {
      stdio: 'inherit',
    })
    if (result.status !== 0) return ''
  }
  try {
    return readFileSync(publicKeyPath, 'utf8').trim()
  } catch {
    return ''
  }
}

const publicKey = ensureKey()
const pairingToken = tokenAuthRequired ? resolvePairingToken() : ''
const pairingCode = tokenAuthRequired ? resolvePairingCode() : ''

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
  const explicit = String(process.env.WINBRIDGE_PAIRING_TOKEN || '').trim()
  if (!explicit) return ensurePairingToken()
  mkdirSync(stateDir, { recursive: true })
  writeFileSync(tokenPath, `${explicit}\n`, { mode: 0o600 })
  return explicit
}

function resolvePairingCode() {
  const explicit = String(process.env.WINBRIDGE_PAIRING_CODE || '').trim()
  if (explicit) {
    if (!isSixDigitPairingCode(explicit)) throw new Error('WINBRIDGE_PAIRING_CODE 必须正好包含 6 位数字')
    return explicit
  }
  return formatPairingCode(randomInt(0, 1000000))
}

function lanAddresses() {
  const addresses = []
  for (const entries of Object.values(os.networkInterfaces())) {
    for (const entry of entries || []) {
      if (entry.family === 'IPv4' && !entry.internal) addresses.push(entry.address)
    }
  }
  return addresses
}

function defaultHostAddress(req) {
  const localAddress = normalizeRemoteAddress(req?.socket?.localAddress)
  if (localAddress && !localAddress.startsWith('127.')) return localAddress
  return lanAddresses()[0] || localAddress || '127.0.0.1'
}

function normalizeRemoteAddress(value) {
  if (!value) return null
  return String(value).replace(/^::ffff:/, '')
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

function authenticatedPath(pathname) {
  return addTokenToUrl(pathname)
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

function psSingleQuote(value) {
  return String(value).replaceAll("'", "''")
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
    headerToken: String(req.headers['x-winbridge-token'] || ''),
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

function bootstrapCommand(address = 'HOST_IP') {
  if (!publicKey) return 'SSH 初始化不可用，因为控制电脑上未安装 ssh-keygen。'
  return `Set-ExecutionPolicy -Scope Process Bypass -Force; irm '${psSingleQuote(addTokenToUrl(`${publicUrl(address)}/run_bootstrap.ps1`))}' | iex`
}

function installEnvCommand(address = 'HOST_IP') {
  return `Set-ExecutionPolicy -Scope Process Bypass -Force; irm '${psSingleQuote(addTokenToUrl(`${publicUrl(address)}/run_install_env.ps1`))}' | iex`
}

function agentCommand(address = 'HOST_IP') {
  return `$ErrorActionPreference='Stop'; try { Set-ExecutionPolicy -Scope Process Bypass -Force; $p=Join-Path $env:TEMP 'winbridge-agent.ps1'; Invoke-WebRequest '${psSingleQuote(addTokenToUrl(`${publicUrl(address)}/run_agent.ps1`))}' -UseBasicParsing -OutFile $p; & powershell.exe -NoProfile -ExecutionPolicy Bypass -File $p; if($LASTEXITCODE -ne 0){ throw "WinBridge AI Agent 退出，退出码为 $LASTEXITCODE" } } catch { Write-Host ''; Write-Host 'WinBridge AI Agent 运行失败：' -ForegroundColor Red; Write-Host $_.Exception.ToString(); Read-Host '按 Enter 关闭窗口' }`
}

function windowsAgentScript(address = 'HOST_IP') {
  const base = publicUrl(address)
  const authHashtable = tokenAuthRequired ? `@{'X-WinBridge-Token'='${psSingleQuote(pairingToken)}'}` : '@{}'
  return [
    "$ErrorActionPreference='Stop'",
    `$u='${psSingleQuote(base)}'`,
    `$headers=${authHashtable}`,
    "$agentId = \"$env:COMPUTERNAME-$env:USERNAME-\" + ([guid]::NewGuid().ToString('N'))",
    "$registerBody=@{agentId=$agentId;username=$env:USERNAME;computerName=$env:COMPUTERNAME;startedAt=(Get-Date).ToString('o');baseUrl=$u}|ConvertTo-Json -Depth 4",
    'Invoke-RestMethod -Method Post -Uri "$u/api/agent/register" -Headers $headers -ContentType "application/json" -Body $registerBody | Out-Null',
    "Write-Host \"WinBridge AI Agent 已连接：$agentId\" -ForegroundColor Green",
    "Write-Host '通过局域网控制这台电脑时，请保持此窗口打开。'",
    "function Invoke-AgentCommand($command) {",
    "  $exit=0",
    "  $stdout=''",
    "  $stderr=''",
    "  try {",
    "    $safeId=([string]$command.id) -replace '[^A-Za-z0-9_.-]','_'",
    "    $prefix=Join-Path $env:TEMP \"winbridge-agent-$safeId\"",
    "    $scriptPath=\"$prefix.ps1\"",
    "    $outPath=\"$prefix.out.log\"",
    "    $errPath=\"$prefix.err.log\"",
    "    Remove-Item $scriptPath,$outPath,$errPath -ErrorAction SilentlyContinue",
    "    $utf8Header = '$OutputEncoding = New-Object System.Text.UTF8Encoding($false)' + [Environment]::NewLine + '[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)' + [Environment]::NewLine",
    "    Set-Content -Path $scriptPath -Value ($utf8Header + [string]$command.script) -Encoding UTF8",
    "    $timeoutMs=600000",
    "    if($command.PSObject.Properties.Name -contains 'timeoutMs'){ $timeoutMs=[int]$command.timeoutMs }",
    "    if($timeoutMs -lt 1000){ $timeoutMs=600000 }",
    "    $proc=Start-Process powershell.exe -WindowStyle Hidden -ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File',$scriptPath) -RedirectStandardOutput $outPath -RedirectStandardError $errPath -PassThru",
    "    $cancelled=$false",
    "    $timedOut=$false",
    "    function Read-AgentLogSnapshot {",
    "      $parts=@()",
    "      if(Test-Path $outPath){ $parts += (Get-Content -Raw -Path $outPath -ErrorAction SilentlyContinue) }",
    "      if($stderr){ $parts += $stderr }",
    "      if(Test-Path $errPath){ $parts += (Get-Content -Raw -Path $errPath -ErrorAction SilentlyContinue) }",
    "      $snapshot=($parts -join [Environment]::NewLine).Trim()",
    "      if($snapshot -and $snapshot.Length -gt 200000){$snapshot=$snapshot.Substring($snapshot.Length-200000)}",
    "      return $snapshot",
    "    }",
    "    function Send-AgentProgress([string]$snapshot) {",
    "      $progressBody=@{agentId=$agentId;commandId=$command.id;log=$snapshot}|ConvertTo-Json -Depth 5",
    "      try {",
    "        $response=Invoke-RestMethod -Method Post -Uri \"$u/api/agent/progress\" -Headers $headers -ContentType 'application/json' -Body $progressBody",
    "        return (($null -ne $response) -and ($response.cancel -eq $true))",
    "      } catch {",
    "        return $false",
    "      }",
    "    }",
    "    $deadline=[DateTime]::UtcNow.AddMilliseconds($timeoutMs)",
    "    while(-not $proc.HasExited){",
    "      if([DateTime]::UtcNow -ge $deadline){",
    "        try { $proc.Kill() } catch { }",
    "        $exit=124",
    "        $timedOut=$true",
    "        $stderr=\"WinBridge AI 命令在 $([Math]::Round($timeoutMs / 1000)) 秒后超时。\"",
    "        break",
    "      }",
    "      Start-Sleep -Seconds 5",
    "      $snapshot=Read-AgentLogSnapshot",
    "      if(Send-AgentProgress $snapshot){",
    "        try { $proc.Kill() } catch { }",
    "        $exit=130",
    "        $cancelled=$true",
    "        $stderr='WinBridge AI 命令已取消。'",
    "        break",
    "      }",
    "    }",
    "    if($cancelled -or $timedOut){",
    "      try { $proc.WaitForExit(5000) | Out-Null } catch { }",
    "    }",
    "    if($proc.HasExited -and -not $cancelled -and -not $timedOut){",
    "      $exit=$proc.ExitCode",
    "    }",
    "    if(Test-Path $outPath){ $stdout=Get-Content -Raw -Path $outPath -ErrorAction SilentlyContinue }",
    "    if(Test-Path $errPath){ $stderr=($stderr + [Environment]::NewLine + (Get-Content -Raw -Path $errPath -ErrorAction SilentlyContinue)).Trim() }",
    "  } catch {",
    "    $stderr=$_.Exception.ToString()",
    "    $exit=1",
    "  }",
    "  $log=($stdout + [Environment]::NewLine + $stderr).Trim()",
    "  if($log -and $log.Length -gt 200000){$log=$log.Substring($log.Length-200000)}",
    "  if($log){Write-Host $log}",
    "  $body=@{agentId=$agentId;commandId=$command.id;exitCode=$exit;log=$log}|ConvertTo-Json -Depth 5",
    "  Invoke-RestMethod -Method Post -Uri \"$u/api/agent/result\" -Headers $headers -ContentType 'application/json' -Body $body | Out-Null",
    "}",
    "while($true){",
    "  try {",
    "    $next=Invoke-RestMethod -Method Get -Uri \"$u/api/agent/next?agentId=$agentId\" -Headers $headers",
    "    if($next -and $next.id){",
    "      Write-Host \"正在运行局域网任务：$($next.title)\" -ForegroundColor Cyan",
    "      Invoke-AgentCommand $next",
    "    }",
    "  } catch {",
    "    Write-Warning $_.Exception.Message",
    "  }",
    "  Start-Sleep -Seconds 2",
    "}",
  ].join('\n')
}

function windowsLogRunnerScript({ source, scriptName, args = [] }, address = 'HOST_IP') {
  const base = publicUrl(address)
  const psArgs = args.join(', ')
  const authHashtable = tokenAuthRequired ? `@{'X-WinBridge-Token'='${psSingleQuote(pairingToken)}'}` : '@{}'
  return [
    "$ErrorActionPreference='Continue'",
    `$u='${psSingleQuote(base)}'`,
    `$headers=${authHashtable}`,
    `$p=Join-Path $env:TEMP '${psSingleQuote(scriptName)}'`,
    `$l=Join-Path $env:TEMP '${psSingleQuote(scriptName.replace(/\.ps1$/i, '.log'))}'`,
    `Invoke-WebRequest "$u/scripts/${psSingleQuote(scriptName)}" -Headers $headers -OutFile $p`,
    'Remove-Item $l -ErrorAction SilentlyContinue',
    "function Quote-ProcessArg([string]$Value) { '\"' + ($Value -replace '\"', '\\\"') + '\"' }",
    "$exit=1",
    "$stdout=''",
    "$stderr=''",
    "$raw=''",
    "$diag=''",
    "$argValues = @('-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', $p)",
    `$argValues += @(${psArgs})`,
    "$psi = New-Object System.Diagnostics.ProcessStartInfo",
    "$psi.FileName = 'powershell.exe'",
    "$psi.Arguments = (($argValues | ForEach-Object { Quote-ProcessArg $_ }) -join ' ')",
    "$psi.UseShellExecute = $false",
    "$psi.RedirectStandardOutput = $true",
    "$psi.RedirectStandardError = $true",
    "try {",
    "  $proc = [System.Diagnostics.Process]::Start($psi)",
    "  $stdout = $proc.StandardOutput.ReadToEnd()",
    "  $stderr = $proc.StandardError.ReadToEnd()",
    "  $proc.WaitForExit()",
    "  $exit = $proc.ExitCode",
    "  $raw = ($stdout + [Environment]::NewLine + $stderr).Trim()",
    "} catch {",
    "  $diag = $_.Exception.ToString()",
    "  $raw = $diag",
    "  $exit = 1",
    "}",
    "$raw | Out-File -FilePath $l -Encoding UTF8",
    "if($raw){Write-Host $raw}",
    "if($raw -and $raw.Length -gt 200000){$raw=$raw.Substring($raw.Length-200000)}",
    "$diagnostics = @{ arguments = $psi.Arguments; stdoutLength = $stdout.Length; stderrLength = $stderr.Length; runnerError = $diag }",
    `$body=@{source='${psSingleQuote(source)}';username=$env:USERNAME;computerName=$env:COMPUTERNAME;exitCode=$exit;log=[string]$raw;diagnostics=$diagnostics}|ConvertTo-Json -Depth 6`,
    "$uploaded=$false",
    'try { Invoke-RestMethod -Method Post -Uri "$u/api/log" -Headers $headers -ContentType "application/json" -Body $body | Out-Null; $uploaded=$true } catch { Write-Warning "上传 WinBridge AI 日志失败：$($_.Exception.Message)" }',
    "Write-Host ''",
    "if($uploaded){Write-Host '日志已上传到 WinBridge AI。'}",
    "if($exit){Write-Host \"命令执行失败，退出码为 $exit。\" -ForegroundColor Red}else{Write-Host '命令执行成功。' -ForegroundColor Green}",
    "Read-Host '按 Enter 关闭窗口'",
  ].join('\n')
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
    log: stripInvalidJsonControls(data),
  }
}

function stripInvalidJsonControls(data) {
  return String(data).replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
}

function looksLikeAgentFailure(log) {
  return /Command ".+" not found|RuntimeException|exited with code [1-9]\d*|退出码为\s*[1-9]\d*|terminating error|Exception calling/i.test(
    String(log || ''),
  )
}

function normalizeState() {
  let changed = false
  for (const job of state.jobs) {
    if (job.command?.startsWith('[agent]') && typeof job.cancelRequested !== 'boolean') {
      job.cancelRequested = false
      changed = true
    }
    if (job.status === 'success' && looksLikeAgentFailure(job.log)) {
      job.status = 'failed'
      if (!job.exitCode) job.exitCode = 1
      changed = true
    }
  }
  if (changed) saveState()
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

function powershellScriptBody(value) {
  const text = Buffer.isBuffer(value) ? value.toString('utf8') : String(value)
  return `\uFEFF${text.replace(/^\uFEFF/, '')}`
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

function latestInstaller() {
  return artifacts().find((artifact) => /\.(exe|msi)$/i.test(artifact.name)) || null
}

function upsertDevice(device, requestAddress) {
  const addresses = Array.isArray(device.addresses) ? device.addresses.filter(Boolean) : []
  if (requestAddress && !addresses.includes(requestAddress)) addresses.unshift(requestAddress)
  const normalized = {
    username: String(device.username || '').trim(),
    computerName: String(device.computerName || '').trim(),
    port: Number(device.port || 22),
    addresses: [...new Set(addresses)],
    pairedAt: new Date().toISOString(),
  }
  if (!normalized.username || !normalized.computerName || normalized.addresses.length === 0) {
    throw new Error('缺少 username、computerName 或 addresses')
  }
  const index = state.devices.findIndex(
    (existing) => existing.username === normalized.username && existing.computerName === normalized.computerName,
  )
  if (index >= 0) state.devices[index] = normalized
  else state.devices.unshift(normalized)
  saveState()
  return normalized
}

function storeLog(payload, requestAddress) {
  const logText =
    typeof payload.log === 'string'
      ? payload.log
      : payload.log == null
        ? ''
        : JSON.stringify(payload.log, null, 2)
  const log = {
    source: String(payload.source || 'windows').trim(),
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

function normalizeMessageDirection(value) {
  return String(value || '').trim().toLowerCase() === 'mac' ? 'mac' : 'windows'
}

function storeMessage(payload, requestAddress) {
  const text = String(payload.text || '').trim()
  if (!text) throw new Error('缺少消息内容')
  const message = {
    id: `${Date.now()}-${Math.random().toString(16).slice(2)}`,
    direction: normalizeMessageDirection(payload.direction),
    agentId: String(payload.agentId || '').trim(),
    author: String(payload.author || '').trim(),
    remoteAddress: requestAddress,
    createdAt: new Date().toISOString(),
    text: text.slice(0, 8000),
  }
  state.messages.unshift(message)
  state.messages = state.messages.slice(0, 80)
  saveState()
  return message
}

function upsertAgent(payload, requestAddress) {
  const agent = {
    id: String(payload.agentId || '').trim(),
    username: String(payload.username || '').trim(),
    computerName: String(payload.computerName || '').trim(),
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
  if (!agent) throw new Error('没有已连接的局域网 Agent')
  if (!Array.isArray(agent.queue)) agent.queue = []
  return agent
}

function agentBaseUrl(agent) {
  return agent.baseUrl || publicUrl(lanAddresses()[0] || '127.0.0.1')
}

function touchAgent(agentId) {
  const agent = state.agents.find((candidate) => candidate.id === agentId)
  if (agent) agent.lastSeenAt = new Date().toISOString()
  return agent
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
  state.jobs = state.jobs.slice(0, 20)
  agent.queue.push({ id, title, script, timeoutMs: options.timeoutMs || 600000 })
  saveState()
  return job
}

function setAgentJobProgress(payload) {
  touchAgent(String(payload.agentId || ''))
  const job = state.jobs.find((candidate) => candidate.id === payload.commandId)
  if (!job) return null
  if (['success', 'failed', 'cancelled'].includes(job.status)) return job
  job.status = job.cancelRequested ? 'cancelling' : 'running'
  if (typeof payload.log === 'string' && payload.log.length > 0) job.log = payload.log
  if (job.log.length > 200000) job.log = job.log.slice(-200000)
  saveState()
  return job
}

function setAgentJobResult(payload) {
  touchAgent(String(payload.agentId || ''))
  const job = state.jobs.find((candidate) => candidate.id === payload.commandId)
  if (!job) return null
  const exitCode = Number(payload.exitCode)
  const log = String(payload.log || '')
  const inferredFailure = looksLikeAgentFailure(log)
  const normalizedExitCode = Number.isFinite(exitCode) ? exitCode : 1
  const effectiveExitCode = normalizedExitCode === 0 && inferredFailure ? 1 : normalizedExitCode
  job.status = job.cancelRequested ? 'cancelled' : effectiveExitCode === 0 ? 'success' : 'failed'
  job.exitCode = effectiveExitCode
  job.finishedAt = new Date().toISOString()
  job.log = log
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

function pickDevice(body = {}) {
  const device = state.devices[Number(body.deviceIndex || 0)]
  if (!device) throw new Error('没有可用的已配对 SSH 设备')
  const address = String(body.address || device.addresses[0] || '').trim()
  if (!address) throw new Error('已配对设备没有可用地址')
  return { device, address }
}

function runCommand(command, args) {
  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd: root,
      env: { ...process.env, WINBRIDGE_SSH_KEY: keyPath },
    })
    let output = ''
    child.stdout.on('data', (chunk) => {
      output += chunk
    })
    child.stderr.on('data', (chunk) => {
      output += chunk
    })
    child.on('close', (code) => resolve({ code, output }))
  })
}

function agentTestScript() {
  return ['hostname', 'whoami', '$PSVersionTable.PSVersion.ToString()', 'Get-Location'].join('\n')
}

function agentPreflightScript() {
  return [
    '$commands = "winget", "git", "ssh", "ssh-keygen", "node", "corepack", "pnpm", "python", "py", "rustup", "cargo"',
    'foreach($name in $commands){',
    '  $cmd = Get-Command $name -ErrorAction SilentlyContinue',
    '  if($cmd){ Write-Host "$name => $($cmd.Source)" } else { Write-Host "$name => 缺失" }',
    '}',
    'Write-Host ""',
    'Write-Host "PATH 环境变量："',
    '$env:PATH -split ";" | ForEach-Object { Write-Host "  $_" }',
  ].join('\n')
}

function agentInstallEnvScript(baseUrl) {
  return [
    "$ErrorActionPreference='Stop'",
    `$u='${psSingleQuote(baseUrl)}'`,
    "$p=Join-Path $env:TEMP 'winbridge-install_windows_build_env.ps1'",
    'Invoke-WebRequest "$u/scripts/install_windows_build_env.ps1" -Headers $headers -OutFile $p',
    '& powershell -NoProfile -ExecutionPolicy Bypass -File $p',
  ].join('\n')
}

function agentInstallArtifactScript(baseUrl, artifact) {
  if (!artifact) throw new Error('没有可用的安装构建产物')
  return [
    "$ErrorActionPreference='Stop'",
    `$installerUrl='${psSingleQuote(`${baseUrl}${authenticatedPath(artifact.href)}`)}'`,
    `$installerName='${psSingleQuote(artifact.name)}'`,
    "$downloadDir=Join-Path $env:TEMP 'WinBridgeInstaller'",
    "$installer=Join-Path $downloadDir $installerName",
    "New-Item -ItemType Directory -Force -Path $downloadDir | Out-Null",
    "Write-Host \"正在下载构建产物：$installerUrl\"",
    "Invoke-WebRequest -UseBasicParsing -Uri $installerUrl -OutFile $installer",
    "Write-Host (\"构建产物已下载：{0}（{1:n0} 字节）\" -f $installer, (Get-Item $installer).Length)",
    "try { Unblock-File -Path $installer -ErrorAction SilentlyContinue } catch { }",
    "if($installerName -match '\\.msi$'){",
    "  Write-Host '正在静默安装 MSI……'",
    "  $proc=Start-Process msiexec.exe -ArgumentList @('/i', $installer, '/qn', '/norestart') -Wait -PassThru",
    "} else {",
    "  Write-Host '正在使用 /S 参数运行安装程序……'",
    "  $proc=Start-Process -FilePath $installer -ArgumentList @('/S') -Wait -PassThru",
    "}",
    "if($proc.ExitCode -ne 0){ throw \"Installer exited with code $($proc.ExitCode)\" }",
    "Write-Host '构建产物安装成功。'",
  ].join('\n')
}

function agentCaptureScreenshotScript(commandId, baseUrl) {
  const uploadPath = authenticatedPath(`/api/agent/screenshot-upload?jobId=${encodeURIComponent(commandId)}&filename=$name`)
  return [
    "$ErrorActionPreference='Stop'",
    `$u='${psSingleQuote(baseUrl)}'`,
    `$jobId='${psSingleQuote(commandId)}'`,
    "$dir=Join-Path $env:TEMP 'WinBridgeScreenshots'",
    "New-Item -ItemType Directory -Force -Path $dir | Out-Null",
    "$timestamp=Get-Date -Format 'yyyyMMdd-HHmmss'",
    "$file=Join-Path $dir (\"winbridge-screenshot-$timestamp.png\")",
    "Add-Type -AssemblyName System.Windows.Forms",
    "Add-Type -AssemblyName System.Drawing",
    "$win32=@'",
    "using System;",
    "using System.Runtime.InteropServices;",
    "public static class WinBridgeCaptureWin32 {",
    "  [DllImport(\"user32.dll\")] public static extern bool ShowWindowAsync(IntPtr hWnd, int nCmdShow);",
    "}",
    "'@",
    "try { Add-Type -TypeDefinition $win32 -ErrorAction SilentlyContinue } catch { }",
    "$currentPid=$PID",
    "$hidden=0",
    "$windowNamePattern='(?i)(WinBridge AI agent|Windows PowerShell|PowerShell|Command Prompt|Debuggable Package|cmd\\.exe|powershell\\.exe)'",
    "Get-Process | Where-Object {",
    "  $_.Id -ne $currentPid -and $_.MainWindowHandle -ne 0 -and (",
    "    $_.ProcessName -match '^(powershell|pwsh|WindowsTerminal|cmd|OpenConsole)$' -or",
    "    $_.MainWindowTitle -match $windowNamePattern",
    "  )",
    "} | ForEach-Object {",
    "  try { if([WinBridgeCaptureWin32]::ShowWindowAsync($_.MainWindowHandle, 6)){ $script:hidden++ } } catch { }",
    "}",
    "if($hidden -gt 0){ Write-Host \"截图前已最小化 $hidden 个终端窗口。\"; Start-Sleep -Milliseconds 600 }",
    "$bounds=[System.Windows.Forms.SystemInformation]::VirtualScreen",
    "$bitmap=New-Object System.Drawing.Bitmap $bounds.Width, $bounds.Height",
    "$graphics=[System.Drawing.Graphics]::FromImage($bitmap)",
    "try {",
    "  $graphics.CopyFromScreen($bounds.Left, $bounds.Top, 0, 0, $bounds.Size)",
    "  $bitmap.Save($file, [System.Drawing.Imaging.ImageFormat]::Png)",
    "} finally {",
    "  $graphics.Dispose()",
    "  $bitmap.Dispose()",
    "}",
    "Write-Host (\"截图已生成：{0}（{1:n0} 字节）\" -f $file, (Get-Item $file).Length)",
    "$name=[Uri]::EscapeDataString((Split-Path -Leaf $file))",
    `$uri="$u${psSingleQuote(uploadPath)}"`,
    "if(Get-Command curl.exe -ErrorAction SilentlyContinue){",
    "  & curl.exe --fail --silent --show-error --request POST --connect-timeout 30 --max-time 300 --header 'Content-Type: image/png' --data-binary \"@$file\" $uri | Out-Null",
    "  if($LASTEXITCODE -ne 0){ throw \"curl.exe 上传截图失败，退出码为 $LASTEXITCODE\" }",
    "} else {",
    "  Invoke-WebRequest -TimeoutSec 300 -Method Post -Uri $uri -InFile $file -ContentType 'image/png' | Out-Null",
    "}",
    "Write-Host '截图已上传。'",
  ].join('\n')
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
  const hostAddress = defaultHostAddress(req)
  const urls = lanAddresses().map((address) => publicPairingUrl(address))
  const bootstrap = bootstrapCommand(hostAddress)
  const install = installEnvCommand(hostAddress)
  const agent = agentCommand(hostAddress)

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
      --accent: #0f9f77;
      font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
    }
    * { box-sizing: border-box; }
    body { margin: 0; background: var(--bg); color: var(--text); }
    main { max-width: 1120px; margin: 0 auto; padding: 28px 20px 56px; }
    section, details { background: var(--surface); border: 1px solid var(--line); border-radius: 8px; padding: 18px; margin-top: 16px; }
    h1 { margin: 0 0 10px; font-size: clamp(32px, 6vw, 58px); line-height: 0.96; max-width: 760px; }
    h2 { margin: 0 0 12px; font-size: 20px; }
    h3 { margin: 0 0 8px; font-size: 16px; }
    p { line-height: 1.55; }
    a { color: #1769e0; }
    code, pre, textarea { font-family: ui-monospace, SFMono-Regular, Consolas, "Liberation Mono", monospace; }
    pre { white-space: pre-wrap; overflow-wrap: anywhere; background: #10141c; color: #edf3ff; border-radius: 8px; padding: 14px; }
    textarea { width: 100%; border: 1px solid #b7c1d1; border-radius: 8px; padding: 10px; background: transparent; color: inherit; }
    textarea.command-box { min-height: 148px; margin-top: 14px; background: #10141c; color: #edf3ff; border-color: #10141c; resize: vertical; }
    button { border: 1px solid #b7c1d1; background: var(--surface); color: var(--text); border-radius: 6px; padding: 9px 12px; cursor: pointer; margin: 0 8px 8px 0; font: inherit; }
    button.primary { border-color: var(--primary); background: var(--primary); color: var(--primary-text); font-weight: 800; }
    button.copy-main { min-height: 56px; padding: 0 22px; font-size: 17px; }
    summary { cursor: pointer; font-weight: 800; }
    details > div { margin-top: 14px; }
    .muted { color: var(--muted); }
    .eyebrow { margin: 0 0 12px; color: var(--accent); font-size: 13px; font-weight: 800; letter-spacing: 0.08em; text-transform: uppercase; }
    .hero { background: linear-gradient(135deg, #ffffff, #eef5ff); padding: 28px; }
    .agent-primary { border-color: rgba(23, 105, 224, 0.45); box-shadow: 0 18px 60px rgba(23, 105, 224, 0.12); }
    .agent-header { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 18px; align-items: end; }
    .step-label { display: inline-flex; align-items: center; min-height: 28px; padding: 0 10px; border-radius: 999px; background: #e6f7f2; color: #08775b; font-weight: 900; font-size: 13px; }
    .step-label + h2 { margin-top: 12px; }
    .copy-row { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; margin-top: 14px; }
    .copy-status { min-height: 24px; color: var(--accent); font-weight: 700; }
    .steps { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 1px; margin-top: 16px; border: 1px solid var(--line); background: var(--line); }
    .steps article { min-width: 0; padding: 14px; background: var(--surface); }
    .steps span { color: var(--primary); font-weight: 900; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; }
    .item { border: 1px solid #e0e5ee; border-radius: 8px; padding: 12px; margin-top: 10px; }
    .log { max-height: 420px; overflow: auto; }
    img.shot { max-width: 100%; height: auto; border: 1px solid #d8dde6; border-radius: 6px; }
    .secondary-actions { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 16px; }
    @media (prefers-color-scheme: dark) {
      :root {
        --bg: #101318;
        --surface: #181c24;
        --surface-2: #202735;
        --text: #ecf0f7;
        --muted: #a7b1c2;
        --line: #303744;
        --primary: #7ab0ff;
        --primary-text: #07101f;
        --accent: #8ee6c8;
      }
      .hero { background: linear-gradient(135deg, #171d27, #111827); }
      .step-label { background: rgba(142, 230, 200, 0.14); color: var(--accent); }
      button { background: #202632; border-color: #4a5568; }
      .item { border-color: #303744; }
    }
    @media (max-width: 760px) {
      main { padding: 18px 12px 44px; }
      .hero { padding: 20px; }
      .agent-header, .steps { grid-template-columns: 1fr; }
      button.copy-main { width: 100%; justify-content: center; }
    }
  </style>
</head>
<body>
  <main>
    <section class="hero">
      <p class="eyebrow">Windows 配对页面</p>
      <h1>启动 Windows 局域网 Agent。</h1>
      <p class="muted">在这台 Windows 电脑上运行生成的 PowerShell 命令，并保持 PowerShell 窗口打开，让 Mac 侧 AI 可以操作 Windows。</p>
    </section>

    <section class="agent-primary">
      <div class="agent-header">
        <div>
          <span class="step-label">第 1 步</span>
          <h2>复制并运行 Agent 命令</h2>
          <p class="muted">点击按钮复制命令，粘贴到 Windows PowerShell 后按 Enter。</p>
        </div>
        <button class="primary copy-main" onclick="copyText('agent', this)">复制 Agent 命令</button>
      </div>
      <textarea id="agent" class="command-box" readonly spellcheck="false" aria-label="Windows 局域网 Agent 命令">${htmlEscape(agent)}</textarea>
      <div class="copy-row">
        <button onclick="copyText('agent', this)">再次复制</button>
        <span id="agent-copy-status" class="copy-status" aria-live="polite"></span>
      </div>
      <div class="steps">
        <article><span>01</span><h3>复制</h3><p class="muted">使用上方的主按钮。</p></article>
        <article><span>02</span><h3>粘贴到 PowerShell</h3><p class="muted">在这台 Windows 电脑上运行。</p></article>
        <article><span>03</span><h3>保持窗口打开</h3><p class="muted">Agent 保持连接时，Mac 就可以操作 Windows。</p></article>
      </div>
    </section>

    <section>
      <h2>连接状态</h2>
      <div id="agents" class="muted">加载中……</div>
      <p>
        <button onclick="refreshStatus()">刷新</button>
        <button onclick="testAgent()">测试 Agent</button>
        <button onclick="captureScreenshot()">截取屏幕</button>
      </p>
    </section>

    <section>
      <h2>向 Mac 发送消息</h2>
      <p class="muted">需要告诉 Mac 侧操作者 Windows 上发生了什么时，可以在这里发送消息。</p>
      <textarea id="windowsMessage" rows="4" placeholder="例如：Agent 正在运行，但 PowerShell 请求权限。"></textarea>
      <p>
        <button class="primary" onclick="sendWindowsMessage()">发送消息</button>
      </p>
      <div id="messages" class="muted">加载中……</div>
    </section>

    <section>
      <h2>Mac 配对地址</h2>
      <p class="muted">你已经在这个页面中。下面的地址仅用于从其他 Windows 浏览器确认连接地址。</p>
      <div class="grid">${urls.map((url) => `<pre>${htmlEscape(url)}</pre>`).join('')}</div>
    </section>

    <details>
      <summary>可选配置命令</summary>
      <div class="secondary-actions">
        <div>
          <h3>可选：SSH 初始化</h3>
          <textarea id="bootstrap" class="command-box" readonly spellcheck="false" aria-label="可选 SSH 初始化命令">${htmlEscape(bootstrap)}</textarea>
          <button onclick="copyText('bootstrap', this)">复制 SSH 初始化命令</button>
        </div>
        <div>
          <h3>可选：构建环境</h3>
          <textarea id="install" class="command-box" readonly spellcheck="false" aria-label="可选构建环境命令">${htmlEscape(install)}</textarea>
          <button onclick="copyText('install', this)">复制安装命令</button>
        </div>
      </div>
    </details>

    <section>
      <h2>在 Windows 上运行 PowerShell</h2>
      <textarea id="customScript" rows="8" placeholder="输入要在已连接 Windows Agent 上运行的 PowerShell 脚本"></textarea>
      <p>
        <button class="primary" onclick="runPowerShell()">运行 PowerShell</button>
        <button onclick="preflightAgent()">环境预检</button>
        <button onclick="installEnvViaAgent()">安装构建环境</button>
        <button class="primary" onclick="installLatestArtifact()">安装最新构建产物</button>
      </p>
    </section>

    <section>
      <h2>构建产物</h2>
      <div id="artifacts" class="muted">加载中……</div>
    </section>

    <section>
      <h2>截图</h2>
      <div id="screenshots" class="muted">加载中……</div>
    </section>

    <section>
      <h2>SSH 设备</h2>
      <div id="devices" class="muted">加载中……</div>
      <p>
        <button onclick="testSsh()">测试 SSH</button>
      </p>
    </section>

    <section>
      <h2>已上传日志</h2>
      <textarea id="manualLog" rows="7" placeholder="在这里粘贴 Windows 控制台输出"></textarea>
      <p><button onclick="uploadManualLog()">上传手动日志</button></p>
      <div id="logs" class="muted">加载中……</div>
    </section>

    <section>
      <h2>任务</h2>
      <div id="jobs" class="muted">加载中……</div>
    </section>
  </main>
  <script>
    ${browserLocaleHelpers()}
    function showCopyStatus(id, message) {
      const status = document.getElementById(id + '-copy-status');
      if (!status) return;
      status.textContent = message;
      window.clearTimeout(status._timer);
      status._timer = window.setTimeout(() => {
        status.textContent = '';
      }, 2400);
    }
    function commandText(id) {
      const element = document.getElementById(id);
      return element.value !== undefined ? element.value : element.textContent;
    }
    function selectCommand(id) {
      const element = document.getElementById(id);
      if (!element) return;
      if (typeof element.focus === 'function') element.focus();
      if (typeof element.select === 'function') {
        element.select();
        return;
      }
      const range = document.createRange();
      range.selectNodeContents(element);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    }
    function setButtonCopied(button) {
      const original = button ? button.textContent : '';
      if (!button) return;
      button.textContent = '已复制';
      window.setTimeout(() => {
        button.textContent = original;
      }, 1400);
    }
    async function copyText(id, button) {
      const text = commandText(id);
      try {
        let copied = false;
        if (navigator.clipboard && window.isSecureContext) {
          await navigator.clipboard.writeText(text);
          copied = true;
        } else {
          const textarea = document.createElement('textarea');
          textarea.value = text;
          textarea.setAttribute('readonly', '');
          textarea.style.position = 'fixed';
          textarea.style.top = '-1000px';
          document.body.appendChild(textarea);
          textarea.select();
          copied = document.execCommand('copy');
          textarea.remove();
        }
        if (!copied) {
          selectCommand(id);
          showCopyStatus(id, '浏览器阻止了自动复制，请按 Ctrl+C 复制已选中的命令。');
          return;
        }
        setButtonCopied(button);
        showCopyStatus(id, '已复制，请粘贴到 Windows PowerShell 后按 Enter。');
      } catch (error) {
        selectCommand(id);
        showCopyStatus(id, '浏览器阻止了自动复制，请按 Ctrl+C 复制已选中的命令。');
      }
    }
    async function api(path, options = {}) {
      const headers = { 'Content-Type': 'application/json', ...(options.headers || {}) };
      const response = await fetch(path, {
        ...options,
        headers,
      });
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
      const artifacts = document.getElementById('artifacts');
      if (!status.artifacts.length) {
        artifacts.textContent = '暂无构建产物，请将安装包放入构建产物目录。';
      } else {
        artifacts.innerHTML = status.artifacts.map((artifact) => '<div class="item"><strong>' +
          escapeHtml(artifact.name) + '</strong><br><span class="muted">' + formatBytes(artifact.size) +
          ' - ' + escapeHtml(artifact.mtime) + '</span><p><a href="' +
          escapeHtml(artifact.href) + '">下载</a></p></div>').join('');
      }

      const screenshots = document.getElementById('screenshots');
      if (!status.screenshots.length) {
        screenshots.textContent = '暂无截图。';
      } else {
        screenshots.innerHTML = status.screenshots.slice(0, 8).map((shot) => '<div class="item"><strong>' +
          escapeHtml(shot.name) + '</strong><br><span class="muted">' + formatBytes(shot.size) +
          ' - ' + escapeHtml(shot.mtime) + '</span><p><a href="' + escapeHtml(shot.href) +
          '" target="_blank">打开</a></p><img class="shot" alt="Windows 截图" src="' +
          escapeHtml(shot.href) + '" /></div>').join('');
      }

      const devices = document.getElementById('devices');
      if (!status.devices.length) {
        devices.textContent = '暂无已配对的 SSH 设备。';
      } else {
        devices.innerHTML = status.devices.map((device) => '<div class="item"><strong>' +
          escapeHtml(device.username) + '@' + escapeHtml(device.computerName) + '</strong><br>地址：' +
          escapeHtml(device.addresses.join(', ')) + '<br>端口：' + escapeHtml(device.port) +
          '<br>配对时间：' + escapeHtml(device.pairedAt) + '</div>').join('');
      }

      const agents = document.getElementById('agents');
      if (!status.agents.length) {
        agents.textContent = '暂无已连接的局域网 Agent。';
      } else {
        agents.innerHTML = status.agents.map((agent) => '<div class="item"><strong>' +
          escapeHtml(agent.username || '') + '@' + escapeHtml(agent.computerName || '') +
          '</strong><br>ID: ' + escapeHtml(agent.id) +
          '<br>地址：' + escapeHtml(agent.remoteAddress || '') +
          '<br>基础地址：' + escapeHtml(agent.baseUrl || '') +
          '<br>最近在线：' + escapeHtml(agent.lastSeenAt || '') +
          '<br>排队任务：' + escapeHtml((agent.queue || []).length) + '</div>').join('');
      }

      const messages = document.getElementById('messages');
      if (messages) {
        if (!status.messages.length) {
          messages.textContent = '暂无消息。';
        } else {
          messages.innerHTML = status.messages.slice(0, 10).map((message) => '<div class="item"><strong>' +
            escapeHtml(message.direction === 'mac' ? 'Mac' : 'Windows') + '</strong> ' +
            escapeHtml(message.author || message.agentId || '') +
            '<br><span class="muted">' + escapeHtml(message.createdAt || '') +
            (message.remoteAddress ? '，来源：' + escapeHtml(message.remoteAddress) : '') +
            '</span><p>' + escapeHtml(message.text || '') + '</p></div>').join('');
        }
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

      const jobs = document.getElementById('jobs');
      if (!status.jobs.length) {
        jobs.textContent = '暂无任务。';
      } else {
        jobs.innerHTML = status.jobs.map((job) => '<div class="item"><strong>' + escapeHtml(jobStatusLabel(job.status)) +
          '</strong> ' + escapeHtml(job.command) + '<br><span class="muted">' + escapeHtml(job.startedAt) +
          (job.finishedAt ? ' - ' + escapeHtml(job.finishedAt) : '') + '</span>' +
          (isCancellableAgentJob(job) ? '<p><button onclick="cancelAgentJob(\\'' + escapeHtml(job.id) + '\\')">取消 Agent 任务</button></p>' : '') +
          '<pre class="log">' + escapeHtml(job.log || '') + '</pre></div>').join('');
      }
    }
    async function refreshStatus() {
      renderStatus(await api('/api/status'));
    }
    async function testSsh() {
      const result = await api('/api/test-ssh', { method: 'POST', body: '{}' });
      alert(result.output || ('退出码：' + result.code));
      await refreshStatus();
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
    async function installEnvViaAgent() {
      const result = await api('/api/agent/install-env', { method: 'POST', body: '{}' });
      alert('构建环境安装任务已加入队列：' + result.id);
      await refreshStatus();
    }
    async function captureScreenshot() {
      const result = await api('/api/agent/capture-screenshot', { method: 'POST', body: '{}' });
      alert('截图任务已加入队列：' + result.id);
      await refreshStatus();
    }
    async function installLatestArtifact() {
      const result = await api('/api/agent/install-artifact', { method: 'POST', body: '{}' });
      alert('构建产物安装任务已加入队列：' + result.id);
      await refreshStatus();
    }
    async function runPowerShell() {
      const textarea = document.getElementById('customScript');
      const script = textarea.value.trim();
      if (!script) {
        alert('请先输入 PowerShell 脚本。');
        return;
      }
      const result = await api('/api/agent/run-powershell', {
        method: 'POST',
        body: JSON.stringify({ title: '自定义 PowerShell', script }),
      });
      alert('PowerShell 任务已加入队列：' + result.id);
      await refreshStatus();
    }
    async function sendWindowsMessage() {
      const textarea = document.getElementById('windowsMessage');
      const text = textarea.value.trim();
      if (!text) {
        alert('请先输入消息。');
        return;
      }
      await api('/api/message', {
        method: 'POST',
        body: JSON.stringify({ direction: 'windows', text }),
      });
      textarea.value = '';
      await refreshStatus();
    }
    async function cancelAgentJob(jobId) {
      await api('/api/agent/cancel', { method: 'POST', body: JSON.stringify({ jobId }) });
      await refreshStatus();
    }
    async function uploadManualLog() {
      const textarea = document.getElementById('manualLog');
      const log = textarea.value.trim();
      if (!log) {
        alert('请先粘贴日志输出。');
        return;
      }
      await api('/api/log', {
        method: 'POST',
        body: JSON.stringify({ source: 'manual', username: '', computerName: '', exitCode: null, log }),
      });
      textarea.value = '';
      await refreshStatus();
    }
    refreshStatus();
    setInterval(refreshStatus, 3000);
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
      --warn: #f7cf6a;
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
    button { border: 1px solid var(--line); background: var(--surface-2); color: var(--text); border-radius: 6px; padding: 9px 12px; cursor: pointer; margin: 0 8px 8px 0; font: inherit; }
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
        <h1>操作已连接的 Windows。</h1>
      </div>
      <div class="pairing-code">
        <span class="muted">Windows 配对码</span>
        <strong>${htmlEscape(pairingCode || '无需配对')}</strong>
        <a href="/">打开配对页面</a>
      </div>
    </header>

    <div class="metrics">
      <div class="metric"><span class="muted">Agent</span><strong id="metricAgents">0</strong></div>
      <div class="metric"><span class="muted">任务</span><strong id="metricJobs">0</strong></div>
      <div class="metric"><span class="muted">截图</span><strong id="metricScreenshots">0</strong></div>
      <div class="metric"><span class="muted">消息</span><strong id="metricMessages">0</strong></div>
    </div>

    <div class="console-grid">
      <div class="stack">
        <section>
          <h2>局域网 Agent</h2>
          <div id="agents" class="muted">加载中……</div>
          <p>
            <button onclick="refreshStatus()">刷新</button>
            <button onclick="testAgent()">测试 Agent</button>
            <button class="primary" onclick="captureScreenshot()">截取屏幕</button>
          </p>
        </section>

        <section>
          <h2>向 Windows 发送消息</h2>
          <textarea id="macMessage" placeholder="输入要显示在共享消息流中的内容。"></textarea>
          <p><button class="primary" onclick="sendMacMessage()">发送消息</button></p>
        </section>

        <section>
          <h2>运行 PowerShell</h2>
          <textarea id="customScript" placeholder="输入要在已连接 Windows Agent 上运行的 PowerShell 脚本"></textarea>
          <p>
            <button class="primary" onclick="runPowerShell()">运行 PowerShell</button>
            <button onclick="preflightAgent()">环境预检</button>
            <button onclick="installEnvViaAgent()">安装构建环境</button>
            <button onclick="installLatestArtifact()">安装最新构建产物</button>
          </p>
        </section>
      </div>

      <div class="stack">
        <section>
          <h2>消息</h2>
          <div id="messages" class="muted">加载中……</div>
        </section>

        <section>
          <h2>截图</h2>
          <div id="screenshots" class="muted">加载中……</div>
        </section>

        <section>
          <h2>任务</h2>
          <div id="jobs" class="muted">加载中……</div>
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
      document.getElementById('metricMessages').textContent = status.messages.length;

      const agents = document.getElementById('agents');
      if (!status.agents.length) {
        agents.textContent = '暂无已连接的局域网 Agent。';
      } else {
        agents.innerHTML = status.agents.map((agent) => '<div class="item"><strong>' +
          escapeHtml(agent.username || '') + '@' + escapeHtml(agent.computerName || '') +
          '</strong><br>ID: ' + escapeHtml(agent.id) +
          '<br>地址：' + escapeHtml(agent.remoteAddress || '') +
          '<br>最近在线：' + escapeHtml(agent.lastSeenAt || '') +
          '<br>排队任务：' + escapeHtml((agent.queue || []).length) + '</div>').join('');
      }

      const messages = document.getElementById('messages');
      if (!status.messages.length) {
        messages.textContent = '暂无消息。';
      } else {
        messages.innerHTML = status.messages.map((message) => '<div class="item"><strong>' +
          escapeHtml(message.direction === 'mac' ? 'Mac' : 'Windows') + '</strong> ' +
          escapeHtml(message.author || message.agentId || '') +
          '<br><span class="muted">' + escapeHtml(message.createdAt || '') +
          (message.remoteAddress ? '，来源：' + escapeHtml(message.remoteAddress) : '') +
          '</span><p>' + escapeHtml(message.text || '') + '</p></div>').join('');
      }

      const screenshots = document.getElementById('screenshots');
      if (!status.screenshots.length) {
        screenshots.textContent = '暂无截图。';
      } else {
        screenshots.innerHTML = '<div class="shots">' + status.screenshots.slice(0, 8).map((shot) => '<div class="item"><strong>' +
          escapeHtml(shot.name) + '</strong><br><span class="muted">' + formatBytes(shot.size) +
          ' - ' + escapeHtml(shot.mtime) + '</span><p><a href="' + escapeHtml(shot.href) +
          '" target="_blank">打开</a></p><img class="shot" alt="Windows 截图" src="' +
          escapeHtml(shot.href) + '" /></div>').join('') + '</div>';
      }

      const jobs = document.getElementById('jobs');
      if (!status.jobs.length) {
        jobs.textContent = '暂无任务。';
      } else {
        jobs.innerHTML = status.jobs.map((job) => '<div class="item"><strong>' + escapeHtml(jobStatusLabel(job.status)) +
          '</strong> ' + escapeHtml(job.command) + '<br><span class="muted">' + escapeHtml(job.startedAt) +
          (job.finishedAt ? ' - ' + escapeHtml(job.finishedAt) : '') + '</span>' +
          (isCancellableAgentJob(job) ? '<p><button onclick="cancelAgentJob(\\'' + escapeHtml(job.id) + '\\')">取消 Agent 任务</button></p>' : '') +
          '<pre class="log">' + escapeHtml(job.log || '') + '</pre></div>').join('');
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
    async function sendMacMessage() {
      const textarea = document.getElementById('macMessage');
      const text = textarea.value.trim();
      if (!text) {
        alert('请先输入消息。');
        return;
      }
      await api('/api/message', { method: 'POST', body: JSON.stringify({ direction: 'mac', author: 'Mac', text }) });
      textarea.value = '';
      await refreshStatus();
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
    async function installEnvViaAgent() {
      const result = await api('/api/agent/install-env', { method: 'POST', body: '{}' });
      alert('构建环境安装任务已加入队列：' + result.id);
      await refreshStatus();
    }
    async function captureScreenshot() {
      const result = await api('/api/agent/capture-screenshot', { method: 'POST', body: '{}' });
      alert('截图任务已加入队列：' + result.id);
      await refreshStatus();
    }
    async function installLatestArtifact() {
      const result = await api('/api/agent/install-artifact', { method: 'POST', body: '{}' });
      alert('构建产物安装任务已加入队列：' + result.id);
      await refreshStatus();
    }
    async function runPowerShell() {
      const textarea = document.getElementById('customScript');
      const script = textarea.value.trim();
      if (!script) {
        alert('请先输入 PowerShell 脚本。');
        return;
      }
      const result = await api('/api/agent/run-powershell', {
        method: 'POST',
        body: JSON.stringify({ title: '控制台 PowerShell', script }),
      });
      alert('PowerShell 任务已加入队列：' + result.id);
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

const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url || '/', `http://${req.headers.host || `localhost:${port}`}`)
    const localAddress = defaultHostAddress(req)

    if (req.method === 'GET' && url.pathname === '/') {
      return handleBrowserPage(req, res, url, () => renderPage(req))
    }

    if (req.method === 'GET' && url.pathname === '/console') {
      return handleBrowserPage(req, res, url, renderConsolePage)
    }

    if (!isAuthorizedRequest(req, url)) {
      return send(res, 401, { error: '未授权。请先在浏览器中配对，或提供 WinBridge 内部 token。' })
    }

    if (req.method === 'GET' && url.pathname === '/scripts/bootstrap_windows_ssh.ps1') {
      return sendText(res, 200, powershellScriptBody(readFileSync(path.join(scriptsDir, 'bootstrap_windows_ssh.ps1'))), 'text/plain; charset=utf-8')
    }

    if (req.method === 'GET' && url.pathname === '/scripts/install_windows_build_env.ps1') {
      return sendText(res, 200, powershellScriptBody(readFileSync(path.join(scriptsDir, 'install_windows_build_env.ps1'))), 'text/plain; charset=utf-8')
    }

    if (req.method === 'GET' && url.pathname === '/run_bootstrap.ps1') {
      return sendText(
        res,
        200,
        powershellScriptBody(windowsLogRunnerScript(
          {
            source: 'bootstrap',
            scriptName: 'bootstrap_windows_ssh.ps1',
            args: [
              "'-PublicKey'",
              `'${psSingleQuote(publicKey)}'`,
              "'-PairingServerUrl'",
              '$u',
              "'-MacPrivateKeyPath'",
              `'${psSingleQuote(keyPath)}'`,
            ],
          },
          localAddress,
        )),
        'text/plain; charset=utf-8',
      )
    }

    if (req.method === 'GET' && url.pathname === '/run_install_env.ps1') {
      return sendText(
        res,
        200,
        powershellScriptBody(windowsLogRunnerScript({ source: 'install-env', scriptName: 'install_windows_build_env.ps1' }, localAddress)),
        'text/plain; charset=utf-8',
      )
    }

    if (req.method === 'GET' && url.pathname === '/run_agent.ps1') {
      console.log(`正在向 ${normalizeRemoteAddress(req.socket.remoteAddress)} 提供局域网 Agent 脚本`)
      return sendText(res, 200, powershellScriptBody(windowsAgentScript(localAddress)), 'text/plain; charset=utf-8')
    }

    if (req.method === 'GET' && url.pathname === '/api/status') {
      return send(res, 200, {
        devices: state.devices,
        jobs: state.jobs,
        logs: state.logs,
        agents: state.agents,
        messages: state.messages,
        artifacts: artifacts(),
        screenshots: screenshots(),
      })
    }

    if (req.method === 'POST' && url.pathname === '/api/pair') {
      const body = await parseBody(req)
      const paired = upsertDevice(body, normalizeRemoteAddress(req.socket.remoteAddress))
      console.log(`已配对 ${paired.username}@${paired.computerName}：${paired.addresses.join(', ')}`)
      return send(res, 200, { ok: true, device: paired })
    }

    if (req.method === 'POST' && url.pathname === '/api/log') {
      const body = await parseBody(req, 4 * 1024 * 1024)
      const log = storeLog(body, normalizeRemoteAddress(req.socket.remoteAddress))
      console.log(`已收到 Windows 日志：${log.source}，退出码=${log.exitCode}`)
      return send(res, 200, { ok: true })
    }

    if (req.method === 'POST' && url.pathname === '/api/message') {
      const body = await parseBody(req)
      const message = storeMessage(body, normalizeRemoteAddress(req.socket.remoteAddress))
      console.log(`消息 ${message.direction}：${message.text.slice(0, 80)}`)
      return send(res, 200, { ok: true, message })
    }

    if (req.method === 'POST' && url.pathname === '/api/agent/register') {
      const body = await parseBody(req)
      const agent = upsertAgent(body, normalizeRemoteAddress(req.socket.remoteAddress))
      console.log(`Agent 已连接：${agent.id}`)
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
      const job = queueAgentCommand(defaultAgent(), '测试 Agent', agentTestScript())
      return send(res, 200, job)
    }

    if (req.method === 'POST' && url.pathname === '/api/agent/preflight') {
      const job = queueAgentCommand(defaultAgent(), '环境预检', agentPreflightScript())
      return send(res, 200, job)
    }

    if (req.method === 'POST' && url.pathname === '/api/agent/install-env') {
      const agent = defaultAgent()
      const job = queueAgentCommand(agent, '安装 Windows 构建环境', agentInstallEnvScript(agentBaseUrl(agent)), {
        timeoutMs: 2 * 60 * 60 * 1000,
      })
      return send(res, 200, job)
    }

    if (req.method === 'POST' && url.pathname === '/api/agent/install-artifact') {
      const agent = defaultAgent()
      const artifact = latestInstaller()
      const job = queueAgentCommand(agent, '安装最新构建产物', agentInstallArtifactScript(agentBaseUrl(agent), artifact), {
        timeoutMs: 30 * 60 * 1000,
      })
      return send(res, 200, job)
    }

    if (req.method === 'POST' && url.pathname === '/api/agent/capture-screenshot') {
      const agent = defaultAgent()
      const job = queueAgentCommand(agent, '截取屏幕', '', { timeoutMs: 5 * 60 * 1000 })
      agent.queue[agent.queue.length - 1].script = agentCaptureScreenshotScript(job.id, agentBaseUrl(agent))
      saveState()
      return send(res, 200, job)
    }

    if (req.method === 'POST' && url.pathname === '/api/agent/run-powershell') {
      const body = await parseBody(req)
      const script = String(body.script || '').trim()
      if (!script) return send(res, 400, { error: '缺少脚本' })
      const title = String(body.title || '自定义 PowerShell').trim().slice(0, 80) || '自定义 PowerShell'
      const timeoutMs = Number(body.timeoutMs || 10 * 60 * 1000)
      const job = queueAgentCommand(defaultAgent(), title, script, { timeoutMs })
      return send(res, 200, job)
    }

    if (req.method === 'GET' && url.pathname.startsWith('/artifacts/')) {
      const filename = path.basename(decodeURIComponent(url.pathname.slice('/artifacts/'.length)))
      const filePath = path.join(artifactsDir, filename)
      if (!filename || !existsSync(filePath)) return send(res, 404, { error: '找不到构建产物' })
      const stat = statSync(filePath)
      if (!stat.isFile()) return send(res, 404, { error: '找不到构建产物' })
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
        console.log(`已下载 Windows 截图：${outPath}`)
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
        console.log(`已下载 Windows 构建产物：${outPath}`)
        send(res, 200, { ok: true, path: outPath })
      })
      writer.on('error', (error) => send(res, 500, { error: error.message }))
      return
    }

    if (req.method === 'POST' && url.pathname === '/api/test-ssh') {
      const body = await parseBody(req)
      const { device, address } = pickDevice(body)
      const remote = `${device.username}@${address}`
      const result = await runCommand('ssh', [
        '-i',
        keyPath,
        '-p',
        String(device.port || 22),
        '-o',
        'IdentitiesOnly=yes',
        '-o',
        'StrictHostKeyChecking=accept-new',
        '-o',
        'ConnectTimeout=10',
        remote,
        'hostname',
      ])
      return send(res, result.code === 0 ? 200 : 500, result)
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
  console.log(`SSH 密钥：${publicKey ? keyPath : '不可用（未安装 ssh-keygen）'}`)
  console.log(`状态目录：${stateDir}`)
  console.log(`构建产物目录：${artifactsDir}`)
  console.log(`认证：${tokenAuthRequired ? '已启用 6 位配对码' : '已通过显式配置关闭'}`)
  if (tokenAuthRequired) console.log(`配对码：${pairingCode}`)
  console.log('')
  console.log('在 Mac 上打开控制台：')
  console.log(`  ${publicConsoleUrl()}`)
  console.log('')
  console.log('在 Windows 电脑上打开以下任一配对地址：')
  for (const address of lanAddresses()) {
    console.log(`  ${publicPairingUrl(address)}`)
  }
  console.log('')
  console.log('控制 Windows 期间请保持此进程运行。')
})
