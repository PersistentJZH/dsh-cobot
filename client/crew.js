export function createCrew({ ctx, React, h, t, date, mobile, Markdown, createReplyText, Problem, useView, useAction, call, avatars, createComposerMenus,
  openCrew, openCoBot, openHub, createCrewForms, crewTargets, createMentions, hasFileMention, explain, comicPortraits = {} }) {
  const { useState, useRef, useLayoutEffect } = React
  const { reveal, ReplyText } = createReplyText({ React, h, Markdown })
  const Body = React.memo(Markdown)
  const label = (key, args) => t('crew.' + key, args)
  const normalize = value => value.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase()
  const tagKey = value => normalize(value).replace(/^[#\s]+/u, '')
  // Keep unsent text and attachments local to this connection. A room switch, opening the
  // task center or a temporary panel unmount must not overwrite the draft.
  const drafts = new Map()
  const folded = new Set()
  const generation = ctx?.connection?.generation
  if (generation) ctx.effect(() => generation.subscribe(() => { drafts.clear(); folded.clear() }))
  async function request(action, params) {
    const result = await call('cobot', { op: 'crew', action, ...params })
    if (action === 'remove') { drafts.delete(params.room); folded.delete(params.room) }
    return result
  }
  const enter = id => id === 'cobot' ? openCoBot() : openCrew('chat', id)
  const find = (bots, id) => bots.find(b => b.id === id)
  const AccessState = React.createContext(null)
  const shapes = {
    tree: 'M9 3h6v5H9Zm3 5v5M5 16v-3h14v3M2 16h6v5H2zm14 0h6v5h-6z',
    settings: 'M10 2h4l.6 2.7 2.3 1.4 2.7-.8 2 3.4-2.1 2v2.6l2.1 2-2 3.4-2.7-.8-2.3 1.4L14 22h-4l-.6-2.7-2.3-1.4-2.7.8-2-3.4 2.1-2v-2.6l-2.1-2 2-3.4 2.7.8 2.3-1.4ZM15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0',
    controls: 'M3 7h3m4 0h11M3 17h11m4 0h3M10 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0M18 17a2 2 0 1 1-4 0 2 2 0 1 1 4 0',
    pause: 'M8 5v14M16 5v14', play: 'M6 4l13 8-13 8z',
    done: 'M4 12l5 5L20 6', down: 'M6 9l6 6 6-6',
    back: 'M15 5l-7 7 7 7', right: 'M9 6l6 6-6 6', close: 'M6 6l12 12M6 18 18 6',
    plus: 'M5 12h14M12 5v14', up: 'M12 20V4m-7 7 7-7 7 7', stop: 'M6 6h12v12H6z',
    running: 'M21 12a9 9 0 1 1-9-9',
    search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0ZM15 15l6 6',
    pin: 'M12 17v5M6 17h12v-1c0-2-3-3-3-5V5l2-2H7l2 2v6c0 2-3 3-3 5z',
    at: 'M16 8v5a2.5 2.5 0 0 0 5 0v-1a9 9 0 1 0-4.5 7.8M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0',
    file: 'M5 3h9l5 5v13H5zM14 3v6h5M9 13h6m-6 4h4',
    enter: 'M20 5v10H4m5-5-5 5 5 5',
    image: 'M5 3h14a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2ZM3 17l4-4 4 4 6-7 4 5M11 8a2 2 0 1 0-4 0 2 2 0 0 0 4 0Z',
    reply: 'M9 5 3 11l6 6v-4c6 0 9 1 12 6 0-7-3-10-12-10Z',
    tasks: 'M9 5H5a2 2 0 00-2 2v12a2 2 0 002 2h14a2 2 0 002-2V7a2 2 0 00-2-2h-4M9 3h6v5H9zM8 14l3 3 5-6',
    list: 'm3 6 1.5 1.5 3-3M11 6h10m-18 6 1.5 1.5 3-3M11 12h10m-18 6 1.5 1.5 3-3M11 18h10',
    terminal: 'm4 5 7 7-7 7m9-1h8',
    clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2',
    apps: 'M8 7V3m8 4V3M5 7h14M7 7v5a5 5 0 0 0 10 0V7m-5 10v4',
    skills: 'M10 4q0 8 8 8-8 0-8 8 0-8-8-8 8 0 8-8ZM19 2v6m-3-3h6',
    folder: 'M3 6q0-2 2-2h5l3 3h6q2 0 2 2v9q0 2-2 2H5q-2 0-2-2z',
    memory: 'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14',
    pane: 'M5 4h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V6q0-2 2-2M15 4v16',
    branch: 'M6 3v12m0 0a3 3 0 1 0 0 6 3 3 0 1 0 0-6Zm12-6a3 3 0 1 0 0-6 3 3 0 1 0 0 6ZM6 15c8 0 12-1 12-6',
    edit: 'M4 20l4-1L21 6l-3-3L5 16zM15 6l3 3', forward: 'M3 19q1-13 10-11V3l8 8-8 8v-5q-7-1-10 5Z',
    trash: 'M4 6h16M9 6V3h6v3M6 6l1 15h10l1-15M10 10v7M14 10v7',
    more: 'M5 12h.01M12 12h.01M19 12h.01',
    bot: 'M12 3v4M5 7h14q2 0 2 2v9q0 2-2 2H5q-2 0-2-2V9q0-2 2-2M8 12v3M16 12v3',
    group: 'M9 12a4 4 0 100-8 4 4 0 000 8M2 21v-2q0-4 7-4t7 4v2M16 4q6 3 0 7M18 15q4 0 4 5',
  }
  function icon(name, size = 17) {
    const svg = { width: size, height: size, viewBox: '0 0 24 24', 'aria-hidden': true }
    if (name === 'feishu') return h('svg', svg,
      h('path', { fill: '#16c69e', d: 'M3 4c3.2 8 9 10 16 7-7 7-17 2-16-7Z' }),
      h('path', { fill: '#3077f0', d: 'M1 8c4.4 7.4 11.8 9.1 18 3.4l-6 7Q11 21 8 20L1 17Z' }),
      h('path', { fill: '#12b7ea', d: 'M9 12 17 3q1-1.4 3 .2l3 3-2 .3Q18 7 17 9l-3 4Z' }))
    if (name === 'github') return h('svg', { ...svg, fill: 'currentColor' }, h('path', { d: 'M12 .5a11.8 11.8 0 0 0-3.74 23c.6.1.81-.26.81-.57v-2.2c-3.3.74-4-1.39-4-1.39-.54-1.36-1.31-1.72-1.31-1.72-1.08-.74.08-.72.08-.72 1.19.08 1.82 1.22 1.82 1.22 1.06 1.8 2.78 1.28 3.46.98.11-.76.42-1.29.76-1.59-2.64-.3-5.41-1.31-5.41-5.86 0-1.29.46-2.35 1.22-3.18-.12-.3-.53-1.51.12-3.15 0 0 1-.32 3.26 1.21a11.5 11.5 0 0 1 5.94 0c2.26-1.53 3.26-1.21 3.26-1.21.65 1.64.24 2.85.12 3.15.76.83 1.22 1.89 1.22 3.18 0 4.56-2.78 5.56-5.42 5.86.42.36.8 1.1.8 2.21v3.21c0 .31.22.67.82.56A11.8 11.8 0 0 0 12 .5Z' }))
    return h('svg', { ...svg, fill: 'none', stroke: 'currentColor',
      strokeWidth: name === 'more' ? 2.8 : 1.75, strokeLinecap: 'round', strokeLinejoin: 'round' },
      h('path', { d: shapes[name] }))
  }
  function tool(action, glyph, title, onClick, props) {
    return h('button', { type: 'button', 'data-memory': 'crew-' + action, className: 'mb-crew-tool',
      title, 'aria-label': title, onClick, ...props }, icon(glyph))
  }

  // Static, local portraits. Only the primary assistant uses the selected CoBot artwork.
  function portrait(id) {
    const path = (fill, d) => h('path', { d, fill })
    const dot = (cx, cy, rx, ry, fill) => h('ellipse', { cx, cy, rx, ry, fill })
    const white = '#fffdf5', ink = '#303045'
    const eyes = (gap, top, wide = 2) => [-1, 1].map(sign => {
      const x = 24 + sign * gap
      return h('g', { key: sign }, dot(x, top, wide, wide + .6, ink), dot(x - .5, top - .9, wide * .31, wide * .31, white))
    })
    const mouth = (y, pink = '#ffaf9a') => h('g', { transform: 'translate(0 ' + y + ')' },
      dot(12, 0, 2.55, 1.4, pink), dot(36, 0, 2.55, 1.4, pink),
      path(ink, 'M21.4 0Q21.4-1 24-1T26.6 0Q26.6 1.1 24 2.5Q21.4 1.1 21.4 0'),
      h('path', { d: 'M20 3.5q2 2.7 4 0q2 2.7 4 0M24 2v1.5', fill: 'none', stroke: ink, strokeWidth: 1.75, strokeLinecap: 'round' }))
    switch (id) {
      case 2: return h('g', null,
        path('#50cbb5', 'M6 21Q5 5 9 6Q12 6 18 12Q24 11 30 12Q36 6 39 6Q43 5 42 21C51 36 39 42 24 42C9 42-3 36 6 21'),
        path('#ffd2b9', 'M9 17L10 10L15 14ZM39 17L38 10L33 14Z'),
        path('#2ca693', 'M17 12L21 12Q21 24 17 12M22 12H26Q24 28 22 12M27 12H31Q27 24 27 12'),
        path(white, 'M10 39Q14 36 17 31C20 25 28 25 31 31Q34 36 38 39Q25 45 10 39'),
        h('path', { d: 'M7 28L2 27M7 31L2 32M41 28L46 27M41 31L46 32', stroke: '#2ca693', strokeWidth: 1.65 }),
        eyes(8, 25.5), mouth(29.3))
      case 3: return h('g', null,
        path('#9e80e5', 'M5 19Q5 13 4 8Q5 4 15 10Q24 6 33 10Q43 4 44 8Q43 13 43 19C49 35 38 43 24 43C10 43-1 35 5 19'),
        path('#7455bd', 'M4 25Q8 25 12 31L16 42Q3 39 4 25M44 25Q40 25 36 31L32 42Q45 39 44 25'),
        path(white, 'M24 19C19 10 7 13 7 23C7 29 12 32 15 33L14 41Q24 45 34 41L33 33C36 32 41 29 41 23C41 13 29 10 24 19'),
        dot(16, 24, 5.3, 5.7, '#7455bd'), dot(32, 24, 5.3, 5.7, '#7455bd'), eyes(8, 24, 3.5),
        path('#ffb234', 'M20.6 28Q24 24.8 27.4 28L24 33Z'),
        h('path', { d: 'M18 35l2 1.8 2-1.8M26 35l2 1.8 2-1.8M22 39l2 1.6 2-1.6', fill: 'none', stroke: '#9e80e5', strokeWidth: 1.55 }))
      case 4: return h('g', null,
        path('#ffce64', 'M12 12C14 10 19 8 24 8C29 8 34 10 36 12Q41 18 42 28C45 38 35 42 24 42C13 42 3 38 6 28Q7 18 12 12'),
        path('#c58743', 'M14 10C8 7 0 18 1.5 26Q3 32 8 29Q12 26 14 10M34 10C40 7 48 18 46.5 26Q45 32 40 29Q36 26 34 10'),
        path(white, 'M13 39C10 31 18 27 24 27C30 27 38 31 35 39Q24 45 13 39'),
        eyes(8, 25), path('#ff9886', 'M21 34Q24 33 27 34Q27 44 21 34'), mouth(29.5), dot(24, 29.5, 3.4, 2.45, ink))
      case 5: return h('g', null,
        path('#ff86ad', 'M10 21C5 6 10 2 13.5 2Q20 2 21 17Q24 16 27 17Q30 1 37 3C43 5 41 14 38 21Q44 25 43 33C42 41 33 44 24 44C15 44 6 41 5 33Q4 25 10 21'),
        path('#ffd9df', 'M13 19Q8 5 14 6Q17 7 17.4 18ZM31 18Q33 6 37 7Q40 8 35 20Z'),
        path(white, 'M13 42C14 37 18 35 20 32Q24 28 28 32C30 35 34 37 35 42Q24 46 13 42'),
        eyes(7.5, 28.7), mouth(31.4, '#e95489'))
      default: return h('g', null,
        path('#ff924b', 'M6 22Q3 10 6 5Q8 3 19 12Q24 11 29 12Q40 3 42 5Q45 10 42 22L45 29Q46 31 43 32Q40 39 26 43Q24 44 22 43Q8 39 5 32Q2 31 3 29Z'),
        path('#e86b37', 'M9 18Q7 13 8 9Q12 10 15 14ZM39 18Q41 13 40 9Q36 10 33 14Z'),
        path(white, 'M3 31C6 26 14 26 19 30Q24 35 29 30C34 26 42 26 45 31Q43 34 38 37Q31 42 24 43Q17 42 10 37Q5 34 3 31'),
        path(white, 'M11.5 20Q13 16.5 16.5 18Q17 20.5 11.5 20M36.5 20Q35 16.5 31.5 18Q31 20.5 36.5 20'),
        eyes(8.6, 24.7), mouth(29.8))
    }
  }

  function Face({ bot, group, bots, size = 32 }) {
    if (bot?.id === 'cobot') return h(avatars.Still, { size })
    const props = { 'aria-hidden': true, style: { width: size, height: size } }
    if (group) return h('span', { ...props, className: 'mb-crew-cluster' },
      group.members.slice(0, 4).map(id => h(Face, { key: id, size: Math.floor(size * .45), bot: find(bots, id) })))
    const face = { ...props, className: 'mb-crew-face', 'data-avatar': bot?.avatar }
    const src = comicPortraits[bot?.avatar]
    if (src) return h('img', { ...face, src, alt: '', draggable: false })
    return h('svg', { ...face, viewBox: '0 0 48 48' }, portrait(bot?.avatar))
  }

  const { Modal, Dialog, Access, Editor, BotNote, RemoveBots, CleanupDialog } = createCrewForms({ RoomMemory, React, h, t, label, Face, Problem, useView, useAction, request, enter,
    openHub, openCoBot, openCrew, tool, icon, MainWorkspaces, date, explain,
    notify: text => ctx?.get?.('contextMenus')?.notify(text),
    portraitIds: [1, 2, 3, 4, 5, ...Object.keys(comicPortraits).map(Number)] })
  function ActionMenu({ title, menuLabel = title, glyph, control, items, choose, room }) {
    const id = React.useId()
    const trigger = useRef(null)
    const menu = useRef(null)
    const [expanded, expand] = useState(false)
    function dismiss() {
      menu.current.hidePopover()
      trigger.current.focus({ preventScroll: true })
    }
    function move(event) {
      const node = menu.current
      const open = node.matches(':popover-open')
      const key = event.key
      if (open && key === 'Tab' && node.contains(event.target)) return dismiss()
      if (!['ArrowUp', 'ArrowDown'].includes(key) && !(open && ['Home', 'End', 'Escape'].includes(key))) return
      event.preventDefault()
      event.stopPropagation()
      if (key === 'Escape') return dismiss()
      if (!open) trigger.current.click()
      const entries = [...node.children]
      const index = entries.indexOf(event.target)
      const next = key === 'Home' ? 0 : key === 'End' ? entries.length - 1 :
        key === 'ArrowDown' ? (index + 1) % entries.length : index <= 0 ? entries.length - 1 : index - 1
      entries[next].focus()
    }
    return h(React.Fragment, null,
      h('button', { type: 'button', ref: trigger, 'data-memory': control, 'data-room': room,
        className: room ? 'mb-launch-actions' : undefined, title, 'aria-label': title,
        'aria-haspopup': 'menu', 'aria-expanded': expanded, 'aria-controls': id, popoverTarget: id, onKeyDown: move }, icon(glyph, 18)),
      h('div', { id, ref: menu, role: 'menu', popover: 'auto', className: 'mb-crew-create-menu',
        'aria-label': menuLabel, onKeyDown: move,
        onToggle: e => {
          const node = e.currentTarget
          const open = node.matches(':popover-open')
          expand(open)
          if (open && !node.contains(document.activeElement)) node.firstElementChild.focus()
        },
        onBlur: e => {
          if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget) && e.relatedTarget !== trigger.current)
            e.currentTarget.hidePopover()
        } },
        items.map(({ key, glyph, text, blocked, dialog = true }) => h('button', { key, type: 'button', role: 'menuitem', tabIndex: -1,
          'data-memory': 'crew-' + key, 'aria-haspopup': dialog ? 'dialog' : undefined,
          'aria-disabled': !!blocked || undefined, 'aria-description': blocked || undefined,
          className: key === 'row-remove' ? 'mb-crew-danger' : undefined, onClick: () => {
            if (blocked) return
            dismiss()
            choose(key)
          } }, icon(glyph, 17), h('span', null, text, blocked && h('small', { 'aria-hidden': true }, blocked))))))
  }
  function CreateMenu({ choose }) {
    return h(ActionMenu, { title: label('newbot') + ' / ' + label('newgroup'), menuLabel: label('start'),
      glyph: 'plus', control: 'crew-start', choose, items: [
        { key: 'newbot', glyph: 'bot', text: label('newbot') }, { key: 'newgroup', glyph: 'group', text: label('newgroup') },
      ] })
  }
  function BotMenu({ bot, blocked, choose, cleanup }) {
    return h(ActionMenu, { title: label('rowActions', { name: bot.name }), glyph: 'more', control: 'crew-room-actions',
      room: bot.id, choose: key => choose(key, bot.id), items: [
        { key: 'row-settings', glyph: 'settings', text: label('rowSettings'), dialog: bot.id !== 'cobot' },
        ...(cleanup ? [{ key: 'row-cleanup', glyph: 'clock', text: label('cleanup') }] : []),
        { key: 'row-remove', glyph: 'trash', text: label('rowRemove'), blocked },
      ] })
  }
  // Only the sidebar lacks the full member list and workspace choices.
  function CreateDialog({ kind, include, close, created }) {
    const { data, error } = useView('cobot', { op: 'crew', action: 'list' }, 5000)
    return h(Dialog, { modal: { kind, include }, data, error, close, created })
  }
  function BotSelection({ bots, renderRooms, tag, close, created, removed, removing }) {
    const [ids, select] = useState(() => new Set())
    const [modal, open] = useState()
    // Keep checks on identities, not positions: live replies reorder the sidebar.
    const selected = bots.filter(bot => ids.has(bot.room))
    const count = selected.length
    const all = count > 0 && count === bots.length
    const selectAll = label(all ? 'clearSelection' : 'selectAll')
    const scope = tag && label('selectTag', { tag })
    const members = label('chooseMembers', { count })
    function toggle(id, checked) {
      select(previous => {
        const next = new Set(previous)
        if (checked) next.add(id)
        else next.delete(id)
        return next
      })
    }
    function escape(event) {
      if (event.key !== 'Escape' || modal) return
      event.preventDefault()
      event.stopPropagation()
      close()
    }
    function pick(room, name, description) {
      return h('input', { type: 'checkbox', className: 'mb-bot-check', 'data-memory': 'crew-select-bot', value: room,
        'aria-label': name, 'aria-description': description, checked: ids.has(room), onChange: event => toggle(room, event.target.checked) })
    }
    return h('section', { className: 'mb mb-bot-selection', 'aria-label': label('selectBots'), onKeyDown: escape },
      h('div', { className: 'mb-launch-label' },
        h('label', { title: scope ? selectAll + ' · ' + scope : selectAll },
          h('input', { type: 'checkbox', className: 'mb-bot-check', 'data-memory': 'crew-select-all', autoFocus: true,
            'aria-label': selectAll, 'aria-description': scope, checked: all, disabled: !bots.length,
            ref: node => { if (node) node.indeterminate = count > 0 && !all },
            onChange: () => select(new Set(all ? [] : bots.map(bot => bot.room))) }),
          h('span', { role: 'status' }, label('selectedBots', { count }))),
        tool('select-group', 'group', label('newgroup'), () => open({ kind: 'newgroup', include: selected.map(bot => bot.room) }),
          { 'aria-haspopup': 'dialog', title: label('newgroup') + ' · ' + members, 'aria-description': members, disabled: count < 2 || count > 6 }),
        tool('select-remove', 'trash', label('rowRemove'), () => open({ kind: 'remove', targets: selected }),
          { 'aria-haspopup': 'dialog', disabled: !count }),
        tool('select-cancel', 'close', t('cancel'), close)),
      renderRooms(pick),
      (!bots.length || count > 6) && h('small', { role: 'status' }, !bots.length ? label('empty') : members),
      modal?.kind === 'newgroup' && h(CreateDialog, { ...modal, close: () => open(), created }),
      modal?.kind === 'remove' && h(RemoveBots, { targets: modal.targets, bots, start: () => removing(true), done: close,
        close() { removing(false); open() },
        removed(id) { toggle(id, false); removed(id) } }))
  }
  function Top({ title, back = () => openCrew('list'), children }) {
    return h('header', { className: 'mb-crew-head' }, tool('back', 'back', t('back'), back),
      h('h2', { dir: 'auto' }, title), children)
  }
  const reviewHint = reason => t('worktree.' + (reason === 'wrongBranch' ? 'state.wrongBranch' : reason))
  function taskPreview({ taskState, attentionCount, reviewReason } = {}) {
    if (!taskState || attentionCount > 1) return attentionCount && t('center.attentionCount', { count: attentionCount })
    if (taskState === 'blocked' && reviewReason) return label('task.blocked') + ' · ' + reviewHint(reviewReason)
    return taskState === 'running' ? t('running') : label('task.' + taskState)
  }
  function roomFilter(query) {
    const keyword = normalize(query)
    const tag = tagKey(query)
    return row => !keyword || row.tags?.some(value => tagKey(value).includes(tag)) ||
      (!keyword.startsWith('#') && normalize(row.name + ' ' + (row.role || row.goal || '')).includes(keyword))
  }
  function Directory({ data }) {
    const [creating, create] = useState()
    const [query, search] = useState('')
    const { bots, groups, readOnly } = data
    const recent = new Map(data.recent?.map(m => [m.room, m]))
    const matches = roomFilter(query)
    function section(group, rooms, title, page) {
      const list = rooms.filter(matches)
      if (!list.length && query.trim()) return null
      return h('section', null,
        h('div', { className: 'mb-crew-line' }, h('h3', null, label(title)),
          !readOnly && tool(page, 'plus', label(page), () => create(page), { 'aria-haspopup': 'dialog' })),
        list.map(room => {
          const latest = recent.get(room.id)
          const tags = room.tags?.map(value => '#' + value).join('  ')
          return h('button', { key: room.id, type: 'button', 'data-memory': 'crew-room', 'data-room': room.id,
            className: 'mb-crew-item', onClick: () => enter(room.id) },
            h(Face, { group: group && room, bot: group ? null : room, bots, size: 40 }),
            h('span', { className: 'mb-crew-grow' },
              h('span', { className: 'mb-crew-room-name' }, h('span', { dir: 'auto' }, room.name),
                tags && h('small', { title: tags, dir: 'auto' }, tags)),
              h('small', { dir: 'auto', 'data-attention': !!latest?.attentionCount || undefined },
                taskPreview(latest) || latest?.text ||
                (latest?.imageCount ? '[' + label('image') + ']' : group ? room.goal || label('count', { count: room.members.length })
                : room.id === 'cobot' ? label('primary') : room.role || room.instructions))),
            !!latest?.at && h('time', { title: date(latest.at) }, shortDate(latest.at)), icon('right', 15))
        }),
        !list.length && h('small', null, label('emptyGroup')))
    }
    const rooms = [section(false, bots, 'bots', 'newbot'), section(true, groups, 'groups', 'newgroup')]
    return h(React.Fragment, null,
      h(Top, { title: label('list'), back: () => openCoBot() },
        !readOnly && tool('cleanup', 'clock', label('cleanup'), () => create('cleanup'), { 'aria-haspopup': 'dialog' }),
        tool('library', 'memory', label('library'), () => openHub('manage'))),
      h('div', { className: 'mb-crew-body' },
        h('input', { type: 'search', 'aria-label': label('search'), placeholder: label('search'),
          value: query, onChange: e => search(e.target.value) }),
        rooms[0], rooms[1], !rooms.some(Boolean) && h('small', null, label('empty')),
        readOnly && h('small', null, t('error.read_only'))),
      creating === 'cleanup' ? h(CleanupDialog, { close: () => create(), readOnly }) :
        creating && h(Dialog, { modal: { kind: creating }, data, close: () => create() }))
  }
  function shortDate(at) {
    const date = new Date(at)
    return date.toDateString() === new Date().toDateString()
      ? date.toLocaleTimeString(t('language'), { hour: '2-digit', minute: '2-digit' })
      : date.toLocaleDateString(t('language'), { month: 'short', day: 'numeric' })
  }

  function ProfileText({ text, kind }) {
    const ref = useRef(null)
    const [expanded, expand] = useState(false)
    const [clipped, clip] = useState(false)
    useLayoutEffect(() => {
      const node = ref.current
      if (!node || expanded) return
      function measure() { clip(node.scrollHeight > node.clientHeight + 1) }
      measure()
      const observer = new ResizeObserver(measure)
      observer.observe(node)
      return () => observer.disconnect()
    }, [text, expanded])
    if (!text) return null
    return h(React.Fragment, null,
      h('p', { className: 'mb-profile-text', ref, dir: 'auto', 'data-collapsed': !expanded || undefined }, text),
      (clipped || expanded) && h('button', { type: 'button', className: 'mb-profile-more',
        'data-memory': 'crew-more-' + kind, 'aria-expanded': expanded, onClick: () => expand(!expanded) },
        label(expanded ? 'showLess' : 'showMore'), icon('right', 13)))
  }

  function ProfileList({ items, kind, render }) {
    const [expanded, expand] = useState(false)
    return h(React.Fragment, null,
      h('ul', null, (expanded ? items : items.slice(0, 3)).map(item => h('li', { key: item.id }, render(item)))),
      items.length > 3 && h('button', { type: 'button', className: 'mb-profile-more',
        'data-memory': 'crew-more-' + kind, 'aria-expanded': expanded, onClick: () => expand(!expanded) },
        expanded ? label('showLess') : label('moreItems', { count: items.length - 3 }), icon('right', 13)))
  }

  function PetAlerts({ bot, readOnly }) {
    const { run, busy, error } = useAction('cobot')
    const title = label('petAlerts')
    const hint = React.useId()
    const disabled = busy || readOnly
    return h('section', null,
      h('label', { className: 'mb-switch-row' },
        h('span', null, title),
        h('input', { type: 'checkbox', role: 'switch', 'aria-label': title, 'aria-describedby': hint,
          'data-memory': 'crew-petAlerts', name: 'petAlerts', checked: !bot.petMuted, disabled,
          onChange: e => !disabled && run('cobot', { op: 'crew', action: 'petAlerts', room: bot.id, enabled: e.target.checked }) })),
      h('small', { id: hint }, label('petAlertsHint')),
      error && h('small', { role: 'alert' }, explain(error)))
  }

  function RoomMemory({ room, value, readOnly }) {
    const { run, busy, error } = useAction('cobot')
    const title = label('autoMemory')
    const issue = error || (value.error && { code: value.error })
    return h(React.Fragment, null,
      h('label', { className: 'mb-switch-row', title: label('autoMemoryHint') },
        h('span', null, title),
        h('input', { type: 'checkbox', role: 'switch', 'aria-label': title, 'data-memory': 'crew-autoMemory',
          name: 'autoMemory', checked: value.enabled, disabled: busy || readOnly,
          onChange: e => run('cobot', { op: 'crew', action: 'autoMemory', room, enabled: e.target.checked }) })),
      value.enabled && value.paused ? h('small', null, label('autoMemoryPaused')) :
        value.running ? h('small', { role: 'status' }, label('autoMemoryBusy')) :
          issue && h('small', { role: 'alert' }, explain(issue)))
  }

  // Keep the editors mounted while folded so drafts survive navigation within this bot.
  function Section({ id, icon: glyph, title, summary, children, onExpand }) {
    const { open, toggle, visible } = React.useContext(AccessState)
    const expanded = !!open[id]
    const region = React.useId()
    const item = useRef(null)
    const reveal = useRef(false)
    useLayoutEffect(() => { onExpand?.(visible && expanded) }, [visible, expanded, onExpand])
    useLayoutEffect(() => {
      if (expanded && reveal.current) item.current?.scrollIntoView({ block: 'nearest' })
      reveal.current = false
    }, [expanded])
    return h('div', { className: 'mb-crew-capability', 'data-id': id, ref: item },
      h('button', { type: 'button', className: 'mb-capability-toggle', 'data-memory': 'crew-' + id,
        'aria-expanded': expanded, 'aria-controls': region, onClick: () => { reveal.current = !expanded; toggle(id) } },
        icon(glyph), h('span', null, title),
        h('small', { dir: 'auto' }, typeof summary === 'function' ? summary(expanded) : summary), icon('down', 15)),
      h('div', { className: 'mb-capability-body', hidden: !expanded, id: region }, children))
  }

  function Overview({ room, data, settings, close, overview, Automations, open, toggle, hidden }) {
    const region = React.useId()
    const [editing, edit] = useState(false)
    const trigger = useRef(null)
    useLayoutEffect(() => {
      if (!editing && trigger.current) {
        trigger.current.focus({ preventScroll: true })
        trigger.current = null
      }
    }, [editing])
    function configure(event) {
      trigger.current = event?.currentTarget
      edit(true)
    }
    const main = room.id === 'cobot'
    const title = main ? t('assistantSettings') : label('botInfo')
    return h('aside', { className: 'mb-crew-info mb-crew-overview', hidden, 'aria-label': label('overview') },
      h('div', { className: 'mb-crew-line mb-profile-bar', hidden: editing },
        h('button', { type: 'button', 'data-memory': 'crew-identity', className: 'mb-crew-identity',
          'aria-label': title + ' · ' + room.name, title, onClick: settings },
          h(Face, { bot: room, size: 36 }),
          h('span', null, h('strong', { dir: 'auto' }, room.name),
            room.role && h('small', { dir: 'auto', title: room.role }, room.role))),
        tool('settings', 'settings', title, settings, main && { 'data-memory': 'chat-settings' }),
        tool('close', 'close', t('log.close'), close)),
      h('div', { className: 'mb-overview-body', hidden: editing }, overview?.all,
        h('section', { className: 'mb-capabilities' },
          h('button', { type: 'button', className: 'mb-overview-label', 'data-memory': 'crew-capabilities', 'aria-expanded': !open.folded,
            'aria-controls': region, onClick: () => toggle('folded') },
            icon('controls'), label('capabilities'), icon('down', 15)),
          h('div', { id: region, hidden: !!open.folded },
            h(AccessState.Provider, { value: { open, toggle, visible: !hidden && !editing && !open.folded } },
              h(Access, { room, data, Section }),
              h(Automations.Inline, { owner: room.id, name: room.name, readOnly: data.readOnly, Section })))),
        overview?.tree(configure)),
      editing && overview?.policy(() => edit(false)))
  }

  function SettingsTabs({ id, memory, select, changed }) {
    const tab = (isNote, key, name) => h('button', {
      type: 'button', role: 'tab', id: id + key, 'aria-controls': id + key + '-panel',
      'data-memory': 'crew-' + key, 'aria-selected': memory === isNote, tabIndex: memory === isNote ? 0 : -1,
      onClick: () => select(isNote),
    }, label(name), isNote && changed && h('small', null, label('unsaved')))
    function navigate(e) {
      if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(e.key)) return
      e.preventDefault()
      const showMemory = e.key === 'Home' ? false : e.key === 'End' || !memory
      select(showMemory)
      e.currentTarget.children[Number(showMemory)].focus()
    }
    return h('div', { className: 'mb-settings-tabs', role: 'tablist', 'aria-label': label('botInfo'), onKeyDown: navigate },
      tab(false, 'profile-tab', 'profileTab'), tab(true, 'note', 'botNote'))
  }

  function Details({ room, data, members, edit, close, back, inProgress, noteDraft, setNoteDraft, standalone, enterRoom = enter }) {
    const group = !!room.members
    const { readOnly, running, groups, note } = data
    const related = group ? [] : groups.filter(g => g.members.includes(room.id))
    const busy = readOnly || running
    // Opening during a reply still allows independent tag changes. A reply
    // starting later must not replace an editor that already contains a draft.
    const [editor] = useState(!group && !busy)
    const title = label(group ? 'groupInfo' : 'botInfo')
    const tabs = !group && !!note
    const [memory, select] = useState(false)
    const id = React.useId()
    const pane = (key, hidden) => tabs ? { id: id + key + '-panel', role: 'tabpanel', 'aria-labelledby': id + key, hidden } : {}
    const tags = room.tags || []
    const shortcut = (kind, glyph, text) => h('button', { type: 'button', 'data-memory': 'crew-' + kind,
      'aria-haspopup': 'dialog', onClick: () => edit({ kind }) }, icon(glyph), text)
    function heading(text, count, action) {
      return h('div', { className: 'mb-crew-line' },
        h('h3', null, text, count > 0 && h('span', { className: 'mb-profile-count' }, count)), action)
    }
    return h('aside', { className: 'mb-crew-info', 'aria-label': title, 'data-settings': !group || undefined },
      !standalone && h('div', { className: 'mb-crew-line mb-profile-bar' },
        back && tool('overview-back', 'back', label('overview'), back),
        h('h2', null, title), tool('close', 'close', t('log.close'), close)),
      tabs && h(SettingsTabs, { id, memory, select, changed: noteDraft && noteDraft.text !== note.text }),
      h('div', { className: 'mb-profile-body', ...pane('profile-tab', memory) },
        editor ? h(Editor, { data, room, kind: 'bot', close: back }) :
        h('section', { className: 'mb-profile-identity' },
          h('div', { className: 'mb-crew-line' },
            h(Face, { bot: group ? null : room, group: group && room, bots: data.bots, size: 44 }),
            h('div', { className: 'mb-crew-grow' }, h('h3', { dir: 'auto', title: room.name }, room.name),
              room.role && h('small', { dir: 'auto', title: room.role }, room.role)),
            !readOnly && tool('edit', 'edit', label(group ? 'editGroup' : 'editBot'),
              () => edit({ kind: group ? 'group' : 'bot' }), { disabled: busy, 'aria-haspopup': 'dialog' })),
          h(ProfileText, { text: group ? room.goal : room.instructions, kind: 'intro' }),
          (!readOnly || !!tags.length) && h('div', { className: 'mb-crew-room-tags', 'aria-label': label('tags') },
            tags.slice(0, readOnly ? tags.length : 3).map(tag =>
              h('span', { key: tag, title: tag, dir: 'auto' }, tag)),
            !readOnly && h('button', { type: 'button', 'data-memory': 'crew-edit-tags', 'aria-haspopup': 'dialog',
              'aria-label': label('editTags'), title: label('editTags'), onClick: () => edit({ kind: 'tags' }) },
              tags.length > 3 && '+' + (tags.length - 3), icon(tags.length ? 'edit' : 'plus', 13),
              !tags.length && label('addTags'))),
          group && h('div', { className: 'mb-profile-actions' },
            shortcut('automations', 'clock', t('auto.title')),
            shortcut('connectors', 'apps', t('connectors.title')))),
        group && h('section', null,
          heading(label('members'), members.length),
          h(ProfileList, { items: members, kind: 'members', render: bot =>
            h('button', { type: 'button', className: 'mb-crew-item', onClick: () => enter(bot.id) },
              h(Face, { bot, size: 26 }), h('span', { dir: 'auto', title: bot.name }, bot.name),
              bot.role && h('small', { dir: 'auto' }, bot.role)) })),
        group && h('section', null,
          heading(label('groupNote'), null, tool('note', 'memory', label('manage'),
            () => edit({ kind: 'note' }), { 'aria-haspopup': 'dialog' })),
          note?.text ? h(ProfileText, { text: note.text, kind: 'note' }) : h('small', null, label('noNote')),
          data.autoMemory && h(RoomMemory, { room: room.id, value: data.autoMemory, readOnly })),
        !group && h(PetAlerts, { bot: room, readOnly }),
        !group && (!readOnly || !!related.length) && h('section', null,
          heading(label('groups'), related.length, !readOnly &&
            tool('newgroup', 'plus', label('newgroup'), () => edit({ kind: 'newgroup', include: ['cobot', room.id] }),
              { 'aria-haspopup': 'dialog' })),
          related.length ? h(ProfileList, { items: related, kind: 'groups', render: g =>
            h('button', { type: 'button', className: 'mb-crew-item', onClick: () => enterRoom(g.id) },
              h(Face, { group: g, bots: data.bots, size: 26 }),
              h('span', { dir: 'auto', title: g.name }, g.name), icon('right', 14)) }) :
            h('small', null, label('emptyGroup'))),
        !readOnly && h('section', { className: 'mb-profile-remove' },
          h('button', { type: 'button', 'data-memory': 'crew-remove', className: 'mb-crew-link mb-crew-danger',
            disabled: busy || !!related.length || inProgress, onClick: () => edit({ kind: 'remove' }) },
            icon('trash', 15), label(group ? 'removeGroup' : 'removeBot')),
          inProgress && h('small', null, t('error.task_in_progress')),
          !!related.length && h('small', null, label('inGroup')))),
      tabs && h('div', { className: 'mb-profile-body mb-bot-memory', ...pane('note', !memory) },
        h(BotNote, { data, room, draft: noteDraft, setDraft: setNoteDraft })))
  }

  const needsReply = phase => ['waiting', 'awaiting_user', 'report_failed'].includes(phase)
  const active = task => needsReply(task?.phase) ||
    ['dispatching', 'executing', 'integrating', 'summarizing', 'stopping'].includes(task?.phase)

  function RoomAction({ target, close, removed }) {
    // Load the selected Bot's live settings and removal guards without changing chats.
    const { data, error } = useView('cobot', { op: 'crew', action: 'chat', room: target.id, limit: 1 }, 2200)
    const room = data?.enabled && data.bots.find(bot => bot.id === target.id && bot.id !== 'cobot')
    const [modal, edit] = useState()
    const [noteDraft, setNoteDraft] = useState()
    const inProgress = !!data?.tasks?.some(active)
    const blocked = room && (data.readOnly ? t('error.read_only') : data.running ? label('replying') :
      data.groups.some(group => group.members.includes(room.id)) ? label('inGroup') : inProgress ? t('error.task_in_progress') : undefined)
    const problem = error || (data && !room ? { code: 'conflict' } : undefined)
    if (target.kind === 'row-remove') {
      return h(Dialog, { modal: { kind: 'remove' }, room: room || target, data: room ? data : undefined,
        error: problem, blocked, close, removed })
    }
    const title = label('botInfo') + ' · ' + (room?.name || target.name)
    function enterRoom(id) { close(); enter(id) }
    return h(Modal, { title, close, ready: !!room, profile: true },
      problem ? h(Problem, { error: problem }) : !room ? h('small', { role: 'status' }, t('loading')) :
        h(Details, { standalone: true, room, data, edit, close, back: close, enterRoom, inProgress, noteDraft, setNoteDraft }),
      room && modal && h(Dialog, { modal, room, data, blocked: modal.kind === 'remove' ? blocked : undefined,
        close: () => edit(), created: enterRoom, removed }))
  }
  const projectName = p => p.title || (p.worktree?.integration ? label('integration') : p.workspaceTitle)
  const toolName = step => (step.kind || step.name) === 'other' && step.tool ? step.tool :
    step.kind ? label('activity.' + step.kind) :
    step.detail?.kind === 'file' ? label('activity.read') :
    step.detail?.kind === 'directory' ? label('listDirectory') :
    step.action === 'list' && step.detail?.scope === 'all' ? label('listAll') :
    step.action === 'list' && step.detail?.scope === 'models' ? label('listModels') :
    step.action === 'list' && step.detail?.scope === 'workspaces' ? label('listWorkspaces') :
    t('chatProgress.' + (step.action ? 'task.' + step.action : 'tool.' + step.name))

  const mergeBlocked = task => task.phase === 'awaiting_user' && !!task.reviewReason
  const hasQuestion = task => task.phase === 'awaiting_user' && !task.reviewReason && !!task.question
  function taskProgress(task) {
    const { projects, phase } = task
    if (mergeBlocked(task)) return label('task.blocked')
    if (phase === 'waiting' && projects.some(p => p.approval)) return t('approvalPending')
    if (task.resuming) return label('task.resuming')
    if (phase === 'cancelled') return t(phase)
    if (needsReply(phase) || ['summarizing', 'integrating', 'dispatching', 'stopping'].includes(phase)) return label('phase.' + phase)
    const count = projects.length
    const done = projects.filter(p => p.status === 'complete').length
    if (projects.some(p => p.status === 'failed')) return t('failed')
    if (projects.some(p => p.status === 'ended')) return t('center.unverified')
    if (phase === 'failed') return t('failed')
    if (!count) return t('running')
    if (count === 1) return t(projects[0].status)
    const issue = projects.find(p => !['complete', 'queued', 'running', 'creating'].includes(p.status))
    if (issue) return t(issue.status)
    return done ? t('worktree.progress', { done, count }) : label('sessionsRunning', { count })
  }

  function TaskLink({ task, showTasks, reference, data, children, answering, status }) {
    if (!task) return h('button', { type: 'button', className: 'mb-crew-task', disabled: true }, t('center.unavailable'))
    const canReference = !data.readOnly && reference && task.canReference
    const question = hasQuestion(task)
    return h('div', { className: 'mb-crew-task-actions' },
      status,
      h('button', { type: 'button', className: 'mb-crew-task', onClick: () => showTasks(task.id, active(task)) },
        icon('tasks', 15), label('viewTask'), icon('right', 13),
        (!reference || !active(task)) &&
          h('small', null, taskProgress(task))),
      canReference && h('button', { type: 'button', 'data-memory': 'crew-reference', className: 'mb-crew-link',
        disabled: answering, onClick: () => reference(task, question ? { locate: true } : undefined) },
        icon('reply', 14), label(answering ? 'answering' : question ? 'answer' : 'reference')),
      children)
  }

  function Progress({ progress, privateRoom }) {
    const { name, action, preparing } = progress || {}
    const status = name ? t('chatProgress.using', { tool: toolName({ name, action }) })
      : preparing ? t('chatProgress.preparing') : t(privateRoom ? 'running' : 'chatProgress.next')
    return h('div', { className: 'mb-progress', 'data-live': true },
      h('div', { className: 'mb-progress-head' }, icon('running', 14), h('span', { role: 'status' }, status)))
  }

  function TaskStatus({ model, showTask, data, away }) {
    const { current, summary, badge } = model
    if (!current.length) return null
    const [first] = current
    if (current.length === 1 && first.attentionProject?.approval) return null
    const waiting = badge === 'attention'
    // Only the chat response carries message IDs. Avoid duplicating the
    // inline status until another turn, queue entry or scroll separates it.
    const latest = data.messages.at(-1)
    if (current.length === 1 && !waiting && !away && !data.queued?.length && !data.running &&
      latest && data.tasks?.some(task => task.id === first.task.id &&
        task.phase === 'executing' && (task.replyId === latest.id ||
          !task.replyId && task.requestId && latest.replyTo === task.requestId && latest.sender !== 'user'))) return null
    let status
    if (current.length === 1 && (mergeBlocked(first.task) || first.task.resuming)) {
      status = taskProgress(first.task)
    } else if (waiting) {
      status = summary
    } else if (current.length === 1 && active(first.task) && first.task.phase !== 'executing') {
      status = label('phase.' + first.task.phase)
    } else {
      status = label(current.length === 1 ? 'taskRunning' : 'tasksRunning', { count: current.length })
    }
    return h('button', { type: 'button', className: 'mb-crew-progress', 'data-memory': 'crew-progress',
      'data-waiting': !!waiting || undefined, onClick: () => showTask(first.task.id, true) },
      icon(waiting ? 'clock' : 'running', 15), h('span', { role: 'status' }, status),
      h('span', null, label('viewProgress'), icon('right', 13)))
  }

  const toolIcons = {
    cobot_workspace: 'folder', cobot_task: 'tasks', cobot_connector: 'apps', cobot_crew: 'group',
    cobot_schedule: 'clock', cobot_notify: 'clock', web_search: 'search', web_fetch: 'file',
    memory_search: 'search', conversation_search: 'search', memory_read: 'memory',
    memory_note: 'edit', memory_skill: 'skills', read: 'file', edit: 'edit', search: 'search',
    shell: 'terminal', test: 'terminal', team: 'group',
  }
  const toolIcon = step => step.detail?.kind === 'file' ? 'file' : step.action === 'list' ? 'list' : toolIcons[step.kind || step.name] || 'apps'

  function toolHint({ detail }) {
    if (!detail) return
    const { path, workspace, query, title, model, offset } = detail
    const text = [path || title || query, workspace, !title && model, offset && label('toolOffset', { offset })].filter(Boolean).join(' · ')
    return text && h('span', { className: 'mb-crew-hint', dir: 'auto', title: text }, text)
  }

  function ToolOutput({ detail: { room, message, id, sessionId, title, model, kind } }) {
    const { data, error } = useView('cobot', { op: 'crew', action: 'toolDetail', room, id,
      ...(sessionId ? { sessionId } : { message }) })
    if (!data) return h('div', { role: 'status' }, error ? label('toolUnavailable') : t('loading'))
    if (!data.parameters && data.output == null && !data.brief && !data.status)
      return h('small', null, label('toolEmpty'))
    return h('div', { className: 'mb-crew-output' },
      data.parameters && h('div', null, h('small', null, label('toolParameters')), h('pre', { dir: 'auto' }, data.parameters)),
      data.brief && h('div', null, h('small', null, label('toolBrief')), h('p', { dir: 'auto' }, data.brief)),
      data.output != null && h('div', null, h('small', null, label('toolOutput')),
        h(kind || sessionId ? 'pre' : 'p', { dir: 'auto' }, data.output || label('toolEmpty'))),
      data.status && h('div', null, h('small', null, label('toolOutput')), t(data.status),
        title && model && h('span', null, ' · ', model)),
      data.nextOffset != null && h('small', null, label('toolNext', { offset: data.nextOffset })))
  }

  function ToolRow({ step }) {
    const [open, expand] = useState(false)
    const { state, detail } = step
    const name = toolName(step)
    const identifier = step.tool || (step.name !== 'other' && step.name)
    const status = step.webProblem
      ? typeof step.webProblem === 'number' ? 'HTTP ' + step.webProblem : label('webProblem.' + step.webProblem)
      : t(state === 'done' ? 'complete' : state)
    const row = h(detail?.id ? 'summary' : 'div', { className: 'mb-crew-operation', 'data-state': state, title: status },
      icon(toolIcon(step), 16), step.retry && h('small', null, label('retry')),
      h('span', { title: name }, name),
      identifier && identifier !== name && h('code', { className: 'mb-crew-tool-id', title: identifier }, identifier),
      toolHint(step),
      state === 'done' ? !detail?.id && h('span', { role: 'img', title: status, 'aria-label': status }, icon('done', 13)) :
        state !== 'waiting' && h('small', { role: 'status' }, state === 'running' && icon('running', 13), status),
      detail?.id && icon('right', 13))
    if (!detail?.id) return row
    return h('details', { className: 'mb-crew-call', onToggle: e => expand(e.currentTarget.open) },
      row, open && h(ToolOutput, { key: state, detail }))
  }

  // Count calls for the summary only. Keep their actual order and outcomes
  // inside the disclosure, even when a retry repeated an earlier operation.
  function CallGroup({ calls, project, delivered }) {
    const counts = new Map()
    for (const step of calls) {
      const name = toolName(step)
      counts.set(name, (counts.get(name) || 0) + 1)
    }
    const running = calls.findLast(step => step.state === 'running')
    const failed = calls.filter(step => step.state === 'failed').length
    const historical = delivered && !running && failed > 0
    const summary = historical ? t(calls.length === 1 ? 'chatProgress.one' : 'chatProgress.calls', { count: calls.length }) :
      [...counts].map(([name, n]) => n > 1 ? name + ' × ' + n : name).join(' · ')
    const interrupted = calls.some(step => step.state === 'ended')
    const title = project ? projectName(project) + ' · ' + summary : summary
    return h('details', { className: project ? 'mb-crew-project' : 'mb-crew-repeat' },
      h('summary', { title },
        icon(running ? 'running' : project ? 'branch' : toolIcon(calls[0]), 15),
        h('span', { dir: 'auto' }, title),
        calls.some(step => step.retry) && h('small', null, label('retried')),
        !!failed && !historical && h('small', { 'data-state': 'failed' }, label('callsFailed', { count: failed })),
        interrupted && h('small', null, label('interrupted')),
        running && h('small', { role: 'status' }, t('running')),
        project && !running && h('small', { 'data-state': project.status },
          project.approval ? t('approvalPending') : project.status === 'ended' ? t('center.unverified') : t(project.status)),
        icon('right', 13)),
      h('div', null, calls.map((step, index) =>
        h(ToolRow, { key: step.detail?.id || index, step }))))
  }

  // A public message is the boundary, regardless of the tools in between.
  function Steps({ steps, delivered }) {
    if (!steps?.length) return null
    const rows = []
    for (let i = 0; i < steps.length;) {
      const start = i
      const step = steps[i++]
      while (i < steps.length && steps[i].afterId === step.afterId) i++
      const key = step.afterId ?? step.detail?.id ?? start
      rows.push(i === start + 1 && !(delivered && step.state === 'failed') ? h(ToolRow, { key, step }) :
        h(CallGroup, { key, calls: steps.slice(start, i), delivered }))
    }
    return h('div', { className: 'mb-crew-steps' }, rows)
  }

  // Project sessions supply their own recent calls, without a shared clock.
  // Keep parallel streams distinct instead of interleaving them by guesswork.
  function ProjectSteps({ task, room }) {
    const projects = task?.projects
    if (!projects?.length) return null
    return projects.filter(p => p.steps?.length).map(p => {
      const calls = p.steps.map(step => step.seq == null ? step : { ...step,
        detail: { room, sessionId: p.sessionId, id: String(step.seq) } })
      const delivered = task.phase === 'delivered'
      return projects.length === 1 ? h(Steps, { key: p.sessionId, steps: calls, delivered }) :
        h(CallGroup, { key: p.sessionId, calls, project: p, delivered })
    })
  }

  function Execution({ room, task, data, showTasks, reference, answering, prompt, detached, usingTool }) {
    const [confirm, ask] = useState(false)
    const { busy, error, run } = useAction('cobot')
    const { id, phase } = task
    const cancellable = task.canCancel && !data.readOnly
    const waiting = needsReply(phase)
    const cancel = async () => {
      if (await run('cobot', { op: 'cancelTask', room, taskId: id })) ask(false)
    }
    const single = task.projects.length === 1 && task.projects[0]
    const runningTool = usingTool || single?.steps?.at(-1)?.state === 'running'
    const status = !prompt && !(phase === 'executing' && runningTool && !task.resuming) &&
      h('span', { className: 'mb-crew-phase', role: 'status' },
        icon(waiting ? 'clock' : 'running', 15), taskProgress(task),
        phase === 'waiting' && single && !single.approval && h('small', null, t(single.status)))
    return h('section', { className: 'mb-crew-execution', 'data-task-id': id, 'data-phase': phase,
      'data-prompt': prompt || undefined, 'data-waiting': waiting || undefined },
      detached && h(Steps, { steps: task.steps }),
      h(ProjectSteps, { task, room }),
      mergeBlocked(task) && h('small', null, reviewHint(task.reviewReason)),
      h(TaskLink, { task, showTasks, data, reference, answering, status },
        cancellable && !confirm && h('button', { type: 'button', className: 'mb-crew-stop',
          'data-memory': 'crew-cancel-task', 'aria-label': t('cancelTask'), title: t('cancelTask'),
          onClick: () => ask(true) }, icon('stop', 13), t('stop'))),
      phase === 'report_failed' && !data.readOnly && h('small', null, label('reportFailedHint')),
      cancellable && confirm && h('div', { className: 'mb-crew-cancel' },
        h('strong', null, t('center.confirmCancel')), h('p', null, t('center.cancelHint')),
        h('button', { type: 'button', disabled: busy, 'data-memory': 'crew-keep-task',
          onClick: () => ask(false) }, t('center.keepTask')),
        h('button', { type: 'button', disabled: busy, 'data-memory': 'crew-confirm-task',
          onClick: cancel }, t('cancelTask'))),
      error && h(Problem, { error }))
  }

  function Message({ message, data, task, link, edit, render, showTasks, follow, pending, continuation, before, steps, usingTool,
    room, protectedRequest, reference, quote, answering, reviewLinks, delivered }) {
    const { id, sender, at, text } = message
    // Waiting for a group reply isn't a message from the room or its next speaker.
    const privateRoom = !!reference
    if (!id && !text && !privateRoom && !link) return null
    const mine = sender === 'user'
    const bot = !mine && find(data.bots, sender)
    const group = !id && !bot && find(data.groups, sender)
    const name = mine ? label('you') : sender === 'reminder' ? label('reminder') : bot?.name || group?.name || label('former')
    const user = mine ? 'user' : 'assistant'
    const working = reference && active(task)
    return h('article', { className: 'mb-crew-row', 'data-who': user, 'data-message-id': id,
      'data-question': answering || undefined,
      'data-continuation': continuation || undefined },
      h('div', { className: 'mb-message', 'data-author': user },
        sender === 'reminder' && tool('reminders', 'clock', t('auto.title'),
          () => edit({ kind: 'automations' }), { 'aria-haspopup': reference ? undefined : 'dialog' }),
        (bot || group) && h('button', { type: 'button', className: 'mb-crew-tool', title: name, 'aria-label': name,
          onClick: () => enter(sender) }, h(Face, { bot, group, bots: data.bots, size: 31 })),
        h('div', { className: 'mb-message-content' },
          !mine && h('div', { className: 'mb-crew-author' }, h('strong', { dir: 'auto' }, name),
            !id && text && data.progress?.preparing && h('span', { role: 'status',
              'aria-label': t('chatProgress.preparing') }, icon('running', 12)),
            !!at && h('time', { title: date(at) }, shortDate(at))),
          !mine && h(Steps, { steps: before, delivered }),
          mine && quote(message),
          mine && !!message.imageCount && h(MessageImages, { message }),
          text && (mine || sender === 'reminder' ? h('div', { className: 'mb-plain', dir: 'auto' }, text) :
            message.reveal ? h(ReplyText, { text, render, running: !id, timing: message.reveal, follow, replyFiles: message.replyFiles }) :
            h(Body, { text, render, running: !id, replyFiles: message.replyFiles })),
          id && sender === room && link && task && reviewLinks?.(task, message.referenceSessionId),
          !mine && h(Steps, { steps, delivered }),
          (privateRoom || link) && !usingTool && (pending || !id && (!text || data.progress?.name)) && (!working || data.progress?.name) &&
            h(Progress, { progress: data.progress, privateRoom }))),
      mine && h(Steps, { steps, delivered }),
      working ? h(Execution, { key: task.id, room, task, data, showTasks, reference, answering,
        usingTool: steps?.at(-1)?.state === 'running' || before?.at(-1)?.state === 'running',
        prompt: hasQuestion(task) && questionRow(message, task, room) }) :
        link && h(React.Fragment, null, reference && h(ProjectSteps, { task, room }),
          h(TaskLink, { task, data, showTasks, reference })),
      !!id && !working && !data.readOnly && h('div', { className: 'mb-crew-controls' },
        text && tool('relay', 'forward', label('relay'), () => edit({ kind: 'relay', message, name })),
        text && tool('remember', 'memory', label('remember'), () => edit({ kind: 'note', message })),
        tool('removeMessage', 'trash', label('removeMessage'), () => edit({ kind: 'removeMessage', message }),
          { disabled: data.running || protectedRequest, ...(protectedRequest && { title: t('error.task_in_progress') }) })))
  }

  // Older pages are fetched only on request. useView discards these as well
  // as the live page when the connection changes or the room is removed.
  function Queued({ entry, room, readOnly, quote, report }) {
    const { busy, run } = useAction('cobot')
    function withdraw() {
      report()
      return run(() => request('withdraw', { room, id: entry.id }).catch(report))
    }
    return h(QueuedMessage, { entry, quote: quote(entry), disabled: busy, onWithdraw: !readOnly && withdraw })
  }

  // A question is a particular bot reply to a particular user request.
  // Recheck both links when loading an older page or refreshing the task.
  function sameQuestion(task, target, room) {
    return !!task && !!task.id && task.id === target.id && (!task.room || task.room === room) && task.canReference &&
      Number.isSafeInteger(task.requestId) && task.requestId > 0 && Number.isSafeInteger(task.replyId) && task.replyId > task.requestId &&
      hasQuestion(task) && task.requestId === target.requestId &&
      task.replyId === target.replyId
  }
  const questionRow = (message, task, room) => message.room === room && message.sender === room &&
    message.id === task.replyId && (message.replyTo === task.requestId || message.referenceTaskId === task.id)

  function History({ room, page, data, edit, render, showTasks, jump, locate, follow, live, reference, quote, question, shown, reviewLinks }) {
    const [expand, show] = useState(false)
    const first = page.messages[0]
    const earlier = jump && !jump.failed && first && Number(jump.origin) < Number(first.id)
    const previous = useView(expand && page.more && first ? 'cobot' : null,
      { op: 'crew', action: 'chat', room, before: first?.id, limit: 100 })
    useLayoutEffect(() => {
      if (!jump || jump.failed) return
      if (earlier && page.more && !previous.error) return show(true)
      const message = jump.replyId
        ? page.tasks?.some(task => sameQuestion(task, jump, room)) && page.messages.find(m => questionRow(m, jump, room))
        : page.messages.find(m => m.room === room && String(m.id) === jump.origin && m.taskId === jump.id)
      locate(message)
    }, [jump, page, previous.error])
    // A worker can report after unrelated turns. Only the original request and
    // its own replies may host the execution, including across history pages.
    const messages = page.messages.filter(m => m.room === room)
    const last = messages.at(-1)
    const tasks = (page.tasks || []).filter(t => !t.room || t.room === room)
    const reporting = live && data.reportingTaskId && tasks.find(t => t.id === data.reportingTaskId)
    const requestId = reporting?.requestId ?? data.progress?.requestId
    const pending = live && !live.text && last?.id > requestId && last.sender === live.sender &&
      (last.replyTo ? last.replyTo === requestId : !reporting) && last
    const botReplies = messages.filter(m => m.sender === room && m.replyTo)
    const replies = new Map(botReplies.map(m => [m.replyTo, m]))
    const byId = new Map(botReplies.map(m => [m.id, m]))
    const links = new Map()
    const before = new Map(), after = new Map(), delivered = new Set()
    let usingTool = false
    function place(calls, origin, fallback, task) {
      if (!reference || !calls?.length) return
      for (const call of calls) {
        const reply = byId.get(call.afterId)
        const next = !reply && call.afterId != null && botReplies.find(m => m.replyTo === origin && m.id > call.afterId)
        // Older records and missing pages have no usable anchor. Keep the
        // existing turn association, never attach to a different request.
        const target = reply && reply.replyTo === origin ? reply : next || fallback
        const map = (next || call.afterId != null && call.afterId === origin) && target.sender !== 'user' ? before : after
        // A public update can carry earlier calls while the task link sits on its final answer.
        if (task?.phase === 'delivered') delivered.add(target)
        if (!map.has(target)) map.set(target, [])
        map.get(target).push(call)
        if (origin === requestId && call.state === 'running') usingTool = true
      }
    }
    const detached = []
    const displayed = new Set(shown)
    const owners = new Map(messages.filter(m => m.taskId).map(m => [m.taskId, m]))
    for (const task of tasks) {
      if (task.requestId && !owners.has(task.id)) owners.set(task.id, undefined)
    }
    for (const [id, message] of owners) {
      if (displayed.has(id)) continue
      const task = tasks.find(t => t.id === id)
      if (id === question?.id) {
        const target = messages.find(m => questionRow(m, question, room))
        if (target) {
          links.set(target, data.tasks?.find(t => t.id === id) || task)
          displayed.add(id)
          place(message?.steps || task?.steps, question.requestId, target)
        }
        continue
      }
      const reply = task?.replyId && messages.find(m => m.id === task.replyId)
      const drafting = live && task && (task === reporting ? live.text :
        !task.replyId && message?.sender === 'user' && message.id === requestId)
      const anchor = drafting ? pending || live : reply || replies.get(task?.requestId) || message
      if (anchor) {
        links.set(anchor, task)
        displayed.add(id)
        place(message?.steps || task?.steps, task?.requestId || message?.id, anchor, task)
      } else if (reference && active(task) && page === data) {
        detached.push(task)
        displayed.add(id)
      }
    }
    for (const message of messages) {
      if (message.taskId || !message.steps?.length) continue
      const anchor = live && message.id === requestId ? pending || live : replies.get(message.id)
      place(message.steps, message.id, anchor || message)
    }
    function row(message, prev) {
      const origin = message === live ? requestId : message.replyTo
      return h(Message, { key: message.id || 'live', room, message, data, render, edit, follow, showTasks, reference, quote, reviewLinks,
        answering: !!question && questionRow(message, question, room),
        continuation: !!origin && message.sender === room && prev?.sender === room && prev.replyTo === origin,
        pending: message === pending, before: before.get(message), steps: after.get(message), usingTool,
        link: links.has(message), task: links.get(message), delivered: delivered.has(message),
        protectedRequest: !!message.taskId && tasks.some(t => t.id === message.taskId && active(t)) })
    }
    return h(React.Fragment, null,
      page.more && first && (!expand ?
        h('button', { type: 'button', className: 'mb-crew-link', onClick: () => show(true) }, label('older')) :
        previous.error ? h(Problem, { error: previous.error }) : !previous.data ? t('loading') :
          h(History, { room, page: previous.data, data, edit, render, showTasks, reference, quote, question, reviewLinks,
            jump: earlier && jump, locate, shown: displayed })),
      detached.map(task => h(Execution, { key: task.id, room, task, data, showTasks, reference, detached: true })),
      messages.map((message, i) => row(message, messages[i - 1])),
      live && !pending && (!active(reporting) || live.text) && row(live, last))
  }

  const { AddMenu, ModelMenu, useImages, MessageImages, QueuedMessage } = createComposerMenus({ React, h, t, icon, useView, crew: true })
  function BotModel({ room, data, disabled, field, run }) {
    return h(ModelMenu, { field, model: room.model, inherited: data.defaultModel, bot: true, disabled: disabled || data.running,
      onModel: choice => run(() => request('saveBot', { bot: { id: room.id, model: choice || null } })) })
  }

  const { usePicker, serialize } = createMentions({ React, h, t, icon, call, useView, hasFileMention })
  function Composer({ room, members, data, field, draft, write, sent, model, locating, answering }) {
    const { busy, error, run } = useAction()
    const locked = busy || data.readOnly
    const group = !!room.members
    const target = !group && draft.reference
    const selected = target && model.byId.get(target.id)
    const current = target && (selected?.task || data.tasks?.find(task => task.id === target.id))
    const unavailable = target?.replyId ? !answering : current && (!current.canReference ||
      target.sessionId && !current.projects?.some(p => p.sessionId === target.sessionId))
    const pending = target && ['dispatching', 'executing', 'integrating', 'waiting'].includes((current || target).phase)
    const linked = data.reportingTaskId || data.messages.at(-1)?.taskId ||
      data.messages.some(m => m.taskId && m.id === data.progress?.requestId)
    const { text, files } = serialize(draft)
    const announceOnly = group && !!draft.announceOnly
    const targets = group && crewTargets(text, room, data.bots, files)
    const audience = !group ? '' : announceOnly ? label('announcement')
      : targets.length === 1 ? label('recipient', { name: find(members, targets[0])?.name })
      : targets.length ? label('recipients', { count: targets.length }) : label('groupVisible')
    const picker = usePicker(field, draft, write, locked, members.map(m => m.workspaceIds), {
      room: room.id, members: group ? [...members, { id: 'all', name: label('all') }] : undefined,
      face: bot => bot.id === 'all' ? h('span', null, icon('group')) : h(Face, { bot, size: 27 }),
    })
    const media = useImages(field, draft, write, locked, picker.close)
    const disabled = locked || media.reading
    const canSend = !disabled && !locating && !unavailable &&
      (text || draft.images.length) && text.length <= 24000
    async function send(e) {
      e.preventDefault()
      if (!canSend) return
      picker.close()
      const images = draft.images.map(img => img.src)
      if (await run(() => request('send', { room: room.id, text, ...(target && { taskId: target.id }),
        ...(announceOnly && { announceOnly }),
        ...(target?.sessionId && { referenceSessionId: target.sessionId }),
        ...(files.length && { files }), ...(images.length && { images }) }))) {
        if (drafts.get(room.id) === draft) write('', [], [], null, false)
        media.clearError()
        sent()
        field.current?.focus()
      }
    }
    async function retry() {
      if (await run(() => request('retry', { room: room.id, id: data.retryId }))) sent()
    }
    function chip(file) {
      const title = t('mentionRemove', { file: file.title + '/' + file.path })
      return h('button', { key: file.token, type: 'button', disabled, 'data-memory': 'chat-reference',
        title, 'aria-label': title, onClick: () => {
          write(draft.text, draft.files.filter(f => f !== file))
          field.current?.focus()
        } }, icon('file', 14), h('span', null, file.title + '/' + file.path), icon('close', 13))
    }
    const issue = media.error ? t('error.' + media.error) : text.length > 24000 ? t('memoryFailure.model_input_limit') :
      error || data.error ? explain(error || { code: data.error }) : null
    return h(React.Fragment, null,
      issue && h('p', { role: 'alert' }, issue, !!data.retryId && !media.error && !data.readOnly &&
        h('button', { type: 'button', className: 'mb-crew-link', disabled: disabled || data.running, onClick: retry,
          'data-memory': 'crew-retry' }, label(group ? 'retryGroup' : 'retry'))),
      data.readOnly ? h('small', null, t('error.read_only')) :
      h('form', { className: 'mb-composer', onSubmit: send },
        picker.popup,
        target && h('div', { className: 'mb-crew-reference', 'data-reply': answering || undefined,
          'data-task-id': !unavailable ? target.id : undefined },
          h('div', null, icon(answering ? 'reply' : 'tasks', 15),
            h('strong', null, label(answering ? 'replyTask' : target.sessionId ? 'referenceSession' : 'reference')),
            !unavailable && h('span', { dir: 'auto', title: target.sessionId ? target.title : selected?.title || target.title },
              target.sessionId ? target.title : selected?.shortTitle || target.title),
            tool('unreference', 'close', label('unreference'), () => {
              write(draft.text, draft.files, draft.images, null)
              field.current?.focus()
            }, { disabled })),
          (unavailable || pending) && h('small', { role: 'status', dir: 'auto' },
            unavailable ? label('referenceUnavailable') : label('referenceHint')),
          !unavailable && !!(draft.files.length || draft.images.length) && h('small', null, label('referenceFilesHint'))),
        media.preview,
        !!draft.files.length && h('div', { className: 'mb-references' }, draft.files.map(chip)),
        h('textarea', { ref: field, rows: 1, value: draft.text, maxLength: 24000, readOnly: disabled, dir: 'auto',
          placeholder: group ? label('groupWrite') : !target && model.current.length ? label('followUpWrite') :
            t('write', { name: room.name }),
          'aria-label': t('write', { name: room.name }),
          ...picker.input, onPaste: media.paste,
          onKeyDown: e => { if (!picker.keyDown(e) && e.key === 'Enter' && !e.shiftKey) void send(e) } }),
        h('div', { className: 'mb-compose-bar' },
          media.input, h(AddMenu, { disabled, group, onFiles: picker.toggle, onImage: media.choose }),
          !group && h('span', { className: 'mb-compose-hint', 'aria-hidden': true }, t('composerNewline')),
          !group && h(BotModel, { room, data, disabled, field, run }),
          group && h('label', { className: 'mb-crew-check', title: label('announcement') },
            h('input', { type: 'checkbox', name: 'announceOnly', disabled, checked: announceOnly,
              onChange: e => write(draft.text, draft.files, draft.images, null, e.target.checked) }), label('announceOnly')),
          group && h('small', { title: audience, 'aria-live': 'polite', 'data-multiple': announceOnly || targets.length > 1 || undefined }, audience),
          h('div', { className: 'mb-compose-actions' }, data.running &&
            tool('stop', 'stop', linked ? label('stopReply') : t('stop'),
              () => run(() => request('cancel', { room: room.id })), { disabled: busy }),
            h('button', { type: 'submit', disabled: !canSend, 'data-memory': 'crew-send', title: t('send'),
              'aria-label': t('send') }, icon('up', 20))))))
  }

  // The hub already follows settings. The overview only polls while expanded.
  // Main-assistant grants change one path immediately, independently of bots.
  function MainWorkspaces({ settings, readOnly, Section }) {
    const { open, visible } = React.useContext(AccessState)
    const { data, error } = useView(settings ? null : 'settings', {}, visible && open.workspaces ? 15000 : 0)
    const { busy, error: failed, run } = useAction()
    const current = settings || data
    const spaces = current?.workspaces || []
    const count = spaces.filter(w => w.path && w.granted).length
    const locked = readOnly || current?.readOnly || !current?.cobotEnabled || busy
    const title = label('workspaces')
    const summary = current ? label(count ? 'grantCount' : 'noAccess', { count }) : error ? '' : t('loading')
    function grant({ id, title, path, granted }) {
      const disabled = !!(locked || !path)
      const name = title || path || id
      return h('label', { key: id, 'data-workspace': id, className: 'mb-switch-row', title: path },
        icon('folder', 17),
        h('span', { dir: 'auto' }, name, !path ? h('small', null, t('prefs.unavailable')) :
          title && h('small', { dir: 'auto' }, path)),
        h('input', { type: 'checkbox', role: 'switch', 'data-memory': 'workspace-grant',
          'aria-label': [t('access'), name, title && path].filter(Boolean).join(' · '),
          disabled, checked: !!(path && granted), onChange: e => !disabled && run('configure', {
            setting: 'workspace', workspaceId: id, path, value: e.target.checked,
          }) }))
    }
    return h(Section, { id: 'workspaces', icon: 'folder', title, summary },
      current ? h(React.Fragment, null,
        h('small', null, t('accessHint')),
        h(Problem, { error: failed }),
        spaces.length ? h('div', { className: 'mb-main-grants' }, spaces.map(grant)) : h('small', null, t('noWorkspaces'))) :
        error ? h(Problem, { error }) : h('small', { role: 'status' }, t('loading')))
  }

  function AccessDialog({ room, title, name, busy, close, children }) {
    const dialog = useRef()
    useLayoutEffect(() => {
      const node = dialog.current
      node.showModal()
      return () => node.close()
    }, [])
    return h('dialog', { className: 'mb-connector-panel', ref: dialog, 'data-owner': room,
      'aria-label': title + ' · ' + name, onKeyDown: e => e.stopPropagation(),
      onCancel: e => { e.preventDefault(); close() },
      onClick: e => { if (e.target === dialog.current) close() } },
      h('div', { className: 'mb-room-access', 'aria-busy': busy },
        h('div', { className: 'mb-room-bar' },
          h('h2', null, title, h('span', { dir: 'auto', title: name }, name)),
          h('button', { type: 'button', 'data-memory': 'connector-close', 'aria-label': label('close'),
            onClick: close }, icon('close', 18))),
        h('div', { className: 'mb-room-access-body' }, children)))
  }

  function BotPermissions({ room, data, settings, close, onSettings, onSkills }) {
    const [open, expand] = useState({ workspaces: true, connectors: room.id === 'cobot' })
    const [warning, warn] = useState(false)
    const body = useRef()
    const toggle = key => expand(previous => ({ ...previous, [key]: !previous[key] }))
    // A folded editor may contain a pending workspace or skill grant. Reveal
    // that section before following a link or leaving the dialog.
    function leave(next) {
      const pending = body.current?.querySelector('.mb-access-actions')
      if (pending) {
        const section = pending.closest('.mb-crew-capability')
        expand(previous => ({ ...previous, [section.dataset.id]: true }))
        warn(true)
        return
      }
      close()
      next?.()
    }
    return h(AccessDialog, { room: room.id, title: label('capabilities'), name: room.name, close: () => leave() },
      h('div', { className: 'mb-bot-permissions', ref: body, onClickCapture: () => warn(false) },
        warning && h('small', { role: 'alert' }, t('prefs.finishAccess')),
        h(AccessState.Provider, { value: { open, toggle, visible: true } },
          h(Access, { room, data, settings, Section,
            manageApps: () => leave(() => onSettings ? onSettings('apps') : openHub('assistant', { tab: 'apps', room: room.id })),
            manageSkills: () => leave(onSkills || (() => openHub('skills'))) }))))
  }

  // The directory supplies each bot's own workspace list. The primary row
  // still works while the directory is loading, using the hub's settings.
  function AssistantPermissions({ settings, onPermissions, onSettings, onSkills }) {
    const { data, error } = useView('cobot', { op: 'crew', action: 'list' }, 5000)
    const [selected, select] = useState()
    const bots = data?.bots.filter(bot => bot.id !== 'cobot') || []
    const current = find(bots, selected)
    const count = settings.workspaces.filter(w => w.path && w.granted).length
    const primary = { id: 'cobot', name: label('primary') }
    function row(bot, total, onClick) {
      const main = bot.id === 'cobot'
      return h('button', { type: 'button', key: bot.id, className: 'mb-pref-assistant',
        'data-memory': main ? 'main-permissions' : 'bot-permissions', 'data-bot': bot.id,
        'aria-haspopup': 'dialog', onClick },
        h(Face, { bot, size: 38 }),
        h('span', null, h('strong', { dir: 'auto' }, bot.name), h('small', null, t('prefs.grantedCount', { count: total }))),
        h('span', null, label('capabilities'), icon('right', 15)))
    }
    return h(React.Fragment, null,
      h('div', { className: 'mb-pref-assistants' },
        row(primary, count, onPermissions),
        bots.map(bot => row(bot, bot.workspaceIds?.length || 0, () => select(bot.id)))),
      h(Problem, { error }),
      !data && !error && h('small', { role: 'status' }, t('loading')),
      current && h(BotPermissions, { key: current.id, room: current, data: { ...data, readOnly: data.readOnly || settings.readOnly },
        close: () => select(undefined), onSettings, onSkills }))
  }

  function Connectors(props) {
    const { room, name, readOnly, settings } = props
    if (room === 'cobot') return h(BotPermissions, { ...props, room: { id: room, name },
      data: { readOnly: readOnly || settings?.readOnly, enabled: settings?.cobotEnabled } })
    return h(RoomConnectors, props)
  }

  function RoomConnectors({ room, name, group, readOnly, close, onSettings }) {
    const { data, error } = useView('cobot', { op: 'crew', action: 'connectors', room })
    const { busy, error: failed, run } = useAction('cobot')
    const locked = readOnly || data?.readOnly
    function item({ id, name, enabled, allowed }) {
      const known = id === 'github' || id === 'feishu'
      const app = known ? t('connectors.' + id) : name
      const scope = enabled ? known && t('connectors.' + id + 'Scope') : t('connectors.enableFirst')
      const disabled = !!(locked || busy || !enabled)
      return h('label', { key: id, className: 'mb-switch-row' },
        h('span', null, app, scope && h('small', null, scope)),
        h('input', { type: 'checkbox', role: 'switch', 'data-memory': 'room-connector', 'data-app': id,
          'aria-label': t('connectors.read', { name: app }), disabled, checked: !!(enabled && allowed),
          onChange: e => !disabled && run('cobot', {
            op: 'crew', action: 'setConnector', room, app: id, enabled: e.target.checked,
          }) }))
    }
    return h(AccessDialog, { room, title: t('connectors.title'), name, busy, close },
      h('p', null, t('connectors.' + (group ? 'groupHint' : 'botHint'))),
      h(Problem, { error: failed || error }),
      locked && h('small', null, t('error.read_only')),
      !error && !data && h('small', { role: 'status' }, t('loading')),
      data?.items.map(item),
      !locked && h('button', { type: 'button', 'data-memory': 'connector-settings', disabled: busy,
        onClick: () => {
          close()
          if (onSettings) onSettings('apps')
          else openHub('assistant', { tab: 'apps', room })
        } },
      t('connectors.manage'), icon('right', 15)))
  }

  // Wide chats remember a collapsed overview per assistant. In a narrow
  // chat the overview replaces the thread only until the user returns.
  function useSidebar(id, group, thread, follow) {
    const shell = useRef(null)
    const [sidebar, toggle] = useState()
    const [wide, resize] = useState(false)
    const [hidden, hide] = useState(folded.has(id))
    const [open, setOpen] = useState({})
    const toggleRow = key => setOpen(current => ({ ...current, [key]: !current[key] }))
    const visible = group ? sidebar ?? wide : wide ? !hidden : !!sidebar
    function setVisible(value) {
      if (group || !wide) return toggle(value)
      if (value) folded.delete(id)
      else folded.add(id)
      hide(!value)
    }
    useLayoutEffect(() => {
      const observer = new ResizeObserver(() => {
        const desktop = shell.current.clientWidth >= 744
        resize(desktop)
        if (!group && desktop) toggle(false)
        follow()
      })
      observer.observe(shell.current)
      observer.observe(thread.current)
      return () => observer.disconnect()
    }, [])
    return { shell, wide, visible, setVisible, open, setOpen, toggleRow }
  }

  function Chat({ room, data, render, Automations, useRoomTasks, takeTask, renderApprovals }) {
    const field = useRef(null)
    // A message may be delivered before the withdrawal reaches the host.
    // Its queue row will disappear, so keep the error with the conversation.
    const [withdrawError, reportWithdrawal] = useState()
    const [draft, setDraft] = useState(drafts.get(room.id) || { text: '', files: [], images: [] })
    function write(text, files = draft.files, images = draft.images, reference = draft.reference, announceOnly = draft.announceOnly) {
      const next = { text, files, images, reference, announceOnly }
      if (text || files.length || images.length || reference || announceOnly) drafts.set(room.id, next)
      else drafts.delete(room.id)
      setDraft(next)
    }
    const [modal, setModal] = useState()
    const [tasks, showTasks] = useState()
    const [taskVisit, visit] = useState(0)
    const [jump, seek] = useState()
    const [settings, configure] = useState(false)
    // Chat is keyed by room. Keep an unsaved note here while the user visits the overview.
    const [noteDraft, setNoteDraft] = useState()
    const [locateTask, jumpToTask] = useState()
    const selectTask = id => jumpToTask(id && { id })
    const [away, setAway] = useState(false)
    const thread = useRef(null)
    const log = useRef(null)
    const hasLog = !!(data.messages.length || data.running || data.queued?.length || jump && !jump.failed)
    // null while reading history, otherwise the last position we followed.
    const pinned = useRef(0)
    const group = !!room.members
    const members = group ? room.members.map(id => find(data.bots, id)).filter(Boolean) : [room]
    const { shell, wide, visible, setVisible, open, setOpen, toggleRow } = useSidebar(room.id, group, thread, follow)
    const details = !tasks && visible
    const focusPanel = useRef(false)
    function edit(target) {
      if (target?.kind !== 'automations' || group) return setModal(target)
      backToOverview()
      setOpen(current => ({ ...current, folded: false, automations: true }))
      focusPanel.current = 'automations'
    }
    function backToOverview() {
      showTasks()
      setDetails(true)
      if (settings) focusPanel.current = 'settings'
    }
    function closePanel() {
      showTasks()
      setDetails(false)
    }
    function setDetails(open) {
      focusPanel.current = true
      configure(false)
      setVisible(open)
    }
    function showTask(id, working) {
      if (group || !working) return showTasks(id)
      showTasks()
      selectTask(id)
      setDetails(true)
    }
    function returnToChat() {
      showTasks()
      if (!wide) setVisible(false)
    }
    // The owner's overview links to a message (also for archived tasks).
    // A pet alert links to a task in this room's own task center instead.
    useLayoutEffect(() => {
      const target = takeTask?.()
      if (target?.origin) {
        returnToChat()
        seek({ id: target.id, origin: target.origin })
      } else if (target) {
        seek()
        // The panel may have gone back to its list since a prior alert for this task.
        visit(value => value + 1)
        showTasks(target)
      } else latest()
    }, [takeTask])
    function currentQuestion(target) {
      if (!target?.replyId || data.readOnly) return
      const task = model.byId.get(target.id)?.task
      const live = data.tasks?.find(item => item.id === target.id)
      if (live && !sameQuestion(live, target, room.id) || task && !sameQuestion(task, target, room.id)) return
      if (!data.messages.length || (data.messages[0].id <= target.replyId &&
        !data.messages.some(message => questionRow(message, target, room.id)))) return
      return live || task
    }
    function compose(task, options) {
      returnToChat()
      if (!options?.locate) return applyReference(task, false, options?.project)
      const valid = sameQuestion(task, task, room.id) && currentQuestion(task)
      seek(valid ? { id: task.id, requestId: task.requestId, replyId: task.replyId, origin: String(task.replyId) }
        : { failed: true })
    }
    function applyReference(task, answer = false, project) {
      seek()
      const title = task && (model.byId.get(task.id)?.shortTitle || task.title ||
        data.messages.find(m => m.taskId === task.id)?.text?.slice(0, 48) ||
        task.projects?.[0] && projectName(task.projects[0]) || t('userTask'))
      write(draft.text, draft.files, draft.images, task ? { id: task.id, title: project && projectName(project) || title,
        phase: task.phase, ...(project && { sessionId: project.sessionId }),
        ...(answer && { requestId: task.requestId, replyId: task.replyId }) } : null)
      requestAnimationFrame(() => field.current?.focus({ preventScroll: true }))
    }
    const reference = !group && compose
    useLayoutEffect(() => {
      if (!focusPanel.current) return
      const target = !details ? 'info' : settings ? 'overview-back' :
        typeof focusPanel.current === 'string' ? focusPanel.current : 'close'
      focusPanel.current = false
      const node = shell.current.querySelector('.mb-crew-info:not([hidden]) [data-memory=crew-' + target + '], .mb-crew-head [data-memory=crew-' + target + ']')
      node?.focus({ preventScroll: true })
      if (target === 'automations') node?.parentElement.scrollIntoView({ block: 'nearest' })
    })
    const { model, panel, overview, loading, reviewLinks } = useRoomTasks({ room: room.id, name: room.name, target: tasks, render,
      privateRoom: !group, visible: details && !group && !settings, selectTask, locateTask, showTasks, reference,
      readOnly: data.readOnly, back: !group && backToOverview, close: group ? () => showTasks() : closePanel,
      dispatch: () => compose(),
      origin: task => {
        returnToChat()
        seek(data.messages.length ? { id: task.id, origin: String(task.origin) } : { failed: true })
      } })
    const question = currentQuestion(draft.reference)
    const taskLabel = [group ? t('activity') : label('overview'), model.summary].filter(Boolean).join(' · ')
    const badge = !!model.count && h('b', { 'data-badge': model.badge }, model.count)
    function quote({ referenceTaskId, referenceSessionId, replyTo }) {
      if (loading || group || (!referenceTaskId && !replyTo)) return
      const item = model.byId.get(referenceTaskId)
      const project = referenceSessionId && item?.task.projects?.find(p => p.sessionId === referenceSessionId)
      if (!item || referenceSessionId && !project) return h('small', null, t('center.unavailable'))
      const title = project ? projectName(project) : item.title
      return h('button', { type: 'button', className: 'mb-task-quote', 'data-memory': 'crew-linked-task',
        title, 'aria-label': label('viewTask') + ' · ' + title,
        onClick: () => showTask(item.task.id, item.running) },
        icon('tasks', 14), h('span', { dir: 'auto' }, project ? title : item.shortTitle), icon('right', 12))
    }
    function locate(message) {
      const node = message && thread.current?.querySelector('[data-message-id="' + Number(message.id) + '"]')
      if (!node) return seek({ failed: true })
      if (jump.replyId) {
        const task = currentQuestion(jump)
        if (!task) return seek({ failed: true })
        pinned.current = null
        node.scrollIntoView({ block: 'center' })
        return applyReference(task, true)
      }
      pinned.current = null
      node.tabIndex = -1
      node.addEventListener('blur', () => node.removeAttribute('tabindex'), { once: true })
      node.scrollIntoView({ block: 'center' })
      node.focus({ preventScroll: true })
      seek()
    }
    function latest() {
      const node = thread.current
      if (!node) return
      node.scrollTop = node.scrollHeight
      pinned.current = node.scrollTop
      setAway(false)
    }
    function follow() {
      if (pinned.current !== null) latest()
    }
    // Host Markdown can finish rendering after the messages and viewport settle.
    useLayoutEffect(() => {
      if (!log.current) return
      const observer = new ResizeObserver(follow)
      observer.observe(log.current)
      return () => observer.disconnect()
    }, [hasLog])
    return h('div', { className: 'mb-crew-chat', ref: shell, 'data-narrow-detail': !wide && details || undefined,
      onKeyDown: e => {
        if (e.key === 'Escape' && details && !modal && !panel && !e.defaultPrevented && !e.nativeEvent.isComposing &&
          !e.target.closest('dialog,[role=dialog],[role=menu]')) settings ? backToOverview() : setDetails(false)
      } },
      h('div', { className: 'mb-crew-main', 'data-private': !group || undefined },
        h(Top, { title: room.name },
          group && h('button', { type: 'button', className: 'mb-crew-faces', disabled: data.running || data.readOnly,
            title: label('editGroup'), 'aria-label': label('editGroup'), onClick: () => edit({ kind: 'group' }) },
            members.slice(0, 4).map(bot => h(Face, { key: bot.id, bot, size: 24 })),
            h('small', null, label('count', { count: members.length }))),
          mobile && h(mobile.Status),
          group && h('button', { type: 'button', className: 'mb-crew-tool', 'data-memory': 'crew-tasks',
            title: taskLabel, 'aria-label': taskLabel, 'aria-haspopup': 'dialog', 'aria-expanded': !!tasks,
            onClick: () => showTasks(!tasks) }, icon('tasks'), badge),
          group && tool('note', 'memory', label('groupNote'), () => edit({ kind: 'note' })),
          h('button', { type: 'button', className: 'mb-crew-tool', 'data-memory': 'crew-info',
            'aria-expanded': details || (!group && !!tasks), title: group ? label('groupInfo') : taskLabel,
            'aria-label': group ? label('groupInfo') : taskLabel,
            onClick: () => { showTasks(); setDetails(!details && (group || !tasks)) } },
            icon('pane'), !group && !details && !tasks && badge)),
        h('div', { className: 'mb-thread', tabIndex: 0, ref: thread, 'data-away': away || undefined,
          onScroll: e => {
            const node = e.currentTarget
            // A scroll event from latest() may arrive after the log grew again.
            if (node.scrollTop === pinned.current) return
            const nearEnd = node.scrollHeight - node.clientHeight - node.scrollTop < 70
            pinned.current = nearEnd ? node.scrollTop : null
            setAway(!nearEnd)
          } },
          hasLog ? h('div', { className: 'mb-log', role: 'log', ref: log },
            h(History, { room: room.id, page: data, data, edit, render, showTasks: showTask, jump, locate, follow, reference, quote, question, reviewLinks,
              live: data.running && (data.draft || data.progress || { sender: room.id }) }),
            data.queued?.map(entry => h(Queued, { key: entry.id, entry, room: room.id, readOnly: data.readOnly, quote,
              report: reportWithdrawal }))) :
          h('div', { className: 'mb-welcome' },
            h(Face, { bot: group ? null : room, group: group && room, bots: data.bots, size: 64 }),
            h('h2', { dir: 'auto' }, room.name),
            (!group || room.goal) && h('p', { dir: 'auto' }, group ? room.goal : room.instructions || room.role || label('botHello')),
            group && h('small', null, label('groupReplies')))),
        h('footer', null, away && h('button', { type: 'button', className: 'mb-crew-latest', onClick: latest }, t('chatLatest')),
          withdrawError && h('p', { role: 'alert' }, explain(withdrawError),
            tool('dismiss-withdrawal', 'close', label('close'), () => reportWithdrawal())),
          jump && h('div', { className: 'mb-center-jump', role: 'status' },
            t(jump.failed ? 'center.unavailable' : 'center.locating'),
            h('button', { type: 'button', onClick: () => seek() }, t(jump.failed ? 'log.close' : 'cancel'))),
          !group && h(TaskStatus, { model, showTask, data, away }),
          !data.readOnly && renderApprovals?.(room.id, data.nativeSession ? { ...model, nativeSession: data.nativeSession } : model),
          h(Composer, { room, members, data, field, draft, write, sent: latest, model,
            locating: !!jump?.replyId, answering: !!question }))),
      panel && h(React.Fragment, { key: taskVisit }, panel),
      !group && (details || tasks) && h(Overview, { room, data, overview, Automations, open, toggle: toggleRow,
        hidden: !details || settings, close: closePanel, settings: () => { focusPanel.current = true; configure(true) } }),
      details && (group || settings) && h(Details, { room, data, members, edit, close: closePanel, noteDraft, setNoteDraft,
        inProgress: !!model.current.length || !!data.tasks?.some(active), back: !group && backToOverview }),
      modal?.kind === 'connectors' ? h(Connectors, { room: room.id, name: room.name, group, readOnly: data.readOnly,
        close: () => edit(undefined) }) :
      modal?.kind === 'automations' ? h(Automations, { owner: room.id, name: room.name, group, close: () => edit(undefined) }) :
      modal && h(Dialog, { modal, room, data, members, close: () => edit(undefined) }))
  }

  function merge(previous, page) {
    if (!previous?.cursor || !page.cursor) return page
    const prior = previous.draft
    function animate(message, running) {
      const same = prior?.sender === message.sender && message.text.startsWith(prior.text)
      return { ...message, reveal: reveal(message.text, same && prior, running) }
    }
    // The server may revise a redacted prefix. Replace only the draft and
    // reuse the rest of the page until a task, speaker or message changes.
    if (page.patch) return { ...previous, cursor: page.cursor, readOnly: page.readOnly, enabled: page.enabled,
      draft: animate(page.patch, true) }
    const last = previous.messages.at(-1)
    const messages = page.messages.map(m => {
      if (m.id === last?.id && last.reveal) return { ...m, reveal: last.reveal }
      if (m.id <= (last?.id ?? 0) || m.sender === 'user' || m.sender === 'reminder') return m
      return animate(m, false)
    })
    return { ...page, messages, draft: page.draft && animate(page.draft, true) }
  }

  function Panel({ page = 'list', room, renderFactorySlot, Automations, useRoomTasks, takeTask, renderApprovals }) {
    const chat = page === 'chat'
    const { data, error } = useView('cobot', { op: 'crew', action: chat ? 'chat' : 'list',
      ...(chat && { room, limit: 40 }) }, chat ? 2200 : 5000, chat ? merge : undefined)
    function fallback(contents) {
      return h(React.Fragment, null, h(Top, { title: label('list'), back: () => chat ? openCrew('list') : openCoBot() }),
        h('div', { className: 'mb-crew-body' }, contents))
    }
    function content() {
      if (!data) return fallback(error ? h(Problem, { error }) : t('loading'))
      if (!data.enabled) return fallback(h('button', { type: 'button', onClick: () => openHub('assistant') }, t('cobotStart')))
      if (chat) {
        const item = find(data.groups, room) || find(data.bots, room)
        return item ? h(Chat, { key: room, room: item, data, Automations, useRoomTasks, takeTask, renderApprovals, render: renderFactorySlot }) : fallback(t('error.conflict'))
      }
      return h(Directory, { data })
    }
    return h('section', { className: 'mb mb-crew', lang: t('language'), 'aria-label': label('list') }, content())
  }
  return { Panel, Overview, useSidebar, Face, icon, Connectors, AssistantPermissions, CreateMenu, CreateDialog, BotMenu, BotSelection, RoomAction, CleanupDialog, tagKey, roomFilter, taskPreview }
}
