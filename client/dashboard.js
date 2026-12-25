// The management panel lives inside DSH. Shortcuts are scoped to the visible
// panel, and command results carry the same targets as ordinary navigation.
export function createDashboard({ React, h, t, Mark, Problem, useView, avatars, icon, Usage, Activity }) {
  const { useEffect, useRef, useState } = React
  const l = (key, args) => t('hub.' + key, args)
  const button = (name, onClick, props, ...children) =>
    h('button', { type: 'button', 'data-memory': name, onClick, ...props }, ...children)
  const pages = [
    ['overview', 'hub.overview', 'overview'], ['library', 'manageMemory', 'book'],
    ['skills', 'skills.title', 'skills'],
    ['activity', 'journal.title', 'history'], ['usage', 'usage.title', 'usage'], ['settings', 'settings', 'settings'],
  ]
  const categories = [
    ['general', 'prefs.general', 'enabled', 'cobotTitle', 'journal.record', 'skillsEnabled'],
    ['models', 'modelsAndLimits', 'auto.memory', 'memoryModel'],
    ['limits', 'budget', 'dailyBudget', 'taskBudget'],
    ['workspaces', 'prefs.workspaces', 'prefs.useMemory', 'prefs.cobotAccess', 'access'],
    ['apps', 'prefs.apps', 'connectors.github', 'connectors.feishu', 'connectors'],
    ['mcp', 'prefs.mcp', 'mcpEnabled', 'mcp.targets'],
    ['appearance', 'appearance', 'desktopPet', 'chatPortrait'],
  ]
  const number = value => value.toLocaleString(t('language'))
  const scopeName = w => w ? w.title || w.path : t('personalMemory')
  const summary = w => ({ workspaceId: w?.id, workspacePath: w?.path, entry: 'SUMMARY.md' })

  function Search({ settings, navigate, openLibrary, onSettings, close }) {
    const [text, write] = useState('')
    const [query, submit] = useState('')
    const [selected, select] = useState(0)
    const [blocked, block] = useState(false)
    const panel = useRef()
    const term = text.trim()
    const needle = term.toLowerCase()
    useEffect(() => {
      const el = panel.current
      el.showModal()
      el.querySelector('input').focus()
      return () => el.close()
    }, [])
    useEffect(() => {
      const timer = setTimeout(() => submit(term), 230)
      return () => clearTimeout(timer)
    }, [term])
    // Never show cached matches under a different query. The server applies
    // workspace, source and erasure checks before returning any titles.
    const searching = !!term && term === query
    const files = useView(searching && 'library', { op: 'search', query })
    const crew = useView(searching && settings.cobotEnabled && 'cobot', { op: 'crew', action: 'memories', query })
    const log = useView(searching && 'activity', { op: 'view', days: 30, query })
    const rows = []
    function match(label, detail, glyph, open, extra = '') {
      if (!needle || (label + ' ' + extra).toLowerCase().includes(needle)) rows.push({ label, detail, glyph, open })
    }
    for (const [id, name, glyph] of pages) match(t(name), t('hubTitle'), glyph, () => navigate(id))
    for (const [id, name, ...keywords] of categories)
      match(t(name), t('settings'), 'settings', () => onSettings(id), keywords.map(k => t(k)).join(' '))
    if (needle) {
      for (const w of [undefined, ...settings.workspaces]) {
        const label = scopeName(w)
        match(label, 'SUMMARY.md', w ? 'workspace' : 'personal', () => openLibrary(summary(w)))
      }
    }
    if (searching) {
      for (const file of files.data?.rows ?? []) {
        const w = settings.workspaces.find(w => w.id === file.workspaceId && w.path === file.workspacePath)
        if (file.workspaceId && !w) continue
        const label = scopeName(w)
        if (file.kind === 'summary' && label.toLowerCase().includes(needle)) continue
        rows.push({ label: file.kind === 'summary' ? label + ' · SUMMARY.md' : file.title || file.entry,
          detail: file.kind === 'summary' ? t('manageMemory') : label,
          glyph: file.kind === 'note' ? 'note' : 'file', open: () => openLibrary(file) })
      }
      for (const room of crew.data?.rows ?? []) {
        rows.push({ label: room.name, detail: t(room.group ? 'crew.groupNote' : 'crew.botNote'),
          glyph: room.group ? 'group' : 'bot', open: () => openLibrary({ room: room.id }) })
      }
      for (const row of log.data?.rows ?? []) {
        rows.push({ label: Activity.describe(row).action, detail: t('journal.title') + ' · ' +
          new Date(row.started).toLocaleDateString(t('language'), { timeZone: log.data.timeZone }),
          glyph: 'history', open: () => navigate('activity', { id: row.id }) })
      }
    }
    const index = Math.min(selected, rows.length - 1)
    const waiting = needle && (!searching || (!files.data && !files.error) || (!log.data && !log.error) ||
      (settings.cobotEnabled && !crew.data && !crew.error))
    function choose(item) {
      if (item.open() === false) return block(true)
      close()
    }
    function keys(event) {
      if (event.nativeEvent.isComposing || !rows.length) return
      if (event.key === 'Enter') {
        event.preventDefault()
        choose(rows[index])
      }
      if (!['ArrowDown', 'ArrowUp'].includes(event.key)) return
      event.preventDefault()
      const next = (index + (event.key === 'ArrowDown' ? 1 : -1) + rows.length) % rows.length
      select(next)
      panel.current.querySelectorAll('[role=option]')[next]?.scrollIntoView({ block: 'nearest' })
    }
    return h('dialog', { ref: panel, className: 'mb-command', 'aria-label': l('searchAll'),
      onCancel: close, onClick: e => { if (e.target === panel.current) close() } },
      h('div', { className: 'mb-command-field' }, icon('search', 21),
        h('input', { type: 'search', role: 'combobox', maxLength: 256, autoComplete: 'off',
          'aria-label': l('searchAll'), 'aria-controls': 'mb-command-list', 'aria-expanded': true,
          'aria-activedescendant': index >= 0 ? 'mb-hit-' + index : undefined,
          placeholder: l('searchAll'), value: text, onKeyDown: keys,
          onChange: e => { write(e.target.value); select(0); block(false) } }),
        button('close-search', close, { 'aria-label': l('close') }, icon('cross', 18))),
      h('div', { id: 'mb-command-list', role: 'listbox', 'aria-label': l('searchAll') },
        rows.map((item, i) => button('hit', () => choose(item), {
          key: i, role: 'option', id: 'mb-hit-' + i, tabIndex: -1, 'aria-selected': i === index,
          onMouseMove: () => select(i),
        }, icon(item.glyph), h('span', null, item.label), h('small', null, item.detail), icon('next', 14)))),
      blocked && h('p', { role: 'status' }, t('journal.editing')),
      waiting ? h('p', { role: 'status' }, t('loading')) :
        !rows.length && h('p', { role: 'status' }, l('empty')),
      searching && h(Problem, { error: files.error || log.error || crew.error }),
      h('div', { className: 'mb-command-keys' }, l('keys')))
  }

  function Header({ active, drawer, display, assistant, journal, back, canLeave, editingSkill, pending, ...routes }) {
    const [search, show] = useState(false)
    const [blocked, block] = useState(false)
    const header = useRef()
    useEffect(() => {
      function key(event) {
        if (event.isComposing || !(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== 'k' ||
          event.altKey || event.shiftKey || !header.current?.getClientRects().length) return
        if (!search && document.querySelector('dialog[open], [aria-modal=true]')) return
        event.preventDefault()
        event.stopPropagation()
        show(!search)
      }
      window.addEventListener('keydown', key, true)
      return () => window.removeEventListener('keydown', key, true)
    }, [search])
    function tab([name, label, glyph]) {
      const count = name === 'skills' && pending > 0
      const title = t(label) + (count ? ' · ' + t('skills.pending', { count: pending }) : '')
      return button(name, () => { block(false); routes.navigate(name) }, {
        key: name, 'aria-current': active === name ? 'page' : undefined, title, 'aria-label': title,
      }, icon(glyph, 17), h('span', null, t(label)), count && h('b', { className: 'mb-skill-count' }, pending))
    }
    const backLabel = t(assistant || journal ? 'returnToCoBot' : 'back')
    return h(React.Fragment, null,
      h('header', { className: 'mb-hub-title', ref: header, 'data-window-drag': true },
        back && button(assistant ? 'open-chat' : 'hub-back', () => {
          if (editingSkill()) { routes.navigate('skills'); block('skills.editing') }
          else if (!canLeave()) { routes.navigate('library'); block('journal.editing') }
          else back()
        }, { title: backLabel, 'aria-label': backLabel }, icon('back', 20)),
        h('h1', null, h(Mark, { size: 30 }), t('hubTitle')),
        active === 'library' && button('explorer', () => display(!drawer), {
          'aria-expanded': drawer, 'aria-label': t('scope'), title: t('scope') }, icon('sidebar', 18)),
        h('nav', { className: 'mb-hub-modes', 'aria-label': t('hubTitle') }, pages.slice(0, -1).map(tab)),
        h('div', { className: 'mb-hub-tools' },
          button('search-all', () => show(true), { title: l('searchAll'), 'aria-label': l('searchAll') },
            icon('search', 16), h('span', null, l('search')), h('kbd', null, /Mac/.test(navigator.platform) ? '⌘ K' : 'Ctrl K')),
          tab(pages.at(-1)))),
      blocked && h('button', { className: 'mb-blocked', onClick: () => block(false) }, t(blocked), icon('cross')),
      search && h(Search, { ...routes, close: () => show(false) }))
  }

  function Sparkline({ data }) {
    const fill = React.useId()
    const values = data.dates.map(date => Usage.summarize(data.rows.filter(r => r.date === date)).combined)
    if (values.length < 2 || values.some(v => v == null) || !values.some(Boolean)) return null
    const high = Math.max(...values)
    const points = values.map((v, i) => [2 + i * 120 / (values.length - 1), 44 - 38 * v / high])
    const path = points.map(([x, y], i) => i ? 'L' + x + ' ' + y : 'M' + x + ' ' + y).join(' ')
    return h('svg', { className: 'mb-spark', viewBox: '0 0 126 54', 'aria-hidden': true },
      h('defs', null, h('linearGradient', { id: fill, x2: '0%', y2: '100%' },
        h('stop', { stopColor: 'currentColor', stopOpacity: .2 }),
        h('stop', { offset: 1, stopColor: 'currentColor', stopOpacity: 0 }))),
      h('path', { d: path + 'V54H2Z', fill: 'url(#' + fill + ')' }),
      h('path', { d: path, stroke: 'currentColor', strokeWidth: 2, strokeLinejoin: 'round', fill: 'none' }),
      h('circle', { cx: 122, cy: points.at(-1)[1], r: 3.5, fill: 'currentColor' }))
  }

  function Overview({ settings, navigate, openLibrary, onSettings }) {
    const { enabled, cobotEnabled, workspaces, currentWorkspace } = settings
    const current = workspaces.find(w => w.id === currentWorkspace)
    const scopes = [...(current ? [current] : []), undefined, ...workspaces.filter(w => w !== current)].slice(0, 5)
    const preview = scopes.filter(Boolean).map(w => w.id)
    const projects = useView('scope', { op: 'projects', preview }, 30000)
    const log = useView('activity', { op: 'view', days: 7 }, 15000)
    const usage = useView('usage', { days: 7, compact: true }, 60000)
    const avatar = avatars.useAvatar()
    const [blocked, block] = useState(false)
    const available = new Map(projects.data?.map(row => [row.id, row]))
    const project = w => {
      const item = available.get(w.id)
      return item?.path === w.path ? item : undefined
    }
    const count = workspaces.filter(w => project(w)?.enabled).length
    const total = usage.data && Usage.summarize(usage.data.rows)
    const amount = total?.combined == null ? '—' : (total.estimated ? '≈ ' : '') + number(total.combined)
    const usageLabel = t(total?.partial ? 'usage.partialSum' : total?.estimated ? 'usage.sum' : 'usage.total')
    const status = value => h('span', { className: 'mb-live', 'data-on': value }, l(value ? 'on' : 'off'))
    const stat = (id, mark, title, state, value, unit, note, click) =>
      button('overview-' + id, click, { className: 'mb-stat' },
        h('span', { className: 'mb-stat-heading' }, h('span', { className: 'mb-stat-icon' }, mark),
          title, state, icon('next', 14)),
        h('span', { className: 'mb-stat-value' }, h('b', null, value), h('span', null, unit)),
        h('small', null, note), id === 'usage' && usage.data && h(Sparkline, { data: usage.data }))
    const open = (name, title, click) => button('overview-' + name, click, { className: 'mb-home-more' }, title, icon('arrow', 15))
    const date = new Date()
    const locale = t('language')
    const clock = { timeZone: log.data?.timeZone }
    const day = new Intl.DateTimeFormat(locale, { ...clock, month: 'short', day: 'numeric' })
    const minute = new Intl.DateTimeFormat(locale, { ...clock, hourCycle: 'h23', hour: '2-digit', minute: '2-digit' })
    const recent = log.data?.rows.slice(0, 5)
    return h('section', { className: 'mb-overview', 'aria-label': l('overview'), 'data-memory': 'overview-page' },
      h('div', { className: 'mb-home-body' },
        h('div', { className: 'mb-home-title' }, h('h2', null, l('overview')),
          h('span', null, date.toLocaleDateString(locale, { ...clock, month: 'short', day: 'numeric', weekday: 'short' }))),
        h('div', { className: 'mb-stats' },
          stat('memory', icon('projects', 20), t('journal.memory'), status(enabled),
            !enabled ? 0 : projects.data ? count : '—', l('projectCount', { total: workspaces.length }),
            enabled ? l('access') : t('prefs.goGeneral'), () => onSettings(enabled ? 'workspaces' : 'general')),
          stat('cobot', h(avatars.Avatar, { avatar, size: 26, still: true }), t('cobotTitle'), status(cobotEnabled),
            cobotEnabled ? workspaces.filter(w => w.granted).length : 0, l('grants'),
            cobotEnabled ? l('apps') : t('prefs.goGeneral'), () => onSettings(cobotEnabled ? 'apps' : 'general')),
          stat('usage', icon('usage', 18), t('usage.title'), null, amount, h('span', { className: 'mb-stat-period' }, t('usage.days7')),
            t('usage.heading', { period: t('usage.days7'), name: usageLabel }),
            () => navigate('usage', { days: 7 }))),
        h(Problem, { error: projects.error || usage.error }),
        h('div', { className: 'mb-home-columns' },
          h('section', null,
            h('div', { className: 'mb-home-head' }, h('h3', null, l('recent')),
              log.data?.attention > 0 && button('attention', () => navigate('activity', { status: 'attention' }),
                { title: l('exceptions') }, icon('skipped', 14), l('attention', { count: log.data.attention })),
              open('all', t('viewAll'), () => navigate('activity', { source: 'all' }))),
            log.data?.enabled === false && open('logging', l('loggingOff'), () => onSettings('general')),
            log.error ? h(Problem, { error: log.error }) : !recent?.length &&
              h('p', null, t(recent ? 'journal.empty' : 'loading')),
            recent?.map(row => {
              const item = Activity.describe(row)
              const memory = row.source === 'memory'
              return button('overview-event', () => navigate('activity', { id: row.id }),
                { key: row.id, className: 'mb-home-row', 'data-source': row.source },
                h('time', null, day.format(row.started) === day.format(date) ? minute.format(row.started) : day.format(row.started)),
                h('span', { className: 'mb-stat-icon' }, memory ? icon('projects', 17) : h(avatars.Avatar, { avatar, size: 22, still: true })),
                h('span', { className: 'mb-home-name' }, h('strong', null, item.action), h('small', null, item.outcome)),
                h('span', { className: 'mb-result', 'data-ok': row.status === 'complete' },
                  icon(row.status === 'complete' ? 'check' : 'skipped', 14), t('journal.' + row.status)), icon('next', 14))
            })),
          h('section', null,
            h('div', { className: 'mb-home-head' }, h('h3', null, t('manageMemory')),
              open('browse', l('browse'), () => navigate('library'))),
            blocked && h('p', { role: 'status' }, t('journal.editing')),
            scopes.map(w => {
              const paused = !enabled || (w && project(w)?.enabled === false)
              const counts = w && project(w)?.counts
              const detail = !w ? l('personal') : counts ? l('counts', counts) : w.path
              return button('overview-scope', () => { if (!openLibrary(summary(w))) block(true) },
                { className: 'mb-home-row', key: w?.id ?? 'personal', title: w?.path },
                icon(w ? 'workspace' : 'personal', 19),
                h('span', { className: 'mb-home-name' },
                  h('strong', null, scopeName(w), w && w === current && h('em', null, t('current'))),
                  h('small', { dir: 'auto' }, detail)),
                paused && h('small', null, l('paused')), icon('next', 14))
            })))))
  }
  return { Header, Overview }
}
