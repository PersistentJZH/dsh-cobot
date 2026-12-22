// Session decorations are optional DSH slots. Never rename a session, change
// how DSH renders its messages, or wake background agents for the sidebar.
export function registerAssignments({ ctx, h, t, section, Mark, call, useView, avatars }) {
  const portrait = size => h(avatars.Still, { size, fallback: h(Mark, { size }) })
  const pending = []
  async function check(page) {
    const sessionIds = [...new Set(page.filter(item => !item.signal.aborted).map(item => item.sessionId))]
    const result = sessionIds.length ? await call('bond', { op: 'assignments', sessionIds }).catch(() => null) : null
    const assigned = new Set(result?.sessionIds)
    const archived = new Set(result?.archived)
    const creating = new Set(result?.pending)
    const retry = []
    for (const item of page) {
      if (!item.signal.aborted && creating.has(item.sessionId)) retry.push(item)
      else item.resolve(!item.signal.aborted && assigned.has(item.sessionId) &&
        (archived.has(item.sessionId) ? 'archived' : true))
    }
    // DSH registers the session before the worktree and prompt are ready.
    // Only retry those rows while a dispatch is actually in progress.
    if (retry.length) setTimeout(() => check(retry), 600)
  }
  function lookup({ sessionId }, signal) {
    return new Promise(resolve => {
      if (!pending.length) queueMicrotask(() => {
        while (pending.length) void check(pending.splice(0, 128))
      })
      pending.push({ sessionId, signal, resolve })
    })
  }
  function Badge({ sessionId }) {
    const { data } = useView(lookup, { sessionId })
    // The style belongs to this mounted row. Revocation, a reconnect or a
    // failed lookup removes it. Keep a currently selected conversation visible.
    if (data === 'archived') return h('style', null,
      '[role="treeitem"][data-row-key="session:' + CSS.escape(sessionId) + '"]:not([aria-selected="true"]) { display:none !important }')
    return data ? h('span', { className: 'mb-assignment-badge', 'data-memory': 'assignment-badge',
      title: t('assignment'), role: 'img', 'aria-label': t('assignment') }, portrait(20)) : null
  }
  function Hover({ sessionId }) {
    const { data } = useView(lookup, { sessionId })
    return data ? h('span', { className: 'mb-assignment-label' }, portrait(18), t('assignment')) : null
  }
  function Brief({ sessionId }) {
    // Only a mounted project conversation requests text. A follow-up can
    // replace its assignment, and permissions can change while it is open.
    const { data } = useView('bond', { op: 'assignment', sessionId }, 10000)
    if (!data?.brief) return null
    return h('details', { className: 'mb-assignment', 'data-memory': 'assignment' },
      h('summary', null,
        h('span', { className: 'mb-assignment-label' }, portrait(20), t('assignment')),
        h('span', { className: 'mb-assignment-preview', dir: 'auto' }, data.brief.split(/\r?\n/, 1)[0])),
      h('div', { 'data-memory': 'assignment-brief', dir: 'auto' }, data.brief))
  }
  function Dock({ sessionId }) {
    const { data } = useView(lookup, { sessionId })
    return data ? h(Brief, { sessionId, key: sessionId }) : null
  }
  for (const [name, component] of [
    ['sidebar.session.row.trailing', Badge],
    ['sidebar.session.row.hover', Hover],
    ['conversation.input.dock', Dock],
  ]) ctx.slots.inject(name, () => ctx.slots.register({
    name, id: section + '/assignment', locale: section,
    ...(component === Dock && { order: -10, inject: sessionId => ({ sessionId }) }),
  }, component))
  return lookup
}
