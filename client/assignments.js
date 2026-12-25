// Session decorations are optional DSH slots. Never rename a session, change
// how DSH renders its messages, or wake background agents for the sidebar.
export function registerAssignments({ ctx, h, t, section, Mark, call, useView, avatars, icon }) {
  const label = ({ source }) => source ? t('assignmentFrom', { name: source }) : t('assignment')
  const pending = []
  async function check(page) {
    const sessionIds = [...new Set(page.filter(item => !item.signal.aborted).map(item => item.sessionId))]
    const result = sessionIds.length ? await call('cobot', { op: 'assignments', sessionIds }).catch(() => null) : null
    const assigned = new Set(result?.sessionIds)
    const archived = new Set(result?.archived)
    const creating = new Set(result?.pending)
    const retry = []
    for (const item of page) {
      if (!item.signal.aborted && creating.has(item.sessionId)) retry.push(item)
      else {
        const source = result?.sources?.[item.sessionId]
        item.resolve(!item.signal.aborted && assigned.has(item.sessionId) && {
          archived: archived.has(item.sessionId), source: typeof source === 'string' ? source : undefined,
        })
      }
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
    if (!data) return null
    if (data.archived) return h('style', null,
      '[role="treeitem"][data-row-key="session:' + CSS.escape(sessionId) + '"]:not([aria-selected="true"]) { display:none !important }')
    const title = label(data)
    return h('span', { className: 'mb-assignment-badge', 'data-memory': 'assignment-badge',
      title, role: 'img', 'aria-label': title }, icon('tree', 16))
  }
  function Hover({ sessionId }) {
    const { data } = useView(lookup, { sessionId })
    return data && !data.archived ? h('span', { className: 'mb-assignment-source', 'data-memory': 'assignment-source' },
      icon('tree', 16), h('span', { dir: 'auto' }, label(data))) : null
  }
  function Brief({ sessionId }) {
    // Only a mounted project conversation requests text. A follow-up can
    // replace its assignment, and permissions can change while it is open.
    const { data } = useView('cobot', { op: 'assignment', sessionId }, 10000)
    if (!data?.brief) return null
    return h('details', { className: 'mb-assignment', 'data-memory': 'assignment' },
      h('summary', null,
        h('span', { className: 'mb-assignment-label' },
          h(avatars.Still, { size: 20, fallback: h(Mark, { size: 20 }) }), t('assignment')),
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
