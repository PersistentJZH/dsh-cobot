// IndexedDB stores the non-exportable CryptoKey object, never a serialized
// private key or lease. Only use this on a trusted HTTPS origin.
// Scripts delivered by this origin can still use that key to request access.
import { bytes, contact, hex } from '../src/mobile/protocol/identity.ts'

function record(url, value, automaticOnly = false) {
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
        const request = value === undefined || automaticOnly ? store.get(url) : value === null ? store.delete(url) : store.put(value, url)
        if (automaticOnly) request.onsuccess = () => {
          if (request.result?.contact?.auto === true) store.delete(url)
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
export const forgetAutomatic = url => record(url, null, true)

export async function rememberedDesktop(url) {
  const entry = await record(url)
  if (!entry) return
  if (entry.contact?.expiresAt <= Date.now()) {
    await forgetDesktop(url)
    return
  }
  const { privateKey, publicKey } = entry
  if (privateKey?.extractable !== false || privateKey.type !== 'private' || privateKey.algorithm.name !== 'Ed25519') return
  const saved = contact(entry.contact, url)
  return { contact: saved, identity: await signer(url, privateKey, publicKey, saved.auto) }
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
