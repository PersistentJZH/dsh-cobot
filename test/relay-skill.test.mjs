import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const script = fileURLToPath(new URL('../skills/cobot-relay-deploy/scripts/deploy.mjs', import.meta.url))
const relay = ['relaybox', 'relay.my-server.org']
const web = ['webbox', 'phone.my-server.org']
const url = 'wss://' + relay[1] + '/v1/link'
const read = path => readFileSync(path, 'utf8')
const posix = { skip: process.platform === 'win32' }

// Exercise the actual archives and setup scripts. SSH runs locally in two
// isolated home directories. No real server, Docker daemon or network is used.
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'cobot-relay-skill-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const desktop = join(dir, 'profiles', 'desktop', 'cobot')
  for (const path of [desktop, join(dir, relay[0]), join(dir, web[0])])
    mkdirSync(path, { recursive: true, mode: 0o700 })
  const stub = (name, body) => writeFileSync(join(dir, name), '#!/bin/sh\nset -eu\n' + body, { mode: 0o700 })
  stub('ssh', `
    printf '%s\\n' "$*" >> "$HOME/ssh.log"
    while [ "$#" -gt 2 ]; do shift; done
    case "$1" in relaybox|webbox) ;; *) exit 2 ;; esac
    export HOME="$HOME/$1"
    cd "$HOME"
    exec /bin/sh -c "$2"
  `)
  stub('docker', 'echo "$*" >> "$HOME/docker.log"')
  stub('uname', 'echo Linux')
  stub('ss', 'exit 0')
  const offline = join(dir, 'offline.mjs')
  writeFileSync(offline, `
    import { appendFileSync, readFileSync } from 'node:fs'
    import { Socket } from 'node:net'
    Socket.prototype.connect = () => { throw Error('Unexpected network access') }
    const record = url => appendFileSync(process.env.HOME + '/requests.log', url + '\\n')
    globalThis.WebSocket = class {
      constructor(address) {
        record(address)
        queueMicrotask(() => String(address) === '${url}' ? this.onopen() : this.onerror())
      }
      close() {}
    }
    globalThis.fetch = async input => {
      const url = new URL(input)
      record(url.href)
      if (url.href === 'https://relay.my-server.org/healthz') return new Response('ok\\n')
      if (url.href === 'https://phone.my-server.org/')
        return new Response(readFileSync(process.env.HOME + '/webbox/cobot-web/phone/web/index.html'))
      return new Response('', { status: 404 })
    }
  `)
  let output = ''
  function run(args, success = true) {
    const env = { HOME: dir, DSH_HOME: dir, PATH: dir + ':/usr/bin:/bin', NODE_OPTIONS: '--import=' + pathToFileURL(offline) }
    const result = spawnSync(process.execPath, [script, ...args], { cwd: dir, env, encoding: 'utf8', timeout: 15000 })
    assert.ifError(result.error)
    output += result.stdout + result.stderr
    assert.equal(result.status === 0, success, args.join(' ') + ': ' + result.stderr)
  }
  return { dir, run, output: () => output, profile: join(desktop, 'mobile-relay.json'),
    config: join(dir, relay[0], 'cobot-relay/relay/.env'), phone: join(dir, web[0], 'cobot-web/phone/.env') }
}

test('relay skill rejects invalid arguments and shared targets before SSH', posix, t => {
  const { dir, run } = fixture(t)
  for (const args of [['-oProxyCommand=no', relay[1]], [relay[0], '127.0.0.1'], [relay[0], 'bad/host'],
    [...relay, web[0]], [...relay, 'admin@RELAYBOX', web[1]], [...relay, web[0], relay[1]]])
    run(['--check', ...args], false)
  assert.ok(!existsSync(join(dir, 'ssh.log')))
})

test('relay skill checks the web host before installing anything and can deploy just the native relay', posix, t => {
  const { dir, run, config, phone } = fixture(t)
  mkdirSync(join(dir, web[0], 'cobot-web'))
  run(['--deploy', ...relay, ...web], false)
  assert.ok(!existsSync(join(dir, relay[0], 'cobot-relay')))
  run(['--deploy', ...relay])
  assert.doesNotMatch(read(config), /COBOT_WEB_ORIGIN/)
  assert.ok(!existsSync(phone))
  assert.ok(!read(join(dir, 'requests.log')).includes(web[1]))
})

test('relay skill checks both hosts, deploys separate bundles and imports only on request', posix, t => {
  const { dir, run, output, profile, config, phone } = fixture(t)
  run(['--check', ...relay, ...web])
  assert.ok(!existsSync(config) && !existsSync(phone))
  run(['--deploy', ...relay, ...web])
  const initial = read(config)
  const token = initial.match(/^COBOT_RELAY_TOKEN=([a-f0-9]{64})$/m)[1]
  assert.match(initial, /^COBOT_WEB_ORIGIN=https:\/\/phone\.my-server\.org$/m)
  assert.match(read(phone), /^COBOT_RELAY_HOST=relay\.my-server\.org$/m)
  assert.doesNotMatch(read(phone), /TOKEN/)
  for (const host of [relay[0], web[0]]) assert.match(read(join(dir, host, 'docker.log')), /compose up /)
  run(['--verify', ...relay, ...web])
  const requests = read(join(dir, 'requests.log')).split('\n')
  for (const endpoint of ['https://relay.my-server.org/healthz', 'https://relay.my-server.org/',
    'https://relay.my-server.org/app.js', url, 'https://phone.my-server.org/'])
    assert.ok(requests.includes(endpoint), endpoint)
  writeFileSync(join(dir, web[0], 'cobot-web/phone/web/index.html'), '<html>Wrong relay</html>')
  run(['--verify', ...relay, ...web], false)
  run(['--deploy', ...relay, ...web], false)
  assert.ok(read(config) === initial)
  run(['--import', relay[0], web[1]], false)
  assert.ok(!existsSync(profile))
  run(['--import', ...relay])
  const saved = JSON.parse(read(profile))
  assert.ok(saved.token === token)
  assert.equal(saved.url, url)
  assert.equal(statSync(profile).mode & 0o777, 0o600)
  run(['--import', ...relay], false)
  assert.ok(!output().includes(token) && !read(join(dir, 'ssh.log')).includes(token))
})
