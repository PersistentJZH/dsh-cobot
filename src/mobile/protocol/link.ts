// Shared wire format. This module intentionally has no host, Expo or network imports.
export const upLimit = 32 * 1024
export const downLimit = 2 * 1024 * 1024
export const phoneActions = ['send', 'sessions', 'session', 'sendSession', 'room', 'sendRoom', 'createBot', 'createGroup',
  'result', 'activity', 'logout'] as const
export type PhoneAction = typeof phoneActions[number]

export function relayURL(value: unknown) {
  if (typeof value !== 'string' || value.length > 320 ||
      !/^wss:\/\/[a-zA-Z0-9.-]+(?::[1-9]\d{0,4})?\/v1\/link$/.test(value)) throw Error('relay_config')
  const url = new URL(value)
  // Only canonical literals. WHATWG normalizes short, octal and hex forms.
  if (url.href !== value.toLowerCase().replace(':443/', '/')) throw Error('relay_config')
  if (/^[0-9.]+$/.test(url.hostname)) {
    const [a, b, c] = url.hostname.split('.').map(Number)
    if (a === 0 || a === 10 || a === 127 || a >= 224 ||
        (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
        (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
        (a === 203 && b === 0 && c === 113)) throw Error('relay_config')
  } else if (!/\.[a-z][a-z0-9-]*$/i.test(url.hostname) || url.hostname.length > 253 || !url.hostname.split('.').every(label =>
    /^[a-z\d](?:[a-z\d-]{0,61}[a-z\d])?$/i.test(label))) throw Error('relay_config')
  return url.href
}

export function formatOffer(url: string, room: string, publicKey: Uint8Array, invite: string) {
  const hex = Array.from(publicKey, byte => byte.toString(16).padStart(2, '0')).join('')
  return ['cobot1', url, room, hex, invite].join('|')
}

export function parseOffer(raw: string) {
  if (typeof raw !== 'string' || raw.length > 550) throw Error('invalid_offer')
  const [version, address, room, hex, invite, extra] = raw.trim().split('|')
  if (version !== 'cobot1' || extra !== undefined || !/^[0-9a-f]{64}$/.test(hex) ||
      ![room, invite].every(value => /^[a-zA-Z0-9_-]{43}$/.test(value))) throw Error('invalid_offer')
  return { url: relayURL(address), room, invite,
    publicKey: Uint8Array.from(hex.match(/../g)!, pair => parseInt(pair, 16)) }
}

type Bytes = Uint8Array
type NaCl = {
  scalarMult(secret: Bytes, peer: Bytes): Bytes
  box: {
    before(peer: Bytes, secret: Bytes): Bytes
    after(data: Bytes, nonce: Bytes, key: Bytes): Bytes
    open: { after(data: Bytes, nonce: Bytes, key: Bytes): Bytes | null }
  }
}

// Each invitation gets a fresh desktop key pair, each scan a fresh phone key
// pair. An ordered WebSocket uses implicit nonces. No key reuse or resumption.
export function channel(nacl: NaCl, side: 'host' | 'phone', secret: Bytes, peer: Bytes) {
  const shared = nacl.scalarMult(secret, peer)
  if (!shared.some(byte => byte !== 0)) throw Error('invalid_peer')
  shared.fill(0)
  const key = nacl.box.before(peer, secret)
  const host = side === 'host'
  let sent = 0, received = 0, closed = false
  function nonce(toPhone: boolean, count: number) {
    if (closed || count > 0xffffffff) throw Error('closed')
    const bytes = new Uint8Array(24)
    bytes[0] = toPhone ? 1 : 2
    new DataView(bytes.buffer).setUint32(20, count)
    return bytes
  }
  return {
    seal(message: object) {
      const body = new TextEncoder().encode(JSON.stringify(message))
      if (body.length + 16 > (host ? downLimit : upLimit)) throw Error('too_large')
      // Copy just the returned view. Native WebSockets may serialize the whole backing buffer.
      return Uint8Array.from(nacl.box.after(body, nonce(host, sent++), key))
    },
    open(frame: Bytes) {
      if (frame.length > (host ? upLimit : downLimit)) throw Error('too_large')
      const body = nacl.box.open.after(frame, nonce(!host, received++), key)
      if (!body) throw Error('invalid_frame')
      const obj = JSON.parse(new TextDecoder().decode(body))
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw Error('invalid_frame')
      return obj
    },
    close() { closed = true; key.fill(0) },
  }
}
