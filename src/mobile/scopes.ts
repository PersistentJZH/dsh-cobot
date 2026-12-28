import type { Session } from '../host.ts'
import type { ProjectMemory } from '../service.ts'
import { check, type Role, type Write } from './contracts.ts'

// Only the desktop deals in these identifiers. Each phone receives its own
// random handles for the subset approved by the owner.
export type Scopes = {
  cobot: boolean
  crew?: boolean
  /** Reading CoBot-assigned DSH sessions requires separate approval. */
  extendedSessions?: boolean
  sendCoBot: boolean
  sendSession: boolean
  cancelReply: boolean
  cancelTask: boolean
  fullAccess?: boolean
  projects?: string[]
  sessions?: string[]
}

type Grant = { role: Role; shareStats: boolean; shareWorkspaces: boolean; shareSessions: boolean }
type Access = Omit<Grant, 'shareStats'> & { scopes?: Scopes }
const fields = ['cobot', 'crew', 'extendedSessions', 'sendCoBot', 'sendSession', 'cancelReply', 'cancelTask',
  'fullAccess', 'projects', 'sessions']

function identifiers(value: unknown, max: number) {
  if (value === undefined) return
  check(Array.isArray(value) && value.length <= max)
  const ids = [...value]
  check(ids.every(id => typeof id === 'string' && /^[a-f0-9]{64}$/.test(id)) && new Set(ids).size === ids.length)
  return ids as string[]
}

// An omitted list opts into all eligible resources. An empty list grants none.
// A narrowed selection must never inherit the shared CoBot context or totals.
export function parseScopes(input: unknown, grant: Grant): Scopes | undefined {
  if (input === undefined) return
  check(input && typeof input === 'object' && !Array.isArray(input))
  check(Object.keys(input).every(key => fields.includes(key)))
  const data = input as Record<string, unknown>
  const { cobot, crew = false, extendedSessions = false, sendCoBot, sendSession, cancelReply, cancelTask,
    fullAccess = false } = data
  check(typeof crew === 'boolean' && (!crew || (cobot && grant.shareWorkspaces)))
  check(typeof cobot === 'boolean' && typeof sendCoBot === 'boolean' && typeof sendSession === 'boolean' &&
    typeof cancelReply === 'boolean' && typeof cancelTask === 'boolean' && typeof fullAccess === 'boolean')
  const projects = identifiers(data.projects, 256)
  const sessions = identifiers(data.sessions, 512)
  check(!projects || grant.shareWorkspaces)
  check(!grant.shareSessions || grant.shareWorkspaces)
  check(typeof extendedSessions === 'boolean')
  check(!(sessions || sendSession || extendedSessions) || grant.shareSessions)
  // In a limited grant, an omitted session list would include future assignments.
  check(!extendedSessions || !projects || sessions !== undefined)
  check(!(projects || sessions) || !cobot)
  check(cobot || !(grant.shareStats || sendCoBot || cancelReply || cancelTask))
  check(grant.role === 'control' || !(sendCoBot || sendSession || cancelReply || cancelTask))
  check(!fullAccess || sendCoBot || sendSession)
  return { cobot, sendCoBot, sendSession, cancelReply, cancelTask, fullAccess, ...(crew && { crew }),
    ...(extendedSessions && { extendedSessions }), ...(projects && { projects }), ...(sessions && { sessions }) }
}

export function permissions(device: Access) {
  const { scopes } = device
  const control = device.role === 'control'
  const cobot = !scopes || (scopes.cobot && !scopes.projects && !scopes.sessions)
  return {
    cobot,
    ...(cobot && device.shareWorkspaces && scopes?.crew === true && { crew: true }),
    ...(device.shareWorkspaces && device.shareSessions && scopes?.extendedSessions === true && { extendedSessions: true }),
    sendCoBot: control && cobot && scopes?.sendCoBot === true,
    sendSession: control && device.shareWorkspaces === true && device.shareSessions === true && scopes?.sendSession === true,
    cancelReply: control && cobot && scopes?.cancelReply === true,
    cancelTask: control && cobot && scopes?.cancelTask === true,
    fullAccess: control && scopes?.fullAccess === true,
  }
}

export function checkWrite(device: Access, action: Write['action']) {
  const allowed = permissions(device)
  if (action === 'sendRoom' || action === 'createBot' || action === 'createGroup') {
    check(allowed.crew && allowed.sendCoBot, 403, 'forbidden')
  } else check(allowed[action === 'send' ? 'sendCoBot' : action], 403, 'forbidden')
  return allowed
}

export function checkSelection(device: Access, project: string, key?: string) {
  const { projects, sessions } = device.scopes ?? {}
  check(device.shareWorkspaces && device.shareSessions && (!projects || projects.includes(project)) &&
    (key === undefined || !sessions || sessions.includes(key)), 403, 'forbidden')
}

// Conversation permissions never change the host's sandbox. Sending to a
// host already running without confinement needs a separate owner opt-in.
export function canPrompt(memory: ProjectMemory, session: Session | undefined, fullAccess: boolean, savedMode?: unknown) {
  const allowed = (mode: unknown) => mode === 'workspace-write' || (fullAccess && mode === 'danger-full-access')
  try {
    const policy = memory.ctx.get('sandboxPolicy')
    return memory.writable(session) && allowed(policy.resolve({}).mode) &&
      (session ? allowed(policy.resolve({ session }).mode) : savedMode === undefined || allowed(savedMode))
  } catch {
    return false
  }
}
