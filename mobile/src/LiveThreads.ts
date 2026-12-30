import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { LiveWorkspace, LiveTask } from './LiveOverview'
import type { LiveContext, LiveView, Thread, LiveProps, Outcome } from './LiveScreen'
import { canQuote } from './task-state'

type Topic = Partial<LiveContext>
type Entry = Topic & { text: string; taskId?: string }
type Routes = {
  view: LiveView
  zh: boolean
  clearDraft: number
  actions: Pick<LiveProps['actions'], 'send' | 'newThreadId'>
}

// A topic only groups messages within the already approved CoBot conversation.
// A workspace name can change or collide, so route by the two opaque IDs instead.
export const topicKey = ({ workspaceId, threadId }: Topic) => (workspaceId ?? '') + ':' + (threadId ?? '')
const address = ({ workspaceId, threadId }: Topic): Topic => ({ workspaceId, threadId })
const active = (view: LiveView) => ({ workspaceId: view.activeWorkspaceId, threadId: view.activeThreadId })
const title = (text: string) => Array.from(text.trim().replace(/\s+/g, ' ')).slice(0, 60).join('')

export function useThreads({ view, zh, clearDraft, actions }: Routes) {
  const { workspaces, messages } = view
  const role = view.permissions?.sendCoBot === false ? 'view' : view.role
  const [chosen, select] = useState<Topic>(() =>
    view.running ? active(view) : address(messages.at(-1) ?? {}),
  )
  const [drafts, setDrafts] = useState(new Map<string, Entry>())
  const last = useRef(new Map<string, Topic>())
  const submitted = useRef<Entry | undefined>(undefined)
  const workspace = workspaces?.find((w) => w.id === chosen.workspaceId)
  const current = chosen.workspaceId && !workspace ? {} : chosen
  const key = topicKey(current)
  const drafting = !!(view.running || view.draft) && topicKey(active(view)) === key
  const empty = zh ? '新对话' : 'New conversation'
  const globalName = zh ? 'CoBot 全局对话' : 'CoBot conversation'
  const threads = useMemo(() => {
    const entries = new Map<string, Thread>()
    for (const m of messages) {
      const id = topicKey(m)
      const earlier = entries.get(id)
      // Map insertion order tracks the most recent activity even without timestamps.
      entries.delete(id)
      entries.set(id, {
        ...address(m),
        at: m.at,
        title: earlier?.title || title(m.text) || globalName,
      })
    }
    for (const [id, d] of drafts) {
      const item = entries.get(id) ?? { ...address(d), title: title(d.text) || empty }
      entries.set(id, { ...item, hasDraft: true })
    }
    return [...entries.values()]
      .reverse()
      .filter((thread) => !thread.workspaceId || workspaces?.some((w) => w.id === thread.workspaceId))
  }, [drafts, empty, globalName, messages, workspaces])
  const thread = threads.find((t) => topicKey(t) === key) ?? {
    ...current,
    title: current.threadId ? empty : globalName,
  }
  const feed = useMemo(() => messages.filter((m) => topicKey(m) === key), [messages, key])
  const draft = drafts.get(key)?.text ?? ''
  const referenceId = drafts.get(key)?.taskId

  // Keep drafts only for this mounted local grant. A delayed send receipt may
  // arrive after the user has moved to a different conversation.
  useLayoutEffect(() => {
    const sent = submitted.current
    submitted.current = undefined
    if (role !== 'control') setDrafts(new Map())
    else if (sent) {
      setDrafts((old) => {
        const id = topicKey(sent)
        const current = old.get(id)
        if (current?.text !== sent.text || current.taskId !== sent.taskId) return old
        const next = new Map(old)
        next.delete(id)
        return next
      })
    }
  }, [role, clearDraft])

  function edit(text: string, topic = current) {
    if (role !== 'control') return
    setDrafts((old) => {
      const next = new Map(old)
      const id = topicKey(topic)
      const taskId = old.get(id)?.taskId
      if (!text && !taskId) next.delete(id)
      else next.set(id, { ...address(topic), text, taskId })
      return next
    })
  }

  function quote(task?: LiveTask, topic = current) {
    if (role !== 'control' || (task && (task.roomId || !canQuote(task, topic.workspaceId)))) return
    setDrafts((old) => {
      const next = new Map(old)
      const id = topicKey(topic)
      const text = old.get(id)?.text ?? ''
      if (!text && !task) next.delete(id)
      else next.set(id, { ...address(topic), text, taskId: task?.id })
      return next
    })
  }

  function make(workspaceId?: string) {
    return { workspaceId, threadId: actions.newThreadId?.() ?? globalThis.crypto.randomUUID() }
  }

  function choose(project?: LiveWorkspace, target?: Topic, prompt?: string, reference?: LiveTask) {
    const workspaceId = project?.id
    const previous = workspaceId === current.workspaceId ? current : last.current.get(workspaceId ?? '')
    let next =
      target ??
      previous ??
      threads.find((t) => t.workspaceId === workspaceId) ??
      (workspaceId ? make(workspaceId) : {})
    if (prompt && role === 'control') {
      // A shortcut can prepare a question but can never overwrite a draft or submit a message.
      const existing = drafts.get(topicKey(next))
      if (existing && (existing.taskId || existing.text !== prompt)) next = make(workspaceId)
      edit(prompt, next)
    }
    if (reference) quote(reference, next)
    last.current.set(current.workspaceId ?? '', current)
    select(address(next))
  }

  function send() {
    if (!draft.trim() || role !== 'control') return
    const { workspaceId, threadId } = current
    if (referenceId && !view.tasks.some(t => t.id === referenceId && !t.roomId && canQuote(t, workspaceId))) return
    // The unscoped, pre-existing desktop conversation needs no topic metadata.
    const context = threadId ? { workspaceId, threadId } : workspaceId ? make(workspaceId) : undefined
    submitted.current = { ...current, text: draft, taskId: referenceId }
    if (!threadId && context) select(context)
    actions.send(draft, context, undefined, referenceId)
  }

  return {
    assign(text: string, workspaceId?: string, saveTask?: boolean) {
      if (role !== 'control' || !text.trim()) return
      const target = make(workspaceId)
      if (!saveTask) {
        edit(text, target)
        select(target)
        submitted.current = { ...target, text }
      }
      actions.send(text, target, saveTask)
    },
    workspace,
    thread,
    threads,
    feed,
    drafting,
    draft,
    referenceId,
    quote,
    edit,
    send,
    choose,
    create: (workspaceId = workspace?.id) => select(make(workspaceId)),
  }
}

type RoomDraft = { text: string; taskId?: string; announceOnly?: boolean; status?: Outcome | 'sending' }

// Keep one draft per approved room, never a transcript. A foreground transition
// removes the entire conversation from the UI until a fresh read succeeds.
export function useRooms({ view, actions, suspended, zh }: LiveProps) {
  const [drafts, setDrafts] = useState(new Map<string, RoomDraft>())
  const sending = useRef(new Set<string>())
  const shared = !!(view.permissions?.crew && actions.room)
  const rooms = shared ? (view.rooms ?? []) : []
  const writable = !!(shared && view.role === 'control' && view.permissions?.sendCoBot && actions.sendRoom)
  useLayoutEffect(() => {
    if (!suspended && !writable) setDrafts(new Map())
  }, [suspended, writable])
  function update(id: string, change: (old: RoomDraft) => RoomDraft) {
    setDrafts((prior) => {
      const next = new Map(prior)
      const draft = change(next.get(id) ?? { text: '' })
      if (!draft.text && !draft.taskId && !draft.announceOnly && !draft.status) next.delete(id)
      else next.set(id, draft)
      return next
    })
  }
  function reply(task: LiveTask, prompt?: string) {
    const room = rooms.find((r) => r.id === task.roomId)
    if (!writable || !room || !canQuote(task)) return
    update(room.id, (draft) => {
      // Only direct bot chats support structured task references. The user can
      // edit the title in a group draft before choosing whom to mention.
      const direct = room.type === 'direct'
      const title = zh ? '关于「' + task.title + '」' : 'Regarding “' + task.title + '”'
      const prefix = direct || draft.text.includes(title) ? '' : title
      const text = [prefix, draft.text, prompt].filter(Boolean).join('\n')
      if (text.length > 4000) return draft
      return { ...draft, taskId: direct ? task.id : undefined, text, announceOnly: false }
    })
  }
  async function send(id: string, text: string, taskId?: string, assignment = false) {
    const room = rooms.find((r) => r.id === id)
    if (
      !writable ||
      !room ||
      room.running ||
      suspended ||
      !text.trim() ||
      sending.current.has(id) ||
      drafts.get(id)?.status === 'uncertain'
    )
      return
    sending.current.add(id)
    const announceOnly = !assignment && room.type === 'group' && drafts.get(id)?.announceOnly
    update(id, (d) => ({ ...(assignment ? d : { text, taskId, announceOnly }), status: 'sending' }))
    let status: Outcome
    try {
      status = await actions.sendRoom!(id, text.trim(), room.type === 'direct' ? taskId : undefined, announceOnly)
    } catch {
      status = 'uncertain'
    }
    sending.current.delete(id)
    update(id, (prior) =>
      prior.status !== 'sending'
        ? prior
        : status === 'accepted' && prior.text === text && prior.taskId === taskId && !assignment
          ? { text: '' }
          : { ...prior, status },
    )
    return status
  }
  return { rooms, writable, drafts, update, send, reply }
}
