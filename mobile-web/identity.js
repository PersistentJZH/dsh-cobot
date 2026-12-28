// IndexedDB stores the non-exportable CryptoKey object, never a serialized
// private key or lease. Only use this on a trusted HTTPS origin.
// Scripts delivered by this origin can still use that key to request access.
import { bytes, contact, hex } from '../src/mobile/protocol/identity.ts'
import { validInbox } from '../mobile/src/inbox-cache.ts'

function record(url, value) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('cobot.devicetrust', 1)
    open.onupgradeneeded = () => open.result.createObjectStore('contacts')
    open.onerror = open.onblocked = () => reject(Error('identity_storage'))
    open.onsuccess = () => {
      const db = open.result
      try {
        const tx = db.transaction('contacts', value === undefined ? 'readonly' : 'readwrite')
        tx.onabort = () => reject(Error('identity_storage'))
        const store = tx.objectStore('contacts')
        const update = typeof value === 'function'
        const request = value === undefined || update ? store.get(url) : value === null ? store.delete(url) : store.put(value, url)
        if (update) request.onsuccess = () => {
          const next = value(request.result)
          if (next === null) store.delete(url)
          else if (next) store.put(next, url)
        }
        tx.oncomplete = () => resolve(request.result)
      } catch (error) {
        reject(error)
      } finally {
        db.close()
      }
    }
  })
}

export const forgetDesktop = url => record(url, null)
export const forgetAutomatic = url => record(url, entry => entry?.contact?.auto === true ? null : undefined)

// Attach the encrypted directory only to the exact approved identity. A late
// write must never recreate a forgotten contact or transfer names to a new one.
const encode = value => new TextEncoder().encode(JSON.stringify(value))
const binding = ({ contact: c, identity }) =>
  encode(['cobot.inbox.v1', c.url, c.room, c.hostKey, identity.publicKey, c.expiresAt])

export async function storeInbox(saved, cache, current) {
  const { contact: c, identity } = saved
  if (!c.auto) return
  let inbox
  if (cache) {
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt'])
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const data = await crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: binding(saved) }, key, encode(cache))
    inbox = { key, iv, data }
  }
  if (!current()) return
  await record(c.url, entry => {
    const prior = entry?.contact
    if (!current() || !prior?.auto || prior.url !== c.url || prior.room !== c.room ||
      prior.hostKey !== c.hostKey || prior.expiresAt !== c.expiresAt || entry.publicKey !== identity.publicKey) return
    if (inbox && validInbox(cache, c.expiresAt)) entry.inbox = inbox
    else delete entry.inbox
    return entry
  })
}

async function restoreInbox(saved, inbox) {
  if (!inbox || !saved.contact.auto) return
  try {
    const { key, iv, data } = inbox
    if (key?.extractable !== false || key.algorithm.name !== 'AES-GCM' || iv?.byteLength !== 12 ||
      !(data instanceof ArrayBuffer) || data.byteLength > 192 * 1024) return
    const decoded = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: binding(saved) }, key, data)
    const cache = JSON.parse(new TextDecoder().decode(decoded))
    if (validInbox(cache, saved.contact.expiresAt)) return cache
  } catch { /* A stale or unreadable directory must never prevent authentication. */ }
}

export async function rememberedDesktop(url) {
  const entry = await record(url)
  if (!entry) return
  if (entry.contact?.expiresAt <= Date.now()) {
    await forgetDesktop(url)
    return
  }
  const { privateKey, publicKey } = entry
  if (privateKey?.extractable !== false || privateKey.type !== 'private' || privateKey.algorithm.name !== 'Ed25519') return
  const info = contact(entry.contact, url)
  const saved = { contact: info, identity: await signer(url, privateKey, publicKey, info.auto) }
  return { ...saved, inbox: restoreInbox(saved, entry.inbox) }
}

async function signer(url, privateKey, publicKey, auto) {
  return {
    publicKey,
    ...(auto && { auto: true }),
    fingerprint: hex(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes(publicKey)))).slice(0, 16),
    async sign(message) {
      return new Uint8Array(await crypto.subtle.sign('Ed25519', privateKey, message))
    },
    save(value) {
      return record(url, { privateKey, publicKey, contact: contact(value, url) })
    },
  }
}

export async function newIdentity(url) {
  const pair = await crypto.subtle.generateKey('Ed25519', false, ['sign', 'verify'])
  if (pair.privateKey.extractable) throw Error('identity_storage')
  const publicKey = hex(new Uint8Array(await crypto.subtle.exportKey('raw', pair.publicKey)))
  return signer(url, pair.privateKey, publicKey, true)
}
