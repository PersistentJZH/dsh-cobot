// The management panel lives inside DSH. Shortcuts are scoped to the visible
// panel, and command results carry the same targets as ordinary navigation.
export function createDashboard({ React, h, t, Mark, Problem, useView, avatars, icon, Usage, Activity, mobile, version }) {
  const { useEffect, useRef, useState } = React
  const l = (key, args) => t('hub.' + key, args)
  const button = (name, onClick, props, ...children) =>
    h('button', { type: 'button', 'data-memory': name, onClick, ...props }, ...children)
  // Each destination owns its route. A group can mix pages and settings.
  const page = (id, label, glyph, ...keywords) =>
    ({ id, label, glyph, keywords, control: id, open: routes => routes.navigate(id) })
  const preference = (id, label, glyph, ...keywords) =>
    ({ id, label, glyph, keywords, control: 'nav-' + id, open: routes => routes.onSettings(id) })
  const groups = [
    ['bot', [
      page('overview', 'hub.overview', 'overview'),
      page('skills', 'skills.library', 'skills', 'skillsEnabled', 'skills.install', 'skills.bundled', 'skills.personal'),
      preference('general', 'prefs.assistant', 'bot', 'cobotTitle', 'prefs.permissions'),
      preference('apps', 'prefs.apps', 'apps', 'connectors.github', 'connectors.feishu', 'connectors'),
    ]],
    ['memory', [
      page('library', 'manageMemory', 'book'),
      preference('models', 'modelsAndLimits', 'models', 'enabled', 'auto.memory', 'memoryModel', 'journal.memory'),
    ]],
    ['connections', [
      preference('mcp', 'prefs.mcp', 'mcp', 'mcpEnabled', 'mcp.targets'),
      ...(mobile ? [preference('mobile', 'mobile.title', 'mobile', 'mobile.connections')] : []),
    ]],
    ['records', [
      page('activity', 'journal.title', 'history', 'journal.record', 'log.settings'),
      page('usage', 'usage.title', 'usage'),
    ]],
  ]
  const subpages = [
    ['limits', 'general', 'budget', 'dailyBudget', 'taskBudget'],
    ['appearance', 'general', 'appearance', 'desktopPet', 'chatPortrait'],
    ['workspaces', 'models', 'prefs.workspaces', 'prefs.useMemory'],
    ...(mobile?.PowerSettings ? [['power', 'mobile', 'mobile.awake', 'mobile.awakeMode', 'mobile.acOnly',
      'mobile.power.battery', 'mobile.awakeState.active']] : []),
  ]
  const parent = Object.fromEntries(subpages)
  const pageLabels = Object.fromEntries(groups.flatMap(([, items]) => items.map(({ id, label }) => [id, label])))
  const number = value => value.toLocaleString(t('language'))
  const scopeName = w => w ? w.title || w.path : t('personalMemory')
  const summary = w => ({ workspaceId: w?.id, workspacePath: w?.path, entry: 'SUMMARY.md' })

  function Search(routes) {
    const { settings, navigate, openLibrary, onSettings, onPermissions, close } = routes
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
    for (const [group, items] of groups) {
      for (const { label, glyph, keywords, open } of items)
        match(t(label), l(group), glyph, () => open(routes), keywords.map(k => t(k)).join(' '))
    }
    for (const [id, section, name, ...keywords] of subpages)
      match(t(name), t(pageLabels[section]), 'settings',
        () => onSettings(id), keywords.map(k => t(k)).join(' '))
    if (mobile) for (const mode of ['lan', 'tunnel', 'relay'])
      match(t('mobile.mode.' + mode), t('mobile.title'), 'mobile', () => onSettings('mobile', mode))
    match(t('mainPermissions'), t('crew.primary'), 'settings', onPermissions,
      ['access', 'crew.access', 'connectors.title', 'cobotTitle'].map(k => t(k)).join(' '))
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

  function HubDialog({ title, close, action, children }) {
    const ref = useRef()
    useEffect(() => {
      const node = ref.current
      node.showModal()
      return () => node.close()
    }, [])
    return h('dialog', { ref, className: 'mb-command mb-hub-dialog', 'aria-label': title,
      onCancel: close, onClick: e => { if (e.target === ref.current) close() } },
      h('div', { className: 'mb-command-field' }, h('h3', null, title),
        button(action, close, { 'aria-label': t('crew.close') }, icon('cross', 18))),
      h('div', { className: 'mb-dialog-body' }, children))
  }

  function Header({ active, tab = 'general', drawer, display, assistant, journal, back, canLeave, editingSkill, pending, children, ...routes }) {
    const [search, show] = useState(false)
    const [about, info] = useState(false)
    const [collapsed, collapse] = useState(false)
    const [menu, reveal] = useState(false)
    const [narrow, resize] = useState(false)
    const [blocked, block] = useState(false)
    const header = useRef()
    const rail = useRef()
    const trigger = useRef()
    const restoreFocus = useRef(false)
    useEffect(() => {
      const observer = new ResizeObserver(([entry]) => {
        const small = entry.contentRect.width <= 760
        resize(small)
        if (!small) reveal(false)
      })
      observer.observe(header.current.parentElement)
      return () => observer.disconnect()
    }, [])
    useEffect(() => {
      if (menu) rail.current.querySelector('[aria-current=page]')?.focus()
      else if (restoreFocus.current) {
        restoreFocus.current = false
        trigger.current?.focus()
      }
    }, [menu])
    function dismiss() {
      restoreFocus.current = true
      reveal(false)
    }
    function openSearch() {
      if (menu) dismiss()
      show(true)
    }
    useEffect(() => {
      function key(event) {
        if (event.isComposing || !header.current?.getClientRects().length) return
        if (!search && document.querySelector('dialog[open], [aria-modal=true]')) return
        if (event.key === 'Escape' && menu) dismiss()
        else if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k' && !event.altKey && !event.shiftKey) {
          if (search) show(false)
          else openSearch()
        } else return
        event.preventDefault()
        event.stopPropagation()
      }
      window.addEventListener('keydown', key, true)
      return () => window.removeEventListener('keydown', key, true)
    }, [search, menu])
    const current = active === 'settings' ? parent[tab] || tab : active
    const compact = collapsed && !narrow
    const backLabel = t(assistant || journal ? 'returnToCoBot' : 'back')
    const toggleLabel = l(narrow ? 'hideMenu' : compact ? 'expand' : 'collapse')
    const explorer = l(drawer ? 'reader' : 'explorer')
    function link({ id, label, glyph, control, open }) {
      const count = id === 'skills' && pending > 0
      const title = t(label) + (count ? ' · ' + t('skills.pending', { count: pending }) : '')
      return button(control, () => {
        if (menu) dismiss()
        block(false)
        open(routes)
      }, { key: id, 'aria-current': current === id ? 'page' : undefined, title, 'aria-label': title },
      icon(glyph, 18), h('span', null, t(label)), count && h('b', { className: 'mb-skill-count' }, pending))
    }
    const searchButton = button('search-all', openSearch, { title: l('searchAll'), 'aria-label': l('searchAll') },
      icon('search', 16), !narrow && h('span', null, l('search')),
      !narrow && h('kbd', null, /Mac/.test(navigator.platform) ? '⌘ K' : 'Ctrl K'))
    return h(React.Fragment, null,
      menu && h('div', { className: 'mb-hub-shade', onClick: dismiss }),
      h('aside', { className: 'mb-hub-title', ref: rail, 'data-compact': compact, 'data-open': menu },
        h('div', { className: 'mb-hub-brand', 'data-window-drag': true },
          back && button(assistant ? 'open-chat' : 'hub-back', () => {
            if (menu) dismiss()
            if (editingSkill()) { routes.navigate('skills'); block('skills.editing') }
            else if (!canLeave()) { routes.navigate('library'); block('journal.editing') }
            else back()
          }, { title: backLabel, 'aria-label': backLabel }, icon('back', 20)),
          h('h1', null, h(Mark, { size: 34 }), t('hubTitle')),
          button(narrow ? 'close-menu' : 'collapse-nav', narrow ? dismiss : () => collapse(!collapsed),
            { 'aria-label': toggleLabel, title: toggleLabel }, icon(narrow ? 'cross' : 'sidebar', 18))),
        !narrow && searchButton,
        h('nav', { className: 'mb-hub-modes', 'aria-label': t('hubTitle') },
          groups.map(([group, items]) => h('section', { key: group },
            h('h2', null, l(group)), items.map(link)))),
        h('footer', null, button('about', () => { if (menu) dismiss(); info(true) },
          { title: l('about'), 'aria-label': l('about') }, icon('info', 17), h('span', null, l('about')), h('small', null, 'v' + version)))),
      h('div', { className: 'mb-hub-content', ref: header, inert: menu || undefined },
        h('div', { className: 'mb-hub-strip', 'data-window-drag': true },
          narrow && button('menu', () => reveal(true), { ref: trigger, 'aria-expanded': menu, 'aria-label': l('menu') }, icon('menu', 18)),
          narrow && h('strong', null, t('hubTitle')),
          active === 'library' && button('explorer', () => display(!drawer), {
            'aria-expanded': drawer, 'aria-label': explorer, title: explorer }, icon('sidebar', 17), explorer),
          narrow && searchButton),
        blocked && h('button', { className: 'mb-blocked', onClick: () => block(false) }, t(blocked), icon('cross')),
        children),
      about && h(HubDialog, { title: l('about'), action: 'about-close', close: () => info(false) },
        h(Mark, { size: 48 }),
        h('div', { className: 'mb-about-info' },
          h('strong', null, t('hubTitle') + ' v' + version),
          h('a', { href: 'https://github.com/PersistentJZH/dsh-cobot', target: '_blank', rel: 'noopener noreferrer' },
            t('connectors.github'), icon('source', 14))),
        h('small', null, 'MIT')),
      search && h(Search, { ...routes, close: () => show(false) }))
  }

  const usageTotal = (data, rows) => data.measured ? Usage.measured(rows) : Usage.summarize(rows)
  function Sparkline({ data }) {
    const fill = React.useId()
    const values = data.dates.map(date => usageTotal(data, data.rows.filter(r => r.date === date)).combined)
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

  function Overview({ settings, navigate, openLibrary, onSettings, onPermissions }) {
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
    const granted = cobotEnabled ? workspaces.filter(w => w.path && w.granted).length : 0
    const total = usage.data && usageTotal(usage.data, usage.data.rows)
    const amount = total?.combined == null ? '—' : (total.estimated ? '≈ ' : '') + number(total.combined)
    const usageLabel = t(total?.partial ? 'usage.partialSum' : total?.estimated ? 'usage.sum' : 'usage.total')
    const status = value => h('span', { className: 'mb-live', 'data-on': value }, l(value ? 'on' : 'off'))
    const stat = (id, mark, title, state, value, unit, note, click) =>
      button('overview-' + id, click, { className: 'mb-stat',
        'aria-haspopup': id === 'cobot' && cobotEnabled ? 'dialog' : undefined },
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
            enabled ? l('access') : t('prefs.goMemory'), () => onSettings(enabled ? 'workspaces' : 'models')),
          stat('cobot', h(avatars.Avatar, { avatar, size: 26, still: true }), t('cobotTitle'), status(cobotEnabled),
            granted, l(granted === 1 ? 'grant' : 'grants'),
            cobotEnabled ? t('mainPermissions') : t('prefs.goAssistant'), onPermissions),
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
            log.data?.enabled === false && open('logging', l('loggingOff'), () => navigate('activity')),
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
  return { Header, Overview, HubDialog }
}
