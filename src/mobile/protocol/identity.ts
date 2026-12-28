// A remembered contact is public routing data plus the desktop's pinned
// Ed25519 public key. It never contains a lease, a pairing code or a permission.
import { relayURL } from './link.ts'

export type Contact = { url: string; room: string; hostKey: string; expiresAt: number; auto?: true }
export type PhoneIdentity = {
  publicKey: string
  fingerprint?: string
  auto?: true
  sign(message: Uint8Array): Promise<Uint8Array>
  save(contact: Contact): Promise<void>
}

export const hex = (data: Uint8Array) => Array.from(data, b => b.toString(16).padStart(2, '0')).join('')

export function bytes(value: unknown, length = 32) {
  if (typeof value !== 'string' || value.length !== 2 * length || !/^[a-f0-9]+$/.test(value)) throw Error('invalid_identity')
  return Uint8Array.from(value.match(/../g)!, pair => parseInt(pair, 16))
}

export function contact(value: Contact, url: string): Contact {
  if (value.url !== url || relayURL(url) !== url || typeof value.room !== 'string' ||
      !/^[A-Za-z0-9_-]{43}$/.test(value.room) || !Number.isSafeInteger(value.expiresAt) ||
      value.expiresAt <= Date.now() || (value.auto !== undefined && value.auto !== true)) throw Error('invalid_contact')
  bytes(value.hostKey)
  return { url, room: value.room, hostKey: value.hostKey, expiresAt: value.expiresAt, ...(value.auto && { auto: true }) }
}

// Bind device signatures to the exact pair of fresh encryption keys used by
// this connection. The desktop decides whether its approval still applies.
export function challenge(role: 'enroll' | 'host' | 'phone', url: string, room: string,
  phone: Uint8Array, host: Uint8Array) {
  return new TextEncoder().encode(JSON.stringify(['cobot-device-v1', role, url, room, hex(phone), hex(host)]))
}
