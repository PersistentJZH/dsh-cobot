// Keep timeline labels local to the viewer, including days with a DST change.
export function createTimeline(t) {
  const clock = new Intl.DateTimeFormat(t('language'), { hour: '2-digit', minute: '2-digit' })
  const calendar = new Intl.DateTimeFormat(t('language'), { dateStyle: 'medium' })
  // Move the one interactive card to its latest report. The original
  // notifications stay in history and are re-projected on paging or reset.
  function worktreeCards(messages, projects) {
    const groups = new Map(), sessions = new Map(), cards = new Map()
    const key = p => JSON.stringify([p.taskId, p.workspace, p.worktree?.integration ? p.sessionId : !!p.worktree?.snapshot])
    let previous, turn = 0
    for (const message of messages) {
      if (message.role === 'activity') continue
      if (message.role === 'user' || (previous && (message.at - previous.at >= 600000 ||
        new Date(previous.at).toDateString() !== new Date(message.at).toDateString()))) turn++
      previous = message
      const { project, kind } = message
      if (!project?.taskId || !project.sessionId) continue
      const id = key(project)
      // A final verification can run in the original checkout. Its report
      // anchors the batch but never becomes an input to integration.
      const followUp = !project.worktree
      let card = followUp ? groups.get(id) : sessions.get(project.sessionId)
      if (kind === 'delegated') {
        if (followUp) continue
        if (!card) {
          card = groups.get(id)
          if (card?.turn !== turn) card = { turn, receipt: message, latest: message, worktrees: [], reports: new Map() }
          groups.set(id, card)
          sessions.set(project.sessionId, card)
          card.worktrees.push(project)
        }
      } else {
        if (kind !== 'complete' && kind !== 'failed' && !(kind === 'attention' && project.status === 'ended')) continue
        // The receipt may be on an older page. Only reconstruct from the
        // current, authorized task list, never from an unrelated result.
        const live = projects?.get(project.sessionId)
        if (!card && live && key(live) === id) {
          const worktrees = [...projects.values()].filter(p => p.worktree && key(p) === id && !sessions.has(p.sessionId))
          if (followUp ? worktrees.length < 2 : !worktrees.some(p => p.sessionId === project.sessionId)) continue
          card = { worktrees, reports: new Map() }
          groups.set(id, card)
          for (const p of worktrees) sessions.set(p.sessionId, card)
        }
        if (!card || key(card.worktrees[0]) !== id) continue
        if (followUp && card.worktrees.length < 2) continue
        card.latest = message
        if (!followUp && kind === 'complete') card.reports.set(project.sessionId, message)
      }
      cards.set(message, card)
    }
    return cards
  }

  return function timeline(messages = [], now = new Date(), projects) {
    const today = now.toDateString()
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1).toDateString()
    function day(at) {
      const key = new Date(at).toDateString()
      if (key === today) return t('chatToday')
      if (key === yesterday) return t('chatYesterday')
      return calendar.format(at)
    }

    const rows = [], events = [], cards = worktreeCards(messages, projects)
    for (const message of messages) {
      if (message.role === 'activity') {
        events.push(message)
        continue
      }
      const card = cards.get(message)
      if (card && message !== card.latest && message !== card.receipt &&
        (message.kind === 'delegated' || card.reports.get(message.project.sessionId) === message)) continue
      // When nothing separates the receipt from the result, a shortcut
      // directly above its own destination would just repeat the header.
      if (card && card.latest === message && rows.at(-1)?.shortcut === card.worktrees) rows.pop()
      const previous = rows.at(-1)?.message
      const { at, role } = message
      const boundary = !previous || new Date(previous.at).toDateString() !== new Date(at).toDateString()
      const separator = boundary ? day(at) + ' ' + clock.format(at)
        : at - previous.at >= 10 * 60000 ? clock.format(at) : undefined
      if (card && message === card.latest) {
        rows.push({ message, separator, worktrees: card.worktrees, reports: card.reports })
        continue
      }
      if (card && message === card.receipt) {
        rows.push({ message, separator, shortcut: card.worktrees })
        continue
      }
      // Keep the assistant's reply (including caveats and lookup links) above
      // the controls. Only replace our own generic dispatch acknowledgement.
      const tail = rows.at(-1)
      if (role === 'assistant' && !separator && tail?.worktrees && previous.project?.worktree && (previous.kind === 'complete' ||
        (previous.kind === 'delegated' && !previous.project.worktree.integration && !previous.project.worktree.snapshot))) {
        tail.message = message
        continue
      }
      const continued = !separator && !previous.project && !message.project && !previous.skill && !message.skill &&
        role !== 'user' && previous.role !== 'user' && Math.floor(previous.at / 60000) === Math.floor(at / 60000)
      rows.push({ message, separator, continued })
    }
    return { rows, events }
  }
}
