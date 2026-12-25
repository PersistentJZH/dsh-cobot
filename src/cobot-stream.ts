import type { Agent } from './host.ts'

// DSH publishes attempt frames separately from the durable session journal.
// Never retain the original chunks: reasoning and tool arguments are private.
type Chunk = {
  type: string
  index: number
  blockType?: string
  text?: string
  block?: { type: string; text?: string }
}
export type AssistantFrame =
  | { type: 'start'; attemptId: string }
  | { type: 'chunk'; attemptId: string; chunk: Chunk }
  | { type: 'end'; attemptId: string }

type TextBlock = { text: string; closed: boolean }
type Attempt = {
  agent: Agent
  id: string
  grants: string
  blocks: Map<number, TextBlock>
  preparing?: boolean
  lastIndex?: number
  key: number
}

/** Wake a mounted view on change, cancellation or the next periodic refresh. */
export class CoBotUpdates {
  private listeners = new Set<() => void>()
  revision = 0

  notify() {
    this.revision++
    for (const wake of this.listeners) wake()
  }

  // Keep a single request outstanding per view. The timeout also refreshes
  // task and schedule state when there are no new chat events.
  wait(signal: AbortSignal) {
    signal.throwIfAborted()
    return new Promise<void>((resolve) => {
      const wake = () => {
        clearTimeout(timer)
        signal.removeEventListener('abort', wake)
        this.listeners.delete(wake)
        resolve()
      }
      const timer = setTimeout(wake, 2200)
      this.listeners.add(wake)
      signal.addEventListener('abort', wake, { once: true })
    })
  }
}

/** One foreground reply shared by the mounted chat views, never saved as history. */
export class CoBotStream extends CoBotUpdates {
  private attempt?: Attempt

  clear(agent?: Agent) {
    if (agent && this.attempt?.agent !== agent) return
    this.attempt = undefined
    this.notify()
  }

  start(agent: Agent, id: string, grants: string) {
    this.attempt = { agent, id, grants, blocks: new Map(), key: this.revision + 1 }
    this.notify()
  }

  accept(agent: Agent, frame: Exclude<AssistantFrame, { type: 'start' }>) {
    const active = this.attempt
    if (!active || active.agent !== agent || active.id !== frame.attemptId) return
    if (frame.type === 'end') return this.clear()
    const chunk = frame.chunk
    if (!active.preparing && ((chunk.type === 'block-start' && chunk.blockType === 'tool-call') ||
      chunk.type === 'tool-call-delta')) {
      active.preparing = true
      this.notify()
    }
    const index = chunk.index
    const block = active.blocks.get(index)
    if (block?.closed) return
    if (chunk.type === 'block-start' && !block) {
      const visible = chunk.blockType === 'text'
      if (visible) active.lastIndex = index
      active.blocks.set(index, { text: '', closed: !visible })
      return
    }
    const final = chunk.type === 'block-end' && chunk.block?.type === 'text'
    const text = final ? chunk.block?.text : chunk.type === 'text-delta' ? chunk.text : undefined
    if (typeof text !== 'string') return
    const previous = block?.text ?? ''
    const next = final ? text : previous + text
    if (!block) active.lastIndex = index
    active.blocks.set(index, { text: next, closed: final })
    if (next === previous) return
    // An adapter can correct a block on close or interleave blocks. The
    // next client update must then replace the prefix instead of appending.
    if ((final && !next.startsWith(previous)) || active.lastIndex !== index)
      active.key = this.revision + 1
    this.notify()
  }

  read(agent: Agent, grants: string) {
    const active = this.attempt
    if (!active || active.agent !== agent) return
    if (grants !== active.grants) return this.clear()
    return { key: active.key, preparing: active.preparing,
      text: [...active.blocks.values()].map((b) => b.text).filter(Boolean).join('\n') }
  }
}
