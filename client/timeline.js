// Keep timeline labels local to the viewer, including days with a DST change.
export function createTimeline(t) {
  const clock = new Intl.DateTimeFormat(t('language'), { hour: '2-digit', minute: '2-digit' })
  const calendar = new Intl.DateTimeFormat(t('language'), { dateStyle: 'medium' })
  // Only ordinary dispatch acknowledgements can yield to the assistant's
  // reply. Keep warnings, decisions and actual results in chronological order.
  const receipt = message => message?.kind === 'delegated' && message.project?.taskId &&
    !message.project.worktree?.integration && !message.project.worktree?.snapshot

  return function timeline(messages = [], now = new Date()) {
    const today = now.toDateString()
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).toDateString()
    function day(at) {
      const key = new Date(at).toDateString()
      if (key === today) return t('chatToday')
      if (key === yesterday) return t('chatYesterday')
      return calendar.format(at)
    }

    const rows = [], events = [], reports = new Map()
    for (const message of messages) {
      if (message.role === 'activity') {
        events.push(message)
        continue
      }
      const tail = rows.at(-1)
      if (message.kind === 'complete' && message.project) reports.set(message.project.sessionId, message)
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
      rows.push({ message, separator, continued })
    }
    return { rows, events, reports }
  }
}
