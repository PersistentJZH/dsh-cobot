import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'

test('local provisioning accepts a token on stdin only and never overwrites an existing profile', {
  skip: process.platform === 'win32',
}, t => {
  const home = mkdtempSync(join(tmpdir(), 'cobot-desktop-'))
  t.after(() => rmSync(home, { force: true, recursive: true }))
  const dir = join(home, 'profiles', 'desktop', 'cobot')
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const path = join(dir, 'mobile-relay.json')
  const script = fileURLToPath(new URL('../scripts/configure-mobile-relay.mjs', import.meta.url))
  const token = randomBytes(32).toString('hex')
  const url = 'wss://relay.my-server.org/v1/link'
  function run(address, input) {
    const result = spawnSync(process.execPath, [script, address], {
      env: { ...process.env, DSH_HOME: home }, input, encoding: 'utf8', timeout: 10000,
    })
    assert.ok(!(result.stdout + result.stderr).includes(token))
    return result.status
  }
  assert.equal(run('ws://relay.my-server.org/v1/link', token), 1)
  assert.equal(run(url, token + '\nextra'), 1)
  assert.ok(!existsSync(path))
  assert.equal(run(url, token + '\n'), 0)
  assert.equal(statSync(path).mode & 0o777, 0o600)
  assert.equal(run('wss://another.my-server.org/v1/link', token), 1)
  assert.deepEqual(JSON.parse(readFileSync(path, 'utf8')), { url, token })
})

test('relay setup selects an IP or DNS certificate without disclosing or replacing the token', {
  skip: process.platform === 'win32' && 'setup.sh targets POSIX servers',
}, t => {
  const dir = mkdtempSync(join(tmpdir(), 'cobot-setup-test-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  copyFileSync(new URL('../relay/setup.sh', import.meta.url), join(dir, 'setup.sh'))
  const env = join(dir, '.env')
  function run(site) {
    return spawnSync('sh', ['setup.sh', site], { cwd: dir, encoding: 'utf8', timeout: 10000 })
  }
  for (const host of ['127.0.0.1', '127.1', '010.0.0.1', '256.0.0.1', '100.65.1.1', '10.1.1.1',
    '169.254.1.1', '192.168.1.1', '198.51.100.3', 'https://invalid', 'relay.example.org']) {
    assert.equal(run(host).status, 1, host)
    assert.equal(existsSync(env), false)
  }
  for (const [site, mode] of [['8.8.8.8', 'ip'], ['relay.my-server.org', 'domain']]) {
    const result = run(site)
    assert.equal(result.status, 0)
    assert.equal(statSync(env).mode & 0o777, 0o600)
    const config = readFileSync(env, 'utf8')
    const values = Object.fromEntries(config.trim().split('\n').map(line => line.split('=')))
    assert.equal(values.COBOT_TLS_MODE, mode)
    assert.equal(values.COBOT_DOMAIN, site)
    assert.ok(/^[a-f0-9]{64}$/.test(values.COBOT_RELAY_TOKEN))
    assert.ok(!(result.stdout + result.stderr).includes(values.COBOT_RELAY_TOKEN))
    assert.equal(run(site).status, 1)
    assert.ok(readFileSync(env, 'utf8') === config)
    rmSync(env)
  }
})

test('rotate and compare server and desktop token IDs without displaying the credentials', {
  skip: process.platform === 'win32',
}, t => {
  const dir = mkdtempSync(join(tmpdir(), 'cobot-rotate-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  const file = join(dir, '.env')
  const desktopDir = join(dir, 'profiles', 'desktop', 'cobot')
  const profile = join(desktopDir, 'mobile-relay.json')
  mkdirSync(desktopDir, { recursive: true, mode: 0o700 })
  for (const name of ['setup.sh', 'token.sh']) copyFileSync(new URL('../relay/' + name, import.meta.url), join(dir, name))
  const bound = 'wss://relay.my-server.org/v1/link'
  const other = 'wss://other.my-server.org/v1/link'
  const script = fileURLToPath(new URL('../scripts/configure-mobile-relay.mjs', import.meta.url))
  const messages = []
  function run(cmd, args, input, expected = 0) {
    const result = spawnSync(cmd, args, { input, cwd: dir, encoding: 'utf8', timeout: 10000,
      env: { ...process.env, DSH_HOME: dir } })
    assert.equal(result.status, expected)
    messages.push(result.stdout + result.stderr)
    return result.stdout
  }
  const desktop = (...args) => run(process.execPath, [script, ...args[0]], args[1], args[2])
  const server = (...args) => run('sh', ['token.sh', ...args])
  const config = () => readFileSync(file, 'utf8')
  const token = () => config().match(/^COBOT_RELAY_TOKEN=(.+)$/m)[1]
  const id = text => text.match(/Configured token ID  ([0-9a-f]{12})/)[1]
  run('sh', ['setup.sh', 'relay.my-server.org', 'phone.my-server.org'])
  const initial = token()
  const before = config()
  assert.match(before, /^COBOT_WEB_ORIGIN=https:\/\/phone\.my-server\.org$/m)
  assert.equal(id(desktop([bound], initial)), id(server('status')))
  const newId = id(server('rotate', '--config-only'))
  const changed = token()
  assert.ok(changed !== initial)
  assert.ok(config() === before.replace(initial, changed))
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.notEqual(id(desktop(['--status'])), newId)
  desktop(['--rotate', other], changed, 1)
  desktop(['--rotate', bound], 'invalid', 1)
  assert.ok(JSON.parse(readFileSync(profile)).token === initial)
  assert.equal(id(desktop(['--rotate', bound], changed)), newId)
  assert.equal(id(desktop(['--status'])), id(server('status')))
  assert.equal(statSync(profile).mode & 0o777, 0o600)
  assert.ok(JSON.parse(readFileSync(profile)).token === changed)
  desktop(['--remove', other], '', 1)
  assert.ok(existsSync(profile))
  desktop(['--remove', bound])
  assert.ok(!existsSync(profile))
  for (const text of messages) assert.ok(!text.includes(initial) && !text.includes(changed))
})

test('standalone relay and web archives deploy independently, with an explicit WSS binding', {
  skip: process.platform === 'win32',
}, t => {
  const dir = mkdtempSync(join(tmpdir(), 'cobot-bundles-'))
  t.after(() => rmSync(dir, { force: true, recursive: true }))
  function run(cwd, cmd, args, status = 0) {
    const result = spawnSync(cmd, args, { cwd, encoding: 'utf8', timeout: 30000 })
    assert.equal(result.status, status, result.stderr)
  }
  const pack = fileURLToPath(new URL('../scripts/pack-relay.mjs', import.meta.url))
  run(dir, process.execPath, [pack, dir])
  const { version } = JSON.parse(readFileSync(new URL('../relay/package.json', import.meta.url)))
  for (const bundle of ['relay', 'web']) run(dir, 'tar', ['-xzf', 'cobot-' + bundle + '-' + version + '.tgz'])
  const phone = join(dir, 'phone')
  const relay = join(dir, 'relay')
  const read = (root, name) => readFileSync(join(root, name), 'utf8')
  for (const path of ['web', '.env', 'index.template.html']) assert.ok(!existsSync(join(relay, path)))
  for (const path of ['.env', 'main.js', 'server.js', 'token.sh', 'web/index.html']) assert.ok(!existsSync(join(phone, path)))
  assert.doesNotMatch(read(relay, 'compose.yaml'), /\/srv\/cobot/)
  assert.doesNotMatch(read(relay, 'Caddyfile'), /file_server|app\.js/)
  assert.doesNotMatch(read(phone, 'compose.yaml'), /COBOT_RELAY_TOKEN/)
  assert.match(read(phone, 'Caddyfile'), /connect-src wss:\/\/\{\$COBOT_RELAY_HOST\}/)
  run(phone, 'sh', ['setup.sh', 'phone.my-server.org'], 1)
  run(phone, 'sh', ['setup.sh', 'phone.my-server.org', 'bad/host'], 1)
  assert.ok(!existsSync(join(phone, '.env')))
  for (let i = 0; i < 2; ++i) run(phone, 'sh', ['setup.sh', 'phone.my-server.org', '8.8.8.8'])
  run(phone, 'sh', ['setup.sh', 'phone.my-server.org', 'other.my-server.org'], 1)
  assert.match(read(phone, 'web/index.html'), /<meta name="cobot-relay" content="wss:\/\/8\.8\.8\.8\/v1\/link">/)
  assert.ok(existsSync(join(phone, 'web/app.js')))
  assert.match(read(phone, '.env'), /^COBOT_RELAY_HOST=8\.8\.8\.8$/m)
  assert.doesNotMatch(read(phone, '.env'), /TOKEN/)
  assert.doesNotMatch(read(phone, 'web/index.html'), /cobot-device-trust/)
  rmSync(join(phone, '.env'))
  run(phone, 'sh', ['setup.sh', '8.8.8.8', '8.8.8.8'])
  assert.doesNotMatch(read(phone, 'web/index.html'), /cobot-device-trust/)
  run(phone, 'env', ['COBOT_DEVICE_TRUST=personal', 'sh', 'setup.sh', '8.8.8.8', '8.8.8.8'])
  assert.match(read(phone, 'web/index.html'), /<meta name="cobot-device-trust" content="personal">/)
  assert.doesNotMatch(read(phone, '.env'), /TOKEN/)
  run(relay, 'sh', ['setup.sh', '8.8.8.8', 'phone.my-server.org'])
  assert.match(read(relay, '.env'), /^COBOT_WEB_ORIGIN=https:\/\/phone\.my-server\.org$/m)
})
