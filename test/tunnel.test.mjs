import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildProxyCommand,
  buildSshTunnelArgs,
  expandHome,
  normalizeTunnelTarget,
  parsePort,
  parseTunnelRetrySeconds,
} from '../lib/tunnel.mjs'

test('tunnel target validation rejects empty or option-like targets', () => {
  assert.equal(normalizeTunnelTarget('user303039@TX088.macincloud.com'), 'user303039@TX088.macincloud.com')
  assert.equal(normalizeTunnelTarget('my-ssh-alias'), 'my-ssh-alias')
  assert.throws(() => normalizeTunnelTarget(''), /缺少 SSH 目标/)
  assert.throws(() => normalizeTunnelTarget('-oProxyCommand=bad'), /无效的 SSH 目标/)
  assert.throws(() => normalizeTunnelTarget('user@host extra'), /无效的 SSH 目标/)
})

test('ports, retry intervals and home expansion are validated', () => {
  assert.equal(parsePort('47833', 47833), 47833)
  assert.equal(parsePort(undefined, 22), 22)
  assert.throws(() => parsePort('0'), /端口必须/)
  assert.throws(() => parsePort('70000'), /端口必须/)
  assert.equal(parseTunnelRetrySeconds(undefined), 5)
  assert.equal(parseTunnelRetrySeconds('0'), 0)
  assert.throws(() => parseTunnelRetrySeconds('-1'), /隧道重连间隔/)
  assert.equal(expandHome('~/key'), `${process.env.HOME}/key`)
})

test('proxy commands support http and socks5 addresses', () => {
  assert.equal(buildProxyCommand('127.0.0.1:7890'), 'nc -X connect -x 127.0.0.1:7890 %h %p')
  assert.equal(buildProxyCommand('http://127.0.0.1:7890'), 'nc -X connect -x 127.0.0.1:7890 %h %p')
  assert.equal(buildProxyCommand('socks5://127.0.0.1:1080'), 'nc -X 5 -x 127.0.0.1:1080 %h %p')
  assert.equal(buildProxyCommand(''), '')
  assert.throws(() => buildProxyCommand('bad proxy'), /无效的 SSH 代理地址/)
})

test('ssh tunnel args bind remote loopback to the local control port', () => {
  const args = buildSshTunnelArgs({
    port: 47833,
    target: 'user@example.com',
    sshPort: 2222,
    identity: '~/.ssh/id_ed25519',
    proxy: '127.0.0.1:7890',
    sshOptions: ['ConnectTimeout=10'],
  })
  assert.ok(args.includes('-N'))
  assert.ok(args.includes('-T'))
  assert.deepEqual(args.slice(args.indexOf('-R'), args.indexOf('-R') + 2), ['-R', '127.0.0.1:47833:127.0.0.1:47833'])
  assert.deepEqual(args.slice(args.indexOf('-p'), args.indexOf('-p') + 2), ['-p', '2222'])
  assert.ok(args.includes('ProxyCommand=nc -X connect -x 127.0.0.1:7890 %h %p'))
  assert.ok(args.includes('ConnectTimeout=10'))
  assert.equal(args.at(-1), 'user@example.com')
  assert.ok(args.includes(expandHome('~/.ssh/id_ed25519')))
})

test('ssh tunnel args default to port 22 and no proxy', () => {
  const args = buildSshTunnelArgs({ port: 47833, target: 'alice@host' })
  assert.equal(args.includes('-p'), false)
  assert.equal(args.some((value) => String(value).startsWith('ProxyCommand=')), false)
  assert.equal(args.at(-1), 'alice@host')
})
