// This module is bundled into the offline DSH client. The server resolves every
// workspace, session and entry again, including on edits and restores.
export function createLibrary({ ctx, React, h, t, date, Mark, Markdown, Problem, Status, Preferences, Toggle, createUsage, createActivity,
  createReports, createUsageReport, createRunLog, Face, openCrew,
  call, avatars, mobile, useView, useAction, openCoBot, getRequest, consume, createDashboard, createSkills, memoryIssue, crewIcon, Permissions, ActivitySetting, version }) {
  const { useState, useEffect } = React
  const paths = {
    plus: 'M5 12h14M12 5v14',
    menu: 'M3 5h18M3 12h18M3 19h18',
    models: 'M3 6h7m4 0h7M3 12h12m4 0h2M3 18h3m4 0h11M10 6a2 2 0 1 0 4 0 2 2 0 1 0-4 0M15 12a2 2 0 1 0 4 0 2 2 0 1 0-4 0M6 18a2 2 0 1 0 4 0 2 2 0 1 0-4 0',
    apps: 'M8 7V3m8 4V3M5 7h14M7 7v5a5 5 0 0 0 10 0V7m-5 10v4',
    mobile: 'M18 6V5a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h7M8.5 16v5M6 21h5M16 9h4a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-4a2 2 0 0 1-2-2V11a2 2 0 0 1 2-2ZM17 18h2',
    mcp: 'M4 3h16a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Zm0 11h16a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1Zm3-7.5h.5M7 17.5h.5',
    skills: 'M4 5a2 2 0 1 1 4 0 2 2 0 1 1-4 0ZM4 19a2 2 0 1 1 4 0 2 2 0 1 1-4 0ZM16 12a2 2 0 1 1 4 0 2 2 0 1 1-4 0ZM6 7v10m2-12h3c4 0 2 7 5 7-3 0-1 7-5 7H8',
    overview: 'M3 3h7v7H3zM14 3h7v10h-7zM3 14h7v7H3zM14 17h7v4h-7z',
    cross: 'M6 6l12 12M18 6 6 18',
    usage: 'M4 4v16h17M8 16v-5m5 5V4m5 12V8',
    question: 'M9.4 9a2.7 2.7 0 1 1 4.25 2.45C12.45 12.2 12 12.5 12 13.8M12 16.85v.08M2.5 12a9.5 9.5 0 1 1 19 0 9.5 9.5 0 0 1-19 0Z',
    calendar: 'M5 5h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2ZM7 3v4m10-4v4M3 10h18',
    connector: 'M10 14a5 5 0 0 0 7 .1l3-3a5 5 0 0 0-7.1-7.1l-1.4 1.4M14 10a5 5 0 0 0-7-.1l-3 3a5 5 0 0 0 7.1 7.1l1.4-1.4',
    info: 'M12 16v-5m0-3V8M2.5 12a9.5 9.5 0 1 1 19 0 9.5 9.5 0 0 1-19 0Z',
    projects: 'm12 3 10 5-10 5L2 8Zm-10 9 10 5 10-5M2 16l10 5 10-5',
    eye: 'M2 12s3-7 10-7 10 7 10 7-3 7-10 7S2 12 2 12Zm13 0a3 3 0 1 1-6 0 3 3 0 1 1 6 0Z',
    copy: 'M9 8h10a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2v-9a2 2 0 0 1 2-2ZM3 15V5a2 2 0 0 1 2-2h10',
    check: 'M4 12l5 5L20 6',
    more: 'M5 12h.4m6.4 0h.4m6.4 0h.4',
    settings: 'm10 2-.6 2.4-2.1.9-2.2-1.1L2.6 8l1.9 1.8v4.4L2.6 16l2.5 3.8 2.2-1.1 2.1.9L10 22h4l.6-2.4 2.1-.9 2.2 1.1 2.5-3.8-1.9-1.8V9.8L21.4 8l-2.5-3.8-2.2 1.1-2.1-.9L14 2ZM15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 0 1 7 0Z',
    sidebar: 'M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1Zm5 0v16',
    book: 'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14',
    personal: 'M16 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM4 21a8 7 0 0 1 16 0',
    workspace: 'M3 6a2 2 0 0 1 2-2h5l3 3h6a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z',
    context: 'M8 10h8m-8 4h5M6 18l-3 3V7a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3Z',
    history: 'M3 5v5h5M3 10a9 9 0 1 1 1 7m8-10v5l3 2',
    edit: 'm15 5 4 4M4 20l5-1L21 7l-4-4L5 15Z',
    search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6',
    next: 'm9 6 6 6-6 6',
    back: 'm14 6-6 6 6 6',
    source: 'M6 18 18 6M7 6h11v11',
    note: 'M5 3h14a2 2 0 0 1 2 2v9l-7 7H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM14 21v-5a2 2 0 0 1 2-2h5M8 8h8M8 12h3',
    file: 'M5 5a2 2 0 0 1 2-2h7l5 5v11a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2ZM13 3v6h6M9 13h6m-6 3h4',
    arrow: 'M3 12h17m-5-5 5 5-5 5',
    skipped: 'M12 8v5m0 3v.1M2.5 12a9.5 9.5 0 1 1 19 0 9.5 9.5 0 0 1-19 0Z',
  }
  function icon(name, size = 16) {
    if (name === 'bot' || name === 'group' || name === 'trash') return crewIcon(name, size)
    return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
      strokeWidth: name === 'more' ? 3 : 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
      h('path', { d: paths[name] }))
  }
  const button = (name, onClick, options, ...label) =>
    h('button', { type: 'button', 'data-memory': name, onClick, ...options }, ...(label.length ? label : [t(name)]))
  const wait = error => error ? h(Problem, { error }) : h('small', { role: 'status' }, t('loading'))
  const row = (...children) => h('div', { className: 'mb-tools' }, ...children)
  const back = onClick => button('back', onClick, { className: 'mb-quiet' }, icon('back'), t('back'))
  const edit = (onClick, disabled) => button('edit', onClick, { disabled }, icon('edit'), t('edit'))
  const pageSize = 30

  function Text({ body, render }) {
    return h('div', { className: 'mb-prose' }, h(Markdown, { text: body, render }))
  }

  // Only the server can resolve a file in this scope. Keep filenames and
  // untrusted titles out of links, HTML and the editable Markdown.
  function SummaryText({ data, render, open }) {
    const { summary, references } = data
    if (!references.length) return h(Text, { body: summary, render })
    const records = new Map(references.map(item => [item.path, item]))
    const blocks = []
    let lines = []
    function flush() {
      if (lines.length) blocks.push(h(Markdown, { key: blocks.length, text: lines.join('\n'), render }))
      lines = []
    }
    for (const line of summary.split(/\r?\n/)) {
      const parts = []
      let start = 0
      for (const match of line.matchAll(/(?<![\w./-])sessions\/[^/\\:\r\n]+?\.md(?![\w/-]|\.\w)/gu)) {
        const item = records.get(match[0])
        if (!item) continue
        let before = line.slice(start, match.index)
        start = match.index + item.path.length
        if (before.endsWith('`') && line[start] === '`') {
          before = before.slice(0, -1)
          start++
        } else if (/\[[^\]]*\]\($/.test(before) && line[start] === ')') {
          before = before.replace(/\[[^\]]*\]\($/, '')
          start++
        }
        parts.push(before, button('reference', () => open(item.path), { key: start, title: date(item.time), 'data-path': item.path },
          item.title || t('session')))
      }
      if (!parts.length) {
        lines.push(line)
        continue
      }
      flush()
      const bullet = /^\s*[-*+]\s+/.test(parts[0])
      if (bullet) parts[0] = parts[0].replace(/^\s*[-*+]\s+/, '')
      blocks.push(h('div', { className: 'mb-citation', key: blocks.length, 'data-bullet': bullet || undefined },
        parts, line.slice(start)))
    }
    flush()
    return h('div', { className: 'mb-prose' }, blocks)
  }

  function More({ children }) {
    const [expanded, show] = useState(false)
    const menu = React.useRef()
    useEffect(() => {
      if (!expanded) return
      const outside = event => {
        if (!menu.current?.contains(event.target)) show(false)
      }
      const doc = menu.current.ownerDocument
      doc.addEventListener('pointerdown', outside)
      doc.addEventListener('focusin', outside)
      return () => {
        doc.removeEventListener('pointerdown', outside)
        doc.removeEventListener('focusin', outside)
      }
    }, [expanded])
    return h('div', { className: 'mb-file-actions', ref: menu, onKeyDown: event => {
      if (event.key === 'Escape' && expanded) {
        show(false)
        menu.current.querySelector('button').focus()
      }
    } },
      button('more', () => show(!expanded), { title: t('lib.more'), 'aria-label': t('lib.more'),
        'aria-expanded': expanded }, icon('more', 19)),
      expanded && h('div', { className: 'mb-file-menu', role: 'group', 'aria-label': t('lib.more'),
        onClick: event => { if (event.target.closest('[data-memory=context]')) show(false) } }, children))
  }

  function Editor({ target, entry, initial, version, disabled, done, info, notices }) {
    const [body, write] = useState(initial)
    const { busy, error, run } = useAction()
    const summary = entry === 'SUMMARY.md'
    const room = target.room
    const changed = version !== target.version
    const cannotSave = busy || disabled || changed || body === initial || (!summary && !room && !body.trim())
    async function save() {
      if (cannotSave) return
      const saved = room ? await run('cobot', { op: 'crew', action: 'saveNote', room, text: body, version }) :
        await run('library', { ...target, version, op: 'edit', entry, body })
      if (saved) done()
    }
    return h('div', { className: 'mb-editor' },
      h('header', { className: 'mb-toolbar' }, info,
        button('cancel', done, { disabled: busy }),
        button('save', save, { className: 'mb-solid', disabled: cannotSave })),
      h('div', { className: 'mb-page-body' }, notices,
        changed ? h('p', { role: 'alert' }, t(room ? 'crew.noteConflict' : 'staleDraft')) : h(Problem, { error }),
        h('textarea', { 'aria-label': t(room ? 'crew.noteText' : summary ? 'summary' : 'note'), autoFocus: true, value: body,
          maxLength: room ? 8000 : summary ? undefined : 4000, readOnly: busy || disabled, rows: summary || room ? 14 : 7,
          onKeyDown: event => {
            if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 's' && !event.nativeEvent.isComposing) {
              event.preventDefault()
              save()
            }
          },
          onChange: event => write(event.target.value) }),
        h('small', null, room ? t('crew.noteHint') + ' · ' + body.length + ' / 8000' : t(summary ? 'editSummaryHint' : 'editNoteHint'))))
  }

  function Confirm({ op, input, disabled, done }) {
    const [request, ask] = useState()
    const { busy, error, run } = useAction()
    const style = op === 'restore' ? 'mb-solid' : 'mb-danger'
    const confirm = async () => {
      if (await run('library', { ...request, op })) done()
    }
    if (!request) return button(op, () => ask(input), { disabled, className: style })
    return h('div', { className: 'mb-confirm' },
      h('p', { role: 'status' }, t(op + 'Hint')),
      h(Problem, { error }),
      row(button('cancel', () => ask(null), { disabled: busy }),
        button('confirm', confirm, { className: style, disabled: busy || disabled }, t(op === 'restore' ? 'confirmRestore' : op + 'Confirm'))))
  }

  function History({ data, target, render, done }) {
    const [selected, choose] = useState(data.snapshots[0])
    const snapshot = data.snapshots.includes(selected) ? selected : data.snapshots[0]
    const old = useView('library', { ...target, op: 'snapshot', snapshot })
    const column = (name, body) => h('article', null, h('h3', null, t(name)),
      body ? h(Text, { body, render }) : h('small', null, t('blankSummary')))
    return h('div', null,
      h('div', { className: 'mb-line' }, back(done),
        h('select', { 'aria-label': t('snapshot'), value: snapshot, onChange: e => choose(e.target.value) },
          data.snapshots.map(id => h('option', { key: id, value: id },
            new Date(Number(id)).toLocaleString(t('language')))))),
      old.data ? h('div', { className: 'mb-compare' },
        column('now', data.summary), column('previous', old.data.summary)) : wait(old.error),
      row(h(Confirm, { key: snapshot, op: 'restore', input: { ...target, snapshot },
        disabled: data.readOnly || !old.data, done })))
  }

  function SummaryFile({ data, target, directory, render, open, browse, context, notices }) {
    const [draft, setDraft] = useState()
    const [history, show] = useState(false)
    if (history && data.snapshots.length) return h('div', { className: 'mb-page-body' }, notices,
      h(History, { data, target, render, done: () => show(false) }))
    const disabled = data.readOnly || data.summaryReadOnly
    const pending = data.pendingCounts.session + data.pendingCounts.note
    const info = h(FileInfo, { directory, scope: data.scope, file: 'SUMMARY.md' })
    if (draft) return h(Editor, { ...draft, entry: 'SUMMARY.md', target, disabled, info, notices, done: () => setDraft(null) })
    return h('section', { className: 'mb-summary' },
      h('header', { className: 'mb-toolbar' }, info,
        edit(() => setDraft({ initial: data.summary, version: target.version }), disabled),
        h(More, null, context,
          data.snapshots.length > 0 && button('history', () => show(true), {}, icon('history'), t('history')),
          button('viewAll', browse, {}, icon('book'), t('records')),
          pending > 0 && h('small', null, t('pendingCount', { count: pending })),
          h('small', null, data.updatedAt == null ? t('notGenerated') : t('updated', { date: date(data.updatedAt) })))),
      h('div', { className: 'mb-page-body' }, notices,
        data.summaryReadOnly && h('small', null, t('separateProviders')),
        data.summary ? h(SummaryText, { data, render, open }) :
          h('div', { className: 'mb-empty' }, icon('book', 32), h('h3', null, t('blankSummary')),
            h('p', null, t(data.scope === 'global' ? 'personalEmpty' : 'projectEmpty'))),
        data.scope === 'global' && data.counts.candidate > 0 &&
          h(Learning, { target, open, count: data.counts.candidate })))
  }

  function Source({ sessionId, isCoBot }) {
    const [failed, fail] = useState(false)
    const open = async () => {
      try {
        if (isCoBot) openCoBot()
        else await ctx.uiWorkspace.openSession(sessionId)
      }
      catch { fail(true) }
    }
    return failed ? h('small', { role: 'alert' }, t('sourceMissing')) :
      button('source', open, {}, t('source'), icon('source'))
  }
  function metadata(item, timeOnly = false) {
    const project = item.project !== undefined && (item.project || t('fromProject'))
    const type = item.kind === 'candidate' && t(item.stated ? 'stated' : 'inferred')
    const time = timeOnly ? new Date(item.time).toLocaleTimeString(t('language'), { timeStyle: 'short' }) : date(item.time)
    return h('small', null, [time, project, type].filter(Boolean).join(' · '))
  }
  function cobotBadge(item) {
    return item.isCoBot && h('span', { className: 'mb-cobot-origin' }, t('cobotTitle'))
  }
  function status(item) {
    const state = item.archived ? 'archived' : item.kind === 'candidate' ? 'learning' : item.pending ? 'unprocessed' : 'processed'
    return h('span', { className: 'mb-state', 'data-state': state }, t(state))
  }
  function relativePath(scope, file) {
    if (scope === 'crew') return 'crew/' + file.slice(0, 4) + '…' + file.slice(-7)
    const short = scope === 'global' ? scope : 'projects/' + scope.slice(0, 4) + '…' + scope.slice(-4)
    return short + '/' + file
  }
  function FileInfo({ directory, scope, file }) {
    const path = directory + '/' + file
    const [full, toggle] = useState(false)
    const [copied, mark] = useState(false)
    useEffect(() => {
      if (!copied) return
      const timer = setTimeout(() => mark(false), 1800)
      return () => clearTimeout(timer)
    }, [copied])
    const relative = 'cobot/' + relativePath(scope, file)
    async function copy() {
      try {
        await navigator.clipboard.writeText(path)
        mark(true)
      } catch { toggle(true) }
    }
    return h('div', { className: 'mb-pathline', 'data-memory': 'file-info' },
      button('path', () => toggle(!full), { title: path, 'aria-label': t('filePath'), 'aria-expanded': full },
        h('code', null, relative)),
      button('copy-path', copy, { title: t(copied ? 'copied' : 'copyPath'), 'aria-label': t(copied ? 'copied' : 'copyPath') },
        icon(copied ? 'check' : 'copy', 15)),
      full && h('code', { className: 'mb-full-path' }, path))
  }
  function CrewFile({ room, directory, render }) {
    const [draft, setDraft] = useState()
    const { data, error } = useView('cobot', { op: 'crew', action: 'memory', room }, 10000)
    if (!data) return h('div', { className: 'mb-page-body' }, wait(error))
    const { note, name, group, readOnly, running } = data
    const info = h(FileInfo, { directory, scope: 'crew', file: room + '.md' })
    const notices = h('div', { className: 'mb-meta' },
      icon(group ? 'group' : 'bot'), h('strong', null, name), t(group ? 'crew.groupNote' : 'crew.botNote'),
      readOnly ? t('error.read_only') : running && t('crew.replying'))
    const disabled = readOnly || running
    if (draft) return h(Editor, { ...draft, target: { room, version: note.version }, info, notices, disabled,
      done: () => setDraft(null) })
    return h('article', { className: 'mb-detail' },
      h('header', { className: 'mb-toolbar' }, info,
        edit(() => setDraft({ initial: note.text, version: note.version }), disabled)),
      h('div', { className: 'mb-page-body' }, notices,
        note.text ? h(Text, { body: note.text, render }) :
          h('div', { className: 'mb-empty' }, h('h3', null, t('crew.noNote')),
            h('p', null, t(group ? 'crew.groupPrivacy' : 'crew.botPrivacy')))))
  }
  function Detail({ target, entry, render, disabled, close, directory, locate, context, notices }) {
    const [draft, setDraft] = useState()
    const { data, error } = useView('library', { ...target, op: 'entry', entry }, 10000)
    if (error || (!data && !draft)) return h('div', { className: 'mb-page-body' }, back(close), notices, wait(error))
    const info = h(FileInfo, { directory, scope: target.scope, file: entry })
    if (draft) return h(Editor, { ...draft, entry, target, info, notices, disabled: disabled || !data, done: () => setDraft(null) })
    const input = { ...target, version: data.version, entry }
    const op = data.kind === 'candidate' ? 'discard' : 'forget'
    return h('article', { className: 'mb-detail' },
      h('header', { className: 'mb-toolbar' },
        button('back', close, { title: t('back'), 'aria-label': t('back') }, icon('back', 18)), info,
        data.kind === 'note' ? edit(() => setDraft({ initial: data.body, version: data.version }), disabled) :
          h('small', { className: 'mb-read-only' }, t('lib.readOnly')),
        h(More, null, context,
          data.sessionId && h(Source, { sessionId: data.sessionId, isCoBot: data.isCoBot }),
          locate && button('locate', locate, {}, icon('book'), t('locate')),
          h(Confirm, { op, input, disabled, done: close }))),
      h('div', { className: 'mb-page-body' }, notices,
        h('div', { className: 'mb-meta' }, h('strong', null, t(data.kind)), cobotBadge(data), metadata(data), status(data)),
        h(Text, { body: data.body, render }),
        data.evidence && h('div', { className: 'mb-evidence' },
          h('small', null, t('evidence')), h('blockquote', null, data.evidence))))
  }

  function Record({ item, open }) {
    const { kind, title, excerpt, path } = item
    const symbol = kind === 'session' ? 'context' : 'note'
    return button('entry', () => open(path), { 'data-kind': kind },
      h('span', { className: 'mb-symbol' }, icon(symbol, 16)),
      h('span', { className: 'mb-caption' },
        h('span', { className: 'mb-meta' }, t(kind), cobotBadge(item), metadata(item, true), status(item)),
        h('strong', null, title || t(kind)),
        excerpt && h('span', { className: 'mb-excerpt' }, excerpt)), icon('next', 14))
  }

  function Timeline({ entries, open }) {
    const groups = new Map()
    for (const item of entries) {
      const day = new Date(item.time).toLocaleDateString(t('language'), { dateStyle: 'long' })
      if (!groups.has(day)) groups.set(day, [])
      groups.get(day).push(item)
    }
    return Array.from(groups, ([day, items]) => h('section', { key: day, className: 'mb-day' },
      h('h3', null, day), items.map(item => h(Record, { key: item.path, item, open }))))
  }

  function Listing({ mode, kind, query = '', origin, target, open, selected }) {
    const [offset, page] = useState(0)
    const op = mode === 'records' ? 'records' : 'list'
    const { data, error } = useView('library', { ...target, op, kind, origin, query, offset }, 10000)
    useEffect(() => {
      if (offset && data && offset >= data.total) page(Math.max(0, offset - pageSize))
    }, [offset, data])
    if (!data) return wait(error)
    const filtered = query || (origin && origin !== 'all')
    if (!data.entries.length) return h('small', null, t(mode === 'files' ? 'noFiles' : filtered ? 'noResults' : kind + 'Empty'))
    return h(React.Fragment, null,
      mode === 'files' ? data.entries.map(item =>
        button('file', () => open(item.path), { key: item.path, title: item.path,
          'aria-current': selected === item.path ? 'page' : undefined },
          icon('file', 15), h('span', null, item.title || t(item.kind)),
          item.kind === 'candidate' && status(item))) :
        h(Timeline, { entries: data.entries, open }),
      (offset > 0 || data.total > pageSize) && row(
        button('prevPage', () => page(offset - pageSize), { disabled: offset === 0 }),
        h('small', null, t('page', { page: offset / pageSize + 1, total: Math.ceil(data.total / pageSize) })),
        button('nextPage', () => page(offset + pageSize), { disabled: offset + pageSize >= data.total })))
  }

  function Learning({ count, target, open }) {
    const [expanded, show] = useState(false)
    return h('section', { className: 'mb-learning' },
      button('learning', () => show(!expanded), { 'aria-expanded': expanded },
        icon('next'), t('learning'), h('span', null, count)),
      expanded && h('small', null, t('learningHint')),
      expanded && h(Listing, { mode: 'learning', kind: 'candidate', target, open }))
  }

  function Records({ target, open, query, data, overview }) {
    const { counts } = data
    const [kind, choose] = useState('all')
    const [origin, selectOrigin] = useState('all')
    const matches = query && kind === 'all' && origin === 'all' && data.summary.toLowerCase().includes(query.toLowerCase())
    return h('section', { className: 'mb-entries' },
      back(overview),
      h('h2', null, query ? t('results', { query }) : t('records')),
      h('div', { className: 'mb-record-tools' },
        h('div', { className: 'mb-filters' }, ['all', 'session', 'note', ...(counts.archive ? ['archive'] : [])].map(key =>
          button(key, () => choose(key), { key, 'aria-pressed': kind === key }, t(key),
            origin === 'all' && !query && h('span', null, key === 'all' ? counts.session + counts.note : counts[key])))),
        h('div', { className: 'mb-source-controls' },
          h('select', { 'data-memory': 'origin', 'aria-label': t('recordOrigin'), value: origin,
            onChange: event => selectOrigin(event.target.value) },
            h('option', { value: 'all' }, t('allOrigins')),
            h('option', { value: 'chat' }, t('regularChat')),
            h('option', { value: 'cobot' }, t('cobotTitle'))))),
      h('small', { className: 'mb-status-hint' }, t(kind === 'archive' ? 'archiveHint' : 'recordsHint')),
      matches && button('found-summary', overview, { className: 'mb-quiet' }, icon('file'), 'SUMMARY.md', icon('next')),
      h(Listing, { key: origin + '/' + kind + '/' + query, mode: 'records', target, open, kind, origin, query }))
  }

  function Skipped({ data }) {
    return h('details', { 'data-memory': 'skipped' },
      h('summary', null, icon('skipped', 15), t('skippedCount', { count: data.skippedCount }), icon('next', 13)),
      h('small', null, t('skippedReason')),
      data.skipped.map(path => h('code', { key: path }, path)),
      data.skippedCount > data.skipped.length &&
        h('small', null, t('skippedLimit', { count: data.skipped.length })))
  }

  function Folder({ kind, count, target, open, selected }) {
    const archive = kind === 'archive'
    const name = archive ? t('archive') : kind === 'session' ? 'sessions/' : 'notes/'
    const [expanded, expand] = useState(false)
    useEffect(() => {
      if (selected?.startsWith(name)) expand(true)
    }, [selected, name])
    const label = t(archive ? 'archiveHint' : kind === 'session' ? 'session' : 'note')
    return h('div', { className: 'mb-folder' },
      button('folder', () => expand(!expanded), { 'aria-expanded': expanded, 'data-kind': kind, title: label },
        icon('next', 13), icon(archive ? 'history' : 'workspace', 16), name, !archive && h('small', null, label),
        count != null && h('span', { className: 'mb-count' }, count)),
      expanded && h('div', { className: 'mb-files' },
        h(Listing, { mode: 'files', kind, target, open, selected })))
  }

  function Branch({ id, label, location, active, expanded, toggle, select, counts, selected, preview }) {
    const personal = id === 'global'
    const open = path => select(id, path)
    return h('div', { 'data-branch': id },
      h('div', { className: 'mb-file-branch' },
        button('expand', toggle, { 'aria-label': label, 'aria-expanded': expanded }, icon('next', 14)),
        button(personal ? 'personal' : 'workspace', () => open(), {
          title: location.path || label, 'aria-current': active ? 'page' : undefined, 'aria-expanded': expanded },
          icon(personal ? 'personal' : 'workspace', 17), h('span', null, label), personal && h('small', null, 'global/'))),
      expanded && h('div', { className: 'mb-children' },
        button('summary', () => open(), { 'aria-current': selected === 'SUMMARY.md' ? 'page' : undefined,
          'data-preview': preview || undefined }, icon('file', 17), 'SUMMARY.md', h('small', null, t('summary'))),
        h(Folder, { kind: 'session', count: counts?.session, target: location, open, selected }),
        h(Folder, { kind: 'notes', count: counts && counts.note + counts.candidate, target: location, open, selected }),
        counts?.archive > 0 && h(Folder, { kind: 'archive', count: counts.archive, target: location, open, selected })))
  }

  function Context({ session, render, settings, follow }) {
    const { data, error } = useView('library', { op: 'context', sessionId: session.id }, 10000)
    if (!data) return wait(error)
    const project = settings.workspaces.find(w => w.id === data.workspaceId)
    const name = project?.title || t('current')
    const jump = (item, entry, records) => {
      if (item.scope === 'global') follow('global', entry, 'global', records)
      else follow(project?.id || 'current', entry, data.project, records)
    }
    return h('div', { className: 'mb-context' },
      h('h2', null, t('previewTitle')),
      h('p', { className: 'mb-subtitle' }, t(data.sections.length ? 'contextHint' : 'noContext')),
      data.blocked?.map(item => h('p', { key: item.scope, role: 'status' },
        t(item.scope === 'global' ? 'personalMemory' : 'projectMemory'), ' · ',
        t(item.missing ? 'requestMissing' : 'cleaning'))),
      data.sections.map(item => {
        const personal = item.scope === 'global'
        const scope = personal ? 'global' : data.project
        return h('section', { key: item.scope },
          h('h3', null, icon(personal ? 'personal' : 'workspace', 21),
            t(personal ? 'personalMemory' : 'projectMemory'), h('small', null, t(personal ? 'shared' : 'onlyHere', { name }))),
          h('div', { className: 'mb-context-body' },
            item.summary && button('context-source', () => jump(item), { 'data-scope': item.scope },
              relativePath(scope, 'SUMMARY.md'), icon('source', 14)),
            item.summary && h(Text, { body: item.summary, render }),
            !!item.pendingNotes.length && h('div', null, h('h4', null, t('pendingNotes')),
              h('ul', null, item.pendingNotes.map((text, i) => h('li', { key: i }, text))),
              item.moreNotes && button('viewAll', () => jump(item, undefined, true), { className: 'mb-quiet' })),
            !!item.recent?.length && h('div', null, h('h4', null, t('recent')),
              item.recent.map((entry, i) => h('p', { key: i },
                entry.path ? button('recent', () => jump(item, entry.path), { className: 'mb-quiet' },
                  entry.title || t('session'), icon('source')) : t('recentSession'), h('small', null, date(entry.time)))))))
      }),
      !!data.sections.length && h('details', { 'data-memory': 'available' },
        h('summary', null, icon('book', 18), t('available'), h('small', null, t('availableKinds')), icon('next')),
        h('p', null, t('availableHint')),
        data.sections.map(item => button('records', () => jump(item, undefined, true),
          { key: item.scope, className: 'mb-quiet' }, item.scope === 'global' ? t('personalMemory') : name, icon('source')))))
  }

  function Document({ location, data, directory, render, entry, query, records, navigate, open, context }) {
    const action = useAction()
    const target = { ...location, scope: data.scope, cwd: data.cwd, version: data.version }
    const notices = h(React.Fragment, null,
      data.skippedCount > 0 && h(Skipped, { data }),
      !data.enabled && h('small', null, t('memoryOff')),
      data.readOnly && h('small', null, t('error.read_only')),
      !data.pending && data.working?.length > 0 && h('small', { role: 'status' },
        t('inProgress', { tasks: data.working.map(kind => t('job.' + kind)).join(' · ') })),
      h(Status, { data, showSkipped: false, disabled: action.busy || data.readOnly, retry: () => action.run('retry', target) }),
      h(Problem, { error: action.error }))
    if (data.pending) return h('div', { className: 'mb-page-body' }, notices)
    return h(React.Fragment, null,
      entry && h(Detail, { key: entry, target, directory, entry, render, disabled: data.readOnly, notices, context,
        locate: data.references.some(item => item.path === entry) ? () => navigate('locate') : undefined,
        close: () => open() }),
      h('div', { hidden: !!entry },
        records ? h('div', { className: 'mb-page-body' }, notices,
          h(Records, { open, target, data, overview: () => navigate(), query })) :
          h(SummaryFile, { data, target, directory, render, open, notices, context, browse: () => navigate('records') })))
  }

  const Usage = createUsage({ React, h, t, Problem, useView, icon })
  const Skills = createSkills({ React, h, t, date, Problem, useView, useAction, call, icon, Source, Text, Toggle })
  const Activity = createActivity({ React, h, t, Problem, useView, useAction, icon, call, avatars, openCoBot, memoryIssue })
  const { Header, Overview, HubDialog } = createDashboard({ React, h, t, Mark, Problem, useView, avatars, icon, Usage, Activity, mobile, version })
  const Reports = createReports?.({ React, h, t, icon, useView, Problem, Usage, Activity, Face, call, openCoBot, openCrew,
    UsageReport: createUsageReport({ React, h, t, icon }), RunLog: createRunLog({ React, h, t, icon }) })
  function destination(target, settings) {
    if (target?.room) return { room: target.room }
    return {
      id: target ? target.workspaceId || (target.sessionId ? 'current' : 'global') : settings.currentWorkspace || 'global',
      path: target?.workspacePath, sessionId: target?.sessionId, scopeId: target?.scopeId,
    }
  }

  function Shelf({ settings, session, request, render }) {
    const [initial, point] = useState(request?.tab === 'manage' ? request.destination : undefined)
    const assistant = request?.tab === 'assistant'
    const journal = request?.tab === 'activity'
    const first = assistant ? 'settings' : journal ? 'activity' : request?.tab === 'manage' ? 'library' :
      request?.tab === 'skills' ? 'skills' : 'overview'
    // Keep drafts and navigation local to each page when switching modes.
    const [view, visit] = useState({ active: first,
      [first]: journal ? { source: 'cobot' } : (assistant && request.destination) || {} })
    const prefs = view.active === 'settings'
    const library = view.active === 'library'
    const [drawer, display] = useState(false)
    const [recording, showRecording] = useState(false)
    const [permissions, showPermissions] = useState(false)
    const [place, move] = useState(() => destination(initial, settings))
    const shelf = React.useRef()
    const { data: counts } = useView(settings.enabled && settings.skillsEnabled ? 'skills' : null, { op: 'counts' }, 30000)
    function navigate(name, detail) {
      visit(last => ({ ...last, active: name, [name]: detail ?? last[name] ?? {} }))
    }
    // A reader hidden by a tab change can still have an unsaved editor.
    const canLeave = () => !!shelf.current && !shelf.current.querySelector('.mb-bookcase .mb-editor')
    function openLibrary(target) {
      if (!canLeave()) return false
      point(target)
      move(destination(target, settings))
      display(false)
      navigate('library')
      return true
    }
    const onSettings = (tab, mode) => tab === 'recording' ? showRecording(true) : navigate('settings', { tab, mode })
    const onPermissions = () => settings.cobotEnabled ? showPermissions(true) : onSettings('general')
    useEffect(() => { if (!settings.cobotEnabled) showPermissions(false) }, [settings.cobotEnabled])
    useEffect(() => mobile ? mobile.subscribe(mode => { if (canLeave()) onSettings('mobile', mode) }) : undefined, [view])
    const routes = { navigate, settings, onSettings, onPermissions, openLibrary }
    return h('div', { className: 'mb-shelf', 'data-drawer': drawer, ref: shelf },
      h(Header, { ...routes, active: view.active, tab: view.settings?.tab, drawer, display, canLeave, assistant, journal, pending: counts?.total,
        editingSkill: () => !!shelf.current?.querySelector('[data-memory=skill-editor]'),
        back: request?.back && (assistant && !request.destination?.room ? openCoBot : request.back) },
        view.active === 'overview' && h(Overview, routes),
        view.library && h(Bookcase, { settings, session, initial, render, place, move, display, hidden: !library }),
        view.skills && h(Skills, { settings, session, render, counts, onSettings, active: view.active === 'skills',
          initial: first === 'skills' ? request.destination : undefined }),
        Reports && (view.activity || view.usage) && h(Reports, { view, navigate, openLibrary, canLeave, onSettings,
          cobotEnabled: settings.cobotEnabled, initialSource: journal ? 'cobot' : 'all' }),
        !Reports && view.activity && h(Activity, { active: view.active === 'activity', initialSource: journal ? 'cobot' : 'all',
          openLibrary, canLeave, cobotEnabled: settings.cobotEnabled, request: view.activity, onSettings }),
        !Reports && view.usage && h(Usage, { active: view.active === 'usage', request: view.usage }),
        view.settings && h('section', { className: 'mb-prefs-scroll', 'aria-label': t('settings'), hidden: !prefs },
          h(Preferences, { settings, sessionId: session?.id, assistant, active: prefs, request: view.settings, onSettings, onPermissions,
            onSkills: () => navigate('skills') }))),
      recording && h(HubDialog, { title: t('log.settings'), action: 'record-close', close: () => showRecording(false) },
        h(ActivitySetting, { disabled: settings.readOnly })),
      permissions && settings.cobotEnabled && h(Permissions, { room: 'cobot', name: t('crew.primary'), settings,
        readOnly: settings.readOnly, onSettings, onSkills: () => navigate('skills'), close: () => showPermissions(false) }))
  }

  function CrewFiles({ room, query, select }) {
    const { data, error } = useView('cobot', { op: 'crew', action: 'memories', query }, 10000)
    if (!data) return wait(error)
    const { rows } = data
    return h('div', { className: 'mb-children' },
      !rows.length && h('small', null, t(query ? 'crew.empty' : 'lib.noRooms')),
      rows.map(item => button('crew-memory', () => select(item.id), { key: item.id,
        title: item.name + ' · ' + t(item.group ? 'crew.groupNote' : 'crew.botNote'),
        'aria-current': room === item.id ? 'page' : undefined },
        icon(item.group ? 'group' : 'bot'), h('span', null, item.name),
        !item.saved && h('small', null, t(item.unavailable ? 'prefs.unavailable' : 'lib.empty')))))
  }

  function Bookcase({ settings, session, initial, render, place, move, display, hidden }) {
    const [entry, setEntry] = useState(initial?.entry === 'SUMMARY.md' ? undefined : initial?.entry)
    const [records, list] = useState(!!entry)
    const [search, write] = useState('')
    const [query, filter] = useState('')
    const [mode, show] = useState('library')
    const [blocked, warn] = useState(false)
    const [projects, reveal] = useState(true)
    const [crewOpen, showCrew] = useState(!!place.room)
    const [expanded, expand] = useState({ [place.id]: true })
    const paper = React.useRef()
    const scroll = React.useRef(0)
    const beforePreview = React.useRef(0)
    const jump = React.useRef()
    const scopes = [
      { id: 'global', label: t('personalMemory'), location: { scope: 'global' } },
      ...(place.sessionId ? [{ id: 'current', label: t('current'), location: { sessionId: place.sessionId } }] : []),
      ...settings.workspaces.map(w => ({ id: w.id, label: w.title || w.path,
        location: { workspaceId: w.id, path: w.path } })),
    ]
    const selected = scopes.find(s => s.id === place.id)
    const location = selected?.location || { workspaceId: place.id, path: place.path }
    const room = place.room
    const { data, error } = useView(!room && 'library', { ...location, op: 'overview' }, 10000)
    const missing = !selected || (place.path && place.path !== location.path) ||
      (place.scopeId && data && place.scopeId !== data.scope)
    const searchTitle = room ? t('lib.crewSearch') : t('searchScope', { name: selected?.label || t('current') })
    const personal = place.id === 'global'
    const preview = mode === 'context'
    const current = settings.workspaces.find(w => w.id === settings.currentWorkspace)
    const fromLibrary = mode === 'library'
    const file = entry || (records ? t('records') : 'SUMMARY.md')

    useEffect(() => {
      if (!blocked) return
      const timer = setTimeout(() => warn(false), 3500)
      return () => clearTimeout(timer)
    }, [blocked])
    // Tab switches leave this component mounted. Only guard actions that
    // would replace the current editor and lose its versioned draft.
    function canNavigate() {
      const editor = paper.current.querySelector('.mb-editor textarea')
      if (!editor) return true
      display(false)
      warn(true)
      editor.focus()
      return false
    }
    useEffect(() => {
      const timer = setTimeout(() => filter(search.trim()), 200)
      return () => clearTimeout(timer)
    }, [search])
    React.useLayoutEffect(() => {
      const root = paper.current
      root.scrollTop = 0
      if (!fromLibrary || !data) return
      if (jump.current) {
        const ref = Array.from(root.querySelectorAll('[data-memory=reference]')).find(el => el.dataset.path === jump.current)
        jump.current = undefined
        if (ref) {
          ref.focus({ preventScroll: true })
          ref.scrollIntoView({ block: 'center' })
          return
        }
      }
      if (beforePreview.current) {
        root.scrollTop = beforePreview.current
        beforePreview.current = 0
      } else if (!entry) root.scrollTop = scroll.current
    }, [mode, place.id, room, records, entry, data?.scope])
    function page(next) {
      if (next === 'context') {
        beforePreview.current = paper.current.scrollTop
        reveal(true)
        expand(prev => ({ ...prev, global: true, [current?.id || 'global']: true }))
      }
      display(false)
      show(next)
    }
    function navigate(to) {
      beforePreview.current = 0
      if (to === 'locate') jump.current = entry
      scroll.current = 0
      write('')
      filter('')
      list(to === 'records')
      setEntry(undefined)
    }
    const previous = React.useRef(initial)
    React.useLayoutEffect(() => {
      if (initial === previous.current) return
      previous.current = initial
      show('library')
      navigate()
      if (room) return showCrew(true)
      expand(prev => ({ ...prev, [place.id]: true }))
      reveal(true)
      if (initial?.entry && initial.entry !== 'SUMMARY.md') {
        list(true)
        setEntry(initial.entry)
      }
    }, [initial])
    function selectRoom(id) {
      if (!canNavigate()) return
      page('library')
      navigate()
      move({ room: id })
    }
    function select(id, path, scopeId, all = false) {
      if (!canNavigate()) return
      const workspace = settings.workspaces.find(w => w.id === id)
      page('library')
      navigate(all ? 'records' : undefined)
      move({ id, path: workspace?.path, sessionId: id === 'current' ? (place.sessionId || session?.id) : undefined, scopeId })
      expand(previous => ({ ...previous, [id]: true }))
      if (id !== 'global') reveal(true)
      setEntry(path)
    }
    function open(path) {
      if (path) {
        scroll.current = paper.current.scrollTop
        expand(prev => ({ ...prev, [place.id]: true }))
        if (!personal) reveal(true)
      }
      setEntry(path)
    }
    function branch({ id, label, location }) {
      const active = place.id === id && !missing
      const source = preview && (id === 'global' || id === current?.id)
      return h(Branch, { key: id, id, label, location, select, active: active && fromLibrary,
        expanded: !!expanded[id], preview: source, counts: active && data ? data.counts : undefined,
        selected: active && fromLibrary ? file : undefined, toggle: () => expand(prev => ({ ...prev, [id]: !prev[id] })) })
    }
    function searchFor(value) {
      if (!canNavigate()) return
      beforePreview.current = 0
      write(value)
      if (room) return showCrew(true)
      if (mode !== 'library') show('library')
      setEntry(undefined)
      list(!!value.trim())
      scroll.current = 0
    }
    const crumb = [current?.title, session?.title || t('previewTitle')].filter(Boolean)
    const context = button('context', () => page('context'), { disabled: !session, title: session?.title || t('noSession'),
      'aria-label': t('context') }, icon('eye', 17), t('context'))
    return h('section', { className: 'mb-bookcase', 'aria-label': t('manageMemory'), hidden },
      h('aside', { className: 'mb-explorer' },
        h('label', { className: 'mb-search' }, icon('search', 16),
          h('input', { type: 'search', value: search, maxLength: 512, placeholder: room ? searchTitle : t('search'),
            title: searchTitle, 'aria-label': searchTitle,
            onChange: event => searchFor(event.target.value),
            onKeyDown: event => {
              if (event.key === 'Enter' && !event.nativeEvent.isComposing) display(false)
              if (event.key === 'Escape') { searchFor(''); display(false) }
            } })),
        h('nav', { className: 'mb-folders', 'aria-label': t('scope') },
          branch(scopes[0]),
          settings.cobotEnabled && button('crew-folder', () => showCrew(!crewOpen), { 'aria-expanded': crewOpen },
            icon('next', 14), icon('context', 17), t('lib.crew'), h('small', null, 'crew/')),
          settings.cobotEnabled && crewOpen && h(CrewFiles, { room, query: room ? query : '', select: selectRoom }),
          scopes.length > 1 && button('projects', () => reveal(!projects), { 'aria-expanded': projects },
            icon('next', 14), icon('projects', 17), t('projectMemory'), h('small', null, 'projects/')),
          projects && h('div', { className: 'mb-children' }, scopes.slice(1).map(branch)))),
      h('div', { className: 'mb-reader' },
        preview && h('header', { className: 'mb-toolbar' },
          h('div', { className: 'mb-breadcrumb', title: crumb.join(' / ') },
            icon('context', 17), crumb.map((part, i) => h('span', { key: i }, part))),
          button('back', () => page('library'), { className: 'mb-quiet' }, icon('back'), t('returnFile'))),
        blocked && h('small', { className: 'mb-edit-warning', role: 'status' }, t('lib.finishEdit')),
        h('div', { className: 'mb-paper', ref: paper, onInput: () => warn(false), onClick: () => warn(false) },
          preview && h('div', { className: 'mb-page-body' },
            session ? h(Context, { session, settings, render, follow: select }) : h('p', null, t('noSession'))),
          h('div', { hidden: !fromLibrary },
            room && settings.cobotEnabled ? h(CrewFile, { key: room, room, directory: settings.directory + '/crew', render }) :
            missing || !data ? h('div', { className: 'mb-page-body' },
              missing ? h('small', { role: 'alert' }, t('sourceMissing')) : wait(error)) :
            h(Document, { key: data.scope, data, context, location, entry, records, query, render, navigate, open,
              directory: settings.directory + (personal ? '/global' : '/projects/' + data.scope) })))))
  }

  return function Hub({ useSessions, renderFactorySlot }) {
    const [request] = useState(getRequest)
    useEffect(() => { consume(request) }, [request])
    const session = useSessions(state => state.ids.map(id => state.byId[id])
      .find(s => s?.retainedBy?.mainView && s.origin !== 'subagent'))
    const { data, error } = useView('settings', { sessionId: session?.id }, 15000)
    return h('section', { className: 'mb mb-hub', 'aria-label': t('hubTitle') },
      h('div', { className: 'mb-library' },
        !data ? wait(error) : h(Shelf, { settings: data, session, request, render: renderFactorySlot })))
  }
}
