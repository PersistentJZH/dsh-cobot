// Both surfaces share the same authorized snapshot. Keep only row keys in the
// drawer so a permission change also removes already-open details on refresh.
export function createReports({ React, h, t, icon, useView, Problem, UsageReport, RunLog, Usage, Activity,
  Face, call, openCoBot, openCrew }) {
  const l = (key, args) => t('reports.' + key, args)
  const fmt = n => n == null ? t('usageReport.unknown') : n.toLocaleString(t('language'))
  const button = (name, props, ...children) =>
    h('button', { type: 'button', 'data-memory': 'report-' + name, ...props }, ...children)
  const defaults = { bot: '', room: '', scope: 'all', day: '', kind: '', hours: '', focus: '' }
  const operations = request => !!(request?.id || request?.source || request?.status)
  const scopes = { assistant: 'usage.cobot', delegate: 'usage.delegated', memory: 'usageReport.memory' }
  const clock = data => new Intl.DateTimeFormat('en-GB', { timeZone: data.timeZone,
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
  const visible = row => row.journal && !row.legacy && row.run
  const scopeOf = row => row.kind === 'delegated' ? 'delegate'
    : ['extract', 'organize', 'clean'].includes(row.kind) ? 'memory' : 'assistant'
  const sum = (entries, key) => entries.reduce((n, row) => n + row[key], 0)
  const value = entries => sum(entries, 'reports') ? sum(entries, 'input') + sum(entries, 'output') : null
  const status = row => t(row.cancelled ? 'runs.cancelled' : row.failed ? 'runs.failed' : 'journal.complete')

  function directory(data) {
    const bots = new Map([['cobot', { id: 'cobot', name: t('cobotTitle') }]])
    for (const bot of data.bots) bots.set(bot.id, bot)
    bots.set('system', { id: 'system', name: l('system') })
    if (data.entries.some(row => row.bot === 'unassigned')) bots.set('unassigned', { id: 'unassigned', name: l('unassigned') })
    const rooms = new Map(data.rooms.map(room => [room.id,
      room.name || bots.get(room.id)?.name || (room.type === 'project' ? t('usage.untitled') : l(room.type))]))
    rooms.set('system', l('background'))
    // Use short, local labels. Titles, prompts and task descriptions never
    // need to be copied into usage history.
    const tasks = new Map(), runs = new Map()
    for (const row of [...data.entries].sort((a, b) => a.at - b.at)) {
      if (row.task && !tasks.has(row.task)) tasks.set(row.task, tasks.size + 1)
      if (row.run && !runs.has(row.run)) runs.set(row.run, runs.size + 1)
    }
    const face = (id, size = 26) => id === 'system' || id === 'unassigned' ?
      h('span', { className: 'mb-reports-face', style: { height: size, width: size } },
        icon(id === 'system' ? 'projects' : 'history', size * .62)) :
      h(Face, { bot: bots.get(id), size })
    function label(key, row) {
      if (key === 'room') return rooms.get(row.room) || l('unassigned')
      if (key === 'bot') return bots.get(row.bot)?.name || l('unassigned')
      if (key === 'kind') return row.kind === 'coord' ? l('coord') : t('usage.' + row.kind)
      if (row.legacy) return l('legacy')
      if (row.task) return l('task', { number: tasks.get(row.task) })
      const name = row.roomType === 'group' ? l('team') : label('kind', row)
      return l('run', { name, number: runs.get(row.run) })
    }
    return { bots, rooms, face, label }
  }

  function Toolbar({ data, filters, setFilters, usage, directory, help, onSettings, switchPage }) {
    const { bot, room, days, hours, day, kind, scope } = filters
    const { bots, rooms } = directory
    const roomOptions = ['group', 'direct', 'project', 'background'].map(key => [key, l(key)])
    for (const [id, name] of rooms) {
      if (id !== 'system' && (id !== 'unassigned' || data.entries.some(row => row.room === id))) roomOptions.push([id, name])
    }
    function picker(key, glyph, title, current, options) {
      return h('label', { className: 'mb-journal-select' },
        icon(glyph, 15),
        h('select', { 'data-memory': 'report-' + key, 'aria-label': title, value: current,
          onChange: e => setFilters({ [key]: e.target.value }) },
        h('option', { value: '' }, title),
        options.map(([value, name]) => h('option', { key: value, value }, name)),
        current && !options.some(([value]) => value === current) && h('option', { value: current }, l('unassigned'))),
        icon('next', 14))
    }
    const chip = (key, text) => button('clear-' + key, { key, onClick: () => setFilters({ [key]: defaults[key] }) }, text, icon('cross', 13))
    const chips = [day && chip('day', day), hours && chip('hours', ['00–06', '06–12', '12–18', '18–24'][hours]),
      kind && chip('kind', directory.label('kind', { kind })), !usage && scope !== 'all' && chip('scope', t(scopes[scope]))].filter(Boolean)
    return h(React.Fragment, null,
      h('div', { className: 'mb-use-bar mb-reports-heading' },
        h('div', { className: 'mb-use-heading' },
          h('h2', null, t(usage ? 'usage.title' : 'journal.title')),
          button('help', { 'aria-label': t('usage.how'), 'aria-haspopup': 'dialog', onClick: help }, icon('question', 18)),
          !usage && button('settings', { 'aria-label': t('log.settings'), title: t('log.settings'),
            onClick: () => onSettings('recording') }, icon('settings', 17))),
        h('div', { className: 'mb-reports-controls' },
          picker('bot', 'bot', l('allBots'), bot, [...bots].map(([id, bot]) => [id, bot.name])),
          picker('room', 'context', l('allRooms'), room, roomOptions),
          h('div', { className: 'mb-use-period', role: 'group', 'aria-label': t('usage.period') },
            [1, 7, 30].map(n => button('days-' + n, { key: n, 'aria-pressed': days === n,
              onClick: () => setFilters({ days: n, hours: '', day: '' }) }, t('usage.days' + n)))))),
      (!!chips.length || !usage) && h('div', { className: 'mb-reports-chips' }, chips,
        (chips.length > 1 || (!usage && (bot || room))) && button('clear', { onClick: () => setFilters(defaults) }, t('usageReport.reset')),
        !usage && button('operations', { onClick: switchPage }, icon('history', 15), l('operations'), icon('next', 14))))
  }

  function Summary({ rows }) {
    const reports = sum(rows, 'reports'), calls = sum(rows, 'calls')
    const input = sum(rows, 'input'), hit = sum(rows, 'hit'), miss = sum(rows, 'miss')
    const known = hit + miss
    const ratio = known ? (hit / known).toLocaleString(t('language'), { style: 'percent', maximumFractionDigits: 2 }) : '—'
    const line = (label, value) => h('div', { className: 'mb-use-line' }, h('span', null, label), h('b', null, value))
    return h('div', { className: 'mb-use-summary' },
      line(l('total'), h('strong', null, fmt(value(rows)))),
      h('p', null, t('usage.coverage', { calls: fmt(calls), reports: fmt(reports) })),
      line(t('usageReport.input'), fmt(reports ? input : null)), line(t('usageReport.output'), fmt(reports ? sum(rows, 'output') : null)),
      !!known && line(t('usage.hit'), fmt(hit)), !!known && line(t('usage.miss'), fmt(miss)),
      input > known && line(l('missingCache'), fmt(input - known)),
      line(t('usageReport.rate'), ratio),
      h('p', null, t('usageReport.coverage', { known: fmt(sum(rows, 'cacheReports')), calls: fmt(calls) })))
  }
  function groupBy(rows, key) {
    const groups = new Map()
    for (const row of rows) {
      const id = row[key]
      if (!groups.has(id)) groups.set(id, [])
      groups.get(id).push(row)
    }
    return [...groups.values()].sort((a, b) => (value(b) ?? -1) - (value(a) ?? -1))
  }
  function Drawer({ page, rows, data, label, face, close, back, open, goLogs }) {
    const ref = React.useRef(null)
    const title = React.useId()
    const [limit, more] = React.useState(40)
    React.useEffect(() => {
      const dialog = ref.current
      dialog.showModal()
      return () => dialog.close()
    }, [])
    const { group } = page
    const step = group === 'step', task = group === 'task', help = group === 'help'
    const by = group === 'bot' ? 'kind' : 'bot'
    const time = clock(data)
    const first = rows[0]
    const recorded = rows.filter(visible)
    const links = task ? recorded.map(row => [row]) : groupBy(recorded, 'run')
    const detail = (name, text) => h('div', { className: 'mb-reports-item' }, name, h('b', null, text))
    const target = group === 'bot' || group === 'kind' || group === 'room' ? { [group]: page.key } : {}
    const locate = run => goLogs(run ? { ...defaults, focus: run } : target)
    return h('dialog', { ref, 'aria-labelledby': title, className: 'mb-use-drawer mb-report-drawer', 'data-memory': 'report-drawer',
      onCancel: close, onClick: e => { if (e.target === ref.current && e.clientX < ref.current.getBoundingClientRect().left) close() } },
    h('div', { className: 'mb-use-drawer-top' },
      h('div', { className: 'mb-use-bar' },
        back && button('back', { 'aria-label': t('back'), onClick: back }, icon('back')),
        h('h3', { id: title }, page.title),
        button('close', { 'aria-label': t('usage.close'), onClick: close }, icon('cross', 18))),
      !help && h('small', null, [first.date, rows.at(-1).date !== first.date && rows.at(-1).date,
        step && time.format(first.at), t('usage.unit')].filter(Boolean).join(' · '))),
    help ? h('div', { className: 'mb-reports-explain' },
      [['calculation', 'formula'], ['allBots', 'ownership'], ['usageReport.rate', 'cache'], ['journal.title', 'journal']].map(([key, copy]) =>
        h('div', { key }, h('h3', null, key.includes('.') ? t(key) : l(key)), h('p', null, l(copy))))) :
      h(React.Fragment, null, h(Summary, { rows }),
        step ? h(React.Fragment, null, h('h3', null, l('steps')),
          detail(l('outcome'), status(first)), detail(t('usageReport.bot'), label('bot', first)),
          detail(t('usage.purpose'), label('kind', first)), detail(t('usageReport.room'), label('room', first))) :
          h(React.Fragment, null, h('h3', null, t('usageReport.by' + by)),
            groupBy(rows, by).map(items => h('div', { key: items[0][by], className: 'mb-reports-item' },
              by === 'bot' && face(items[0].bot, 24), h('span', null, label(by, items[0])),
              h('small', null, l('calls', { count: fmt(sum(items, 'calls')) })), h('b', null, fmt(value(items)))))),
        !!links.length && !step && h(React.Fragment, null, h('h3', null, l(task ? 'steps' : 'related')),
          links.slice(0, limit).map(items => {
            const row = items[0]
            const name = task ? label('bot', row) + ' · ' + label('kind', row) : label('task', row)
            return button('related', { key: row.id, className: 'mb-reports-item',
              onClick: () => open({ group: task ? 'step' : 'task', title: name, key: task ? row.id : row.run, entries: items }) },
            task && face(row.bot, 24), h('span', null, name, h('small', null,
              [row.date.slice(5), time.format(row.at), label('room', row), task && status(row)].filter(Boolean).join(' · '))),
            h('b', null, fmt(value(items))), icon('next', 14))
          }),
          links.length > limit && button('more-links', { onClick: () => more(limit + 40) }, t('runs.more'))),
        recorded.length < rows.length && h('small', null, l('earlier')),
        !!recorded.length && button('locate', { className: 'mb-solid', onClick: () => locate(task || step ? recorded[0].run : '') },
          icon('history', 15), l('locate'))))
  }

  return function Reports({ view, navigate, openLibrary, canLeave, onSettings, cobotEnabled, initialSource }) {
    const usage = view.active === 'usage', log = view.active === 'activity'
    const [filters, change] = React.useState({ ...defaults, days: view.usage?.days ?? 7 })
    const [legacy, toggle] = React.useState({ activity: operations(view.activity), usage: false })
    const [stack, show] = React.useState([])
    const [failure, fail] = React.useState()
    const last = React.useRef({})
    const detailed = usage && legacy.usage || log && legacy.activity
    const active = (usage || log) && !detailed
    const { data, error } = useView(active ? 'usage' : null, { days: filters.days }, 15000)
    const close = () => show([])
    const setFilters = patch => change(old => ({ ...old, focus: '', ...patch }))
    const setMode = (tab, value) => toggle(previous => ({ ...previous, [tab]: value }))
    React.useEffect(() => {
      close()
      fail(undefined)
      const request = view[view.active]
      if (last.current[view.active] === request) return
      last.current[view.active] = request
      if (log && operations(request)) setMode('activity', true)
      if (usage && request?.days) {
        setMode('usage', false)
        setFilters({ ...defaults, days: request.days })
      }
    }, [view.active, view.usage, view.activity])
    function goLogs(patch = {}) {
      close()
      setFilters(patch)
      setMode('activity', false)
      navigate('activity', { runs: true })
    }
    async function openRoom(target) {
      try {
        const { room } = await call('usage', { op: 'target', room: target })
        if (!canLeave()) return fail('editing')
        if (room === 'cobot') openCoBot()
        else openCrew('chat', room)
      } catch (error) { fail(error) }
    }
    const open = ({ group, title, key, entries }) => show(previous =>
      [...previous, { group, title, key, ids: new Set(entries?.map(row => row.id)) }])
    function content() {
      if (error) return h(Problem, { error })
      if (!data) return h('small', { role: 'status' }, t('loading'))
      const dir = directory(data)
      const { bot, room, scope, day, hours, kind } = filters
      const time = clock(data)
      const entries = data.entries.filter(row => (!bot || row.bot === bot) && (!room || row.room === room || row.roomType === room))
      const matching = row => visible(row) && (scope === 'all' || scope === scopeOf(row)) && (!day || day === row.date) &&
        (!kind || kind === row.kind) && (!hours || row.at && String(Math.floor(Number(time.format(row.at).slice(0, 2)) / 6)) === hours)
      const props = { data, filters, setFilters, open, face: dir.face, label: dir.label }
      const page = stack.at(-1)
      const rows = page && data.entries.filter(row => page.ids.has(row.id)).sort((a, b) => a.at - b.at)
      return h(React.Fragment, null,
        h(Toolbar, { data, directory: dir, filters, setFilters, usage, onSettings,
          help: () => open({ group: 'help', title: t('usage.how') }), switchPage: () => setMode('activity', true) }),
        failure === 'editing' ? h('p', { role: 'alert' }, t('journal.editing')) : failure && h(Problem, { error: failure }),
        log && !data.activityEnabled && h('p', { className: 'mb-journal-help' }, t('journal.off')),
        usage ? h(UsageReport, { ...props, entries, goLogs }) : h(RunLog, { ...props, entries: entries.filter(matching),
          allEntries: data.entries.filter(visible), openRoom }),
        entries.some(row => row.legacy) && h('small', { className: 'mb-reports-history' }, icon('info', 14), l('noHistory')),
        usage && button('diagnostics', { className: 'mb-quiet', onClick: () => setMode('usage', true) },
          icon('usage', 15), l('diagnostics'), icon('next', 14)),
        page && (page.group === 'help' || rows.length === page.ids.size && rows.length > 0) &&
          h(Drawer, { ...props, key: stack.length, page, rows, close, goLogs,
            back: stack.length > 1 ? () => show(stack.slice(0, -1)) : null }))
    }
    return h(React.Fragment, null,
      detailed && h('div', { className: 'mb-reports-return' },
        button(usage ? 'usage' : 'runs', { onClick: () => setMode(view.active, false) },
          icon('back', 14), l(usage ? 'usage' : 'runs')), usage && h('small', null, l('excluded'))),
      view.activity && h(Activity, { active: log && legacy.activity, initialSource, request: view.activity,
        openLibrary, canLeave, cobotEnabled, onSettings }),
      view.usage && h(Usage, { active: usage && legacy.usage, request: view.usage }),
      active && h('section', { key: view.active, className: 'mb-reports-scroll', 'aria-label': t(usage ? 'usage.title' : 'journal.title') },
        h('div', { className: 'mb-reports' }, content())))
  }
}
