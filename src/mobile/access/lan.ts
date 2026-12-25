import { createPrivateKey, X509Certificate } from 'node:crypto'
import { constants } from 'node:fs'
import { open } from 'node:fs/promises'
import type { ServerOptions } from 'node:https'
import { isIPv4 } from 'node:net'
import { networkInterfaces } from 'node:os'
import { isAbsolute } from 'node:path'
import { createSecureContext } from 'node:tls'

export type LanConfig = { address: string; hostname?: string; certPath: string; keyPath: string }

// Interface labels are only a hint for the initial selection. Keep the OS
// order within each group and let the owner select any eligible address.
function preference(name: string) {
  if (/vpn|virtual|wireguard|tailscale|zerotier|hyper-v|vmware|虚拟/i.test(name) ||
    /^(?:u?tun|tap|wg|ppp|docker|veth|vmnet|vbox|bridge|br[-\d]|zt)/i.test(name)) return 3
  if (name === 'en0') return 0
  return /^(?:en[\dopsx]|eth|wl|wi-?fi|wireless|以太网|无线)/i.test(name) ? 1 : 2
}

// Keep the interface identity as well as the RFC 1918 address. An address can
// migrate to another adapter while the computer is asleep.
function adapters() {
  const addresses = new Map<string, string>()
  const interfaces = Object.entries(networkInterfaces()).sort(([a], [b]) => preference(a) - preference(b))
  for (const [name, records] of interfaces) {
    for (const { address, family, internal, mac } of records ?? []) {
      if (internal || family !== 'IPv4' || !isIPv4(address) || addresses.has(address)) continue
      if (/^(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\./.test(address))
        addresses.set(address, name + '/' + mac)
    }
  }
  return addresses
}

export function lanAddresses() {
  try { return [...adapters().keys()] } catch { return [] }
}

async function pem(path: string) {
  if (!isAbsolute(path)) throw Error('lan_certificate')
  const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
  try {
    const stat = await file.stat()
    if (!stat.isFile() || !stat.size || stat.size > 128 * 1024) throw Error('lan_certificate')
    return await file.readFile()
  } finally {
    await file.close()
  }
}

function target(address: string, hostname?: string) {
  const adapter = adapters().get(address)
  const name = (hostname?.trim() || address).toLowerCase()
  if (!adapter || (name !== address && (
    name.length > 253 || /(?:^|\.)(?:localhost|\d+|0x[\da-f]*)$/.test(name) ||
    !name.split('.').every(s => /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/.test(s))
  ))) throw Error('lan_address')
  return { address, adapter, name }
}

export async function prepareLan({ address, hostname, certPath, keyPath }: LanConfig) {
  const endpoint = target(address, hostname)
  const [cert, key] = await Promise.all([pem(certPath), pem(keyPath)]).catch(() => { throw Error('lan_certificate') })
  return validate(endpoint, cert, key)
}

export function prepareLanPem(address: string, cert: Buffer, key: Buffer) {
  return validate(target(address), cert, key)
}

function validate({ address, adapter, name }: ReturnType<typeof target>, cert: Buffer, key: Buffer) {
  try {
    if (cert.length > 128 * 1024 || key.length > 128 * 1024) throw Error()
    const chain = cert.toString('ascii').match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g)
      ?.map(block => new X509Certificate(block))
    if (!chain?.length) throw Error()
    const leaf = chain[0]
    if (!(isIPv4(name) ? leaf.checkIP(name) : leaf.checkHost(name, { subject: 'never' })) ||
      !leaf.checkPrivateKey(createPrivateKey(key))) throw Error()

    const from = Math.max(...chain.map(c => +c.validFromDate))
    const until = Math.min(...chain.map(c => +c.validToDate))
    const valid = () => {
      const now = Date.now()
      try { return now >= from && now < until && adapters().get(address) === adapter }
      catch { return false }
    }
    const options: ServerOptions = { cert, key, minVersion: 'TLSv1.2', handshakeTimeout: 5000 }
    createSecureContext(options)
    if (!valid()) throw Error()
    return { hostname: name, options, valid }
  } catch {
    throw Error('lan_certificate')
  }
}
