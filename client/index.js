export function loadMemoryClient(dictionaries, styles, createHub, createChat, createLibrary, createReceipts, registerAssignments,
  createMentions, hasFileMention, createAvatars, createCatalog, createComposer, createTimeline, createUsage, createActivity,
  createDashboard, parseReviewDiff, createSkills, createTaskCenter) {
  const section = 'dsh-memory-bond'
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
      if (['access_changed', 'revoked'].includes(error?.code)) return t('error.conflict')
      if (error?.code === 'task_unavailable') return t('center.unavailable')
      if (error?.code === 'workspace_unavailable') return t('error.project_unavailable')
      const specific = ['invalid_input', 'model_unavailable', 'read_only', 'project_unavailable', 'file_unavailable', 'draft_unavailable',
        'review_changed', 'review_unavailable', 'clean_unavailable', 'worktree_branch_changed',
        'conflict', 'summary_too_long', 'snapshot_unavailable', 'cleanup_pending', 'not_sent', 'delivery_uncertain',
        'connector_unavailable', 'connector_write_failed', 'avatar_invalid', 'avatar_conflict', 'avatar_unavailable']
      return t('error.' + (specific.includes(error?.code) ? error.code : 'unavailable'))
    }
    async function call(method, args = {}, signal) {
      if (method === 'bond') args = { ...args, language: t('language'), zone: Intl.DateTimeFormat().resolvedOptions().timeZone }
      const result = await ctx.connection.rpc.call('/api', 'memory-bond/' + method, args, signal)
      if (!result.ok) throw Object.assign(new Error(result.error.message), { code: result.error.code })
      if (method === 'bond' && args.op === 'send' && result.value.accepted === false)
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
    const ui = { ctx, React, h, section, t, date, Mark, Markdown, Problem, useView, useAction }
    const avatars = createAvatars({ ...ui, call, createCatalog })
    const panel = section + '/bond'
    const hubPanel = section + '/hub'
    let layout, request
    const openBond = () => layout.selectPanel(panel)
    function openHub(tab, destination, back) {
      // The native sidebar opens the default page. Shortcuts also remember
      // their caller, including null, which returns to the current conversation.
      const previous = layout.panelInfo.getSnapshot().activePanelId
      request = { tab, destination, back: back ?? (() => layout.selectPanel(previous)) }
      layout.selectPanel(hubPanel)
    }
    const Hub = createHub({ ...ui, avatars, createLibrary, createUsage, createActivity, createDashboard, createSkills, call, openBond,
      getRequest: () => request, consume: current => { if (request === current) request = undefined } })
    const openLibrary = target => openHub('manage', target)
    const openSkills = target => openHub('skills', target)
    const Receipt = createReceipts({ ...ui, call, openLibrary, openSkills, openBond })
    const assignmentLookup = registerAssignments({ ...ui, call, avatars })
    const Chat = createChat({ ...ui, avatars, Receipt, openHub, call, createMentions, hasFileMention, createComposer, createTimeline,
      parseReviewDiff, createTaskCenter })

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

    function Launcher({ wide, children, usePanelInfo }) {
      const selected = usePanelInfo(info => info.activePanelId)
      const active = selected === panel
      const { data } = useView('bond', { op: 'status' }, 3000)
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
          const note = new window.Notification(t('bondTitle'), { body: t('notice.' + kind) })
          popup.current = note
          note.onclick = () => {
            dismiss()
            window.focus()
            openBond()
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
        // On connection or reconnection, establish a baseline without replaying
        // previous alerts. Advance it even when quiet hours hide the alert.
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
      // filtered Bond thread here instead of a second, unfiltered sidebar row.
      const hide = data?.sessionId && h('style', null,
        '[role="treeitem"][data-row-key="session:' + CSS.escape(data.sessionId) + '"] { display:none !important }')
      const recent = wide && data?.enabled && data.preview
      const title = data?.nickname || t('bondTitle')
      const label = wide && h('span', { className: 'mb-chat-name', dir: 'auto' }, title)
      return h('div', { className: 'mb-launch', 'data-wide': wide },
        hide, h('div', null, children),
        wide && h('span', { className: 'mb-launch-label' }, t('assistantGroup')),
        h('button', { type: 'button', 'data-memory': 'bond-launch', onClick: openBond, title,
          'aria-current': active ? 'page' : undefined, 'aria-label': title,
          'aria-description': recent?.text, 'data-recent': !!recent },
          h(avatars.Sidebar, { large: !!recent }),
          recent ? h('span', { className: 'mb-chat-preview' }, label,
            h('time', { title: date(recent.at) }, elapsed(recent.at)),
            h('span', { className: 'mb-chat-snippet', dir: 'auto' }, recent.text)) : label,
          !active && data?.enabled && data.latest > seen &&
            h('span', { role: 'status', 'aria-label': t('unread', { name: data.nickname || 'Bond' }) })))
    }

    ctx.inject(['layout'], host => {
      layout = host.layout
      host.effect(() => avatars.connectPet(openBond, refresh, openHub))
      host.slots.inject('main', () => host.slots.register({ name: 'main', key: panel, locale: section }, Chat))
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
