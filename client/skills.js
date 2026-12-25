// Keep proposals separate from approved revisions. The server resolves the
// workspace and checks the item version again before every change.
export function createSkills({ React, h, t, date, Problem, useView, useAction, call, icon, Source, Text }) {
  const { useState } = React
  const l = (key, args) => t('skills.' + key, args)
  const button = (name, onClick, props, ...children) =>
    h('button', { type: 'button', 'data-memory': 'skill-' + name, onClick, ...props }, ...children)
  const back = (close, disabled) => button('back', () => close(), { className: 'mb-quiet', disabled }, icon('back'), t('back'))
  const status = (item, proposal) => proposal ? item.active || item.draft.external ? 'update' : 'new' : item.mode

  // Revalidate access and version at export time. Exclude chat references,
  // history and usage from the portable file.
  async function download(target) {
    const data = await call('skills', { ...target, op: 'list' })
    const skill = data.items.find(item => item.name === target.name && item.version === target.version)
    if (!data.enabled || data.scope !== target.scope || !skill?.active)
      throw Object.assign(new Error(), { code: 'conflict' })
    const { name, description, body } = skill.active
    const text = '---\nname: ' + name + '\ndescription: ' + JSON.stringify(description) + '\n---\n\n' + body.trim() + '\n'
    const link = document.createElement('a')
    link.href = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }))
    link.download = 'SKILL.md'
    link.click()
    setTimeout(() => URL.revokeObjectURL(link.href), 1000)
  }

  function Revision({ revision, render }) {
    const { description, body, sources, time } = revision
    return h('div', { className: 'mb-skill-revision' },
      h('p', null, description),
      h(Text, { body, render }),
      !sources ? null : !sources.length ? h('small', null, l('createdByYou'), ' · ', date(time)) :
      h('details', null, h('summary', null, l('sources', { count: sources.length }), ' · ', date(time)),
        sources.map(({ time, start, end, sessionId, cobot }, i) =>
          h('div', { key: i, className: 'mb-line' },
            h('small', null, date(time), ' · ', l('events', { start, end })),
            h(Source, { sessionId, isCoBot: cobot })))))
  }

  function Editor({ edit, write, locked, busy, cancel, revision, render, stale, children }) {
    const [preview, show] = useState(false)
    const field = (id, limit) => h('label', null, l(id),
      h(id === 'body' ? 'textarea' : 'input', { 'data-memory': 'skill-' + id, value: edit[id],
        maxLength: limit, readOnly: locked, dir: 'auto', onChange: e => write({ ...edit, [id]: e.target.value }) }),
      h('small', null, edit[id].length + ' / ' + limit))
    return h('div', { 'data-memory': 'skill-editor', className: 'mb-skill-editor' },
      h('div', { className: 'mb-line' },
        button('preview', () => show(!preview), { 'aria-pressed': preview }, preview ? t('edit') : l('preview')),
        button('cancel', cancel, { disabled: busy }, t('cancel'))),
      children,
      preview ? h(Revision, { revision: { ...revision, ...edit }, render }) :
        h(React.Fragment, null, field('description', 512), field('body', 8000)),
      stale && h('p', { role: 'alert' }, l('stale')))
  }

  function Mode({ name, selected, disabled, proposal, onChange }) {
    return h(React.Fragment, null,
      h('label', null, l(proposal ? 'whenApproved' : 'mode'),
        h('select', { 'data-memory': 'skill-mode', value: selected, disabled, onChange: e => onChange(e.target.value) },
          ['auto', 'manual', 'off'].map(key => h('option', { key, value: key }, l(key))))),
      name && h('small', null, l(selected + 'Hint', { name })))
  }

  function Create({ location, data, render, close }) {
    const { busy, run, error } = useAction('skills')
    const [slug, setSlug] = useState('')
    const [edit, write] = useState({ description: '', body: '' })
    const [mode, select] = useState('auto')
    const name = 'cobot-learned-' + slug.trim().replace(/^cobot-learned-/, '')
    const valid = name.length <= 64 && /^cobot-learned-[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name)
    const duplicate = data.items.some(item => item.name === name)
    const locked = busy || data.readOnly
    const disabled = locked || !valid || duplicate || !edit.description.trim() || !edit.body.trim()
    async function save() {
      if (!disabled && await run('skills', { ...location, scope: data.scope, op: 'create', name, ...edit, mode }))
        close(l('approveDone'))
    }
    return h('article', { className: 'mb-skill-detail' },
      h('h3', null, l('create')),
      h(Editor, { edit, write, locked, busy, cancel: () => close(), render },
        h('label', null, l('name'),
          h('input', { 'data-memory': 'skill-name', value: slug, maxLength: 64, placeholder: 'release-check',
            readOnly: locked, onChange: e => setSlug(e.target.value) })),
        h('small', { role: duplicate || (slug && !valid) ? 'alert' : undefined },
          l(duplicate ? 'duplicate' : 'nameHint'))),
      h('div', { className: 'mb-skill-policy' },
        h(Mode, { name: valid && name, selected: mode, disabled: locked, onChange: select })),
      h('div', { className: 'mb-tools' }, button('save', save, { className: 'mb-solid', disabled }, t('save'))),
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
      h(Revision, { revision: item.history[index], render }))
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
    const invalid = edit && (!edit.body.trim() || !edit.description.trim())
    const promote = proposal && item.canPromote
    // A CoBot reminder points to a specific draft. Preserve any edits already
    // in progress if a later refresh replaces it.
    if (!edit && expectedVersion != null && expectedVersion !== version)
      return h('div', null, back(close), h('p', { role: 'alert' }, l('reopen')))
    async function submit(op, fields) {
      if (await run('skills', { ...target, op, ...fields }) && op !== 'mode') close(l(op + 'Done'), fields.personal)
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
        h('summary', null, l('current')), h(Revision, { revision: active, render })),
      !proposal && draft && h('small', null, l('reviewUpdate')),
      edit ? h(Editor, { edit, write, locked, busy, cancel: () => write(null), revision, render, stale }) :
        h(Revision, { revision, render }),
      !edit && stale && h('p', { role: 'alert' }, l('reopen')),
      h('div', { className: 'mb-skill-policy' },
        h(Mode, { name, selected, proposal, disabled: locked || (!proposal && !!edit),
          onChange: mode => proposal ? select(mode) : submit('mode', { mode }) }),
        promote && h('label', null,
          h('input', { type: 'checkbox', 'data-memory': 'skill-personal', checked: personal,
            disabled: locked, onChange: e => share(e.target.checked) }), l('promote')),
        promote && personal && h('small', null, l('promoteHint'))),
      h('div', { className: 'mb-tools' },
        !edit && button(proposal ? 'dismiss' : 'remove', () => confirm(proposal ? 'dismiss' : 'remove'),
          { className: proposal ? 'mb-quiet' : 'mb-danger', disabled: locked }, l(proposal ? 'dismiss' : 'remove')),
        !proposal && !edit && button('export', () => run(download, target), { disabled: busy }, l('export')),
        !edit && (proposal || !draft) && button('edit', () => {
          write({ description: revision.description, body: revision.body, version })
        }, { disabled: locked }, icon('edit'), t('edit')),
        (proposal || edit) && button('approve', approve, {
          className: 'mb-solid', disabled: locked || !!invalid || (!proposal && !changed),
        }, proposal ? l(active || draft.external ? 'approveUpdate' : 'approve') : t('save'))),
      !proposal && !edit && item.history.length > 0 && h(History, { item, render, confirm, disabled: locked }),
      pending && h('div', { className: 'mb-confirm' },
        h('p', { role: 'status' }, l(pending.op === 'dismiss' && draft?.external ? 'externalDismiss' : pending.op + 'Hint')),
        h('div', { className: 'mb-tools' },
          button('cancel', () => ask(null), { disabled: busy }, t('cancel')),
          button('confirm', () => submit(pending.op, { index: pending.index }),
            { disabled, className: pending.op === 'restore' ? 'mb-solid' : 'mb-danger' }, l(pending.op)))),
      h(Problem, { error }))
  }

  function List({ items, choose }) {
    function group(proposal) {
      const rows = items.filter(item => proposal ? item.draft : item.active)
      if (!rows.length) return null
      return h('section', { className: 'mb-skill-group' },
        h('h3', null, l(proposal ? 'pending' : 'learned', { count: rows.length })),
        rows.map(item => button(proposal ? 'proposal' : 'open', () => choose({ name: item.name, proposal }),
          { key: item.name, className: 'mb-skill-entry', 'data-skill': item.name },
          icon(proposal ? 'note' : 'skills', 18),
          h('span', null, h('strong', null, item.name),
            h('small', null, (proposal ? item.draft : item.active).description)),
          h('span', { className: 'mb-skill-tag', 'data-pending': proposal }, l(status(item, proposal))), icon('next', 15))))
    }
    return items.length ? h(React.Fragment, null, group(true), group(false)) :
      h('div', { className: 'mb-empty' }, icon('skills', 32), h('h3', null, l('empty')), h('p', null, l('example')))
  }

  return function Skills({ active, settings, session, initial, render, counts, onSettings }) {
    const { workspaces, currentWorkspace, sessionProject, enabled, skillsEnabled } = settings
    const current = initial?.sessionId || (sessionProject && session?.id)
    const pending = new Map(counts?.rows.map(row => [row.workspaceId, row.count]))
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
    const [location, move] = useState(() => {
      if (initial?.workspaceId) return { workspaceId: initial.workspaceId, path: initial.workspacePath }
      if (initial) return scopes[initial.sessionId ? 1 : 0].target
      return scopes.find(s => s.count)?.target ??
        scopes.find(s => currentWorkspace ? s.target.workspaceId === currentWorkspace : current && s.target.sessionId)?.target ??
        scopes[0].target
    })
    const [chosen, choose] = useState(initial && {
      name: initial.entry, scope: initial.scopeId, proposal: initial.proposal, version: initial.version,
    })
    const [message, notify] = useState()
    const index = scopes.findIndex(s => JSON.stringify(s.target) === JSON.stringify(location))
    const ready = enabled && skillsEnabled
    const { data, error } = useView(ready && index >= 0 ? 'skills' : null, { ...location, op: 'list' }, active ? 15000 : 0)
    function close(message, personal) {
      if (personal) move(scopes[0].target)
      choose(null)
      notify(message)
    }
    const settingsLink = tab => button('settings', () => onSettings(tab), {}, icon('settings'), t('settings'))
    function content() {
      if (!ready) return h('div', { className: 'mb-empty' },
        icon('skills', 32), h('h3', null, l('paused')), h('p', null, l(enabled ? 'enabledHint' : 'memoryOff')),
        settingsLink(enabled ? 'learning' : 'models'))
      if (index < 0 || error) return h('div', null, chosen && back(close),
        index < 0 ? h('p', { role: 'alert' }, t('error.project_unavailable')) : h(Problem, { error }))
      if (!data) return h('small', { role: 'status' }, t('loading'))
      if (!data.enabled) return h('div', { className: 'mb-line' },
        chosen && back(close), t('memoryOff'), settingsLink('workspaces'))
      if (chosen?.create && chosen.scope === data.scope) return h(Create, { location, data, render, close })
      const item = chosen && (!chosen.scope || chosen.scope === data.scope) &&
        data.items.find(item => item.name === chosen.name)
      const proposal = chosen?.proposal ?? !!item?.draft
      if (chosen && !(proposal ? item?.draft : item?.active))
        return h('div', null, back(close), h('p', { role: 'alert' }, l('missing')))
      return h(React.Fragment, null,
        !data.available && h('p', { className: 'mb-skill-notice', role: 'status' }, l('unavailable')),
        data.readOnly && h('small', null, t('error.read_only')),
        item ? h(Skill, { key: data.scope + '/' + item.name, item, proposal, expectedVersion: chosen.version,
          location, data, render, close }) :
          h(React.Fragment, null,
            h('div', { className: 'mb-line' },
              h('p', { className: 'mb-skill-intro' }, l('intro')),
              button('create', () => choose({ create: true, scope: data.scope }),
                { className: 'mb-solid', disabled: data.readOnly }, l('create'))),
            message && h('p', { role: 'status', className: 'mb-skill-notice' }, message),
            h(List, { items: data.items, choose: next => { notify(null); choose({ ...next, scope: data.scope }) } })))
    }
    return h('section', { className: 'mb-skills', hidden: !active, 'aria-label': l('title') },
      h('div', { className: 'mb-skills-body' },
        h('div', { className: 'mb-line' }, h('h2', null, l('title')),
          ready && h('select', { 'data-memory': 'skill-scope', 'aria-label': t('scope'), disabled: !!chosen,
            title: location.path, value: index, onChange: e => { move(scopes[Number(e.target.value)].target); close() } },
            index < 0 && h('option', { value: -1, disabled: true }, t('prefs.unavailable')),
            scopes.map(({ label, target, count }, i) => h('option', { key: i, value: i, title: target.path },
              label, count > 0 && ' · ' + l('pending', { count }))))),
        content()))
  }
}
