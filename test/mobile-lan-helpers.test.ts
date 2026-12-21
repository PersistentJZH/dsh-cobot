import assert from 'node:assert/strict'
import childProcess, { spawn, type SpawnOptions } from 'node:child_process'
import { X509Certificate } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from 'node:fs'
import { readdir } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import os from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { rootCertificates } from 'node:tls'
import { lanAddresses, prepareLanPem } from '../src/mobile/access/lan.ts'
import { revealCertificate } from '../src/mobile/access/reveal.ts'
import { tempDirectory } from './temp-directory.ts'

test('LAN suggestions prefer physical adapters, preserving order and eligibility within groups', t => {
  const privateIp = (n: number) => '10.0.0.' + n
  const entries = (...ids: number[]) => ids.map(n => ({ address: privateIp(n), family: 'IPv4', internal: false }))
  const mock = t.mock.method(os, 'networkInterfaces', () => ({
    utun1: entries(8), vpn: entries(9), docker0: entries(10, 1), 'VirtualBox Host-Only Ethernet': entries(11),
    office: entries(7), 'Wi-Fi': entries(3), enp0s3: entries(4), eth0: entries(5), en0: entries(1, 2),
    Ethernet: entries(6), vEthernet: entries(12), wg0: entries(13), vmnet1: entries(14),
    lo: [{ address: privateIp(15), family: 'IPv4', internal: true }],
    other: [{ address: '203.0.113.42', family: 'IPv4', internal: false }],
  }))
  syncBuiltinESMExports()
  t.after(() => { mock.mock.restore(); syncBuiltinESMExports() })
  assert.deepEqual(lanAddresses(), Array.from({ length: 14 }, (_, i) => privateIp(i + 1)))
  const cert = Buffer.from(rootCertificates[0])
  assert.throws(() => prepareLanPem('127.0.0.1', cert, Buffer.alloc(1)), /lan_address/)
  assert.throws(() => prepareLanPem(privateIp(1), cert, Buffer.alloc(1)), /lan_certificate/)
})

test('reveal exports only DER to private temporary folders, without opening the certificate', async t => {
  const root = tempDirectory('Bond ; $(test) ')
  const temp = t.mock.method(os, 'tmpdir', () => root)
  const calls: { program: string; args: string[]; options: SpawnOptions }[] = []
  let fail = false
  const launch = t.mock.method(childProcess, 'spawn', (program: string, args: string[], options: SpawnOptions) => {
    calls.push({ program, args, options })
    const child = Object.assign(new EventEmitter(), { unref() {} })
    queueMicrotask(() => {
      if (fail) return child.emit('error', Error('private path ' + root))
      child.emit('spawn')
      child.emit('close', 0)
    })
    return child
  })
  syncBuiltinESMExports()
  t.after(() => { temp.mock.restore(); launch.mock.restore(); syncBuiltinESMExports() })
  assert.equal(spawn, launch)
  t.mock.timers.enable({ apis: ['setTimeout'] })

  const ca = new X509Certificate(rootCertificates[0] + '\nPRIVATE MATERIAL MUST NOT BE EXPORTED')
  await assert.rejects(revealCertificate({ ca: true, raw: Buffer.from('bad') } as X509Certificate), { message: 'lan_reveal' })
  assert.equal(calls.length, 0)
  const first = revealCertificate(ca)
  await assert.rejects(revealCertificate(ca), { message: 'lan_reveal' })
  await first
  const [call] = calls
  const dir = process.platform === 'darwin' ? dirname(call.args[1]) : call.args[0]
  const file = join(dir, 'Memory-Bond-LAN-CA.cer')
  assert.equal(dirname(dir), root)
  assert.deepEqual(readdirSync(dir), ['Memory-Bond-LAN-CA.cer'])
  assert.deepEqual(readFileSync(file), ca.raw)
  assert.equal(call.options.shell, false)
  assert.equal(call.options.env?.BROWSER, undefined)
  if (process.platform === 'darwin') {
    assert.equal(call.program, '/usr/bin/open')
    assert.deepEqual(call.args, ['-R', file])
  } else {
    assert.equal(call.program, process.platform === 'win32' ? join(process.env.SystemRoot!, 'explorer.exe') : '/usr/bin/xdg-open')
    assert.deepEqual(call.args, [dir])
  }
  if (process.platform !== 'win32') {
    assert.equal(statSync(dir).mode & 0o777, 0o700)
    assert.equal(statSync(file).mode & 0o777, 0o600)
  }

  fail = true
  await assert.rejects(revealCertificate(ca), { message: 'lan_reveal' })
  assert.equal(readdirSync(root).length, 1)
  fail = false
  for (let i = 0; i < 3; i++) await revealCertificate(ca)
  assert.equal(existsSync(dir), false)
  const folders = readdirSync(root)
  assert.equal(folders.length, 3)
  const extra = join(root, folders[0], 'user-note.txt')
  writeFileSync(extra, 'keep')
  t.mock.timers.tick(10 * 60_000)
  for (let i = 0; i < 100 && (await readdir(root)).length > 1; i++) await new Promise(setImmediate)
  assert.deepEqual(readdirSync(root), [folders[0]])
  assert.deepEqual(readdirSync(dirname(extra)), ['user-note.txt'])
  assert.equal(readFileSync(extra, 'utf8'), 'keep')
})
