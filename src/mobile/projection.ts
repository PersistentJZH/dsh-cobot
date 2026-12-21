import { randomUUID } from 'node:crypto'
import type { Bond } from '../bond.ts'
import { compact, taskStatus } from '../bond-compact.ts'

type Frame = ReturnType<Bond['mobile']['frame']>
type Snapshot = ReturnType<Bond['mobile']['snapshot']>

// Redact whole drafts, including any newly completed credential, before
// comparing prefixes. Never copy host objects or raw session identifiers.
function text(body: string, limit = 8000, tail = false) {
  const clean = body.replace(/(?:^|[\s(`"'（“：])(?:file:\/\/|[a-z]:[\\/]|~?\/)[^\s]+/giu, ' …')
  return compact(clean, limit, tail)
}

// One bounded cursor and target map per device. Only a full snapshot
// changes action targets. A missing or stale cursor always gets a snapshot.
export class Projection {
  private cursor?: string
  private frame?: Frame
  private snapshotAt = 0
  private reply?: string
  private tasks = new Map<string, string>()

  target(replyId: string) {
    return this.reply === replyId ? this.frame?.owner : undefined
  }

  task(taskId: string) {
    return this.tasks.get(taskId)
  }

  previous(cursor?: string) {
    if (cursor && cursor === this.cursor && performance.now() - this.snapshotAt < 7500) return this.frame
  }

  update(cursor: string | undefined, current: Frame, read: () => Snapshot) {
    const previous = this.previous(cursor)
    const draft = text(current.draft, 8000, true)
    const next = randomUUID()
    if (previous && previous.seq === current.seq && previous.owner === current.owner &&
      previous.key === current.key && draft.startsWith(previous.draft)) {
      this.cursor = next
      this.frame = { ...current, draft }
      return { cursor: next, append: draft.slice(previous.draft.length) }
    }

    const data = read()
    const messages = data.messages.flatMap(({ role, text: body }) =>
      role === 'user' || role === 'assistant' ? [{ role, text: text(body) }] : [])
    const previousIds = new Map([...this.tasks].map(([key, id]) => [id, key]))
    this.tasks.clear()
    const tasks = data.tasks.map(task => {
      const id = previousIds.get(task.id) ?? randomUUID()
      this.tasks.set(id, task.id)
      const first = task.projects[0]
      const title = first.title && first.title !== first.workspace ? text(first.title, 160) : 'Bond'
      return { id, title, status: taskStatus(task), cancellable: task.canCancel }
    })
    this.cursor = next
    this.snapshotAt = performance.now()
    if (this.frame?.owner !== current.owner) this.reply = current.owner === undefined ? undefined : randomUUID()
    this.frame = { ...current, draft }
    return { cursor: next, messages, tasks, draft, running: current.owner !== undefined, replyId: this.reply }
  }
}
