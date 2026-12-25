// Render only the server's permission-filtered activity fields. The journal
// never needs to load chat messages, tool arguments or memory text.
export function createActivity({ React, h, t, Problem, useView, useAction, icon, call, avatars, openCoBot, memoryIssue }) {
  const { useState, useRef, useEffect } = React
  const l = (name, args) => t('journal.' + name, args)
  const log = (name, args) => t('log.' + name, args)
  const button = (key, props, ...content) => h('button', {
    type: 'button', 'data-memory': 'activity-' + key, ...props,
  }, ...content)
  const count = (key, n) => l(key, { count: n.toLocaleString(t('language')) })
  const sourceLabel = id => id === 'memory' ? l('memory') : t(id === 'cobot' ? 'cobotTitle' : 'all')
  const mark = (source, avatar, size) => source === 'memory' ? icon('projects', size)
    : h(avatars.Avatar, { avatar, size, still: true })
  const sameSecond = (a, b) => Math.floor(a / 1000) === Math.floor(b / 1000)
  const categories = {
    chats: 'chats', messages: 'messages', message: 'messages', thread: 'messages', doc: 'doc', wiki: 'wiki',
    repos: 'repos', prs: 'prs', pr: 'prs', issues: 'issues', issue: 'issues', diff: 'diff', reviews: 'reviews', file: 'file',
    runs: 'ci', run: 'ci', logs: 'ci', release: 'releases', releases: 'releases',
  }
  function calendar({ today, timeZone }, days) {
    const language = t('language')
    const format = options => new Intl.DateTimeFormat(language, { timeZone, ...options })
    const hours = { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }
    const minute = format(hours), second = format({ ...hours, second: '2-digit' })
    const date = format({ month: 'short', day: 'numeric' }), weekday = format({ weekday: 'short' })
    // Filters use the host calendar, even if the browser is in another zone.
    const day = index => Date.parse(today + 'T00:00:00Z') + index * 86400000
    const now = day(0), yesterday = day(-1)
    const parts = { year: 'numeric', month: '2-digit', day: '2-digit' }
    const key = format(parts).format
    const dayKey = format({ ...parts, timeZone: 'UTC' }).format
    const relative = at => key(at) === dayKey(now) ? t('chatToday') : key(at) === dayKey(yesterday) ? t('chatYesterday') : ''
    const stamp = (at, clock = minute) =>
      h('time', { dateTime: new Date(at).toISOString() }, clock.format(at))
    const period = (a, b) => date.format(a) + ' ' + second.format(a) + (sameSecond(a, b) ? ''
      : ' – ' + (key(a) === key(b) ? '' : date.format(b) + ' ') + second.format(b))
    return {
      key, stamp, period, second, relative, date, weekday,
      retry: format({ dateStyle: 'medium', timeStyle: 'short' }),
      range: days === 1 ? format({ dateStyle: 'medium', timeZone: 'UTC' }).format(now)
        : format({ month: 'short', day: 'numeric', timeZone: 'UTC' }).formatRange(day(1 - days), now),
    }
  }

  function describe(row) {
    const { kind, source, project, personal, status, changed, notified, report, reads = [] } = row
    const scope = row.crew || project || t(personal ? 'personalMemory' : 'projectMemory')
    const apps = [...new Set(reads.map(read => read.app))]
    const appName = id => t('connectors.' + id)
    const type = l('kind.' + kind)
    let action = type, outcome = l(status), issues
    if (source === 'memory') {
      action = l('action.' + kind, { scope })
      if (status !== 'complete') {
        const failures = row.issues?.length ? row.issues : [row]
        issues = failures.map(failure => ({ ...memoryIssue(failure), paused: failure.paused, retry: failure.retry }))
        const reasons = [...new Set(issues.map(issue => issue.reason))]
        outcome = [reasons.slice(0, 2).join(' · ') + (reasons.length > 2 ? '…' : ''),
          issues.length === 1 && issues[0].model, row.paused && t('memoryPaused')].filter(Boolean).join(' · ')
      } else {
        if (kind === 'extract') {
          const saved = [row.summaries && count('saved', row.summaries), row.candidates && count('newCandidates', row.candidates)]
          outcome = saved.filter(Boolean).join(' · ') || l('noNew')
        } else if (row.crew && changed != null) outcome = changed ? t('receiptSaved') : l('noNew')
        else if (kind === 'organize' && changed != null) outcome = l(changed ? 'updated' : 'unchanged')
        else if (kind === 'clean') outcome = l('cleaned')
      }
    } else {
      if (apps.length && kind === 'followup') {
        const list = new Intl.ListFormat(t('language'))
        const kinds = [...new Set(reads.map(r => Object.hasOwn(categories, r.operation) && categories[r.operation]).filter(Boolean))]
        const subject = list.format(kinds.slice(0, 2).map(k => l('subject.' + k)))
        const appsLabel = list.format(apps.map(appName))
        action = apps.length === 1 && subject ? l('query', { app: appsLabel, subject }) : l('check', { apps: appsLabel })
      } else {
        if (kind === 'task') action = l(report === 'delegated' ? 'delegate' : 'taskUpdate')
        if (project) action += ' · ' + project
      }
      const problems = reads.filter(r => r.status !== 'ok')
      if (report) outcome = l('report.' + report)
      else if (problems.length === 1) outcome = appName(problems[0].app) + ' · ' + l('read.' + problems[0].status)
      else if (status === 'complete' && !notified && kind === 'followup' && !reads.length) outcome = l('notChecked')
      else if (status === 'complete' && !notified && reads.length && reads.every(r => r.empty)) outcome = l('read.empty')
      else if (status === 'complete' && notified != null) outcome = l(notified ? 'sent' : 'quiet')
    }
    return { ...row, type, action, outcome, reads, issues }
  }

  function Destination({ id, openLibrary, canLeave, close }) {
    const [state, set] = useState('')
    const pending = useRef()
    useEffect(() => () => pending.current?.abort(), [])
    async function open() {
      if (!canLeave()) return set('editing')
      if (!openLibrary) {
        close()
        return openCoBot()
      }
      const { signal } = pending.current = new AbortController()
      set('loading')
      try {
        const target = await call('activity', { op: 'target', id }, signal)
        if (signal.aborted) return
        if (!target) set('unavailable')
        else if (openLibrary(target) === false) set('editing')
        else close()
      } catch {
        if (!signal.aborted) set('unavailable')
      }
    }
    if (state === 'unavailable' || state === 'editing') return h('small', { role: 'status' }, l(state))
    return button(openLibrary ? 'library' : 'chat', { className: 'mb-journal-link', onClick: open, disabled: state === 'loading' },
      openLibrary ? l('library') : t('goChat'), icon('source', 14))
  }

  function Detail({ item, dates, avatar, openLibrary, canLeave, cobotEnabled, onSettings, close }) {
    const { source, kind, type, action, outcome, started, ended, status, reads, notified, issues } = item
    const memory = source === 'memory', warning = status !== 'complete'
    const retry = at => at > 0 && h('p', null, l('retry', { date: dates.retry.format(at) }))
    const step = (key, at, title, note, warn = false) =>
      h('li', { key, 'data-warn': warn }, dates.stamp(at, dates.second),
        h('div', null, title, note && h('small', null, note)))
    const metrics = item.crew || kind === 'extract' ? ['turns'] : kind === 'organize' ? ['summaries', 'notes', 'candidates', 'adopted'] : []
    const input = metrics.filter(k => item[k] > 0 || (k === 'adopted' && item.candidates && item[k] === 0))
      .map(k => count(k, item[k]))
    if (kind === 'organize' && status === 'partial' && item.changed) input.push(item.crew ? t('receiptSaved') : l('updated'))
    const external = reads.map(({ app, operation, at, from, to, status, empty }, index) => {
      const label = Object.hasOwn(categories, operation) ? l('op.' + operation) : l('read')
      const window = from != null && to != null ? dates.period(from, to) : ''
      return step(index, at, t('connectors.' + app) + ' · ' + label,
        [l('read.' + (empty && status === 'ok' ? 'empty' : status)), window].filter(Boolean).join(' · '), status !== 'ok')
    })
    const delivery = notified == null ? '' : l(notified ? 'sent' : 'quiet')
    const note = reads.length ? 'external' : kind === 'clean' ? 'erasure' : memory ? 'privacy' : 'chatNote'
    const tab = reads.length ? 'apps' : !item.crew && (issues || item.project) ? 'workspaces' : 'general'
    const showSteps = !issues || !sameSecond(started, ended)
    return h('article', { className: 'mb-journal-detail', 'data-memory': 'activity-detail', 'data-source': source,
      'aria-label': l('details') },
      h('div', { className: 'mb-journal-meta' },
        h('span', null, mark(source, avatar, 19), sourceLabel(source), h('span', null, '· ', type)),
        h('span', { 'data-warn': warning }, icon(warning ? 'skipped' : 'check', 15), l(item.report && notified ? 'reported' : status))),
      h('h3', null, action),
      h('small', null, dates.period(started, ended)),
      h('div', { className: 'mb-journal-result', 'data-warn': warning },
        !issues && h('strong', null, outcome),
        !!input.length && h('p', null, input.join(' · ')),
        delivery && outcome !== delivery && h('p', null, delivery),
        issues ? issues.map((issue, index) => h('section', { key: index },
          h('strong', null, issue.reason),
          issue.model && h('p', null, t('memoryAttempt', { model: issue.model })),
          issue.paused && h('p', null, l('paused')),
          issue.action && h('p', null, issue.action),
          !issue.paused && retry(issue.retry))) : retry(item.retry)),
      showSteps && h('strong', null, l('process')),
      showSteps && h('ol', { className: 'mb-journal-steps' },
        (!sameSecond(started, ended) || !!reads.length) && step('start', started, l('begin.' + kind)),
        external,
        step('end', ended, memory ? (issues ? l(status) : outcome) : item.report ? delivery : l('end.' + kind), '', warning)),
      h('div', { className: 'mb-journal-note' }, icon('info', 15), l(note)),
      h('div', { className: 'mb-journal-links' },
        onSettings && issues?.some(issue => issue.model || issue.action) && button('models', { onClick: () => { close(); onSettings('models') } },
          icon('settings', 15), t('modelsAndLimits')),
        onSettings && button('go-settings', { onClick: () => { close(); onSettings(tab) } },
          icon(issues ? 'projects' : 'settings', 15), tab === 'general' ? t('prefs.assistant') : log(tab)),
        item.library && h(Destination, { id: item.id, openLibrary, canLeave, close }),
        cobotEnabled && source === 'cobot' && notified && h(Destination, { canLeave, close })))
  }

  // A shortcut can point outside the current page. Resolve it independently
  // and recheck visibility on refresh instead of keeping a stale list entry.
  function Drawer({ id, close, ...props }) {
    const dialog = useRef()
    const { data, error } = useView('activity', { op: 'view', days: 30, id }, 10000)
    React.useLayoutEffect(() => {
      const node = dialog.current
      node.showModal()
      return () => node.close()
    }, [])
    const row = data?.rows.find(r => r.id === id)
    return h('dialog', { ref: dialog, className: 'mb-journal-drawer', 'aria-label': l('details'), onCancel: close,
      onClick: e => {
        if (e.target === e.currentTarget && e.clientX < e.currentTarget.getBoundingClientRect().left) close()
      } },
    h('div', { className: 'mb-journal-top' }, h('strong', null, l('details')),
      button('close', { 'aria-label': log('close'), onClick: close }, '×')),
    error ? h(Problem, { error }) : row
      ? h(Detail, { ...props, item: describe(row), dates: calendar(data, 30), close })
      : h('p', { role: 'status' }, data ? l('unavailable') : t('loading')))
  }

  function Feed({ data, dates, select, avatar }) {
    const groups = new Map()
    for (const row of data.rows) {
      const key = dates.key(row.started)
      if (!groups.has(key)) groups.set(key, [])
      groups.get(key).push(describe(row))
    }
    function row({ id, kind, source, action, outcome, status, started }) {
      const warn = status !== 'complete'
      return h('li', { key: id, 'data-source': source },
        button('entry', { 'data-id': id, 'data-source': source, 'data-kind': kind, className: 'mb-journal-entry',
          'aria-haspopup': 'dialog', onClick: () => select(id) },
        dates.stamp(started),
        h('span', { className: 'mb-journal-node' }, mark(source, avatar, source === 'cobot' ? 28 : 17)),
        h('span', { className: 'mb-journal-action' }, h('strong', null, action), h('span', null, outcome)),
        h('span', { className: 'mb-journal-owner' }, sourceLabel(source)),
        h('span', { className: 'mb-journal-status', 'data-status': status },
          icon(warn ? 'skipped' : 'check', 14), l(status)),
        icon('next', 15)))
    }
    return h('div', { className: 'mb-journal-feed' }, Array.from(groups, ([key, entries]) => {
      const at = entries[0].started, relative = dates.relative(at), date = dates.date.format(at)
      return h('section', { key }, h('h3', null, h('strong', null, relative || date),
        relative && date, dates.weekday.format(at)), h('ol', null, entries.map(row)))
    }))
  }

  const defaults = (source = 'all', status = 'all') => ({ days: 7, source, status, offset: 0, query: '' })

  function Activity({ active, initialSource, request, onSettings, openLibrary, canLeave, cobotEnabled }) {
    const [query, set] = useState(defaults(request?.source ?? initialSource, request?.status))
    const [text, type] = useState('')
    const [selected, select] = useState()
    const [help, explain] = useState(false)
    const scroll = useRef()
    const last = useRef()
    const { data, error } = useView(active ? 'activity' : null, { op: 'view', ...query }, 10000)
    const { busy, error: failed, run } = useAction('activity')
    const avatar = avatars.useAvatar(active)
    const { days, source, status, offset } = query
    function change(fields) {
      select(undefined)
      set({ ...query, offset: 0, ...fields })
      if (scroll.current) scroll.current.scrollTop = 0
    }
    function reset(next) {
      type('')
      change(defaults(next?.source, next?.status))
      if (next?.id) select(Number(next.id))
    }
    useEffect(() => {
      if (!active) select(undefined)
      else if (request && request !== last.current) {
        last.current = request
        reset(request)
      }
    }, [request, active])
    useEffect(() => {
      if (!active || text.trim() === query.query) return
      const timer = setTimeout(() => change({ query: text.trim() }), 200)
      return () => clearTimeout(timer)
    }, [text, query, active])
    useEffect(() => {
      // Permissions or retention can shrink a result while a later page is open.
      if (data && offset && offset >= data.total) change({ offset: Math.max(0, Math.ceil(data.total / data.limit) - 1) * data.limit })
    }, [offset, data])
    if (!active) return null
    const dates = data && calendar(data, days)
    const pages = data && Math.ceil(data.total / data.limit)
    const filtered = source !== 'all' || status !== 'all' || days !== 7 || !!text
    const filter = (key, label, options, glyph) =>
      h('label', { className: 'mb-journal-select' },
        icon(glyph, 16),
        h('select', { 'data-memory': 'activity-' + key, 'aria-label': label, value: query[key],
          onChange: e => change({ [key]: key === 'days' ? Number(e.target.value) : e.target.value }) },
        options.map(([value, name]) => h('option', { value, key: value }, name))),
        icon('next', 14))
    return h('section', { className: 'mb-journal-scroll', ref: scroll, 'aria-label': l('title'),
      onKeyDown: e => { if (e.key === 'Escape' && !selected) explain(false) } },
      h('div', { className: 'mb-journal' },
        h('div', { className: 'mb-use-bar' },
          h('div', { className: 'mb-use-heading' }, h('h2', null, l('title')),
            button('help', { 'aria-label': l('help'), 'aria-expanded': help, onClick: () => explain(!help) }, icon('question', 18))),
          data && h('label', { className: 'mb-switch-row', title: l('recordHint') },
            l('record'),
            h('input', { type: 'checkbox', role: 'switch', 'data-memory': 'activity-enabled', checked: data.enabled,
              disabled: busy || data.readOnly, onChange: e => run('activity', { op: 'set', enabled: e.target.checked }) })),
          onSettings && button('settings', { className: 'mb-journal-settings', onClick: () => onSettings('recording') },
            icon('settings', 16), log('settings'))),
        h('p', { className: 'mb-journal-intro' }, log('intro')),
        help && h('div', { className: 'mb-journal-help' },
          h('p', null, h('strong', null, l('memory')), ' ', l('aboutMemory')),
          h('p', null, h('strong', null, t('cobotTitle')), ' ', l('aboutCoBot')),
          h('p', null, l('aboutLog'))),
        data && !data.enabled && h('p', { className: 'mb-journal-help', role: 'status' }, l('off')),
        h('div', { className: 'mb-journal-filters' },
          filter('source', l('source'), [['all', log('allSources')], ['memory', l('memory')], ['cobot', t('cobotTitle')]], 'projects'),
          filter('status', log('status'), [['all', log('allStatus')], ['attention', log('attention')],
            ...['complete', 'partial', 'failed'].map(s => [s, l(s)])], 'check'),
          filter('days', t('usage.period'), [1, 7, 30].map(n => [n, t('usage.days' + n)]), 'calendar'),
          data && h('span', { role: 'status' }, log('count', { count: data.total.toLocaleString(t('language')) })),
          filtered && button('reset', { onClick: () => reset() }, log('reset')),
          h('label', { className: 'mb-search' }, icon('search', 17),
            h('input', { type: 'search', 'data-memory': 'activity-search', value: text, maxLength: 256,
              'aria-label': log('search'), placeholder: log('search'), onChange: e => type(e.target.value),
              onKeyDown: e => {
                if (e.key === 'Enter' && !e.nativeEvent?.isComposing) change({ query: text.trim() })
              } }))),
        h(Problem, { error: failed || error }),
        !data ? !error && h('small', { role: 'status' }, t('loading')) :
        h(React.Fragment, null,
          data.rows.length ? h(Feed, { data, dates, select, avatar })
            : h('p', { className: 'mb-journal-empty', role: 'status' }, filtered ? log('noMatches') : l('empty')),
          h('div', { className: 'mb-journal-footer' },
            h('span', null, icon('calendar', 14), dates.range),
            pages > 1 && h('div', { className: 'mb-journal-pages' },
              button('prev', { disabled: !offset, 'aria-label': t('prevPage'),
                onClick: () => change({ offset: offset - data.limit }) }, icon('back')),
              t('page', { page: Math.floor(offset / data.limit) + 1, total: pages }),
              button('next', { disabled: offset + data.limit >= data.total, 'aria-label': t('nextPage'),
                onClick: () => change({ offset: offset + data.limit }) }, icon('next'))))),
        !!selected && h(Drawer, { key: selected, id: selected, avatar, openLibrary, canLeave, cobotEnabled, onSettings,
          close: () => select(undefined) })))
  }

  Activity.describe = describe
  return Activity
}
