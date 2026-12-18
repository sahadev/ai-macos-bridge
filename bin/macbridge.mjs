#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isSixDigitPairingCode, shouldRequireTokenAuth } from '../lib/auth.mjs'
import {
  buildProxyCommand,
  buildSshTunnelArgs,
  defaultTunnelRetrySeconds,
  normalizeTunnelTarget,
  parsePort,
  parseTunnelRetrySeconds,
} from '../lib/tunnel.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const defaultPort = 47833

function defaultDataDir() {
  if (process.env.MACBRIDGE_DATA_DIR) return path.resolve(process.env.MACBRIDGE_DATA_DIR)
  return path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'macbridge')
}

const stateDir = path.resolve(process.env.MACBRIDGE_STATE_DIR || path.join(defaultDataDir(), 'state'))
const tokenPath = path.join(stateDir, 'pairing-token')
const port = Number(process.env.MACBRIDGE_PORT || String(defaultPort))
const baseUrl = process.env.MACBRIDGE_URL || `http://127.0.0.1:${port}`
const tokenAuthRequired = shouldRequireTokenAuth(process.env)

function usage() {
  console.log(`用法:
  macbridge start [options]
  macbridge tunnel <user@host> [options]
  macbridge status [--json]
  macbridge run [--wait] [--timeout <秒>] <zsh 脚本>
  macbridge applescript [--wait] [--timeout <秒>] <AppleScript>
  macbridge screenshot [--wait]
  macbridge preflight [--wait]
  macbridge fetch [--wait] <远端文件路径>
  macbridge job <任务 ID> [--wait]
  macbridge cancel <任务 ID>

跨网络（SSH 反向隧道）:
  macbridge start --tunnel <user@host> --code 123456
      启动控制面并建立 SSH 反向隧道；默认监听 127.0.0.1。
      然后在远端 macOS 浏览器打开终端打印的 http://127.0.0.1:47833/?code=...
  macbridge tunnel <user@host>
      仅建立/守护 SSH 反向隧道（配合已在运行的 macbridge start）。

环境变量:
  MACBRIDGE_URL=http://127.0.0.1:47833
  MACBRIDGE_PAIRING_CODE=<6 位数字>
  MACBRIDGE_PAIRING_TOKEN=<内部 token>
  MACBRIDGE_AUTH_REQUIRED=1
  MACBRIDGE_AUTH=token
  MACBRIDGE_AUTH_DISABLED=1

启动选项:
  --port <number>          监听端口（默认：47833）
  --host <address>         监听地址（默认：0.0.0.0；使用 --tunnel 时默认 127.0.0.1）
  --public-url <url>       打印给远端的控制面地址（Tailscale/反向代理时使用）
  --tunnel <user@host>     启动控制面后建立 SSH 反向隧道
  --ssh-port <number>      SSH 端口（默认：22）
  --ssh-identity <path>    SSH 私钥路径
  --ssh-proxy <address>    SSH 代理（host:port、http://host:port 或 socks5://host:port）
  --ssh-option <option>    追加 ssh -o 选项（可重复）
  --tunnel-retry <秒>      反向隧道断线重连间隔（默认：5；0 关闭）
  --data-dir <path>        运行数据目录
  --state-dir <path>       状态目录
  --artifacts-dir <path>   产物目录
  --code <6 位数字>        设置浏览器配对码
  --token <token>          设置内部配对 token
  --auth <token|none>      选择认证模式（默认：token）`)
}

function readToken() {
  if (!tokenAuthRequired) return ''
  if (process.env.MACBRIDGE_PAIRING_TOKEN) return process.env.MACBRIDGE_PAIRING_TOKEN
  if (existsSync(tokenPath)) return readFileSync(tokenPath, 'utf8').trim()
  return ''
}

function requestHeaders() {
  const headers = { 'Content-Type': 'application/json' }
  const token = readToken()
  if (token) headers['X-MacBridge-Token'] = token
  return headers
}

async function api(pathname, options = {}) {
  const response = await fetch(`${baseUrl}${pathname}`, {
    ...options,
    headers: {
      ...requestHeaders(),
      ...(options.headers || {}),
    },
  })
  const text = await response.text()
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    payload = text
  }
  if (!response.ok) {
    const message = typeof payload === 'string' ? payload : payload.error || response.statusText
    throw new Error(message)
  }
  return payload
}

function printJson(value) {
  console.log(JSON.stringify(value, null, 2))
}

function summarizeStatus(status) {
  const latestAgent = [...status.agents].sort((a, b) => String(b.lastSeenAt).localeCompare(String(a.lastSeenAt)))[0]
  console.log(`Agent：${status.agents.length}${latestAgent ? `，最近连接=${latestAgent.username}@${latestAgent.computerName}` : ''}`)
  if (status.tunnel?.configured) console.log(`隧道：SSH 反向隧道（${status.tunnel.target}）`)
  console.log(`任务：${status.jobs.length}`)
  console.log(`截图：${status.screenshots.length}`)
  console.log(`产物：${status.artifacts.length}`)
  console.log(`日志：${status.logs.length}`)
}

function parseFlags(args) {
  const rest = []
  let wait = false
  let timeoutMs
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]
    if (arg === '--wait') {
      wait = true
      continue
    }
    if (arg === '--timeout' || arg === '--timeout-seconds') {
      const value = Number(args[index + 1])
      if (!Number.isFinite(value) || value < 1) throw new Error(`${arg} 需要正整数秒数`)
      timeoutMs = Math.round(value * 1000)
      index += 1
      continue
    }
    if (arg.startsWith('--timeout=')) {
      const value = Number(arg.slice('--timeout='.length))
      if (!Number.isFinite(value) || value < 1) throw new Error('--timeout 需要正整数秒数')
      timeoutMs = Math.round(value * 1000)
      continue
    }
    rest.push(arg)
  }
  return { wait, timeoutMs, rest }
}

async function fetchJob(jobId) {
  const status = await api('/api/status')
  const job = status.jobs.find((candidate) => candidate.id === jobId)
  if (!job) throw new Error(`未知任务：${jobId}`)
  return job
}

async function waitForJob(jobId) {
  for (;;) {
    const job = await fetchJob(jobId)
    if (['success', 'failed', 'cancelled'].includes(job.status)) return job
    await new Promise((resolve) => setTimeout(resolve, 1000))
  }
}

async function outputJob(job, wait) {
  const finalJob = wait ? await waitForJob(job.id) : job
  printJson(finalJob)
  if (wait && finalJob.status !== 'success') process.exitCode = 1
}

function emptyTunnelConfig() {
  return {
    target: '',
    sshPort: 22,
    identity: '',
    proxy: '',
    sshOptions: [],
    retrySeconds: defaultTunnelRetrySeconds,
  }
}

function parseStartOptions(args) {
  const env = { ...process.env }
  const tunnel = emptyTunnelConfig()
  let hostExplicit = false
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index]
    const value = args[index + 1]
    const requireValue = () => {
      if (!value || String(value).startsWith('--')) throw new Error(`${option} 缺少参数`)
      return value
    }
    const optionValue = (options) => {
      if (!options.includes(option)) return false
      return true
    }
    if (optionValue(['--port', '--host', '--public-url', '--data-dir', '--state-dir', '--artifacts-dir', '--code', '--token'])) {
      const parsedValue = requireValue()
      if (option === '--port') env.MACBRIDGE_PORT = String(parsePort(parsedValue, defaultPort))
      if (option === '--host') {
        env.MACBRIDGE_HOST = parsedValue
        hostExplicit = true
      }
      if (option === '--public-url') env.MACBRIDGE_PUBLIC_URL = parsedValue
      if (option === '--data-dir') env.MACBRIDGE_DATA_DIR = parsedValue
      if (option === '--state-dir') env.MACBRIDGE_STATE_DIR = parsedValue
      if (option === '--artifacts-dir') env.MACBRIDGE_ARTIFACTS_DIR = parsedValue
      if (option === '--code') {
        if (!isSixDigitPairingCode(parsedValue)) throw new Error('配对码必须正好包含 6 位数字')
        env.MACBRIDGE_PAIRING_CODE = parsedValue
        delete env.MACBRIDGE_AUTH_DISABLED
      }
      if (option === '--token') {
        env.MACBRIDGE_PAIRING_TOKEN = parsedValue
        delete env.MACBRIDGE_AUTH_DISABLED
      }
      index += 1
      continue
    }
    if (option === '--tunnel') {
      tunnel.target = normalizeTunnelTarget(requireValue())
      env.MACBRIDGE_TUNNEL_TARGET = tunnel.target
      index += 1
      continue
    }
    if (option === '--ssh-port') {
      tunnel.sshPort = parsePort(requireValue(), 22)
      index += 1
      continue
    }
    if (option === '--ssh-identity') {
      tunnel.identity = requireValue()
      index += 1
      continue
    }
    if (option === '--ssh-proxy') {
      tunnel.proxy = requireValue()
      buildProxyCommand(tunnel.proxy)
      index += 1
      continue
    }
    if (option === '--ssh-option') {
      tunnel.sshOptions.push(requireValue())
      index += 1
      continue
    }
    if (option === '--tunnel-retry') {
      tunnel.retrySeconds = parseTunnelRetrySeconds(requireValue())
      index += 1
      continue
    }
    if (option === '--auth') {
      const parsedValue = requireValue()
      if (parsedValue === 'token') {
        env.MACBRIDGE_AUTH_REQUIRED = '1'
        delete env.MACBRIDGE_AUTH_DISABLED
      } else if (parsedValue === 'none') {
        env.MACBRIDGE_AUTH_DISABLED = '1'
      } else {
        throw new Error('--auth 只能是 token 或 none')
      }
      index += 1
      continue
    }
    throw new Error(`未知的启动选项：${option}`)
  }
  if (tunnel.target && !hostExplicit) env.MACBRIDGE_HOST = '127.0.0.1'
  return { env, tunnel }
}

function createTunnelSupervisor(tunnel, tunnelPort) {
  let stopping = false
  let current = null
  let retryTimer = null
  let resolveDone
  let launchedOnce = false
  const done = new Promise((resolve) => {
    resolveDone = resolve
  })

  function stop() {
    if (stopping) return
    stopping = true
    if (retryTimer) clearTimeout(retryTimer)
    if (current && !current.killed) {
      try {
        current.kill('SIGTERM')
      } catch {
        // Ignore races while the child is already exiting.
      }
    }
    resolveDone()
  }

  function scheduleRetry() {
    if (stopping) return
    if (tunnel.retrySeconds <= 0) {
      console.error('macbridge：SSH 反向隧道已断开（未启用自动重连）。')
      resolveDone()
      return
    }
    console.error(`macbridge：SSH 反向隧道已断开，${tunnel.retrySeconds} 秒后重连…`)
    retryTimer = setTimeout(launch, tunnel.retrySeconds * 1000)
  }

  function launch() {
    if (stopping) return
    let args
    try {
      args = buildSshTunnelArgs({
        port: tunnelPort,
        target: tunnel.target,
        sshPort: tunnel.sshPort,
        identity: tunnel.identity,
        proxy: tunnel.proxy,
        sshOptions: tunnel.sshOptions,
      })
    } catch (error) {
      console.error(`macbridge：${error.message}`)
      resolveDone()
      return
    }
    if (!launchedOnce) {
      console.log(`正在建立 SSH 反向隧道：远端 127.0.0.1:${tunnelPort} -> 本机 127.0.0.1:${tunnelPort}（${tunnel.target}）`)
      launchedOnce = true
    }
    const child = spawn('ssh', args, { stdio: 'inherit' })
    current = child
    let settled = false
    const finish = (reason) => {
      if (settled) return
      settled = true
      if (current === child) current = null
      if (stopping) return
      if (reason) console.error(`macbridge：${reason}`)
      scheduleRetry()
    }
    child.once('error', (error) => finish(`无法启动 ssh：${error.message}`))
    child.once('exit', (code, signal) => finish(`SSH 反向隧道退出（${code ?? signal}）。`))
  }

  launch()
  return { stop, done }
}

async function startServer(args) {
  const { env, tunnel } = parseStartOptions(args)
  const tunnelPort = parsePort(env.MACBRIDGE_PORT, defaultPort)
  const child = spawn(process.execPath, [path.join(root, 'server.mjs')], {
    env,
    stdio: 'inherit',
  })
  const supervisor = tunnel.target ? createTunnelSupervisor(tunnel, tunnelPort) : null
  const onSignal = () => {
    if (supervisor) supervisor.stop()
    if (!child.killed) child.kill('SIGTERM')
  }
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      process.exitCode = signal ? 1 : code ?? 0
      if (supervisor) supervisor.stop()
      resolve()
    })
  })
  if (supervisor) await supervisor.done
  process.off('SIGINT', onSignal)
  process.off('SIGTERM', onSignal)
}

async function runTunnel(args) {
  const [target, ...rest] = args
  if (!target) throw new Error('缺少 SSH 目标（例如 user@host）')
  const { env, tunnel } = parseStartOptions(['--tunnel', target, ...rest])
  const tunnelPort = parsePort(env.MACBRIDGE_PORT, defaultPort)
  const supervisor = createTunnelSupervisor(tunnel, tunnelPort)
  const onSignal = () => supervisor.stop()
  process.once('SIGINT', onSignal)
  process.once('SIGTERM', onSignal)
  await supervisor.done
  process.off('SIGINT', onSignal)
  process.off('SIGTERM', onSignal)
}

async function main() {
  const [command, ...rawArgs] = process.argv.slice(2)
  try {
    if (!command || command === '-h' || command === '--help') {
      usage()
      return
    }
    if (command === 'start') {
      await startServer(rawArgs)
      return
    }
    if (command === 'tunnel') {
      await runTunnel(rawArgs)
      return
    }
    if (command === 'status') {
      const status = await api('/api/status')
      if (rawArgs.includes('--json')) printJson(status)
      else summarizeStatus(status)
      return
    }
    const { wait, timeoutMs, rest } = parseFlags(rawArgs)
    if (command === 'run') {
      const script = rest.join(' ').trim()
      if (!script) throw new Error('缺少 zsh 脚本')
      const payload = { title: 'CLI zsh', script }
      if (timeoutMs) payload.timeoutMs = timeoutMs
      const job = await api('/api/agent/run-command', {
        method: 'POST',
        body: JSON.stringify(payload),
      })
      await outputJob(job, wait)
      return
    }
    if (command === 'applescript') {
      const script = rest.join(' ').trim()
      if (!script) throw new Error('缺少 AppleScript')
      const payload = { title: 'CLI AppleScript', script }
      if (timeoutMs) payload.timeoutMs = timeoutMs
      const job = await api('/api/agent/run-applescript', {
        method: 'POST',
        body: JSON.stringify(payload),
      })
      await outputJob(job, wait)
      return
    }
    if (command === 'screenshot') {
      const job = await api('/api/agent/capture-screenshot', { method: 'POST', body: '{}' })
      await outputJob(job, wait)
      return
    }
    if (command === 'preflight') {
      const job = await api('/api/agent/preflight', { method: 'POST', body: '{}' })
      await outputJob(job, wait)
      return
    }
    if (command === 'fetch') {
      const remotePath = rest[0]
      if (!remotePath) throw new Error('缺少远端文件路径')
      const payload = { path: remotePath }
      if (timeoutMs) payload.timeoutMs = timeoutMs
      const job = await api('/api/agent/fetch-artifact', {
        method: 'POST',
        body: JSON.stringify(payload),
      })
      await outputJob(job, wait)
      return
    }
    if (command === 'job') {
      const jobId = rest[0]
      if (!jobId) throw new Error('缺少任务 ID')
      const job = await fetchJob(jobId)
      await outputJob(job, wait)
      return
    }
    if (command === 'cancel') {
      const jobId = rest[0]
      if (!jobId) throw new Error('缺少任务 ID')
      printJson(await api('/api/agent/cancel', {
        method: 'POST',
        body: JSON.stringify({ jobId }),
      }))
      return
    }
    throw new Error(`未知命令：${command}`)
  } catch (error) {
    console.error(`macbridge：${error.message || String(error)}`)
    process.exitCode = 1
  }
}

await main()
