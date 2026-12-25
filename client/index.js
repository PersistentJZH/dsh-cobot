export function loadMemoryClient(dictionaries, styles, createHub, createChat, createLibrary, createReceipts, registerAssignments,
  createMentions, hasFileMention, createAvatars, createCatalog, createComposer, createComposerMenus, createTimeline, createUsage, createActivity,
  createDashboard, parseReviewDiff, createSkills, createMobile, relayURL, createTaskCenter,
  createCrew, createCrewForms, crewTargets, createAutomations, comicPortraits, createReplyText) {
  const section = 'dsh-cobot'
  window.__ModuleLoader__.load({
    id: section,
    factory(require) {
      const React = require('react')
      return { inject: ['connection', 'slots', 'locale', 'sessions', 'uiWorkspace'], apply: ctx => apply(ctx, React) }
    },
  })

  function apply(ctx, React) {
    const { createElement: h, useState, useEffect } = React
    const changes = new EventTarget()
    const refresh = () => changes.dispatchEvent(new Event('refresh'))
    ctx.effect(() => ctx.locale.register(section, dictionaries))
    ctx.effect(() => {
      const style = document.createElement('style')
      style.textContent = styles
      document.head.appendChild(style)
      return () => style.remove()
    })
    const t = ctx.locale.bind(section)
    const date = at => new Date(Number(at)).toLocaleString(t('language'), { dateStyle: 'medium', timeStyle: 'short' })
    function explain(error) {
      if (error?.code !== 'model_unavailable' && dictionaries.en?.['memoryFailure.' + error?.code])
        return t('memoryFailure.' + error.code)
      if (['access_changed', 'revoked'].includes(error?.code)) return t('error.conflict')
      if (error?.code === 'task_unavailable') return t('center.unavailable')
      if (error?.code === 'workspace_unavailable') return t('error.project_unavailable')
      const specific = ['invalid_input', 'model_unavailable', 'read_only', 'project_unavailable', 'file_unavailable', 'draft_unavailable',
        'task_in_progress', 'already_delegated',
        'image_limit', 'image_invalid', 'image_unavailable', 'unsupported_reasoning_effort',
        'team_unavailable', 'worktree_requires_git_root', 'worktree_not_sent', 'worktree_unavailable', 'worktree_branch_managed',
        'review_changed', 'review_unavailable', 'clean_unavailable', 'worktree_branch_changed',
        'conflict', 'summary_too_long', 'snapshot_unavailable', 'cleanup_pending', 'not_sent', 'delivery_uncertain',
        'connector_unavailable', 'connector_write_failed', 'avatar_invalid', 'avatar_conflict', 'avatar_unavailable']
      return t('error.' + (specific.includes(error?.code) ? error.code : 'unavailable'))
    }
    async function call(method, args = {}, signal) {
      if (method === 'cobot') args = { ...args, language: t('language'), zone: Intl.DateTimeFormat().resolvedOptions().timeZone }
      const result = await ctx.connection.rpc.call('/api', 'cobot/' + method, args, signal)
      if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code })
      if (method === 'cobot' && args.op === 'send' && result.value.accepted === false)
        throw Object.assign(new Error('not_sent'), { code: 'not_sent' })
      return result.value
    }

    // Fetch only mounted surfaces. Drop the old projection on a reconnect
    // or failure, even when the new peer can no longer read that workspace.
    function useView(method, input = {}, interval = 0, merge) {
      const key = JSON.stringify(input)
      const [view, set] = useState({})
      useEffect(() => {
        if (!method) {
          set({})
          return
        }
        let timer, run, previous, earlier
        let lastPage = 0
        const generation = ctx.connection.generation
        function stop() {
          clearTimeout(timer)
          run?.abort()
        }
        async function load(older = false, watch = false) {
          stop()
          if (generation && !generation.getSnapshot()) return set({})
          run = new AbortController()
          const { signal } = run
          try {
            const args = JSON.parse(key)
            if (merge && previous?.cursor) {
              args.cursor = previous.cursor
              if (older) args.before = previous.before
              else if (watch && Date.now() - lastPage < interval) args.watch = true
            }
            const page = await (typeof method === 'function' ? method(args, signal) : call(method, args, signal))
            if (signal.aborted) return
            // Refresh tasks periodically even on a continuous stream.
            if (merge && !page.patch) lastPage = Date.now()
            previous = merge ? merge(previous, page, older) : page
            // Keep the observer stable across live text updates. Consume the
            // callback once so repeated intersections cannot cancel a page.
            if (!previous?.before || page.reset) earlier = undefined
            if (merge && previous.before) earlier ??= function next() {
              if (earlier !== next) return
              earlier = undefined
              return load(true)
            }
            set({ key, data: previous, earlier })
          } catch (error) {
            if (signal.aborted) return
            previous = earlier = undefined
            set({ key, error })
          }
          if (!signal.aborted && interval) {
            // Only the live chat cursor supports waiting for a change. Batch
            // bursts of tokens and keep explicit refreshes immediate.
            const watchNext = merge && previous?.cursor?.revision !== undefined
            timer = setTimeout(() => load(false, watchNext), watchNext ? 32 : interval)
          }
        }
        const update = event => {
          if (!event?.detail || event.detail === method) void load()
        }
        changes.addEventListener('refresh', update)
        const off = generation?.subscribe(() => { previous = earlier = undefined; set({}); update() })
        update()
        return () => {
          earlier = undefined
          stop()
          off?.()
          changes.removeEventListener('refresh', update)
        }
      }, [method, key, interval, merge])
      return view.key === key ? view : {}
    }
    function useAction(refreshOnly) {
      const [busy, setBusy] = useState(false)
      const [error, setError] = useState()
      const pending = React.useRef(false)
      async function run(method, args) {
        if (pending.current) return false
        pending.current = true
        setBusy(true)
        setError(null)
        try {
          if (typeof method === 'function') await method(args)
          else await call(method, args)
          return true
        } catch (e) {
          setError(e)
          return false
        } finally {
          pending.current = false
          setBusy(false)
          if (refreshOnly) changes.dispatchEvent(new CustomEvent('refresh', { detail: refreshOnly }))
          else refresh()
        }
      }
      return { busy, error, run }
    }
    function Problem({ error }) {
      return error && h('p', { role: 'alert' }, explain(error), ' ',
        h('button', { type: 'button', onClick: refresh }, t('refresh')))
    }
    function Mark({ size = 20 }) {
      const id = React.useId()
      return h('svg', { width: size, height: size, viewBox: '0 0 128 128', 'aria-hidden': true },
        h('defs', null, h('mask', { id, maskUnits: 'userSpaceOnUse', x: 0, y: 0, width: 128, height: 128 },
          h('rect', { width: 128, height: 128, fill: 'white' }),
          h('path', { d: 'M58 68.67 70 51.33', fill: 'none', stroke: 'black', strokeWidth: 16 }))),
        h('g', { mask: 'url(#' + id + ')' },
          h('path', { d: 'M21.7 81.4v14.1q0 .8.7.3l17.4-12.3z M106.3 81.4v14.1q0 .8-.7.3L88.2 83.5z', fill: 'currentColor' }),
          h('path', { d: 'M64 60 54 45.6Q49.5 39 41.2 39H28.5C18.5 39 12 46 12 56v8c0 10 6.7 17 17 17h12.2c6.2 0 9.7-2.5 13.8-8l18-26c4.1-5.5 7.6-8 13.8-8H99c10.3 0 17 7 17 17v8c0 10-6.5 17-16.5 17H86.8q-8.3 0-12.8-6.6L64 60Z',
            fill: 'none', stroke: 'currentColor', strokeWidth: 11.5, strokeLinejoin: 'round' })),
        h('path', { d: 'M55 73 73 47', fill: 'none', stroke: 'currentColor', strokeWidth: 11.5 }))
    }
    function Markdown({ text, render, running = false }) {
      // Memory may contain untrusted tool output. Never load an embedded image on preview.
      const fallback = h('div', { className: 'mb-plain' }, text)
      return render && !text.includes('![') && !/<img\b/i.test(text)
        ? render('conversation.chat.reasoning.content', { text, running }, { fallback }) : fallback
    }
    const ui = { ctx, React, h, section, t, date, Mark, Markdown, createReplyText, Problem, useView, useAction }
    const avatars = createAvatars({ ...ui, call, createCatalog })
    const panel = section + '/cobot'
    const hubPanel = section + '/hub'
    let layout, request
    // The launcher and the content slot are independent React roots in DSH.
    // Keep the selected room in sync even when the panel is already open.
    let route = {}
    const listeners = new Set()
    function subscribe(listener) {
      listeners.add(listener)
      return () => listeners.delete(listener)
    }
    const useRoute = () => React.useSyncExternalStore(subscribe, () => route)
    function navigate(next) {
      route = next
      for (const listener of listeners) listener()
      layout.selectPanel(panel)
    }
    function openCoBot(text) {
      let draft = typeof text === 'string' ? text : undefined
      navigate({ takeDraft() {
        const value = draft
        draft = undefined
        return value
      } })
    }
    const openCrew = (page, room) => navigate({ page, room })
    function openHub(tab, destination, back) {
      // The native sidebar opens the default page. Shortcuts also remember
      // their caller, including null, which returns to the current conversation.
      const previous = layout.panelInfo.getSnapshot().activePanelId
      request = { tab, destination, back: back ?? (() => layout.selectPanel(previous)) }
      layout.selectPanel(hubPanel)
    }
    const mobile = 'dshDesktop' in window && createMobile?.({ ...ui, call, openHub, relayURL })
    const crew = createCrew({ ...ui, avatars, call, openCrew, openCoBot, openHub, createCrewForms, crewTargets, comicPortraits,
      createMentions, hasFileMention, createComposerMenus, explain })
    const Automations = createAutomations({ ...ui, icon: crew.icon, explain })
    const Hub = createHub({ ...ui, mobile, avatars, createLibrary, createUsage, createActivity, createDashboard, createSkills, call, openCoBot,
      crewIcon: crew.icon, getRequest: () => request, consume: current => { if (request === current) request = undefined } })
    const openLibrary = target => openHub('manage', target)
    const openSkills = target => openHub('skills', target)
    const Receipt = createReceipts({ ...ui, call, openLibrary, openSkills, openCoBot })
    const assignmentLookup = registerAssignments({ ...ui, call, avatars, icon: crew.icon })
    const Chat = createChat({ ...ui, avatars, Receipt, openHub, call, createMentions, hasFileMention, createComposer, createComposerMenus, createTimeline, crewIcon: crew.icon,
      parseReviewDiff, createTaskCenter, openCrew, Automations, Connectors: crew.Connectors })
    function Assistant(props) {
      const destination = useRoute()
      return destination.page
        ? h(crew.Panel, { ...props, ...destination, Automations, useRoomTasks: Chat.useRoomTasks,
          key: destination.page + ':' + destination.room })
        : h(Chat, { ...props, destination })
    }

    function PluginAction({ subject }) {
      if (subject.kind !== 'bundle' || subject.pkg.name !== section) return null
      function open() {
        // The plugin manager drops its detail selection when its panel closes.
        const navigation = ctx.get('pluginNavigation')
        openHub('overview', undefined, navigation && (() => navigation.openBundle(section)))
      }
      return h('span', { className: 'mb mb-plugin-action' },
        h('button', { type: 'button', 'data-memory': 'open-hub', title: t('openHub'),
          'aria-label': t('openHub'), onClick: open },
          h(Mark, { size: 17 }), h('span', null, t('openHub'))))
    }

    function elapsed(at) {
      const minutes = Math.floor((Date.now() - at) / 60000)
      const zh = t('language') === 'zh'
      if (minutes < 1) return t('justNow')
      if (minutes < 60) return minutes + (zh ? '分钟' : 'm')
      if (minutes < 1440) return Math.floor(minutes / 60) + (zh ? '小时' : 'h')
      if (minutes < 10080) return Math.floor(minutes / 1440) + (zh ? '天' : 'd')
      return new Date(at).toLocaleDateString(t('language'), { month: 'short', day: 'numeric' })
    }

    const sidebarAvatarSize = 32
    // The sidebar receives short excerpts, sometimes prefixed with a handoff.
    function sidebarSummary(text = '') {
      return text.replace(/(^|\s)#{1,6}\s+/gu, '$1')
        .replace(/!?\[([^\]\n]*)\]\([^\n)]*(?:\)|$)/gu, '$1')
        .replace(/\*\*([^*]+?)\*\*/gu, '$1')
        .replace(/`/gu, '').replace(/\s+/gu, ' ').trim()
    }

    function RoomTags({ tags, selected, choose }) {
      const strip = React.useRef(null)
      React.useLayoutEffect(() => {
        strip.current.querySelector('[aria-pressed=true]')?.scrollIntoView({ inline: 'nearest', block: 'nearest', container: 'nearest' })
      }, [selected])
      useEffect(() => {
        const node = strip.current
        // Retain native horizontal trackpad scrolling, and support a vertical mouse wheel.
        function wheel(event) {
          if (event.deltaX || event.shiftKey || event.ctrlKey || node.scrollWidth <= node.clientWidth) return
          const before = node.scrollLeft
          node.scrollLeft += event.deltaY * (event.deltaMode === 1 ? 16 : 1)
          if (node.scrollLeft !== before) event.preventDefault()
        }
        node.addEventListener('wheel', wheel, { passive: false })
        return () => node.removeEventListener('wheel', wheel)
      }, [])
      const language = t('language')
      const items = [...tags].sort(([a], [b]) => a.localeCompare(b, language))
      return h('div', { className: 'mb mb-launch-tags', role: 'group', 'aria-label': t('crew.tags'), ref: strip },
        [['', t('crew.tagAll')], ...items].map(([key, label]) =>
          h('button', { type: 'button', key, 'data-memory': 'crew-tag', 'data-tag': key ? label : '',
            title: label, 'aria-pressed': selected === key, onClick: () => choose(selected === key ? '' : key) }, label)))
    }

    function BotTags({ tags, filter }) {
      const strip = React.useRef(null)
      const [shown, show] = useState(3)
      const active = filter && tags.find(tag => crew.tagKey(tag) === filter)
      const ordered = active ? [active, ...tags.filter(tag => tag !== active)] : tags
      const total = tags.length
      // The name and timestamp have priority. Measure the space between them,
      // including when the pin appears. Folded chips remain measurable.
      React.useLayoutEffect(() => {
        const node = strip.current
        const chips = [...node.children]
        const more = chips.pop()
        const gap = parseFloat(getComputedStyle(node).columnGap)
        function fit() {
          const width = node.getBoundingClientRect().width
          const extra = more.getBoundingClientRect().width
          let count = extra <= width ? 0 : -1
          let used = 0
          for (const [i, chip] of chips.entries()) {
            used += (i ? gap : 0) + chip.getBoundingClientRect().width
            if (used + (i + 1 < total ? gap + extra : 0) <= width) count = i + 1
          }
          show(count)
        }
        fit()
        const observer = new ResizeObserver(fit)
        for (const item of [node, ...chips, more]) observer.observe(item)
        return () => observer.disconnect()
      }, [total])
      return h('span', { className: 'mb-bot-tags', ref: strip, 'aria-hidden': true },
        ordered.slice(0, 3).map((tag, i) => h('span', { key: i, dir: 'auto', className: 'mb-bot-tag',
          'data-active': tag === active || undefined, 'data-folded': i >= shown || undefined }, tag)),
        h('span', { className: 'mb-bot-more', 'data-folded': shown < 0 || shown >= total || undefined },
          '+' + (shown > 0 && shown < total ? total - shown : total)))
    }

    function recentRoom({ room, group, bots, at, text, imageCount, author, running, pinned = false, tags, attentionCount }, selected, pin, busy, filter) {
      const title = group?.name || bots[0].name
      const labels = !group && tags?.join(' · ')
      const summary = attentionCount ? t('center.attentionCount', { count: attentionCount }) :
        running && selected !== room ? t('crew.replying') : (author ? author + ' · ' : '') +
        (sidebarSummary(text) || (imageCount ? '[' + t('crew.image') + ']' : ''))
      const action = t(pinned ? 'crew.unpin' : 'crew.pin')
      return h('div', { className: 'mb-launch-room', key: room, 'data-pinned': pinned },
        h('button', { type: 'button', 'data-memory': 'crew-launch', 'data-room': room,
          'aria-current': selected === room ? 'page' : undefined, 'aria-label': title,
          'aria-description': labels ? [labels, summary].filter(Boolean).join(' · ') : summary,
          'data-recent': true, onClick: () => openCrew('chat', room), title: labels ? title + ' · ' + labels : title },
          h(crew.Face, { group, bots, bot: group ? null : bots[0], size: sidebarAvatarSize }),
          h('span', { className: 'mb-chat-preview' },
            h('span', { className: 'mb-bot-title' },
              h('span', { className: 'mb-chat-name', dir: 'auto' }, title), labels && h(BotTags, { tags, filter })),
            h('time', { title: date(at) }, elapsed(at)),
            h('span', { className: 'mb-chat-snippet', 'data-attention': !!attentionCount || undefined, dir: 'auto' },
              summary || t(group ? 'crew.groups' : 'crew.botHello')))),
        pin ? h('button', { type: 'button', className: 'mb-launch-pin', 'data-memory': 'crew-pin', 'data-room': room,
          title: action, 'aria-label': action + ' ' + title, 'aria-pressed': pinned, 'aria-disabled': busy,
          onClick: () => pin('cobot', { op: 'crew', action: 'pin', room, pinned: !pinned }) }, crew.icon('pin', 14)) :
          pinned && h('span', { className: 'mb-launch-pin', title: t('crew.pin') }, crew.icon('pin', 14)))
    }

    function RoomList({ recent, current, readOnly, filter }) {
      const { run, busy, error } = useAction('cobot')
      const list = React.useRef(null)
      const index = recent.findIndex(entry => entry.room === current)
      const firstUnpinned = recent.findIndex(entry => !entry.pinned)
      function edges(node) {
        node.toggleAttribute('data-above', node.scrollTop > 1)
        node.toggleAttribute('data-below', node.scrollHeight - node.clientHeight - node.scrollTop > 1)
      }
      // A status refresh alone must not pull someone back to the selected room.
      React.useLayoutEffect(() => {
        const node = list.current
        function reveal() {
          const focused = node.querySelector('.mb-launch-room:focus-within')
          const target = focused || node.children[index]
          target?.scrollIntoView({ block: 'nearest', container: 'nearest' })
          edges(node)
        }
        reveal()
        const observer = new ResizeObserver(reveal)
        observer.observe(node)
        // A quick grow/shrink can clamp scrollTop but leave the observed
        // height unchanged by the next frame. Keep keyboard focus in view.
        function onResize() {
          if (node.matches(':focus-within')) reveal()
        }
        window.addEventListener('resize', onResize)
        return () => {
          observer.disconnect()
          window.removeEventListener('resize', onResize)
        }
      }, [current, index, recent.length, firstUnpinned])
      return h('section', { className: 'mb mb-launch-rooms', ref: list, 'aria-label': t('crew.list'),
        onScroll: event => edges(event.currentTarget) },
        recent.map(entry => recentRoom(entry, current, !readOnly && run, busy, filter)), h(Problem, { error }))
    }

    function Launcher({ wide, children, usePanelInfo }) {
      const selected = usePanelInfo(info => info.activePanelId)
      const { page, room } = useRoute()
      const active = selected === panel && !page
      const [collapsed, fold] = useState(false)
      const current = selected === panel && page === 'chat' && room
      const { data } = useView('cobot', { op: 'status', ...(wide && { crew: true }) }, 3000)
      // Batch mounted rows only when an archive changes. Polling all rows
      // with every status refresh would repeatedly read unrelated sessions.
      useEffect(() => {
        if (assignmentLookup) changes.dispatchEvent(new CustomEvent('refresh', { detail: assignmentLookup }))
      }, [data?.archiveRevision, data?.enabled])
      const [seen, mark] = useState(0)
      const previous = React.useRef()
      const popup = React.useRef()
      function dismiss() {
        if (!popup.current) return
        popup.current.onclick = null
        popup.current.close()
        popup.current = null
      }
      function notify(kind) {
        if (!('dshDesktop' in window) || !['complete', 'failed', 'attention', 'progress'].includes(kind)) return
        // Only localized status text is safe for a lock screen. Never prompt for access.
        try {
          if (window.Notification?.permission !== 'granted') return
          dismiss()
          const note = new window.Notification(t('cobotTitle'), { body: t('notice.' + kind) })
          popup.current = note
          note.onclick = () => {
            dismiss()
            window.focus()
            openCoBot()
          }
        } catch { /* The sidebar still shows unread updates. */ }
      }
      useEffect(() => dismiss, [])
      useEffect(() => {
        const { sessionId, latest = 0, notification } = data || {}
        if (!data?.enabled || !sessionId) {
          dismiss()
          previous.current = undefined
          return
        }
        const generation = ctx.connection.generation?.getSnapshot()
        const last = previous.current
        // Establish a baseline on connection or reconnection without replaying previous alerts.
        const resumed = last && last.sessionId === sessionId && last.generation === generation
        const after = resumed ? last.latest : 0
        previous.current = { sessionId, generation, latest: Math.max(after, latest, notification?.at || 0) }
        const focused = () => !document.hidden && document.hasFocus()
        if (!resumed || !notification) dismiss()
        else if (notification.at > after && !focused()) notify(notification.kind)
        if (!active) return
        function read() {
          if (!focused()) return
          if (latest > seen && 'dshDesktop' in window) void call('pet', { op: 'read', value: latest }).catch(() => {})
          mark(latest)
          dismiss()
        }
        read()
        window.addEventListener('focus', read)
        document.addEventListener('visibilitychange', read)
        return () => {
          window.removeEventListener('focus', read)
          document.removeEventListener('visibilitychange', read)
        }
      }, [active, data])
      // Keep the persistent session alive for DSH schedule delivery. Render the
      // filtered CoBot thread here instead of a second, unfiltered sidebar row.
      const hide = data?.sessionId && h('style', null,
        '[role="treeitem"][data-row-key="session:' + CSS.escape(data.sessionId) + '"] { display:none !important }')
      const recent = wide && data?.enabled && data.preview
      const title = data?.nickname || t('cobotTitle')
      const summary = sidebarSummary(recent?.text)
      const primary = t('crew.mainBadge')
      const label = wide && h('span', { className: 'mb-bot-title' },
        h('span', { className: 'mb-chat-name', dir: 'auto' }, title),
        h('span', { className: 'mb-main-badge' }, primary))
      const rooms = wide && data?.enabled && data.crew
      const [filter, setFilter] = useState('')
      const tags = new Map()
      if (rooms) for (const entry of rooms.recent) for (const tag of entry.tags || []) {
        const key = crew.tagKey(tag)
        if (key && !tags.has(key)) tags.set(key, tag)
      }
      const selectedTag = tags.has(filter) ? filter : ''
      useEffect(() => {
        if (rooms && filter && !selectedTag) setFilter('')
      }, [!!rooms, filter, selectedTag])
      const visible = selectedTag ? rooms.recent.filter(entry => entry.tags?.some(tag => crew.tagKey(tag) === selectedTag)) : rooms?.recent
      const fullRow = !!(recent || (rooms && rooms.recent.length))
      const show = !rooms || !collapsed
      const [creating, create] = useState()
      return h('div', { className: 'mb-launch', 'data-wide': wide },
        hide, h('div', null, children),
        mobile && h(mobile.Sidebar, { wide }),
        wide && h('div', { className: 'mb mb-launch-label' }, rooms ?
          h('button', { type: 'button', 'aria-expanded': show, onClick: () => fold(!collapsed) },
            h('span', null, t('assistantGroup')), h('span', null, '· ' + rooms.count), crew.icon('right', 13)) : t('assistantGroup'),
          rooms && h('button', { type: 'button', 'data-memory': 'crew-list', title: t('crew.search'),
            'aria-label': t('crew.list'), 'aria-current': selected === panel && page === 'list' ? 'page' : undefined,
            onClick: () => navigate({ page: 'list', focusSearch: true }) }, crew.icon('search', 16)),
          rooms && !data.readOnly && h(crew.CreateMenu, { choose: create })),
        rooms && creating && h(crew.CreateDialog, { kind: creating, close: () => create(), created: id => {
          fold(false)
          setFilter('')
          openCrew('chat', id)
        } }),
        show && tags.size > 0 && h(RoomTags, { tags, selected: selectedTag, choose: setFilter }),
        show && h('button', { type: 'button', 'data-memory': 'cobot-launch', onClick: openCoBot, title,
          'aria-current': active ? 'page' : undefined, 'aria-label': title,
          'aria-description': [primary, summary].filter(Boolean).join(' · '), 'data-recent': fullRow },
          h(avatars.Sidebar, { size: fullRow ? sidebarAvatarSize : 25 }),
          recent ? h('span', { className: 'mb-chat-preview' }, label,
            h('time', { title: date(recent.at) }, elapsed(recent.at)),
            h('span', { className: 'mb-chat-snippet', dir: 'auto' }, summary)) : label,
          !active && data?.enabled && data.latest > seen &&
            h('span', { role: 'status', 'aria-label': t('unread', { name: data.nickname || 'CoBot' }) })),
        show && visible?.length > 0 && h(RoomList, { key: selectedTag, filter: selectedTag, recent: visible, current, readOnly: data.readOnly }))
    }

    ctx.inject(['layout'], host => {
      layout = host.layout
      host.effect(() => avatars.connectPet(openCoBot, refresh, openHub))
      host.slots.inject('main', () => host.slots.register({ name: 'main', key: panel, locale: section }, Assistant))
      host.slots.inject('main', () => host.slots.register({ name: 'main', key: hubPanel, locale: section }, Hub))
      host.slots.inject('sidebar.panellist', () => host.slots.register({
        name: 'sidebar.panellist', id: hubPanel, order: 15, locale: section, label: () => t('hubTitle'),
      }, Mark))
      host.slots.inject('plugins.detail.actions', () => host.slots.register({
        name: 'plugins.detail.actions', id: hubPanel, locale: section,
      }, PluginAction))
      host.slots.inject('sidebar.session.action', () => host.slots.register({
        name: 'sidebar.session.action', id: panel, order: -100, locale: section,
      }, Launcher))
    })
  }
}
