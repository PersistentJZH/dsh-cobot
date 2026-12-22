import { randomUUID } from 'node:crypto'
import type { Bond } from './bond.ts'
import { check, field } from './bond-ledger.ts'
import { inlineSources } from './bond-links.ts'
import { redact } from './redact.ts'

// Native panels receive text only. Bound each frame and strip control
// characters before sending data over the local pipe. Never forward raw
// journal entries, tool calls, attachments, or an exception's message.
function compact(input: string, limit = 8000, tail = false) {
  const text = redact(input).replace(/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/gu, '')
  if (text.length <= limit) return text
  const part = tail ? text.slice(1 - limit).replace(/^[\udc00-\udfff]/u, '')
    : text.slice(0, limit - 1).replace(/[\ud800-\udbff]$/u, '')
  return tail ? '…' + part : part + '…'
}

const priority = ['waiting', 'blocked', 'resume_required', 'uncertain', 'paused', 'running', 'queued', 'creating',
  'stopping', 'failed', 'unsent', 'stopped', 'ended', 'complete']

export class PetAssistant {
  private bond: Bond

  constructor(bond: Bond) {
    this.bond = bond
  }

  async view(signal: AbortSignal) {
    const data = await this.bond.petView(signal)
    signal.throwIfAborted()
    if (!data) return { enabled: false, running: false, messages: [], draft: '', tasks: [] }
    const tasks = data.tasks.map(task => {
      const status = task.status === 'active'
        ? priority.find(s => task.projects.some(p => p.status === s)) ?? task.status : task.status
      const projects = task.projects.slice(0, 12).map(project => {
        const workspace = compact(('workspaceTitle' in project && project.workspaceTitle) || project.workspace, 80)
        return { workspace, title: compact(project.title || workspace, 160), status: project.status }
      })
      return { id: task.id, title: projects[0].title, status, active: task.active, projects }
    })
    return {
      enabled: true, running: data.running, quiet: data.quiet, draft: compact(data.draft ?? '', 8000, true), tasks,
      messages: data.messages.map(({ role, text, id, links }) => {
        // The mini window has no separate details panel. Preserve the full
        // report and only move explicit sources within the authorized text.
        const body = compact(links ? inlineSources(text) : text)
        return { role, text: body, id, ...(links && { links }) }
      }),
    }
  }

  async command(event: Record<string, unknown>, language: 'zh' | 'en', signal: AbortSignal) {
    signal.throwIfAborted()
    switch (event.type) {
      case 'drop':
        return this.bond.drop(event.paths, signal)
      case 'send': {
        const result = await this.bond.call({
          op: 'send', language, zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          requestId: event.requestId ?? randomUUID(), text: event.text, files: event.files,
        }, signal)
        check(result.accepted !== false, 'unavailable')
        break
      }
      case 'cancel':
      case 'cancelTask': {
        // A hidden or stale panel cannot stop a heartbeat or another
        // workspace's task by replaying a previously visible identifier.
        const current = await this.view(signal)
        check(current.enabled, 'assistant_disabled')
        const op = event.type
        if (op === 'cancel') check(current.running, 'conflict')
        else check(current.tasks.some(t => t.id === event.id && t.active), 'conflict')
        await this.bond.call(op === 'cancel' ? { op } : { op, taskId: field(event.id), viaPet: true }, signal)
        break
      }
      default:
        throw Error('invalid_input')
    }
    return {}
  }
}
