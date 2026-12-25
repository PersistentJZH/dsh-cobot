import type { LiveMessage } from './LiveScreen'

type Request = (action: 'sessions' | 'session' | 'sendSession' | 'result', data: Record<string, string>) => Promise<unknown>
type List = { sessions: { id: string; title: string; running: boolean; at?: number }[] }
type Page = { messages: LiveMessage[]; running: boolean; writable: boolean; title: string; draft?: string }
type Outcome = 'accepted' | 'rejected' | 'uncertain'

// Bind each operation to a single authenticated connection. A response lost
// to a change of network permits a receipt lookup, never a second send.
export function sessionActions(connection: () => Request, randomId: () => string) {
  return {
    async sessions(workspaceId: string) {
      return await connection()('sessions', { workspaceId }) as List
    },
    async session(workspaceId: string, sessionId: string) {
      return await connection()('session', { workspaceId, sessionId }) as Page
    },
    async sendSession(workspaceId: string, sessionId: string, text: string): Promise<Outcome> {
      const request = connection()
      const requestId = randomId()
      const outcome = (value: unknown) => {
        const status = (value as { status?: string })?.status
        return status === 'accepted' || status === 'rejected' ? status : 'uncertain'
      }
      try {
        return outcome(await request('sendSession', { requestId, workspaceId, sessionId, text: text.trim() }))
      } catch (error) {
        const e = error as { code?: string; status?: number }
        if ([400, 401, 403, 409, 413, 429].includes(e?.status ?? 0) ||
          ['forbidden', 'conflict', 'rate_limit', 'invalid_input', 'read_only', 'revoked'].includes(e?.code ?? ''))
          return 'rejected'
        try {
          return outcome(await request('result', { requestId }))
        } catch {
          return 'uncertain'
        }
      }
    },
  }
}
