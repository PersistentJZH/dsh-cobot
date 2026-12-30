export function createCrewForms({ React, h, t, label, Face, Problem, useView, useAction, request, enter, date, explain, notify,
  openHub, openCoBot, openCrew, tool, icon, portraitIds, RoomMemory, MainWorkspaces }) {
  const { useState, useRef } = React
  const field = (key, control) => h('label', { className: 'mb-crew-field' }, label(key), control)
  const option = (value, text) => h('option', { key: value, value }, text)
  const pick = (value, items, onChange) =>
    h('select', { value, onChange: e => onChange(e.target.value) }, items.map(item => option(item.id, item.name)))

  function Form({ close, onSave, title, disabled, danger, children, conflict }) {
    const { busy, error, run } = useAction()
    async function submit(e) {
      e.preventDefault()
      if (busy || disabled || !onSave) return
      const values = new FormData(e.currentTarget)
      await run(async () => onSave(values))
    }
    return h('form', { className: 'mb-crew-form', onSubmit: submit, 'aria-busy': busy },
      h('div', { className: 'mb-crew-fields' }, h('fieldset', { disabled: busy }, children)),
      error?.code === 'conflict' && conflict ? h('div', { role: 'alert' }, label(conflict)) : h(Problem, { error }),
      h('div', { className: 'mb-crew-submit' },
        h('button', { type: 'button', disabled: busy, onClick: close }, onSave ? t('cancel') : label('close')),
        !!onSave && h('button', { type: 'submit', 'data-memory': 'crew-confirm', disabled: busy || disabled,
          className: danger ? 'mb-crew-danger' : 'mb-solid' }, title || t('save'))))
  }

  function useTagEditor(data, room, group, caption = label('tags')) {
    const limit = group ? 24 : 3
    const id = React.useId()
    const input = useRef(null)
    const composing = useRef(false)
    const [initial] = useState(room?.tags || [])
    const [selected, select] = useState(initial)
    const [draft, write] = useState('')
    const available = new Map()
    for (const item of [...data.bots, ...data.groups]) {
      for (const tag of item.tags || []) if (!available.has(tag.toLowerCase())) available.set(tag.toLowerCase(), tag)
    }
    const clean = value => value.normalize('NFKC').trim().replace(/^[#\s]+/u, '').replace(/\s+/gu, ' ')
    function combined(parts) {
      const values = new Map(selected.map(tag => [tag.toLowerCase(), tag]))
      for (const part of parts) {
        const tag = clean(part)
        const key = tag.toLowerCase()
        if (tag && !values.has(key)) values.set(key, available.get(key) || tag)
      }
      return [...values.values()]
    }
    function problem(tags) {
      if (tags.length > limit || tags.some(tag => [...tag].length > 32)) return label('tagLimit', { count: limit })
      if (tags.some(tag => /[\p{Cc}\p{Cf}\p{Cs}]/u.test(tag))) return t('error.invalid_input')
    }
    // Include the last token on Save without requiring blur or an extra Enter.
    const tags = combined(draft.split(/[,，]/))
    const changed = JSON.stringify(tags) !== JSON.stringify(initial)
    // Older bots can keep their tags when editing the rest of the profile.
    const error = changed && problem(tags)
    const full = selected.length >= limit && !draft
    function update(text) {
      const parts = text.split(/[,，]/)
      const last = parts.pop()
      const next = combined(parts)
      if (parts.length && !problem(next)) {
        select(next)
        write(last)
      } else write(text)
    }
    function keyDown(e) {
      if (e.key !== 'Enter' || composing.current || e.nativeEvent?.isComposing || e.keyCode === 229) return
      e.preventDefault()
      e.stopPropagation()
      if (!error) { select(tags); write('') }
    }
    function chip(tag, remove) {
      return h('button', { type: 'button', key: tag, 'data-memory': remove ? 'crew-tag-remove' : 'crew-tag-add',
        'data-tag': tag, 'aria-label': remove ? label('removeTag', { name: tag }) : undefined,
        onClick: () => {
          if (remove) select(selected.filter(item => item !== tag))
          else { select([...selected, tag]); write('') }
          if (input.current) requestAnimationFrame(() => input.current?.focus())
        } }, !remove && icon('plus', 13), h('span', { dir: 'auto' }, tag), remove && icon('close', 13))
    }
    const query = clean(draft).toLowerCase()
    for (const tag of selected) available.delete(tag.toLowerCase())
    const suggestions = selected.length < limit && !error ? [...available.values()].filter(tag => tag.toLowerCase().includes(query)) : []
    const field = h('div', { className: 'mb-crew-field mb-crew-tag-editor' },
      h('div', { className: 'mb-crew-line' },
        h('label', { htmlFor: id, dir: 'auto' }, caption),
        h('small', { id: id + '-count' }, tags.length + ' / ' + limit)),
      h('div', { className: 'mb-crew-tag-box' }, selected.map(tag => chip(tag, true)),
        h('input', { id, ref: input, name: 'tag', dir: 'auto', autoComplete: 'off', value: draft,
          disabled: full, placeholder: full ? '' : label('tagHint'), 'aria-describedby': id + '-count',
          'aria-invalid': !!error, onKeyDown: keyDown,
          onChange: e => composing.current || e.nativeEvent?.isComposing ? write(e.target.value) : update(e.target.value),
          onCompositionStart: () => { composing.current = true },
          onCompositionEnd: e => { composing.current = false; update(e.target.value) } })),
      error && h('small', { role: 'alert' }, error),
      !changed && tags.length > limit && h('small', null, label('tagLegacy', { count: limit })),
      !!suggestions.length && h('div', { className: 'mb-crew-tag-options' }, suggestions.map(tag => chip(tag, false))))
    return { field, tags, invalid: !!error, changed }
  }

  function Tags({ data, room, close }) {
    const editor = useTagEditor(data, room, !!room.members, room.name)
    async function save() {
      await request('tags', { room: room.id, tags: editor.tags })
      close()
    }
    return h(Form, { close, onSave: save, disabled: !editor.changed || editor.invalid || data.readOnly },
      editor.field)
  }

  function useSelection(items, selected) {
    // Keep explicit changes while following live grants on the other rows.
    const [changes, setChanges] = useState(() => new Map())
    const checked = item => changes.get(item.id) ?? selected(item)
    const ids = [], add = [], remove = []
    for (const item of items) {
      const active = checked(item)
      if (active) ids.push(item.id)
      if (active !== selected(item)) (active ? add : remove).push(item.id)
    }
    // Discard edits that became unavailable or have already been applied
    // in another window. They must not reappear after a later revocation.
    const pending = add.length + remove.length
    React.useEffect(() => {
      if (changes.size > pending) setChanges(new Map([...add, ...remove].map(id => [id, changes.get(id)])))
    }, [changes, pending])
    function checkbox(item, name, disabled) {
      return h('input', { type: 'checkbox', name, value: item.id, checked: checked(item), disabled,
        onChange: e => {
          if (disabled) return
          const next = new Map(changes)
          if (selected(item) === e.target.checked) next.delete(item.id)
          else next.set(item.id, e.target.checked)
          setChanges(next)
        } })
    }
    return { ids, changed: !!pending, changes: { add, remove }, checkbox, reset: () => setChanges(new Map()) }
  }

  function NewBotWorkspaces({ spaces, selection, readOnly }) {
    return h('div', { className: 'mb-crew-field', role: 'group', 'aria-label': label('access') },
      label('access'),
      h('small', null, label(spaces.length ? 'accessHint' : 'accessEmpty')),
      !!spaces.length && h('div', { className: 'mb-crew-grid mb-crew-grants' }, spaces.map(w =>
        h('label', { key: w.id, className: 'mb-crew-check', title: w.path || w.title },
          selection.checkbox(w, 'workspaceIds', readOnly), icon('folder', 16),
          h('span', null, h('span', { dir: 'auto' }, w.title), w.path && h('small', { dir: 'auto' }, w.path))))))
  }

  function SaveChanges({ id, action, payload, cancel, disabled, conflict }) {
    const { busy, error, run } = action
    async function save() {
      if (!busy && !disabled && await run('cobot', { op: 'crew', ...payload })) cancel()
    }
    return h(React.Fragment, null,
      conflict ? h('small', { role: 'alert' }, label('noteChanged')) : h(Problem, { error }),
      h('div', { className: 'mb-access-actions', 'aria-busy': busy },
        h('button', { type: 'button', 'data-memory': 'crew-cancel-' + id, disabled: busy, onClick: cancel }, t('cancel')),
        h('button', { type: 'button', 'data-memory': 'crew-save-' + id, disabled: busy || disabled,
          className: 'mb-solid', onClick: save }, t('save'))))
  }

  function Options({ items, render, initialLimit = 24 }) {
    const [limit, more] = useState(initialLimit)
    return h('div', { className: 'mb-access-options' }, items.slice(0, limit).map(render),
      items.length > limit && h('button', { type: 'button', className: 'mb-access-link', onClick: () => more(limit + 24) },
        label('moreItems', { count: Math.min(items.length - limit, 24) })))
  }

  const countGrants = count => label(count ? 'grantCount' : 'noAccess', { count })
  function Workspaces({ data, room, Section, readOnly }) {
    const action = useAction('cobot')
    const grants = new Set(room.workspaceIds)
    const spaces = data.workspaces
    const { changed, ids, checkbox, changes, reset } = useSelection(spaces, w => grants.has(w.id))
    return h(Section, { id: 'workspaces', icon: 'folder', title: label('workspaces'),
      summary: changed ? label('unsaved') : countGrants(ids.length) },
      h('small', null, label(spaces.length ? 'accessHint' : 'accessEmpty')),
      !!spaces.length && h(Options, { items: spaces, render: w =>
        h('label', { key: w.id, title: w.path || w.title }, checkbox(w, 'workspaceIds', readOnly || action.busy),
          icon('folder', 16), h('span', { dir: 'auto' }, w.title)) }),
      !!changes.remove.length && h('small', { role: 'status' }, label('revokeHint')),
      readOnly && h('small', null, t('error.read_only')),
      changed && h(SaveChanges, { id: 'workspaces', action, cancel: reset, disabled: readOnly,
        payload: { action: 'workspaces', room: room.id, changes } }))
  }

  // Recheck grants from other windows when the section opens. Folded
  // sections still receive local changes without a background timer.
  function useAccessView(action, room) {
    const [expanded, onExpand] = useState(false)
    const { data, error } = useView('cobot', { op: 'crew', action, room }, expanded ? 15000 : 0)
    return { data, error, onExpand }
  }

  // A connector grant is a single, immediate change. Avoid partial batches
  // and never reflect an app as authorized until the server confirms it.
  function Apps({ room, Section, readOnly, manageApps }) {
    const { data, error, onExpand } = useAccessView('connectors', room.id)
    const { run, busy, error: failure } = useAction('cobot')
    const locked = readOnly || data?.readOnly
    const names = (data?.items || []).map(item => ['github', 'feishu'].includes(item.id)
      ? { ...item, name: t('connectors.' + item.id), scope: t('connectors.' + item.id + 'Scope') } : item)
    const granted = names.filter(item => item.enabled && item.allowed)
    const summary = granted.length === 1 ? granted[0].name : countGrants(granted.length)
    function render({ id, name, enabled, allowed, scope }) {
      const disabled = !!(locked || busy || !enabled)
      return h('label', { key: id, title: enabled ? scope : t('connectors.enableFirst') },
        h('input', { type: 'checkbox', name: 'connector', 'data-memory': 'room-connector', 'data-app': id, disabled,
          'aria-label': t('connectors.read', { name }), checked: !!(enabled && allowed),
          onChange: e => !disabled && run('cobot', { op: 'crew', action: 'setConnector', room: room.id,
            app: id, enabled: e.target.checked }) }),
        icon(id === 'feishu' || id === 'github' ? id : 'apps', 16), h('span', { dir: 'auto' }, name))
    }
    return h(Section, { id: 'connectors', icon: 'apps', title: t('connectors.title'), onExpand,
      summary: error ? '' : data ? summary : t('loading') },
      h('small', null, room.id === 'cobot' ? t('connectors.mainHint') : label('connectorAccess')),
      h(Problem, { error: error || failure }),
      !error && !data && h('small', { role: 'status' }, t('loading')),
      data && h(Options, { items: names, render }),
      names.some(item => !item.enabled) && h('small', null, t('connectors.enableFirst')),
      locked ? h('small', null, t('error.read_only')) :
        h('button', { type: 'button', className: 'mb-access-link', disabled: busy, 'data-memory': 'connector-settings',
          onClick: manageApps || (() => openHub('assistant', { tab: 'apps', room: room.id })) },
        t('connectors.manage'), icon('right', 14)))
  }

  function Skills({ data, room, Section, readOnly, manageSkills }) {
    const { data: catalog, error, onExpand } = useAccessView('skills', room.id)
    const action = useAction('cobot')
    const items = catalog?.items ?? []
    const { ids, changed, changes, checkbox, reset } = useSelection(items, item => item.selected)
    const locked = !!(readOnly || catalog?.readOnly)
    const summary = label('selectedSkills', { count: ids.length }) + (changed ? ' · ' + label('unsaved') : '')
    function render(item) {
      const name = item.bundled ? t('skills.' + item.name) : item.name.replace(/^cobot-learned-/, '')
      const hint = item.bundled ? t('skills.' + item.name + 'Hint') : item.description
      const source = item.bundled ? t('skills.bundled') : item.workspaceTitle || t('skills.personal')
      return h('label', { key: item.id, title: hint },
        checkbox(item, 'skillIds', locked || action.busy), icon('skills', 16),
        h('span', { dir: 'auto' }, name), h('small', { dir: 'auto' }, source))
    }
    return h(Section, { id: 'skills', icon: 'skills', title: t('skills.title'), onExpand,
      summary: error ? '' : catalog ? summary : t('loading') },
      error ? h(Problem, { error }) : !catalog ? h('small', { role: 'status' }, t('loading')) :
        items.length ? h(Options, { items, render }) : h('small', null, label('skillsEmpty')),
      !locked && h('button', { type: 'button', className: 'mb-access-link', 'data-memory': 'crew-manage-skills',
        disabled: changed || action.busy, onClick: manageSkills || (() => openHub('skills')) }, label('manageSkills'), icon('right', 14)),
      locked && h('small', null, t('error.read_only')),
      changed && data.running && h('small', { role: 'status' }, label('accessBusy')),
      changed && h(SaveChanges, { id: 'skills', action, cancel: reset, disabled: locked || data.running,
        payload: { action: 'setSkills', room: room.id, changes } }))
  }

  function BotNote({ room, data, draft, setDraft }) {
    const readOnly = data.readOnly || data.enabled === false
    const { note, autoMemory } = data
    const action = useAction('cobot')
    // Follow live edits until typing starts. Never rebase an unsaved draft
    // on a newer remote version, including an automatic memory update.
    const text = draft?.text ?? note.text
    const changed = text !== note.text
    const conflict = changed && draft.version !== note.version
    const invalid = text.length > 8000
    const id = React.useId()
    return h(React.Fragment, null,
      autoMemory && h('section', null,
        h(RoomMemory, { room: room.id, value: autoMemory, readOnly: readOnly || autoMemory.paused }),
        h('small', null, label('autoMemoryHint')),
        autoMemory.paused && !autoMemory.enabled && h('small', null, label('autoMemoryPaused'))),
      h('div', { className: 'mb-crew-line' }, h('label', { htmlFor: id }, label('noteText')),
        h('small', null, label('noteScope'))),
      h('textarea', { id, className: 'mb-access-note', dir: 'auto', rows: 9, value: text, name: 'note',
        readOnly: readOnly || action.busy, 'aria-label': label('noteText'), placeholder: label('noteHint'),
        'aria-invalid': invalid || conflict, onChange: e => {
          if (readOnly || action.busy) return
          const value = e.target.value
          setDraft(value === note.text ? undefined : { text: value, version: changed ? draft.version : note.version })
        } }),
      changed && h('small', { className: 'mb-access-count', role: invalid ? 'alert' : undefined }, text.length + ' / 8000'),
      h('small', null, label('botPrivacy')),
      readOnly && h('small', null, t('error.read_only')),
      changed && data.running && h('small', { role: 'status' }, label('accessBusy')),
      changed && h(SaveChanges, { id: 'note', action, cancel: () => setDraft(undefined), conflict,
        disabled: readOnly || invalid || data.running || conflict,
        payload: { action: 'saveNote', room: room.id, version: draft.version, text } }))
  }

  function Access({ data, room, Section, manageApps, manageSkills, settings }) {
    const props = { data, room, Section, readOnly: !!data.readOnly || data.enabled === false }
    const main = room.id === 'cobot'
    return h(React.Fragment, null,
      h(main ? MainWorkspaces : Workspaces, { ...props, settings }), h(Apps, { ...props, manageApps }),
      h(Skills, { ...props, manageSkills }))
  }

  function Editor({ data, room, kind, include, close, created = enter, addMember }) {
    const [adding, add] = useState(false)
    const group = kind === 'group'
    const editor = useTagEditor(data, room, group)
    const selection = useSelection(group || room ? [] : data.workspaces, () => false)
    const [name, rename] = useState(room?.name || '')
    const [avatar, choose] = useState(room?.avatar || 1)
    const [members, setMembers] = useState(() => room?.members || include || ['cobot'])
    const missing = group && members.some(id => !data.bots.some(b => b.id === id))
    const invalid = group && (members.length < 2 || members.length > 6 || missing)
    function toggle(id) {
      setMembers(members.includes(id) ? members.filter(i => i !== id) : [...members, id])
    }
    async function save(form) {
      const identity = { ...(room && { id: room.id }), name: name.trim(), ...(editor.changed && { tags: editor.tags }) }
      const result = group
        ? await request('saveGroup', { group: { ...identity, members, goal: form.get('goal') } })
        : await request('saveBot', { bot: { ...identity, avatar, role: form.get('role'),
            ...(!room && { workspaceIds: selection.ids }),
            instructions: form.get('instructions') } })
      close()
      if (!room) created(result.id)
    }
    const form = h(Form, { close, onSave: save, disabled: !name.trim() || invalid || editor.invalid || data.readOnly || (!!room && data.running),
      title: room ? t('save') : label(group ? 'createGroup' : addMember ? 'createMember' : 'createBot'), conflict: 'nameConflict' },
      h('div', { className: group ? undefined : 'mb-crew-pair' },
        field(group ? 'groupName' : 'name', h('input', { required: true, autoComplete: 'off', value: name, name: 'name',
          dir: 'auto', maxLength: 32, pattern: '[^@＠]+', placeholder: label(group ? 'groupExample' : 'nameExample'),
          onChange: e => rename(e.target.value) })),
        !group && field('role', h('input', { name: 'role', defaultValue: room?.role, dir: 'auto',
          maxLength: 120, placeholder: label('roleExample') }))),
      !group && h('div', { className: 'mb-crew-field' }, label('portrait'),
        h('div', { className: 'mb-crew-picker' },
          h('div', { className: 'mb-crew-portraits', role: 'group', 'aria-label': label('portrait') }, portraitIds.map(id =>
            h('button', { key: id, type: 'button', onClick: () => choose(id), 'aria-pressed': avatar === id,
              'aria-label': label('avatar' + id), title: label('avatar' + id) }, h(Face, { bot: { avatar: id }, size: '100%' })))),
          h(Face, { bot: { avatar }, size: 92 }))),
      editor.field,
      group ? h(React.Fragment, null,
        field('goal', h('textarea', { dir: 'auto', name: 'goal', rows: 2, maxLength: 1200,
          defaultValue: room?.goal, placeholder: label('goalHint') })),
        h('div', { className: 'mb-crew-field' }, label('chooseMembers', { count: members.length }),
          missing && h('small', { role: 'alert' }, t('error.conflict')),
          data.bots.length < 2 && h('button', { type: 'button', className: 'mb-crew-link', 'data-memory': 'crew-add-member',
            'aria-haspopup': 'dialog', onClick: () => add(true) },
            icon('plus'), label('needBot')),
          h('div', { className: 'mb-crew-grid' }, data.bots.map(bot => {
            const checked = members.includes(bot.id)
            return h('label', { key: bot.id, className: 'mb-crew-check' },
              h('input', { type: 'checkbox', name: 'member', value: bot.id, checked, onChange: () => toggle(bot.id),
                disabled: !checked && members.length >= 6 }), h(Face, { bot, size: 26 }),
              h('span', { dir: 'auto' }, bot.name))
          }))),
        h('small', null, label('groupPrivacy'))) :
        h(React.Fragment, null,
          field('instructions', h('textarea', { name: 'instructions', rows: 4, maxLength: 2400, dir: 'auto',
            defaultValue: room?.instructions, placeholder: label('instructionsHint') })),
          !room && h(NewBotWorkspaces, { spaces: data.workspaces, selection, readOnly: data.readOnly }),
          h('small', null, label('botPrivacy'))))
    return h(React.Fragment, null, form, adding && h(Dialog, { modal: { kind: 'newbot' }, data,
      close: () => add(false), created: toggle, addMember: true }))
  }

  function Note({ data, room, modal, close }) {
    // Bind the editable snapshot to its original version across chat polls.
    const [initial] = useState(data.note)
    const draft = [initial.text, modal.message?.text].filter(Boolean).join('\n\n')
    const [text, write] = useState(draft)
    async function save() {
      await request('saveNote', { room: room.id, text, version: initial.version,
        ...(modal.message && text === draft && { message: modal.message.id }) })
      close()
    }
    return h(Form, { close, onSave: data.readOnly ? undefined : save, conflict: 'noteConflict',
      disabled: text === initial.text || text.length > 8000 || data.running },
      h('small', null, label(room.members ? 'groupPrivacy' : 'botPrivacy')),
      field('noteText', h('textarea', { dir: 'auto', rows: 10, value: text, name: 'note', readOnly: data.readOnly,
        onChange: e => write(e.target.value), placeholder: label('noteHint') })),
      h('small', { role: text.length > 8000 ? 'alert' : undefined }, text.length + ' / 8000'),
      h('button', { type: 'button', className: 'mb-crew-link', disabled: text !== initial.text,
        onClick: () => openHub('manage', { room: room.id }) },
        icon('memory'), label('library')))
  }

  function Relay({ data, room, modal, close }) {
    const rooms = [...data.bots, ...data.groups].filter(item => item.id !== room.id)
    const [recipient, select] = useState('')
    const [text, write] = useState(() => label(modal.name === room.name ? 'fromSender' : 'from',
      { name: modal.name, room: room.name }) + '\n' + modal.message.text)
    const target = rooms.find(item => item.id === recipient)
    const cobot = recipient === 'cobot'
    async function send() {
      if (cobot) return openCoBot(text.trim())
      await request('send', { room: recipient, text: text.trim(), forwarded: true })
      enter(recipient)
    }
    return h(Form, { close, onSave: send, title: cobot ? label('toCoBot') : t('send'),
      disabled: !target || !text.trim() || text.length > 24000 || data.readOnly },
      field('recipientLabel', pick(recipient, [{ id: '', name: label('pickRoom') }, ...rooms], select)),
      field('copy', h('textarea', { value: text, name: 'copy', dir: 'auto', rows: 7, onChange: e => write(e.target.value) })),
      text.length > 24000 && h('small', { role: 'alert' }, text.length + ' / 24000'),
      h('small', null, target?.members ? label('relayGroup') : label('relayHint')))
  }

  function Confirm({ room, modal, close, data, removed, blocked }) {
    const item = modal.message
    async function remove() {
      await request(modal.kind, { room: room.id, ...(item && { id: item.id }) })
      if (item) close()
      else if (removed) removed(room.id)
      else openCrew('list')
    }
    return h(Form, { close, onSave: remove, disabled: data.readOnly || data.running || !!blocked, danger: true, title: label('confirmRemove') },
      item && h('p', { className: 'mb-crew-preview', dir: 'auto' }, item.text),
      h('p', null, item ? label('removeMessageHint') : label('removeGroupHint', { name: room.name })),
      blocked && h('small', null, blocked))
  }

  const counts = ['messages', 'schedules', 'tasks', 'native', 'sessions', 'worktrees']
  function total(items, key) { return items.reduce((sum, item) => sum + (item[key] ?? 0), 0) }
  function Resources({ items, history, projects, choose }) {
    const sessions = total(items, 'sessions')
    return h(React.Fragment, null,
      h('dl', { className: 'mb-crew-resources', 'data-memory': 'crew-resources' },
        counts.filter(key => !history || items[0][key] !== undefined).map(key =>
          h('div', { key }, h('dt', null, label('resources.' + key)), h('dd', null, String(total(items, key)))))),
      h('div', { className: 'mb-crew-field' },
        sessions > 0 && choose && h('label', { className: 'mb-crew-check' },
          h('input', { type: 'checkbox', name: 'projects', checked: projects, 'data-memory': 'crew-delete-projects',
            onChange: e => choose(e.target.checked) }), label('deleteProjects', { count: sessions })),
        sessions > 0 && h('small', { role: 'status' }, label(projects ? 'deleteProjectsHint' : 'keepProjects')),
        h('small', null, label('cleanupSafety'))))
  }

  // A choice to delete project sessions belongs to this exact set of previews.
  // If a refresh changes the selection or any version, require a fresh opt-in.
  function useRemoval(targets) {
    const [consent, confirm] = useState()
    const rooms = targets.map(target => target.id)
    const { data, error } = useView(rooms.length ? 'cobot' : null, { op: 'crew', action: 'removePreview', rooms })
    const skipped = [], ready = []
    const rows = new Map(data?.items?.map(item => [item.room, item]))
    if (data) for (const target of targets) {
      const item = rows.get(target.id)
      const blocked = item?.blocked === 'in_group' ? label('inGroup') :
        item?.blocked ? explain({ code: item.blocked }) : !item?.version ? t('error.conflict') : undefined
      if (blocked) skipped.push({ ...target, blocked })
      else ready.push({ ...target, item })
    }
    const items = ready.map(target => target.item)
    const key = JSON.stringify(items.map(item => [item.room, item.version]))
    const projects = consent === key
    const preview = error ? h(Problem, { error }) : !rooms.length ? null :
      !data ? h('small', { role: 'status' }, t('loading')) :
        !!items.length && h(Resources, { items, projects, choose: value => confirm(value ? key : undefined) })
    function remove(item) {
      return request('remove', { room: item.room, version: item.version, projects: projects && item.sessions > 0 })
    }
    return { ready, skipped, preview, remove }
  }

  function summary(results, status = true) {
    const values = { cleaned: total(results, 'cleaned'), retained: total(results, 'retained'), failed: total(results, 'failed') }
    const pending = status && results.some(row => row.status === 'pending')
    return label('cleanupCounts', values) + (pending ? ' · ' + label(values.failed ? 'cleanup.pending' : 'cleanup.running') : '')
  }

  function RemoveBot({ room, data, close, removed, blocked }) {
    const locked = data.readOnly || data.running || !!blocked
    const { ready, skipped, preview, remove } = useRemoval(locked ? [] : [room])
    const reason = blocked || skipped[0]?.blocked
    async function submit() {
      if (!ready.length || locked) return
      const result = await remove(ready[0].item)
      if (removed) removed(room.id)
      else openCrew('list')
      notify(summary([result]))
    }
    return h(Form, { close, onSave: submit, disabled: locked || !ready.length, danger: true, title: label('confirmRemove') },
      h('p', null, label('removeHint', { name: room.name })), preview,
      reason && h('small', { role: 'alert' }, reason))
  }

  function RemoveBots({ targets, bots, close, start, done, removed }) {
    const [progress, report] = useState()
    const mounted = useRef(true)
    React.useLayoutEffect(() => {
      mounted.current = true
      return () => { mounted.current = false }
    }, [])
    const live = new Map(bots.map(entry => [entry.room, entry]))
    const eligible = [], skipped = []
    function reason(entry) {
      if (entry.inGroup) return label('inGroup')
      if (entry.running) return label('replying')
      if (entry.taskState || entry.attentionCount) return t('error.task_in_progress')
    }
    // A status refresh may disqualify a target, never add another one to the confirmation.
    for (const entry of targets) {
      const id = entry.room
      const name = entry.bots[0].name
      const current = live.get(id)
      const blocked = !current || current.group || id === 'cobot' || current.bots[0].name !== name
        ? t('error.conflict') : reason(entry) || reason(current)
      if (blocked) skipped.push({ id, name, blocked })
      else eligible.push({ id, name })
    }
    const confirmed = useRemoval(eligible)
    const { ready, preview } = confirmed
    skipped.push(...confirmed.skipped)
    async function remove() {
      // Reuse the single-room guards and draft cleanup. Stop on the first failure
      // or disconnect instead of retrying an operation with an uncertain outcome.
      start()
      const results = []
      for (const [count, { id, name, item }] of ready.entries()) {
        if (!mounted.current) return
        const step = { count, total: ready.length, name }
        report(step)
        try { results.push(await confirmed.remove(item)) }
        catch (error) { report({ ...step, failed: true, partial: results.length ? summary(results) : undefined }); throw error }
        removed(id)
      }
      if (mounted.current) { done(); notify(summary(results)) }
    }
    return h(Modal, { title: label('removeBot'), close, ready: true },
      h(Form, { close, danger: true, onSave: ready.length && !progress ? remove : undefined,
        title: label('confirmRemoveBots', { count: ready.length }) },
        progress ? h('div', { role: 'status' }, label(progress.failed ? 'removeStopped' : 'removingBots', progress),
          progress.partial && h('small', null, progress.partial),
          !progress.failed && h('progress', { max: progress.total, value: progress.count })) :
        h(React.Fragment, null,
          ready.length > 0 && h('div', { className: 'mb-crew-field' },
            h('p', null, label('removeBotsHint', { count: ready.length })),
            ready.map(({ id, name }) => h('bdi', { key: id }, name))),
          preview,
          skipped.length > 0 && h('div', { className: 'mb-crew-field' }, label('skippedBots'),
            skipped.map(({ id, name, blocked }) => h('div', { key: id }, h('bdi', null, name), h('small', null, blocked)))))))
  }

  function CleanupDialog({ close, readOnly }) {
    const { data, error } = useView('cobot', { op: 'crew', action: 'cleanupList' }, 5000)
    const [selected, select] = useState()
    const [deep, choose] = useState(false)
    const [notice, report] = useState()
    const locked = readOnly || data?.readOnly
    const items = data?.items ?? []
    const pending = selected?.status === 'pending'
    const canDeep = selected?.canDeep && !pending && selected.sessions > 0
    const projects = pending ? !!selected.projects : !!canDeep && deep
    const current = selected?.version && items.some(row =>
      !row.active && row.room === selected.room && row.version === selected.version)
    const identify = item => [item.created && date(item.created), '#' + item.room.slice(-8)].filter(Boolean).join(' · ')
    function review(item) {
      choose(false)
      report()
      select(item)
    }
    async function retry() {
      if (locked || !current) return
      const result = await request('cleanupRetry', { room: selected.room, version: selected.version, projects })
      report(identify(selected) + ' · ' + summary([result]))
      select()
    }
    return h(Modal, { title: label('cleanup'), close, ready: !!data },
      selected ? h(Form, { key: selected.room, close: () => review(), onSave: retry, disabled: !!locked || !current,
        danger: true, title: pending ? t('retry') : t('center.confirmCleanup') },
        h('p', null, identify(selected)), h(Resources, { items: [selected], history: true, projects, choose: canDeep && choose }),
        pending && h('small', null, label('cleanupRetryHint')),
        locked || !current ? h('small', { role: 'alert' }, t(locked ? 'error.read_only' : 'error.conflict')) : null) :
      h(Form, { key: 'list', close },
        notice && h('p', { role: 'status' }, notice),
        error ? h(Problem, { error }) : !data ? h('small', { role: 'status' }, t('loading')) :
          !items.length ? h('p', null, label('cleanupEmpty')) : h(React.Fragment, null,
            h('small', null, label('cleanupHistory')),
            items.map(item => h('section', { key: item.room, className: 'mb-crew-cleanup' },
              h('div', null, h('strong', null, label('cleanup.' + (item.active ? 'running' : item.status))),
                h('small', { title: item.room }, identify(item)),
                h('small', null, item.status === 'legacy' ? label('cleanupLegacy', item) : summary([item], false))),
              !item.active && item.status !== 'done' && h('button', { type: 'button', 'data-memory': 'crew-review-cleanup',
                disabled: !!locked || !item.version, onClick: () => review(item) }, label('reviewCleanup')))))))
  }

  function Modal({ title, close, ready, profile, children }) {
    const ref = useRef(null)
    React.useLayoutEffect(() => {
      const node = ref.current
      node.showModal()
      return () => node.close()
    }, [])
    React.useLayoutEffect(() => {
      if (ready) ref.current.querySelector('input[name=name], input[name=tag], input[name=workspaceIds], textarea, select')?.focus()
    }, [ready])
    function dismiss() {
      if (!ref.current.querySelector('[aria-busy=true]')) close()
    }
    return h('dialog', { ref, className: 'mb mb-crew-modal', 'aria-label': title,
      'data-memory': profile ? 'crew-row-profile' : undefined,
      onKeyDown: e => e.stopPropagation(), onCancel: e => { e.stopPropagation(); e.preventDefault(); dismiss() } },
      h('header', { className: 'mb-crew-line' }, h('h2', { dir: 'auto' }, title),
        tool('dismiss', 'close', label('close'), dismiss)), children)
  }
  function Dialog(props) {
    const { modal, room, close, data, error } = props
    const creating = modal.kind === 'newbot' || modal.kind === 'newgroup'
    const ready = !!data && (!creating || (data.enabled && !data.readOnly))
    const forms = { bot: Editor, group: Editor, tags: Tags, relay: Relay, note: Note, remove: room?.members ? Confirm : RemoveBot }
    const title = creating ? modal.kind : { bot: 'editBot', group: 'editGroup', tags: 'editTags',
      note: room.members ? 'groupNote' : 'botNote', remove: room.members ? 'removeGroup' : 'removeBot' }[modal.kind] || modal.kind
    return h(Modal, { title: label(title), close, ready },
      !ready ? error ? h(Problem, { error }) : h('small', { role: 'status' }, t(data ? 'error.read_only' : 'loading')) :
        creating ? h(Editor, { ...props, room: undefined, kind: modal.kind === 'newbot' ? 'bot' : 'group', include: modal.include }) :
          h(forms[modal.kind] || Confirm, { ...props, kind: modal.kind }))
  }
  return { Modal, Dialog, Access, Editor, BotNote, RemoveBots, CleanupDialog }
}
