// Self-contained for the offline DSH client. Each input record belongs to one
// scope. Token totals come only from model reports, never from activity rows.
export function createUsageReport({ React, h, t, icon }) {
  const l = (key, args) => t('usageReport.' + key, args)
  const button = (id, props, ...children) =>
    h('button', { type: 'button', 'data-memory': 'report-' + id, ...props }, ...children)
  const scopes = {
    all: ['projects', '#6554ce'], assistant: ['bot', '#188e7b'],
    memory: ['book', '#9554b9'], delegate: ['skills', '#4d8cd2'],
  }
  const scopeOf = row => row.kind === 'delegated' ? 'delegate'
    : ['extract', 'organize', 'clean'].includes(row.kind) ? 'memory' : 'assistant'
  const scopeName = key => key === 'delegate' ? t('usage.delegated') : key === 'assistant' ? t('usage.cobot') : l(key)
  const palette = ['#6960cc', '#e8a34a', '#229781', '#bc66a5', '#559ab6', '#b87454', '#878fd8', '#619458']
  const roomIcons = { direct: 'context', group: 'group', project: 'workspace', background: 'projects', legacy: 'history' }
  const kindIcons = { coord: 'group', chat: 'context', followup: 'calendar', compaction: 'file',
    extract: 'note', organize: 'projects', clean: 'edit', delegated: 'skills' }
  const modes = ['bot', 'kind', 'room', 'task']
  const intervals = ['00–06', '06–12', '12–18', '18–24']
  const md = day => day.slice(5).replace('-', '/')
  const fmt = n => n == null ? l('unknown') : n.toLocaleString(t('language'))
  const percent = (ratio, digits = 1) => {
    if (ratio == null) return '—'
    const threshold = .5 * 10 ** (-digits - 2)
    if (ratio > 0 && ratio < threshold) return digits === 1 ? '<0.1%' : '<0.01%'
    if (ratio < 1 && ratio >= 1 - threshold) return digits === 1 ? '>99.9%' : '>99.99%'
    return ratio.toLocaleString(t('language'), { style: 'percent', maximumFractionDigits: digits })
  }
  const share = (summary, all) => all.total && summary.total != null ? summary.total / all.total : null
  const missing = s => s.calls > s.reports ? t('usage.missing', { count: fmt(s.calls - s.reports) }) : ''
  const coverage = s => ({ known: fmt(s.cacheReports), calls: fmt(s.calls) })

  function stats(rows) {
    let calls = 0, reports = 0, input = 0, output = 0, cacheReports = 0, hit = 0, miss = 0
    for (const row of rows) {
      calls += row.calls
      if (!row.reports) continue
      reports += row.reports
      input += row.input ?? 0
      output += row.output ?? 0
      if (!row.cacheReports) continue
      cacheReports += row.cacheReports
      hit += row.hit ?? 0
      miss += row.miss ?? 0
    }
    const unknown = calls > 0 && !reports
    return { calls, reports, cacheReports, input: unknown ? null : input, output: unknown ? null : output,
      total: unknown ? null : input + output, rate: hit + miss ? hit / (hit + miss) : null }
  }

  function groupBy(rows, getKey) {
    const groups = new Map()
    for (const row of rows) {
      const key = getKey(row)
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(row)
    }
    return groups
  }

  // An initiating model call may precede creation of its delegated task.
  // Only attribute it when the full run has one unambiguous task, even
  // when the user filtered its subsequent calls out of the table.
  function taskKey(entries) {
    const linked = new Map()
    for (const { run, task } of entries) {
      if (!run || !task) continue
      if (!linked.has(run)) linked.set(run, task)
      else if (linked.get(run) !== task) linked.set(run, null)
    }
    return row => row.task || linked.get(row.run) || row.run || row.id
  }

  function Metrics({ rows, scope, setFilters }) {
    const all = stats(rows)
    const groups = groupBy(rows, scopeOf)
    return h('div', { className: 'mb-report-metrics' }, Object.entries(scopes).map(([key, [glyph, color]]) => {
      const s = key === 'all' ? all : stats(groups.get(key) ?? [])
      const count = fmt(s.calls)
      const caption = key === 'all' ? t('usage.calls', { count }) : l('calls', { count })
      const extra = missing(s) || (key !== 'all' && all.total ? percent(share(s, all)) : '')
      return button('scope-' + key, { key, 'aria-pressed': scope === key,
        onClick: () => setFilters({ scope: scope === key ? 'all' : key }) },
      h('span', { style: { '--hue': color } }, icon(glyph, 17), scopeName(key)),
      h('strong', null, fmt(s.total)),
      h('small', null, [caption, extra].filter(Boolean).join(' · ')))
    }))
  }

  function Trend({ rows, data, filters, setFilters, bots, byTime, timeKey, open }) {
    const dates = data.dates
    const buckets = groupBy(rows, byTime ? timeKey : row => row.date)
    const keys = byTime ? intervals.map((_, index) => String(index)) : dates
    if (byTime && buckets.has('unknown')) keys.push('unknown')
    const present = new Set(rows.map(row => row.bot))
    const visible = [...bots.values()].filter(bot => present.has(bot.id))
    const columns = keys.map(key => {
      const items = buckets.get(key) || []
      const groups = groupBy(items, row => row.bot)
      const parts = visible.filter(b => groups.has(b.id)).map(b => ({ ...b, ...stats(groups.get(b.id)) }))
      const name = byTime ? intervals[key] || l('noTime') : md(key)
      return { key, name, items, parts, ...stats(items) }
    })
    const max = Math.max(1, ...columns.map(col => col.total ?? 0))
    // Keep enough headroom for the number above the busiest bar.
    const target = max * 1.14 / 4
    const unit = 10 ** Math.max(0, Math.floor(Math.log10(target)))
    const step = [1, 1.2, 1.5, 2, 2.5, 3, 4, 5, 6, 8, 10].find(n => n * unit >= target)
    const peak = Math.ceil(step * unit) * 4
    const compact = new Intl.NumberFormat(t('language'), { notation: 'compact', maximumSignificantDigits: 3 })
    const dense = columns.length > 7
    const range = [dates.length > 1 ? md(dates[0]) + ' – ' + md(data.today) : md(data.today),
      dates.length < filters.days && t('usage.available', { count: fmt(dates.length) })].filter(Boolean).join(' · ')
    const field = byTime ? 'hours' : 'day'
    const selected = filters[field]
    const dot = color => h('i', { className: 'mb-report-dot', style: { background: color } })
    return h('div', { className: 'mb-report-trend' },
      h('div', { className: 'mb-report-line' },
        h('h3', null, l(byTime ? 'hourly' : 'daily'), h('small', null, range)),
        h('div', { className: 'mb-report-legend' }, visible.map(({ id, name, color }) =>
          button('bot-' + id, { key: id, 'aria-pressed': filters.bot === id, title: l('filterBot', { bot: name }),
            onClick: () => setFilters({ bot: filters.bot === id ? '' : id }) },
          dot(color), h('span', null, id === 'cobot' ? 'CoBot' : name.replace(/^CoBot-/, '')))))),
      h('div', { className: 'mb-report-plot', 'data-dense': dense },
        [0, 1, 2, 3, 4].map(i => h('div', { key: i, className: 'mb-report-grid', 'aria-hidden': true,
          style: { bottom: i * 25 + '%' } }, h('span', null, compact.format(peak * i / 4)))),
        columns.map((col, i) => {
          const { key, name, parts, total, items } = col
          const tick = !dense || i === columns.length - 1 ||
            (i % Math.ceil(columns.length / 6) === 0 && i < columns.length - Math.floor(columns.length / 7))
          const height = (total ?? 0) / peak * 100 + '%'
          const value = [fmt(total), missing(col)].filter(Boolean).join(' · ')
          return button(field + '-' + key, { key, disabled: !items.length && selected !== key,
            className: 'mb-report-bar', 'aria-label': l('select', { date: name, value }),
            'aria-pressed': selected === key, 'data-muted': !!selected && selected !== key,
            style: { '--x': (i + .5) * 100 / columns.length + '%', '--v': height },
            onClick: () => byTime && key === 'unknown'
              ? open({ title: name, entries: items, group: 'day', key: data.today })
              : setFilters({ [field]: selected === key ? '' : key }),
            onKeyDown: e => { if (e.key === 'Escape') setFilters({ [field]: '' }) } },
          h('span', { className: 'mb-report-stack' }, parts.map(p => p.total > 0 &&
            h('i', { key: p.id, style: { flex: p.total, background: p.color } }))),
          !dense && !!items.length && h('span', { className: 'mb-report-top' }, fmt(total)),
          tick && h('time', null, name),
          !!items.length && h('span', { className: 'mb-report-tip', 'aria-hidden': true },
            h('strong', null, byTime ? name : key),
            parts.map(p => h('span', { key: p.id }, dot(p.color), h('span', null, p.name), h('b', null, fmt(p.total)))),
            h('b', null, value)))
        })))
  }

  function Details({ rows, allEntries, mode, summary, bots, time, face, label, open }) {
    const [sort, setSort] = React.useState({ key: 'total', desc: true })
    const [limit, setLimit] = React.useState(40)
    const groups = groupBy(rows, mode === 'task' ? taskKey(allEntries) : row => row[mode])
    const records = [...groups].map(([key, entries], i) => {
      const row = mode === 'task' ? entries.reduce((a, b) => a.at <= b.at ? a : b) : entries[0]
      const unlinked = mode === 'task' && !row.task && !row.run
      const linked = mode === 'task' && !unlinked && !row.task && key !== row.run
      const title = unlinked ? l(row.legacy ? 'history' : 'unlinked') : label(mode, linked ? { ...row, task: key } : row)
      const caption = mode === 'task'
        ? [md(row.date), !row.legacy && row.at > 0 && time.format(row.at), unlinked ? label('kind', row) : label('room', row)]
          .filter(Boolean).join(' · ')
        : mode === 'room' && entries.every(e => e.bot === row.bot) ? label('bot', row) : ''
      const color = mode === 'bot' ? bots.get(key).color : palette[i % palette.length]
      const glyph = mode === 'kind' ? kindIcons[row.kind] : roomIcons[row.roomType]
      const s = stats(entries)
      return { key, entries, title, caption, glyph, color, ...s, percent: share(s, summary) }
    })
    records.sort((a, b) => {
      const x = a[sort.key], y = b[sort.key]
      if (x == null || y == null) return (x == null) - (y == null)
      return (sort.key === 'title' ? x.localeCompare(y, t('language')) : x - y) * (sort.desc ? -1 : 1)
    })
    const fields = { title: mode === 'kind' ? t('usage.purpose') : l(mode), calls: l('count'), input: l('input'),
      output: l('output'), rate: l('rate'), percent: l('percent'), total: 'Token' }
    return h('div', { className: 'mb-report-list' },
      h('div', { className: 'mb-report-row mb-report-cols' }, Object.entries(fields).map(([key, name]) =>
        button('sort-' + key, { key, className: 'mb-report-' + key, 'aria-pressed': sort.key === key,
          onClick: () => setSort({ key, desc: key === sort.key ? !sort.desc : key !== 'title' }) },
        name, sort.key === key && h('span', { 'aria-hidden': true }, sort.desc ? '↓' : '↑')))),
      records.slice(0, limit).map(r => {
        const warn = missing(r)
        const caption = [r.caption, warn].filter(Boolean).join(' · ')
        return button('detail', { key: r.key, 'data-group': mode, className: 'mb-report-row',
          onClick: () => open({ group: mode, key: r.key, title: r.title, entries: r.entries }) },
        h('span', { className: 'mb-report-name' },
          mode === 'bot' ? face(r.key, 27) : h('span', { className: 'mb-report-badge', style: { '--hue': r.color } },
            icon(r.glyph || 'history', 17)),
          h('span', { title: [r.title, caption].filter(Boolean).join(' · ') }, r.title, caption && h('small', null, caption))),
        h('span', { className: 'mb-report-calls' }, fmt(r.calls)),
        h('span', { className: 'mb-report-input' }, r.input == null ? '—' : fmt(r.input)),
        h('span', { className: 'mb-report-output' }, r.output == null ? '—' : fmt(r.output)),
        h('span', { className: 'mb-report-rate', title: l('coverage', coverage(r)) }, percent(r.rate, 2),
          r.cacheReports < r.calls && h('sup', null, '*')),
        h('span', { className: 'mb-report-part' },
          h('span', null, h('i', { style: { width: (r.percent ?? 0) * 100 + '%', background: r.color } })),
          h('span', null, percent(r.percent))),
        h('b', { title: warn || undefined }, fmt(r.total)), icon('next', 14))
      }),
      records.length > limit && button('more', { className: 'mb-report-more', onClick: () => setLimit(limit + 40) },
        l('more', { count: fmt(records.length - limit) })))
  }

  return function UsageReport({ data, entries, filters, setFilters, open, goLogs, face, label }) {
    const [mode, setMode] = React.useState('bot')
    const { scope, day, kind, hours, days } = filters
    const time = new Intl.DateTimeFormat('en-GB', { timeZone: data.timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    const timeKey = row => row.at > 0 && !row.legacy ? String(Math.floor(Number(time.format(row.at).slice(0, 2)) / 6)) : 'unknown'
    const rows = kind ? entries.filter(row => row.kind === kind) : entries
    const selected = scope === 'all' ? rows : rows.filter(row => scopeOf(row) === scope)
    const byTime = days === 1 && selected.some(row => !row.legacy && row.at > 0)
    const detail = selected.filter(row => (!day || row.date === day) && (!hours || timeKey(row) === hours))
    const s = stats(detail)
    // Use the full catalog so selecting a bot never changes its chart color.
    const bots = new Map()
    const catalog = new Set((data.bots ?? []).map(bot => bot.id))
    const samples = new Map(entries.map(row => [row.bot, row]))
    for (const id of samples.keys()) catalog.add(id)
    for (const id of ['cobot', 'system', 'unassigned']) catalog.delete(id)
    const ids = ['cobot', ...catalog, 'system', 'unassigned']
    for (const [i, id] of ids.entries()) {
      if (!samples.has(id)) continue
      const color = id === 'cobot' ? '#5c91cc' : id === 'system' ? '#a6acbf'
        : id === 'unassigned' ? '#786c7e' : palette[(i - 1) % palette.length]
      bots.set(id, { id, name: label('bot', samples.get(id)), color })
    }
    const shown = [scope !== 'all' && scopeName(scope), day && md(day), hours && intervals[hours]].filter(Boolean).join(' · ')
    return h('div', { className: 'mb-report' },
      h('section', { className: 'mb-report-board' },
        h(Metrics, { rows, scope, setFilters }),
        !!selected.length && h(Trend, { rows: selected, data, filters, setFilters, bots, byTime, timeKey, open })),
      h('div', { className: 'mb-report-line mb-report-head' },
        h('h3', null, l('detail'), shown && h('small', null, shown)),
        h('div', { className: 'mb-report-tabs', role: 'group', 'aria-label': l('groups') },
          modes.map(key => button('by-' + key, { key, 'aria-pressed': mode === key, onClick: () => setMode(key) }, l('by' + key))))),
      detail.length ? h(Details, { key: mode, mode, rows: detail, allEntries: data.entries ?? entries,
        summary: s, bots, time, face, label, open })
        : h('div', { className: 'mb-report-empty' },
          icon('search', 24), h('h3', null, l('empty')),
          button('reset', { onClick: () => setFilters({ bot: '', room: '', scope: 'all', day: '', kind: '', hours: '' }) }, l('reset'))),
      !!s.calls && h('div', { className: 'mb-report-line mb-report-footer' },
        h('p', null, icon('info', 14),
          h('span', null, s.cacheReports < s.calls && '* ',
            s.rate == null ? t('usage.cacheMissing') + ' · ' + l('coverage', coverage(s))
              : l('cache', { ratio: percent(s.rate, 2), ...coverage(s) }),
            s.reports < s.calls && ' ' + l('missing', { count: fmt(s.calls - s.reports) }))),
        button('logs', { onClick: () => goLogs() }, l('logs'), icon('arrow', 15))))
  }
}
