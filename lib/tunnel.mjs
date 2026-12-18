import os from 'node:os'
import path from 'node:path'

export const defaultTunnelRetrySeconds = 5

export function normalizeTunnelTarget(value) {
  const target = String(value || '').trim()
  if (!target) throw new Error('缺少 SSH 目标（例如 user@remote-host）')
  if (target.startsWith('-') || /\s/.test(target)) {
    throw new Error(`无效的 SSH 目标：${target}`)
  }
  return target
}

export function expandHome(value) {
  const text = String(value || '').trim()
  if (!text) return ''
  if (text === '~') return os.homedir()
  if (text.startsWith('~/')) return path.join(os.homedir(), text.slice(2))
  return text
}

export function parsePort(value, fallback) {
  const parsed = Number(value ?? fallback)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`端口必须是 1 到 65535 之间的整数：${value}`)
  }
  return parsed
}

export function parseTunnelRetrySeconds(value, fallback = defaultTunnelRetrySeconds) {
  if (value == null || value === '') return fallback
  const parsed = Number(value)
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 3600) {
    throw new Error(`隧道重连间隔必须是 0 到 3600 之间的秒数：${value}`)
  }
  return parsed
}

export function buildProxyCommand(proxy) {
  const raw = String(proxy || '').trim()
  if (!raw) return ''
  const match = raw.match(/^(?:(https?|socks5):\/\/)?([^\s/:]+):(\d+)$/)
  if (!match) {
    throw new Error(`无效的 SSH 代理地址（应为 host:port、http://host:port 或 socks5://host:port）：${raw}`)
  }
  const scheme = match[1] || 'http'
  const proxyPort = parsePort(match[3])
  const ncType = scheme === 'socks5' ? '5' : 'connect'
  return `nc -X ${ncType} -x ${match[2]}:${proxyPort} %h %p`
}

export function buildSshTunnelArgs({
  port,
  target,
  sshPort = 22,
  identity = '',
  proxy = '',
  sshOptions = [],
}) {
  const localPort = parsePort(port)
  const remoteHost = normalizeTunnelTarget(target)
  const args = [
    '-N',
    '-T',
    '-o',
    'ExitOnForwardFailure=yes',
    '-o',
    'ServerAliveInterval=30',
    '-o',
    'ServerAliveCountMax=3',
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-R',
    `127.0.0.1:${localPort}:127.0.0.1:${localPort}`,
  ]
  const portNumber = parsePort(sshPort, 22)
  if (portNumber !== 22) args.push('-p', String(portNumber))
  const identityPath = expandHome(identity)
  if (identityPath) args.push('-i', identityPath)
  const proxyCommand = buildProxyCommand(proxy)
  if (proxyCommand) args.push('-o', `ProxyCommand=${proxyCommand}`)
  for (const option of sshOptions || []) {
    const text = String(option || '').trim()
    if (text) args.push('-o', text)
  }
  args.push(remoteHost)
  return args
}
