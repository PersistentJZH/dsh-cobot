export function loadMemoryClient(dictionaries, styles, createHub, createChat, createLibrary, createReceipts, registerAssignments,
  createMentions, hasFileMention, createAvatars, createCatalog, createComposer, createComposerMenus, createTimeline, createUsage, createActivity,
  createDashboard, parseReviewDiff, createSkills, createMobile, relayURL, createTaskCenter,
  createCrew, createCrewForms, crewTargets, createAutomations, comicPortraits, createReplyText, logo, version,
  createReports, createUsageReport, createRunLog, createApprovals) {
  const section = 'dsh-cobot'
  window.__ModuleLoader__.load({
    id: section,
    factory(require) {
      const React = require('react')
      let MarkdownDelegateProvider
      try {
        MarkdownDelegateProvider = require('@deepseek-ai/dsh-client-ui-primitives/client').MarkdownDelegateProvider
      } catch { /* Older hosts still supply the Markdown slot. */ }
      return { inject: ['connection', 'slots', 'locale', 'sessions', 'uiWorkspace'],
        apply: ctx => apply(ctx, React, MarkdownDelegateProvider) }
    },
  })

  function apply(ctx, React, MarkdownDelegateProvider) {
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
        'task_in_progress', 'workspace_updating', 'handoff_empty', 'handoff_workspace', 'handoff_unavailable', 'assignment_too_long',
        'image_limit', 'image_invalid', 'image_unavailable', 'unsupported_reasoning_effort',
        'team_unavailable', 'worktree_requires_git_root', 'worktree_not_sent', 'worktree_unavailable', 'worktree_branch_managed',
        'review_changed', 'review_unavailable', 'clean_unavailable', 'worktree_branch_changed',
        'conflict', 'withdraw_unavailable', 'summary_too_long', 'snapshot_unavailable', 'cleanup_pending', 'not_sent', 'delivery_uncertain',
        'connector_unavailable', 'connector_write_failed', 'avatar_invalid', 'avatar_conflict', 'avatar_unavailable']
      return t('error.' + (specific.includes(error?.code) ? error.code : 'unavailable'))
    }
    async function call(method, args = {}, signal) {
      if (method === 'cobot') args = { ...args, language: t('language'), zone: Intl.DateTimeFormat().resolvedOptions().timeZone }
      const result = await ctx.connection.rpc.call('/api', 'cobot/' + method, args, signal)
      if (!result.ok) {
        const withdraw = method === 'cobot' && (args.op === 'withdraw' || args.op === 'crew' && args.action === 'withdraw')
        const code = withdraw && result.error.code === 'conflict' ? 'withdraw_unavailable' : result.error.code
        throw Object.assign(new Error(result.error.message), { code })
      }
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
          if (!event?.detail || event.detail === method || (event.detail === 'activity' && method === 'usage') ||
            (event.detail === 'skills' && method === 'cobot' && input.action === 'skills')) void load()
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
      return { busy, error, run, clearError: () => setError(null) }
    }
    function Problem({ error, dismiss }) {
      return error && h('p', { role: 'alert' }, explain(error), ' ',
        h('button', { type: 'button', onClick: dismiss || refresh }, t(dismiss ? 'crew.close' : 'refresh')))
    }
    function Mark({ size = 20 }) {
      return h('img', { className: 'mb-cobot-mark', src: logo, width: size, height: size, alt: '', draggable: false })
    }
    // A single bot stays legible at the sidebar's 16px size and inherits the host theme.
    function PanelIcon({ size = 16 }) {
      return h('svg', { width: size, height: size, viewBox: '0 0 16 16', 'aria-hidden': true, fill: 'none',
        stroke: 'currentColor', strokeWidth: 1, strokeLinecap: 'round' },
        h('rect', { x: 2.5, y: 4.5, width: 11, height: 9, rx: 3 }),
        h('path', { d: 'M8 4.5V2M1 8v2m14-2v2' }),
        h('circle', { cx: 8, cy: 2, r: 1, stroke: 'none', fill: 'currentColor' }),
        h('path', { d: 'M6 8v2m4-2v2', strokeWidth: 1.25 }))
    }
    let desktopFiles
    ctx.inject(['remote', 'remote:desktopFiles'], host => {
      desktopFiles = host.remote?.desktopFiles
      return () => { desktopFiles = undefined }
    })
    const imagePath = /\.(png|jpe?g|gif|webp|avif|bmp)$/i
    function ReplyFiles({ files, children }) {
      const [failed, setFailed] = useState(false)
      const paths = new Map(files.paths)
      const fileDrag = ctx.get('fileDrag')?.actions
      const fileImages = fileDrag && {
        fileDrag,
        labels: { dialog: t('crew.image'), open: t('previewImage'), close: t('crew.close'),
          loading: t('loading'), failed: t('imageFailed') },
        resolve(path) {
          const full = paths.get(path)
          if (full && imagePath.test(full))
            return new URL('api/file?path=' + encodeURIComponent(full), document.baseURI).href
        },
      }
      async function openFile(path) {
        const full = paths.get(path)
        try {
          // The CoBot panel has no session sidebar. Use the host desktop's
          // viewer for documents and reveal other files without launching them.
          const reveal = !imagePath.test(full) && !/\.(html?|pdf|txt|md)$/i.test(full)
          const result = full && await desktopFiles?.open({ path: full, ...(reveal && { action: 'reveal' }) })
          setFailed(!result?.ok)
        } catch { setFailed(true) }
      }
      const content = MarkdownDelegateProvider && paths.size
        ? h(MarkdownDelegateProvider, { openFile, fileImages }, children) : children
      return h(React.Fragment, null, content,
        (files.unavailable || !MarkdownDelegateProvider || failed) && h('small', { role: 'alert' }, t('openFileFailed')))
    }
    function Markdown({ text, render, running = false, replyFiles }) {
      const fallback = h('div', { className: 'mb-plain' }, text)
      if (!render) return fallback
      // DSH fetches remote images even without a file delegate. Keep external
      // and reference-style images as links, without flattening the message.
      const body = text.includes('![') && /https?|&#/i.test(text)
        ? text.replace(/!\[(?![^[\]\n]*\]\(\s*<?(?:\/|[a-z]:[\\/]|[\p{L}\d_ .-]+[/.]))/giu, '[')
        : text
      const content = render('conversation.chat.reasoning.content', { text: body, running }, { fallback })
      return replyFiles && !running ? h(ReplyFiles, { files: replyFiles }, content) : content
    }
    const ui = { ctx, React, h, section, t, date, Mark, Markdown, createReplyText, Problem, useView, useAction }
    const approvals = createApprovals?.({ ...ui, call,
      refresh: () => changes.dispatchEvent(new CustomEvent('refresh', { detail: 'cobot' })) })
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
    function setRoute(next) {
      route = next
      for (const listener of listeners) listener()
    }
    function navigate(next) {
      setRoute(next)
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
    function openCrew(page, room, target) {
      navigate({ page: room === 'cobot' ? undefined : page, room, takeTask() {
        const value = target
        target = undefined
        return value
      } })
    }
    function openHub(tab, destination, back) {
      // The native sidebar opens the default page. Shortcuts also remember
      // their caller, including null, which returns to the current conversation.
      const previous = layout.panelInfo.getSnapshot().activePanelId
      request = { tab, destination, back: back ?? (() => layout.selectPanel(previous)) }
      layout.selectPanel(hubPanel)
    }
    const mobile = 'dshDesktop' in window && createMobile?.({ ...ui, call, openHub, relayURL })
    const crew = createCrew({ ...ui, mobile, avatars, call, openCrew, openCoBot, openHub, createCrewForms, crewTargets, comicPortraits,
      createMentions, hasFileMention, createComposerMenus, explain })
    const Automations = createAutomations({ ...ui, icon: crew.icon, explain })
    const Hub = createHub({ ...ui, mobile, avatars, createLibrary, createUsage, createActivity, createDashboard, createSkills, call, openCoBot,
      createReports, createUsageReport, createRunLog, Face: crew.Face, openCrew,
      version, crewIcon: crew.icon, Permissions: crew.Connectors, AssistantPermissions: crew.AssistantPermissions,
      getRequest: () => request, consume: current => { if (request === current) request = undefined } })
    const openLibrary = target => openHub('manage', target)
    const openSkills = target => openHub('skills', target)
    const Receipt = createReceipts({ ...ui, call, openLibrary, openSkills, openCoBot })
    const assignmentLookup = registerAssignments({ ...ui, call, avatars, icon: crew.icon })
    const Chat = createChat({ ...ui, mobile, avatars, Receipt, openHub, call, createMentions, hasFileMention, createComposer, createComposerMenus, createTimeline, crewIcon: crew.icon,
      parseReviewDiff, createTaskCenter, openCrew, Automations, Overview: crew.Overview, useSidebar: crew.useSidebar })
    function Assistant(props) {
      const destination = useRoute()
      const renderApprovals = (room, model) => approvals && h(approvals.Approvals, {
        room, model, SessionProvider: props.SessionProvider, renderSlot: props.renderSlot,
      })
      return destination.page
        ? h(crew.Panel, { ...props, ...destination, Automations, renderApprovals, useRoomTasks: Chat.useRoomTasks,
          key: destination.page + ':' + destination.room })
        : h(Chat, { ...props, destination, renderApprovals })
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
            title: label, 'aria-pressed': selected === key, disabled: !choose, onClick: () => choose(selected === key ? '' : key) }, label)))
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

    const selectableBot = entry => !entry.group && entry.room !== 'cobot'
    function recentRoom(entry, { current, filter, readOnly, choose, pick }, pin, busy) {
      const { room, group, bots, at, text, imageCount, author, running, pinned = false, tags, attentionCount, inGroup } = entry
      const title = group?.name || bots[0].name
      const labels = !group && tags?.join(' · ')
      const summary = crew.taskPreview(entry) || (running && current !== room ? t('crew.replying') :
        (author ? author + ' · ' : '') + (sidebarSummary(text) || (imageCount ? '[' + t('crew.image') + ']' : '')))
      const hint = labels ? title + ' · ' + labels : title
      const description = labels ? [labels, summary].filter(Boolean).join(' · ') : summary
      const face = h(crew.Face, { group, bots, bot: group ? null : bots[0], size: sidebarAvatarSize })
      const preview = h('span', { className: 'mb-chat-preview' },
        h('span', { className: 'mb-bot-title' },
          h('span', { className: 'mb-chat-name', dir: 'auto' }, title), labels && h(BotTags, { tags, filter })),
        h('time', { title: date(at) }, elapsed(at)),
        h('span', { className: 'mb-chat-snippet', 'data-attention': !!attentionCount || undefined, dir: 'auto' },
          summary || t(group ? 'crew.groups' : 'crew.botHello')))
      if (pick) {
        const selectable = selectableBot(entry)
        return h(selectable ? 'label' : 'div', { key: room, className: 'mb-launch-room', title: hint },
          selectable && pick(room, title, description), face, preview)
      }
      const action = t(pinned ? 'crew.unpin' : 'crew.pin')
      return h('div', { className: 'mb-launch-room', key: room, 'data-pinned': pinned, 'data-bot-actions': !group || undefined },
        h('button', { type: 'button', 'data-memory': 'crew-launch', 'data-room': room,
          'aria-current': current === room ? 'page' : undefined, 'aria-label': title, 'aria-description': description,
          'data-recent': true, onClick: () => openCrew('chat', room), title: hint }, face, preview),
        pin ? h('button', { type: 'button', className: 'mb-launch-pin', 'data-memory': 'crew-pin', 'data-room': room,
          title: action, 'aria-label': action + ' ' + title, 'aria-pressed': pinned, 'aria-disabled': busy,
          onClick: () => pin('cobot', { op: 'crew', action: 'pin', room, pinned: !pinned }) }, crew.icon('pin', 14)) :
          pinned && h('span', { className: 'mb-launch-pin', title: t('crew.pin') }, crew.icon('pin', 14)),
        !group && h(crew.BotMenu, { bot: { id: room, name: title },
          blocked: readOnly ? t('error.read_only') : inGroup ? t('crew.inGroup') : running ? t('crew.replying') : undefined,
          choose: (kind, id) => choose({ kind, id, name: title }) }))
    }

    function RoomList(props) {
      const { recent, current, readOnly, list, savedOffset } = props
      const { run, busy, error } = useAction('cobot')
      const index = recent.findIndex(entry => entry.room === current)
      const firstUnpinned = recent.findIndex(entry => !entry.pinned)
      function edges(node) {
        node.toggleAttribute('data-above', node.scrollTop > 1)
        node.toggleAttribute('data-below', node.scrollHeight - node.clientHeight - node.scrollTop > 1)
      }
      // A status refresh alone must not pull someone back to the selected room.
      React.useLayoutEffect(() => {
        const node = list.current
        // The picker remounts this list. Restore only on an explicit mode switch,
        // not when navigating to another chat or opening a newly created group.
        const offset = savedOffset.current
        savedOffset.current = undefined
        if (offset != null) node.scrollTop = offset
        function reveal() {
          const focused = node.querySelector('.mb-launch-room:focus-within')
          const target = focused || (offset == null ? node.children[index] : null)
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
        recent.map(entry => recentRoom(entry, props, !readOnly && run, busy)), h(Problem, { error }))
    }

    function RoomSearch({ title, primary, recent, query, search, close, ...listProps }) {
      // The sidebar has every room in display order. Only the directory has roles and group goals.
      const { data, error } = useView('cobot', { op: 'crew', action: 'list' }, 5000)
      const directory = new Map(data && [...data.bots, ...data.groups].map(room => [room.id, room]))
      const matches = crew.roomFilter(query)
      const main = matches({ name: title })
      const results = recent.filter(row => matches(directory.get(row.room) ||
        { name: row.group?.name || row.bots[0].name, tags: row.tags }))
      function keyDown(event) {
        if (event.nativeEvent.isComposing || event.target.closest('[role=menu]')) return
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopPropagation()
          close()
          return
        }
        if (event.key !== 'Enter' || event.target.type !== 'search' || !query.trim()) return
        event.preventDefault()
        event.stopPropagation()
        if (main && !results.length) openCoBot()
        else if (!main && results.length === 1) openCrew('chat', results[0].room)
      }
      return h('section', { className: 'mb mb-launch-search', 'aria-label': t('crew.list'), onKeyDown: keyDown },
        h('div', { className: 'mb-launch-query' }, crew.icon('search', 15),
          h('input', { type: 'search', autoFocus: true, autoComplete: 'off', dir: 'auto', value: query,
            'aria-label': t('crew.search'), placeholder: t('crew.searchChats'), title: t('crew.search'),
            onChange: e => search(e.target.value) }),
          h('button', { type: 'button', 'data-memory': 'crew-search-close', title: t('hub.close'),
            'aria-label': t('hub.close'), onClick: close }, crew.icon('close', 14))),
        main && primary,
        results.length > 0 && h(RoomList, { ...listProps, recent: results }),
        error ? h(Problem, { error }) : !main && !results.length &&
          h('small', { role: 'status' }, t(data ? 'crew.empty' : 'loading')))
    }

    function PanelToggle({ wide }) {
      const key = section + '.panelsCollapsed'
      const [collapsed, fold] = useState(() => {
        try { return window.localStorage.getItem(key) === 'true' }
        catch { return false }
      })
      function toggle() {
        fold(!collapsed)
        try { window.localStorage.setItem(key, String(!collapsed)) }
        catch { /* Keep the toggle usable when storage is disabled. */ }
      }
      return wide && h('button', { type: 'button', className: 'mb-panel-toggle', 'data-memory': 'toggle-panels',
        'aria-expanded': !collapsed, onClick: toggle }, t('panelGroup'), crew.icon(collapsed ? 'right' : 'down', 13))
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
      const [query, search] = useState()
      const searching = query !== undefined
      const [filter, setFilter] = useState('')
      const [batchMode, setBatchMode] = useState()
      const editable = !!rooms && !data.readOnly
      const batch = editable && (batchMode === 'select' || batchMode === 'removing')
      const tags = new Map()
      if (rooms) for (const entry of rooms.recent) for (const tag of entry.tags || []) {
        const key = crew.tagKey(tag)
        if (key && !tags.has(key)) tags.set(key, tag)
      }
      // Losing the last matching tag on refresh must not widen Select all.
      const filterKey = rooms && filter ? crew.tagKey(filter) : ''
      if (batch && filter && !tags.has(filterKey)) tags.set(filterKey, filter)
      const selectedTag = tags.has(filterKey) ? filterKey : ''
      useEffect(() => {
        if (!rooms) search()
        if (rooms && filter && !selectedTag) setFilter('')
      }, [!!rooms, filter, selectedTag])
      const visible = selectedTag ? rooms.recent.filter(entry => entry.tags?.some(tag => crew.tagKey(tag) === selectedTag)) : rooms?.recent
      const bots = editable ? visible.filter(selectableBot) : []
      useEffect(() => {
        // On reconnect discard the selection and names, but don't lose the warning
        // that a confirmed deletion may have stopped partway through.
        if (!editable && batchMode === 'select') setBatchMode()
        if (!editable && batchMode === 'removing') setBatchMode('interrupted')
      }, [editable, batchMode])
      const fullRow = !!(recent || (rooms && rooms.recent.length))
      const show = !rooms || !collapsed || batch
      const [creating, create] = useState()
      const [target, choose] = useState()
      const listSearch = React.useRef(null)
      const selectButton = React.useRef(null)
      const list = React.useRef(null)
      const savedOffset = React.useRef()
      function closeSearch() {
        search()
        listSearch.current?.focus({ preventScroll: true })
      }
      function startSelection() {
        savedOffset.current = list.current?.scrollTop
        setBatchMode('select')
      }
      function finishSelection() {
        if (batch) savedOffset.current = list.current?.scrollTop
        setBatchMode()
        requestAnimationFrame(() => (selectButton.current || listSearch.current)?.focus({ preventScroll: true }))
      }
      function created(id) {
        setBatchMode()
        search()
        fold(false)
        setFilter('')
        openCrew('chat', id)
      }
      function leaveRemovedRoom(id) {
        if (route.page === 'chat' && route.room === id) setRoute({ page: 'list' })
      }
      function removed(id) {
        choose()
        leaveRemovedRoom(id)
        requestAnimationFrame(() => listSearch.current?.focus({ preventScroll: true }))
      }
      const primaryRow = show && h('button', { type: 'button', 'data-memory': 'cobot-launch', onClick: openCoBot, title,
        disabled: batch, 'aria-current': !batch && active ? 'page' : undefined, 'aria-label': title,
        'aria-description': [primary, summary].filter(Boolean).join(' · '), 'data-recent': fullRow },
        h(avatars.Sidebar, { size: fullRow ? sidebarAvatarSize : 25 }),
        recent ? h('span', { className: 'mb-chat-preview' }, label,
          h('time', { title: date(recent.at) }, elapsed(recent.at)),
          h('span', { className: 'mb-chat-snippet', dir: 'auto' }, summary)) : label,
        !active && data?.enabled && data.latest > seen &&
          h('span', { role: 'status', 'aria-label': t('unread', { name: data.nickname || 'CoBot' }) }))
      // Keep the same rows and filter in view while choosing bots. Don't expose
      // navigation, pinning or row menus inside the selection surface.
      function renderRooms(pick) {
        const primary = h('div', { className: 'mb mb-launch-room', 'data-bot-actions': !pick || undefined }, primaryRow,
          !pick && h(crew.BotMenu, { bot: { id: 'cobot', name: title }, blocked: t('crew.mainRemoveBlocked'), cleanup: editable,
            choose: key => key === 'row-cleanup' ? create('cleanup') : openHub('assistant', { room: 'cobot' }) }))
        if (searching) return h(RoomSearch, { title, primary, recent: rooms.recent, current, list, savedOffset, query, search,
          readOnly: data.readOnly, choose, close: closeSearch })
        return h(React.Fragment, null,
          tags.size > 0 && h(RoomTags, { tags, selected: selectedTag, choose: pick ? undefined : key => setFilter(tags.get(key) || '') }),
          primary,
          visible.length > 0 && h(RoomList, { key: selectedTag, filter: selectedTag, recent: visible, current,
            list, savedOffset, readOnly: data.readOnly, choose, pick }))
      }
      return h('div', { className: 'mb-launch', 'data-wide': wide },
        hide, h('div', null, children),
        batch ? h(crew.BotSelection, { bots, renderRooms, tag: tags.get(selectedTag), close: finishSelection, created, removed: leaveRemovedRoom,
          removing: active => setBatchMode(active ? 'removing' : 'select') }) :
        wide && h('div', { className: 'mb mb-launch-label' }, rooms ?
          h('button', { type: 'button', 'aria-expanded': show, onClick: () => { search(); fold(!collapsed) } },
            h('span', null, t('assistantGroup')), h('span', null, '· ' + rooms.count), crew.icon('right', 13)) : t('assistantGroup'),
          mobile && h(mobile.SidebarStatus),
          rooms && h('button', { type: 'button', ref: listSearch, 'data-memory': 'crew-list', title: t('crew.search'),
            'aria-label': t('crew.searchChats'), 'aria-expanded': searching,
            onClick: () => { fold(false); search(searching ? undefined : '') } }, crew.icon('search', 16)),
          bots.length > 0 && h('button', { type: 'button', ref: selectButton, 'data-memory': 'crew-select', disabled: searching,
            title: t('crew.selectBots'), 'aria-label': t('crew.selectBots'), onClick: startSelection }, crew.icon('list', 17)),
          editable && h(crew.CreateMenu, { choose: create })),
        wide && batchMode === 'interrupted' && h('div', { className: 'mb mb-batch-warning', role: 'alert' },
          h('span', null, t('crew.removeInterrupted')),
          h('button', { type: 'button', 'aria-label': t('crew.close'), onClick: finishSelection }, crew.icon('close', 14))),
        rooms && creating && (creating === 'cleanup' ? h(crew.CleanupDialog, { close: () => create(), readOnly: data.readOnly }) :
          h(crew.CreateDialog, { kind: creating, close: () => create(), created })),
        !batch && show && (rooms ? renderRooms() : primaryRow),
        h(PanelToggle, { wide }),
        wide && target && h(crew.RoomAction, { key: target.id, target, close: () => choose(), removed }))
    }

    // The native header menu owns the session ID. Opening the menu alone
    // must not read the conversation or trigger a model request.
    ctx.inject(['contextMenus'], host => {
      const menus = host.contextMenus
      const key = section + '.handoff'
      const pending = new Set()
      async function handoff(sessionId) {
        if (pending.has(sessionId)) return
        pending.add(sessionId)
        try {
          menus.notify(t('handoff.pending'))
          const { taskId } = await call('cobot', { op: 'handoff', sessionId })
          changes.dispatchEvent(new CustomEvent('refresh', { detail: 'cobot' }))
          menus.notify(t('handoff.saved'), true, {
            label: t('crew.viewTask'), failureLabel: t('center.unavailable'),
            run: () => openCrew('chat', 'cobot', taskId),
          })
        } catch (error) {
          menus.notify(explain(error))
        } finally {
          pending.delete(sessionId)
        }
      }
      host.slots.inject('contextMenu.icon', () => host.slots.register({
        name: 'contextMenu.icon', key,
      }, () => crew.icon('tasks', 16)))
      host.effect(() => menus.register({
        id: key, target: 'sessionHeader', order: 300, observe: () => [ctx.locale],
        resolve: ({ sessionId }) => [{
          id: 'handoff', label: t(pending.has(sessionId) ? 'handoff.pending' : 'handoff.label'), icon: { key },
          separatorBefore: true, disabled: pending.has(sessionId), run: () => handoff(sessionId),
        }],
      }))
    })

    ctx.inject(['layout'], host => {
      layout = host.layout
      host.effect(() => avatars.connectPet(openCoBot, refresh, openHub, openCrew))
      if (mobile) host.slots.inject('shell.overlay', () => host.slots.register({
        name: 'shell.overlay', id: section + '/mobile-status', locale: section,
      }, mobile.Monitor))
      host.slots.inject('main', () => host.slots.register({ name: 'main', key: panel, locale: section,
        children: { 'cobot.approval': { kind: 'single', scope: 'session' } } }, Assistant))
      if (approvals) host.slots.inject('cobot.approval', () =>
        host.slots.register({ name: 'cobot.approval' }, approvals.Card))
      host.slots.inject('main', () => host.slots.register({ name: 'main', key: hubPanel, locale: section }, Hub))
      host.slots.inject('sidebar.panellist', () => host.slots.register({
        name: 'sidebar.panellist', id: hubPanel, order: 15, locale: section, label: () => t('hubTitle'),
      }, PanelIcon))
      host.slots.inject('plugins.detail.actions', () => host.slots.register({
        name: 'plugins.detail.actions', id: hubPanel, locale: section,
      }, PluginAction))
      host.slots.inject('sidebar.session.action', () => host.slots.register({
        name: 'sidebar.session.action', id: panel, order: -100, locale: section,
      }, Launcher))
    })
  }
}
