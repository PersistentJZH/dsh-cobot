// Keep proposals separate from approved revisions. The server resolves the
// workspace and checks the item version again before every change.
export function createSkills({ React, h, t, date, Problem, useView, useAction, call, icon, Source, Text, Toggle }) {
  const { useState } = React
  const l = (key, args) => t('skills.' + key, args)
  const button = (name, onClick, props, ...children) =>
    h('button', { type: 'button', 'data-memory': 'skill-' + name, onClick, ...props }, ...children)
  const back = (close, disabled) => button('back', () => close(), { className: 'mb-quiet', disabled }, icon('back'), t('back'))
  const status = (item, proposal) => item.unavailable ? 'sourceMissing' :
    proposal ? item.active || item.draft.external ? 'update' : 'new' : item.mode

  function Bundled({ names }) {
    const [copied, mark] = useState()
    React.useEffect(() => {
      if (!copied) return
      const timer = setTimeout(() => mark(null), 1800)
      return () => clearTimeout(timer)
    }, [copied])
    async function copy(name) {
      try {
        await navigator.clipboard.writeText('/' + name)
        mark({ name })
      } catch { mark({ name, failed: true }) }
    }
    return h('section', { className: 'mb-skill-bundled' },
      h('h3', null, l('bundled'), ' · ', names.length),
      h('small', null, l('bundledHint')),
      names.map(name => {
        const result = copied?.name === name && copied
        const label = result && !result.failed ? t('copied') : l('copy', { name })
        return h('div', { key: name, className: 'mb-skill-builtin', 'data-memory': 'skill-bundled', 'data-skill': name },
          h('span', { className: 'mb-skill-icon' }, icon(name === 'cobot-avatar-creator' ? 'bot' : 'mobile', 18)),
          h('div', null, h('strong', null, l(name)), h('small', null, l(name + 'Hint'))),
          h('div', { className: 'mb-skill-command' }, h('code', null, '/' + name),
            button('copy', () => copy(name), { title: label, 'aria-label': label },
              icon(result && !result.failed ? 'check' : 'copy', 15))),
          result?.failed && h('small', { role: 'status' }, l('copyFailed')))
      }))
  }

  function markdown(name, { description, body }) {
    return '---\nname: ' + name + '\ndescription: ' + JSON.stringify(description.trim()) + '\n---\n\n' + body.trim() + '\n'
  }

  const tooLarge = (name, edit) => new TextEncoder().encode(markdown(name, edit)).length > 65536

  // Revalidate access and version at export time. Exclude chat references,
  // history and usage from the portable file.
  async function download(target) {
    const data = await call('skills', { ...target, op: 'list' })
    const skill = data.items.find(item => item.name === target.name && item.version === target.version)
    if (!data.enabled || data.scope !== target.scope || !skill?.active)
      throw Object.assign(new Error(), { code: 'conflict' })
    const { name } = skill.active
    const text = markdown(name, skill.active)
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }))
    link.download = 'SKILL.md'
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 1000)
  }

  function Revision({ revision, render, origin }) {
    const { description, body, sources, time } = revision
    return h('div', { className: 'mb-skill-revision' },
      h('p', null, description),
      h(Text, { body, render }),
      !sources ? null : !sources.length ? h('small', null, l(origin === 'linked' ? 'linked' :
        origin === 'installed' ? 'installed' : 'createdByYou'), ' · ', date(time)) :
      h('details', null, h('summary', null, l('sources', { count: sources.length }), ' · ', date(time)),
        sources.map(({ time, start, end, sessionId, cobot }, i) =>
          h('div', { key: i, className: 'mb-line' },
            h('small', null, date(time), ' · ', l('events', { start, end })),
            h(Source, { sessionId, isCoBot: cobot })))))
  }

  function Editor({ edit, write, locked, render, stale, imported, children }) {
    const [preview, show] = useState(false)
    const bodyId = React.useId()
    const descriptionLimit = imported ? 1024 : 512
    const bodyLimit = imported ? 32000 : 8000
    const field = (id, maxLength) => ({
      'data-memory': 'skill-' + id, value: edit[id], maxLength, readOnly: locked, dir: 'auto',
      onChange: e => write({ ...edit, [id]: e.target.value }),
    })
    const count = (value, limit) => h('small', { className: 'mb-skill-length' }, value.length + ' / ' + limit)
    return h('div', { 'data-memory': 'skill-editor', className: 'mb-skill-editor' },
      children,
      h('label', null,
        h('span', { className: 'mb-skill-field-title' }, l('description'), count(edit.description, descriptionLimit)),
        h('input', { ...field('description', descriptionLimit), placeholder: l('descriptionExample') })),
      h('div', null,
        h('div', { className: 'mb-skill-field-title' },
          preview ? h('span', null, l('body')) : h('label', { htmlFor: bodyId }, l('body')),
          count(edit.body, bodyLimit),
          button('preview', () => show(!preview), {
            className: 'mb-quiet', disabled: !edit.body.trim(), 'aria-pressed': preview, 'aria-controls': bodyId,
          }, icon(preview ? 'edit' : 'eye', 15), preview ? t('edit') : l('preview'))),
        preview ? h('div', { id: bodyId, className: 'mb-skill-preview' }, h(Text, { body: edit.body, render })) :
          h('textarea', { ...field('body', bodyLimit), id: bodyId, placeholder: l('bodyExample') })),
      stale && h('p', { role: 'alert' }, l('stale')))
  }

  function Mode({ name, selected, disabled, proposal, creating, onChange }) {
    const hint = creating && selected === 'auto' ? l('autoSummary') : name && l(selected + 'Hint', { name })
    return h(React.Fragment, null,
      h('label', null, l(proposal ? 'whenApproved' : 'mode'),
        h('select', { 'data-memory': 'skill-mode', value: selected, disabled, onChange: e => onChange(e.target.value) },
          ['auto', 'manual', 'off'].map(key => h('option', { key, value: key }, l(key))))),
      hint && h('small', null, hint))
  }

  function Create({ location, data, render, close, tab, draft, update, action }) {
    const { busy, run, error } = action
    const { scope, cwd, name: slug, description, body, mode } = draft
    const edit = { description, body }
    const imported = tab !== 'create'
    const name = 'cobot-learned-' + slug.trim().replace(/^cobot-learned-/, '')
    const valid = name.length <= 64 && /^cobot-learned-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)
    const duplicate = data.items.some(item => item.name === name)
    const stale = scope !== data.scope || cwd !== data.cwd
    const locked = busy || data.readOnly || stale
    const oversized = imported && tooLarge(name, edit)
    const disabled = locked || !valid || duplicate || !!oversized || !edit.description.trim() || !edit.body.trim()
    async function save() {
      if (!disabled && await run('skills', { ...location, scope, ...(scope === null && { cwd }),
        op: imported ? 'install' : 'create', name, ...edit, mode }))
        close(l(imported ? 'installedDone' : 'approveDone'))
    }
    return h('div', { className: 'mb-skill-detail' },
      imported && h('h3', null, l('reviewInstall')),
      imported && h('small', null, l('reviewHint')),
      stale && h('p', { role: 'alert' }, t('error.project_unavailable')),
      h(Editor, { edit, write: update, locked, render, imported },
        h('label', null, l('name'),
          h('input', { 'data-memory': 'skill-name', value: slug, maxLength: 64, placeholder: 'release-check',
            readOnly: locked, onChange: e => update({ name: e.target.value }) }),
          h('small', { role: duplicate || (slug && !valid) ? 'alert' : undefined },
            l(duplicate ? 'duplicate' : 'nameHint')))),
      oversized && h('p', { role: 'alert' }, l('tooLong')),
      h('div', { className: 'mb-skill-policy' },
        h(Mode, { creating: true, name: valid && name, selected: mode, disabled: locked, onChange: mode => update({ mode }) })),
      h('div', { className: 'mb-tools mb-skill-actions' },
        button('cancel', () => close(), { disabled: busy }, t('cancel')),
        button('save', save, { className: 'mb-solid', disabled }, imported ? l('confirmInstall') : t('save'))),
      h(Problem, { error }))
  }

  function History({ item, render, confirm, disabled }) {
    const [selected, choose] = useState(0)
    const index = Math.min(selected, item.history.length - 1)
    return h('details', { className: 'mb-skill-history' },
      h('summary', null, t('history'), ' · ', item.history.length),
      h('div', { className: 'mb-line' },
        h('select', { 'aria-label': t('history'), 'data-memory': 'skill-history', value: index,
          disabled, onChange: e => choose(Number(e.target.value)) },
          item.history.map(({ time }, i) => h('option', { key: i, value: i }, date(time)))),
        button('restore', () => confirm('restore', index), { disabled }, l('restore'))),
      h(Revision, { revision: item.history[index], render, origin: item.origin }))
  }

  function Confirmation({ op, item, cancel, submit, busy, disabled }) {
    const hint = item.linked ? 'unlinkHint' : op === 'dismiss' && item.draft?.external ? 'externalDismiss' : op + 'Hint'
    return h('div', { className: 'mb-confirm' },
      h('p', { role: 'status' }, l(hint, { name: item.name.replace(/^cobot-learned-/, '') })),
      h('div', { className: 'mb-tools' },
        button('cancel', cancel, { disabled: busy }, t('cancel')),
        button('confirm', submit, { disabled, className: op === 'restore' ? 'mb-solid' : 'mb-danger' }, l(item.linked ? 'unlink' : op))))
  }

  function Skill({ item, proposal, expectedVersion, location, data, render, close }) {
    const { name, draft, active, version } = item
    const revision = proposal ? draft : active
    const target = { ...location, scope: data.scope, name, version }
    const { busy, run, error } = useAction('skills')
    const [opened] = useState(version)
    const [edit, write] = useState()
    const [personal, share] = useState(false)
    const [mode, select] = useState()
    const [request, ask] = useState()
    const stale = edit ? edit.version !== version : proposal && opened !== version
    const pending = request?.version === version && request
    const disabled = busy || data.readOnly
    const locked = disabled || !!pending || !!stale
    const selected = mode ?? item.mode
    const changed = edit && (edit.body !== revision.body || edit.description !== revision.description)
    const oversized = edit && item.origin === 'installed' && tooLarge(name, edit)
    const invalid = edit && (oversized || !edit.body.trim() || !edit.description.trim())
    const promote = proposal && item.canPromote
    // A CoBot reminder points to a specific draft. Preserve any edits already
    // in progress if a later refresh replaces it.
    if (!edit && expectedVersion != null && expectedVersion !== version)
      return h('div', null, back(close), h('p', { role: 'alert' }, l('reopen')))
    async function submit(op, fields) {
      if (await run('skills', { ...target, op, ...fields }) && op !== 'mode')
        close(l(item.linked ? 'unlinkDone' : op + 'Done'), fields.personal)
    }
    function approve() {
      return submit('approve', {
        ...(edit && { description: edit.description, body: edit.body }),
        ...(proposal && { mode: selected }), ...(promote && personal && { personal: true }),
      })
    }
    const confirm = (op, index) => ask({ op, index, version })
    return h('article', { className: 'mb-skill-detail' },
      h('div', { className: 'mb-line' }, back(close, busy || !!edit),
        h('span', { className: 'mb-skill-tag' }, l(status(item, proposal)))),
      h('h3', null, name),
      proposal ? h('small', null, l(draft.external ? 'external' : draft.automatic ? 'automatic' : 'requested')) :
        h('small', null, l('uses', { count: item.uses }),
          item.lastUsed != null && ' · ' + l('lastUsed', { date: date(item.lastUsed) })),
      proposal && active && h('details', { className: 'mb-skill-before' },
        h('summary', null, l('current')), h(Revision, { revision: active, render, origin: item.origin })),
      !proposal && draft && h('small', null, l('reviewUpdate')),
      item.linked && h('small', { role: item.unavailable ? 'alert' : undefined }, l(item.unavailable ? 'missingHint' : 'linkedHint')),
      item.sourcePath && h('small', { className: 'mb-skill-source', dir: 'auto' }, item.sourcePath),
      edit ? h(Editor, { edit, write, locked, render, stale, imported: item.origin === 'installed' }) :
        revision && h(Revision, { revision, render, origin: item.linked ? 'linked' : item.origin }),
      oversized && h('p', { role: 'alert' }, l('tooLong')),
      !edit && stale && h('p', { role: 'alert' }, l('reopen')),
      !item.unavailable && h('div', { className: 'mb-skill-policy' },
        h(Mode, { name, selected, proposal, disabled: locked || (!proposal && !!edit),
          onChange: mode => proposal ? select(mode) : submit('mode', { mode }) }),
        promote && h('label', null,
          h('input', { type: 'checkbox', 'data-memory': 'skill-personal', checked: personal,
            disabled: locked, onChange: e => share(e.target.checked) }), l('promote')),
        promote && personal && h('small', null, l('promoteHint'))),
      h('div', { className: edit ? 'mb-tools mb-skill-actions' : 'mb-tools' },
        edit && button('cancel', () => write(null), { disabled: busy }, t('cancel')),
        !edit && button(proposal ? 'dismiss' : 'remove', () => confirm(proposal ? 'dismiss' : 'remove'),
          { className: proposal ? 'mb-quiet' : 'mb-danger', disabled: locked }, l(item.linked ? 'unlink' : proposal ? 'dismiss' : 'remove')),
        !proposal && !edit && active && button('export', () => run(download, target), { disabled: busy }, l('export')),
        !item.linked && !edit && (proposal || !draft) && button('edit', () => {
          write({ description: revision.description, body: revision.body, version })
        }, { disabled: locked }, icon('edit'), t('edit')),
        (proposal || edit) && button('approve', approve, {
          className: 'mb-solid', disabled: locked || !!invalid || (!proposal && !changed),
        }, proposal ? l(active || draft.external ? 'approveUpdate' : 'approve') : t('save'))),
      !proposal && !edit && item.history.length > 0 && h(History, { item, render, confirm, disabled: locked }),
      pending && h(Confirmation, { op: pending.op, item, busy, disabled, cancel: () => ask(null),
        submit: () => submit(pending.op, { index: pending.index }) }),
      h(Problem, { error }))
  }

  // Import only the two text fields and the Markdown body. Scripts and other
  // package resources are never installed or run by this importer.
  function parseFile(text) {
    const source = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
    const header = /^---[ \t]*\n([\s\S]*?)\n---[ \t]*\n/.exec(source)
    if (!header || source.includes('\0')) throw Error('format')
    const lines = header[1].split('\n')
    function field(key) {
      const matches = lines.filter(line => line.startsWith(key + ':'))
      if (matches.length !== 1) throw Error('format')
      let value = matches[0].slice(key.length + 1).trim()
      if (/^[>|][+-]?$/.test(value)) {
        const start = lines.indexOf(matches[0]) + 1
        const values = []
        for (const line of lines.slice(start)) {
          if (/^\S/.test(line)) break
          if (line.trim()) values.push(line.trim())
        }
        value = values.join(' ')
      } else if (value.startsWith('"')) value = JSON.parse(value)
      else if (value.startsWith("'") && value.endsWith("'")) value = value.slice(1, -1).replaceAll("''", "'")
      if (typeof value !== 'string' || !value.trim() || /[\0-\x1f\x7f]/.test(value)) throw Error('format')
      return value.trim()
    }
    const name = field('name').replace(/^cobot-learned-/, '')
    const description = field('description')
    const body = source.slice(header[0].length).trim()
    if (!name || !body) throw Error('format')
    if (name.length > 64 || description.length > 1024 || body.length > 32000) throw Error('tooLong')
    return { name, description, body }
  }

  async function githubFile(link) {
    let url
    try { url = new URL(link.trim()) } catch { throw Error('badLink') }
    const path = url.pathname.split('/').slice(1)
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.search ||
      !path.every(part => /^[\w.-]+$/.test(part))) throw Error('badLink')
    if (url.hostname === 'github.com' && path[2] === 'blob') path.splice(2, 1)
    else if (url.hostname !== 'raw.githubusercontent.com') throw Error('badLink')
    if (path.length < 4 || path.at(-1) !== 'SKILL.md') throw Error('badLink')
    const response = await fetch('https://raw.githubusercontent.com/' + path.join('/'), {
      credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(15000),
    })
    if (!response.ok || !response.body) throw Error('fetchFailed')
    const reader = response.body.getReader()
    const parts = []
    let size = 0
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.length
      if (size > 65536) {
        await reader.cancel()
        throw Error('tooLong')
      }
      parts.push(value)
    }
    return new Blob(parts).text()
  }

  const sourceLabel = source => l('source.' + source)
  function LocalPreview({ request, id }) {
    const { data, error } = useView('skills', { ...request, preview: id })
    if (error) return h('small', { role: 'alert' }, l('localChanged'))
    return data ? h('pre', { dir: 'auto' }, data.body) : h('small', { role: 'status' }, t('loading'))
  }

  function LocalSkills({ data, location, close, action }) {
    const [revision, rescan] = useState(0)
    const [query, search] = useState('')
    const [source, filter] = useState('all')
    const [picked, select] = useState([])
    const [expanded, expand] = useState()
    const target = { ...location, scope: data.scope, ...(data.scope === null && { cwd: data.cwd }) }
    const request = { ...target, op: 'scanLocal', revision }
    const { data: scan, error } = useView('skills', request)
    const { busy, run } = action
    const rows = scan?.items ?? []
    const existing = new Map(data.items.map(item => [item.name, item]))
    const sources = new Set()
    const names = new Set()
    const duplicate = new Set()
    const term = query.trim().toLowerCase()
    const choices = rows.map(item => {
      const origins = [item, ...(item.aliases ?? [])]
      const labels = [...new Set(origins.map(o => o.source))]
      labels.forEach(id => sources.add(id))
      const found = existing.get('cobot-learned-' + item.name)
      if (names.has(item.name)) duplicate.add(item.name)
      names.add(item.name)
      const blocked = found ? found.linked ? 'alreadyLinked' : found.active ? 'installed' : 'hasDraft' : item.issue && 'invalidFile'
      return { item, origins, labels, blocked }
    })
    const selected = choices.filter(({ item, blocked }) => !blocked && picked.includes(item.id))
    const taken = new Set(selected.map(({ item }) => item.name))
    const visible = choices.filter(({ item, labels }) => (source === 'all' || labels.includes(source)) &&
      [item.name, item.description].some(text => text.toLowerCase().includes(term)))
    async function add() {
      if (!selected.length || busy || data.readOnly) return
      const ids = selected.map(({ item }) => item.id)
      let result
      if (await run(async () => { result = await call('skills', { ...target, op: 'installLocal', ids }) })) {
        const count = result.added
        close(result.failed.length ? l('localFailed', { count, names: result.failed.join(', ') }) : l('localDone', { count }))
      }
    }
    function row({ item, labels, origins, blocked }) {
      const { name, id, description, issue, linked } = item
      const checked = !blocked && picked.includes(id)
      const conflict = !checked && taken.has(name)
      const open = expanded === id
      return h('div', { key: id, 'data-memory': 'skill-local-row', 'data-skill': name,
        className: 'mb-local-skill', 'data-selected': checked },
        h('input', { type: 'checkbox', 'aria-label': name, checked, disabled: !!blocked || busy || conflict || data.readOnly,
          onChange: e => select(e.target.checked ? [...picked, id] : picked.filter(key => key !== id)) }),
        h('details', { open },
          h('summary', { onClick: e => { e.preventDefault(); expand(open ? undefined : id) } },
            h('span', { className: 'mb-local-title' },
              h('strong', { dir: 'auto' }, name),
              blocked && h('span', { className: 'mb-skill-tag' }, l(blocked)),
              !blocked && duplicate.has(name) && h('span', { className: 'mb-skill-tag' }, l('sameName')),
              !blocked && !linked && h('span', { className: 'mb-skill-tag' }, l('textOnly')),
              h('small', null, labels.map(sourceLabel).join(' · '))),
            h('small', { className: 'mb-local-description', dir: 'auto' }, description || item.path),
            icon('next', 15)),
          open && h('div', { className: 'mb-local-preview' },
            origins.map(o => h('code', { key: o.path }, o.path)),
            issue && h('small', null, l(issue === 'name' ? 'nameHint' : issue)),
            !issue && h('small', null, l(linked ? 'resourceHint' : 'installHint')),
            !issue && h(LocalPreview, { request, id }))))
    }
    return h(React.Fragment, null,
      h('div', { className: 'mb-line mb-skill-search' },
        h('label', null, icon('search', 17),
          h('input', { type: 'search', 'data-memory': 'skill-local-search', 'aria-label': l('search'),
            placeholder: l('search'), value: query, onChange: e => search(e.target.value) })),
        h('select', { value: source, 'aria-label': l('category'), 'data-memory': 'skill-local-source',
          onChange: e => filter(e.target.value) },
          ['all', ...sources].map(id => h('option', { key: id, value: id }, sourceLabel(id)))),
        button('rescan', () => { expand(null); filter('all'); rescan(revision + 1) },
          { disabled: busy || (!scan && !error) }, icon('history'), l('rescan'))),
      h('small', { className: 'mb-local-hint' }, l(data.scope === 'global' ? 'localPersonal' : 'localProject')),
      scan?.truncated && h('small', { role: 'status' }, l('scanPartial')),
      error ? h(Problem, { error }) : !scan ? h('p', { role: 'status' }, l('scanning')) :
        !visible.length ? h('p', { className: 'mb-skill-empty' }, l(rows.length ? 'noMatch' : 'noLocal')) :
        h('div', { className: 'mb-local-list' }, visible.map(row)),
      h(Problem, { error: action.error }),
      h('div', { className: 'mb-tools mb-skill-actions' },
        scan && h('small', { role: 'status' }, l('found', { count: visible.length })),
        button('cancel', () => close(), { disabled: busy }, t('cancel')),
        button('add-local', add, { className: 'mb-solid', disabled: !selected.length || busy || data.readOnly },
          selected.length ? l('addCount', { count: selected.length }) : l('install'))))
  }

  function Install(props) {
    const { tab, change, local, canLink, action } = props
    const { scope, cwd } = props.data
    // Keep each source's edits within this add session and the original destination.
    const [drafts, setDrafts] = useState({})
    const draft = drafts[tab] ?? { scope, cwd, name: '', description: '', body: '', mode: 'auto' }
    const update = fields => setDrafts({ ...drafts, [tab]: { ...draft, ...fields } })
    const [link, type] = useState('')
    const [folder, review] = useState()
    const [error, fail] = useState()
    const [busy, lock] = useState(false)
    const disabled = busy || action.busy || props.data.readOnly
    const target = { ...props.location, scope, ...(scope === null && { cwd }) }
    async function pickFolder() {
      if (disabled) return
      fail(null)
      await action.run(async () => {
        const value = await call('skills', { ...target, op: 'pickFolder' })
        if (value?.issue) fail(value.issue === 'name' ? 'nameHint' : value.issue)
        else if (value) review(value)
      })
    }
    async function linkFolder() {
      if (disabled || !folder) return
      await action.run(async () => {
        const result = await call('skills', { ...target, op: 'linkFolder', token: folder.token })
        if (result.added) props.close(l('localDone', { count: 1 }))
        else fail('localChanged')
      })
    }
    async function load(get) {
      if (disabled) return
      lock(true)
      fail(null)
      try { update(parseFile(await get())) } catch (e) {
        fail(['badLink', 'tooLong', 'missingFile', 'fetchFailed'].includes(e.message) ? e.message :
          e.name === 'TypeError' || e.name === 'TimeoutError' ? 'fetchFailed' : 'format')
      } finally { lock(false) }
    }
    function browse(directory) {
      if (directory && canLink) return button('directory', pickFolder,
        { disabled, className: 'mb-skill-picker' }, icon('workspace', 18), l('linkFolder'))
      const name = directory ? 'directory' : 'file'
      return h('label', { className: 'mb-skill-picker' }, icon(directory ? 'workspace' : 'file', 18), l(name),
        h('input', { type: 'file', 'data-memory': 'skill-' + name, disabled,
          ...(directory ? { webkitdirectory: '' } : { accept: '.md,text/markdown' }),
          onChange: e => {
            const files = Array.from(e.target.files)
            e.target.value = ''
            if (!files.length) return
            return load(() => {
              const file = directory ? files.find(f => /^[^/]+\/SKILL\.md$/i.test(f.webkitRelativePath)) : files[0]
              if (!file) throw Error('missingFile')
              if (file.size > 65536) throw Error('tooLong')
              return file.text()
            })
          } }))
    }
    const duplicate = folder && props.data.items.some(item => item.name === 'cobot-learned-' + folder.name)
    const tabs = [...(local ? ['local'] : []), 'file', 'github', 'create']
    return h('article', { className: 'mb-skill-install' },
      h('div', { className: 'mb-skill-tabs', role: 'group', 'aria-label': l('install') },
        tabs.map(id => button('tab-' + id, () => { fail(null); change(id) },
          { key: id, 'aria-pressed': tab === id, disabled: busy || action.busy }, l('tab.' + id)))),
      tab === 'create' || drafts[tab] ? h(Create, { ...props, key: tab, draft, update }) :
      tab === 'local' && local ? h(LocalSkills, props) :
      tab === 'file' && canLink && folder ? h('div', { className: 'mb-skill-detail' },
        h('h3', null, folder.name),
        h('small', null, folder.path, ' · ', l('resourceHint')),
        h(Revision, { revision: folder, render: props.render }),
        (duplicate || error) && h('p', { role: 'alert' }, l(duplicate ? 'duplicate' : error)),
        h(Problem, { error: action.error }),
        h('div', { className: 'mb-tools mb-skill-actions' },
          button('cancel', () => { review(null); fail(null) }, { disabled }, t('cancel')),
          button('link', linkFolder, { className: 'mb-solid', disabled: disabled || duplicate }, l('confirmLink')))) :
      h(React.Fragment, null,
        h('small', null, l(tab === 'file' && canLink ? 'fileHint' : 'installHint')),
        tab === 'file' ? h('div', { className: 'mb-skill-pickers' }, browse(false), browse(true)) :
          h('label', null, l('github'),
            h('input', { type: 'url', 'data-memory': 'skill-url', value: link, disabled,
              placeholder: 'https://github.com/owner/repo/blob/main/SKILL.md', onChange: e => type(e.target.value) })),
        busy && h('small', { role: 'status' }, t('loading')),
        error && h('p', { role: 'alert' }, l(error)),
        h(Problem, { error: action.error }),
        h('div', { className: 'mb-tools mb-skill-actions' },
          button('cancel', () => props.close(), { disabled: busy || action.busy }, t('cancel')),
          tab === 'github' && button('fetch', () => load(() => githubFile(link)),
            { className: 'mb-solid', disabled: disabled || !link.trim() }, l('load')))))
  }

  function Catalog({ rows, names, choose, query, search, filter, select, scope, locked, notify }) {
    const [removal, ask] = useState()
    const { busy, error, run } = useAction('skills')
    const cancel = () => ask(null)
    async function remove() {
      if (locked || busy || !removal) return
      const { linked, ...request } = removal
      if (await run('skills', request)) {
        cancel()
        notify(l(linked ? 'unlinkDone' : 'removeDone'))
      }
    }
    const term = query.trim().toLowerCase()
    const matches = (...values) => values.some(value => value?.toLowerCase().includes(term))
    const builtins = names.filter(name => matches(name, l(name), l(name + 'Hint')))
    const saved = rows.filter(({ item, label }) => (item.active || item.unavailable) && matches(item.name, item.active?.description, label))
    const drafts = rows.filter(({ item, label }) => item.draft && matches(item.name, item.draft.description, label))
    const tabs = [
      ['all', saved.length + builtins.length], ['builtin', builtins.length],
      ['installed', saved.filter(r => r.item.origin !== 'learned').length],
      ['learned', saved.filter(r => r.item.origin === 'learned').length],
    ]
    const showBuiltins = filter === 'all' || filter === 'builtin'
    const visible = saved.filter(({ item }) =>
      filter === 'all' || filter === (item.origin === 'learned' ? 'learned' : 'installed'))
    function group(items, proposal) {
      if (!items.length) return null
      return h('section', { className: 'mb-skill-group' },
        h('h3', null, l(proposal ? 'pending' : 'saved', { count: items.length })),
        items.map(({ item, label, target, scope }) => {
          const { name, version } = item
          const title = name.replace(/^cobot-learned-/, '')
          const action = l(item.linked ? 'unlink' : 'remove')
          const canDelete = !proposal && !locked
          const pending = canDelete && removal && removal.scope === scope && removal.name === name && removal.version === version
          function request() {
            ask({ ...target, scope, name, version, op: 'remove', ...(item.linked && { linked: true }) })
          }
          return h('div', { key: scope + '/' + name, className: 'mb-skill-row' },
            h('div', { className: 'mb-skill-line' },
              button(proposal ? 'proposal' : 'open', () => choose({ name, proposal, location: target, scope,
                ...(proposal && { version }), ...(item.linked && { linked: true }) }),
                { className: 'mb-skill-entry', 'data-skill': name, disabled: busy },
                h('span', { className: 'mb-skill-icon' }, icon(proposal ? 'note' : 'skills', 18)),
                h('span', { className: 'mb-skill-label' }, h('strong', { title: name }, title),
                  h('small', null, label, ' · ', item.unavailable ? l('missingHint') : (proposal ? item.draft : item.active).description)),
                !proposal && h('span', { className: 'mb-skill-origin' }, l(item.linked ? 'linked' : item.origin || 'created')),
                h('span', { className: 'mb-skill-tag', 'data-pending': proposal }, l(status(item, proposal))),
                !canDelete && icon('next', 15)),
              canDelete && button('delete', pending ? cancel : request, { className: 'mb-skill-delete', disabled: busy,
                'data-skill': name, 'aria-expanded': !!pending, title: action,
                'aria-label': action + ' · ' + title + ' · ' + label }, icon('trash', 16))),
            pending && h(Confirmation, { op: 'remove', item, busy, disabled: busy, cancel, submit: remove }),
            pending && h(Problem, { error }))
        }))
    }
    return h(React.Fragment, null,
      (rows.length > 0 || filter !== 'all') && h('div', { className: 'mb-skill-tabs', role: 'group', 'aria-label': l('category') },
        tabs.map(([id, count]) => button('filter-' + id, () => { cancel(); select(id) },
          { key: id, 'aria-pressed': filter === id }, l(id), h('span', null, count)))),
      h('div', { className: 'mb-line mb-skill-search' },
        h('label', null, icon('search', 17),
          h('input', { type: 'search', 'data-memory': 'skill-search', 'aria-label': l('search'),
            placeholder: l('search'), value: query, onChange: e => { cancel(); search(e.target.value) } })), scope),
      filter === 'all' && group(drafts, true),
      group(visible, false),
      showBuiltins && builtins.length > 0 && h(Bundled, { names: builtins }),
      !visible.length && !(showBuiltins && builtins.length) && !(filter === 'all' && drafts.length) &&
        h('div', { className: 'mb-skill-empty' }, h('p', null, l(term ? 'noMatch' : 'empty')),
          !term && h('small', null, l('example'))))
  }

  return function Skills({ active, settings, session, initial, render, counts, onSettings }) {
    const { workspaces, currentWorkspace, sessionProject, enabled, skillsEnabled, bundledSkills = [] } = settings
    const { busy, run, error: failed } = useAction()
    const installation = useAction('skills')
    const current = initial?.sessionId || (sessionProject && session?.id)
    const pending = new Map(skillsEnabled ? counts?.rows.map(row => [row.workspaceId, row.count]) : [])
    const titles = new Set(), duplicates = new Set()
    for (const { title } of workspaces) {
      if (titles.has(title)) duplicates.add(title)
      titles.add(title)
    }
    const scopes = [
      { label: l('personal'), target: { scope: 'global' }, count: pending.get(undefined) },
      ...(current ? [{ label: t('current'), target: { sessionId: current } }] : []),
      ...workspaces.map(w => ({ label: (w.title && !duplicates.has(w.title) ? w.title : w.path) +
        (w.id === currentWorkspace ? ' · ' + t('current') : ''),
        target: { workspaceId: w.id, path: w.path }, count: pending.get(w.id) })),
    ]
    const [selected, move] = useState(null)
    const [chosen, choose] = useState(() => initial && {
      name: initial.entry, scope: initial.scopeId, proposal: initial.proposal, version: initial.version,
      location: initial.workspaceId ? { workspaceId: initial.workspaceId, path: initial.workspacePath } :
        scopes[initial.sessionId ? 1 : 0].target,
    })
    const [message, notify] = useState()
    const [filter, select] = useState('all')
    const [query, search] = useState('')
    const location = chosen?.location || selected
    const index = location ? scopes.findIndex(s => JSON.stringify(s.target) === JSON.stringify(location)) : -2
    const { data, error } = useView(enabled && index !== -1 ? 'skills' : null,
      location ? { ...location, op: 'list', ...(chosen?.linked && { detail: chosen.name }) } :
        { op: 'catalog' }, active ? 15000 : 0)
    const locked = busy || settings.readOnly || !enabled || index === -1 || !data ||
      !!(location && (!data.enabled || data.readOnly))
    function close(message, personal) {
      if (personal) move(scopes[0].target)
      if (message) { select('all'); search('') }
      choose(null)
      notify(message)
    }
    const local = !!settings.localSkillScan
    const scanning = local && chosen?.tab === 'local'
    function start() {
      if (!locked) choose({ tab: local ? 'local' : 'file', location: selected || scopes[0].target })
    }
    const settingsLink = tab => button('settings', () => onSettings(tab), {}, icon('settings'), t('prefs.goMemory'))
    const scope = enabled && (!chosen || scanning) && h('select', { 'data-memory': 'skill-scope', 'aria-label': l('scope'),
      title: location?.path, value: index, disabled: installation.busy, onChange: e => {
        const next = scopes[Number(e.target.value)]?.target || null
        move(next)
        if (scanning) choose({ ...chosen, location: next })
        else close()
      } },
      !chosen && h('option', { value: -2 }, l('allScopes')),
      index === -1 && h('option', { value: -1, disabled: true }, t('prefs.unavailable')),
      scopes.map(({ label, target, count }, i) => h('option', { key: i, value: i, title: target.path },
        label, count > 0 && ' · ' + l('pending', { count }))))
    function detail() {
      if (index === -1 || error) return h('div', null, back(close),
        index === -1 ? h('p', { role: 'alert' }, t('error.project_unavailable')) : h(Problem, { error }))
      if (!data) return h('small', { role: 'status' }, t('loading'))
      if (!data.enabled) return h('div', { className: 'mb-line' }, back(close), t('memoryOff'), settingsLink('workspaces'))
      if (chosen.tab) return scanning && !active ? null : h(Install, {
        key: index, tab: chosen.tab === 'local' && !local ? 'file' : chosen.tab,
        change: tab => choose({ ...chosen, tab }), local, canLink: local && settings.localSkillFolder,
        location, data, render, close, action: installation,
      })
      const item = (!chosen.scope || chosen.scope === data.scope) && data.items.find(item => item.name === chosen.name)
      const proposal = chosen.proposal ?? !!item?.draft
      if (!(proposal ? item?.draft : item?.active || item?.unavailable))
        return h('div', null, back(close), h('p', { role: 'alert' }, l('missing')))
      return h(Skill, { key: data.scope + '/' + item.name, item, proposal, expectedVersion: chosen.version,
        location, data, render, close })
    }
    // The overview contains only names and descriptions. Re-open the original
    // workspace and version before showing any instructions or review actions.
    const rows = !enabled || chosen || !data || (location && !data.enabled) || index === -1 ? [] :
      location ? data.items.map(item => ({ item, ...scopes[index], scope: data.scope })) :
        data.rows.flatMap(row => {
          const entry = row.workspaceId ? scopes.find(s => s.target.workspaceId === row.workspaceId &&
            s.target.path === row.workspacePath) : scopes[0]
          return entry ? row.items.map(item => ({ item, ...entry, scope: row.scope })) : []
        })
    const editing = chosen && enabled
    const title = l(editing && chosen.tab ? 'install' : 'library')
    return h('section', { className: 'mb-skills', hidden: !active, 'aria-label': title },
      h('div', { className: 'mb-skills-body' },
        h('div', { className: 'mb-line' }, h('h2', null, title),
          !editing ? button('install', start, { className: 'mb-solid', disabled: locked }, icon('plus'), l('install')) :
            scanning ? scope : scopes[index] && h('span', { className: 'mb-skill-scope', title: location.path },
              icon(index === 0 ? 'personal' : 'workspace'), h('span', { dir: 'auto' }, scopes[index].label))),
        editing ? detail() : h(React.Fragment, null,
          h('div', { className: 'mb-skill-learning' },
            h(Toggle, { name: 'skillsEnabled', checked: skillsEnabled, disabled: busy || settings.readOnly || !enabled,
              hint: l(enabled ? 'enabledHint' : 'memoryOff'),
              onChange: value => {
                notify(null)
                run('configure', { setting: 'skillsEnabled', value })
              } }),
            !enabled && settingsLink('models'), h(Problem, { error: failed })),
          enabled && (index === -1 ? h('p', { role: 'alert' }, t('error.project_unavailable')) :
            error ? h(Problem, { error }) : !data ? h('small', { role: 'status' }, t('loading')) :
            location && !data.enabled ? h('div', { className: 'mb-line' }, t('memoryOff'), settingsLink('workspaces')) :
            location && !data.available && h('p', { className: 'mb-skill-notice', role: 'status' }, l('unavailable'))),
          (settings.readOnly || data?.readOnly) && h('small', null, t('error.read_only')),
          message && h('p', { role: 'status', className: 'mb-skill-notice' }, message),
          h(Catalog, { key: index, rows, names: bundledSkills, query, search, filter, select, scope, locked, notify,
            choose: next => { notify(null); choose(next) } }))))
  }
}
