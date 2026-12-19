// Receipts are derived from completed tool calls. They never log assistant
// reasoning, automatic context, or another copy of the retrieved text.
export function createReceipts({ ctx, React, h, section, t, date, Mark, call, useView, openLibrary, openSkills, openBond }) {
  const pending = new Map()
  // DSH mounts a page of historical replies together. Resolve them in one
  // request per session, and release the batch immediately after dispatch.
  function load({ sessionId, seq }, signal) {
    return new Promise(resolve => {
      let batch = pending.get(sessionId)
      if (!batch) {
        batch = []
        pending.set(sessionId, batch)
        setTimeout(async () => {
          pending.delete(sessionId)
          const live = batch.filter(item => {
            if (item.signal.aborted) item.resolve([])
            return !item.signal.aborted
          })
          for (let i = 0; i < live.length; i += 128) {
            const page = live.slice(i, i + 128)
            const sequences = page.map(item => item.seq)
            const result = await call('receipts', { sessionId, sequences }).catch(() => null)
            for (const item of page) item.resolve(item.signal.aborted ? [] : result?.receipts?.[item.seq] || [])
          }
        }, 0)
      }
      batch.push({ seq, signal, resolve })
    })
  }

  const writeLabel = item => item.kind === 'privacy'
    ? t(item.state === 'blocked_pending' ? 'receiptPending' : item.action === 'private' ? 'receiptPrivate' : 'receiptForgotten')
    : t(item.action === 'correct' ? 'receiptCorrected' : 'receiptSaved')

  function labelFor(items) {
    const writes = items.filter(item => item.action)
    const skills = items.filter(item => item.kind === 'skill').length
    const count = items.length - writes.length - skills
    const labels = new Set()
    if (skills) labels.add(t(skills === 1 ? 'skillLoadedOne' : 'skillLoadedMany', { count: skills }))
    if (count) labels.add(t(count === 1 ? 'lookupOne' : 'lookupMany', { count }))
    for (const note of writes) labels.add(writeLabel(note))
    return [...labels].join(' · ')
  }

  function Receipt({ sessionId, seq }) {
    const [openedLabel, show] = React.useState('')
    const expanded = !!openedLabel
    const [failed, fail] = React.useState(false)
    // A permission or memory can change while the disclosure is closed.
    // Only retain the disclosure label while a fresh list of links is in flight.
    const { data } = useView(load, { sessionId, seq, expanded }, expanded ? 10000 : 0)
    const label = data ? labelFor(data) : openedLabel
    if (!label) return null

    async function open(item) {
      fail(false)
      try {
        const result = await call('receipts', { sessionId, sequences: [seq] })
        const current = result.receipts[seq]?.find(source => source.scopeId === item.scopeId &&
          source.kind === item.kind && source.entry === item.entry && source.sessionId === item.sessionId)
        if (!current) return fail(true)
        if (current.kind === 'conversation') {
          if (current.isBond) return openBond()
          await ctx.uiWorkspace.openSession(current.sessionId)
          return
        }
        const { entry, scopeId, workspaceId, workspacePath } = current
        const target = { entry, kind: current.kind, scopeId, workspaceId, workspacePath,
          sessionId: current.scope === 'project' && !workspaceId ? sessionId : undefined }
        if (current.kind === 'skill') return openSkills({ ...target, proposal: false })
        openLibrary(target)
      } catch { fail(true) }
    }

    const groups = new Map()
    for (const source of data || []) {
      if (!groups.has(source.scopeId)) groups.set(source.scopeId, [])
      groups.get(source.scopeId).push(source)
    }
    function link(item) {
      if (item.kind === 'privacy') return h('small', { key: item.kind },
        writeLabel(item), item.state === 'rebuild_pending' && ' · ' + t('receiptRebuild'))
      const label = item.kind === 'skill' ? item.entry : item.kind === 'summary' ? t('summary') : item.title || (item.kind === 'note' && t('note')) ||
        t(item.kind === 'session' ? 'session' : 'originalChat') + ' · ' + date(item.time)
      const action = item.kind === 'skill' ? t('receiptSkill') : item.action ? writeLabel(item) : t(item.read ? 'readBody' : 'searchHit')
      return h('button', { key: item.entry || item.sessionId, type: 'button',
        'data-memory': 'receipt-source', onClick: () => open(item) },
        h('span', null, label), h('small', null, action, ' ↗'))
    }
    return h('div', { className: 'mb mb-receipt' },
      h('button', { type: 'button', 'data-memory': 'receipt', 'aria-expanded': expanded,
        onClick: () => { fail(false); show(expanded ? '' : label) } },
        h(Mark, { size: 18 }), h('span', null, t('receiptTitle')), h('span', { className: 'mb-receipt-counts' }, label)),
      expanded && data && h('div', { className: 'mb-sources' },
        Array.from(groups, ([id, entries]) => h('section', { key: id },
          h('strong', null, id === 'global' ? t('personalMemory') :
            [t('projectMemory'), entries[0].project].filter(Boolean).join(' · ')),
          entries.sort((a, b) => Number(!!b.read) - Number(!!a.read)).map(link))),
        data.some(item => item.kind === 'privacy') && h('small', null, t('receiptLimits')),
        failed && h('small', { role: 'alert' }, t('sourceMissing'))))
  }

  function Tail({ sessionId, seq, turn }) {
    if (!turn.end || seq >= turn.end.seq || !Number.isSafeInteger(seq)) return null
    const requested = turn.steps.some(step => step.data.get('assistant-step')?.blocks.some(block =>
      block.kind === 'tool-call' && ['memory_read', 'memory_search', 'conversation_search', 'memory_note', 'run_code', 'skill'].includes(block.name)))
    return requested ? h(Receipt, { key: sessionId + '/' + seq, sessionId, seq }) : null
  }
  const name = 'conversation.chat.turnTail'
  ctx.slots.inject(name, () => ctx.slots.register({
    name, id: section + '/receipts', locale: section, inject: sessionId => ({ sessionId }),
  }, Tail))
  return Receipt
}
