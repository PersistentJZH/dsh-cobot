// The view and its drill-downs share permission-filtered model calls. No
// conversation text is required to reconstruct a run or describe its steps.
export function createRunLog({ React, h, t, icon }) {
  const l = (key, args) => t('runs.' + key, args)
  const number = n => n.toLocaleString(t('language'))
  const count = (key, n) => l(key, { count: number(n) })
  const button = (name, props, ...children) =>
    h('button', { type: 'button', 'data-memory': 'run-' + name, ...props }, ...children)
  const statuses = ['all', 'done', 'partial', 'failed', 'cancelled']
  const statusText = key => key === 'all' ? t('all') : key === 'done' ? t('journal.complete') : l(key)
  const badge = key => h('span', { className: 'mb-run-state', 'data-status': key },
    icon(key === 'done' ? 'check' : key === 'cancelled' ? 'cross' : 'skipped', 13), statusText(key))
  const md = day => day.slice(5).replace('-', '/')
  const page = 60
  const chronological = (a, b) => a.at - b.at
  function duration(ms) {
    const seconds = Math.round(ms / 1000)
    if (seconds >= 60) return l('minutes', { min: number(Math.floor(seconds / 60)), sec: seconds % 60 })
    if (ms > 0 && ms < 1000) return l('seconds', { count: ms < 100 ? '<0.1' : number(Math.floor(ms / 100) / 10) })
    return count('seconds', seconds)
  }
  function group(rows, key) {
    const map = new Map()
    for (const row of rows) {
      const id = key(row)
      if (!map.has(id)) map.set(id, [])
      map.get(id).push(row)
    }
    return map
  }
  function total(rows) {
    let calls = 0, reports = 0, tokens = 0, durationMs = 0
    for (const row of rows) {
      calls += row.calls
      reports += row.reports
      if (row.reports) tokens += row.tokens ?? (row.input + row.output)
      durationMs += row.durationMs
    }
    return { calls, reports, tokens, durationMs }
  }
  function amount({ reports, calls, tokens }, unit = true) {
    if (!reports) return h('span', { className: 'mb-run-missing' }, t('usageReport.unknown'))
    return h('span', null, number(tokens), unit && h('small', null, ' token'),
      reports < calls && h('sup', { title: t('usage.missing', { count: number(calls - reports) }) }, '*'))
  }
  function outcome(rows) {
    // A later success alone is not evidence that a failed call was retried.
    const failed = rows.filter(r => r.failed && !r.cancelled).length
    if (failed) return failed === rows.length ? 'failed' : 'partial'
    return rows.some(r => r.cancelled) ? 'cancelled' : 'done'
  }
  const visible = row => row.journal && !row.legacy && row.run
  function runsOf(entries, all) {
    // Split at host midnight so daily subtotals agree with the usage chart.
    const groups = group(entries.filter(visible), r => r.date + '/' + r.run)
    return Array.from(groups, ([id, rows]) => {
      rows.sort(chronological)
      const { date, run } = rows[0]
      // Filters change the reported calls, not the outcome of the whole run.
      const full = all.get(run) ?? rows
      return { id, date, run, rows, full, at: rows[0].at, status: outcome(full), ...total(rows) }
    })
  }

  return function RunLog({ data, entries, allEntries, filters, setFilters, open, openRoom, face, label }) {
    const [selected, select] = React.useState('all')
    const [order, sort] = React.useState('time')
    const [expanded, expand] = React.useState(null)
    const [limit, show] = React.useState(page)
    const anchor = React.useRef(null)
    const all = React.useMemo(() => group(allEntries.filter(visible), r => r.run), [allEntries])
    const runs = React.useMemo(() => runsOf(entries, all), [entries, all])
    const status = filters.focus && runs.some(r => r.run === filters.focus) ? 'all' : selected
    const records = runs.filter(r => status === 'all' || r.status === status)
    records.sort((a, b) => {
      if (order === 'total' && !!a.reports !== !!b.reports) return a.reports ? -1 : 1
      const field = order === 'duration' ? 'durationMs' : order === 'total' ? 'tokens' : 'at'
      return b[field] - a[field] || b.at - a.at
    })
    const target = filters.focus ? records.findIndex(r => r.run === filters.focus) : -1
    const focused = records[target]?.id
    const opened = focused ? new Set([focused]) : expanded ?? new Set([records[0]?.id])
    const end = Math.max(limit, target + 1)
    React.useEffect(() => {
      if (!focused) return
      select('all')
      show(end)
      expand(new Set([focused]))
      anchor.current?.scrollIntoView({ block: 'center' })
      anchor.current?.focus({ preventScroll: true })
      setFilters({ focus: '' })
    }, [focused])

    const clock = new Intl.DateTimeFormat(t('language'), {
      timeZone: data.timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
    })
    const yesterday = new Date(Date.parse(data.today) - 86400000).toISOString().slice(0, 10)
    function heading(day) {
      if (!day) return filters.day ? md(filters.day) : t('usage.days' + filters.days)
      const relative = day === data.today ? t('chatToday') : day === yesterday ? t('chatYesterday') : ''
      return [relative, md(day)].filter(Boolean).join(' · ')
    }
    function toggle(list, collapse) {
      const next = new Set(opened)
      for (const r of list) collapse ? next.delete(r.id) : next.add(r.id)
      expand(next)
    }
    function step(row) {
      const title = label('bot', row), purpose = label('kind', row)
      const state = outcome([row])
      return button('step', { key: row.id, className: 'mb-run-step',
        onClick: () => open({ title: title + ' · ' + purpose, entries: [row], group: 'step', key: row.id }) },
      h('span', { className: 'mb-run-face' }, face(row.bot, 25)),
      h('span', { className: 'mb-run-name', title }, title),
      h('span', { className: 'mb-run-purpose' }, purpose, state !== 'done' && badge(state)),
      h('span', { className: 'mb-run-duration' }, duration(row.durationMs)),
      h('span', { className: 'mb-run-amount' }, amount(total([row]), false)), icon('next', 14))
    }
    function activity(record) {
      const { id, run, rows, full, status, calls } = record
      const partial = full.length > rows.length
      const first = rows[0]
      const title = label('task', first)
      const chat = rows.find(r => r.chatTarget)
      const members = new Set(rows.map(r => r.bot).filter(id => id && id !== 'system' && id !== 'unassigned'))
      const subtitle = [label('room', first), members.size > 1 && count('bots', members.size),
        partial ? l('selected', { count: number(calls), all: number(full.length) }) : count('calls', calls)]
        .filter(Boolean).join(' · ')
      const logo = first.roomType === 'direct' ? face(first.bot, 32) :
        h('span', { className: 'mb-run-icon', 'data-room': first.roomType },
          icon(first.roomType === 'group' ? 'group' : first.roomType === 'project' ? 'workspace' : 'projects', 17))
      const active = opened.has(id)
      const details = items => open({ title, entries: items, group: 'task', key: run })
      return h('article', { key: id, 'data-run': run },
        button('toggle', { className: 'mb-run-row', 'aria-expanded': active, ref: focused === id ? anchor : null,
          onClick: () => toggle([record], active) },
        h('time', { dateTime: new Date(first.at).toISOString() },
          order !== 'time' && md(first.date) + ' ', clock.format(first.at)),
        h('span', { className: 'mb-run-mark' }, logo),
        h('span', { className: 'mb-run-text' },
          h('span', null, h('strong', { title }, title), badge(status)), h('small', { title: subtitle }, subtitle)),
        h('span', { className: 'mb-run-duration', title: l('durationHint') }, duration(record.durationMs)),
        h('span', { className: 'mb-run-amount' }, amount(record)), icon('next', 16)),
        active && h('div', { className: 'mb-run-trace' },
          h('div', { className: 'mb-run-steps' }, rows.map(step)),
          h('div', { className: 'mb-run-footer' },
            h('small', null, t('usage.calls', { count: number(calls) }),
              record.reports < calls && ' · ' + t('usage.missing', { count: number(calls - record.reports) })),
            h('div', null,
              partial && button('full', { onClick: () => details(full.slice().sort(chronological)) }, l('full')),
              chat && button('room', { onClick: () => openRoom(chat.chatTarget) }, icon('context', 15),
                l(chat.roomType === 'group' ? 'group' : 'room')),
              button('usage', { onClick: () => details(rows) }, icon('usage', 15), l('usage'), icon('next', 13))))))
    }

    const sections = group(records, r => order === 'time' ? r.date : '')
    let remaining = end
    return h('div', { className: 'mb-runs' },
      h('div', { className: 'mb-run-tools' },
        h('div', { role: 'group', 'aria-label': l('status') }, statuses.map(key =>
          button('status', { key, 'data-status': key, 'aria-pressed': status === key,
            onClick: () => { select(key); expand(null); show(page) } }, statusText(key),
          h('span', null, number(key === 'all' ? runs.length : runs.filter(r => r.status === key).length))))),
        h('label', null, icon('models', 14),
          h('select', { 'data-memory': 'run-order', 'aria-label': l('order'), value: order,
            onChange: e => { sort(e.target.value); expand(null); show(page) } },
          ['time', 'total', 'duration'].map(key => h('option', { key, value: key }, l(key)))), icon('next', 14))),
      !records.length && h('div', { className: 'mb-empty', role: 'status' }, l('empty')),
      Array.from(sections, ([day, list]) => {
        if (remaining <= 0) return null
        const shown = list.slice(0, remaining)
        remaining -= shown.length
        const collapse = shown.every(r => opened.has(r.id))
        return h('section', { key: day, 'data-date': day },
          h('div', { className: 'mb-run-head' },
            h('h3', null, heading(day)),
            h('small', null, count('activities', list.length), ' · ', amount(total(list))),
            button('fold', { onClick: () => toggle(shown, collapse) }, l(collapse ? 'collapse' : 'expand'))),
          h('div', { className: 'mb-run-day' }, shown.map(activity)))
      }),
      end < records.length && button('more', { onClick: () => show(end + page) }, l('more')))
  }
}
