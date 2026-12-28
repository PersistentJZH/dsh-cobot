// Both the board and the badge count authorized tasks, never their assignments.
export function createTaskCenter({ React, h, t, icon, crewIcon = icon, Mark, date, Problem, Worktrees, TaskResults, SkillSuggestion,
  openHub, settled, completed, integrationReady, progress, branchHint, useView, useAction }) {
  const { useRef, useState } = React
  const label = (key, args) => t('center.' + key, args)
  const lanes = ['attention', 'active', 'following']
  const channel = group => lanes.includes(group) ? 'current' : group
  const sourceName = (app, name) => app === 'cobot' ? name || label('cobot') :
    ['direct', 'group'].includes(app) ? label(app) : t('connectors.' + app)
  const isSummary = task => task.room && task.room !== 'cobot' && task.origin && ['direct', 'group'].includes(task.roomType)
  const counts = (active, attention) => [
    active && label('activeCount', { count: active }), attention && label('attentionCount', { count: attention }),
  ].filter(Boolean).join(' · ')
  // Measure the space left by the host sidebar. Keep a user's split ratio
  // across window changes without carrying a desktop pixel width to a laptop.
  const minChat = 340, minPanel = 364
  let preferredRatio
  const needsInput = ['waiting', 'blocked', 'resume_required', 'uncertain', 'paused']
  const priority = [...needsInput, 'awaiting_user', 'report_failed', 'failed', 'unsent', 'wrongBranch', 'uncommitted', 'retest', 'retained', 'proposed']
  const reasons = (task, project, info) => {
    const { status, worktree: tree } = project
    if (needsInput.includes(status)) return status
    if (tree?.decision || tree?.cleaned) return
    const failure = task.status === 'active' && ['failed', 'unsent'].includes(status) ? status : undefined
    if (tree && settled(status)) {
      if (info?.state === 'included') return
      if (['wrongBranch', 'uncommitted'].includes(info?.state)) return info.state
      if (tree.integration && (tree.integration.outcome === 'failed' ||
        (info?.state === 'changes' && (info.retest || !integrationReady(tree.integration)))))
        return 'retest'
      // Unmerged changes prevent cleanup without requiring a decision from the owner.
      if (info?.state === 'changes') return failure || 'changes'
      if (!info) return 'checking'
    }
    return failure
  }
  function reviewHint({ phase, reviewReason, projects = [] }) {
    if (phase !== 'awaiting_user' || !reviewReason) return
    if (reviewReason !== 'wrongBranch') return t('worktree.' + reviewReason)
    const trees = projects.filter(p => p.worktree)
    const tree = trees.length === 1 && trees[0].worktree
    return tree && (tree.baseBranch || tree.baseCommit) ? branchHint(tree) : t('worktree.state.wrongBranch')
  }
  function summarize(tasks, states, readOnly) {
    const groups = { attention: [], active: [], following: [], ended: [], archived: [] }
    const byId = new Map()
    const now = Date.now()
    for (const task of tasks) {
      const { projects = [], stage, evidence = [], phase, summary } = task
      // Use the room's full task snapshot. The chat page may not contain the
      // original message, and the coordinator can still be waiting for a decision.
      const crew = task.room && task.room !== 'cobot'
      const flags = projects.map(p => reasons(task, p, states.get(p.sessionId)))
      const cancelled = task.status === 'cancelled' || phase === 'cancelled'
      const stopping = task.status === 'stopping' || phase === 'stopping'
      const running = phase ? !['complete', 'delivered', 'cancelled', 'failed'].includes(phase) :
        stopping || projects.some(p => !settled(p.status) && p.status !== 'unsent') ||
        (!crew && !projects.length && task.status === 'active' && (!stage || stage === 'approved'))
      const delivered = crew && !running
      const checking = !delivered && !running && !cancelled && !readOnly && flags.includes('checking')
      const decide = !delivered && !running && !task.archived && task.status !== 'cancelled' && ['proposed', 'following'].includes(stage)
      const snoozed = decide && task.snoozeUntil > now
      if (task.retained) flags.push('retained')
      if (phase === 'awaiting_user' || phase === 'report_failed' || phase === 'waiting' && !flags.some(f => needsInput.includes(f)))
        flags.push(phase)
      if (decide && !snoozed && (stage === 'proposed' || task.snoozeUntil)) flags.push('proposed')
      // Follow-up preferences never suppress an outstanding project decision.
      const reason = !delivered && !task.archived && priority.find(flag => flags.includes(flag))
      // Cancellation ends the request even when there are retained changes.
      // Keep the evidence available in history, without requesting a decision.
      const group = task.archived ? 'archived' : cancelled || delivered ? 'ended' : stopping ? 'active'
        : reason ? 'attention' : running || checking ? 'active'
        : decide ? 'following' : 'ended'
      const spaces = [...new Set(projects.map(p => p.workspaceTitle || p.workspace).filter(Boolean))]
      const sources = isSummary(task) ? [task.roomType] : evidence.length ? [...new Set(evidence.map(e => e.app))] : ['cobot']
      const assignment = projects.find(p => p.title && !spaces.includes(p.title))?.title
      const title = projects.length > 1 && assignment && (!task.title || task.title === assignment)
        ? label('assignmentGroup', { title: assignment, count: projects.length })
        : task.title || assignment || spaces[0] || evidence[0]?.label || t(task.source === 'user' ? 'userTask' : 'cobotTask')
      const shortTitle = crew && title.match(/(?:^|任务)\s*「([^」]+)」/u)?.[1] || title
      // Keep branch checks pending. Lead with the completed reports only
      // when no other work needs attention.
      const branchCheck = group === 'attention' && reason === 'wrongBranch' &&
        flags.every(flag => !flag || flag === 'wrongBranch' || flag === 'changes') &&
        projects.every(p => p.status === 'complete' && !p.worktree?.integration)
      const item = { task, group, title, shortTitle, summary, spaces, sources, reason, checking, decide, snoozed, branchCheck, running,
        reviewHint: reviewHint(task), canFinish: crew && task.canFinish && !task.archived,
        attentionProject: reason && projects[flags.indexOf(reason)],
        updated: task.updated ?? task.created, canCancel: task.canCancel && !delivered && !decide && task.status === 'active' && !task.archived,
        canClean: task.canCleanup && !cancelled && !checking && !flags.includes('changes') &&
          (group === 'ended' || group === 'attention' && reason === 'retained') }
      groups[group].push(item)
      byId.set(task.id, item)
    }
    groups.attention.sort((a, b) => priority.indexOf(a.reason) - priority.indexOf(b.reason))
    // The private chat footer and overview use the same tasks in the same order.
    const current = [...groups.attention, ...groups.active.filter(i => i.running)]
    const titles = current.map(item => item.shortTitle)
    titles.forEach((title, index) => {
      if (titles.indexOf(title) !== titles.lastIndexOf(title)) current[index].shortTitle = (index + 1) + ' · ' + title
    })
    const count = groups.attention.length || groups.active.length
    const badge = count && (groups.attention.length ? 'attention' : 'active')
    const summary = counts(groups.active.length, groups.attention.length)
    return { groups, byId, current, count, badge, summary }
  }

  function withOverview(model, tasks, states, readOnly) {
    if (!tasks?.length) return model
    const all = new Map(Array.from(model.byId, ([key, item]) => [key, item.task]))
    for (const task of tasks) if (isSummary(task) && !all.has(task.id)) all.set(task.id, task)
    return summarize([...all.values()], states, readOnly)
  }

  function outcome({ task, reason, group, checking, snoozed, branchCheck, reviewHint, attentionProject }) {
    const { projects = [] } = task
    if (group === 'archived') return label(['ignored', 'resolved'].includes(task.stage) ? task.stage : 'archived')
    if (task.status === 'stopping' || task.phase === 'stopping') return label('stopping')
    if (task.status === 'cancelled' || task.phase === 'cancelled') return t('cancelled')
    if (reviewHint) return t('crew.task.blocked')
    if (reason === 'waiting' && attentionProject?.approval) return t('approvalPending')
    if (task.resuming) return t('crew.task.resuming')
    if (branchCheck) return label('completedCheck')
    if (['retest', 'retained', 'proposed'].includes(reason)) return label(reason)
    if (reason === 'uncommitted' || reason === 'wrongBranch') return t('worktree.state.' + reason)
    if (reason === 'awaiting_user' || reason === 'report_failed') return t('crew.phase.' + reason)
    if (reason) return t(reason)
    if (checking) return label('checking')
    if (group === 'following') return snoozed ? label('snoozed', { date: date(task.snoozeUntil) }) : label('tracking')
    if (group === 'active') {
      if (task.phase) return t('crew.phase.' + task.phase)
      const inFlight = projects.find(p => !settled(p.status))
      return t(inFlight?.status || 'active')
    }
    if (['ignored', 'resolved'].includes(task.stage)) return label(task.stage)
    if (projects.some(p => p.status === 'failed')) return t('failed')
    if (projects.some(p => p.status === 'ended')) return label('unverified')
    if (task.phase === 'failed') return t('failed')
    return t(projects.length && projects.every(p => completed(p.status)) ? 'complete' : 'ended')
  }

  function Assignments({ task, actions, compact, hidden }) {
    const [closed, fold] = useState([])
    const [expanded, expand] = useState()
    const spaces = new Map()
    for (const p of task.projects) {
      const id = p.workspace || p.workspaceTitle
      if (!spaces.has(id)) spaces.set(id, [])
      spaces.get(id).push(p)
    }
    // Host session IDs do not imply execution order. Show the inputs before
    // the combined result without changing the original task or its dependencies.
    if (compact) for (const rows of spaces.values())
      rows.sort((a, b) => Number(!!a.worktree?.integration) - Number(!!b.worktree?.integration))
    const collapsed = [...spaces.keys()].every(id => closed.includes(id))
    return h('div', { className: 'mb-dispatch', hidden },
      !compact && h('div', { className: 'mb-tree-root' }, icon('cobotProjects', 16), t('worktree.dispatch'),
        h('button', { type: 'button', 'data-memory': 'tree-fold',
          onClick: () => { fold(collapsed ? [] : [...spaces.keys()]); expand() } }, t(collapsed ? 'worktree.expand' : 'worktree.collapse'))),
      h('ul', { className: 'mb-tree-level' }, Array.from(spaces, ([id, projects]) =>
        h(Worktrees, { key: id, projects, actions, compact, expanded, expand, closed: closed.includes(id),
          reference: task.canReference && actions.reference && (project => actions.reference(task, { project })),
          fold: () => fold(closed.includes(id) ? closed.filter(key => key !== id) : [...closed, id]) }))))
  }

  function Attention({ item, actions, detail }) {
    const { attentionProject: project, task, reason } = item
    const id = project?.sessionId
    const resume = task.status === 'active' && project?.canResume
    const title = project?.title || project?.workspaceTitle || project?.workspace
    const message = reason === 'report_failed' ? t('crew.retryReportHint') : item.reviewHint || outcome(item)
    return h('div', { className: 'mb-overview-attention' },
      h('p', { dir: 'auto' }, [title, message].filter(Boolean).join(' · ')),
      h('div', null,
        task.canRetryReport && actions.retryReport && h('button', { type: 'button', 'data-memory': 'crew-overview-retry',
          disabled: actions.disabled, onClick: () => actions.retryReport(task.id) }, t('crew.retryReport')),
        resume && h('button', { type: 'button', 'data-memory': 'crew-overview-resume', disabled: actions.disabled,
          onClick: () => actions.perform('resumeProject', { sessionId: id }) }, label('resume')),
        project && h('button', { type: 'button', 'data-memory': 'crew-overview-open', disabled: actions.busy,
          onClick: () => actions.openSession(id) }, t('worktree.viewSession'), icon('open', 13)),
        !resume && h('button', { type: 'button', 'data-memory': 'crew-overview-inspect',
          'aria-haspopup': 'dialog', onClick: detail }, label('details'))))
  }

  // Each task owns its fold state, even when two tasks share a workspace or
  // an attention request changes the order. Only explicit jumps move the pane.
  function overviewState(item) {
    const { task, group } = item
    const { projects = [] } = task
    if (group === 'attention' || projects.length < 2 || task.resuming || task.status === 'stopping' ||
      ['dispatching', 'integrating', 'summarizing', 'stopping'].includes(task.phase)) return outcome(item)
    if (projects.every(p => p.status === 'running')) return t('worktree.parallel', { count: projects.length })
    return projects.filter(p => completed(p.status)).length + '/' + projects.length + ' ' + t('complete')
  }

  function OverviewTask({ item, actions, showTasks, locateTask }) {
    const { task, shortTitle: title } = item
    const [closed, fold] = useState(false)
    const row = useRef(null)
    const detail = () => showTasks(task.id)
    const gitCheck = ['uncommitted', 'retest', 'wrongBranch'].includes(item.reason)
    const attention = item.group === 'attention' && !gitCheck
    const projects = task.projects || []
    const state = gitCheck && !task.resuming ? (task.phase ? t('crew.phase.' + task.phase) : progress(projects)) : overviewState(item)
    const waiting = item.reason === 'awaiting_user' && !item.reviewHint
    const reply = waiting && task.question && task.canReference && actions.reference
    React.useLayoutEffect(() => {
      if (locateTask?.id !== task.id) return
      fold(false)
      const frame = requestAnimationFrame(() => {
        const tree = row.current?.closest('.mb-overview-current')
        if (!tree) return
        const target = tree.querySelector('.mb-overview-task') === row.current ? tree : row.current
        target.scrollIntoView({ block: 'start', container: 'nearest' })
      })
      return () => cancelAnimationFrame(frame)
    }, [locateTask, task.id])
    return h('div', { className: 'mb-overview-task', ref: row, 'data-task-id': task.id,
      'data-selected': locateTask?.id === task.id || undefined },
      h('div', { className: 'mb-overview-heading' },
        h('button', { type: 'button', 'data-memory': 'crew-overview-fold',
          'aria-label': t('worktree.dispatch') + ' · ' + title, 'aria-expanded': !closed,
          onClick: () => fold(!closed) }, icon(closed ? 'right' : 'down', 14)),
        h('button', { type: 'button', 'data-memory': 'crew-overview-detail', 'aria-haspopup': 'dialog',
          onClick: detail, title: item.title }, h('span', { className: 'mb-overview-kind' }, t('worktree.task')),
          h('strong', { dir: 'auto' }, title),
          !reply && h('small', { title: projects.length ? progress(projects) : state, 'data-needs': attention || undefined },
            attention && glyph('attention', 14), state)),
        reply && h('button', { type: 'button', 'data-memory': 'crew-overview-answer', disabled: actions.disabled,
          title: t('crew.replyInChat'), 'aria-label': t('crew.replyInChat') + ' · ' + title,
          onClick: () => actions.reference(task, { locate: true }) }, glyph('attention', 14), h('span', null, state))),
      projects.length ? h(Assignments, { task, actions, compact: true, hidden: closed }) : !closed && emptyTree(),
      attention && !waiting && !item.attentionProject?.approval && h(Attention, { item, actions, detail }))
  }

  const policyText = (key, args) => t('dispatch.' + key, args)
  const modelKey = ({ provider, model }) => JSON.stringify([provider, model])
  // Dispatch settings belong to the bot, independently of the chat composer's model.
  function DispatchPolicy({ room, name, disabled, back }) {
    const { data, error } = useView('cobot', { op: 'crew', action: 'dispatchPolicy', room })
    const catalog = useView('models')
    const { busy, run, error: failed } = useAction('cobot')
    const [draft, edit] = useState({})
    const [poolOpen, setPoolOpen] = useState(false)
    const poolId = React.useId()
    const [help, explain] = useState()
    const hintId = React.useId()
    const saved = data?.policy
    const mode = draft.mode ?? saved?.mode ?? 'auto'
    const auto = mode === 'auto'
    const preference = draft.preference ?? saved?.preference ?? 'balanced'
    const available = new Map((catalog.data || []).map(item => [modelKey(item), item]))
    // Follow the live catalog until a selection is made. An empty draft means
    // the user unchecked everything, so it must not fall back to all models.
    const models = draft[mode] ?? (mode === saved?.mode ? saved.models :
      auto ? Array.from(available.values(), ({ provider, model }) => ({ provider, model })) : [])
    const selected = new Set(models.map(modelKey))
    const missing = models.filter(item => !available.has(modelKey(item)))
    const locked = disabled || busy
    const ready = data && catalog.data
    const valid = ready && models.length && !missing.length
    function set(field, value) {
      edit({ ...draft, [field]: value })
    }
    async function save(policy) {
      if (locked || !data || (policy && !valid)) return
      if (await run('cobot', { op: 'crew', action: 'saveDispatchPolicy', room, policy })) back()
    }
    function choices(field, value, options) {
      return h('div', { className: 'mb-center-modes', role: 'group', 'aria-label': policyText(field) },
        options.map(key => {
          const choice = h('button', { key, type: 'button', 'data-memory': 'dispatch-' + key,
            'aria-pressed': value === key, disabled: locked, onClick: () => set(field, key) }, policyText(key))
          if (field !== 'preference') return choice
          const id = hintId + key
          return h(React.Fragment, { key },
            h('div', { className: 'mb-dispatch-choice' }, choice,
              h('button', { type: 'button', className: 'mb-dispatch-help', 'data-memory': 'dispatch-help-' + key,
                'aria-label': policyText('help', { name: policyText(key) }), 'aria-describedby': id,
                onMouseEnter: () => explain({ key }),
                onMouseLeave: () => explain(current => current?.pinned ? current : undefined),
                onFocus: () => explain({ key }), onBlur: () => explain(),
                onClick: () => explain(current => current?.pinned && current.key === key ? undefined : { key, pinned: true }),
              }, glyph('question', 15))),
            h('div', { id, role: 'tooltip', hidden: help?.key !== key, className: 'mb-dispatch-hint' },
              policyText(key + 'Hint')))
        }))
    }
    function option({ provider, model, name }) {
      const item = { provider, model }
      const key = modelKey(item)
      const checked = selected.has(key)
      const unavailable = !available.has(key)
      const attrs = { 'data-model': model, 'data-provider': provider }
      if (!auto) return h('option', { key, value: key, ...attrs, disabled: unavailable }, name || model)
      return h('label', { key, className: 'mb-dispatch-option', title: provider + ' / ' + model },
        h('span', { dir: 'auto' }, name || model),
        unavailable && h('small', { role: 'alert' }, policyText('unavailable')),
        h('input', { ...attrs, type: 'checkbox', 'data-memory': 'dispatch-model', checked,
          disabled: locked,
          onChange: () => set(mode, checked ? models.filter(m => modelKey(m) !== key) : [...models, item]) }))
    }
    const providers = Map.groupBy([...missing, ...available.values()], item => item.provider)
    const options = Array.from(providers, ([provider, entries]) => auto
      ? h('div', { key: provider, className: 'mb-dispatch-provider', role: 'group', 'aria-label': provider },
        h('div', { dir: 'auto', title: provider }, provider), entries.map(option))
      : h('optgroup', { key: provider, label: provider }, entries.map(option)))
    const title = policyText('title')
    return h('section', { className: 'mb-dispatch-settings',
      'data-memory': 'dispatch-panel', 'data-owner': room, 'aria-label': title + ' · ' + name, 'aria-busy': busy,
      onKeyDown: event => {
        if (event.key !== 'Escape' || event.defaultPrevented || event.nativeEvent.isComposing) return
        event.preventDefault()
        if (help) explain()
        else if (!busy) back()
      } },
      h('div', { className: 'mb-crew-line mb-profile-bar' },
        h('button', { type: 'button', className: 'mb-crew-tool', 'data-memory': 'dispatch-back', autoFocus: true,
          'aria-label': t('crew.overview'), title: t('back'), disabled: busy, onClick: back }, crewIcon('back', 18)),
        h('div', { className: 'mb-crew-grow' }, h('h2', null, title), h('small', { dir: 'auto', title: name }, name))),
      h('div', { className: 'mb-dispatch-body' },
        h(Problem, { error: error || catalog.error || failed }),
        !ready && !error && !catalog.error && h('small', { role: 'status' }, t('loading')),
        ready && h(React.Fragment, null,
          h('div', null, choices('mode', mode, ['auto', 'fixed']), h('small', null, policyText('scope'))),
          auto ? h(React.Fragment, null,
            h('div', null, h('strong', null, policyText('preference')),
              choices('preference', preference, ['economy', 'balanced', 'quality'])),
            !!options.length && h('div', { className: 'mb-dispatch-pool' },
              h('button', { type: 'button', className: 'mb-crew-line', 'data-memory': 'dispatch-pool',
                'aria-expanded': poolOpen, 'aria-controls': poolId, onClick: () => setPoolOpen(!poolOpen) },
                h('strong', null, policyText('pool')),
                h('small', { 'data-memory': 'dispatch-count', 'aria-live': 'polite' },
                  models.length ? policyText('count', { count: models.length }) : policyText('required')),
                crewIcon('down', 16)),
              h('div', { id: poolId, className: 'mb-dispatch-models', hidden: !poolOpen,
                role: 'group', 'aria-label': policyText('pool') }, options))) :
            h('label', { className: 'mb-crew-field' },
              h('span', { className: 'mb-crew-line' }, t('worktree.model'),
                models.length > 0 && h('small', { dir: 'auto', title: models[0].provider }, models[0].provider)),
              h('span', { className: 'mb-dispatch-select' },
                h('select', { 'data-memory': 'dispatch-single', disabled: locked || !available.size,
                  value: models.length ? modelKey(models[0]) : '', onChange: e => {
                    const { provider, model } = available.get(e.target.value)
                    set(mode, [{ provider, model }])
                  } }, h('option', { disabled: true, value: '' }, policyText('select')), options),
                crewIcon('down', 16))),
          !available.size ? h('small', { role: 'status' }, t('noModels')) :
            !!missing.length && h('small', { role: 'alert' }, policyText('missing')))),
      h('div', { className: 'mb-crew-submit' },
        saved && h('button', { type: 'button', 'data-memory': 'dispatch-reset', disabled: locked,
          onClick: () => save(null) }, policyText('reset')),
        h('button', { type: 'button', 'data-memory': 'dispatch-cancel', disabled: busy, onClick: back }, t('cancel')),
        h('button', { type: 'button', className: 'mb-solid', 'data-memory': 'dispatch-save', disabled: locked || !valid,
          onClick: () => save({ mode, models, preference: auto ? preference : 'balanced' }) }, t('save'))))
  }

  const emptyTree = () => h('div', { className: 'mb-overview-empty' }, label('noSessions'))
  function DispatchTree({ room, configure, model, actions, locateTask, selectTask, showTasks, loading, error }) {
    const { byId } = model
    // Personal reminders and external proposals have no project sessions.
    const current = room === 'cobot' ? model.current.filter(item => item.task.projects?.length) : model.current
    const attention = current.filter(item => item.group === 'attention').length
    const missing = !loading && !error && locateTask?.id && !byId.has(locateTask.id)
    return h('section', { className: 'mb-overview-current', 'aria-label': t('worktree.dispatch') },
      h('div', { className: 'mb-overview-title' },
        h('div', { className: 'mb-dispatch-title' },
          h('h3', { className: 'mb-overview-label' }, crewIcon('tree'), t('worktree.dispatch')),
          (room === 'cobot' || actions.privateRoom) && h('button', { type: 'button', 'data-memory': 'dispatch-policy',
            'aria-label': policyText('title'), title: policyText('title'),
            disabled: actions.disabled, onClick: configure }, crewIcon('settings', 16))),
        !!current.length && h('small', null, counts(current.length - attention, attention))),
      h(Problem, { error }),
      missing && h('small', { role: 'status' }, label('unavailable'),
        h('button', { type: 'button', className: 'mb-crew-link', onClick: () => selectTask() }, t('back'))),
      current.length ? current.map(item => h(OverviewTask, { key: item.task.id, item, actions, showTasks, locateTask })) :
        loading ? h('small', { role: 'status' }, t('loading')) : !error && emptyTree())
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
    question: 'M9.4 9a2.7 2.7 0 1 1 4.25 2.45C12.45 12.2 12 12.5 12 13.8M12 16.85v.08M2.5 12a9.5 9.5 0 1 1 19 0 9.5 9.5 0 0 1-19 0Z',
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
    'data-alert': !item.branchCheck && ['failed', 'retest', 'wrongBranch', 'report_failed'].includes(item.reason) && item.group === 'attention' ||
      item.group === 'ended' && item.task.status !== 'cancelled' &&
        (item.task.phase === 'failed' || item.task.projects?.some(p => ['failed', 'ended'].includes(p.status))) || undefined },
  outcome(item))

  function brand(app) {
    const mark = app === 'feishu' || app === 'github' ? crewIcon(app, 18) : h(Mark, { size: 18 })
    return h('span', { key: app, className: 'mb-center-brand', 'data-app': app }, mark)
  }
  const source = (item, actions) => isSummary(item.task)
    ? h('span', { className: 'mb-center-source', title: sourceName(item.task.roomType) + ' · ' + item.task.roomName },
      crewIcon(item.task.roomType === 'group' ? 'group' : 'bot', 16), h('span', { dir: 'auto' }, item.task.roomName))
    : h('span', { className: 'mb-center-source' }, item.sources.map(brand),
      h('span', null, item.task.handoff ? t('handoff.label') : item.sources.map(app => sourceName(app, actions.roomName)).join(' · ')))
  function when({ updated }) {
    if (!updated) return
    const at = new Date(updated)
    const today = at.toDateString() === new Date().toDateString()
    return h('time', { title: date(updated) }, at.toLocaleString(t('language'),
      today ? { hour: '2-digit', minute: '2-digit' } : { month: 'short', day: 'numeric' }))
  }

  const assignmentLabel = ({ running, decide }) => running ? 'supplement' : decide ? 'assignCoBot' : 'continueCoBot'

  function assignmentButtons(item, actions, assign, card = false) {
    if (actions.dispatch) return
    const { task, decide, group, running } = item
    if ((task.origin == null && (running || !task.projects?.length)) ||
      group === 'archived' || ['cancelled', 'stopping'].includes(task.status) ||
      ['resolved', 'ignored'].includes(task.stage) || (card && !decide)) return
    const first = assignmentLabel(item)
    return h('div', { className: 'mb-center-assign' },
      button('assign-cobot', label(first), () => assign(item, 'cobot'),
        { disabled: actions.disabled, ...named(first) }),
      !running && button('assign-workspace', label(card ? 'workspaceShort' : 'assignWorkspace'),
        () => assign(item, 'workspace'), { disabled: actions.disabled, ...named('assignWorkspace') }))
  }

  function Card({ item, open, popup, menu, board, actions, assign, privateRoom }) {
    const { task, title, spaces, group } = item
    const { projects = [], evidence = [], id } = task
    const display = spaces.filter(s => s !== title).join(' · ')
    const summary = item.reviewHint || item.summary || display
    const parts = board && projects.length > 1 && group === 'attention'
    const running = board && projects.length > 1 && group === 'active'
    const summaryOnly = isSummary(task)
    const more = !summaryOnly && button('more', glyph('more'), event => popup(event, id), { 'aria-expanded': menu?.id === id,
      'aria-haspopup': 'menu', title: label('more'), 'aria-label': label('moreFor', { title }) })
    if (privateRoom) {
      const state = [outcome(item), item.reviewHint].filter(Boolean).join(' · ')
      const subtitle = task.phase === 'awaiting_user' || task.resuming ? state : display || state
      return h('article', { className: 'mb-room-row', 'data-task-id': id },
        button('toggle', h(React.Fragment, null, glyph(group),
          h('span', null, h('strong', { dir: 'auto' }, item.shortTitle), h('small', { dir: 'auto' }, subtitle)),
          when(item)), () => open(item), { title: title + ' · ' + state }), more)
    }
    return h('article', { className: 'mb-center-card', 'data-task-id': id, 'data-summary': summaryOnly || undefined },
      button('toggle', h(React.Fragment, null,
        h('span', { className: 'mb-center-meta' }, source(item, actions), board && when(item)),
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
          summaryOnly ? h('span', null, board && label('origin'), icon('open', 13)) :
          board && group === 'attention' && h('span', null,
            label(evidence.length ? 'seeSources' : 'see'), icon('arrow', 13))),
        !board && when(item)), () => open(item), summaryOnly ? { title: label('origin') + ' · ' + task.roomName } : {}),
      board && !summaryOnly && assignmentButtons(item, actions, assign, true), more)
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
    if (!extra && !archived && task.canRetryReport && actions.retryReport)
      add('retry-report', t('crew.retryReport'), () => actions.retryReport(taskId))
    const canReference = !extra && !archived && task.canReference && actions.reference
    const reply = canReference && task.phase === 'awaiting_user' && !item.reviewHint && task.question
    if (canReference)
      add('reference', t(reply ? 'crew.backToChat' : 'crew.reference'),
        () => actions.reference(task, reply ? { locate: true } : undefined))
    if (!extra && !archived && handlers.follow && task.origin != null) add('follow', label('follow'), () => handlers.follow(task))
    if (!extra && !reply && task.handoff?.sessionId)
      add('origin', t('source'), () => actions.openSession(task.handoff.sessionId), true)
    else if (!extra && !reply && task.origin != null) add('origin', label('origin'), () => handlers.origin(task), true)
    if (archived) {
      add('restore', label(projects.length ? 'restored' : 'restoreItem'), () => actions.perform('restoreTask', { taskId }))
    } else {
      const sessions = actions.privateRoom && (task.canArchiveSessions || task.archivedSessions)
      const manage = actions.privateRoom && (sessions || canClean)
      if ((!actions.dispatch && decide || manage) && !inMenu) {
        buttons.push(button('more', glyph('more'), event => handlers.popup(event, taskId), {
          key: 'more', ...named('more'), 'aria-haspopup': 'menu', 'aria-expanded': handlers.detail }))
      } else if (!actions.dispatch && decide) {
        const decideTask = decision => () => actions.perform('taskDecision', { taskId, decision })
        if (task.stage === 'proposed') add('track', label('track'), decideTask('follow'))
        add('later', label('later'), decideTask('later'))
        add('ignore', label(task.stage === 'following' ? 'stopFollowing' : 'ignore'), decideTask('ignore'))
        add('resolve', label('resolve'), decideTask('resolve'))
      } else if (!actions.dispatch && group === 'ended' && task.origin != null && task.status !== 'cancelled' &&
          !['ignored', 'resolved'].includes(task.stage) && projects.length && projects.every(p => p.status === 'complete')) {
        add('resolve', label('resolve'), () => actions.perform('taskDecision', { taskId, decision: 'resolve' }))
      }
      if (task.status === 'active') for (const p of projects) {
        if (!p.canPause && !p.canResume) continue
        const action = p.canResume ? 'resume' : 'pause'
        const name = projects.length > 1 ? label(action) + ' · ' + (p.title || p.workspaceTitle || p.workspace) : label(action)
        add(action, name, () => actions.perform(action + 'Project', { sessionId: p.sessionId }), false, p.sessionId)
      }
      if (inMenu && sessions) {
        if (task.canArchiveSessions) add('archive-sessions', label('archiveSessions'), () => handlers.maintain('archiveSessions', taskId))
        if (task.archivedSessions) add('restore-sessions', label('restoreSessions'), () => handlers.maintain('restoreSessions', taskId))
      }
      if (canClean && (!manage || inMenu))
        add('cleanup', label(manage ? 'cleanResources' : 'cleanup'), () => handlers.ask({ taskId, op: 'cleanup' }))
      if (!inMenu && actions.privateRoom && item.canFinish)
        add('finish', label('finish'), () => handlers.ask({ taskId, op: 'finish' }))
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
    const { task, decide, running } = item || {}
    const bots = view.data?.bots || []
    const [botId, setBot] = useState('')
    const bot = bots.find(b => b.id === botId)
    const spaces = (direct || !botId ? view.data : bot)?.workspaces || []
    // Only the native draft shortcut assumes a sole available workspace.
    // A delegation inherits its source or stays automatic until the user chooses.
    const original = [...new Set(task?.projects?.map(p => p.workspace).filter(Boolean))]
    const [target, setTarget] = useState(task?.handoff?.workspace ?? (original.length === 1 ? original[0] : ''))
    const [draftSpace, setDraftSpace] = useState()
    const selected = direct ? draftSpace ?? (spaces.length === 1 ? spaces[0].id : '') : target
    const workspace = spaces.find(w => w.id === selected)
    const delegate = !direct && !running && !!(botId || target)
    const unavailable = delegate && !!((botId && !bot) || (target && !workspace))
    const name = w => spaces.some(other => other.title === w.title && other.id !== w.id) ? w.title + ' · ' + w.id : w.title
    const [brief, write] = useState('')
    const [attempted, attempt] = useState(false)
    const request = useRef(null)
    const title = label(!item ? 'new' : picking ? 'selectWorkspace' : assignmentLabel(item))
    const text = brief.trim() || (!delegate && !direct && decide ? label('takeOver') : '')
    const disabled = actions.disabled || (!text && !decide) || unavailable || (direct && !workspace)
    const hint = direct ? 'workspaceHint' : unavailable && view.data ? 'destinationMissing' :
      task && task.origin == null ? 'newRequestHint' : botId ? 'botHint' : delegate ? 'delegationHint' : 'cobotHint'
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
      const op = save ? 'saveTask' : delegate ? 'delegateTask' : 'send'
      const args = { text, requestId: request.current ??= crypto.randomUUID() }
      if (op === 'delegateTask') {
        if (botId) args.botId = botId
        if (target) args.workspace = target
      }
      if (task?.origin != null) {
        args.taskId = task.id
        if (decide || delegate) args.updated = task.updated
      }
      if (await actions.perform(op, args)) done(op, bot)
    }
    return h('dialog', { ref: dialog, className: 'mb-center-confirm mb-center-compose', 'aria-label': title,
      onKeyDown: event => event.stopPropagation(), onCancel: event => {
        if (actions.busy) event.preventDefault()
        else close()
      } },
      h('h2', null, title),
      item ? h('strong', { dir: 'auto' }, item.title) :
        h('div', { className: 'mb-center-modes' }, ['cobot', 'workspace'].map(key =>
          button('mode-' + key, label(key === 'cobot' ? 'assignCoBot' : 'assignWorkspace'), () => choose(key),
            { key, disabled: actions.busy, 'aria-pressed': mode === key }))),
      !picking && h('label', null, label(item ? 'instructions' : 'goal'),
        h('textarea', { 'data-memory': 'task-brief', value: brief, rows: 4, dir: 'auto', disabled: actions.busy,
          maxLength: 16000, placeholder: label(decide ? 'takeOver' : item ? 'nextStep' : 'goalHint'),
          onChange: event => write(event.target.value) })),
      !running && !picking && h('div', { className: 'mb-center-destination' },
        !direct && (!!bots.length || !!botId) && h('label', null, label('assignee'),
          h('select', { 'data-memory': 'task-assignee', value: botId, disabled: actions.busy,
            onChange: event => setBot(event.target.value) },
            h('option', { value: '' }, label('autoDispatch')),
            botId && !bot && h('option', { value: botId, disabled: true }, t('dispatch.unavailable')),
            bots.map(b => h('option', { key: b.id, value: b.id }, b.name)))),
        h('label', null, label('workspace'),
          h('select', { 'data-memory': 'task-workspace', value: selected, disabled: actions.busy || (!spaces.length && !selected),
            onChange: event => (direct ? setDraftSpace : setTarget)(event.target.value) },
            h('option', { value: '', disabled: direct }, !view.data ? t('loading') :
              label(!direct ? 'autoWorkspace' : spaces.length ? 'selectWorkspace' : 'noWorkspace')),
            selected && !workspace && h('option', { value: selected, disabled: true }, t('dispatch.unavailable')),
            spaces.map(w => h('option', { key: w.id, value: w.id }, name(w)))))),
      direct && view.data && !spaces.length ? h('small', null, label('grantHint'),
        item && button('mode-cobot', label('assignCoBot'), () => choose('cobot'))) :
        h('small', { role: unavailable ? 'alert' : undefined }, label(hint)),
      picking && !view.data && !view.error && h('small', { role: 'status' }, t('loading')),
      picking && !!spaces.length && h('div', { className: 'mb-center-workspaces' },
        spaces.map(w => button('workspace', h(React.Fragment, null, h('span', { dir: 'auto' }, name(w)), icon('arrow', 16)),
          () => { attempt(true); return openDraft(w, undefined, item) }, { key: w.id, disabled: actions.disabled }))),
      h(Problem, { error: !running && view.error || (attempted && error) }),
      h('div', { className: 'mb-center-submit' },
        !item && button('save', label('save'), () => submit(true), { disabled: actions.disabled || !brief.trim() }),
        button('dismiss', t('cancel'), close, { disabled: actions.busy }),
        !picking && button('submit', label(direct ? 'editInWorkspace' : running ? 'supplement' : 'confirmDelegate'),
          () => submit(false), { className: 'mb-solid', disabled })))
  }

  function Confirm({ item, op, actions, close, maintain }) {
    const dialog = useRef(null)
    const title = label({ cancel: 'confirmCancel', cleanup: 'confirmCleanup', finish: 'confirmFinish' }[op])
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
        const taskId = item.task.id
        if (op === 'finish') return actions.perform('crew', { action: 'finishTask', taskId })
        return op === 'cleanup' ? maintain('cleanupTask', taskId) : actions.perform('cancelTask', { taskId })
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
    const metadata = archived ? item.spaces.join(' · ') : projects.length && (!item.branchCheck || task.status === 'active')
      ? [t(task.source === 'user' ? 'userTask' : 'cobotTask'), task.status === 'active' && t('remaining', { count: task.remaining }),
        !item.branchCheck && projects.length > 1 && progress(projects)].filter(Boolean).join(' · ') : ''
    const navigation = useRef(null)
    React.useLayoutEffect(() => {
      navigation.current.querySelector('[aria-current]')?.scrollIntoView({ block: 'nearest' })
    }, [task.id])
    return h('div', { className: 'mb-center-detail', 'data-group': group },
      h('nav', { className: 'mb-center-index', ref: navigation, 'aria-label': label('index') },
        items.map((entry, i) => h(React.Fragment, { key: entry.task.id },
          items[i - 1]?.group !== entry.group && h('h3', null, label(entry.group),
            number(items.filter(other => other.group === entry.group).length)),
          button('index', h(React.Fragment, null, entry.title,
            h('small', null, entry.task.roomName && entry.task.roomName + ' · ', outcome(entry))),
            () => handlers.open(entry), { 'aria-current': entry === item ? 'true' : undefined })))),
      h('article', { 'data-expanded': true, 'data-task-id': task.id },
        h('div', { className: 'mb-center-crumb' },
          back && button('back', h(React.Fragment, null, glyph('back'), label(layout === 'board' ? 'backBoard' : 'backList')), back),
          h('small', null, index + 1, ' / ', items.length),
          button('prev-item', glyph('prev'), () => handlers.open(items[index - 1]), { ...named('prevItem'), disabled: !index }),
          button('next-item', icon('down'), () => handlers.open(items[index + 1]),
            { ...named('nextItem'), disabled: index + 1 >= items.length })),
        h('div', { className: 'mb-center-info', key: task.id },
          h('div', null,
            h('div', { className: 'mb-center-meta' }, source(item, actions), item.branchCheck
              ? h('span', { className: 'mb-center-chip', 'data-group': 'ended' },
                projects.length > 1 ? progress(projects) : t('complete')) : badge(item)),
            h('h2', { dir: 'auto' }, title),
            !!(metadata || item.updated) && h('div', { className: 'mb-center-meta' },
              h('span', { className: 'mb-center-budget' }, metadata), when(item)),
            item.summary && h('p', { className: 'mb-center-summary', dir: 'auto' }, item.summary),
            item.reviewHint && h('small', null, item.reviewHint),
            task.canRetryReport && h('small', null, t('crew.retryReportHint')),
            !!evidence.length && h(Evidence, { evidence }),
            item.decide && assignmentButtons(item, actions, handlers.assign),
            task.status === 'cancelled' && !!projects.length && h('small', null, label('cancelledHint')),
            !archived && !!projects.length && h(Assignments, { task, actions }),
            !archived && !!projects.length && h(TaskResults, { projects, actions }),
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
  function Archive({ room, query, page, move, render, overview, source }) {
    const [term, search] = useState(query)
    React.useEffect(() => {
      if (term === query) return
      const timer = setTimeout(() => search(query), 220)
      return () => clearTimeout(timer)
    }, [term, query])
    const view = useView(term === query ? 'cobot' : null,
      { op: 'taskHistory', room, query: term, page, ...(overview && { overview: true, source }) }, 15000)
    const { data, error } = term === query ? view : {}
    const tasks = data?.tasks.filter(task => (task.room ?? 'cobot') === room || overview && isSummary(task))
      .map(task => ({ ...task, archived: true })) || []
    const model = summarize(tasks, new Map(), true)
    return h(React.Fragment, null, h(Problem, { error }),
      render(model, !data && !error, (page > 0 || data?.more) && h('div', { className: 'mb-center-pages' },
        button('previous', label('previous'), () => move(page - 1), { disabled: !page }),
        h('small', { role: 'status' }, label('page', { page: page + 1 })),
        button('next', label('next'), () => move(page + 1), { disabled: !data?.more }))))
  }

  function OverviewTasks(props) {
    const [expanded, toggle] = useState(false)
    const region = React.useId()
    const heading = useRef(null)
    function close() {
      toggle(false)
      heading.current?.focus()
    }
    return h('section', { className: 'mb-overview-tasks' },
      h('button', { type: 'button', ref: heading, className: 'mb-overview-label', 'data-memory': 'crew-overview-all',
        'aria-controls': region, 'aria-expanded': expanded, onClick: () => toggle(!expanded) },
        icon('activity'), label('allTasks'), crewIcon('down', 15)),
      h('div', { id: region, hidden: !expanded }, expanded && h(TaskCenter, { ...props, privateRoom: true, inline: true, close })))
  }

  function TaskCenter({ data, actions, model, target, close, error, origin, follow, room = 'cobot', name, loading,
    privateRoom, back, inline, showTasks, overview, openSource }) {
    const main = room === 'cobot'
    const hasArchive = data.hasArchive || overview?.hasArchive
    if (overview?.hasArchive || overview?.tasks?.length) name = t('crew.list')
    const openCenter = main && inline && showTasks
    const heading = privateRoom ? label('allTasks') + ' · ' + name : name ? t('activity') + ' · ' + name : t('activity')
    const panel = useRef(null)
    const search = useRef(null)
    const trigger = useRef(null)
    const positions = useRef({})
    const [ratio, resize] = useState(preferredRatio)
    const [full, expand] = useState(false)
    const [space, measure] = useState(0)
    const [selected, select] = useState(target)
    const [tab, changeTab] = useState(privateRoom ? 'all' : channel(model.byId.get(target)?.group) || 'current')
    const [layout, arrange] = useState('board')
    const [filters, toggleFilters] = useState(false)
    const [status, setStatus] = useState('')
    const [workspace, setWorkspace] = useState('')
    const [lane, switchLane] = useState()
    const [query, write] = useState('')
    const [sourceFilter, filter] = useState('all')
    const [sort, order] = useState('recent')
    const [menu, show] = useState()
    const [confirm, ask] = useState()
    const [notice, report] = useState()
    const [compose, edit] = useState()
    const workspaceView = useView(main && !inline ? 'cobot' : null, { op: 'taskWorkspaces', room })
    const [page, move] = useState(0)
    const compact = space > 0 && space < minChat + minPanel
    const maxPanel = Math.min(space - minChat, Math.floor(space * .65))
    const clamp = value => Math.min(maxPanel, Math.max(minPanel, Math.round(value)))
    const width = space && !compact ? clamp(ratio == null ? Math.min(space * .56, 798) : space * ratio) : 0
    const percent = size => space ? Math.round(100 * size / space) : undefined
    const modal = privateRoom ? space > 0 && space < (full ? 970 : 744) : full || compact
    const board = layout === 'board' && (privateRoom ? full && tab === 'all' : tab === 'current')
    const term = query.trim().toLowerCase()
    const viewed = useRef(null)

    React.useLayoutEffect(() => {
      if (inline) return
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
      if (inline) return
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
        node.querySelector('[data-memory=task-back]')?.focus({ preventScroll: !inline })
      } else {
        for (const el of node.querySelectorAll('[data-scroll]')) el.scrollTop = positions.current[el.dataset.scroll] || 0
        if (!old) trigger.current?.focus({ preventScroll: true })
        else {
          const card = Array.from(node.querySelectorAll('[data-task-id]')).find(el => el.dataset.taskId === old)
          const button = card?.offsetWidth && card.querySelector('button')
          if (button) {
            button.focus({ preventScroll: true })
            button.scrollIntoView({ block: 'nearest' })
          } else if (!node.contains(document.activeElement)) (trigger.current || search.current)?.focus({ preventScroll: true })
        }
      }
    }, [selected])
    function setWidth(value) {
      if (!width) return
      preferredRatio = value == null ? undefined : clamp(value) / space
      resize(preferredRatio)
    }
    const splitter = !privateRoom && !modal && h('div', { className: 'mb-center-drag', tabIndex: 0, role: 'separator',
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
      if (isSummary(item.task)) return openSource(item.task)
      report()
      // Archived items exist only in the current history page.
      if (openCenter && item.group !== 'archived') return openCenter(item.task.id)
      if (!selected) for (const el of panel.current.querySelectorAll('[data-scroll]'))
        positions.current[el.dataset.scroll] = el.scrollTop
      select(item.task.id)
    }
    async function openDraft(workspace, text, item) {
      if (actions.disabled) return
      const task = item?.task
      // Use the saved brief or handoff. Keep connector summaries and raw
      // project transcripts out of the new session.
      const prompt = item ? (!task.evidence?.length && task.summary || item.title) : text
      if (await actions.draft({ workspace: workspace.id, text: prompt,
        ...(item?.decide && task.origin != null && { taskId: task.id, updated: task.updated }) })) close()
    }
    function assign(item, mode = 'cobot') {
      dismiss(false)
      const spaces = workspaceView.data?.workspaces
      if (mode === 'workspace' && spaces?.length === 1) return openDraft(spaces[0], undefined, item)
      edit({ id: item?.task.id, mode, decide: item?.decide, running: item?.running, origin: item?.task.origin })
    }
    const editing = compose?.id && model.byId.get(compose.id)
    const invalid = compose?.id && (!editing || editing.task.origin !== compose.origin ||
      editing.decide !== compose.decide || editing.running !== compose.running || ['cancelled', 'stopping'].includes(editing.task.status))
    React.useEffect(() => { if (invalid && !actions.busy) edit() }, [invalid, actions.busy])
    async function maintain(op, taskId) {
      report(op === 'cleanupTask' ? { taskId, text: label('cleaning') } : undefined)
      const ok = await actions.perform(op, { taskId }, result => {
        const { archived, archivedSessions, restoredSessions } = result
        const text = op === 'cleanupTask' ? result.text :
          op === 'restoreSessions' ? label('sessionsRestored', { count: restoredSessions }) :
          archivedSessions ? label('sessionsArchived', { count: archivedSessions }) : label('sessionsKept')
        // A successful cleanup removes the task from the live list on refresh.
        if (archived) select(current => current === taskId ? undefined : current)
        report({ taskId, text, archived })
      })
      if (!ok) report()
      return ok
    }
    const handlers = { open, origin, follow, ask, dismiss, assign, popup, maintain, detail: !!selected && menu?.id === selected }
    function resetView() {
      select()
      switchLane()
      positions.current = {}
    }
    function switchTab(key) {
      report()
      changeTab(key)
      resetView()
      if (key === 'archived' || tab === 'archived') {
        if (!overview?.hasArchive) filter('all')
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
      setStatus('')
      setWorkspace('')
      toggleFilters(false)
      filter('all')
      order('recent')
      searchFor('')
    }
    function done(op, bot) {
      edit()
      if (op === 'send' || (op === 'delegateTask' && !bot)) {
        actions.latest()
        return close()
      }
      clear()
      switchTab('current')
      switchLane(op === 'delegateTask' ? 'active' : 'attention')
      if (op === 'delegateTask' && bot) report({ text: label('delegatedTo', { name: bot.name }) })
    }
    function roomBack() {
      if (selected) return select()
      if (tab === 'all') return (back || close)()
      clear()
      switchTab('all')
    }
    function keyDown(event) {
      if (event.isComposing) return
      if (event.key === 'Escape') {
        event.stopPropagation()
        event.preventDefault()
        if (menu) return dismiss()
        if (event.target === search.current && query) return searchFor('')
        if (privateRoom && tab !== 'all') return roomBack()
        return selected ? select() : close()
      }
      if (search.current && (event.key === '/' || (event.key === 'k' && (event.metaKey || event.ctrlKey))) &&
          !['INPUT', 'TEXTAREA', 'SELECT'].includes(event.target.tagName)) {
        event.preventDefault()
        dismiss(false)
        search.current.focus()
        search.current.select()
      }
      if (!modal || event.key !== 'Tab') return
      const controls = [...panel.current.querySelectorAll('button:enabled, summary, input:enabled, select:enabled, a[href]')]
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
      if (status && item.group !== status) return false
      if (workspace && !item.task.projects?.some(p => (p.workspace || p.workspaceTitle) === workspace)) return false
      if (!term) return true
      const { title, spaces, sources, task } = item
      return [title, item.summary, task.roomName, ...spaces, ...sources.map(app => sourceName(app, actions.roomName)), outcome(item),
        ...task.evidence?.map(e => e.label) || [], ...task.projects?.map(p => p.title) || []]
        .some(value => value?.toLowerCase().includes(term))
    }
    const filterMenu = () => {
      function option(key, title, checked, update) {
        return button('filter-' + key, h(React.Fragment, null, title, checked && icon('done', 14)), () => {
          dismiss()
          resetView()
          move(0)
          update(key)
        }, { key, role: 'menuitemradio', 'aria-checked': checked })
      }
      return h(React.Fragment, null,
        main && h('small', null, label('sources')),
        main && ['all', 'cobot', 'direct', 'group', 'feishu', 'github'].map(key =>
          option(key, key === 'all' ? label(key) : sourceName(key), key === sourceFilter, filter)),
        tab !== 'archived' && h('small', null, label('sort')),
        tab !== 'archived' && ['recent', 'oldest'].map(key => option(key, label(key), key === sort, order)))
    }
    const expandTasks = () => openCenter
      ? button('expand', glyph('expand'), () => openCenter(true),
        { title: t('activity'), 'aria-label': t('activity'), 'aria-haspopup': 'dialog' })
      : button('expand', glyph(full ? 'shrink' : 'expand'), () => expand(!full),
        { ...named(full ? 'shrink' : 'expandPanel'), 'aria-pressed': full })
    function roomHeading() {
      const all = !selected && tab === 'all'
      const title = selected ? label('taskDetail') : label(all ? 'allTasks' : tab)
      return h('div', { className: 'mb-room-heading' },
        button('back', glyph('back', 18), roomBack, { title: t('back'), 'aria-label': t('back') }),
        h('h2', null, title, all && h('small', { dir: 'auto' }, name, ' · ', label('thisChat'))),
        all && button('new', glyph('add'), actions.dispatch, { ...named('new'), disabled: actions.disabled }),
        all && expandTasks(),
        !inline && h('button', { type: 'button', ref: trigger, 'data-memory': 'chat-back', onClick: close, ...named('closeSidebar') },
          icon('remove', 19)))
    }
    const searchField = () => h('label', { className: 'mb-center-search' }, glyph('search', 15),
      h('input', { ref: search, type: 'search', 'data-memory': 'task-search', placeholder: label('search'),
        'aria-label': label('search'), maxLength: 160, value: query, onChange: event => searchFor(event.target.value) }),
      !privateRoom && !query && h('kbd', null, '/'))
    function roomFilters() {
      const spaces = new Map()
      for (const { task } of model.byId.values()) if (!task.archived)
        for (const p of task.projects || []) if (p.workspace || p.workspaceTitle)
          spaces.set(p.workspace || p.workspaceTitle, p.workspaceTitle || p.workspace)
      const option = (value, text) => h('option', { key: value, value }, text)
      function selector(key, title, value, update, options) {
        return h('select', { 'data-memory': 'task-filter-' + key, 'aria-label': label(title), value,
          onChange: e => { update(e.target.value); resetView() } }, options)
      }
      return h('div', { className: 'mb-room-filters' },
        selector('status', 'filterStatus', status, setStatus, [option('', label('allStatuses')),
          ...[...lanes, 'ended'].filter(k => k !== 'following' || model.groups[k].length).map(k => option(k, label(k)))]),
        selector('workspace', 'filterWorkspace', workspace, setWorkspace, [option('', label('allWorkspaces')),
          ...Array.from(spaces, ([id, title]) => option(id, title))]),
        selector('sort', 'sort', sort, order, ['recent', 'oldest'].map(k => option(k, label(k)))),
        button('clear', label('clear'), clear))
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
      const items = tab === 'all' ? [...current, ...groups.ended] : tab === 'current' ? current : groups[tab]
      const entry = projection.byId.get(selected)
      const selectedItem = entry && !isSummary(entry.task) ? entry : undefined
      const menuItem = menu?.id && (handlers.detail ? selectedItem : items.find(item => item.task.id === menu.id))
      const pending = confirm && projection.byId.get(confirm.taskId)
      const allowed = pending && (confirm.op === 'finish' ? actions.privateRoom && pending.canFinish :
        confirm.op === 'cancel' ? pending.canCancel : pending.canClean)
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
      const noTasks = !model.byId.size && !hasArchive
      const filtered = !!term || sourceFilter !== 'all' || !!status || !!workspace
      const empty = !items.length && h('div', { className: 'mb-center-empty', role: 'status' }, icon('activity', 26),
        h('strong', null, loading ? t('loading') : filtered ? label('noResults') :
          noTasks ? t('emptyTasks') : tab === 'all' ? label('blank') : label('empty.' + tab)),
        !loading && (filtered ? !filters && button('clear', label('clear'), clear) :
          noTasks && h('small', null, label(main ? 'empty' : 'emptyRoom'))))
      function roomList() {
        if (selected) return h('small', { role: 'status', className: 'mb-center-hint' },
          loading ? t('loading') : label('unavailable'))
        if (inline && noTasks && tab === 'all')
          return h('div', { className: 'mb-center-empty', role: 'status' }, loading ? t('loading') : label('blank'))
        const group = key => !!groups[key].length && h('section', { key, 'data-group': key },
          h('h3', null, label(key), h('small', null, groups[key].length)),
          groups[key].map(item => h(Card, { key: item.task.id, item, menu, popup, open, privateRoom })))
        const clean = [...model.groups.attention, ...model.groups.ended].some(item => item.canClean)
        const mode = board ? 'list' : 'board'
        return h(React.Fragment, null,
          h('div', { className: 'mb-room-search' }, searchField(),
            tab === 'all' && button('filter', glyph('filter'), () => toggleFilters(!filters),
              { ...named('filter'), 'aria-expanded': filters, 'data-active': filters || !!status || !!workspace || sort !== 'recent' || undefined }),
            full && tab === 'all' && !!current.length && button(mode, glyph(mode), () => arrange(mode), { ...named(mode) }),
            inline && tab === 'all' && expandTasks()),
          filters && tab === 'all' && roomFilters(),
          h('div', { className: 'mb-room-list', 'data-scroll': 'list', key: [query, tab, status, workspace, sort, page].join('/') },
            tab === 'organize' && !!items.length && h('small', null, label('organizeHint')),
            empty || (tab === 'all' ? h(React.Fragment, null,
              !!current.length && h('div', { className: board ? 'mb-room-board' : undefined }, lanes.map(group)),
              group('ended')) : group(tab)),
            tab === 'all' && (data.hasArchive || clean) && h('div', { className: 'mb-room-footer' },
              data.hasArchive && button('archived', h(React.Fragment, null, glyph('archived', 15), label('archived'), icon('right', 13)),
                () => { clear(); switchTab('archived') }),
              clean && button('organize', label('organize'), () => { clear(); switchTab('organize') }))),
          pager)
      }
      return h(React.Fragment, null,
        selectedItem ? h(Detail, { item: selectedItem, items: items.includes(selectedItem) ? items : [selectedItem, ...items],
          layout: board ? 'board' : 'list', actions, handlers, back: !privateRoom && back }) :
          privateRoom ? roomList() : h(React.Fragment, null,
            h('div', { className: 'mb-center-nav' },
              h('div', { className: 'mb-center-tabs' },
                tabButton('current', archive ? undefined : current.length),
                tabButton('ended', archive ? undefined : groups.ended.length), tabButton('archived')),
              tab === 'current' && h('div', { className: 'mb-center-layout' }, ['board', 'list'].map(mode =>
                button(mode, h(React.Fragment, null, glyph(mode, 15), h('span', null, label(mode))),
                  () => arrange(mode), { key: mode, ...named(mode), 'aria-pressed': layout === mode })))),
            main && tab === 'current' && !!data.skillSuggestions?.length && h('div', { className: 'mb-center-skills' },
              h('h3', null, t('skills.suggestions')),
              data.skillSuggestions.map(skill => h(SkillSuggestion, { key: skill.id, skill, actions }))),
            (sourceFilter !== 'all' || sort !== 'recent') && h('div', { className: 'mb-center-filters' },
              sourceFilter !== 'all' && button('unfilter',
                h(React.Fragment, null, sourceName(sourceFilter), icon('remove', 12)), () => { filter('all'); move(0) }),
              sort !== 'recent' && button('recent',
                h(React.Fragment, null, label('oldest'), icon('remove', 12)), () => order('recent'))),
            tab === 'ended' && !actions.privateRoom && !!items.length && h('small', { className: 'mb-center-hint' }, label('archiveHint')),
            tab === 'organize' && !!items.length && h('small', { className: 'mb-center-hint' }, label('organizeHint')),
            empty || h(React.Fragment, null,
              board && h('div', { className: 'mb-center-lanes' }, lanes.map(key =>
                button('lane-' + key, h(React.Fragment, null, label(key), number(groups[key].length)),
                  () => switchLane(key), { key, 'aria-pressed': activeLane === key }))),
              h('div', { className: board ? 'mb-center-board' : 'mb-center-list', 'data-scroll': board ? undefined : 'list',
                key: [query, tab, sourceFilter, sort, page].join('/') },
                tab === 'current' ? lanes.filter(k => board || groups[k].length).map(showGroup) : showGroup(tab))),
            pager,
            h('div', { className: 'mb-center-footer' },
              main && h('button', { type: 'button', 'data-memory': 'chat-journal', onClick: () => openHub('activity') },
                icon('clock'), t('journal.shortcut'), icon('open', 14)),
              button('organize', h(React.Fragment, null, glyph('organize'), label('organize')),
                () => { clear(); switchTab(tab === 'organize' ? 'current' : 'organize') },
                { 'aria-pressed': tab === 'organize' }))),
        menu && (!menu.id || menuItem) && h(Popup, { menu, dismiss },
          menuItem ? controls(menuItem, actions, handlers, true) : filterMenu()),
        allowed && h(Confirm, { item: pending, op: confirm.op, actions, close: () => ask(), maintain }))
    }

    const body = h(React.Fragment, null,
      h(Problem, { error: !compose && error }),
      notice && (!selected || selected === notice.taskId) && (!notice.taskId || notice.archived || model.byId.has(notice.taskId)) &&
        h('small', { role: 'status', className: 'mb-center-hint', 'data-memory': 'task-session-result' }, notice.text),
      compose && (!invalid || (actions.busy && editing)) &&
        h(Assignment, { key: JSON.stringify([room, data.sessionId, data.cursor?.grants, data.cursor?.access]),
          item: editing, initial: compose.mode, actions, error, view: workspaceView, openDraft, close: () => edit(), done }),
      tab === 'archived' && hasArchive ? h(Archive,
        { key: JSON.stringify([room, data.sessionId, data.cursor?.grants, data.cursor?.access, data.archiveRevision]),
          room, query: term, page, move, render: content, overview: overview?.hasArchive, source: sourceFilter })
        : content(model, loading))
    if (inline) return h('div', { className: 'mb-activity mb-inline-tasks', ref: panel, 'data-room': room,
      'data-expanded': full || undefined, onKeyDown: keyDown },
      (selected || tab !== 'all') && roomHeading(), body)

    return h('div', { className: 'mb-activity-layer', 'data-max': modal || undefined,
      'data-private': privateRoom || undefined, 'data-expanded': privateRoom && full || undefined,
      style: !privateRoom && width ? { '--mb-center-size': width + 'px' } : undefined,
      onClick: event => { if (event.target === event.currentTarget) close() } },
      h('aside', { className: 'mb-activity', ref: panel, role: 'dialog', 'data-room': room, 'aria-label': heading,
        'aria-modal': modal || undefined, onKeyDown: keyDown },
        splitter,
        privateRoom ? roomHeading() : h('div', { className: 'mb-activity-heading' },
          glyph('board', 23), h('h2', { title: heading }, t('activity'), name && h('small', { dir: 'auto' }, name)),
          button('new', h(React.Fragment, null, glyph('add', 16), h('span', null, label('new'))),
            actions.dispatch || (() => assign()), { ...named('new'), 'aria-haspopup': actions.dispatch ? undefined : 'dialog', disabled: actions.disabled }),
          searchField(),
          (tab !== 'archived' || overview?.hasArchive) && button('filter', h(React.Fragment, null, glyph('filter', 15), h('span', null, label('filter'))),
            event => popup(event), { ...named('filter'), 'aria-haspopup': 'menu', 'aria-expanded': !!menu && !menu.id,
              'data-active': sourceFilter !== 'all' || sort !== 'recent' || undefined }),
          !compact && button('expand', glyph(full ? 'shrink' : 'expand'), () => expand(!full),
            { ...named(full ? 'shrink' : 'expand'), 'aria-pressed': full }),
          h('button', { type: 'button', ref: trigger, 'data-memory': 'chat-back', onClick: close,
            title: t('chat'), 'aria-label': t('chat') }, icon('remove', 19))),
        body))
  }
  TaskCenter.summarize = summarize
  TaskCenter.withOverview = withOverview
  TaskCenter.OverviewTasks = OverviewTasks
  TaskCenter.DispatchTree = DispatchTree
  TaskCenter.DispatchPolicy = DispatchPolicy
  TaskCenter.outcome = outcome
  return TaskCenter
}
