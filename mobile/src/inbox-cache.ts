import type { LiveView } from './LiveScreen'

// A recovery list is never a LiveView. It has no route handles, actions,
// membership lists, message previews, tasks, drafts or permission flags.
type CachedRoom = {
  type: 'main' | 'direct' | 'group'
  name: string
  at?: number
  avatar?: number
  pinned?: boolean
}

export type InboxCache = {
  savedAt: number
  expiresAt: number
  rooms: CachedRoom[]
  workspaces: string[]
}

const lifetime = 24 * 60 * 60 * 1000
const label = (name: unknown) => typeof name === 'string' ? Array.from(name.trim()).slice(0, 80).join('') : ''
const time = (at?: number) => at && Number.isSafeInteger(at) && at > 0 ? { at } : {}

export function inboxCache(view: LiveView, until?: number): InboxCache | undefined {
  const savedAt = Date.now()
  const expiresAt = Math.min(savedAt + lifetime, view.expiresAt ?? Infinity, until ?? Infinity)
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= savedAt) return
  const rooms: CachedRoom[] = []
  if (view.permissions?.cobot !== false) {
    rooms.push({ type: 'main', name: label(view.avatar?.name) || 'CoBot', pinned: true, ...time(view.messages.at(-1)?.at) })
    if (view.permissions?.crew) {
      for (const { type, name, avatar, pinned, at } of view.rooms ?? []) {
        if ((type !== 'direct' && type !== 'group') || !label(name)) continue
        rooms.push({ type, name: label(name), ...time(at),
          ...(avatar && Number.isInteger(avatar) && avatar >= 1 && avatar <= 5 && { avatar }),
          ...(pinned === true && { pinned }) })
      }
    }
  }
  rooms.sort((a, b) => Number(!!b.pinned) - Number(!!a.pinned) || (b.at ?? 0) - (a.at ?? 0))
  const workspaces = (view.workspaces ?? []).slice(0, 256).map(w => label(w.name)).filter(Boolean)
  if (rooms.length || workspaces.length) return { savedAt, expiresAt, rooms: rooms.slice(0, 128), workspaces }
}

export function validInbox(cache: InboxCache, until: number) {
  const now = Date.now()
  return cache && Number.isSafeInteger(cache.savedAt) && cache.savedAt <= now &&
    Number.isSafeInteger(cache.expiresAt) && now < cache.expiresAt &&
    cache.expiresAt <= Math.min(until, cache.savedAt + lifetime) &&
    Array.isArray(cache.rooms) && cache.rooms.length <= 128 &&
    cache.rooms.every(r => r && ['main', 'group', 'direct'].includes(r.type) && !!label(r.name) &&
      (r.at === undefined || Number.isSafeInteger(r.at)) &&
      (r.avatar === undefined || Number.isInteger(r.avatar) && r.avatar >= 1 && r.avatar <= 5)) &&
    Array.isArray(cache.workspaces) && cache.workspaces.length <= 256 && cache.workspaces.every(w => !!label(w))
}
