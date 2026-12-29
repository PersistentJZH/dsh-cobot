// Only DSH's owner UI can answer a live request. The CoBot RPC checks the
// assignment without receiving the approval text, arguments or decision.
export function createApprovals({ React, h, ctx, t, call, refresh }) {
  const empty = { subscribe: () => () => {}, getSnapshot: () => undefined }

  function Card({ sessionId, request, live, decide, useSession, renderFactorySlot }) {
    const open = useSession(s => s.openState === 'open')
    if (!open || sessionId !== request.sessionId || !live()) return null
    const title = (request.displayReason && ctx.locale.resolveText?.(request.displayReason)) || request.reason
    if (!title) return null
    return renderFactorySlot('conversation.approval.card', {
      requestKey: request.key, title, callId: request.callId,
      canAnswer: live, onAllow: () => decide('allowed-once'), onReject: () => decide('rejected'),
    })
  }

  function Prompt({ room, project, request, source, SessionProvider, renderSlot }) {
    const { sessionId, taskId, workspaceTitle, title } = project
    const [reference, setReference] = React.useState()
    const [failed, setFailed] = React.useState(false)
    const mounted = React.useRef(false)
    const live = () => mounted.current && request?.answerable && source.getSnapshot()?.get(sessionId) === request
    async function current() {
      const result = await call('cobot', { op: 'approvalCurrent', room, sessionId, taskId,
        callId: request.callId, toolName: request.toolName })
      return live() && result.current && !result.readOnly && result.enabled
    }
    React.useLayoutEffect(() => {
      if (!request || !SessionProvider || !renderSlot || !ctx.sessions?.retain) return
      mounted.current = true
      let ref, disposed = false
      async function prepare() {
        if (!await current() || disposed) return
        refresh()
        // Bind native tool details to the delegated conversation, even when
        // this session has never been selected in DSH's sidebar.
        ref = ctx.sessions.retain(sessionId, { source: 'cobotApproval', facets: { conversation: true } })
        await ref.ready
        if (!disposed && live()) setReference(ref)
      }
      prepare().catch(() => { if (!disposed) setFailed(true) })
      return () => {
        mounted.current = false
        disposed = true
        ref?.release()
      }
    }, [request, room, sessionId, taskId, source])
    async function decide(outcome) {
      if (!live()) return
      try {
        if (await current()) await request.answer(outcome)
        else if (live()) setFailed(true)
      } catch {
        if (live()) setFailed(true)
      } finally {
        refresh()
      }
    }
    async function open() {
      try { await ctx.uiWorkspace.openSession(sessionId) }
      catch { setFailed(true) }
    }
    const label = [workspaceTitle, title !== workspaceTitle && title].filter(Boolean).join(' · ')
    return h('div', { 'data-memory': request ? 'project-approval' : 'project-input' },
      h('button', { type: 'button', className: 'mb-approval-link', onClick: open },
        h('span', { dir: 'auto', title: label }, label), t('worktree.viewSession'), ' ↗'),
      failed ? h('small', { role: 'alert' }, t('error.project_unavailable')) :
        reference && h(SessionProvider, { session: reference },
          renderSlot('cobot.approval', { request, live, decide })))
  }

  function Approvals({ room, model, SessionProvider, renderSlot }) {
    const source = ctx.get('uiSession')?.pendingInteractions || empty
    const pending = React.useSyncExternalStore(source.subscribe, source.getSnapshot)
    const cards = []
    if (model.nativeSession) {
      const project = model.nativeSession
      const q = pending?.get(project.sessionId)
      const request = q?.kind === 'approval' && q.sessionId === project.sessionId && q.answerable ? q : undefined
      cards.push(h(Prompt, { key: project.sessionId + '/' + (request?.key ?? ''), room, project,
        request, source, SessionProvider, renderSlot }))
    }
    for (const { task } of model.current) {
      if (task.status !== 'active' || (task.room ?? 'cobot') !== room) continue
      for (const project of task.projects) {
        if (!['queued', 'running', 'waiting'].includes(project.status)) continue
        const q = pending?.get(project.sessionId)
        const request = q?.kind === 'approval' && q.sessionId === project.sessionId && q.answerable ? q : undefined
        if (!request && project.status !== 'waiting') continue
        cards.push(h(Prompt, { key: project.sessionId + '/' + (request?.key ?? ''), room, project,
          request, source, SessionProvider, renderSlot }))
      }
    }
    return cards.length ? h('div', { className: 'mb-project-approvals' }, cards) : null
  }
  return { Card, Approvals }
}
