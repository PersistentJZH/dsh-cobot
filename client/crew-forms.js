export function createCrewForms({ React, h, t, label, Face, Problem, useView, useAction, request, enter,
  openHub, openCoBot, openCrew, crewTargets, tool, icon, portraitIds, RoomMemory }) {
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

  function Options({ items, render }) {
    const [limit, more] = useState(24)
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
      spaces.length ? h(Options, { items: spaces, render: w =>
        h('label', { key: w.id, title: w.path || w.title }, checkbox(w, 'workspaceIds', readOnly || action.busy),
          icon('folder', 16), h('span', { dir: 'auto' }, w.title)) })
        : !readOnly && h('button', { type: 'button', className: 'mb-access-link',
          onClick: () => openHub('assistant', { tab: 'workspaces', room: room.id }) }, t('assistantSettings'), icon('right', 14)),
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
  function Apps({ room, Section, readOnly }) {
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
      h('small', null, label('connectorAccess')),
      h(Problem, { error: error || failure }),
      !error && !data && h('small', { role: 'status' }, t('loading')),
      data && h(Options, { items: names, render }),
      names.some(item => !item.enabled) && h('small', null, t('connectors.enableFirst')),
      locked ? h('small', null, t('error.read_only')) :
        h('button', { type: 'button', className: 'mb-access-link', disabled: busy, 'data-memory': 'connector-settings',
          onClick: () => openHub('assistant', { tab: 'apps', room: room.id }) }, t('connectors.manage'), icon('right', 14)))
  }

  function Skills({ data, room, Section, readOnly }) {
    const { data: catalog, error, onExpand } = useAccessView('skills', room.id)
    const action = useAction('cobot')
    const items = catalog?.skillsEnabled ? catalog.items : []
    const { ids, changed, changes, checkbox, reset } = useSelection(items, item => item.selected)
    const locked = !!(readOnly || catalog?.readOnly)
    const summary = changed ? label('unsaved') : label(ids.length ? 'skillsOn' : 'skillsOff', { count: ids.length })
    return h(Section, { id: 'skills', icon: 'skills', title: t('skills.title'), onExpand,
      summary: error ? '' : catalog ? summary : t('loading') },
      error ? h(Problem, { error }) : !catalog ? h('small', { role: 'status' }, t('loading')) :
        h('small', { title: label('skillsHint') }, catalog.skillsEnabled ? label(items.length ? 'accessSkills' : 'skillsEmpty') : t('skills.paused')),
      !!items.length && h(Options, { items, render: item =>
        h('label', { key: item.id, title: item.description }, checkbox(item, 'skillIds', locked || action.busy),
          icon('skills', 16), h('span', { dir: 'auto' }, item.name),
          h('small', { dir: 'auto' }, item.workspaceTitle || t('skills.personal'))) }),
      locked ? h('small', null, t('error.read_only')) :
        h('button', { type: 'button', className: 'mb-access-link', 'data-memory': 'crew-manage-skills',
          disabled: changed, onClick: () => openHub('skills') }, label('manageSkills'), icon('right', 14)),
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
      readOnly && h('small', null, t('error.read_only')),
      changed && data.running && h('small', { role: 'status' }, label('accessBusy')),
      changed && h(SaveChanges, { id: 'note', action, cancel: () => setDraft(undefined), conflict,
        disabled: readOnly || invalid || data.running || conflict,
        payload: { action: 'saveNote', room: room.id, version: draft.version, text } }))
  }

  function Access({ data, room, Section }) {
    const props = { data, room, Section, readOnly: !!data.readOnly || data.enabled === false }
    return h(React.Fragment, null,
      h(Workspaces, props), h(Apps, props), h(Skills, props))
  }

  function Editor({ data, room, kind, include, close, created = enter, addMember }) {
    const [adding, add] = useState(false)
    const group = kind === 'group'
    const editor = useTagEditor(data, room, group)
    const selection = useSelection(group || room ? [] : data.workspaces, () => false)
    const [name, rename] = useState(room?.name || '')
    const [avatar, choose] = useState(room?.avatar || 1)
    const [members, setMembers] = useState(() => room?.members ||
      (include && include !== 'cobot' && data.bots.some(b => b.id === include) ? ['cobot', include] : ['cobot']))
    const [lead, assign] = useState(room?.lead || members[0])
    const selected = members.map(id => data.bots.find(b => b.id === id)).filter(Boolean)
    const invalid = group && (members.length < 2 || members.length > 6 || selected.length !== members.length || !members.includes(lead))
    function toggle(id) {
      const next = members.includes(id) ? members.filter(i => i !== id) : [...members, id]
      if (!next.includes(lead)) assign(next[0] || '')
      setMembers(next)
    }
    async function save(form) {
      const identity = { ...(room && { id: room.id }), name: name.trim(), ...(editor.changed && { tags: editor.tags }) }
      const result = group
        ? await request('saveGroup', { group: { ...identity, members, lead, goal: form.get('goal'), mode: form.get('mode') } })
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
        h('div', { className: 'mb-crew-pair' }, field('lead', pick(lead, selected, assign)),
          field('mode', h('select', { name: 'mode', defaultValue: room?.mode || 'lead' },
            ['lead', 'at', 'all'].map(mode => option(mode, label('mode.' + mode)))))),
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
    const [text, write] = useState(() => label('from', { name: modal.name, room: room.name }) + '\n' + modal.message.text)
    const target = rooms.find(item => item.id === recipient)
    const needsMention = target?.members && !crewTargets(text, target, data.bots).length
    const cobot = recipient === 'cobot'
    async function send() {
      if (cobot) return openCoBot(text.trim())
      await request('send', { room: recipient, text: text.trim() })
      enter(recipient)
    }
    return h(Form, { close, onSave: send, title: cobot ? label('toCoBot') : t('send'),
      disabled: !target || !text.trim() || text.length > 24000 || needsMention || data.readOnly },
      field('recipientLabel', pick(recipient, [{ id: '', name: label('pickRoom') }, ...rooms], select)),
      field('copy', h('textarea', { value: text, name: 'copy', dir: 'auto', rows: 7, onChange: e => write(e.target.value) })),
      text.length > 24000 && h('small', { role: 'alert' }, text.length + ' / 24000'),
      h('small', null, needsMention ? label('noRecipient') : target?.members ? label('relayGroup') : label('relayHint')))
  }

  function Confirm({ room, modal, close, data }) {
    const item = modal.message
    async function remove() {
      await request(modal.kind, { room: room.id, ...(item && { id: item.id }) })
      if (item) close()
      else openCrew('list')
    }
    return h(Form, { close, onSave: remove, disabled: data.readOnly || data.running, danger: true, title: label('confirmRemove') },
      item && h('p', { className: 'mb-crew-preview', dir: 'auto' }, item.text),
      h('p', null, item ? label('removeMessageHint') : label('removeHint', { name: room.name })))
  }

  function Dialog(props) {
    const { modal, room, close, data, error } = props
    const ref = useRef(null)
    const creating = modal.kind === 'newbot' || modal.kind === 'newgroup'
    const ready = !!data && (!creating || (data.enabled && !data.readOnly))
    React.useLayoutEffect(() => {
      const node = ref.current
      node.showModal()
      return () => node.close()
    }, [])
    React.useLayoutEffect(() => {
      if (ready) ref.current.querySelector('input[name=name], input[name=tag], input[name=workspaceIds], textarea, select')?.focus()
    }, [ready])
    const forms = { bot: Editor, group: Editor, tags: Tags, relay: Relay, note: Note }
    const title = creating ? modal.kind : { bot: 'editBot', group: 'editGroup', tags: 'editTags',
      note: room.members ? 'groupNote' : 'botNote', remove: room.members ? 'removeGroup' : 'removeBot' }[modal.kind] || modal.kind
    function dismiss() {
      if (!ref.current.querySelector('[aria-busy=true]')) close()
    }
    return h('dialog', { ref, className: 'mb mb-crew-modal', 'aria-label': label(title),
      onKeyDown: e => e.stopPropagation(), onCancel: e => { e.stopPropagation(); e.preventDefault(); dismiss() } },
      h('header', { className: 'mb-crew-line' }, h('h2', null, label(title)),
        tool('dismiss', 'close', label('close'), dismiss)),
      !ready ? error ? h(Problem, { error }) : h('small', { role: 'status' }, t(data ? 'error.read_only' : 'loading')) :
        creating ? h(Editor, { ...props, room: undefined, kind: modal.kind === 'newbot' ? 'bot' : 'group', include: modal.include }) :
          h(forms[modal.kind] || Confirm, { ...props, kind: modal.kind }))
  }
  return { Dialog, Access, Editor, BotNote }
}
