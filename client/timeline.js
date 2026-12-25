// Keep timeline labels local to the viewer, including days with a DST change.
export function createTimeline(t) {
  const clock = new Intl.DateTimeFormat(t('language'), { hour: '2-digit', minute: '2-digit' })
  const calendar = new Intl.DateTimeFormat(t('language'), { dateStyle: 'medium' })
  // Only ordinary dispatch acknowledgements can yield to the assistant's
  // reply. Keep warnings, execution decisions and results in chronological order.
  const receipt = message => message?.kind === 'delegated' && !message.fromPanel && message.project?.taskId &&
    !message.project.worktree?.integration && !message.project.worktree?.snapshot

  return function timeline(messages = [], now = new Date(), byId = new Map(), replying = false) {
    const today = now.toDateString()
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).toDateString()
    function day(at) {
      const key = new Date(at).toDateString()
      if (key === today) return t('chatToday')
      if (key === yesterday) return t('chatYesterday')
      return calendar.format(at)
    }

    // Registration may follow the notice, and a merge can change its task IDs
    // after the page was loaded. Resolve links against the current grants.
    const notices = new Map(), anchors = new Map()
    for (const item of byId.values()) for (const seq of item.task.notices || []) {
      const key = String(seq)
      if (!notices.has(key)) notices.set(key, [])
      notices.get(key).push(item)
    }
    const rows = [], reports = new Map()
    // A visible synthesis replaces just its own success messages. The
    // original reports remain available in task details and on partial pages.
    const covered = new Set(messages.flatMap(message => message.covers ?? []))
    for (const message of messages) {
      if (message.role === 'activity') continue
      if (message.kind === 'complete' && message.project) {
        reports.set(message.project.sessionId, message)
        if (covered.has(message.id)) continue
      }
      const change = message.taskAction
      const anchor = change?.source === 'panel' && anchors.get(change.taskId)
      // Only fold tracking decisions when the visible notification can show
      // their outcome. Keep standalone receipts on partial history pages.
      if (anchor && ((change.action === 'ignore' && change.status === 'ignored' && anchor.task.stage === 'ignored') ||
          (['follow', 'later'].includes(change.action) && change.status === 'following' &&
            ['following', 'ignored'].includes(anchor.task.stage)))) {
        anchor.decision = change
        anchor.decidedAt = message.at
        anchor.decisionTime = clock.format(message.at)
        continue
      }
      const tail = rows.at(-1)
      const previous = rows.at(-1)?.message
      const { at, role } = message
      const boundary = !previous || new Date(previous.at).toDateString() !== new Date(at).toDateString()
      const separator = boundary ? day(at) + ' ' + clock.format(at)
        : at - previous.at >= 10 * 60000 ? clock.format(at) : undefined
      const task = message.project?.taskId
      const sameTask = task && !separator && task === previous?.project?.taskId
      if (!separator && receipt(previous)) {
        if (role === 'assistant') {
          tail.message = { ...message, project: previous.project }
          continue
        }
        if (sameTask && receipt(message)) {
          tail.count = (tail.count || 1) + 1
          tail.message = { ...previous, text: t('center.assigned', { count: tail.count }), reveal: undefined }
          continue
        }
      }
      // The acknowledgement is a stable anchor even after the results arrive.
      if (sameTask && previous.kind !== 'delegated' && previous.role !== 'assistant') tail.hideLink = true
      const related = sameTask && previous.kind === 'complete' && message.kind === 'complete'
      const continued = !separator && !message.taskAction && !previous.taskAction &&
        (related || (!previous.project && !message.project)) && !previous.skill && !message.skill &&
        role !== 'user' && previous.role !== 'user' && Math.floor(previous.at / 60000) === Math.floor(at / 60000)
      const row = { message, separator, continued }
      if (role === 'notification' && !change) {
        const items = notices.get(String(message.id)) || message.taskIds?.map(id => byId.get(id))
          .filter(item => item && !item.task.notices)
        if (items?.length) row.linked = items.map(item => {
          const link = anchors.get(item.task.id) || { ...item }
          anchors.set(item.task.id, link)
          return link
        })
      }
      rows.push(row)
    }
    // While the assistant is composing the handoff, keep just its task link.
    // The underlying receipt is still available if the turn is interrupted.
    const last = rows.at(-1)?.message
    if (replying && receipt(last) && byId.has(last.project.taskId)) {
      rows.pop()
      return { rows, reports, liveTaskId: last.project.taskId }
    }
    return { rows, reports }
  }
}
