import { CryptoDigestAlgorithm, digest, getRandomValues } from 'expo-crypto'
import * as SecureStore from 'expo-secure-store'
import { Platform } from 'react-native'
import nacl from 'tweetnacl'
import { bytes, contact, hex, type Contact, type PhoneIdentity } from '../../src/mobile/protocol/identity'
import { openPhone } from './relay-client'

export { parseOffer } from '../../src/mobile/protocol/link'
export type { RelayClient } from './relay-client'
export type { Contact }

const key = 'cobot.remembered.v1'
const secure = { keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY }
const random = () => getRandomValues(new Uint8Array(32))
// The React Native constructor accepts extra request headers. The web build
// uses the browser's standard WebSocket API and its normal Origin check.
const NativeSocket = WebSocket as new (url: string, protocols: undefined,
  options: { headers: Record<string, string> }) => WebSocket

export const forgetDesktop = () => SecureStore.deleteItemAsync(key, secure)

async function stored() {
  const item = await SecureStore.getItemAsync(key, secure)
  if (!item) return
  const parsed = JSON.parse(item)
  if (parsed.contact.expiresAt <= Date.now()) {
    await forgetDesktop()
    return
  }
  return { contact: contact(parsed.contact, parsed.contact.url), seed: bytes(parsed.seed) }
}

export async function rememberedDesktop() {
  const entry = await stored()
  if (!entry) return
  try {
    const { fingerprint } = await identify(entry.seed)
    return { ...entry.contact, fingerprint }
  } finally { entry.seed.fill(0) }
}

async function identify(seed: Uint8Array): Promise<PhoneIdentity> {
  const pair = nacl.sign.keyPair.fromSeed(seed)
  pair.secretKey.fill(0)
  return {
    publicKey: hex(pair.publicKey),
    fingerprint: hex(new Uint8Array(await digest(CryptoDigestAlgorithm.SHA256, Uint8Array.from(pair.publicKey)))).slice(0, 16),
    async sign(message) {
      const identity = nacl.sign.keyPair.fromSeed(seed)
      try { return nacl.sign.detached(message, identity.secretKey) }
      finally { identity.secretKey.fill(0) }
    },
    async save(contact) {
      // A new registration replaces the previous shortcut only after approval.
      await SecureStore.setItemAsync(key, JSON.stringify({ contact, seed: hex(seed) }), secure)
    },
  }
}

export async function connectRelay(
  raw: string | Contact,
  onCode: (code: string, fingerprint?: string) => void,
  onClose: () => void,
  signal: AbortSignal,
  enroll = false,
) {
  let seed: Uint8Array | undefined
  if (typeof raw !== 'string') {
    const saved = await stored()
    if (!saved || saved.contact.url !== raw.url || saved.contact.room !== raw.room || saved.contact.hostKey !== raw.hostKey)
      throw Error('invalid_contact')
    seed = saved.seed
  } else if (enroll) {
    if (!await SecureStore.isAvailableAsync()) throw Error('identity_storage')
    seed = random()
  }
  try {
    return await openPhone(raw, onCode, onClose, signal, random,
      url => Platform.OS === 'web' ? new WebSocket(url) :
        new NativeSocket(url, undefined, { headers: { 'X-CoBot-Native': '1' } }),
      undefined, seed && await identify(seed))
  } finally { seed?.fill(0) }
}
