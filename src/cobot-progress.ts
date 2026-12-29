import { human } from './conversation-search.ts'
import { messageText, type HostEvent } from './host.ts'

// Progress labels are always fixed. Private bot chat selects display fields
// separately in cobot-crew-details, without changing the main chat stream.
const tools = new Set([
  'web_search', 'web_fetch', 'memory_search', 'conversation_search', 'memory_read', 'memory_note',
  'memory_skill', 'cobot_workspace', 'cobot_execute', 'cobot_connector', 'cobot_task', 'cobot_schedule', 'cobot_notify', 'cobot_crew',
])
export const taskActions = ['list', 'save', 'start', 'delegate', 'integrate', 'results', 'cleanup', 'review', 'accept', 'ignore', 'resolve', 'later', 'follow', 'combine', 'history', 'restore', 'status', 'stop', 'continue', 'pause', 'resume', 'supplement', 'finish', 'cancel', 'plan']

function taskAction(args?: string) {
  if (!args) return
  try {
    return JSON.parse(args)?.action
  } catch {
    // A malformed invocation still has a generic task label.
  }
}

export function progressTool(name?: string, action?: string) {
  return { name: name && tools.has(name) ? name : 'other',
    ...(name === 'cobot_task' && { action: ['read', 'wait', 'await_user', ...taskActions].find(item => item === action) }) }
}

export function toolKind(name?: string): 'shell' | 'read' | 'edit' | 'search' | 'team' | 'test' | 'other' {
  switch (name) {
    case 'bash': case 'shell': case 'run_code': return 'shell'
    case 'read': case 'read_file': case 'list_directory': return 'read'
    case 'edit': case 'write': case 'write_file': case 'edit_file': case 'apply_patch': return 'edit'
    case 'grep': case 'glob': case 'search': case 'web_search': case 'web_fetch': return 'search'
    case 'team_task_create': case 'team_task_list': case 'team_task_update': case 'team_task_get':
    case 'spawn_agent': case 'send_message': case 'wait_agent': return 'team'
    case 'test': case 'run_tests': return 'test'
    default: return 'other'
  }
}

type Call = {
  name: string
  action?: string
  step?: number
  state: 'running' | 'done' | 'failed' | 'ended'
  ms?: number
}

// The newest running call takes precedence. Completing one parallel call
// reveals the next, even if the overall mood is still working.
export function toolActivity(calls: Call[]) {
  const call = calls.findLast(item => item.state === 'running')
  switch (call?.name) {
    case 'web_search':
    case 'web_fetch': return 'search'
    case 'memory_search':
    case 'memory_read':
    case 'conversation_search': return 'memory'
    case 'cobot_workspace': return 'file'
    case 'cobot_connector': return 'connector'
    case 'cobot_task':
      if (['list', 'status', 'results', 'history', 'read'].includes(call.action ?? '')) return 'check'
  }
  return 'working'
}

// Read only the interval preceding this visible reply, even across a page
// boundary. A steer starts a new interval, including during a silent check.
export function replyProgress(at: (seq: number) => HostEvent | undefined, end: number, finishedAt?: number,
  label: (name?: string, action?: string) => Pick<Call, 'name' | 'action'> = progressTool) {
  const calls: Call[] = []
  const results = new Map<string, { failed: boolean; time?: number }>()
  let count = 0, failed = 0, active = 0
  let step: number | undefined
  for (let i = end - 1; i >= 0; i--) {
    const event = at(i)
    if (!event || event.type === 'turn/start' || event.type === 'turn/end') return
    const { type, data, time } = event
    // Follow-up shortening and restoration replace older results. Their
    // call IDs can coincide with a real pending call in this turn.
    if (type === 'tool/result' && typeof event.surfaceOp === 'object') continue
    if (human(event) || (type === 'assistant/message' && messageText(data.message))) {
      if (!count && finishedAt !== undefined) return
      // DSH records step/start before admitting the user's input. Only
      // recover its number here, never calls made before a steer.
      if (step === undefined && finishedAt === undefined) {
        for (let j = i - 1; j >= 0; j--) {
          const prior = at(j)
          if (!prior || prior.type === 'turn/start' || prior.type === 'step/end') break
          if (prior.type === 'step/start') {
            step = prior.data.step
            break
          }
        }
      }
      return { start: time, finishedAt, step, count, failed, active, calls: calls.reverse() }
    }
    if (type === 'step/start' || type === 'tool/call' || type === 'assistant/message') step ??= data.step
    if (type === 'tool/result') {
      const id = data.message?.toolCallId ?? data.message?.source?.callId ?? data.callId
      if (id) results.set(id, { failed: !!(data.error || data.message?.isError), time })
    }
    if (type !== 'tool/call') continue
    const result = data.callId ? results.get(data.callId) : undefined
    if (data.callId) results.delete(data.callId)
    const state = result ? result.failed ? 'failed' : 'done' : finishedAt === undefined ? 'running' : 'ended'
    count++
    if (state === 'failed') failed++
    if (state === 'running') active++
    // Bound the payload of long investigations, keeping the newest calls.
    if (calls.length < 50) calls.push({
      ...label(data.name, data.name === 'cobot_task' ? taskAction(data.arguments) : undefined),
      step: data.step, state,
      ms: result?.time !== undefined && time !== undefined ? Math.max(0, result.time - time) : undefined,
    })
  }
}
