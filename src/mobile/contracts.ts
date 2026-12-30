export type Kind = 'lan' | 'tunnel' | 'relay'
export type Role = 'view' | 'control'
export type Binding = { version: string; resumeVersion?: string; workspaces: number; apps: string[]; control: boolean }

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
  'room', 'sendRoom', 'createBot', 'createGroup', 'cancelReply', 'cancelTask', 'result', 'logout'] as const
export type Route = typeof routes[number]
export type Operation = ReturnType<typeof parse>
export type Write = Exclude<Extract<Operation, { requestId: string }>, { action: 'result' }>
export type Outcome = 'accepted' | 'rejected' | 'uncertain' | 'stopping' | 'stopped'

function token(value: unknown) {
  check(typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value))
  return value
}

function id(value: unknown) {
  check(typeof value === 'string' && /^[a-zA-Z0-9_-]{16,80}$/.test(value))
  return value
}

function content(value: unknown, max: number) {
  check(typeof value === 'string' && value.length <= max && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f\ud800-\udfff]/u.test(value))
  return value.trim()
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
      only('workspaceId', 'cursor')
      return { action, workspaceId: id(input.workspaceId),
        ...(input.cursor !== undefined && { cursor: id(input.cursor) }) } as const
    case 'session':
      only('workspaceId', 'sessionId')
      return { action, workspaceId: id(input.workspaceId), sessionId: id(input.sessionId) } as const
    case 'room':
      only('roomId')
      return { action, roomId: id(input.roomId) } as const
    case 'createBot':
    case 'createGroup': {
      const name = content(input.name, 32)
      check(name && !/[@＠]/u.test(name))
      const requestId = id(input.requestId)
      if (action === 'createBot') {
        only('requestId', 'name', 'avatar', 'role', 'instructions', 'workspaceIds')
        const { avatar, workspaceIds = [], role = '', instructions = '' } = input
        check(typeof avatar === 'number' && Number.isInteger(avatar) && avatar >= 1 && avatar <= 5)
        check(Array.isArray(workspaceIds) && workspaceIds.length <= 256 && new Set(workspaceIds).size === workspaceIds.length)
        return { action, requestId, name, avatar, role: content(role, 120), instructions: content(instructions, 2400),
          workspaceIds: workspaceIds.map(id) } as const
      }
      only('requestId', 'name', 'members', 'goal')
      const { members, goal = '' } = input
      check(Array.isArray(members) && members.length >= 2 && members.length <= 6 && new Set(members).size === members.length)
      return { action, requestId, name, members: members.map(member => member === 'cobot' ? member : id(member)),
        goal: content(goal, 1200) } as const
    }
    case 'sendRoom':
    case 'sendSession':
    case 'send': {
      const text = content(input.text, 4000)
      check(text)
      if (action === 'sendRoom') {
        only('requestId', 'text', 'roomId', 'taskId', 'announceOnly')
        check(input.announceOnly === undefined || typeof input.announceOnly === 'boolean')
        check(!input.announceOnly || input.taskId === undefined)
        return { action, requestId: id(input.requestId), text, roomId: id(input.roomId),
          ...(input.announceOnly && { announceOnly: true }),
          ...(input.taskId !== undefined && { taskId: id(input.taskId) }) } as const
      }
      if (action === 'sendSession') {
        only('requestId', 'text', 'workspaceId', 'sessionId')
        return { action, requestId: id(input.requestId), text,
          workspaceId: id(input.workspaceId), sessionId: id(input.sessionId) } as const
      }
      only('requestId', 'text', 'context', 'saveTask', 'taskId')
      check(input.saveTask === undefined || input.saveTask === true)
      check(!input.saveTask || input.taskId === undefined)
      let context: { workspaceId?: string; threadId: string } | undefined
      if (input.context !== undefined) {
        const value = input.context
        check(value && typeof value === 'object' && !Array.isArray(value) &&
          Object.keys(value).every(key => key === 'workspaceId' || key === 'threadId'))
        const { workspaceId, threadId } = value as Record<string, unknown>
        check(typeof threadId === 'string' && /^[a-zA-Z0-9_-]{16,64}$/.test(threadId))
        context = { threadId, ...(workspaceId !== undefined && { workspaceId: id(workspaceId) }) }
      }
      return { action, requestId: id(input.requestId), text, ...(context && { context }),
        ...(input.taskId !== undefined && { taskId: id(input.taskId) }),
        ...(input.saveTask && { saveTask: true }) } as const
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
