#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs'
import { spawn } from 'node:child_process'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isSixDigitPairingCode, shouldRequireTokenAuth } from '../lib/auth.mjs'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function defaultDataDir() {
  if (process.env.WINBRIDGE_DATA_DIR) return path.resolve(process.env.WINBRIDGE_DATA_DIR)
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'), 'winbridge')
  }
  return path.join(process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state'), 'winbridge')
}

const stateDir = path.resolve(process.env.WINBRIDGE_STATE_DIR || path.join(defaultDataDir(), 'state'))
const tokenPath = path.join(stateDir, 'pairing-token')
const port = Number(process.env.WINBRIDGE_PORT || '47832')
const baseUrl = process.env.WINBRIDGE_URL || `http://127.0.0.1:${port}`
const tokenAuthRequired = shouldRequireTokenAuth(process.env)

function usage() {
  console.log(`用法:
  winbridge start [options]
  winbridge status
  winbridge run <powershell>
  winbridge screenshot
  winbridge preflight
  winbridge install-env
  winbridge install-artifact
  winbridge cancel <job-id>

环境变量:
  WINBRIDGE_URL=http://127.0.0.1:47832
  WINBRIDGE_PAIRING_CODE=<6 位数字>
  WINBRIDGE_PAIRING_TOKEN=<内部 token>
  WINBRIDGE_AUTH_REQUIRED=1
  WINBRIDGE_AUTH=token
  WINBRIDGE_AUTH_DISABLED=1

启动选项:
  --port <number>          监听端口（默认：47832）
  --host <address>         监听地址（默认：0.0.0.0）
  --data-dir <path>        运行数据目录
  --state-dir <path>       状态目录
  --artifacts-dir <path>   构建产物目录
  --code <6 位数字>        设置浏览器配对码
  --token <token>          设置内部配对 token
  --auth <token|none>      选择认证模式（默认：token）`)
}

function readToken() {
  if (!tokenAuthRequired) return ''
  if (process.env.WINBRIDGE_PAIRING_TOKEN) return process.env.WINBRIDGE_PAIRING_TOKEN
  if (existsSync(tokenPath)) return readFileSync(tokenPath, 'utf8').trim()
  return ''
}

function requestHeaders() {
  const headers = { 'Content-Type': 'application/json' }
  const token = readToken()
  if (token) headers['X-WinBridge-Token'] = token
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
  console.log(`任务：${status.jobs.length}`)
  console.log(`构建产物：${status.artifacts.length}`)
  console.log(`截图：${status.screenshots.length}`)
  console.log(`日志：${status.logs.length}`)
}

function parseStartOptions(args) {
  const env = { ...process.env }
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index]
    const value = args[index + 1]
    if (['--port', '--host', '--data-dir', '--state-dir', '--artifacts-dir', '--code', '--token'].includes(option)) {
      if (!value || value.startsWith('--')) throw new Error(`${option} 缺少参数`)
      if (option === '--port') {
        const parsed = Number(value)
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
          throw new Error('端口必须是 1 到 65535 之间的整数')
        }
        env.WINBRIDGE_PORT = String(parsed)
      }
      if (option === '--host') env.WINBRIDGE_HOST = value
      if (option === '--data-dir') env.WINBRIDGE_DATA_DIR = value
      if (option === '--state-dir') env.WINBRIDGE_STATE_DIR = value
      if (option === '--artifacts-dir') env.WINBRIDGE_ARTIFACTS_DIR = value
      if (option === '--code') {
        if (!isSixDigitPairingCode(value)) throw new Error('配对码必须正好包含 6 位数字')
        env.WINBRIDGE_PAIRING_CODE = value
        delete env.WINBRIDGE_AUTH_DISABLED
      }
      if (option === '--token') {
        env.WINBRIDGE_PAIRING_TOKEN = value
        delete env.WINBRIDGE_AUTH_DISABLED
      }
      index += 1
      continue
    }
    if (option === '--auth') {
      if (!value || value.startsWith('--')) throw new Error('--auth 缺少参数')
      if (value === 'token') {
        env.WINBRIDGE_AUTH_REQUIRED = '1'
        delete env.WINBRIDGE_AUTH_DISABLED
      } else if (value === 'none') {
        env.WINBRIDGE_AUTH_DISABLED = '1'
      } else {
        throw new Error('--auth 只能是 token 或 none')
      }
      index += 1
      continue
    }
    throw new Error(`未知的启动选项：${option}`)
  }
  return env
}

async function startServer(args) {
  const child = spawn(process.execPath, [path.join(root, 'server.mjs')], {
    env: parseStartOptions(args),
    stdio: 'inherit',
  })
  await new Promise((resolve, reject) => {
    child.once('error', reject)
    child.once('exit', (code, signal) => {
      process.exitCode = signal ? 1 : code ?? 0
      resolve()
    })
  })
}

async function main() {
  const [command, ...args] = process.argv.slice(2)
  try {
    if (!command || command === '-h' || command === '--help') {
      usage()
      return
    }
    if (command === 'status') {
      const status = await api('/api/status')
      if (args.includes('--json')) printJson(status)
      else summarizeStatus(status)
      return
    }
    if (command === 'start') {
      await startServer(args)
      return
    }
    if (command === 'run') {
      const script = args.join(' ').trim()
      if (!script) throw new Error('缺少 PowerShell 脚本')
      printJson(await api('/api/agent/run-powershell', {
        method: 'POST',
        body: JSON.stringify({ title: 'CLI PowerShell', script }),
      }))
      return
    }
    if (command === 'screenshot') {
      printJson(await api('/api/agent/capture-screenshot', { method: 'POST', body: '{}' }))
      return
    }
    if (command === 'preflight') {
      printJson(await api('/api/agent/preflight', { method: 'POST', body: '{}' }))
      return
    }
    if (command === 'install-env') {
      printJson(await api('/api/agent/install-env', { method: 'POST', body: '{}' }))
      return
    }
    if (command === 'install-artifact') {
      printJson(await api('/api/agent/install-artifact', { method: 'POST', body: '{}' }))
      return
    }
    if (command === 'cancel') {
      const jobId = args[0]
      if (!jobId) throw new Error('缺少任务 ID')
      printJson(await api('/api/agent/cancel', {
        method: 'POST',
        body: JSON.stringify({ jobId }),
      }))
      return
    }
    throw new Error(`未知命令：${command}`)
  } catch (error) {
    console.error(`winbridge：${error.message || String(error)}`)
    process.exitCode = 1
  }
}

await main()
