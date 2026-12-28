// A grant has its own random secret delivered only over the approved channel.
// It authenticates new, short-lived public keys. Never restart a counter on
// the old channel or fall back to an invitation on a failed reconnect.
import type nacl from 'tweetnacl'

type Box = typeof nacl.secretbox
export const hostRecoveryMs = 10 * 60_000
export type Resume = { url: string; room: string; key: string; expiresAt: number | null }

// Only an explicit null represents a grant without a deadline.
export function validGrantTime(expiresAt: unknown) {
  return expiresAt === null || (typeof expiresAt === 'number' && Number.isSafeInteger(expiresAt) && expiresAt > Date.now())
}

export function grantKey(hex: string, expiresAt: number | null) {
  if (typeof hex !== 'string' || !/^[a-f0-9]{64}$/.test(hex) || !validGrantTime(expiresAt)) throw Error('expired')
  return Uint8Array.from(hex.match(/../g)!, byte => parseInt(byte, 16))
}

// The request contains the fresh phone key. The answer binds that exact
// request to the fresh host key. The lengths distinguish the two directions.
export function wrapKeys(box: Box, key: Uint8Array, nonce: Uint8Array, phone: Uint8Array, host?: Uint8Array) {
  const message = new Uint8Array(host ? 64 : 32)
  message.set(phone)
  if (host) message.set(host, 32)
  const sealed = box(message, nonce, key)
  const frame = new Uint8Array(nonce.length + sealed.length)
  frame.set(nonce)
  frame.set(sealed, nonce.length)
  return frame
}

export function unwrapKeys(box: Box, key: Uint8Array, frame: Uint8Array, phone?: Uint8Array) {
  if (frame.length !== 24 + 16 + (phone ? 64 : 32)) throw Error('invalid_resume')
  const data = box.open(frame.subarray(24), frame.subarray(0, 24), key)
  if (!data || (phone && !phone.every((b, i) => b === data[i]))) throw Error('invalid_resume')
  return data.subarray(phone ? 32 : 0)
}
