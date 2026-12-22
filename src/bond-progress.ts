import { human } from './conversation-search.ts'
import { messageText, type HostEvent } from './host.ts'

// Only these fixed labels may cross the chat boundary. A tool name can
// itself be model-generated. Never forward arguments, ids or result text.
const tools = new Set([
  'web_search', 'web_fetch', 'memory_search', 'conversation_search', 'memory_read', 'memory_note',
  'memory_skill', 'bond_workspace', 'bond_connector', 'bond_task', 'bond_schedule', 'bond_notify',
])
export const taskActions = ['list', 'start', 'delegate', 'integrate', 'results', 'cleanup', 'review', 'accept', 'ignore', 'resolve', 'later', 'follow', 'combine', 'history', 'restore', 'status', 'stop', 'continue', 'pause', 'resume', 'finish', 'cancel', 'plan']

function taskAction(args?: string) {
  if (!args) return
  try {
    const action = JSON.parse(args)?.action
    return taskActions.find(item => item === action)
  } catch {
    // A malformed invocation still has a generic task label.
  }
}

type Call = {
  name: string
  action?: string
  step?: number
  state: 'running' | 'done' | 'failed' | 'ended'
  ms?: number
}

// Read only the interval preceding this visible reply, even across a page
// boundary. A steer starts a new interval, including during a silent check.
export function replyProgress(at: (seq: number) => HostEvent | undefined, end: number, finishedAt?: number) {
  const calls: Call[] = []
  const results = new Map<string, { failed: boolean; time?: number }>()
  let count = 0, failed = 0, active = 0
  let step: number | undefined
  for (let i = end - 1; i >= 0; i--) {
    const event = at(i)
    if (!event || event.type === 'turn/start' || event.type === 'turn/end') return
    const { type, data, time } = event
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
      name: data.name && tools.has(data.name) ? data.name : 'other',
      ...(data.name === 'bond_task' && { action: taskAction(data.arguments) }),
      step: data.step, state,
      ms: result?.time !== undefined && time !== undefined ? Math.max(0, result.time - time) : undefined,
    })
  }
}
