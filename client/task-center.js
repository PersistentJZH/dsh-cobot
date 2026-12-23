// Both the board and the badge count authorized tasks, never their assignments.
export function createTaskCenter({ React, h, t, icon, date, Problem, Project, Worktrees, SkillSuggestion,
  openHub, settled, completed, progress, useView }) {
  const { useRef, useState } = React
  const label = (key, args) => t('center.' + key, args)
  const lanes = ['attention', 'active', 'following']
  const channel = group => lanes.includes(group) ? 'current' : group
  const sourceName = app => app === 'bond' ? label('bond') : t('connectors.' + app)
  // Measure the space left by the host sidebar. Keep a user's split ratio
  // across window changes without carrying a desktop pixel width to a laptop.
  const minChat = 340, minPanel = 364
  let preferredRatio
  const needsInput = ['waiting', 'blocked', 'resume_required', 'uncertain', 'paused']
  const priority = [...needsInput, 'failed', 'unsent', 'wrongBranch', 'uncommitted', 'retest', 'review', 'retained', 'proposed']
  const reasons = (task, project, info) => {
    const { status, worktree: tree } = project
    if (needsInput.includes(status)) return status
    if (tree?.decision || tree?.cleaned) return
    if (tree && settled(status)) {
      if (info?.state === 'included') return
      if (['wrongBranch', 'uncommitted'].includes(info?.state)) return info.state
      if (tree.integration && (tree.integration.outcome === 'failed' ||
        (info?.state === 'changes' && (info.retest || tree.integration.outcome !== 'passed'))))
        return 'retest'
      if (info?.state === 'changes') return 'review'
      if (!info) return 'checking'
    }
    if (task.status === 'active' && ['failed', 'unsent'].includes(status)) return status
  }
  function summarize(tasks, states, readOnly) {
    const groups = { attention: [], active: [], following: [], ended: [], archived: [] }
    const byId = new Map()
    const now = Date.now()
    for (const task of tasks) {
      const { projects = [], stage, evidence = [] } = task
      const flags = projects.map(p => reasons(task, p, states.get(p.sessionId)))
      const running = task.status === 'stopping' || projects.some(p => !settled(p.status) && p.status !== 'unsent') ||
        (!projects.length && task.status === 'active' && (!stage || stage === 'approved'))
      const cancelled = task.status === 'cancelled'
      const stopping = task.status === 'stopping'
      const checking = !running && !cancelled && !readOnly && flags.includes('checking')
      const decide = !running && !task.archived && task.status !== 'cancelled' && ['proposed', 'following'].includes(stage)
      const snoozed = decide && task.snoozeUntil > now
      if (task.retained) flags.push('retained')
      if (decide && !snoozed && (stage === 'proposed' || task.snoozeUntil)) flags.push('proposed')
      // Follow-up preferences never suppress an outstanding project decision.
      const reason = !task.archived && priority.find(flag => flags.includes(flag))
      // Cancellation ends the request even when there are retained changes.
      // Keep the evidence available in history, without requesting a decision.
      const group = task.archived ? 'archived' : cancelled ? 'ended' : stopping ? 'active'
        : reason ? 'attention' : running || checking ? 'active'
        : decide ? 'following' : 'ended'
      const spaces = [...new Set(projects.map(p => p.workspaceTitle || p.workspace).filter(Boolean))]
      const sources = evidence.length ? [...new Set(evidence.map(e => e.app))] : ['bond']
      const assignment = projects.find(p => p.title && !spaces.includes(p.title))?.title
      const title = projects.length > 1 && assignment && (!task.title || task.title === assignment)
        ? label('assignmentGroup', { title: assignment, count: projects.length })
        : task.title || assignment || spaces[0] || evidence[0]?.label || t(task.source === 'user' ? 'userTask' : 'bondTask')
      // Keep branch checks pending. Lead with the completed reports only
      // when there are no other decisions such as a review or local edits.
      const branchCheck = group === 'attention' && reason === 'wrongBranch' &&
        flags.every(flag => !flag || flag === 'wrongBranch') &&
        projects.every(p => p.status === 'complete' && !p.worktree?.integration)
      const item = { task, group, title, spaces, sources, reason, checking, decide, snoozed, branchCheck, running,
        updated: task.updated ?? task.created, canCancel: task.canCancel && !decide && task.status === 'active' && !task.archived,
        canClean: task.canCleanup && !cancelled && !checking && (group === 'ended' || group === 'attention' && reason === 'retained'),
        reviews: flags.filter(value => value === 'review').length }
      groups[group].push(item)
      byId.set(task.id, item)
    }
    groups.attention.sort((a, b) => priority.indexOf(a.reason) - priority.indexOf(b.reason))
    const count = groups.attention.length || groups.active.length
    const badge = count && (groups.attention.length ? 'attention' : 'active')
    return { groups, byId, count, badge, summary: count ? label(badge + 'Count', { count }) : '' }
  }

  function outcome({ task, reason, group, reviews, checking, snoozed, branchCheck }) {
    const { projects = [] } = task
    if (group === 'archived') return label(['ignored', 'resolved'].includes(task.stage) ? task.stage : 'archived')
    if (task.status === 'stopping') return label('stopping')
    if (task.status === 'cancelled') return t('cancelled')
    if (branchCheck) return label('completedCheck')
    if (reason === 'review') return label('review', { count: reviews })
    if (['retest', 'retained', 'proposed'].includes(reason)) return label(reason)
    if (reason === 'uncommitted' || reason === 'wrongBranch') return t('worktree.state.' + reason)
    if (reason) return t(reason)
    if (checking) return label('checking')
    if (group === 'following') return snoozed ? label('snoozed', { date: date(task.snoozeUntil) }) : label('tracking')
    if (group === 'active') {
      const inFlight = projects.find(p => !settled(p.status))
      return t(inFlight?.status || 'active')
    }
    if (['ignored', 'resolved'].includes(task.stage)) return label(task.stage)
    if (projects.some(p => p.status === 'failed')) return t('failed')
    return t(projects.length && projects.every(p => completed(p.status)) ? 'complete' : 'ended')
  }

  function Assignments({ task, actions }) {
    // Neither snapshots nor integration results can join a batch of inputs.
    const batches = new Map()
    for (const p of task.projects) {
      const key = !p.worktree || p.worktree.integration ? p.sessionId : JSON.stringify([p.workspace, !!p.worktree.snapshot])
      if (!batches.has(key)) batches.set(key, [])
      batches.get(key).push(p)
    }
    return Array.from(batches, ([key, projects]) => projects[0].worktree
      ? h(Worktrees, { key, projects, actions, showWorkspace: batches.size > 1 })
      : h(Project, { key, ...projects[0], activity: true, stoppable: task.projects.length > 1,
        result: actions.reports.get(projects[0].sessionId), showResult: task.projects.length === 1, render: actions.render,
        workspace: projects[0].workspaceTitle || projects[0].workspace, actions }))
  }

  function Evidence({ evidence }) {
    return h('ul', { className: 'mb-center-sources', 'aria-label': label('sources') },
      evidence.map(({ app, label: name, url }, key) => {
        // A source may be just a label. Never render supplied markup or guess a URL.
        const source = t('connectors.' + app) + ' · ' + name
        let href
        if (url && URL.canParse(url)) {
          const link = new URL(url)
          const valid = app === 'github' ? link.hostname === 'github.com' :
            app === 'feishu' && /(^|\.)(feishu\.cn|larksuite\.com)$/u.test(link.hostname)
          if (valid && link.protocol === 'https:' && !link.username && !link.password && !link.port) href = link.href
        }
        return h('li', { key, dir: 'auto' }, href
          ? h('a', { href, target: '_blank', rel: 'noopener noreferrer', 'data-memory': 'task-source' },
            source, icon('open', 13)) : source)
      }))
  }

  const paths = {
    add: 'M12 4v16M4 12h16',
    board: 'M4 4h16a1 1 0 0 1 1 1v14a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1ZM9 4v16m6-16v16',
    list: 'M9 5h12M9 12h12M9 19h12M3 5h1M3 12h1M3 19h1',
    filter: 'M3 7h4m4 0h10M3 17h10m4 0h4M11 7a2 2 0 1 1-4 0 2 2 0 1 1 4 0Zm6 10a2 2 0 1 1-4 0 2 2 0 1 1 4 0Z',
    search: 'M18 10.5a7.5 7.5 0 1 1-15 0 7.5 7.5 0 1 1 15 0ZM16 16l5 5',
    expand: 'M4 9V4h5m6 0h5v5m0 6v5h-5M9 20H4v-5',
    shrink: 'M4 9h5V4m6 0v5h5m0 6h-5v5M9 20v-5H4',
    more: 'M4 12h.2M12 12h.2M20 12h.2',
    back: 'M20 12H4m6-6-6 6 6 6',
    prev: 'm6 15 6-6 6 6',
    attention: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0ZM12 7.5v5.1m0 3.7h.01',
    active: 'M12 3a9 9 0 1 1-9 9M3.7 8.5l.6-1.2m2.4-2.5 1.2-.7M12 8v4l3 1.5',
    following: 'M12 3.5a8.5 8.5 0 1 1-7.8 5.1M3 4v5h5M12 7.5V12l3 1.6',
    ended: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M8 12l3 3 5-6',
    archived: 'M3 4h18v5H3zM5 9v11h14V9M10 13h4',
    organize: 'm4 15 7-7 5 5-7 7H4zM13 10l7-7M4 20h17M8 12l5 5',
  }
  const glyph = (name, size = 17) => h('svg', { width: size, height: size, viewBox: '0 0 24 24',
    'aria-hidden': true, fill: 'none', stroke: 'currentColor', strokeWidth: name === 'more' ? 3.3 : 1.8,
    strokeLinecap: 'round', strokeLinejoin: 'round' }, h('path', { d: paths[name] }))
  const button = (name, text, onClick, props) => h('button', { type: 'button', 'data-memory': 'task-' + name,
    onClick, ...props }, text)
  const named = name => ({ title: label(name), 'aria-label': label(name) })
  const number = n => h('span', { className: 'mb-center-number' }, n)
  const badge = item => h('span', { className: 'mb-center-chip',
    'data-muted': item.task.status === 'cancelled' || item.task.stage === 'ignored' || undefined,
    'data-alert': !item.branchCheck && ['failed', 'retest', 'wrongBranch'].includes(item.reason) && item.group === 'attention' || undefined },
  outcome(item))

  function brand(app) {
    const svg = { width: 18, height: 18, 'aria-hidden': true, viewBox: '0 0 24 24' }
    const mark = app === 'feishu' ? h('svg', svg,
      h('path', { fill: '#16c69e', d: 'M3 4c3.2 8 9 10 16 7-7 7-17 2-16-7Z' }),
      h('path', { fill: '#3077f0', d: 'M1 8c4.4 7.4 11.8 9.1 18 3.4l-6 7Q11 21 8 20L1 17Z' }),
      h('path', { fill: '#12b7ea', d: 'M9 12 17 3q1-1.4 3 .2l3 3-2 .3Q18 7 17 9l-3 4Z' }))
      : app === 'github' ? h('svg', { ...svg, fill: 'currentColor' }, h('path', { d: 'M12 .5a11.8 11.8 0 0 0-3.74 23c.6.1.81-.26.81-.57v-2.2c-3.3.74-4-1.39-4-1.39-.54-1.36-1.31-1.72-1.31-1.72-1.08-.74.08-.72.08-.72 1.19.08 1.82 1.22 1.82 1.22 1.06 1.8 2.78 1.28 3.46.98.11-.76.42-1.29.76-1.59-2.64-.3-5.41-1.31-5.41-5.86 0-1.29.46-2.35 1.22-3.18-.12-.3-.53-1.51.12-3.15 0 0 1-.32 3.26 1.21a11.5 11.5 0 0 1 5.94 0c2.26-1.53 3.26-1.21 3.26-1.21.65 1.64.24 2.85.12 3.15.76.83 1.22 1.89 1.22 3.18 0 4.56-2.78 5.56-5.42 5.86.42.36.8 1.1.8 2.21v3.21c0 .31.22.67.82.56A11.8 11.8 0 0 0 12 .5Z' }))
        : h('svg', { ...svg, viewBox: '0 0 128 128', fill: 'none', stroke: 'currentColor', strokeWidth: 13 },
          h('path', { d: 'M64 60 54 45.6Q49.5 39 41.2 39H28.5C18.5 39 12 46 12 56v8c0 10 6.7 17 17 17h12.2c6.2 0 9.7-2.5 13.8-8l18-26c4.1-5.5 7.6-8 13.8-8H99c10.3 0 17 7 17 17v8c0 10-6.5 17-16.5 17H86.8q-8.3 0-12.8-6.6L64 60Z' }))
    return h('span', { key: app, className: 'mb-center-brand', 'data-app': app }, mark)
  }
  const source = item => h('span', { className: 'mb-center-source' }, item.sources.map(brand),
    h('span', null, item.sources.map(sourceName).join(' · ')))
  function when({ updated }) {
    if (!updated) return
    const at = new Date(updated)
    const today = at.toDateString() === new Date().toDateString()
    return h('time', { title: date(updated) }, at.toLocaleString(t('language'),
      today ? { hour: '2-digit', minute: '2-digit' } : { month: 'short', day: 'numeric' }))
  }

  function assignmentButtons(item, actions, assign, card = false) {
    const { task, decide, group, running } = item
    if ((task.origin == null && (running || !task.projects?.length)) ||
      group === 'archived' || ['cancelled', 'stopping'].includes(task.status) ||
      ['resolved', 'ignored'].includes(task.stage) || (card && !decide)) return
    const first = decide || task.origin == null ? 'assignBond' : running ? 'supplement' : 'continueBond'
    return h('div', { className: 'mb-center-assign' },
      button('assign-bond', label(first), () => assign(item, 'bond'),
        { disabled: actions.disabled, ...named(first) }),
      !running && button('assign-workspace', label(card ? 'workspaceShort' : 'assignWorkspace'),
        () => assign(item, 'workspace'), { disabled: actions.disabled, ...named('assignWorkspace') }))
  }

  function Card({ item, open, popup, menu, board, actions, assign }) {
    const { task, title, spaces, group } = item
    const { projects = [], evidence = [], id } = task
    const display = spaces.filter(s => s !== title).join(' · ')
    const summary = task.summary || display
    const parts = board && projects.length > 1 && group === 'attention'
    const running = board && projects.length > 1 && group === 'active'
    const expanded = menu?.id === id
    return h('article', { className: 'mb-center-card', 'data-task-id': id },
      button('toggle', h(React.Fragment, null,
        h('span', { className: 'mb-center-meta' }, source(item), board && when(item)),
        h('span', { className: 'mb-center-caption' },
          h('strong', { dir: 'auto' }, title),
          summary && h('span', { dir: 'auto' }, summary)),
        parts && h('span', { className: 'mb-center-parts' },
          projects.slice(0, 3).map(p => h('span', { key: p.sessionId },
            icon(completed(p.status) ? 'done' : 'branch', 14),
            h('span', { dir: 'auto' }, p.title || p.workspaceTitle || p.workspace))),
          h('small', null, progress(projects))),
        running && h('span', { className: 'mb-center-progress' },
          h('span', { className: 'mb-center-track' }, h('span', {
            style: { width: 100 * projects.filter(p => completed(p.status)).length / projects.length + '%' } })),
          progress(projects)),
        board && !!evidence.length && h('span', { className: 'mb-center-ref' }, icon('open', 13), evidence[0].label),
        h('span', { className: 'mb-center-state' }, badge(item),
          board && group === 'attention' && h('span', null,
            label(item.reason === 'review' ? 'changes' : evidence.length ? 'seeSources' : 'see'), icon('arrow', 13))),
        !board && when(item)), () => open(item)),
      board && assignmentButtons(item, actions, assign, true),
      button('more', glyph('more'), event => popup(event, id), { 'aria-expanded': expanded,
        'aria-haspopup': 'menu', title: label('more'), 'aria-label': label('moreFor', { title }) }))
  }

  // Use the same capability checks for card shortcuts and detail actions.
  function controls(item, actions, handlers, inMenu = false) {
    const { task, group, decide, canCancel, canClean } = item
    const { id: taskId, projects = [] } = task
    const archived = group === 'archived'
    const buttons = []
    function add(name, text, fn, readonly = false, key = name) {
      buttons.push(button(name, text, () => {
        handlers.dismiss()
        return fn()
      }, { key, disabled: !readonly && actions.disabled, role: inMenu ? 'menuitem' : undefined }))
    }
    const extra = inMenu && handlers.detail
    if (inMenu && !extra) add('details', label('details'), () => handlers.open(item), true)
    if (!extra && !archived && task.origin != null) add('follow', label('follow'), () => handlers.follow(task))
    if (!extra && task.origin != null) add('origin', label('origin'), () => handlers.origin(task), true)
    if (archived) {
      add('restore', label(projects.length ? 'restored' : 'restoreItem'), () => actions.perform('restoreTask', { taskId }))
    } else {
      if (decide && !inMenu) {
        buttons.push(button('more', glyph('more'), event => handlers.popup(event, taskId), {
          key: 'more', ...named('more'), 'aria-haspopup': 'menu', 'aria-expanded': handlers.detail }))
      } else if (decide) {
        const decideTask = decision => () => actions.perform('taskDecision', { taskId, decision })
        if (task.stage === 'proposed') add('track', label('track'), decideTask('follow'))
        add('later', label('later'), decideTask('later'))
        add('ignore', label(task.stage === 'following' ? 'stopFollowing' : 'ignore'), decideTask('ignore'))
        add('resolve', label('resolve'), decideTask('resolve'))
      } else if (group === 'ended' && task.origin != null && task.status !== 'cancelled' &&
          !['ignored', 'resolved'].includes(task.stage) && projects.length && projects.every(p => p.status === 'complete')) {
        add('resolve', label('resolve'), () => actions.perform('taskDecision', { taskId, decision: 'resolve' }))
      }
      if (task.status === 'active') for (const p of projects) {
        if (!p.canPause && !p.canResume) continue
        const action = p.canResume ? 'resume' : 'pause'
        const name = projects.length > 1 ? label(action) + ' · ' + (p.title || p.workspaceTitle || p.workspace) : label(action)
        add(action, name, () => actions.perform(action + 'Project', { sessionId: p.sessionId }), false, p.sessionId)
      }
      if (canClean) add('cleanup', label('cleanup'), () => handlers.ask({ taskId, op: 'cleanup' }))
      if (canCancel && (group !== 'ended' || inMenu))
        add('cancel', t('cancelTask'), () => handlers.ask({ taskId, op: 'cancel' }))
    }
    return buttons
  }

  function Assignment({ item, initial, actions, error, close, done, view, openDraft }) {
    const dialog = useRef(null)
    const [mode, choose] = useState(initial)
    const direct = mode === 'workspace'
    const picking = direct && item
    const { task, decide } = item || {}
    const spaces = view.data?.workspaces || []
    const [selected, select] = useState()
    const workspace = spaces.find(w => w.id === (selected ?? (spaces.length === 1 ? spaces[0].id : '')))
    const name = w => spaces.some(other => other.title === w.title && other.id !== w.id) ? w.title + ' · ' + w.id : w.title
    const [brief, write] = useState('')
    const [attempted, attempt] = useState(false)
    const request = useRef(null)
    const title = label(!item ? 'new' : picking ? 'selectWorkspace' : decide || task.origin == null ? 'assignBond'
      : item.running ? 'supplement' : 'continueBond')
    const text = brief.trim() || (!direct && decide ? label('takeOver') : '')
    const disabled = actions.disabled || !text || (direct && !workspace)
    React.useLayoutEffect(() => {
      const node = dialog.current
      node.showModal()
      node.querySelector('textarea, [data-memory="task-workspace"]:enabled')?.focus()
      return () => node.close()
    }, [])
    async function submit(save) {
      if (save ? actions.disabled || !brief.trim() : disabled) return
      attempt(true)
      if (direct && !save) return openDraft(workspace, text)
      const op = save ? 'saveTask' : 'send'
      const args = { text, requestId: request.current ??= crypto.randomUUID(),
        ...(task && task.origin != null && { taskId: task.id }), ...(decide && { updated: task.updated }) }
      if (await actions.perform(op, args)) done(op)
    }
    return h('dialog', { ref: dialog, className: 'mb-center-confirm mb-center-compose', 'aria-label': title,
      onKeyDown: event => event.stopPropagation(), onCancel: event => {
        if (actions.busy) event.preventDefault()
        else close()
      } },
      h('h2', null, title),
      item ? h('strong', { dir: 'auto' }, item.title) :
        h('div', { className: 'mb-center-modes' }, ['bond', 'workspace'].map(key =>
          button('mode-' + key, label(key === 'bond' ? 'assignBond' : 'assignWorkspace'), () => choose(key),
            { key, disabled: actions.busy, 'aria-pressed': mode === key }))),
      !picking && h('label', null, label(item ? 'instructions' : 'goal'),
        h('textarea', { 'data-memory': 'task-brief', value: brief, rows: 4, dir: 'auto', disabled: actions.busy,
          maxLength: 16000, placeholder: label(decide ? 'takeOver' : item ? 'nextStep' : 'goalHint'),
          onChange: event => write(event.target.value) })),
      direct && !picking && h('label', null, label('workspace'),
        h('select', { 'data-memory': 'task-workspace', value: workspace?.id || '', disabled: !spaces.length || actions.busy,
          onChange: event => select(event.target.value) },
          h('option', { value: '', disabled: true }, !view.data ? t('loading') : label(spaces.length ? 'selectWorkspace' : 'noWorkspace')),
          spaces.map(w => h('option', { key: w.id, value: w.id }, name(w))))),
      direct && view.data && !spaces.length ? h('small', null, label('grantHint'),
        item && button('mode-bond', label('assignBond'), () => choose('bond'))) :
        h('small', null, label(direct ? 'workspaceHint' : task && task.origin == null ? 'newRequestHint' : 'bondHint')),
      picking && !view.data && !view.error && h('small', { role: 'status' }, t('loading')),
      picking && !!spaces.length && h('div', { className: 'mb-center-workspaces' },
        spaces.map(w => button('workspace', h(React.Fragment, null, h('span', { dir: 'auto' }, name(w)), icon('arrow', 16)),
          () => { attempt(true); return openDraft(w, undefined, item) }, { key: w.id, disabled: actions.disabled }))),
      h(Problem, { error: direct && view.error || (attempted && error) }),
      h('div', { className: 'mb-center-submit' },
        !item && button('save', label('save'), () => submit(true), { disabled: actions.disabled || !brief.trim() }),
        button('dismiss', t('cancel'), close, { disabled: actions.busy }),
        !picking && button('submit', label(direct ? 'editInWorkspace' : 'assignBond'), () => submit(false), { className: 'mb-solid', disabled })))
  }

  function Confirm({ item, op, actions, close }) {
    const dialog = useRef(null)
    const title = label(op === 'cancel' ? 'confirmCancel' : 'confirmCleanup')
    React.useLayoutEffect(() => {
      const node = dialog.current
      node.showModal()
      return () => node.close()
    }, [])
    return h('dialog', { ref: dialog, className: 'mb-center-confirm', 'aria-label': title,
      onKeyDown: event => event.stopPropagation(), onCancel: close },
      h('h2', { dir: 'auto' }, item.title), h('p', null, label(op + 'Hint')),
      button('dismiss', op === 'cancel' ? label('keepTask') : t('cancel'), close),
      button(op + '-confirm', title, () => {
        close()
        return actions.perform(op + 'Task', { taskId: item.task.id })
      }, { disabled: actions.disabled }))
  }

  function Popup({ menu, dismiss, children }) {
    const box = useRef(null)
    React.useLayoutEffect(() => {
      const node = box.current
      const { anchor } = menu
      const outside = event => {
        if (!node.contains(event.target) && !anchor.contains(event.target)) dismiss(false)
      }
      function place() {
        if (!anchor.isConnected || !node.offsetParent) return dismiss(false)
        const target = anchor.getBoundingClientRect()
        const bounds = node.offsetParent.getBoundingClientRect()
        const x = Math.min(bounds.width - node.offsetWidth - 8, target.right - bounds.left - node.offsetWidth)
        const y = target.bottom - bounds.top + 5
        node.style.left = Math.max(8, x) + 'px'
        node.style.top = Math.max(8, y + node.offsetHeight <= bounds.height - 8 ? y :
          target.top - bounds.top - node.offsetHeight - 5) + 'px'
      }
      place()
      node.querySelector('button:enabled')?.focus({ preventScroll: true })
      const outsideScroll = event => { if (!node.contains(event.target)) dismiss(false) }
      document.addEventListener('pointerdown', outside, true)
      document.addEventListener('scroll', outsideScroll, true)
      window.addEventListener('resize', place)
      return () => {
        document.removeEventListener('pointerdown', outside, true)
        document.removeEventListener('scroll', outsideScroll, true)
        window.removeEventListener('resize', place)
      }
    }, [menu])
    function keyDown(event) {
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End', 'Tab'].includes(event.key)) return
      if (event.key === 'Tab') return dismiss()
      event.preventDefault()
      const buttons = [...box.current.querySelectorAll('button:enabled')]
      const index = buttons.indexOf(document.activeElement)
      const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 :
        (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length
      buttons[next]?.focus()
    }
    return h('div', { className: 'mb-center-menu', role: 'menu', 'aria-label': label(menu.id ? 'more' : 'filter'),
      ref: box, onKeyDown: keyDown }, children)
  }
  function Detail({ item, items, actions, handlers, back, layout }) {
    const { task, group, title } = item
    const { projects = [], evidence = [] } = task
    const archived = group === 'archived'
    const index = items.indexOf(item)
    const navigation = useRef(null)
    React.useLayoutEffect(() => {
      navigation.current.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' })
    }, [task.id])
    return h('div', { className: 'mb-center-detail', 'data-group': group },
      h('nav', { className: 'mb-center-index', ref: navigation, 'aria-label': label('index') },
        items.map((entry, i) => h(React.Fragment, { key: entry.task.id },
          items[i - 1]?.group !== entry.group && h('h3', null, label(entry.group),
            number(items.filter(other => other.group === entry.group).length)),
          button('index', h(React.Fragment, null, entry.title, h('small', null, outcome(entry))),
            () => handlers.open(entry), { 'aria-current': entry === item ? 'true' : undefined })))),
      h('article', { 'data-expanded': true, 'data-task-id': task.id },
        h('div', { className: 'mb-center-crumb' },
          button('back', h(React.Fragment, null, glyph('back'), label(layout === 'board' ? 'backBoard' : 'backList')), back),
          h('small', null, index + 1, ' / ', items.length),
          button('prev-item', glyph('prev'), () => handlers.open(items[index - 1]), { ...named('prevItem'), disabled: !index }),
          button('next-item', icon('down'), () => handlers.open(items[index + 1]),
            { ...named('nextItem'), disabled: index + 1 >= items.length })),
        h('div', { className: 'mb-center-info', key: task.id },
          h('div', null,
            h('div', { className: 'mb-center-meta' }, source(item), item.branchCheck
              ? h('span', { className: 'mb-center-chip', 'data-group': 'ended' },
                projects.length > 1 ? progress(projects) : t('complete')) : badge(item)),
            h('h2', { dir: 'auto' }, title),
            h('div', { className: 'mb-center-meta' }, item.spaces.join(' · '), when(item)),
            task.summary && h('p', { className: 'mb-center-summary', dir: 'auto' }, task.summary),
            !!evidence.length && h(Evidence, { evidence }),
            item.decide && assignmentButtons(item, actions, handlers.assign),
            task.status === 'cancelled' && !!projects.length && h('small', null, label('cancelledHint')),
            !archived && !!projects.length && (!item.branchCheck || task.status === 'active') && h('small', { className: 'mb-center-budget' },
              [t(task.source === 'user' ? 'userTask' : 'bondTask'),
                task.status === 'active' && t('remaining', { count: task.remaining }),
                !item.branchCheck && projects.length > 1 && progress(projects)].filter(Boolean).join(' · ')),
            !archived && !!projects.length && h(Assignments, { task, actions }),
            !item.decide && assignmentButtons(item, actions, handlers.assign),
            archived && projects.map(p => h('small', { key: p.sessionId },
              [p.title || p.workspaceTitle || p.workspace, p.worktree?.branchRemoved && label('branchRemoved')]
                .filter(Boolean).join(' · '))),
            archived && h('small', null, label(projects.length ? 'restoreHint' : 'restoreItemHint')),
            !archived && task.retained && item.reason !== 'retained' && h('small', null, label('retained')),
            item.decide && !task.origin && h('small', null, label('decisionHint')))),
        h('div', { className: 'mb-center-actions' }, controls(item, actions, handlers))))
  }

  // Only fetch history while its tab is visible. A changed authorization
  // scope remounts the reader so that no previous page can remain on screen.
  function Archive({ query, page, move, render }) {
    const [term, search] = useState(query)
    React.useEffect(() => {
      if (term === query) return
      const timer = setTimeout(() => search(query), 220)
      return () => clearTimeout(timer)
    }, [term, query])
    const view = useView(term === query ? 'bond' : null, { op: 'taskHistory', query: term, page }, 15000)
    const { data, error } = term === query ? view : {}
    const tasks = data?.tasks.map(task => ({ ...task, archived: true })) || []
    const model = summarize(tasks, new Map(), true)
    return h(React.Fragment, null, h(Problem, { error }),
      render(model, !data && !error, (page > 0 || data?.more) && h('div', { className: 'mb-center-pages' },
        button('previous', label('previous'), () => move(page - 1), { disabled: !page }),
        h('small', { role: 'status' }, label('page', { page: page + 1 })),
        button('next', label('next'), () => move(page + 1), { disabled: !data?.more }))))
  }

  function TaskCenter({ data, actions, model, target, close, error, origin, follow }) {
    const panel = useRef(null)
    const search = useRef(null)
    const trigger = useRef(null)
    const positions = useRef({})
    const [ratio, resize] = useState(preferredRatio)
    const [full, expand] = useState(false)
    const [space, measure] = useState(0)
    const [selected, select] = useState(target)
    const [tab, changeTab] = useState(channel(model.byId.get(target)?.group) || 'current')
    const [layout, arrange] = useState('board')
    const [lane, switchLane] = useState()
    const [query, write] = useState('')
    const [sourceFilter, filter] = useState('all')
    const [sort, order] = useState('recent')
    const [menu, show] = useState()
    const [confirm, ask] = useState()
    const [compose, edit] = useState()
    const workspaceView = useView('bond', { op: 'taskWorkspaces' })
    const [page, move] = useState(0)
    const compact = space > 0 && space < minChat + minPanel
    const maxPanel = Math.min(space - minChat, Math.floor(space * .65))
    const clamp = value => Math.min(maxPanel, Math.max(minPanel, Math.round(value)))
    const width = space && !compact ? clamp(ratio == null ? Math.min(space * .56, 798) : space * ratio) : 0
    const percent = size => space ? Math.round(100 * size / space) : undefined
    const modal = full || compact
    const board = tab === 'current' && layout === 'board'
    const term = query.trim().toLowerCase()
    const viewed = useRef(null)

    React.useLayoutEffect(() => {
      const root = panel.current.parentElement.parentElement
      const main = panel.current.parentElement.previousElementSibling
      const opener = document.activeElement
      const observer = new ResizeObserver(() => measure(root.clientWidth))
      measure(root.clientWidth)
      observer.observe(root)
      return () => {
        observer.disconnect()
        if (main) main.inert = false
        opener?.focus({ preventScroll: true })
      }
    }, [])
    React.useLayoutEffect(() => {
      const main = panel.current.parentElement.previousElementSibling
      if (modal && main) main.inert = true
      if (modal && !panel.current.contains(document.activeElement)) trigger.current.focus()
      return () => { if (main) main.inert = false }
    }, [modal])
    React.useLayoutEffect(() => {
      const node = panel.current
      const old = viewed.current
      viewed.current = selected
      if (selected) {
        node.querySelector('[data-memory=task-back]')?.focus({ preventScroll: true })
      } else {
        for (const el of node.querySelectorAll('[data-scroll]')) el.scrollTop = positions.current[el.dataset.scroll] || 0
        if (!old) trigger.current.focus({ preventScroll: true })
        else {
          const card = Array.from(node.querySelectorAll('[data-task-id]')).find(el => el.dataset.taskId === old)
          const button = card?.offsetWidth && card.querySelector('button')
          if (button) {
            button.focus({ preventScroll: true })
            button.scrollIntoView({ block: 'nearest' })
          } else if (!node.contains(document.activeElement)) trigger.current.focus({ preventScroll: true })
        }
      }
    }, [selected])
    function setWidth(value) {
      if (!width) return
      preferredRatio = value == null ? undefined : clamp(value) / space
      resize(preferredRatio)
    }
    const splitter = !modal && h('div', { className: 'mb-center-drag', tabIndex: 0, role: 'separator',
      'data-memory': 'task-resize', 'aria-label': label('resize'), 'aria-orientation': 'vertical',
      'aria-valuemin': percent(minPanel), 'aria-valuemax': percent(maxPanel), 'aria-valuenow': percent(width),
      onPointerDown: e => { if (!e.button) e.currentTarget.setPointerCapture(e.pointerId) },
      onPointerMove: e => {
        if (e.currentTarget.hasPointerCapture(e.pointerId)) setWidth(panel.current.getBoundingClientRect().right - e.clientX)
      },
      onDoubleClick: () => setWidth(),
      onKeyDown: e => {
        if (!['ArrowLeft', 'ArrowRight', 'Enter', 'Home', 'End'].includes(e.key)) return
        e.preventDefault()
        if (e.key === 'Enter') return setWidth()
        if (e.key === 'Home' || e.key === 'End') return setWidth(e.key === 'Home' ? minPanel : maxPanel)
        setWidth(width + (e.key === 'ArrowLeft' ? 32 : -32))
      } })

    function popup(event, id) {
      const anchor = event.currentTarget
      show(menu?.anchor === anchor ? undefined : { anchor, id })
    }
    function dismiss(refocus = true) {
      if (refocus) menu?.anchor.focus({ preventScroll: true })
      show()
    }
    function open(item) {
      if (!selected) for (const el of panel.current.querySelectorAll('[data-scroll]'))
        positions.current[el.dataset.scroll] = el.scrollTop
      select(item.task.id)
    }
    async function openDraft(workspace, text, item) {
      if (actions.disabled) return
      const task = item?.task
      // Only a saved personal task contains a user-written brief. Connector
      // summaries and project transcripts stay in Bond.
      const prompt = item ? (!task.evidence?.length && task.summary || item.title) : text
      if (await actions.draft({ workspace: workspace.id, text: prompt,
        ...(item?.decide && task.origin != null && { taskId: task.id, updated: task.updated }) })) close()
    }
    function assign(item, mode = 'bond') {
      dismiss(false)
      const spaces = workspaceView.data?.workspaces
      if (mode === 'workspace' && spaces?.length === 1) return openDraft(spaces[0], undefined, item)
      edit({ id: item?.task.id, mode, decide: item?.decide, origin: item?.task.origin })
    }
    const editing = compose?.id && model.byId.get(compose.id)
    const invalid = compose?.id && (!editing || editing.task.origin !== compose.origin ||
      editing.decide !== compose.decide || ['cancelled', 'stopping'].includes(editing.task.status))
    React.useEffect(() => { if (invalid && !actions.busy) edit() }, [invalid, actions.busy])
    const handlers = { open, origin, follow, ask, dismiss, assign, popup, detail: !!selected && menu?.id === selected }
    function resetView() {
      select()
      switchLane()
      positions.current = {}
    }
    function switchTab(key) {
      changeTab(key)
      resetView()
      if (key === 'archived' || tab === 'archived') {
        filter('all')
        order('recent')
      }
      move(0)
    }
    function searchFor(text) {
      write(text)
      move(0)
      resetView()
    }
    function clear() {
      filter('all')
      order('recent')
      searchFor('')
    }
    function done(op) {
      edit()
      if (op === 'send') {
        actions.latest()
        return close()
      }
      clear()
      switchTab('current')
      switchLane('attention')
    }
    function keyDown(event) {
      if (event.isComposing) return
      if (event.key === 'Escape') {
        event.stopPropagation()
        event.preventDefault()
        if (menu) return dismiss()
        if (event.target === search.current && query) return searchFor('')
        return selected ? select() : close()
      }
      if ((event.key === '/' || (event.key === 'k' && (event.metaKey || event.ctrlKey))) &&
          !['INPUT', 'TEXTAREA'].includes(event.target.tagName)) {
        event.preventDefault()
        dismiss(false)
        search.current.focus()
        search.current.select()
      }
      if (!modal || event.key !== 'Tab') return
      const controls = [...panel.current.querySelectorAll('button:enabled, summary, input:enabled, a[href]')]
        .filter(el => el.offsetWidth && !el.closest('[role=menu]'))
      const first = controls[0], last = controls.at(-1)
      if (event.target === (event.shiftKey ? first : last)) {
        event.preventDefault()
        const next = event.shiftKey ? last : first
        next?.focus()
      }
    }
    const matches = item => {
      if (sourceFilter !== 'all' && !item.sources.includes(sourceFilter)) return false
      if (!term) return true
      const { title, spaces, sources, task } = item
      return [title, task.summary, ...spaces, ...sources.map(sourceName), outcome(item),
        ...task.evidence?.map(e => e.label) || [], ...task.projects?.map(p => p.title) || []]
        .some(value => value?.toLowerCase().includes(term))
    }
    const filterMenu = () => {
      function option(key, title, checked, update) {
        return button('filter-' + key, h(React.Fragment, null, title, checked && icon('done', 14)), () => {
          dismiss()
          resetView()
          update(key)
        }, { key, role: 'menuitemradio', 'aria-checked': checked })
      }
      return h(React.Fragment, null,
        h('small', null, label('sources')),
        ['all', 'bond', 'feishu', 'github'].map(key =>
          option(key, key === 'all' ? label(key) : sourceName(key), key === sourceFilter, filter)),
        h('small', null, label('sort')),
        ['recent', 'oldest'].map(key => option(key, label(key), key === sort, order)))
    }
    function content(projection, loading, pager) {
      const archive = tab === 'archived'
      const groups = {}
      for (const key of [...lanes, 'ended']) groups[key] = projection.groups[key].filter(matches).sort((a, b) => {
        const urgent = key === 'attention' && (priority.indexOf(a.reason) - priority.indexOf(b.reason))
        return urgent || ((b.updated || 0) - (a.updated || 0)) * (sort === 'oldest' ? -1 : 1)
      })
      groups.archived = projection.groups.archived
      groups.organize = [...groups.attention, ...groups.ended].filter(item => item.canClean)
      const current = lanes.flatMap(k => groups[k])
      const items = tab === 'current' ? current : groups[tab]
      const selectedItem = projection.byId.get(selected)
      const menuItem = menu?.id && (handlers.detail ? selectedItem : items.find(item => item.task.id === menu.id))
      const pending = confirm && projection.byId.get(confirm.taskId)
      const allowed = pending && (confirm.op === 'cancel' ? pending.canCancel : pending.canClean)
      const activeLane = lane || current[0]?.group || 'attention'
      function back() {
        select()
        if (selectedItem && channel(selectedItem.group) === tab) switchLane(selectedItem.group)
      }
      const showGroup = key => h('section', { key, 'data-group': key, 'data-current': activeLane === key || undefined },
        h('h3', null, glyph(key), label(key), number(groups[key].length)),
        h('div', { className: 'mb-center-deck', 'data-scroll': board ? key : undefined },
          groups[key].length ? groups[key].map(item =>
            h(Card, { key: item.task.id, item, menu, popup, open, board, actions, assign })) :
            h('div', { className: 'mb-center-blank' }, glyph('ended', 22), label('blank'))))
      const tabButton = (key, count) => button(key, h(React.Fragment, null, label(key), count != null && number(count)),
        () => switchTab(key), { 'aria-pressed': tab === key })
      const noTasks = !data.tasks.length && !data.hasArchive
      const filtered = !!term || sourceFilter !== 'all'
      return h(React.Fragment, null,
        selectedItem ? h(Detail, { item: selectedItem, items: items.includes(selectedItem) ? items : [selectedItem, ...items],
          layout: board ? 'board' : 'list', actions, handlers, back }) :
          h(React.Fragment, null,
            h('div', { className: 'mb-center-nav' },
              h('div', { className: 'mb-center-tabs' },
                tabButton('current', archive ? undefined : current.length),
                tabButton('ended', archive ? undefined : groups.ended.length), tabButton('archived')),
              tab === 'current' && h('div', { className: 'mb-center-layout' }, ['board', 'list'].map(mode =>
                button(mode, h(React.Fragment, null, glyph(mode, 15), h('span', null, label(mode))),
                  () => arrange(mode), { key: mode, ...named(mode), 'aria-pressed': layout === mode })))),
            tab === 'current' && !!data.skillSuggestions?.length && h('div', { className: 'mb-center-skills' },
              h('h3', null, t('skills.suggestions')),
              data.skillSuggestions.map(skill => h(SkillSuggestion, { key: skill.id, skill, actions }))),
            (sourceFilter !== 'all' || sort !== 'recent') && h('div', { className: 'mb-center-filters' },
              sourceFilter !== 'all' && button('unfilter',
                h(React.Fragment, null, sourceName(sourceFilter), icon('remove', 12)), () => filter('all')),
              sort !== 'recent' && button('recent',
                h(React.Fragment, null, label('oldest'), icon('remove', 12)), () => order('recent'))),
            tab === 'ended' && !!items.length && h('small', { className: 'mb-center-hint' }, label('archiveHint')),
            tab === 'organize' && !!items.length && h('small', { className: 'mb-center-hint' }, label('organizeHint')),
            !items.length ? h('div', { className: 'mb-center-empty', role: 'status' }, icon('activity', 26),
              h('strong', null, loading ? t('loading') : filtered ? label('noResults') :
                noTasks ? t('emptyTasks') : label('empty.' + tab)),
              !loading && (filtered ? button('clear', label('clear'), clear) : noTasks && h('small', null, label('empty')))) :
              h(React.Fragment, null,
                board && h('div', { className: 'mb-center-lanes' }, lanes.map(key =>
                  button('lane-' + key, h(React.Fragment, null, label(key), number(groups[key].length)),
                    () => switchLane(key), { key, 'aria-pressed': activeLane === key }))),
                h('div', { className: board ? 'mb-center-board' : 'mb-center-list', 'data-scroll': board ? undefined : 'list',
                  key: [query, tab, sourceFilter, sort, page].join('/') },
                  tab === 'current' ? lanes.filter(k => board || groups[k].length).map(showGroup) : showGroup(tab))),
            pager,
            h('div', { className: 'mb-center-footer' },
              h('button', { type: 'button', 'data-memory': 'chat-journal', onClick: () => openHub('activity') },
                icon('clock'), t('journal.shortcut'), icon('open', 14)),
              button('organize', h(React.Fragment, null, glyph('organize'), label('organize')),
                () => { clear(); switchTab(tab === 'organize' ? 'current' : 'organize') },
                { 'aria-pressed': tab === 'organize' }))),
        menu && (!menu.id || menuItem) && h(Popup, { menu, dismiss },
          menuItem ? controls(menuItem, actions, handlers, true) : filterMenu()),
        allowed && h(Confirm, { item: pending, op: confirm.op, actions, close: () => ask() }))
    }

    return h('div', { className: 'mb-activity-layer', 'data-max': modal || undefined,
      style: width ? { '--mb-center-size': width + 'px' } : undefined,
      onClick: event => { if (event.target === event.currentTarget) close() } },
      h('aside', { className: 'mb-activity', ref: panel, role: 'dialog', 'aria-label': t('activity'),
        'aria-modal': modal || undefined, onKeyDown: keyDown },
        splitter,
        h('div', { className: 'mb-activity-heading' },
          glyph('board', 23), h('h2', null, t('activity')),
          button('new', h(React.Fragment, null, glyph('add', 16), h('span', null, label('new'))),
            () => assign(), { ...named('new'), 'aria-haspopup': 'dialog', disabled: actions.disabled }),
          h('label', { className: 'mb-center-search' }, glyph('search', 15),
            h('input', { ref: search, type: 'search', 'data-memory': 'task-search', placeholder: label('search'),
              'aria-label': label('search'), maxLength: 160, value: query, onChange: event => searchFor(event.target.value) }),
            !query && h('kbd', null, '/')),
          tab !== 'archived' && button('filter', h(React.Fragment, null, glyph('filter', 15), h('span', null, label('filter'))),
            event => popup(event), { ...named('filter'), 'aria-haspopup': 'menu', 'aria-expanded': !!menu && !menu.id,
              'data-active': sourceFilter !== 'all' || sort !== 'recent' || undefined }),
          !compact && button('expand', glyph(full ? 'shrink' : 'expand'), () => expand(!full),
            { ...named(full ? 'shrink' : 'expand'), 'aria-pressed': full }),
          h('button', { type: 'button', ref: trigger, 'data-memory': 'chat-back', onClick: close,
            title: t('chat'), 'aria-label': t('chat') }, icon('remove', 19))),
        h(Problem, { error: !compose && error }),
        compose && (!invalid || (actions.busy && editing)) &&
          h(Assignment, { key: JSON.stringify([data.sessionId, data.cursor?.grants, data.cursor?.access]),
            item: editing, initial: compose.mode, actions, error, view: workspaceView, openDraft, close: () => edit(), done }),
        tab === 'archived' && data.hasArchive ? h(Archive,
          { key: JSON.stringify([data.sessionId, data.cursor?.grants, data.cursor?.access]), query: term, page, move, render: content })
          : content(model)))
  }
  TaskCenter.summarize = summarize
  TaskCenter.outcome = outcome
  return TaskCenter
}
