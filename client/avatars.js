// The runtime owns all transitions. Packs contain only images and metadata.
export function createAvatars({ React, h, t, Problem, useView, useAction, ctx, call, createCatalog }) {
  const Catalog = createCatalog?.({ React, h, t, Problem, useAction, importFile })
  const stateNames = ['idle', 'thinking', 'speaking', 'working', 'waiting', 'sleeping']
  const actionNames = ['greeting', 'delegated', 'success', 'error', 'petted']
  const reactions = { delegated: 'delegated', complete: 'success', failed: 'error' }
  const label = item => item.name[t('language')] || item.name.en

  function mood(data, action, sleeping = false) {
    const projects = data?.tasks?.filter(task => task.status === 'active').flatMap(task => task.projects) || []
    if (projects.some(p => p.status === 'waiting')) return 'waiting'
    if (data?.running) return data.draft?.text ? 'speaking' : 'thinking'
    if (action) return action
    if (projects.some(p => ['creating', 'queued', 'running'].includes(p.status))) return 'working'
    return sleeping ? 'sleeping' : 'idle'
  }

  // Chat pages can be prepended, merged or reset. Only a *new* visible
  // journal entry may cause a one-shot reaction. Never derive this from a
  // settled turn, which can mean a handoff or an unverified result.
  function reaction(previous, data) {
    const cursor = data?.cursor
    if (!previous || !cursor || cursor.grants !== previous.grants || cursor.access !== previous.access ||
      cursor.seq <= previous.seq) return
    const message = data.messages?.findLast(m => Number(m.id) >= previous.seq && m.project && m.kind)
    return message && reactions[message.kind]
  }

  let greeted = false
  function useMood(data) {
    const [action, show] = React.useState()
    const [sleeping, sleep] = React.useState(false)
    const previous = React.useRef()
    const timer = React.useRef()
    const play = name => {
      clearTimeout(timer.current)
      show(name)
      timer.current = setTimeout(() => show(undefined), 1600)
    }
    React.useEffect(() => () => clearTimeout(timer.current), [])
    React.useEffect(() => {
      if (data?.enabled && !greeted) {
        greeted = true
        if (!data.running && !data.messages?.length) play('greeting')
      }
    }, [data?.enabled])
    React.useEffect(() => {
      const next = reaction(previous.current, data)
      previous.current = data?.cursor
      if (next) play(next)
    }, [data?.cursor?.seq, data?.cursor?.grants, data?.cursor?.access])
    const current = mood(data, action, sleeping)
    const atRest = current === 'idle' || current === 'sleeping'
    React.useEffect(() => {
      if (!atRest) return sleep(false)
      let handle
      const wake = () => {
        clearTimeout(handle)
        sleep(false)
        handle = setTimeout(() => sleep(true), 600000)
      }
      wake()
      window.addEventListener('keydown', wake)
      window.addEventListener('pointerdown', wake)
      return () => {
        clearTimeout(handle)
        window.removeEventListener('keydown', wake)
        window.removeEventListener('pointerdown', wake)
      }
    }, [atRest, data?.messages?.at(-1)?.id])
    return { mood: current, play }
  }

  // Share the portrait across chat and sidebar. Only the settings preview
  // needs to load the desktop art in the renderer.
  const loaded = new Map()
  async function artwork({ id, variant, revision }, signal) {
    const generation = ctx.connection.generation?.getSnapshot()
    const cached = loaded.get(variant)
    if (cached && id === cached.id && generation === cached.generation && revision === cached.revision) return cached
    const pack = await call('avatars', { op: 'get', id, variant }, signal)
    signal.throwIfAborted()
    const result = { ...pack, generation, id, revision }
    loaded.set(variant, result)
    return result
  }
  async function current(_, signal) {
    const { selected: id, motion, revision } = await call('avatars', { op: 'current' }, signal)
    return { ...await artwork({ id, variant: 'portrait', revision }, signal), motion }
  }
  function useAvatar(active = true) {
    const { data } = useView(active && current)
    const [reduced, setReduced] = React.useState(() => window.matchMedia('(prefers-reduced-motion: reduce)').matches)
    React.useEffect(() => {
      const media = window.matchMedia('(prefers-reduced-motion: reduce)')
      const update = () => setReduced(media.matches)
      media.addEventListener('change', update)
      return () => media.removeEventListener('change', update)
    }, [])
    return { ...data, motion: data?.motion && !reduced, reduced }
  }

  function Avatar({ avatar, size = 22, mood = 'idle', still = false, fallback }) {
    const [broken, fail] = React.useState()
    const moving = !still && avatar?.motion
    const clip = moving && (avatar.actions?.[mood] || avatar.states?.[mood])
    const src = clip && clip !== broken ? clip : avatar?.idle
    if (!src || src === broken) return fallback ?? h('span', { style: { width: size, height: size }, 'aria-hidden': true })
    const label = src === clip ? mood : 'still'
    return h('img', { key: label, className: 'mb-avatar', 'data-avatar': avatar.id,
      'data-mood': label, alt: '', draggable: false, width: size, height: size, src,
      onError: () => fail(src) })
  }
  // One selection lookup per render batch. Unmounting a single row must
  // not cancel the other rows' request. useView drops stale results.
  let portraits
  function staticPortrait() {
    if (!portraits) {
      portraits = current(null, AbortSignal.timeout(15000))
      queueMicrotask(() => { portraits = undefined })
    }
    return portraits
  }
  function Still({ size, fallback }) {
    const { data } = useView(staticPortrait)
    return h(Avatar, { avatar: data, size, still: true, fallback })
  }
  function Sidebar({ size }) {
    const avatar = useAvatar()
    return h(Avatar, { avatar, size })
  }

  function petTheme(snapshot = ctx.get?.('theme')?.getTheme?.()) {
    // DSH resolves system preferences and custom palettes on the active theme.
    const scheme = snapshot?.active?.colorScheme
    if (scheme === 'light' || scheme === 'dark') return scheme
  }

  // The sidebar may be unmounted while DSH is minimized. Listen for clicks
  // at the layout level. There is no outstanding watch while the pet is off.
  let syncPet
  function connectPet(openCoBot, refresh, openHub, openCrew) {
    if (!('dshDesktop' in window)) return () => {}
    const generation = ctx.connection.generation
    let pending, retry, updateTheme
    function stop() {
      updateTheme = undefined
      pending?.abort()
      clearTimeout(retry)
    }
    async function sync() {
      stop()
      if (generation && !generation.getSnapshot()) return
      pending = new AbortController()
      const { signal } = pending
      try {
        let theme = petTheme()
        let state = await call('pet', { op: 'sync', lang: t('language'), theme }, signal)
        if (signal.aborted || !state.available) return
        if (state.failed || state.enabled) refresh()
        const active = () => state.enabled || state.retrying || state.starting
        if (!active()) return
        updateTheme = snapshot => {
          const next = petTheme(snapshot)
          if (!next || next === theme) return
          theme = next
          void call('pet', { op: 'theme', theme }, signal).catch(() => {})
        }
        updateTheme() // Appearance may have changed while the helper was starting.
        while (active() && !signal.aborted) {
          state = await call('pet', { op: 'watch' }, signal)
          if (signal.aborted) return
          if (state.open) {
            if (state.target === 'library') openHub('manage')
            else if (state.target === 'settings') openHub('assistant')
            else if (state.target === 'task') {
              if (state.room && state.taskId) openCrew('chat', state.room, state.taskId)
            } else openCoBot()
          }
          if (!state.enabled || state.refresh) refresh()
        }
      } catch (error) {
        if (!signal.aborted && error?.code !== 'read_only') retry = setTimeout(sync, 5000)
      } finally {
        if (!signal.aborted) updateTheme = undefined
      }
    }
    syncPet = sync
    const off = generation?.subscribe(sync)
    const offTheme = ctx.on?.('theme/change', snapshot => updateTheme?.(snapshot))
    void sync()
    return () => { syncPet = undefined; off?.(); offTheme?.(); stop() }
  }

  const icons = {
    check: 'M5 12l4 4L19 6',
    motion: 'm10 3 2.5 7L19 12l-6.5 2-2.5 7-2.5-7L1 12l6.5-2ZM19 2v6m-3-3h6',
    monitor: 'M4 3h16q2 0 2 2v10q0 2-2 2H4q-2 0-2-2V5q0-2 2-2ZM8 21h8m-4-4v4',
    play: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM10 8l6 4-6 4Z',
    scale: 'M4 10V4h6m4 0h6v6M4 14v6h6m4 0h6v-6',
    next: 'M9 6l6 6-6 6',
  }
  function icon(name) {
    return h('svg', { width: 17, height: 17, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
      strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
      h('path', { d: icons[name] }))
  }

  function PetOptions({ Toggle, options, disabled, mac, edit, save, reset, modified }) {
    const [expanded, expand] = React.useState(false)
    const toggle = (name, hint, leading) => h(Toggle, { name: 'pet.' + name, checked: options[name],
      hint: hint && t(hint), leading, disabled, onChange: value => edit(name, value) })
    const select = (name, values) => h('label', { className: 'mb-line' }, t('pet.' + name),
      h('select', { value: options[name], disabled, 'data-memory': 'pet-' + name,
        onChange: event => edit(name, event.target.value) },
        values.map(value => h('option', { key: value, value }, t('pet.' + name + '.' + value)))))
    const scale = (name, min, max, unit) => h('label', { className: 'mb-pet-scale' },
      name === 'size' && icon('scale'),
      h('span', null, t(name === 'size' ? 'petSize' : 'pet.' + name)),
      h('input', { type: 'range', min, max, value: options[name], disabled,
        'data-memory': 'pet-' + name, onChange: event => edit(name, event.target.valueAsNumber) }),
      h('output', null, options[name], unit))
    return h('form', { className: 'mb-pet-options', onSubmit: event => {
      event.preventDefault()
      if (modified && !disabled) void save()
    } },
    toggle('motion', null, icon('play')),
    scale('size', 80, 192, ' px'),
    h('div', { className: 'mb-pet-actions' },
      h('button', { type: 'button', 'data-memory': 'pet-preferences', 'aria-expanded': expanded,
        onClick: () => expand(!expanded) }, icon('next'), t('pet.options')),
      h('button', { type: 'button', 'data-memory': 'pet-reset', disabled, onClick: reset }, t('petReset'))),
    expanded && h('div', { className: 'mb-pet-details' },
      h('small', null, t(mac ? 'petHint' : 'petQtHint')),
      h('label', { className: 'mb-line' }, t('pet.nickname'),
        h('input', { type: 'text', disabled, maxLength: 24, placeholder: 'CoBot', 'data-memory': 'pet-nickname',
          value: options.nickname, onChange: event => edit('nickname', event.target.value) })),
      select('style', ['auto', 'gentle', 'concise', 'playful']),
      scale('opacity', 40, 100, '%'),
      h('div', { className: 'mb-pet-toggles' },
        toggle('wander'), toggle('follow'), toggle('locked'),
        mac && toggle('hideFullscreen'), toggle('quiet')),
      toggle('previews', 'pet.previewsHint'),
      toggle('clickThrough', 'pet.passthroughHint'),
      mac && toggle('talk', 'pet.voiceHint'),
      select('frequency', ['off', 'low', 'normal']),
      h('small', null, t('pet.frequencyHint'))),
    modified && h('div', { className: 'mb-avatar-tools' },
      h('button', { type: 'submit', className: 'mb-solid', disabled, 'data-memory': 'pet-save' }, t('save')),
      h('button', { type: 'button', disabled, onClick: () => edit() }, t('cancel'))))
  }

  function PetSettings({ Toggle, locked, data, options, draft, setDraft }) {
    const { run, busy, error: failed } = useAction()
    const disabled = locked || busy || data.starting
    const mac = data.platform === 'darwin'
    const hint = busy || data.starting || data.retrying ? 'petStarting' : data.failed
      ? mac ? 'petFailed' : 'petQtFailed' : !data.enabled && (mac ? 'petHint' : 'petQtHint')
    // The native menu can update other preferences while this form is open.
    // Submit only the edited fields instead of overwriting the whole snapshot.
    const changes = Object.fromEntries(Object.entries(draft).filter(([name, value]) => data.options[name] !== value))
    function edit(name, value) {
      if (!name) return setDraft({})
      setDraft(previous => {
        const next = { ...previous, [name]: value }
        if (data.options[name] === value) delete next[name]
        return next
      })
    }
    async function save() {
      if ('nickname' in changes) changes.nickname = changes.nickname.trim()
      if (await run('pet', { op: 'options', value: changes })) setDraft({})
    }
    return h(React.Fragment, null,
      h(Toggle, { name: 'desktopPet', checked: data.enabled, disabled, hint: hint && t(hint), leading: icon('monitor'),
        onChange: value => run(async () => {
          await call('pet', { op: 'set', value, lang: t('language'), theme: petTheme() })
          void syncPet?.()
        }) }),
      data.enabled && h(PetOptions, { Toggle, mac, options, edit, disabled, save, modified: !!Object.keys(changes).length,
        reset: () => run('pet', { op: 'reset' }) }),
      h(Problem, { error: failed }))
  }

  async function importFile({ file, update, expectedId }, signal) {
    if (file.size > 2 * 1024 * 1024 + 16384) throw { code: 'avatar_invalid' }
    const bytes = new Uint8Array(await file.arrayBuffer())
    let raw = ''
    for (let i = 0; i < bytes.length; i += 16384)
      raw += String.fromCharCode(...bytes.subarray(i, i + 16384))
    return call('avatars', { op: 'import', data: btoa(raw), update, expectedId }, signal)
  }

  function Settings({ Toggle, locked, active = true }) {
    const { data, error } = useView('avatars', { op: 'list' })
    const avatar = useAvatar(active)
    const { data: pet, error: petError } = useView(active && data && artwork,
      { id: data?.selected, variant: 'pet', revision: data?.revision })
    const { data: status, error: statusError } = useView('dshDesktop' in window && 'pet', { op: 'status' })
    const [draft, setDraft] = React.useState({})
    const { busy, error: failed, run } = useAction()
    const [demo, preview] = React.useState({ name: 'idle' })
    const [notice, setNotice] = React.useState()
    const [remove, confirm] = React.useState()
    const input = React.useRef()
    React.useEffect(() => {
      if (!actionNames.includes(demo.name)) return
      const timer = setTimeout(() => preview({ name: 'idle' }), 1600)
      return () => clearTimeout(timer)
    }, [demo])
    if (!data) return error ? h(Problem, { error }) : h('small', null, t('loading'))
    const { items, selected, motion } = data
    const item = items.find(row => row.id === selected)
    const disabled = !active || busy || locked || data.readOnly
    const options = { ...status?.options, ...draft }
    const petMotion = status?.enabled ? options.motion && !avatar.reduced : avatar.motion
    const choices = [...stateNames, ...actionNames].filter(name =>
      name === 'idle' || avatar.states?.[name] || avatar.actions?.[name] || pet?.states[name] || pet?.actions[name])
    function reset() {
      setNotice(null)
      confirm(null)
      preview({ name: 'idle' })
    }
    async function upload(event) {
      const file = event.target.files[0]
      event.target.value = ''
      if (!file || disabled) return
      reset()
      if (await run(importFile, { file })) setNotice(t('avatarImported'))
    }
    const available = avatar.id === selected && pet?.id === selected
    function sample(variant, art) {
      const size = variant === 'pet' ? Math.round(30 + (options.size ?? 112) * .45) : 74
      return h('figure', { 'data-variant': variant, title: variant === 'portrait' ? t('avatarMotionHint') : undefined },
        h(Avatar, { key: demo.name, avatar: art, size, mood: demo.name }),
        h('figcaption', null, t(variant === 'pet' ? 'desktopPet' : 'chatPortrait')))
    }
    return h('div', { className: 'mb-avatars', 'aria-busy': busy },
      h('div', { className: 'mb-avatar-heading' }, h('h3', null, t('avatarCharacter')),
        available && item.reactive && (avatar.motion || petMotion) ? h('label', null, t('avatarDemo'),
          h('select', { 'data-memory': 'avatar-demo', value: demo.name,
            onChange: e => preview({ name: e.target.value }) },
            choices.map(name => h('option', { key: name, value: name }, t('avatar.' + name))))) :
          available && h('small', null, t('avatarStill'))),
      h('div', { className: 'mb-avatar-grid', role: 'group', 'aria-label': t('avatarCharacter') },
        items.map(row => h('button', { key: row.id, type: 'button', 'data-memory': 'avatar-' + row.id,
          'aria-pressed': selected === row.id, disabled, title: label(row), onClick() {
            reset()
            if (selected !== row.id) void run('avatars', { op: 'select', id: row.id })
          } }, h('img', { alt: '', width: 40, height: 40, src: row.preview }),
          h('span', null, label(row)), selected === row.id && icon('check')))),
      active && h('div', { className: 'mb-avatar-demo' },
        sample('portrait', available ? avatar : { idle: item.preview }),
        sample('pet', available && { ...pet, motion: petMotion })),
      h('div', { className: 'mb-look-options' },
        h(Toggle, { name: 'avatarMotion', checked: motion, disabled, leading: icon('motion'),
          hint: avatar.reduced && t('avatarReduced'),
          onChange(value) { reset(); void run('avatars', { op: 'motion', value }) } }),
        status?.available && h(PetSettings, { Toggle, locked: disabled, data: status, options, draft, setDraft })),
      notice && h('small', { role: 'status' }, notice),
      h(Problem, { error: failed || petError || statusError }),
      h('details', { className: 'mb-avatar-manage' },
        h('summary', { 'data-memory': 'avatar-manage' }, t('avatarManage')),
        h('div', { className: 'mb-avatar-tools' },
          h('strong', null, label(item)),
          h('small', null, item.author, ' · ', item.license),
          item.local && remove !== selected && h('button', { type: 'button', disabled, 'data-memory': 'avatar-remove',
            onClick: () => confirm(selected) }, t('avatarRemove'))),
        remove === selected && h('div', { className: 'mb-avatar-tools' },
          h('small', null, t('avatarRemoveHint')),
          h('button', { type: 'button', disabled, onClick: reset }, t('avatarKeep')),
          h('button', { type: 'button', disabled, 'data-memory': 'avatar-confirm', onClick() {
            loaded.clear()
            reset()
            void run('avatars', { op: 'remove', id: selected })
          } }, t('avatarRemove'))),
        h('input', { hidden: true, ref: input, type: 'file', accept: '.zip', 'data-memory': 'avatar-file',
          disabled, onChange: upload }),
        h('div', { className: 'mb-avatar-tools' },
          h('button', { type: 'button', disabled, 'data-memory': 'avatar-import',
            onClick: () => input.current.click() }, t('avatarImport')),
          h('small', null, t('avatarFormat'))),
        Catalog && h(Catalog, { items, disabled, active, updated() { loaded.clear(); reset() } }),
        h('details', null, h('summary', null, t('avatarCreate')),
          h('small', null, t('avatarSkill')))))
  }

  return { Avatar, Still, Sidebar, Settings, useAvatar, useMood, mood, reaction, connectPet,
    syncPet: () => syncPet?.() }
}
