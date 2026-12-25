import { randomUUID } from 'node:crypto'
import { digest } from './domain.ts'
import { messageText, type HostEvent } from './host.ts'
import { bounded, redact, redactJson } from './redact.ts'

export type Workspace = { id: string; title: string; path: string }
type Input = Record<string, unknown>
type Receipt = { taskId: string; version: string }

// Receipt identity is local. Never add it to a tool result sent to the model.
export const receiptSources = new WeakMap<object, Receipt>()
export const grantKey = (w: Workspace) => digest(JSON.stringify([w.id, w.path]))

function truncate(clean: string, limit: number) {
  const part = bounded(clean, limit)
  return part.length === clean.length ? clean : part + '…'
}
const excerpt = (text: string, limit: number) => truncate(redact(text), limit)
const field = (value: unknown, limit = 128) => typeof value === 'string' && value ? excerpt(value, limit) : undefined

// Tool identifiers are display text, never translation keys or commands.
export function toolIdentifier(name?: string) {
  if (typeof name === 'string' && /^[\p{L}\p{N}_][\p{L}\p{N}_.:/-]{0,127}$/u.test(name) && redact(name) === name) return name
}

// Project arguments and output stay in DSH. Only read public text blocks
// from the verified call/result pair when the owner opens this row.
export function projectToolOutput(call: HostEvent, result?: HostEvent) {
  let parameters: string | undefined
  const args = call.data.arguments
  if (args) {
    try { parameters = truncate(redactJson(JSON.parse(args)), 800) }
    catch { /* A malformed argument string is not safe to display. */ }
  }
  const text = messageText(result?.data.message)
  return { parameters, ...(text && { output: excerpt(text, 1200) }) }
}

// Copy only the fields used by the private chat. In particular, the closing
// reply already has its own message and never belongs in an expandable row.
export function toolDetail(name: string, value: unknown, spaces: Workspace[]): ToolDetail | undefined {
  if (!value || typeof value !== 'object' || !spaces.length) return
  const args = value as Input
  const workspace = spaces.find(w => w.id === args.workspace)
  if (args.workspace !== undefined && !workspace) return
  const offset = Number.isSafeInteger(args.offset) ? Number(args.offset) : undefined
  const base = { id: randomUUID(), grants: (workspace ? [workspace] : spaces).map(grantKey),
    workspace: field(workspace?.title), offset }
  if (name === 'cobot_workspace' && workspace && typeof args.path === 'string') {
    if (/^(?:[\\/]|[a-z]:)|(?:^|[\\/])\.\.(?:[\\/]|$)/iu.test(args.path)) return
    return { ...base, path: field(args.path, 400) }
  }
  if (name !== 'cobot_task') return
  return { ...base, scope: field(args.scope), query: field(args.query, 160),
    title: field(args.title), brief: field(args.brief, 4000), model: field(args.model) }
}

export type ToolDetail = {
  id: string
  grants: string[]
  workspace?: string
  offset?: number
  path?: string
  scope?: string
  query?: string
  title?: string
  brief?: string
  model?: string
  output?: string
  status?: string
  kind?: 'file' | 'directory'
  receipt?: Receipt
  nextOffset?: number
}

export function toolOutput(detail: ToolDetail, name: string, action: string | undefined, value: unknown) {
  if (!value || typeof value !== 'object') return
  const data = value as Input
  if (typeof data.error === 'string') {
    if (/^[a-z_]{1,64}$/.test(data.error)) detail.output = data.error
    return
  }
  if (Number.isSafeInteger(data.nextOffset)) detail.nextOffset = Number(data.nextOffset)
  if (action === 'read' || action === 'results') {
    detail.receipt = receiptSources.get(value)
    if (!detail.receipt) return
  }
  if (typeof data.text === 'string' && (name === 'cobot_workspace' || action === 'read')) {
    if (name === 'cobot_workspace') detail.kind = 'file'
    detail.output = excerpt(data.text, 1200)
  } else if (name === 'cobot_workspace' && Array.isArray(data.files)) {
    detail.kind = 'directory'
    detail.output = excerpt(data.files.join('\n'), 1200)
  } else if (name === 'cobot_task') {
    const { workspaces, tasks, executionModels, results, status } = data
    if (action === 'list' || action === 'results') {
      const lines: string[] = []
      if (Array.isArray(workspaces)) {
        detail.scope = Array.isArray(tasks) ? 'all' : 'workspaces'
        for (const w of workspaces) lines.push(w.title)
      }
      if (Array.isArray(tasks)) for (const task of tasks) lines.push(task.goal)
      if (Array.isArray(executionModels))
        for (const m of executionModels) lines.push([m.model, m.provider].filter(Boolean).join(' · '))
      if (Array.isArray(results))
        for (const r of results) lines.push([r.title || r.workspace, r.answer].filter(Boolean).join('\n'))
      detail.output = excerpt(lines.join('\n'), 1200)
    } else if (action === 'review' && typeof data.canMerge === 'boolean') {
      detail.output = redactJson({ canMerge: data.canMerge, reason: field(data.reason), confirmation: field(data.confirmation) })
    } else if (typeof status === 'string' && ['queued', 'running', 'complete', 'failed', 'stopped'].includes(status)) {
      detail.status = status
    } else if (data.dispatched === true) detail.status = 'crew.dispatched'
    else if (data.supplemented === true) detail.status = 'crew.supplemented'
    else if (data.finished === true) detail.status = 'ended'
    else if (data.waiting === true) detail.status = 'crew.phase.awaiting_user'
    else if (data.existing === true) detail.status = 'crew.existing'
  }
}
