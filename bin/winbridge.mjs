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
  console.log(`Usage:
  winbridge start [options]
  winbridge status
  winbridge run <powershell>
  winbridge screenshot
  winbridge preflight
  winbridge install-env
  winbridge install-artifact
  winbridge cancel <job-id>

Environment:
  WINBRIDGE_URL=http://127.0.0.1:47832
  WINBRIDGE_PAIRING_CODE=<6 digits>
  WINBRIDGE_PAIRING_TOKEN=<token>
  WINBRIDGE_AUTH_REQUIRED=1
  WINBRIDGE_AUTH=token
  WINBRIDGE_AUTH_DISABLED=1

Start options:
  --port <number>          Listen port (default: 47832)
  --host <address>         Listen address (default: 0.0.0.0)
  --data-dir <path>        Runtime data root
  --state-dir <path>       State directory
  --artifacts-dir <path>   Artifact directory
  --code <6 digits>        Set the browser pairing code
  --token <token>          Set a pairing token
  --auth <token|none>      Select authentication mode (default: token)`)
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
  console.log(`agents: ${status.agents.length}${latestAgent ? ` latest=${latestAgent.username}@${latestAgent.computerName}` : ''}`)
  console.log(`jobs: ${status.jobs.length}`)
  console.log(`artifacts: ${status.artifacts.length}`)
  console.log(`screenshots: ${status.screenshots.length}`)
  console.log(`logs: ${status.logs.length}`)
}

function parseStartOptions(args) {
  const env = { ...process.env }
  for (let index = 0; index < args.length; index += 1) {
    const option = args[index]
    const value = args[index + 1]
    if (['--port', '--host', '--data-dir', '--state-dir', '--artifacts-dir', '--code', '--token'].includes(option)) {
      if (!value || value.startsWith('--')) throw new Error(`Missing value for ${option}`)
      if (option === '--port') {
        const parsed = Number(value)
        if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
          throw new Error('Port must be an integer between 1 and 65535')
        }
        env.WINBRIDGE_PORT = String(parsed)
      }
      if (option === '--host') env.WINBRIDGE_HOST = value
      if (option === '--data-dir') env.WINBRIDGE_DATA_DIR = value
      if (option === '--state-dir') env.WINBRIDGE_STATE_DIR = value
      if (option === '--artifacts-dir') env.WINBRIDGE_ARTIFACTS_DIR = value
      if (option === '--code') {
        if (!isSixDigitPairingCode(value)) throw new Error('Pairing code must contain exactly 6 digits')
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
      if (!value || value.startsWith('--')) throw new Error('Missing value for --auth')
      if (value === 'token') {
        env.WINBRIDGE_AUTH_REQUIRED = '1'
        delete env.WINBRIDGE_AUTH_DISABLED
      } else if (value === 'none') {
        env.WINBRIDGE_AUTH_DISABLED = '1'
      } else {
        throw new Error('--auth must be token or none')
      }
      index += 1
      continue
    }
    throw new Error(`Unknown start option: ${option}`)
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
      if (!script) throw new Error('Missing PowerShell script')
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
      if (!jobId) throw new Error('Missing job id')
      printJson(await api('/api/agent/cancel', {
        method: 'POST',
        body: JSON.stringify({ jobId }),
      }))
      return
    }
    throw new Error(`Unknown command: ${command}`)
  } catch (error) {
    console.error(`winbridge: ${error.message || String(error)}`)
    process.exitCode = 1
  }
}

await main()
