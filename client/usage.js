// A project estimate is a subset of its existing input. Only the identified
// memory fragments are combined with maintenance, never the whole request.
export function createUsage({ React, h, t, Problem, useView, icon }) {
  const l = (name, args) => t('usage.' + name, args)
  const meter = name => t('meter.' + name)
  const number = n => n == null ? l('unknown') : n.toLocaleString(t('language'))
  const percent = (n, d, digits = 1) => {
    if (!d || n > d) return l('unknown')
    const halfStep = .5 * 10 ** (-digits - 2)
    if (n > 0 && n / d < halfStep) return digits === 1 ? '<0.1%' : '<0.01%'
    if (n < d && n / d >= 1 - halfStep) return digits === 1 ? '>99.9%' : '>99.99%'
    return (n / d).toLocaleString(t('language'), { style: 'percent', maximumFractionDigits: digits })
  }
  const count = (key, n) => l(key, { count: number(n) })
  const btn = (key, props, ...children) => h('button', {
    type: 'button', 'data-memory': 'usage-' + key, ...props,
  }, ...children)
  const colors = { memory: 'var(--use-purple)', cobot: 'var(--use-green)' }
  const purposeColors = {
    project: colors.memory, maintenance: '#9286df', followup: '#41b3af', chat: colors.cobot, compaction: '#e4a24b',
  }
  const assistant = ['followup', 'chat', 'compaction']
  const maintenance = ['extract', 'organize', 'clean']
  const skillFields = ['skillCatalog', 'skillBody', 'skillTools']
  const fields = ['calls', 'reports', 'cacheReports', 'input', 'output', 'hit', 'miss', 'failed',
    'context', 'retrieval', 'prompt', 'estimateReported', 'skipped', ...skillFields]
  function sum(rows, kinds) {
    const totals = Object.fromEntries(fields.map(key => [key, 0]))
    for (const row of rows) {
      if (kinds && !kinds.includes(row.kind)) continue
      for (const key of fields) totals[key] += row[key] ?? 0
    }
    return totals
  }
  const estimate = r => r.context + r.retrieval + r.prompt
  const tokens = r => r.calls && !r.reports ? null : r.input + r.output
  const missing = r => r.calls > r.reports
  const reported = r => l('coverage', { reports: number(r.reports), calls: number(r.calls) })
  const coverage = r => [reported(r),
    missing(r) && count('missing', r.calls - r.reports), r.failed && count('failed', r.failed)].filter(Boolean).join(' · ')
  const share = r => r.input > 0 && r.estimateReported <= r.input ? percent(r.estimateReported, r.input, 2) : ''
  const cache = r => r.cacheReports && r.hit + r.miss ? percent(r.hit, r.hit + r.miss, 2) : ''
  const average = r => l('average', { value: number(Math.round(estimate(r) / r.calls)) })
  function summarize(rows) {
    const project = sum(rows, ['project'])
    const upkeep = sum(rows, maintenance)
    const cobot = sum(rows, assistant)
    const estimated = !!project.calls
    const memory = estimated ? estimate(project) + (tokens(upkeep) ?? 0) : tokens(upkeep)
    const partial = missing(upkeep) || missing(cobot) || !estimated
    const unreported = !estimated && !upkeep.reports && !cobot.reports && (upkeep.calls || cobot.calls)
    const combined = unreported ? null : (memory ?? 0) + (tokens(cobot) ?? 0)
    return { project, upkeep, cobot, memory, assistant: tokens(cobot), estimated, partial, combined }
  }
  function scopesOf(data) {
    const names = new Map()
    return data.scopes.map(({ id, title }) => {
      const base = id === 'global' ? l('shared') : title || l('untitled')
      const n = (names.get(base) ?? 0) + 1
      names.set(base, n)
      return { id, name: n > 1 ? base + ' (' + n + ')' : base }
    })
  }
  function byScope(rows, scopes) {
    const buckets = new Map()
    for (const row of rows) {
      if (!buckets.has(row.scope)) buckets.set(row.scope, [])
      buckets.get(row.scope).push(row)
    }
    return scopes.filter(s => buckets.has(s.id)).map(({ id, name }) => ({
      id, name, totals: sum(buckets.get(id)),
    }))
  }
  const line = (name, value, key = name) => h('div', { key, className: 'mb-use-line' }, h('span', null, name), h('b', null, value))
  const dot = color => h('i', { className: 'mb-use-dot', 'aria-hidden': true, style: { background: color } })
  const amount = (value, estimated = false) => (estimated && value != null ? '≈ ' : '') + number(value)
  const period = days => l(days === 1 ? 'today' : 'days' + days)
  const heading = (key, days) => l('heading', { period: period(days), name: l(key) })
  const dateRange = data => (data.dates.length > 1 ? data.dates[0] + ' – ' : '') + data.today
  const cacheNote = r => cache(r) ? l('cacheNote', { ratio: cache(r), known: number(r.cacheReports) }) : l('cacheMissing')

  const seriesValue = (totals, key) => key === 'sum' ? totals.combined : key === 'memory' ? totals.memory : totals.assistant
  const seriesAmount = (totals, key) => amount(seriesValue(totals, key), key !== 'cobot' && totals.estimated)
  const incomplete = (totals, key) => key === 'sum' ? totals.partial : key === 'memory'
    ? !totals.estimated || missing(totals.upkeep) : missing(totals.cobot)

  function Overview({ days, totals, series, choose }) {
    const { project, upkeep, cobot, partial, estimated } = totals
    const ratio = share(project)
    const hitRate = cache(cobot)
    const memory = !estimated ? l('maintenanceOnly') : ratio ? l('share', { ratio }) : average(project)
    const info = {
      sum: l('unit'),
      memory: missing(upkeep) ? l('partial') + ' · ' + reported(upkeep) : memory,
      cobot: missing(cobot) ? l('partial') + ' · ' + reported(cobot)
        : [count('calls', cobot.calls), hitRate && l('cacheRate', { ratio: hitRate })].filter(Boolean).join(' · '),
    }
    return h('div', { className: 'mb-use-board' }, ['sum', 'memory', 'cobot'].map(key =>
      btn(key, { key, className: 'mb-use-card', 'aria-pressed': key === series, onClick: () => choose(key),
        style: { '--hue': colors[key] || colors.memory } },
        h('h3', null, key !== 'sum' && dot(colors[key]), heading(key === 'sum' && partial ? 'partialSum' : key, days)),
        h('strong', null, seriesAmount(totals, key)),
        h('small', null, info[key]))))
  }

  function purposes(data, totals, series) {
    const { project, upkeep, estimated } = totals
    const items = [
      { id: 'project', group: 'memory', value: estimated ? estimate(project) : null, method: l('estimate'),
        meta: estimated && count('requests', project.calls) },
      { id: 'maintenance', group: 'memory', value: tokens(upkeep), method: l(missing(upkeep) ? 'partial' : 'reported'),
        meta: count('calls', upkeep.calls) },
      ...assistant.map(id => {
        const r = sum(data.rows, [id])
        const rounds = (data.rounds ?? []).filter(row => row.kind === id)
        const known = id !== 'compaction' && r.calls > 0 && sum(rounds).calls === r.calls
        return { id, group: 'cobot', value: tokens(r), method: l(missing(r) ? 'partial' : 'reported'),
          meta: known ? count('turns', rounds.length) : count('calls', r.calls) }
      }),
    ].filter(item => series === 'sum' || item.group === series)
    const total = seriesValue(totals, series)
    // A partial subtotal can compare known amounts, but one reported category
    // alone would read as 100% even when the other amounts are unknown.
    const comparable = total > 0 && (!incomplete(totals, series) || items.filter(item => item.value > 0).length > 1)
    return items.map(item => ({
      ...item, color: purposeColors[item.id], label: item.id === 'project' && !estimated ? l('noSample') : amount(item.value, item.id === 'project'),
      ratio: comparable && item.value != null ? item.value / total : null,
    }))
  }

  const rangeLabel = (data, days) => dateRange(data) +
    (data.dates.length < days ? ' · ' + count('available', data.dates.length) : '')

  function Trend({ daily, data, series, day, selectDay, days }) {
    const selected = ['memory', 'cobot'].filter(id => series === 'sum' || id === series)
    const labels = record => selected.map(id => {
      const note = id === 'memory' && !record.estimated ? 'maintenanceOnly' : incomplete(record, id) ? 'partial' : ''
      return [id, seriesAmount(record, id) + (note ? ' · ' + l(note) : '')]
    })
    const max = Math.max(1, ...daily.map(record => seriesValue(record, series) ?? 0))
    const step = 10 ** Math.max(0, Math.floor(Math.log10(max)) - 1)
    const peak = Math.ceil(max / (4 * step)) * 4 * step
    const compact = new Intl.NumberFormat(t('language'), { notation: 'compact', maximumSignificantDigits: 3 })
    const dense = daily.length > 7
    return h('div', { className: 'mb-use-trend' },
      h('div', { className: 'mb-use-bar' },
        h('h3', null, meter('daily'), h('small', null, rangeLabel(data, days))),
        h('small', null, meter('drill'))),
      h('div', { className: 'mb-use-plot', 'data-dense': dense },
        [0, .25, .5, .75, 1].map(y => h('div', { className: 'mb-use-axis', key: y, style: { bottom: y * 100 + '%' },
          'aria-hidden': true }, h('span', null, compact.format(peak * y)))),
        daily.map((record, i) => {
          const { date } = record
          const parts = labels(record)
          const label = [date, ...parts.map(([id, text]) => l(id) + ' ' + text)].join(' · ')
          const show = !dense || i === daily.length - 1 ||
            (i % Math.ceil(daily.length / 6) === 0 && i < daily.length - Math.floor(daily.length / 7))
          return btn('day-' + date, { key: date, className: 'mb-use-day', 'aria-label': label,
            'aria-pressed': day === date, onClick: () => selectDay(date),
            'data-muted': !!day && day !== date, 'data-edge': i === 0 || i === daily.length - 1,
            onKeyDown: e => { if (e.key === 'Escape') selectDay('') },
            style: { '--x': (i + .5) * 100 / daily.length + '%' } },
          h('span', { className: 'mb-use-stack', style: { height: (seriesValue(record, series) ?? 0) / peak * 100 + '%' } },
            selected.map(id => seriesValue(record, id) > 0 && h('i', { key: id,
              style: { flex: seriesValue(record, id), background: colors[id] } }))),
          show && h('time', null, date.slice(5).replace('-', '/')),
          h('span', { className: 'mb-use-tip', 'aria-hidden': true }, date + ' · token',
            parts.map(([id, text]) => h('span', { key: id }, l(id), h('b', null, text)))))
        })))
  }

  // The server groups a full turn only once, even if it crosses midnight.
  // A daily breakdown must not subtract a longer turn from a shorter bucket.
  function onDay(data, day) {
    if (!day) return data
    const rows = data.rows.filter(row => row.date === day)
    const selected = (data.rounds ?? []).filter(row => row.date === day)
    const rounds = assistant.flatMap(kind => {
      const daily = sum(rows, [kind])
      const tracked = sum(selected, [kind])
      return fields.some(key => tracked[key] > daily[key]) ? [] : selected.filter(row => row.kind === kind)
    })
    return { ...data, dates: [day], today: day, rows, rounds: rounds.sort((a, b) => b.at - a.at) }
  }

  // Each arc is a pointer shortcut to the corresponding keyboard-accessible row.
  function Donut({ items, totals, series, highlight, active, open }) {
    let offset = 0
    const total = seriesValue(totals, series)
    const value = total < 100000 ? seriesAmount(totals, series)
      : '≈ ' + total.toLocaleString(t('language'), { notation: 'compact', maximumSignificantDigits: 3 })
    const label = l(incomplete(totals, series) ? 'partialSum' : series)
    return h('div', { className: 'mb-use-donut', 'aria-hidden': true, 'data-count': items.length },
      h('svg', { viewBox: '0 0 100 100', fill: 'none', strokeWidth: 15 }, items.map(({ id, ratio, color }) => {
        if (!ratio) return null
        const start = offset
        offset += ratio
        return h('circle', { key: id, cx: 50, cy: 50, r: 40, pathLength: 1, stroke: color,
          strokeDasharray: ratio === 1 ? undefined : ratio + ' 1', strokeDashoffset: -start,
          'data-muted': !!active && active.id !== id,
          onPointerEnter: () => highlight(id), onPointerLeave: () => highlight(''), onClick: () => open(id) })
      })),
      h('div', null, h('small', null, active ? l(active.id) : label),
        h('strong', null, active ? percent(active.ratio, 1) : value)))
  }

  function Details({ data, totals, days, day, selectDay, mode, setMode, series, daily, open }) {
    const ref = React.useRef()
    const [highlighted, highlight] = React.useState('')
    React.useEffect(() => {
      if (day) ref.current?.scrollIntoView({ block: 'nearest' })
    }, [day])
    const byDay = daily.length > 1 && mode === 'day'
    const items = byDay ? [] : purposes(data, totals, series)
    const partial = !byDay && incomplete(totals, series)
    const chart = items.some(item => item.ratio > 0)
    const active = items.find(item => item.id === highlighted && item.ratio > 0)
    const head = byDay ? [meter('date'), l('memory'), l('cobot'), meter('combined')]
      : [l('purpose'), meter('method'), meter(partial && chart ? 'subtotalShare' : 'share'), 'Token']
    return h('section', { ref, className: 'mb-use-details' },
      h('div', { className: 'mb-use-bar' },
        h('h3', null, meter('details'),
          daily.length === 1 && h('small', null, rangeLabel(data, days)),
          day && btn('clear-day', { onClick: () => selectDay(''), 'aria-label': meter('reset') }, day, ' ×')),
        daily.length > 1 && h('div', { className: 'mb-use-modes' }, ['purpose', 'day'].map(id =>
          btn('by-' + id, { key: id, 'aria-pressed': mode === id, onClick: () => setMode(id) }, meter(id))))),
      h('div', { className: 'mb-use-breakdown', 'data-chart': chart },
        chart && h(Donut, { items, totals, series, highlight, active, open }),
        h('div', { className: 'mb-use-table', 'data-dates': byDay },
          h('div', { className: 'mb-use-row' }, head.map(key => h('span', { key }, key))),
          byDay ? daily.slice().reverse().map(record =>
            btn('date-' + record.date, { key: record.date, className: 'mb-use-row', onClick: () => selectDay(record.date) },
              h('span', null, record.date.slice(5).replace('-', '/')),
              h('span', null, seriesAmount(record, 'memory')),
              h('span', null, seriesAmount(record, 'cobot')),
              h('span', null, seriesAmount(record, 'sum'), record.partial && h('small', null, l('partialSum')), icon('next', 15))))
            : items.map(({ id, color, label, method, ratio, meta }) =>
              btn(id, { key: id, className: 'mb-use-row', onClick: () => open(id), 'aria-haspopup': 'dialog',
                'data-highlight': active?.id === id, onPointerEnter: () => highlight(id), onPointerLeave: () => highlight(''),
                onFocus: () => highlight(id), onBlur: () => highlight('') },
                h('span', null, dot(color), h('span', null, l(id), meta && h('small', null, meta))),
                h('span', null, method),
                h('span', null, ratio == null ? '—' : percent(ratio, 1)),
                h('span', null, label, icon('next', 15)))))),
      partial && h('small', null, meter(chart ? 'subtotalNote' : 'noShares')),
      h('div', { className: 'mb-use-aux' },
        btn('tokens', { 'aria-haspopup': 'dialog', onClick: () => open('tokens') }, icon('usage', 15), l('tokens'), icon('next', 14)),
        h(SkillInput, { data, open }),
        h(Other, { data, open })))
  }

  const note = text => h('p', { className: 'mb-use-note' }, text)
  const card = (title, content, { id, expanded, subtitle, value, glyph = 'projects' } = {}) =>
    h('details', { key: id ?? title, className: 'mb-use-record', open: expanded },
      h('summary', null, icon(glyph, 17), h('span', null, title, subtitle && h('small', null, subtitle)),
        value, icon('next', 14)), h('div', null, content))

  function breakdownList(rows) {
    const palette = ['#6965d9', '#aaa5ee', '#39ac99', '#df9b46']
    const total = rows.reduce((n, [, value]) => n + (value ?? 0), 0)
    return h(React.Fragment, null,
      total > 0 && h('div', { className: 'mb-use-strip', 'aria-hidden': true }, rows.map(([key, value], i) =>
        value > 0 && h('i', { key, style: { flex: value, background: palette[i] } }))),
      rows.map(([key, value], i) => line(h('span', null, dot(palette[i]), l(key)), number(value), key)))
  }
  function reportLines(r) {
    const cacheRows = r.cacheReports
      ? [['hit', r.hit], ['miss', r.miss], ...(r.reports > r.cacheReports ? [['unsplit', r.input - r.hit - r.miss]] : [])]
      : [['input', tokens(r) == null ? null : r.input]]
    return breakdownList([...cacheRows, ['output', tokens(r) == null ? null : r.output]])
  }
  const summary = (value, meta, text) => h('div', { className: 'mb-use-summary' },
    h('div', { className: 'mb-use-bar' }, h('strong', null, value), h('small', null, meta)), text && h('p', null, text))
  const select = (id, label, choices, value, change) => h('label', null, l(label),
    h('select', { 'data-memory': 'usage-' + id, value, onChange: e => change(e.target.value) },
      choices.map(([key, name]) => h('option', { value: key, key }, name))))
  const withUnit = value => value == null ? l('unknown') : number(value) + ' token'

  function ScopeDetail({ data, kind, filter, setFilter }) {
    const project = kind === 'project'
    const rows = data.rows.filter(r => project ? r.kind === 'project' : maintenance.includes(r.kind))
    const scopes = byScope(rows, scopesOf(data))
    const chosen = scopes.find(s => s.id === filter)
    const subset = chosen ? rows.filter(row => row.scope === filter) : rows
    const total = chosen?.totals ?? sum(rows)
    const fields = project ? ['context', 'retrieval', 'prompt'].map(k => [k, total[k]])
      : maintenance.map(k => [k, tokens(sum(subset, [k]))])
    const value = row => project ? estimate(row) : tokens(row)
    const projectNote = share(total) ? l('projectNote', { input: number(total.input), ratio: share(total) }) : l('projectMissing')
    return h(React.Fragment, null,
      scopes.length > 0 && h('div', { className: 'mb-use-filters' },
        select('scope', 'range', [['', l(project ? 'allProjects' : 'allScopes')], ...scopes.map(s => [s.id, s.name])],
          chosen?.id ?? '', setFilter)),
      !total.calls ? note(l(project ? 'noProject' : 'noRequests')) :
        h(React.Fragment, null,
          summary(amount(value(total), project) + (value(total) == null ? '' : ' token'),
            count(project ? 'requests' : 'calls', total.calls),
            [project && average(total), project ? projectNote : cacheNote(total), coverage(total)].filter(Boolean).join(' · ')),
          card(l(project ? 'byContent' : 'byJob'), breakdownList(fields),
            { expanded: true, subtitle: l(project ? 'estimatedInput' : 'total') }),
          !project && card(l('io'), reportLines(total), { glyph: 'usage' }),
          !chosen && card(l(project ? 'byProject' : 'byScope'),
            scopes.sort((a, b) => value(b.totals) - value(a.totals)).map(({ name, id, totals }) =>
              line(name, amount(value(totals), project), id)), { glyph: 'workspace', expanded: scopes.length === 1 })),
      card(l('how'), note(l(project ? 'rules1' : 'maintenanceNote')), { glyph: 'info' }))
  }

  function AssistantDetail({ total }) {
    return h(React.Fragment, null,
      summary(withUnit(tokens(total)), coverage(total), cacheNote(total)),
      card(l('io'), h(React.Fragment, null, reportLines(total), line(l('total'), number(tokens(total)))), { expanded: true, glyph: 'context' }),
      !!total.skipped && note(count('skipped', total.skipped)))
  }

  function RoundDetail({ data, kind, source, setKind, setSource }) {
    const compact = kind === 'compaction'
    const kinds = kind === 'all' ? ['chat', 'followup'] : [kind]
    const rounds = (data.rounds ?? []).filter(r => kinds.includes(r.kind))
    const selected = source === 'used' ? rounds.filter(r => r.connectorCalls > 0) : rounds
    // The daily buckets remain authoritative. Old requests and attempts
    // without a verified turn are never promoted to invented rounds.
    const total = sum(data.rows, kinds)
    const known = sum(rounds)
    const rest = Object.fromEntries(fields.map(k => [k, total[k] - known[k]]))
    const stats = source === 'used' ? sum(selected) : total
    const hasOrigin = rounds.some(r => r.connectorCalls != null)
    const recorded = selected.length && !compact && stats.calls === sum(selected).calls
    const hasUnknown = rest.calls > 0 || rounds.some(r => r.connectorCalls == null)
    const time = new Intl.DateTimeFormat(t('language'), { hour: '2-digit', minute: '2-digit', hour12: false })
    return h(React.Fragment, null,
      !compact && h('div', { className: 'mb-use-filters' },
        select('purpose', 'purpose', ['all', 'followup', 'chat'].map(k => [k, l(k)]), kind, setKind),
        (hasOrigin || source === 'used') && select('origin', 'origin', [['all', l('allRecords')], ['used', l('used')]], source, setSource)),
      summary(withUnit(tokens(stats)), [recorded && count('turns', selected.length), count('calls', stats.calls)].filter(Boolean).join(' · '),
        compact ? l('compactionNote') : l(source === 'used' ? 'connectedNote' : 'roundNote')),
      missing(stats) && note(coverage(stats)),
      !compact && hasUnknown && note(l('unknownOrigin')),
      source === 'all' && rest.calls > 0 && card(l('untracked'),
        h(React.Fragment, null, reportLines(rest), note(coverage(rest))),
        { expanded: !rounds.length, subtitle: count('calls', rest.calls), value: number(tokens(rest)), glyph: 'history' }),
      selected.map((r, index) => {
        const connector = r.connectorCalls == null ? 'notRecorded' : r.connectorCalls > 0 ? 'used' : 'unused'
        return card(l(r.kind) + ' · ' + r.date.slice(5).replace('-', '/') + ' ' + time.format(r.at),
          h(React.Fragment, null, reportLines(r), note([coverage(r),
            r.connectorCalls > 0 && count('queries', r.connectorCalls)].filter(Boolean).join(' · '))),
          { id: r.kind + '-' + r.at + '-' + index, expanded: index === 0, glyph: r.connectorCalls > 0 ? 'connector' : 'context',
            subtitle: compact ? l('compaction') : l(connector),
            value: h('span', null, number(tokens(r)), h('small', null, count('calls', r.calls))) })
      }),
      !stats.calls && note(l('noRequests')),
      !!stats.skipped && note(count('skipped', stats.skipped)))
  }

  // This is a view into already submitted prompts, including replays and
  // delegated work. It is separate from the additive memory + CoBot chart.
  function SkillInput({ data, open }) {
    const input = r => skillFields.reduce((n, key) => n + (r[key] ?? 0), 0)
    const rows = data.rows.filter(r => input(r) > 0)
    const total = sum(rows)
    const value = amount(input(total), true)
    if (open) return rows.length ? btn('skillInput', { 'aria-haspopup': 'dialog', onClick: () => open('skillInput') },
      l('skillInput'), ' ', value, icon('next', 14)) : null
    return h(React.Fragment, null,
      summary(value + ' token', l('estimatedInput'), l('skillNote')),
      card(l('byContent'), breakdownList(skillFields.map(key => [key, total[key]])), { expanded: true, glyph: 'context' }),
      card(l('byScope'), byScope(rows, scopesOf(data)).map(({ id, name, totals }) =>
        line(name, amount(input(totals), true), id)), { expanded: true, glyph: 'workspace' }))
  }

  function Other({ data, open }) {
    const delegated = sum(data.rows, ['delegated'])
    const other = sum(data.rows, ['unknown'])
    if (open) return btn('other', { className: 'mb-use-other', 'aria-haspopup': 'dialog', onClick: () => open('other') },
      h('b', null, l('other')), h('span', null, l('delegated'), ' ', h('b', null, number(tokens(delegated)))),
      h('span', null, l('unclassified'), ' ', h('b', null, number(tokens(other)))), icon('next', 14))
    return h(React.Fragment, null,
      card(l('delegated'), h(React.Fragment, null,
        byScope(data.rows.filter(r => r.kind === 'delegated'), scopesOf(data)).map(({ name, id, totals }) =>
          line(name + ' · ' + coverage(totals), number(tokens(totals)), id)), note(l('delegatedNote'))),
      { expanded: true, value: withUnit(tokens(delegated)), subtitle: coverage(delegated), glyph: 'workspace' }),
      card(l('unclassified'), note(l('unknownNote')), { expanded: true,
        value: withUnit(tokens(other)), subtitle: coverage(other), glyph: 'info' }))
  }

  function Help({ totals }) {
    const { memory, cobot, estimated, partial, combined } = totals
    return h(React.Fragment, null,
      h('div', { className: 'mb-use-summary' }, h('b', null, l('formula')),
        line(l(estimated ? 'memory' : 'maintenanceOnly'), amount(memory, estimated)),
        line(l('cobot'), number(tokens(cobot))),
        line(l(partial ? 'partialSum' : 'sum'), amount(combined, estimated)),
        h('p', null, l('rules2'))),
      card(l('memory'), note(l('rules1')), { expanded: true }),
      card(l('cobot'), note(l('assistantNote')), { expanded: true, glyph: 'context' }),
      card(l('skillInput'), note(l('skillNote')), { glyph: 'context' }),
      card(l('connectors'), note(l('connectedNote')), { glyph: 'connector' }))
  }

  function Drawer({ data, totals, kind, changeKind, source, setSource, filter, setFilter, close }) {
    const ref = React.useRef(null)
    const title = React.useId()
    React.useEffect(() => {
      const dialog = ref.current
      dialog.showModal()
      return () => dialog.close()
    }, [])
    const round = ['all', ...assistant].includes(kind)
    const label = round ? (kind === 'compaction' ? 'compaction' : 'rounds') : kind === 'help' ? 'how' : kind
    return h('dialog', { ref, 'aria-labelledby': title, className: 'mb-use-drawer', 'data-memory': 'usage-drawer',
      onCancel: close, onClick: e => {
        if (e.target === e.currentTarget && e.clientX < e.currentTarget.getBoundingClientRect().left) close()
      } },
    h('div', { className: 'mb-use-drawer-top' },
      h('div', { className: 'mb-use-bar' }, h('h3', { id: title }, l(label)),
        btn('close', { 'aria-label': l('close'), onClick: close }, '×')),
      h('small', null, dateRange(data) + ' · ' + l('unit'))),
    round ? h(RoundDetail, { data, kind, source, setKind: changeKind, setSource }) :
      kind === 'tokens' ? h(AssistantDetail, { total: totals.cobot }) :
      kind === 'help' ? h(Help, { totals }) :
      kind === 'skillInput' ? h(SkillInput, { data }) :
      kind === 'other' ? h(Other, { data }) : h(ScopeDetail, { data, kind, filter, setFilter }))
  }

  function Usage({ active, request }) {
    const [days, setDays] = React.useState(request?.days ?? 7)
    const [kind, select] = React.useState('')
    const [source, setSource] = React.useState('all')
    const [filters, change] = React.useState({})
    const [series, setSeries] = React.useState('sum')
    const [date, setDate] = React.useState('')
    const [mode, setMode] = React.useState('purpose')
    const last = React.useRef(request)
    const scroll = React.useRef()
    const { data, error } = useView(active ? 'usage' : null, { days }, 15000)
    const helpId = React.useId()
    function choose(id) {
      setSeries(id)
      setMode('purpose')
      setDate('')
    }
    function range(value) {
      setDays(value)
      setDate('')
      setMode('purpose')
    }
    React.useEffect(() => {
      if (!active) select('')
      else if (request && last.current !== request) {
        last.current = request
        range(request.days ?? 7)
        setSeries('sum')
        select('')
        if (scroll.current) scroll.current.scrollTop = 0
      }
    }, [active, request])
    if (!active) return null
    const totals = data && summarize(data.rows)
    const daily = data?.dates.map(date => ({ date, ...summarize(data.rows.filter(row => row.date === date)) }))
    const day = data?.dates.includes(date) ? date : ''
    const detail = data && onDay(data, day)
    const subtotal = daily?.find(row => row.date === day) ?? totals
    function selectDay(next) {
      setDate(next === day ? '' : next)
      setMode('purpose')
    }
    const open = key => { setSource('all'); select(key) }
    return h('section', { className: 'mb-usage-scroll', ref: scroll, 'aria-label': l('title') },
      h('div', { className: 'mb-usage' },
        h('div', { className: 'mb-use-bar' },
          h('div', { className: 'mb-use-heading' }, h('h2', null, l('title')),
            btn('help', { 'aria-label': l('how'), 'aria-haspopup': 'dialog', 'aria-describedby': helpId,
              disabled: !data, onClick: () => open('help') }, icon('question', 19)),
            !kind && h('div', { className: 'mb-use-help', role: 'tooltip', id: helpId },
              h('strong', null, l('formula')), btn('explain', { onClick: () => open('help') }, l('view')))),
          h('div', { className: 'mb-use-period', role: 'group', 'aria-label': l('period') },
            [1, 7, 30].map(n => btn(n, { key: n, 'aria-pressed': days === n, onClick: () => range(n) }, l('days' + n))))),
        error ? h(Problem, { error }) : !data ? h('small', { role: 'status' }, t('loading')) :
          h(React.Fragment, null,
            !data.rows.length && h('p', { className: 'mb-use-empty', role: 'status' }, l('empty')),
            h('div', { className: 'mb-use-sheet' },
              h(Overview, { days, totals, series, choose }),
              daily.length > 1 && h(Trend, { data, days, daily, series, day, selectDay })),
            h(Details, { data: detail, days, daily, day, selectDay, totals: subtotal, mode, series, open,
              setMode: id => { setDate(''); setMode(id); if (id === 'day') setSeries('sum') } }),
            h('small', { className: 'mb-use-footer' }, icon('info', 14), l('footnote')),
            kind && h(Drawer, { data: kind === 'help' ? data : detail, totals: kind === 'help' ? totals : subtotal,
              kind, changeKind: select, source, setSource,
              filter: filters[kind], setFilter: id => change({ ...filters, [kind]: id }), close: () => select('') }))))
  }

  Usage.summarize = summarize
  Usage.measured = rows => {
    const total = sum(rows, [...assistant, ...maintenance, 'coord', 'delegated'])
    return { combined: tokens(total), partial: missing(total), estimated: false }
  }
  return Usage
}
