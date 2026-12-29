import { randomUUID } from 'node:crypto'
import type { CoBot } from './cobot.ts'
import { check, field } from './cobot-ledger.ts'
import { inlineSources } from './cobot-links.ts'
import { compact, taskStatus } from './cobot-compact.ts'

export class PetAssistant {
  private cobot: CoBot

  constructor(cobot: CoBot) {
    this.cobot = cobot
  }

  async view(signal: AbortSignal) {
    const data = await this.cobot.petView(signal)
    signal.throwIfAborted()
    if (!data) return { enabled: false, running: false, messages: [], draft: '', tasks: [] }
    const tasks = data.tasks.map(task => {
      const status = taskStatus(task)
      const projects = task.projects.slice(0, 12).map(project => {
        const workspace = compact(('workspaceTitle' in project && project.workspaceTitle) || project.workspace, 80)
        return { workspace, title: compact(project.title || workspace, 160), status: project.status }
      })
      return { id: task.id, title: projects[0].title, status, active: task.active, projects }
    })
    return {
      enabled: true, running: data.running, draft: compact(data.draft ?? '', 8000, true), tasks,
      messages: data.messages.map(({ role, text, id, links, imageCount }) => {
        // The mini window has no separate details panel. Preserve the full
        // report and only move explicit sources within the authorized text.
        const body = compact(links ? inlineSources(text) : text)
        return { role, text: body, id, ...(imageCount && { imageCount }), ...(links && { links }) }
      }),
    }
  }

  async command(event: Record<string, unknown>, language: 'zh' | 'en', signal: AbortSignal) {
    signal.throwIfAborted()
    switch (event.type) {
      case 'drop':
        return this.cobot.drop(event.paths, signal)
      case 'send': {
        const result = await this.cobot.call({
          op: 'send', language, zone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          requestId: event.requestId ?? randomUUID(), text: event.text, files: event.files, images: event.images,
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
        await this.cobot.call(op === 'cancel' ? { op } : { op, taskId: field(event.id), viaPet: true }, signal)
        break
      }
      default:
        throw Error('invalid_input')
    }
    return {}
  }
}
