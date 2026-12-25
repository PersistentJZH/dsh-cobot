import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createPrivateKey, X509Certificate } from 'node:crypto'
import { chmodSync, existsSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { prepareAutomatic } from '../src/mobile/access/automatic.ts'
import { tempDirectory } from './temp-directory.ts'

const ip = '10.0.1.7'
function local(t: TestContext) {
  const adapter = t.mock.method(os, 'networkInterfaces', () => ({
    en0: [{ family: 'IPv4', address: ip, internal: false, mac: '00:00:00:00:00:01' }],
  }))
  syncBuiltinESMExports()
  t.after(() => { adapter.mock.restore(); syncBuiltinESMExports() })
  return tempDirectory('mobile-certificate-')
}

test('only a scoped issuer key persists, with private permissions and unique server keys per start', async t => {
  const base = local(t)
  const folder = join(base, 'mobile-lan')
  await assert.rejects(prepareAutomatic(base, '10.0.1.8'), /lan_address/)
  assert.equal(existsSync(folder), false)
  const [first, second] = await Promise.all([prepareAutomatic(base, ip), prepareAutomatic(base, ip)])
  assert.equal(first.root.fingerprint256, second.root.fingerprint256)
  assert.deepEqual(readdirSync(folder), ['issuer.json'])
  const path = join(folder, 'issuer.json')
  if (process.platform !== 'win32') {
    assert.equal(statSync(folder).mode & 511, 0o700)
    assert.equal(statSync(path).mode & 511, 0o600)
  }
  const data = JSON.parse(readFileSync(path, 'utf8'))
  const key = createPrivateKey(data.pem)
  assert.equal(first.root.checkPrivateKey(key), false)
  assert.equal(new X509Certificate(data.issuer).checkPrivateKey(key), true)
  assert.ok(!JSON.stringify(data).includes(first.options.key.toString().split('\n')[1]))
  assert.ok(!first.options.key.equals(second.options.key))
  const [leaf, issuer] = first.options.cert.toString().match(/-----BEGIN CERTIFICATE-----[^]+?-----END CERTIFICATE-----/g)
  const server = new X509Certificate(leaf)
  assert.equal(server.checkIP(ip), ip)
  assert.equal(server.checkIP('10.0.1.9'), undefined)
  assert.deepEqual(server.keyUsage, ['1.3.6.1.5.5.7.3.1'])
  assert.ok(+server.validToDate < Date.now() + 31 * 86400000)
  if (process.platform === 'darwin') {
    // Apple TLS server trust evaluation with an explicit anchor. No keychain
    // import, network lookup, global trust changes or certificate bypass.
    const paths = [leaf, issuer, first.root.toString()].map((cert, i) => {
      const file = join(base, i + '.cer')
      writeFileSync(file, new X509Certificate(cert).raw)
      return file
    })
    execFileSync('/usr/bin/security', ['verify-cert', '-q', '-N', '-L', '-p', 'ssl', '-n', ip,
      '-c', paths[0], '-c', paths[1], '-r', paths[2]])
  }
  const other = await prepareAutomatic(tempDirectory('other-profile-'), ip)
  assert.notEqual(other.root.fingerprint256, first.root.fingerprint256)
  if (process.platform !== 'win32') {
    chmodSync(path, 0o644)
    await assert.rejects(prepareAutomatic(base, ip), /lan_automatic/)
    chmodSync(path, 0o600)
  }
  writeFileSync(path, 'corrupt')
  await assert.rejects(prepareAutomatic(base, ip), /lan_automatic/)
  assert.equal(readFileSync(path, 'utf8'), 'corrupt')
})

test('automatic TLS rejects symbolic links and renews expired trust anchors locally', async t => {
  const base = local(t)
  const first = await prepareAutomatic(base, ip)
  const clock = t.mock.method(Date, 'now', () => +first.root.validToDate + 1)
  assert.equal(first.valid(), false)
  const next = await prepareAutomatic(base, ip)
  assert.notEqual(next.root.fingerprint256, first.root.fingerprint256)
  assert.ok(next.valid())
  clock.mock.restore()
  if (process.platform !== 'win32') {
    const linked = tempDirectory('linked-profile-')
    symlinkSync(join(base, 'mobile-lan'), join(linked, 'mobile-lan'))
    await assert.rejects(prepareAutomatic(linked, ip), /lan_automatic/)
  }
})
