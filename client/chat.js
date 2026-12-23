export function createChat({ ctx, React, h, t, date, avatars, Markdown, Problem, Receipt, useView, useAction, openHub,
  call, createMentions, hasFileMention, createComposer, createTimeline, parseReviewDiff, createTaskCenter }) {
  const { useState, useRef } = React
  const { Avatar, useAvatar, useMood } = avatars
  const paths = {
    bondRemember: 'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5q-5-2-10 1v14',
    bondProjects: 'M3 5h7v6H3zM14 13h7v6h-7zM10 8h6a2 2 0 0 1 2 2v3M6 11v3a2 2 0 0 0 2 2h6',
    bondFollow: 'M2 12h5l3-8 4 16 3-8h5',
    settings: 'M3 6h5m4 0h9M3 12h11m4 0h3M3 18h3m4 0h11M12 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM18 12a2 2 0 1 1-4 0 2 2 0 0 1 4 0ZM10 18a2 2 0 1 1-4 0 2 2 0 0 1 4 0Z',
    activity: 'm3 6 1.5 1.5 3-3M11 6h10m-18 6 1.5 1.5 3-3M11 12h10M5 18h.5m5.5 0h10',
    at: 'M16 8v5a2.5 2.5 0 0 0 5 0v-1a9 9 0 1 0-4.5 7.8M16 12a4 4 0 1 1-8 0 4 4 0 0 1 8 0',
    plus: 'M5 12h14M12 5v14',
    up: 'M12 20V4m-7 7 7-7 7 7',
    remove: 'M6 6l12 12M6 18 18 6',
    enter: 'M20 5v10H4m5-5-5 5 5 5',
    down: 'M6 9l6 6 6-6',
    right: 'M9 6l6 6-6 6',
    latest: 'M12 4v16m-7-7 7 7 7-7',
    arrow: 'M4 12h16m-6-6 6 6-6 6',
    fill: 'M18 18 6 6m0 11V6h11',
    open: 'M5 19 19 5M6 5h13v13',
    clock: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v5l3 2',
    running: 'M21 12a9 9 0 1 1-9-9',
    done: 'M4 12l5 5L20 6',
    attention: 'M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M12 7v6m0 3.5v.1',
    paused: 'M9 6v12M15 6v12',
    stopped: 'M6 6h12v12H6z',
    file: 'M5 3h9l5 5v13H5zM14 3v6h5M9 13h6m-6 4h4',
    branch: 'M6 3v12m0 0a3 3 0 1 0 0 6 3 3 0 1 0 0-6Zm12-6a3 3 0 1 0 0-6 3 3 0 1 0 0 6ZM6 15c8 0 12-1 12-6',
  }
  function icon(name, size = 17) {
    return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
      strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
      h('path', { d: paths[name] }))
  }

  function Header({ title, enabled, activity, show, avatar, mood, play, model }) {
    const label = [t('activity'), model.summary].filter(Boolean).join(' · ')
    const portrait = h(Avatar, { avatar, size: 48, mood })
    return h('header', null, h('h2', { title, dir: 'auto' }, title),
      avatar.motion && avatar.actions?.petted
        ? h('button', { type: 'button', className: 'mb-pet', 'aria-label': t('avatar.petted'),
            onClick: () => play('petted') }, portrait) : portrait,
      h('div', { className: 'mb-chat-actions' },
        enabled && h('button', { type: 'button', 'data-memory': 'chat-activity', 'aria-label': label,
          title: label, 'aria-haspopup': 'dialog', 'aria-expanded': !!activity, onClick: () => show(!activity) },
          icon('activity'), h('span', null, t('activity')),
          !!model.count && h('b', { 'data-badge': model.badge }, model.count,
            h('span', null, t('center.badge.' + model.badge)))),
        h('button', { type: 'button', 'data-memory': 'chat-settings', title: t('assistantSettings'),
          'aria-label': t('assistantSettings'), onClick: () => openHub('assistant') }, icon('settings', 19))))
  }

  function Welcome({ name, enabled, readOnly, fill, avatar, mood }) {
    const examples = enabled && !readOnly
    return h('div', { className: 'mb-welcome' },
      h('div', { className: 'mb-hero-mark' }, h(Avatar, { avatar, size: 72, mood })),
      h('h2', null, t('bondHello', { name })),
      h('p', null, t(examples ? 'bondTry' : 'bondIntro')),
      h('div', { className: 'mb-features' },
        ['bondRemember', 'bondProjects', 'bondFollow'].map(key => {
          const text = t(key + (examples ? 'Example' : 'Hint'))
          return h(examples ? 'button' : 'div', { key, className: 'mb-feature',
            ...(examples && { type: 'button', 'data-memory': 'chat-example', onClick: () => fill(text) }) },
            h('span', { className: 'mb-feature-icon' }, icon(key, 19)),
            h('span', null, h('strong', null, t(key)), h('small', null, text)),
            examples && icon('fill', 14))
        })),
      !enabled && h('button', { type: 'button', className: 'mb-solid', 'data-memory': 'start-bond',
        onClick: () => openHub('assistant') }, t('bondStart'), icon('arrow')),
      !enabled && h('small', null, t('bondSetup')))
  }

  const statusIcons = {
    creating: 'clock', queued: 'clock', running: 'running', stopping: 'clock', stopped: 'stopped',
    complete: 'done', ended: 'stopped', failed: 'attention', blocked: 'attention', paused: 'paused',
    waiting: 'attention', resume_required: 'paused', uncertain: 'attention', unsent: 'attention',
  }

  const treeLabel = (key, params) => t('worktree.' + key, params)
  // A mixed turn may have no shareable answer ('ended'). Its Git commits
  // are independently reviewable under exactly the same server checks.
  const completed = status => status === 'complete' || status === 'ended'
  const settled = status => completed(status) || status === 'failed' || status === 'stopped'
  const branchHint = tree => treeLabel('wrongBranch', { branch: tree.branch, base: tree.baseBranch || tree.baseCommit.slice(0, 7) })
  const base = tree => [tree.baseBranch, tree.baseCommit.slice(0, 7)].filter(Boolean).join(' · ')
  const baseLabel = tree => treeLabel(tree.snapshot ? 'snapshotBase' : 'base')

  // Share a single check per settled worktree, independent of the chat cursor.
  // On return DSH remounts this panel. Show only recent status metadata for
  // the same connection and grants, and recheck each visible tree on mount.
  const recentTrees = new Map()
  function useTreeStatus(projects, data, opened) {
    const [checks, set] = useState(new Map())
    const requests = useRef(new Map())
    const generation = ctx.connection?.generation?.getSnapshot()
    const scope = JSON.stringify([data?.sessionId, data?.cursor?.grants, data?.cursor?.access])
    const prior = useRef({ projects, scope, generation })
    const reset = prior.current.scope !== scope || prior.current.generation !== generation
    const states = React.useMemo(() => {
      const visible = reset ? new Map() : new Map(checks)
      for (const [id, project] of projects) {
        if (visible.get(id) || !settled(project.status) || !project.worktree || project.worktree.cleaned) continue
        const last = recentTrees.get(id)
        if (last && last.scope === scope && last.generation === generation && last.expires > Date.now())
          visible.set(id, last.info)
      }
      return visible
    }, [projects, checks, scope, generation, reset])
    const load = React.useCallback(sessionId => {
      if (requests.current.has(sessionId)) return
      const controller = new AbortController()
      requests.current.set(sessionId, controller)
      set(previous => new Map(previous).set(sessionId, null))
      call('bond', { op: 'treeStatus', sessionId }, controller.signal)
        .catch(() => ({ state: 'unavailable' }))
        .then(info => {
          if (controller.signal.aborted) return
          requests.current.set(sessionId, null)
          const last = recentTrees.get(sessionId)
          const checked = last?.scope === scope && last.generation === generation ? last.info.checked : undefined
          const result = { ...info, checked }
          recentTrees.set(sessionId, { info: result, scope, generation, expires: Date.now() + 5 * 60_000 })
          set(previous => new Map(previous).set(sessionId, result))
        })
    }, [scope, generation])
    function refresh(ids) {
      const stale = ids.filter(id => requests.current.has(id))
      if (!stale.length) return
      for (const id of stale) {
        requests.current.get(id)?.abort()
        requests.current.delete(id)
      }
      set(previous => {
        const next = new Map(previous)
        for (const id of stale) next.delete(id)
        return next
      })
    }
    React.useEffect(() => {
      const merged = new Set()
      for (const [id, project] of projects) {
        if (project.worktree?.decision === 'merged' && prior.current.projects.get(id)?.worktree?.decision !== 'merged')
          merged.add(project.workspace)
      }
      const stale = id => {
        const project = projects.get(id)
        const previous = prior.current.projects.get(id)?.worktree?.integration
        return !settled(project?.status) || !project.worktree || project.worktree.cleaned || merged.has(project.workspace) ||
          previous?.outcome !== project.worktree.integration?.outcome
      }
      if (data) for (const [id, last] of recentTrees) {
        if (stale(id) || last.scope !== scope || last.generation !== generation ||
          (last.expires <= Date.now() && !checks.has(id)))
          recentTrees.delete(id)
      }
      refresh([...requests.current.keys()].filter(id => stale(id) || (reset && checks.has(id))))
      prior.current = { projects, scope, generation }
    }, [projects, scope, generation])
    // A task can outlive its chat page. Fill gaps in the badge lazily,
    // reserving priority for visible cards and sharing their in-flight checks.
    const queue = []
    let slots = 2
    if (data?.sessionId && !data.readOnly) {
      for (const [id, project] of projects) {
        if (checks.get(id) === null) slots--
        if (queue.length < 2 && !checks.has(id) && !states.has(id) && settled(project.status) &&
          project.worktree && !project.worktree.decision && !project.worktree.cleaned) queue.push(id)
      }
    }
    const next = slots > 0 && queue[0]
    const second = slots > 1 && queue[1]
    React.useEffect(() => {
      if (!next) return
      const timer = setTimeout(() => {
        load(next)
        if (second) load(second)
      }, opened ? 0 : 250)
      return () => clearTimeout(timer)
    }, [next, second, load, opened])
    React.useEffect(() => () => {
      for (const controller of requests.current.values()) controller?.abort()
      requests.current.clear()
    }, [])
    function toggle(id, checked) {
      // Keep the live selection in the shared view. The remount cache can
      // expire independently, including while this card is still open.
      const info = { ...states.get(id), checked }
      const entry = recentTrees.get(id)
      if (entry) entry.info = info
      set(previous => new Map(previous).set(id, info))
    }
    return { states, checks, load: data?.readOnly ? undefined : load, refresh, toggle }
  }

  function Branch({ tree, hideBase }) {
    return h('div', { className: 'mb-branch', dir: 'ltr' }, icon('branch', 14),
      h('code', null, tree.branch), !hideBase && h('code', { title: tree.baseCommit },
        '← ', tree.snapshot && baseLabel(tree) + ' ', base(tree)),
      tree.dependsOn?.length > 0 && h('span', null, treeLabel('dependsOn'), ' ', h('code', null, tree.dependsOn.join(', '))))
  }

  function Project({ sessionId, title, workspace, status, activity, worktree, actions, hideBase, selection, stoppable,
    result, showResult, render }) {
    const [failed, setFailed] = useState(false)
    const [clean, confirmClean] = useState()
    const node = useRef(null)
    const info = actions?.states.get(sessionId)
    const load = settled(status) && worktree && !worktree.cleaned && !actions?.checks.has(sessionId) && actions?.load
    React.useEffect(() => {
      if (!load) return
      const observer = new IntersectionObserver(entries => {
        if (node.current && entries.at(-1)?.isIntersecting) {
          observer.disconnect()
          load(sessionId)
        }
      })
      observer.observe(node.current.closest('.mb-worktrees') || node.current)
      return () => observer.disconnect()
    }, [load, sessionId])
    const known = Object.hasOwn(statusIcons, status)
    const integration = worktree?.integration
    // A retest flag withdraws a stale pass. A known failure remains visible.
    const outcome = integration && settled(status) &&
      (integration.outcome === 'passed' && info?.retest && !worktree.decision ? 'unknown' : integration.outcome || 'unknown')
    const pending = !!actions?.load && !!worktree && settled(status) && !info && !worktree.cleaned
    const code = worktree?.cleaned ? 'cleaned' : settled(status) && (pending ? 'checking' : info?.state)
    const secondary = activity && !integration && completed(status) && ['clean', 'wrongBranch'].includes(code)
    const state = worktree?.decision ? treeLabel(worktree.decision) + (worktree.cleaned ? ' · ' + treeLabel('state.cleaned') : '')
      : code && completed(status) && !secondary ? treeLabel('state.' + code) : known ? t(status) : status
    const name = title && workspace && title !== workspace ? workspace + ' · ' + title : title || workspace
    const view = activity && settled(status) && treeLabel(status !== 'complete' ? 'viewSession' : integration ? 'report' : 'viewResult')
    const label = [view, t('openTask'), name, state].filter(Boolean).join(' · ')
    async function open() {
      setFailed(false)
      try { await ctx.uiWorkspace.openSession(sessionId) }
      catch { setFailed(true) }
    }
    const canStop = (worktree || stoppable) && !settled(status) && !['unsent', 'stopping'].includes(status)
    const stop = canStop && actions && h('button', { type: 'button', 'data-memory': 'tree-stop', disabled: actions.disabled,
      'aria-label': treeLabel('stop') + ' · ' + name, onClick: () => actions.perform('stopProject', { sessionId }) }, treeLabel('stop'))
    const report = worktree?.cleaned || ['clean', 'included', 'unavailable'].includes(info?.state)
    const canClean = actions && !worktree?.cleaned && info?.canClean && info.head
    const ready = completed(status) && outcome === 'passed' && code === 'changes' && !info.sourceDirty && worktree.baseBranch
    const review = ready ? treeLabel('reviewMerge', { branch: worktree.baseBranch }) : treeLabel('review')
    const mark = worktree?.decision === 'discarded' ? 'stopped' : outcome === 'failed' ? 'failed'
      : outcome === 'unknown' || (!secondary && ['unavailable', 'uncommitted', 'wrongBranch'].includes(code)) ? 'uncertain' : status
    return h('div', { ref: node, className: 'mb-project', 'data-tree': !!worktree || undefined },
      h('button', { type: 'button', 'data-memory': view && worktree ? 'tree-report' : activity ? 'activity-project' : 'chat-project',
        'data-status': mark, title: label, 'aria-label': label, onClick: open },
        icon(known ? statusIcons[mark] : 'clock', 16),
        h('span', { className: 'mb-project-title' }, activity && !worktree ? name : title || workspace),
        h('span', { className: 'mb-project-status' }, state),
        view && h('span', { className: 'mb-center-view' }, view),
        icon('open', 13)),
      integration && h('small', { className: 'mb-tree-outcome' },
        treeLabel('integration', { count: integration.count }), outcome && ' · ' + treeLabel('outcome.' + outcome)),
      ready && !worktree.decision && h('small', { className: 'mb-tree-outcome' },
        treeLabel('reviewChecks', { branch: worktree.baseBranch })),
      status === 'complete' && !!(result?.summary || result?.text) && h('details', { className: 'mb-tree-result', key: result.id,
        open: (integration ? outcome !== 'passed' : showResult) || undefined },
        h('summary', { 'aria-label': treeLabel('result') + ' · ' + name }, treeLabel('result')),
        h(Markdown, { text: result.summary ?? result.text, render }),
        result.details && h(Markdown, { text: result.details, render })),
      worktree && h('div', { className: 'mb-branch-line' },
        activity ? h('details', { className: 'mb-center-branch' },
          h('summary', null, secondary && code === 'clean' ? treeLabel('title') + ' · ' + treeLabel('state.clean') : treeLabel('branch')),
          h(Branch, { tree: worktree }))
          : h(Branch, { tree: worktree, hideBase }),
        actions && h('div', { className: 'mb-tree-actions' },
          selection && h('label', null, h('input', { type: 'checkbox', 'data-memory': 'tree-select',
            'aria-label': treeLabel('select') + ' · ' + name, disabled: actions.disabled, ...selection }), treeLabel('select')),
          canClean && h('button', { type: 'button', 'data-memory': 'tree-clean', disabled: actions.disabled,
            'aria-label': treeLabel('clean') + ' · ' + name, 'aria-expanded': clean === info, onClick: () => confirmClean(info) },
          treeLabel('clean')),
          !report && !worktree.decision &&
          h('button', { type: 'button', 'data-memory': 'tree-review', disabled: actions.disabled || pending, 'aria-haspopup': 'dialog',
            className: ready ? 'mb-solid' : undefined,
            'aria-label': review + ' · ' + name, onClick: () => actions.review(sessionId) }, review),
          stop)),
      !worktree && stop && h('div', { className: 'mb-tree-actions' }, stop),
      canClean && clean === info && h('div', { className: 'mb-tree-confirm' },
        h('small', null, treeLabel('cleanHint', { branch: worktree.branch })),
        h('button', { type: 'button', onClick: () => confirmClean(undefined) }, t('cancel')),
        h('button', { type: 'button', 'data-memory': 'tree-cleanConfirm', disabled: actions.disabled, onClick: async () => {
          confirmClean(undefined)
          if (!await actions.perform('cleanTree', { sessionId, head: info.head })) actions.refresh([sessionId])
        } }, treeLabel('cleanConfirm'))),
      failed && h('small', { role: 'alert' }, t('error.project_unavailable')))
  }

  const progress = projects => treeLabel('progress', {
    done: projects.filter(project => completed(project.status)).length, count: projects.length,
  })

  function Worktrees({ projects, actions, showWorkspace }) {
    const first = projects[0]
    const integrated = first.worktree.integration
    const merged = integrated && first.worktree.decision === 'merged' && first.worktree.baseBranch
    const eligible = projects.filter(({ sessionId, worktree, status }) => {
      const info = actions?.states.get(sessionId)
      return actions && completed(status) && !worktree.decision && !worktree.cleaned && !worktree.integration &&
        !worktree.snapshot && (!info || (info.state === 'changes' && info.head))
    })
    const checking = eligible.some(p => !actions.states.get(p.sessionId))
    const selected = eligible.filter(({ sessionId }) => {
      const info = actions.states.get(sessionId)
      return info && info.checked !== false
    })
    const dirty = projects.some(p => !p.worktree.snapshot && actions?.states.get(p.sessionId)?.sourceDirty)
    // A branch mismatch is checked before local edits. Keep review available
    // even if the assignment has finished and its answer can be read.
    const mismatches = projects.filter(p => actions?.states.get(p.sessionId)?.state === 'wrongBranch')
    const results = !integrated && projects.every(p => completed(p.status))
    const canRefresh = actions && projects.some(p => settled(p.status) && !p.worktree.cleaned)
    const refresh = () => actions.refresh(projects.map(p => p.sessionId))
    const overLimit = selected.length > 12
    async function integrate() {
      const sessionIds = selected.map(p => p.sessionId)
      const heads = sessionIds.map(id => actions.states.get(id).head)
      if (!await actions.perform('integrate', { sessionIds, heads, requestId: crypto.randomUUID() })) refresh()
    }
    return h('div', { className: 'mb-worktrees' },
      h('div', { className: 'mb-line' },
        h('strong', null, merged ? treeLabel('mergedInto', { branch: first.worktree.baseBranch }) :
          treeLabel(results ? 'results' : 'title'), showWorkspace && ' · ' + (first.workspaceTitle || first.workspace)),
        canRefresh && h('button', { type: 'button', 'data-memory': 'tree-refresh', disabled: actions.disabled || checking,
          onClick: refresh }, t('refresh'))),
      dirty && h('small', { className: 'mb-tree-dirty' }, treeLabel('localEdits')),
      projects.map(project => h(Project, { key: project.sessionId, ...project, actions, activity: true,
        result: actions.reports.get(project.sessionId), showResult: projects.length === 1, render: actions.render,
        selection: eligible.length > 1 && eligible.includes(project) && {
          checked: selected.includes(project),
          disabled: actions.disabled || checking,
          onChange: event => actions.toggle(project.sessionId, event.target.checked),
        },
        workspace: project.workspaceTitle || project.workspace })),
      !!mismatches.length && h('details', { className: 'mb-center-branch-warning' },
        h('summary', null, treeLabel('checkBranches', { count: mismatches.length })),
        h('small', null, treeLabel('checkBranchesHint')),
        h('ul', null, mismatches.map(p => h('li', { key: p.sessionId },
          p.title || p.workspaceTitle || p.workspace, h(Branch, { tree: p.worktree })))),
        h('small', null, treeLabel('restoreBranches'))),
      eligible.length > 1 && h('div', { className: 'mb-tree-integrate' },
        h('small', null, treeLabel(checking ? 'checking' : overLimit ? 'integrateLimit' : 'integrateHint', { count: selected.length })),
        h('button', { type: 'button', 'data-memory': 'tree-integrate', className: 'mb-solid',
          disabled: actions.disabled || checking || selected.length < 2 || overLimit, onClick: integrate }, treeLabel('integrate'))))
  }

  const ReviewDiff = React.memo(function ReviewDiff({ text, truncated }) {
    const [raw, setRaw] = useState(false)
    const list = useRef(null)
    const files = React.useMemo(() => truncated ? [] : parseReviewDiff(text), [text, truncated])
    const source = h('pre', { tabIndex: 0, dir: 'ltr' }, text)
    if (!files.length) return source
    // Bound the number of DOM nodes for patches with many very short lines.
    if (files.reduce((count, file) => count + file.rows.length + 1, 0) > 6000)
      return h(React.Fragment, null, h('small', null, treeLabel('largeDiff')), source)
    const totals = files.reduce((total, file) => ({
      additions: total.additions + file.additions, deletions: total.deletions + file.deletions,
    }), { additions: 0, deletions: 0 })
    function counts({ additions, deletions }) {
      return h('span', { className: 'mb-diff-counts' },
        additions > 0 && h('span', { 'data-change': 'add' }, '+' + additions),
        deletions > 0 && h('span', { 'data-change': 'del' }, '−' + deletions))
    }
    function jump(event) {
      const file = list.current.children[event.target.value]
      if (!file) return
      file.open = true
      file.querySelector('summary').focus({ preventScroll: true })
      list.current.scrollTop += file.getBoundingClientRect().top - list.current.getBoundingClientRect().top
    }
    function line(row, key) {
      const { type, text } = row
      if (type === 'hunk' || type === 'meta')
        return h('div', { key, className: 'mb-diff-info', 'data-change': type }, text)
      return h('div', { key, className: 'mb-diff-line', 'data-change': type },
        h('span', { 'aria-hidden': true }, row.old),
        h('span', { 'aria-hidden': true }, row.new),
        h('span', null, type === 'add' ? '+' : type === 'del' ? '−' : ''),
        h('code', null, text))
    }
    const label = treeLabel('files', { count: files.length })
    return h(React.Fragment, null,
      h('div', { className: 'mb-diff-tools' },
        files.length === 1 || raw ? h('span', null, label) :
          h('label', { title: treeLabel('jump') }, icon('file', 14), label, icon('down', 14),
            h('select', { 'aria-label': treeLabel('jump'), value: '', onChange: jump, 'data-memory': 'tree-jump' },
              h('option', { value: '', disabled: true }, treeLabel('jump')),
              files.map((file, i) => h('option', { key: i, value: i }, file.path)))),
        counts(totals),
        h('div', { className: 'mb-diff-mode' }, ['diff', 'raw'].map((mode, i) =>
          h('button', { key: mode, type: 'button', 'data-memory': 'tree-' + mode, 'aria-pressed': raw === !!i,
            onClick: () => setRaw(!!i) }, treeLabel(mode))))),
      raw ? source : h('div', { className: 'mb-diff-list', ref: list, tabIndex: 0, dir: 'ltr' },
        files.map((file, i) =>
          h('details', { key: i + file.path, open: true,
            style: { '--digits': String(file.rows.reduce((n, row) => Math.max(n, row.old || 0, row.new || 0), 0)).length + 'ch' } },
            h('summary', null, icon('down', 14),
              h('code', null, file.oldPath && file.oldPath !== file.path && file.oldPath + ' → ', file.path),
              file.status !== 'modified' && file.status !== 'other' && h('span', null, treeLabel('file.' + file.status)),
              counts(file)),
            file.rows.length ? file.rows.map(line) :
              h('div', { className: 'mb-diff-info' }, treeLabel('noLines'))))))
  })

  function Review({ project, close, viaChat }) {
    const { sessionId, status, worktree } = project
    const dialog = useRef(null)
    const [confirm, ask] = useState()
    const { data, error } = useView('bond', { op: 'review', sessionId })
    const { run, busy, error: failed } = useAction('bond')
    React.useEffect(() => {
      const node = dialog.current
      node.showModal()
      return () => node.close()
    }, [])
    const merge = completed(status) && data?.canMerge && data.revision && !data.truncated &&
      (!worktree.integration || worktree.integration.outcome === 'passed')
    const op = data && confirm?.revision === data.revision && confirm?.op
    const button = (name, onClick, primary = false) => h('button', { type: 'button', disabled: busy,
      'data-memory': 'tree-' + name, className: primary ? 'mb-solid' : undefined, onClick }, treeLabel(name))
    async function decide() {
      ask(undefined)
      if (await run('bond', { op, sessionId, revision: data.revision, viaChat })) close()
    }
    return h('dialog', { ref: dialog, className: 'mb-tree-review', 'aria-label': treeLabel('review'), onCancel: close },
      h('div', { className: 'mb-line' }, h('h2', null, project.title || treeLabel('review')),
        h('button', { type: 'button', 'aria-label': treeLabel('close'), onClick: close }, icon('remove'))),
      h(Branch, { tree: worktree }),
      h(Problem, { error: error || failed }),
      !data && !error && h('p', { role: 'status' }, t('loading')),
      data && h(React.Fragment, null,
        data.diff && h(ReviewDiff, { text: data.diff, truncated: data.truncated }),
        data.truncated && h('small', null, treeLabel('truncated')),
        data.reason && !data.truncated && h('small', null, data.reason === 'wrongBranch' ? branchHint(worktree) : treeLabel(data.reason)),
        op && h('p', null, treeLabel(op + 'Hint', { branch: worktree.baseBranch || worktree.baseCommit.slice(0, 7) })),
        h('div', { className: 'mb-tree-controls' }, op ? [
          h('button', { key: 'cancel', type: 'button', onClick: () => ask(undefined) }, t('cancel')),
          h('button', { key: 'confirm', type: 'button', 'data-memory': 'tree-confirm', className: 'mb-solid',
            disabled: busy || (op === 'merge' && !merge), onClick: decide }, treeLabel(op + 'Confirm')),
        ] : h(React.Fragment, null,
          settled(status) && button('discard', () => ask({ op: 'discard', revision: data.revision })),
          button('keep', close),
          button('continue', () => run(() => ctx.uiWorkspace.openSession(sessionId)).then(ok => ok && close())),
          merge && button('merge', () => ask({ op: 'merge', revision: data.revision }), true)))))
  }

  function SkillSuggestion({ skill, actions, chat }) {
    const { name, workspaceTitle, description, update } = skill
    const label = t(update ? 'skills.suggestUpdate' : 'skills.suggestNew', { workspace: workspaceTitle })
    return h('div', { className: 'mb-skill-suggestion', role: 'group', 'aria-label': label, title: chat ? undefined : name },
      !chat && h('strong', null, label),
      h('p', { dir: 'auto' }, chat ? t(update ? 'skills.chatUpdate' : 'skills.chatNew', {
        workspace: workspaceTitle, description: description.replace(/[.。]$/u, ''),
      }) : description),
      h('div', null,
        h('button', { type: 'button', 'data-memory': 'skill-review', disabled: actions.busy,
          onClick: () => actions.suggestion(skill, 'review') }, t('skills.review')),
        h('button', { type: 'button', 'data-memory': 'skill-dismiss', disabled: actions.disabled,
          onClick: () => actions.suggestion(skill, 'dismiss') }, t('skills.dismiss'))))
  }

  async function openWorkspaceDraft({ text, ...target }) {
    const input = ctx.get('conversation')?.input
    const unavailable = () => Object.assign(new Error('draft_unavailable'), { code: 'draft_unavailable' })
    if (!input?.requestDraftInitialization || !ctx.sessions.using) throw unavailable()
    const navigation = ctx.get('layout')?.beginNavigation()
    const { sessionId } = await call('bond', { op: 'prepareTaskDraft', ...target })
    const discard = () => call('bond', { op: 'discardTaskDraft', sessionId }).catch(() => {})
    try {
      // A newly created host session can arrive before its catalog update.
      if (!ctx.sessions.list.getSnapshot().byId[sessionId]) await ctx.sessions.refresh()
      await ctx.sessions.using(sessionId, { source: 'draft', connection: false }, ({ binding }) => {
        if (navigation?.aborted || input.requestDraftInitialization(binding,
          { prompt: text, whenDraftExists: 'keep' }) !== 'applied') throw unavailable()
        // Clearing an unsent draft frees this blank session for unrelated
        // work. DSH also clears its editor after accepting a submission.
        const { state } = input.for(binding.ctx)
        let sending = false
        const off = state.subscribe(() => {
          const { phase, draft } = state.getSnapshot()
          if (phase === 'plain' && !draft.trim()) {
            off()
            if (!sending) void discard()
          }
          sending = phase === 'sending'
        })
        ctx.uiWorkspace.openSession(sessionId)
      })
    } catch {
      await discard()
      throw unavailable()
    }
  }

  const TaskCenter = createTaskCenter({ React, h, t, icon, date, Problem, Project, Worktrees, SkillSuggestion,
    openHub, settled, completed, progress, useView })

  function TaskResult({ project, title, workspace, status, details, render, taskId, openTask, inspect }) {
    const [expanded, expand] = useState(false)
    const panel = useRef(null)
    React.useLayoutEffect(() => {
      if (!expanded || !panel.current) return
      const thread = panel.current.closest('.mb-thread')
      const bounds = thread.getBoundingClientRect()
      const box = panel.current.getBoundingClientRect()
      // Reveal the commands above the composer, keeping the collapse button in view
      // even if the command block is taller than the viewport.
      thread.scrollTop += Math.max(0, Math.min(box.bottom - bounds.bottom + 16, box.top - bounds.top - 56))
    }, [expanded])
    return h(React.Fragment, null,
      h('div', { className: 'mb-task-line' },
        !project.worktree && h(Project, { sessionId: project.sessionId, title, workspace, status }),
        inspect && h('button', { type: 'button', 'data-memory': 'chat-review', 'aria-haspopup': 'dialog',
          onClick: () => inspect(project.sessionId) }, treeLabel('review'), icon('arrow', 14)),
        taskId && h('button', { type: 'button', 'data-memory': 'task-open', 'aria-haspopup': 'dialog',
          onClick: () => openTask(taskId) }, t('center.details'), icon('arrow', 14)),
        details && h('button', { type: 'button', 'data-memory': 'chat-details', 'aria-expanded': expanded,
          onClick: () => expand(!expanded) }, t('chatDetails'), icon('down', 14))),
      details && expanded && h('div', { ref: panel, className: 'mb-task-details' }, h(Markdown, { text: details, render })))
  }

  // Live deltas generally need no animation. A fast attempt can also settle
  // between two reads, and the host publishes dispatch receipts in one piece.
  // Only newly arrived text gets a short reveal, never a history snapshot.
  function reveal(text, prior, running = false) {
    if (!text) return
    if (text === prior?.text) return prior.reveal
    const from = prior?.text?.length ?? 0
    const added = text.length - from
    if (added > 3 && globalThis.matchMedia?.('(prefers-reduced-motion: no-preference)').matches)
      return { from, at: performance.now(), duration: Math.min(added * 15, running ? 120 : 600) }
  }

  function ReplyText({ text, render, running, timing, follow }) {
    const [now, tick] = useState(performance.now())
    React.useLayoutEffect(() => {
      if (!timing) return
      let frame, last = timing.at
      const advance = time => {
        const done = time >= timing.at + timing.duration
        if (done || time - last >= 24) {
          tick(time)
          last = time
        }
        if (!done) frame = requestAnimationFrame(advance)
      }
      frame = requestAnimationFrame(advance)
      return () => cancelAnimationFrame(frame)
    }, [timing])
    let end = text.length
    if (timing && now < timing.at + timing.duration) {
      end = timing.from + Math.max(1, Math.ceil((text.length - timing.from) * (now - timing.at) / timing.duration))
      if (/[\uD800-\uDBFF]/.test(text[end - 1])) end++
    }
    React.useLayoutEffect(() => { if (timing) follow() }, [timing, end, follow])
    return h(Markdown, { text: text.slice(0, end), render, running: running || end < text.length })
  }

  const progressLabel = (key, fields) => t('chatProgress.' + key, fields)
  function duration(ms) {
    if (ms < 1000) return progressLabel('underSecond')
    const seconds = Math.floor(ms / 1000)
    return progressLabel(seconds < 60 ? 'seconds' : 'minutes', { min: Math.floor(seconds / 60), sec: seconds % 60 })
  }

  // A local clock keeps ticking during slow requests without refreshing the
  // whole conversation or announcing the elapsed time on every tick.
  const Elapsed = React.memo(function Elapsed({ start }) {
    const [now, tick] = useState(Date.now())
    React.useEffect(() => {
      const timer = setInterval(() => tick(Date.now()), 1000)
      return () => clearInterval(timer)
    }, [start])
    return h('span', { 'aria-live': 'off' }, duration(now - start))
  })

  function Progress({ progress, writing, preparing, follow }) {
    const [expanded, toggle] = useState(false)
    const list = useRef(null)
    const { count = 0, failed, active, start, finishedAt, step, calls = [] } = progress ?? {}
    const live = finishedAt === undefined
    const tool = calls.find(item => item.state === 'running')
    const name = item => progressLabel(item.action ? 'task.' + item.action : 'tool.' + item.name)
    const total = progressLabel(count === 1 ? 'one' : 'calls', { count })
    const current = writing ? progressLabel('writing')
      : active > 1 ? progressLabel('parallel', { count: active })
      : tool ? progressLabel('using', { tool: name(tool) })
      : preparing ? progressLabel('preparing')
      : progressLabel(count ? 'next' : 'thinking')
    React.useLayoutEffect(() => {
      if (expanded && list.current) list.current.scrollTop = list.current.scrollHeight
      follow?.()
    }, [expanded, count, follow])
    const heading = [
      live && icon('running', 14),
      h('span', { role: live ? 'status' : undefined }, live ? current : total),
      live && !!step && h('span', null, progressLabel('step', { step })),
      live && !!count && h('span', null, total),
      !!failed && h('span', { className: 'mb-progress-failed' }, progressLabel('failed', { count: failed })),
      start !== undefined && (live ? h(Elapsed, { start }) : h('span', null, duration(finishedAt - start))),
      !!count && icon('down', 13),
    ]
    return h('div', { className: 'mb-progress' + (live && !writing ? ' mb-typing' : ''), 'data-live': live || undefined },
      count ? h('button', { type: 'button', 'data-memory': 'chat-progress', 'aria-expanded': expanded,
        className: 'mb-progress-head', onClick: () => toggle(!expanded) }, ...heading)
        : h('div', { className: 'mb-progress-head' }, ...heading),
      expanded && !!count && h('ol', { className: 'mb-progress-list', ref: list, 'aria-label': total },
        calls.length < count && h('li', { className: 'mb-progress-more' }, progressLabel('recent', { count: calls.length })),
        calls.map((item, index) => h('li', { key: count - calls.length + index,
          'data-state': item.state, 'data-tool': item.name },
          icon(item.state === 'done' ? 'done' : statusIcons[item.state], 14),
          !!item.step && h('span', null, progressLabel('step', { step: item.step })),
          h('span', { className: 'mb-progress-name', title: item.name === 'other' ? undefined : item.name }, name(item)),
          h('span', null, t(item.state === 'done' ? 'complete' : item.state)),
          h('span', null, item.ms !== undefined && duration(item.ms))))))
  }

  function LinkedTasks({ items, text, openTask }) {
    const [expanded, expand] = useState(false)
    const active = items.filter(item => item.task.stage !== 'ignored')
      .sort((a, b) => Number(b.group === 'attention') - Number(a.group === 'attention'))
    const stopped = items.filter(item => item.task.stage === 'ignored')
    const more = [...active.slice(2), ...stopped]
    const stoppedTracking = item => item.decision?.action === 'ignore' && item.decision.wasFollowing !== false
    const allStopped = more.every(stoppedTracking)
    const allIgnored = more.every(item => item.task.stage === 'ignored' && !stoppedTracking(item))
    const summary = allStopped ? 'stoppedCount' : allIgnored ? 'ignoredCount' : active.length ? 'moreTasks' : 'closedTasks'
    // Only a single verified GitHub reference can stand in for a title.
    // Keep the repository when the notification spans multiple projects.
    const refs = new Map()
    for (const { task } of items) {
      const [source] = task.evidence || []
      if (task.evidence?.length !== 1 || source.app !== 'github') continue
      const ref = /^([\w.-]+\/[\w.-]+) (#\d+)$/u.exec(source.label)
      if (ref) refs.set(task.id, ref)
    }
    const mixed = new Set([...refs.values()].map(ref => ref[1].toLowerCase())).size > 1
    function link(item, detail) {
      const { task, title, decidedAt } = item
      const ref = refs.get(task.id)
      let subject = title
      if (!detail && ref) subject = mixed ? ref[0] : ref[2]
      else if (!detail && items.length === 1 && text?.includes(title)) subject = ''
      const state = stoppedTracking(item) ? t('center.stoppedTracking') :
        item.reason === 'proposed' ? t('center.pendingShort') : TaskCenter.outcome(item)
      const stamp = decidedAt && date(decidedAt)
      const label = [title, state, stamp].filter(Boolean).join(' · ')
      return h('button', { key: task.id, type: 'button', 'data-memory': 'task-open',
        'aria-haspopup': 'dialog', 'aria-label': label, title: label, onClick: () => openTask(task.id) },
        subject && h('span', { className: 'mb-link-name', dir: 'auto' }, subject),
        (!detail || !(allStopped || allIgnored)) && h('span', { className: 'mb-link-state' }, state),
        detail && stamp && h('time', { title: stamp }, item.decisionTime), icon('right', 14))
    }
    return h('div', { className: 'mb-linked-tasks', role: 'group', 'aria-label': t('center.linked') },
      h('div', { className: 'mb-linked-line', 'data-multiple': active.length > 1 || undefined },
        h('span', { className: 'mb-linked-label' }, icon('activity', 16), h('span', null, t('center.linked'))),
        active.slice(0, 2).map(item => link(item, false)),
        more.length > 0 && h('button', { type: 'button', 'data-memory': 'task-stopped-toggle',
          'aria-expanded': expanded, onClick: () => expand(!expanded) },
          t('center.' + summary, { count: more.length }), icon('down', 14))),
      expanded && more.length > 0 && h('div', { className: 'mb-linked-list' }, more.map(item => link(item, true))))
  }

  const Message = React.memo(function Message({ message, name, render, sessionId, continued, title, workspace, status, idle,
    actions, follow, taskId, openTask, linked, inspect }) {
    const { role, text, at } = message
    const user = role === 'user'
    const stamp = date(at)
    if (message.taskAction) {
      const change = message.taskAction
      return h('article', { className: 'mb-task-event', 'data-memory': 'task-event', 'data-message-id': message.id,
        'data-action': change.action, title: stamp },
        icon(change.status === 'stopping' ? 'clock' : 'done', 15),
        change.source === 'panel' && h('span', null, t('activity'), ' · '),
        title && h('button', { type: 'button', 'data-memory': 'task-open', 'aria-haspopup': 'dialog',
          title, onClick: () => openTask(change.taskId) }, h('span', { dir: 'auto' }, title), icon('arrow', 13)),
        h('span', null, text))
    }
    return h('article', { className: 'mb-message', 'data-author': user ? 'user' : 'assistant',
      'data-message-id': message.id,
      'data-continued': continued || undefined,
      title: stamp, 'aria-label': user ? stamp : name + ' · ' + stamp },
      !user && !continued && h(Avatar, { avatar: { idle }, still: true, size: 31 }),
      h('div', { className: 'mb-message-content' },
        message.reference && h('div', { className: 'mb-task-quote' }, icon('activity', 14), message.reference),
        message.progress && h(Progress, { progress: message.progress }),
        message.project?.worktree && message.summary && title && !message.summary.includes(title) &&
          h('small', { className: 'mb-result-name', dir: 'auto' }, title),
        h('div', { className: 'mb-message-body' },
          message.skill ? h(SkillSuggestion, { skill: message.skill, actions, chat: true }) :
            h(message.reveal ? ReplyText : Markdown, { text: message.summary ?? text, render: user ? null : render,
              timing: follow && message.reveal, follow })),
        message.project && (taskId || message.details || !message.project.worktree) && h(TaskResult, {
          project: message.project, title, workspace, status, details: message.details, render, taskId, openTask, inspect }),
        linked?.length > 0 && h(LinkedTasks, { items: linked, text, openTask }),
        message.lookup && sessionId && h(Receipt, { sessionId, seq: Number(message.id) })))
  })

  function StreamingReply({ name, text, render, avatar, timing, follow, progress, preparing }) {
    return h('article', { className: 'mb-message', 'data-author': 'assistant', 'aria-label': name,
      'aria-busy': true, 'data-streaming': !!text || undefined },
      h(Avatar, { avatar, size: 31, mood: text ? 'speaking' : 'thinking' }),
      h('div', { className: 'mb-message-content' },
        (!text || !!progress?.count) && h(Progress, { key: progress?.start, progress, writing: !!text, preparing, follow }),
        text && h(ReplyText, { text, render, running: true, timing, follow })))
  }

  function merge(previous, page, older) {
    if (page.reset || !page.cursor || !previous?.cursor) return page
    if (page.patch) {
      const { offset, text } = page.patch
      const next = offset ? previous.draft.text + text : text
      return { ...previous, cursor: page.cursor, running: true, readOnly: page.readOnly,
        draft: { key: page.cursor.key, text: next, preparing: page.patch.preparing,
          reveal: reveal(next, offset ? previous.draft : null, true) } }
    }
    if (older) return { ...page, messages: [...page.messages, ...previous.messages] }
    const draft = page.draft
    const added = page.messages.map(message => {
      if (message.role !== 'assistant' && message.kind !== 'delegated' && message.kind !== 'complete') return message
      const timing = reveal(message.summary ?? message.text, message.role === 'assistant' && previous.draft)
      return timing ? { ...message, reveal: timing } : message
    })
    return { ...page, before: previous.before, messages: added.length ? [...previous.messages, ...added] : previous.messages,
      draft: draft && { ...draft, reveal: reveal(draft.text, draft.key === previous.draft?.key && previous.draft, true) } }
  }

  // DSH unmounts inactive panels. Keep the unsent draft in this client only.
  const Composer = createComposer({ React, h, t, icon, call, useView, createMentions, hasFileMention })
  let savedDraft = { text: '', files: [] }
  function ConnectorChange({ change, disabled, perform }) {
    const { id, app, action, repo, messageId, number, tag, ref, workflow, text, status } = change
    const label = key => t('connectors.' + key)
    const target = messageId || (action === 'close' ? repo + ' #' + number :
      action === 'release' ? repo + ' · ' + tag : repo + ' · ' + workflow + ' @ ' + ref)
    const decide = action => perform('connectorDecision', { id, action })
    const done = status === 'done'
    return h('section', { className: 'mb-change', 'data-change': action, 'data-status': status },
      h('div', null,
        h('strong', null, label(app), ' · ', label(action)),
        h('div', { className: 'mb-change-target', dir: 'ltr' }, target),
        change.preview && h('div', { className: 'mb-change-quote' }, change.preview),
        text && h('p', null, text),
        h('small', { role: 'status' }, done && action === 'deploy' && change.runId
          ? t('connectors.tracking', { id: String(change.runId) }) : label(done && action === 'deploy' ? 'dispatched' : status))),
      h('div', { className: 'mb-change-actions' },
        status !== 'running' && h('button', { type: 'button', disabled, 'data-memory': 'connector-dismiss',
          onClick: () => decide('dismiss') }, label(status === 'pending' ? 'cancel' : 'dismiss')),
        status === 'pending' && h('button', { type: 'button', disabled, 'data-memory': 'connector-approve',
          onClick: () => decide('approve') }, label('approve.' + action))))
  }

  function Chat({ renderFactorySlot }) {
    const { data, error, earlier } = useView('bond', { op: 'view' }, 2200, merge)
    const title = data?.nickname || t('bondTitle')
    const name = data?.nickname || 'Bond'
    const avatar = useAvatar()
    const { mood, play } = useMood(data)
    const { busy, error: failed, run } = useAction()
    const [draft, setDraft] = useState(savedDraft)
    function write(text, files = draft.files, taskId = draft.taskId) {
      savedDraft = { text, files, taskId }
      setDraft(savedDraft)
    }
    const [activity, setActivity] = useState(false)
    const opening = useRef(0)
    const show = React.useCallback(value => {
      setActivity(value && { id: value === true ? undefined : value, key: ++opening.current })
    }, [])
    const [jump, locate] = useState()
    const [review, select] = useState()
    const [away, setAway] = useState(false)
    const thread = useRef(null)
    const top = useRef(null)
    const first = useRef(null)
    const sticky = useRef(true)
    const scrollTop = useRef(0)
    const field = useRef(null)
    const disabled = !data?.enabled || busy || data?.readOnly
    const perform = (op, args = {}) => run('bond', { op, ...args })
    const timeline = React.useMemo(() => createTimeline(t), [t('language')])
    const projects = React.useMemo(() => new Map(
      data?.tasks?.flatMap(task => (task.projects || []).map(project => [project.sessionId, project]))
    ), [data?.tasks])
    const trees = useTreeStatus(projects, data, !!activity)
    const model = React.useMemo(() => TaskCenter.summarize(data?.tasks || [], trees.states, data?.readOnly),
      [data?.tasks, trees.states, data?.readOnly])
    const { rows, reports } = React.useMemo(() => timeline(data?.messages, new Date(), model.byId),
      [timeline, data?.messages, model, new Date().toDateString()])
    const reference = draft.taskId && model.byId.get(draft.taskId)
    const missing = !!draft.taskId && reference?.task.origin == null
    const selected = projects.get(review?.sessionId)
    const reviewInChat = React.useCallback(sessionId => select({ sessionId, viaChat: true }), [])
    const prompt = data?.taskPrompt
    const requested = prompt && model.byId.get(prompt.taskId)
    const target = prompt?.sessionId && projects.get(prompt.sessionId)
    const dismiss = () => perform('dismissTaskPrompt', { id: prompt.id })
    const last = rows.at(-1)?.message
    // A foreground turn spans multiple model attempts. Between attempts a
    // tool may be running without a draft. Keep the row, never the old text.
    const replying = data?.running
    const replyText = data?.draft?.text ?? ''
    const follow = React.useCallback(() => {
      if (sticky.current && thread.current) thread.current.scrollTop = thread.current.scrollHeight
    }, [])
    React.useLayoutEffect(() => {
      const node = thread.current
      const body = node.querySelector('.mb-message-body')
      const anchor = first.current
      first.current = body && { body, offset: body.offsetTop }
      if (!body) {
        sticky.current = true
        setAway(false)
      }
      if (sticky.current || !anchor || !node.contains(anchor.body)) return
      // Joining pages can remove a time divider or portrait. Keep the text
      // pinned to its pre-update position, even if the browser has already
      // adjusted scrollTop while laying out the new messages.
      const y = anchor.offset - scrollTop.current
      // Native anchoring may choose a different row when several receipts
      // arrive in one paint. Keep one anchor until the reader scrolls again.
      node.style.overflowAnchor = 'none'
      let restored
      function restore() {
        node.scrollTop = anchor.body.offsetTop - y
        restored = node.scrollTop
      }
      function release() {
        observer.disconnect()
        node.removeEventListener('scroll', moved)
        node.style.removeProperty('overflow-anchor')
      }
      function moved() {
        if (node.scrollTop !== restored || sticky.current) release()
      }
      const observer = new ResizeObserver(() => {
        if (node.scrollTop !== restored || sticky.current) release()
        else restore()
      })
      restore()
      node.addEventListener('scroll', moved)
      observer.observe(node.querySelector('.mb-log'))
      return release
    }, [rows[0]?.message.id])
    function latest() {
      const node = thread.current
      sticky.current = true
      setAway(false)
      node.scrollTop = node.scrollHeight
    }
    React.useLayoutEffect(() => {
      if (sticky.current && (rows.length || replying)) latest()
    }, [rows.length, last?.id, last?.text, replying, replyText, prompt?.id])
    React.useLayoutEffect(() => {
      // Growing the composer reduces the thread's height, even without new messages.
      const node = thread.current
      const observer = new ResizeObserver(() => {
        if (sticky.current && node.querySelector('.mb-log')) node.scrollTop = node.scrollHeight
      })
      observer.observe(node)
      return () => observer.disconnect()
    }, [])
    React.useEffect(() => {
      if (!top.current || !earlier) return
      // A page may contain only background events. Observe again for every
      // cursor until the top leaves the viewport or history runs out.
      const observer = new IntersectionObserver(entries => {
        if (entries.at(-1).isIntersecting && top.current) {
          observer.disconnect()
          void earlier()
        }
      }, { root: thread.current, rootMargin: '120px 0px 0px' })
      observer.observe(top.current)
      return () => observer.disconnect()
    }, [data?.before, earlier])
    // A receipt may be folded into an assistant reply or a batch. Load the
    // authorized pages up to the origin, then use its projected chat row.
    React.useLayoutEffect(() => {
      if (!jump || jump.failed) return
      const task = model.byId.get(jump.id)?.task || (jump.archived && jump)
      const unavailable = () => locate({ failed: true })
      if (!task || data.sessionId !== jump.sessionId || task.origin !== jump.origin) return unavailable()
      if (earlier && Number(jump.origin) < data.before) {
        void earlier()
        return
      }
      const row = rows.find(r => r.message.id === jump.origin) ||
        rows.find(r => r.message.project?.taskId === jump.id || r.message.taskIds?.includes(jump.id))
      const node = row && thread.current.querySelector('[data-message-id="' + CSS.escape(String(row.message.id)) + '"]')
      if (!node) return unavailable()
      sticky.current = false
      node.tabIndex = -1
      node.addEventListener('blur', () => node.removeAttribute('tabindex'), { once: true })
      node.scrollIntoView({ block: 'center' })
      node.focus({ preventScroll: true })
      locate(undefined)
    }, [jump, data, earlier, rows, model])
    function origin(task) {
      show(false)
      locate({ id: task.id, origin: task.origin, sessionId: data.sessionId, archived: task.archived })
    }
    function followTask(task) {
      show(false)
      locate(undefined)
      write(draft.text, draft.files, task.id)
      requestAnimationFrame(() => field.current?.focus())
    }
    function fill(text) {
      write(draft.text.trim() ? draft.text + '\n' + text : text)
      field.current?.focus()
    }
    async function send(text, files) {
      if (disabled || missing || !text.trim()) return false
      const sent = await perform('send', { text, files, requestId: crypto.randomUUID(),
        ...(draft.taskId && { taskId: draft.taskId }) })
      if (sent) {
        if (savedDraft === draft) write('', [], null)
        if (thread.current) latest()
        field.current?.focus()
      }
      return sent
    }
    function suggestion({ id, version }, action) {
      return run(async () => {
        const result = await call('bond', { op: 'skillSuggestion', action, id, version })
        if (action === 'review') openHub('skills', result.destination)
      })
    }
    const actions = { busy, disabled, perform, suggestion, reports, latest, render: renderFactorySlot,
      draft: args => run(openWorkspaceDraft, args), review: sessionId => select({ sessionId, viaChat: false }), ...trees }
    function row({ message, continued, separator, hideLink, linked }) {
      const project = message.project && (projects.get(message.project.sessionId) || message.project)
      const taskId = !hideLink && project?.taskId
      const event = message.taskAction
      const assignment = event?.sessionId && projects.get(event.sessionId)
      return h(React.Fragment, { key: message.id },
        separator && h('time', { className: 'mb-time-break', dateTime: new Date(message.at).toISOString() }, separator),
        h(Message, { message, name, continued, render: renderFactorySlot, idle: avatar.idle,
          taskId: model.byId.has(taskId) ? taskId : undefined, openTask: show,
          inspect: taskId && message.kind === 'complete' && !data.readOnly && project?.worktree &&
            !project.worktree.cleaned && !project.worktree.decision && trees.states.get(project.sessionId)?.state === 'changes' &&
            (project.worktree.integration || model.byId.get(taskId)?.task.projects?.length === 1) ? reviewInChat : undefined,
          linked,
          follow: message === last && message.reveal ? follow : undefined,
          title: assignment?.title || message.project?.title || project?.title || (event && model.byId.get(event.taskId)?.title),
          workspace: project?.workspaceTitle || project?.workspace,
          actions: message.skill ? actions : undefined,
          status: project?.status, sessionId: data.running && message === last ? undefined : data.sessionId }))
    }
    return h('section', { className: 'mb mb-chat', lang: t('language'), 'aria-label': title },
      h('div', { className: 'mb-chat-main' },
      h(Header, { title, enabled: data?.enabled, activity, show, avatar, mood, play, model }),
      h('div', { ref: thread, className: 'mb-thread', 'data-away': away || undefined, tabIndex: 0, onScroll: event => {
        const node = event.currentTarget
        scrollTop.current = node.scrollTop
        sticky.current = node.scrollHeight - node.scrollTop - node.clientHeight < 80
        setAway(!sticky.current)
      } },
        data?.enabled && data.before && h('div', { ref: top, 'aria-hidden': true }),
        !data || (data.before && !rows.length && !replying) ? h('div', { className: 'mb-welcome' },
          error ? h(Problem, { error }) : t('loading')) :
        !data.enabled || (!rows.length && !replying) ? h(Welcome, { name, enabled: data.enabled, readOnly: data.readOnly, fill, avatar, mood }) :
        h('div', { className: 'mb-log', role: 'log' }, rows.map(row),
          replying && h(StreamingReply, { key: 'foreground-reply', name, text: replyText, render: renderFactorySlot, avatar,
            timing: data.draft?.reveal, progress: data.progress, preparing: data.draft?.preparing, follow }),
          !data.readOnly && requested && (!prompt.sessionId || target) &&
            h('div', { className: 'mb-chat-approval', role: 'group', 'data-memory': 'chat-approval' },
              h('span', { dir: 'auto' }, target?.title || requested.title),
              !target && h('small', null, t('center.cleanupHint')),
              h('div', null,
                h('button', { type: 'button', disabled, onClick: dismiss }, t('cancel')),
                h('button', { type: 'button', disabled: disabled || data.running, 'data-memory': 'chat-confirm',
                  onClick: () => target ? reviewInChat(target.sessionId) :
                    perform('cleanupTask', { taskId: prompt.taskId, promptId: prompt.id }) },
                  target ? treeLabel('review') : t('center.confirmCleanup')))),
          !data.readOnly && data.connectorChanges?.map(change =>
            h(ConnectorChange, { key: change.id, change, disabled: disabled || data.running, perform })))),
      data?.enabled && h('footer', null,
        away && !!rows.length && h('button', { type: 'button', 'data-memory': 'chat-latest', onClick: latest },
          icon('latest', 15), t('chatLatest')),
        jump && h('div', { className: 'mb-center-jump', role: 'status' },
          t(jump.failed ? 'center.unavailable' : 'center.locating'),
          h('button', { type: 'button', onClick: () => locate(undefined) }, t(jump.failed ? 'log.close' : 'cancel'))),
        !activity && h(Problem, { error: failed }),
        data.readOnly && h('small', null, t('error.read_only')),
        h(Composer, { name, field, draft, write, disabled, readOnly: data.readOnly, grants: data.cursor?.grants,
          task: draft.taskId && (missing ? t('center.unavailable') : reference.title), missing,
          removeTask: () => { write(draft.text, draft.files, null); field.current?.focus() },
          model: data.bondModel, onModel: choice => run('configure', {
            setting: 'bond', provider: choice?.provider, model: choice?.model,
          }),
          running: data.running, onSend: send, onStop: () => perform('cancel') }))),
      data?.enabled && activity && h(TaskCenter, { key: activity.key, data, model, actions, error: failed,
        target: activity.id, close: () => show(false), origin, follow: followTask }),
      data?.enabled && !data.readOnly && selected?.worktree && !selected.worktree.decision && !selected.worktree.cleaned &&
        h(Review, { key: selected.sessionId + selected.status, project: selected, viaChat: review.viaChat, close: () => select(undefined) }))
  }

  return Chat
}
