import type { LiveMessage } from './LiveScreen'

type Write = 'sendSession' | 'sendRoom' | 'createBot' | 'createGroup'
type Request = (action: Write | 'sessions' | 'session' | 'room' | 'result', data: Record<string, unknown>) => Promise<unknown>
type List = {
  sessions: {
    id: string
    title: string
    running: boolean
    at?: number
    readOnly?: boolean
    source?: 'cobot'
    worktree?: boolean
    archived?: boolean
  }[]
  next?: string
}
type Conversation = { messages: LiveMessage[]; running: boolean; draft?: string }
type Page = Conversation & { writable: boolean; title: string }
type Receipt = { status: 'accepted' | 'rejected' | 'uncertain'; roomId?: string }
export type NewBot = { name: string; avatar: number; role?: string; instructions?: string; workspaceIds?: string[] }
export type NewGroup = { name: string; members: string[]; goal?: string }

function outcome(value: unknown): Receipt {
  const receipt = value as Receipt | undefined
  return receipt?.status === 'accepted' || receipt?.status === 'rejected' ? receipt : { status: 'uncertain' }
}

// Bind each operation to a single authenticated connection. A response lost
// to a change of network permits a receipt lookup, never a second send.
export function sessionActions(connection: () => Request, randomId: () => string) {
  async function write(action: Write, data: Record<string, unknown>): Promise<Receipt> {
    const request = connection()
    const requestId = randomId()
    try {
      return outcome(await request(action, { ...data, requestId }))
    } catch (error) {
      const e = error as { code?: string; status?: number }
      if ([400, 401, 403, 409, 413, 429].includes(e?.status ?? 0) ||
        ['forbidden', 'conflict', 'rate_limit', 'invalid_input', 'read_only', 'revoked'].includes(e?.code ?? ''))
        return { status: 'rejected' }
      try {
        return outcome(await request('result', { requestId }))
      } catch {
        return { status: 'uncertain' }
      }
    }
  }
  return {
    async sessions(workspaceId: string, cursor?: string) {
      return await connection()('sessions', { workspaceId, ...(cursor && { cursor }) }) as List
    },
    async session(workspaceId: string, sessionId: string) {
      return await connection()('session', { workspaceId, sessionId }) as Page
    },
    async sendSession(workspaceId: string, sessionId: string, text: string) {
      return (await write('sendSession', { workspaceId, sessionId, text: text.trim() })).status
    },
    async room(roomId: string) {
      return await connection()('room', { roomId }) as Conversation
    },
    async sendRoom(roomId: string, text: string, taskId?: string, announceOnly?: boolean) {
      return (await write('sendRoom', { roomId, text: text.trim(), taskId, ...(announceOnly && { announceOnly }) })).status
    },
    createBot: (bot: NewBot) => write('createBot', bot),
    createGroup: (group: NewGroup) => write('createGroup', group),
  }
}
