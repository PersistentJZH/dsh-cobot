import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { LiveWorkspace } from './LiveOverview'
import type { LiveContext, LiveView, Thread } from './LiveScreen'

type Topic = Partial<LiveContext>
type Entry = Topic & { text: string }
type Routes = {
  view: LiveView
  zh: boolean
  clearDraft: number
  actions: { send: (text: string, context?: LiveContext) => void; newThreadId?: () => string }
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

  // Keep drafts only for this mounted local grant. A delayed send receipt may
  // arrive after the user has moved to a different conversation.
  useLayoutEffect(() => {
    const sent = submitted.current
    submitted.current = undefined
    if (role !== 'control') setDrafts(new Map())
    else if (sent) {
      setDrafts((old) => {
        const id = topicKey(sent)
        if (old.get(id)?.text !== sent.text) return old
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
      if (!text) next.delete(topicKey(topic))
      else next.set(topicKey(topic), { ...address(topic), text })
      return next
    })
  }

  function make(workspaceId?: string) {
    return { workspaceId, threadId: actions.newThreadId?.() ?? globalThis.crypto.randomUUID() }
  }

  function choose(project?: LiveWorkspace, target?: Topic, prompt?: string) {
    const workspaceId = project?.id
    const previous = workspaceId === current.workspaceId ? current : last.current.get(workspaceId ?? '')
    let next =
      target ??
      previous ??
      threads.find((t) => t.workspaceId === workspaceId) ??
      (workspaceId ? make(workspaceId) : {})
    if (prompt && role === 'control') {
      // A shortcut can prepare a question but can never overwrite a draft or submit a message.
      const existing = drafts.get(topicKey(next))?.text
      if (existing && existing !== prompt) next = make(workspaceId)
      edit(prompt, next)
    }
    last.current.set(current.workspaceId ?? '', current)
    select(address(next))
  }

  function send() {
    if (!draft.trim() || role !== 'control') return
    const { workspaceId, threadId } = current
    // The unscoped, pre-existing desktop conversation needs no topic metadata.
    const context = threadId ? { workspaceId, threadId } : workspaceId ? make(workspaceId) : undefined
    submitted.current = { ...current, text: draft }
    if (!threadId && context) select(context)
    actions.send(draft, context)
  }

  return {
    workspace,
    thread,
    threads,
    feed,
    drafting,
    draft,
    edit,
    send,
    choose,
    create: () => select(make(workspace?.id)),
  }
}
