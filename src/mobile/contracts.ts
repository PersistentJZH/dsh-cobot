export type Kind = 'lan' | 'tunnel' | 'relay'
export type Role = 'view' | 'control'
export type Binding = { version: string; workspaces: number; apps: string[]; control: boolean }

export class MobileError extends Error {
  readonly status: number
  readonly code: string
  constructor(status: number, code: string) {
    super(code)
    this.status = status
    this.code = code
  }
}

export function check(value: unknown, status = 400, code = 'invalid_input'): asserts value {
  if (!value) throw new MobileError(status, code)
}

export const routes = ['pair/start', 'pair/finish', 'view', 'send', 'sessions', 'session', 'sendSession',
  'cancelReply', 'cancelTask', 'result', 'logout'] as const
export type Route = typeof routes[number]
export type Operation = ReturnType<typeof parse>
export type Write = Extract<Operation, { action: 'send' | 'sendSession' | 'cancelReply' | 'cancelTask' }>
export type Outcome = 'accepted' | 'rejected' | 'uncertain' | 'stopping' | 'stopped'

function token(value: unknown) {
  check(typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value))
  return value
}

function id(value: unknown) {
  check(typeof value === 'string' && /^[a-zA-Z0-9_-]{16,80}$/.test(value))
  return value
}

export function parse(action: Route, body: unknown) {
  check(body && typeof body === 'object' && !Array.isArray(body))
  const input = body as Record<string, unknown>
  function only(...keys: string[]) {
    check(Object.keys(input).every(key => keys.includes(key)))
  }
  switch (action) {
    case 'pair/start':
      only('invite')
      return { action, invite: token(input.invite) } as const
    case 'pair/finish':
      only('claim')
      return { action, claim: token(input.claim) } as const
    case 'view': {
      only('cursor', 'wait', 'active')
      const { wait, active, cursor } = input
      check((wait === undefined || typeof wait === 'boolean') && (active === undefined || typeof active === 'boolean'))
      return { action, wait, active, cursor: cursor === undefined ? undefined : id(cursor) } as const
    }
    case 'sessions':
      only('workspaceId')
      return { action, workspaceId: id(input.workspaceId) } as const
    case 'session':
      only('workspaceId', 'sessionId')
      return { action, workspaceId: id(input.workspaceId), sessionId: id(input.sessionId) } as const
    case 'sendSession':
    case 'send': {
      const { text } = input
      check(typeof text === 'string' && text.trim() && text.length <= 4000 &&
        !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ud800-\udfff]/u.test(text))
      if (action === 'sendSession') {
        only('requestId', 'text', 'workspaceId', 'sessionId')
        return { action, requestId: id(input.requestId), text: text.trim(),
          workspaceId: id(input.workspaceId), sessionId: id(input.sessionId) } as const
      }
      only('requestId', 'text', 'context')
      let context: { workspaceId?: string; threadId: string } | undefined
      if (input.context !== undefined) {
        const value = input.context
        check(value && typeof value === 'object' && !Array.isArray(value) &&
          Object.keys(value).every(key => key === 'workspaceId' || key === 'threadId'))
        const { workspaceId, threadId } = value as Record<string, unknown>
        check(typeof threadId === 'string' && /^[a-zA-Z0-9_-]{16,64}$/.test(threadId))
        context = { threadId, ...(workspaceId !== undefined && { workspaceId: id(workspaceId) }) }
      }
      return { action, requestId: id(input.requestId), text: text.trim(), ...(context && { context }) } as const
    }
    case 'cancelReply':
      only('requestId', 'replyId')
      return { action, requestId: id(input.requestId), replyId: id(input.replyId) } as const
    case 'cancelTask':
      only('requestId', 'taskId')
      return { action, requestId: id(input.requestId), taskId: id(input.taskId) } as const
    case 'result':
      only('requestId')
      return { action, requestId: id(input.requestId) } as const
    case 'logout':
      only()
      return { action } as const
  }
}
