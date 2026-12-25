export function createHub(ui) {
  const { React, h, t, date, Problem, useView, useAction, openCoBot, avatars } = ui
  const { useState } = React

  // The journal and live job status share the same vocabulary. Do not echo
  // unknown provider errors or infer the route from today's model selection.
  const advice = {
    model_not_configured: 'setup', model_auth: 'auth', model_forbidden: 'access', model_quota: 'quota',
    model_unavailable: 'model', model_changed: 'model', model_rejected: 'model', model_error: 'model',
    model_input_limit: 'input', model_output_limit: 'output', model_rate_limit: 'rate',
    model_network: 'connection', model_timeout: 'connection', model_server: 'connection',
    incomplete_response: 'response', invalid_json: 'response', invalid_response: 'response',
    invalid_summary: 'response', invalid_adoption: 'response', invalid_erasure: 'response',
    model_cancelled: null, access_changed: null, history_unavailable: null, offline: null,
    summary_too_long: null, organizer_budget: null, tool_input_limit: null,
  }
  function memoryIssue({ code, route }) {
    const known = Object.hasOwn(advice, code)
    const label = code === 'provider_unavailable' ? 'providerMissing' :
      code === 'request_unavailable' ? 'requestMissing' :
      ['request_incomplete', 'request_unverified'].includes(code) ? 'requestUnverified' :
      'memoryFailure.' + (known ? code : 'unknown')
    return {
      reason: t(label),
      action: known && advice[code] && t('memoryAdvice.' + advice[code]),
      model: route?.provider && route.model ? route.provider + ' / ' + route.model : '',
    }
  }

  function Status({ data, disabled, retry, showSkipped = true }) {
    return h('div', { className: 'mb-status' },
      data.pending && h('small', {role:'status'}, t('cleaning')),
      showSkipped && data.skipped.length > 0 && h('details', null, h('summary', null, t('skippedTitle')),
        h('small', {className:'mb-path'}, t('invalidFiles', {files:data.skipped.join(', ')}))),
      data.errors.length > 0 && h('div', { className: 'mb-line' },
        h('div', { role: 'status', className: 'mb-job-errors' }, data.errors.slice(0, 3).map((item, index) => {
          const issue = memoryIssue(item)
          const next = item.paused ? t('memoryPaused') : item.retry
            ? t('retryAt', { date: date(item.retry) }) : t('pausedAfter', { count: item.failures })
          return h('div', { key: index },
            h('strong', null, t('job.' + item.kind), ' · ', issue.reason),
            h('small', null, [issue.model, next].filter(Boolean).join(' · ')),
            issue.action && h('small', null, issue.action))
        })),
        h('button', { type: 'button', disabled, onClick: retry }, t('retry'))))
  }

  const icons = {
    general: 'm10 2-.6 2.4-2.1.9-2.2-1.1L2.6 8l1.9 1.8v4.4L2.6 16l2.5 3.8 2.2-1.1 2.1.9L10 22h4l.6-2.4 2.1-.9 2.2 1.1 2.5-3.8-1.9-1.8V9.8L21.4 8l-2.5-3.8-2.2 1.1-2.1-.9L14 2ZM15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0',
    workspaces: 'M12 3 4 6v6c0 4 3 7 8 10 5-3 8-6 8-10V6L12 3ZM9 12l2 2 4-4',
    appearance: 'M12 3a9 9 0 0 0 0 18c3 0 1-3 1-4.5S14 14 16 14h2c4 0 4-5 1-8a10 10 0 0 0-7-3ZM7 12h.2M9 8h.2M13 6.5h.2M17 9h.2',
    models: 'M12 6C9 4 5 4 2 5v14c3-1 7-1 10 1 3-2 7-2 10-1V5c-3-1-7-1-10 1Zm0 0v14',
    limits: 'M2 5h10m5 0h5M2 12h5m5 0h10M2 19h10m5 0h5M12 5a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0M7 12a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0M12 19a2.5 2.5 0 1 0 5 0 2.5 2.5 0 1 0-5 0',
    folder: 'M2.5 6a2 2 0 0 1 2-2H9l2.5 3h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2h-15a2 2 0 0 1-2-2Z',
    apps: 'M8 7V3m8 4V3M5 7h14M7 7v5a5 5 0 0 0 10 0V7m-5 10v4',
    mobile: 'M7 2h10a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2ZM10 18h4',
    mcp: 'M4 3h16a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1Zm0 11h16a1 1 0 0 1 1 1v5a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1v-5a1 1 0 0 1 1-1Zm3-7.5h.5M7 17.5h.5',
    feishu: 'M3 10 21 3l-7 18-4-7-7-4Zm7 4L21 3',
    github: 'M7 8v8M4.5 5.5a2.5 2.5 0 1 0 5 0 2.5 2.5 0 0 0-5 0Zm0 13a2.5 2.5 0 1 0 5 0 2.5 2.5 0 0 0-5 0Zm10 0a2.5 2.5 0 1 0 5 0 2.5 2.5 0 0 0-5 0Zm2.5-2.5V9a3 3 0 0 0-3-3h-2m2-2-2 2 2 2',
    next: 'm9 6 6 6-6 6',
  }
  const icon = (name, size = 16) => h('svg', { width: size, height: size, viewBox: '0 0 24 24',
    fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round',
    'aria-hidden': true }, h('path', { d: icons[name] }))

  function Toggle({ name, label = t(name), ariaLabel = t(name), leading, hint, checked, disabled, onChange }) {
    return h('label', { className: 'mb-switch-row' }, leading,
      h('span', null, label, hint && h('small', null, hint)),
      h('input', { type: 'checkbox', role: 'switch', 'data-memory': name, 'aria-label': ariaLabel,
        checked, disabled, onChange: event => onChange(event.target.checked) }))
  }

  function Section({ name, title, note, count, children }) {
    return h('section', { 'data-memory': name, className: 'mb-pref-group' },
      h('h3', null, title, count && h('small', null, count)),
      note && h('small', null, note), children)
  }

  function MemoryScope({ target, locked, details }) {
    const { data, error } = useView('scope', { ...target, op: 'details' })
    const { busy, error: failed, run } = useAction()
    const [choice, choose] = useState('')
    if (error) return h(Problem, { error })
    if (!data) return target.scope === 'global' ? null : h('small', null, t('loading'))
    const disabled = busy || locked || data.readOnly
    const ref = { ...target, scope: data.scope, cwd: data.cwd }
    const bind = ids => h('div', null,
      h('small', null, t(data.scope === undefined ? 'multiple' : 'reconnectHint')),
      h('div', { className: 'mb-line' },
        h('select', { value: choice, 'aria-label': t('choose'), disabled, onChange: e => choose(e.target.value) },
          h('option', { value: '' }, t('choose')), ids.map(id => h('option', { key: id }, id))),
        h('button', { type: 'button', disabled: disabled || !ids.includes(choice),
          onClick: () => run('bind', { ...ref, projectId: choice }) }, t('bind'))))
    if (data.scope === undefined) return data.choices.length ?
      h('div', null, bind(data.choices), h(Problem, { error: failed })) :
      h('small', null, t('error.project_unavailable'))
    return h(React.Fragment, null,
      !details && data.scope !== 'global' && h(Toggle, { name: 'project', hint: data.cwd, checked: data.enabled,
        disabled, onChange: enabled => run('project', { ...ref, enabled }) }),
      !!data.unbound.length && h('details', null, h('summary', null, t('reconnect')), bind(data.unbound)),
      data.scope !== null && h(Status, { data, disabled, retry: () => run('retry', ref) }),
      h(Problem, { error: failed }))
  }

  // The memory switch belongs to the project. The grant belongs only to this
  // workspace, even when several checkouts share a memory directory.
  function Workspace({ row, duplicate, state, disabled, settings, run, save, loading }) {
    const [open, expand] = useState(false)
    const { id, path, granted } = row
    const title = row.title || path
    const name = duplicate ? title + ' · ' + path : title
    const target = { workspaceId: id, path }
    const available = !!path && state?.path === path && typeof state?.enabled === 'boolean'
    const check = (key, label, checked, locked, onChange) =>
      h('label', { 'data-workspace': id, className: 'mb-workspace-switch', title: t(label) + ' · ' + name },
        h('input', { type: 'checkbox', role: 'switch', 'data-memory': key, 'aria-label': t(label) + ' · ' + name,
          disabled: disabled || locked, checked, onChange: e => onChange(e.target.checked) }))
    return h('div', { className: 'mb-workspace' },
      h('div', { className: 'mb-workspace-row' },
        h('button', { type: 'button', className: 'mb-workspace-name', 'aria-expanded': open,
          disabled: !path, 'aria-label': t('scopeDetails', { name }), title: path, onClick: () => expand(!open) },
          h('span', null, icon('folder', 18), h('span', null, title, duplicate && h('small', null, path))),
          icon('next', 16)),
        available ? check('project', 'prefs.useMemory', state.enabled, !settings.enabled,
          enabled => run('project', { ...target, scope: state.scope, cwd: path, enabled })) :
          h('small', { className: 'mb-workspace-unavailable' },
            loading ? '…' : t(state?.ambiguous ? 'prefs.bind' : 'prefs.unavailable')),
        check('workspace-grant', 'prefs.cobotAccess', granted, !path || !settings.cobotEnabled,
          value => save({ setting: 'workspace', ...target, value }))),
      open && h('div', { className: 'mb-project-details' }, h('small', { className: 'mb-path' }, path),
        settings.enabled && h(MemoryScope, { target, locked: disabled, details: true })))
  }

  function Notice({ children, navigate }) {
    return h('div', { className: 'mb-pref-notice' }, h('span', null, children),
      h('button', { type: 'button', onClick: () => navigate('general') }, t('prefs.goGeneral')))
  }

  function Workspaces({ settings, sessionId, disabled, run, save, navigate }) {
    const { workspaces, currentWorkspace, enabled, cobotEnabled } = settings
    const { data, error } = useView('scope', { op: 'projects' }, 15000)
    const current = sessionId && settings.sessionProject
    const status = new Map(data?.map(s => [s.id, s]))
    const names = new Set(), duplicates = new Set()
    for (const { title } of workspaces) {
      if (names.has(title)) duplicates.add(title)
      names.add(title)
    }
    const rows = [...workspaces].sort((a, b) => Number(b.id === currentWorkspace) - Number(a.id === currentWorkspace))
    return h('section', { 'data-memory': 'project-scopes' },
      (!enabled || !cobotEnabled) && h(Notice, { navigate },
        !enabled && t('prefs.memoryOff'), ' ', !cobotEnabled && t('prefs.cobotOff')),
      current && enabled && h(MemoryScope, { target: { sessionId }, locked: disabled, key: sessionId }),
      h(Problem, { error }),
      rows.length ? h('div', { className: 'mb-workspaces' },
        h('div', { className: 'mb-workspace-head' },
          h('span', null, t('prefs.workspace')), h('span', null, t('prefs.useMemory')), h('span', null, t('prefs.cobotAccess'))),
        rows.map(row => h(Workspace, { key: JSON.stringify([row.id, row.path]), row, disabled, settings, save, run,
          duplicate: duplicates.has(row.title), state: status.get(row.id), loading: !data && !error }))) :
        !current && h('small', null, t('noProjects')),
      !!rows.length && h('dl', { className: 'mb-pref-guide' },
        h('dt', null, t('prefs.useMemory')), h('dd', null, t('prefs.memoryHelp')),
        h('dt', null, t('prefs.cobotAccess')), h('dd', null, t('accessHint'))),
      h(MemoryScope, { target: { scope: 'global' }, locked: disabled }))
  }

  const route = value => value ? JSON.stringify([value.provider, value.model]) : ''
  function MemoryModel({ settings, save, disabled }) {
    const { data: models, error } = useView('models')
    const initial = route(settings.memory)
    const [model, select] = useState(initial)
    const [allow, grant] = useState(settings.allowCrossProvider)
    if (!models) return error ? h(Problem, { error }) : h('small', null, t('loading'))
    const changed = model !== initial || allow !== settings.allowCrossProvider
    const list = initial && !models.some(m => route(m) === initial) ? [settings.memory, ...models] : models
    return h('div', null,
      h('label', { className: 'mb-line' }, t('memoryModel'),
        h('select', { disabled, value: model, 'data-memory': 'memoryModel', 'aria-label': t('memoryModel'),
          onChange: e => { select(e.target.value); grant(false) } },
          h('option', { value: '' }, t('chatDefault')),
          list.map(m => h('option', { key: route(m), value: route(m) }, m.provider + ' / ' + (m.name || m.model))))),
      !allow && h('small', null, t(model ? 'memorySameProvider' : 'memoryFollowChat')),
      !!model && h(Toggle, { name: 'cross', hint: t('crossHint'), checked: allow, onChange: grant, disabled }),
      changed && h('button', { type: 'button', className: 'mb-solid', 'data-memory': 'save-memory', disabled,
        onClick() {
          const [provider, id] = model ? JSON.parse(model) : []
          save({ setting: 'memory', provider, model: id, allowCrossProvider: allow })
        } }, t('save')))
  }

  function Limits({ settings, save, disabled }) {
    const { dailyBudget, taskBudget } = settings
    const [values, set] = useState({ dailyBudget, taskBudget })
    const fields = Object.keys(values)
    return h('form', { onSubmit: e => {
      e.preventDefault()
      save({ setting: 'limits', ...values })
    } },
      h('div', { className: 'mb-budget-fields' }, fields.map(key =>
        h('label', { key }, h('span', null, t(key),
          h('small', null, t(key + 'Hint', { count: values[key] || settings[key] }))), h('input', {
          'data-memory': key, type: 'number', min: 1, max: key === 'taskBudget' ? 256 : 1000, required: true, disabled,
          value: values[key], onChange: e => set({ ...values, [key]: e.target.value ? e.target.valueAsNumber : '' }),
        })))),
      fields.some(key => values[key] !== settings[key]) &&
        h('button', { type: 'submit', className: 'mb-solid', disabled, 'data-memory': 'save-budget' }, t('save')))
  }

  function ActivitySetting({ disabled }) {
    const { data, error } = useView('activity', { op: 'view', days: 1 })
    const { busy, error: failed, run } = useAction('activity')
    return h(React.Fragment, null,
      h(Problem, { error: failed || error }),
      data && h(Toggle, { name: 'prefs-activity-enabled', label: t('journal.record'), ariaLabel: t('journal.record'),
        hint: t('prefs.logHint'), checked: data.enabled, disabled: disabled || busy || data.readOnly,
        onChange: enabled => run('activity', { op: 'set', enabled }) }))
  }

  function AutoOrganizeSetting({ disabled }) {
    const { data, error } = useView('cobot', { op: 'automations', action: 'list', owner: 'memory' })
    const { busy, error: failed, run } = useAction('cobot')
    const row = data?.rows?.find(item => item.owner === 'memory' && item.id === 'organize')
    const locked = disabled || busy || data?.readOnly
    return h(React.Fragment, null,
      h(Problem, { error: failed || error }),
      typeof row?.paused === 'boolean' && h(Toggle, {
        name: 'auto-organize', label: t('auto.memory'), ariaLabel: t('auto.memory'), hint: t('auto.memoryHint'),
        checked: !row.paused, disabled: locked,
        onChange: value => !locked && run('cobot', { op: 'automations', action: value ? 'resume' : 'pause',
          owner: row.owner, id: row.id }),
      }))
  }

  function General({ settings, save, disabled, active, showChat }) {
    const { enabled, cobotEnabled } = settings
    const [confirm, ask] = useState(false)
    React.useEffect(() => { if (!active || !cobotEnabled) ask(false) }, [active, cobotEnabled])
    async function enable(value) {
      if (await save({ setting: 'cobotEnabled', value, language: t('language') })) {
        ask(false)
        void avatars.syncPet()
      }
    }
    return h('div', { className: 'mb-general' },
      h(Section, { title: t('prefs.basics') },
        h(Toggle, { name: 'enabled', hint: t('enabledHint'), checked: enabled, disabled,
          onChange: value => save({ setting: 'enabled', value }) }),
        h(Toggle, { name: 'cobotEnabled', label: t('cobotTitle'), hint: t(cobotEnabled ? 'assistantSummary' : 'cobotOffHint'),
          checked: cobotEnabled, disabled, onChange: value => value ? enable(true) : ask(true) }),
        confirm && cobotEnabled && h('div', { className: 'mb-confirm-off' },
          h('p', { role: 'alert' }, t('cobotEnabledHint')),
          h('button', { type: 'button', 'data-memory': 'cancel-disable-cobot', disabled, onClick: () => ask(false) }, t('cancel')),
          h('button', { type: 'button', 'data-memory': 'confirm-disable-cobot', disabled,
            onClick: () => enable(false) }, t('disableCoBot'))),
        cobotEnabled && showChat && h('button', { type: 'button', onClick: openCoBot, 'data-memory': 'open-chat' }, t('goChat')),
        active && h(ActivitySetting, { disabled })),
      h(Section, { title: t('skills.title') },
        h(Toggle, { name: 'skillsEnabled', checked: settings.skillsEnabled, disabled: disabled || !enabled,
          hint: t(enabled ? 'skills.enabledHint' : 'skills.memoryOff'),
          onChange: value => save({ setting: 'skillsEnabled', value }) })))
  }

  function connectionState({ connected, available, enabled, background }) {
    if (!connected) return 'offline'
    if (!available) return 'changed'
    if (!enabled) return 'ready'
    return background ? 'background' : 'foreground'
  }

  function ConnectorList({ disabled, change }) {
    const capability = key => t('connectors.' + key)
    const { data, error } = useView('cobot', { op: 'connectors', action: 'list' })
    if (!data) return error ? h(Problem, { error }) : h('small', { role: 'status' }, t('loading'))
    return h('div', { className: 'mb-workspaces' }, data.items.map(row => {
      const { id, enabled, connected, available, source } = row
      const name = capability(id)
      const state = connectionState(row)
      return h('div', { key: id, className: 'mb-connector', 'data-connector': id },
        h('label', { className: 'mb-switch-row' },
          h('i', null, icon(id, 20)),
          h('span', null, name, h('span', { className: 'mb-connector-source' }, capability(source)),
            h('small', null, capability(id + 'Scope')),
            h('small', { 'data-status': state }, capability(state), !connected && ' · ' + capability(source + 'Hint'))),
          h('input', { type: 'checkbox', role: 'switch', checked: enabled, 'data-memory': 'connector-grant',
            'aria-label': t('connectors.allow', { name }), disabled: disabled || data.readOnly || (!enabled && !available),
            onChange: e => change(id, e.target.checked) })),
        enabled && h('label', { className: 'mb-switch-row mb-write' },
          h('span', null, capability(id + 'Write')),
          h('input', { type: 'checkbox', role: 'switch', checked: !!row.write, 'data-memory': 'connector-write',
            disabled: disabled || data.readOnly || (!row.write && !available),
            onChange: e => change(id, e.target.checked, 'write') })))
    }))
  }

  function Connectors({ disabled }) {
    const [version, reload] = useState(0)
    const { busy, error, run } = useAction()
    return h('section', { className: 'mb-connectors', 'aria-busy': busy },
      h('div', { className: 'mb-line' }, h('h3', null, t('prefs.appAccess')),
        h('button', { type: 'button', disabled: busy, 'data-memory': 'refresh-connectors',
          onClick: () => reload(version + 1) }, t('refresh'))),
      h('small', null, t('connectors.hint')),
      h(Problem, { error }),
      h(ConnectorList, { key: version, disabled: disabled || busy,
        change: (id, value, action = 'set') => run('cobot', { op: 'connectors', action, id, value }) }),
      h('small', { className: 'mb-connector-note' }, t('connectors.note')))
  }

  function McpConfig({ config, name }) {
    const [result, mark] = useState()
    const [open, show] = useState(false)
    React.useEffect(() => {
      if (!result) return
      const timer = setTimeout(() => mark(null), 3000)
      return () => clearTimeout(timer)
    }, [result])
    async function copy() {
      try {
        await navigator.clipboard.writeText(config)
        mark('copied')
      } catch {
        mark('mcp.manualCopy')
      }
    }
    return h('div', { className: 'mb-mcp-config' },
      h('button', { type: 'button', 'data-memory': 'mcp-copy', onClick: copy,
        'aria-label': t('mcp.copy') + ' · ' + name }, t('mcp.copy')),
      h('button', { type: 'button', 'data-memory': 'mcp-show', className: 'mb-quiet', 'aria-expanded': open,
        onClick: () => show(!open) }, t(open ? 'mcp.hide' : 'mcp.show')),
      result && h('small', { role: 'status' }, t(result)),
      open && h('pre', { tabIndex: 0, dir: 'ltr' }, config))
  }

  function Mcp({ settings, save, disabled, navigate }) {
    const { data, error } = useView('mcp', {}, 15000)
    if (!data) return error ? h(Problem, { error }) : h('small', { role: 'status' }, t('loading'))
    const locked = disabled || data.readOnly
    const enabled = settings.enabled && settings.mcpEnabled && data.enabled
    const state = !enabled ? 'off' : data.ready ? 'ready' : 'unavailable'
    return h('section', { className: 'mb-mcp' },
      !settings.enabled && h(Notice, { navigate }, t('mcp.memoryOff')),
      h(Toggle, { name: 'mcpEnabled', checked: settings.mcpEnabled, hint: t('mcp.' + state),
        disabled: locked || (!settings.enabled && !settings.mcpEnabled),
        onChange: value => save({ setting: 'mcpEnabled', value }) }),
      h(Section, { title: t('mcp.targets'), note: t('mcp.hint') },
        h('div', { className: 'mb-workspaces' }, data.targets.map(row => {
          const { workspaceId, available, granted, config } = row
          const personal = workspaceId === undefined
          const label = personal ? t('personalMemory') : row.title || row.path || workspaceId
          const name = !personal && row.title && row.path ? label + ' · ' + row.path : label
          const status = !available ? 'unavailableScope' : !granted ? 'denied' :
            enabled && data.ready && config ? 'granted' : 'paused'
          return h('div', { key: JSON.stringify([workspaceId, row.path]), className: 'mb-mcp-target' },
            h(Toggle, { name: 'mcp-access', label, ariaLabel: t('mcp.allow') + ' · ' + name, checked: granted,
              hint: [!personal && row.title && row.path, t('mcp.' + status)].filter(Boolean).join(' · '),
              disabled: locked || (!granted && (!enabled || !available || (!personal && !row.path))),
              onChange: value => save({ setting: 'mcpAccess', value,
                ...(!personal && { workspaceId, ...(value && { path: row.path }) }) }) }),
            status === 'granted' && !disabled && h(McpConfig, { name, config }))
        }))))
  }

  const tabs = {
    general: ['prefs.general', 'prefs.generalHint'],
    models: ['modelsAndLimits', 'prefs.modelsHint'],
    limits: ['budget', 'budgetHint'],
    workspaces: ['prefs.workspaces', 'prefs.workspacesHint'],
    apps: ['prefs.apps', 'connectors.summary'],
    mcp: ['prefs.mcp', 'mcp.summary'],
    ...(ui.mobile && { mobile: ['mobile.title', 'mobile.summary'] }),
    appearance: ['appearance', 'prefs.appearanceHint'],
  }
  function Preferences({ settings, sessionId, assistant, active = true, request }) {
    const { enabled, cobotEnabled, dailyBudget, taskBudget } = settings
    const { busy, error, run } = useAction()
    const [startedOff] = useState(!cobotEnabled)
    const first = Object.hasOwn(tabs, request?.tab) ? request.tab : assistant ? 'general' : 'workspaces'
    const [tab, select] = useState(first)
    // Keep form drafts mounted. Reload scope diagnostics and app permissions
    // only when shown, including after a targeted navigation from the overview.
    const [visited, visit] = useState({ [first]: true })
    const root = React.useRef()
    const disabled = busy || settings.readOnly
    const save = args => run('configure', args)
    const controls = { settings, save, disabled }
    function navigate(name) {
      const scroller = root.current?.closest('.mb-prefs-scroll')
      if (scroller) scroller.scrollTop = 0
      select(name)
      visit(prev => prev[name] ? prev : { ...prev, [name]: true })
    }
    React.useEffect(() => {
      if (Object.hasOwn(tabs, request?.tab)) navigate(request.tab)
    }, [request])
    return h('div', { className: 'mb-settings', ref: root, 'aria-busy': busy },
      h('nav', { className: 'mb-pref-tabs', 'aria-label': t('settings') },
        h('div', null, h('strong', null, t('settings')),
          Object.entries(tabs).map(([name, [label]]) =>
            h('button', { type: 'button', key: name, 'data-memory': 'tab-' + name,
              'aria-current': tab === name ? 'page' : undefined, onClick: () => navigate(name) }, icon(name, 17), t(label))))),
      h('div', { className: 'mb-pref-body' },
        h('h2', null, t(tabs[tab][0])),
        h('p', { className: 'mb-pref-description' }, t(tabs[tab][1])),
        h(Problem, { error }),
        settings.readOnly && h('small', null, t('error.read_only')),
        visited.general && h('div', { hidden: tab !== 'general' },
          h(General, { ...controls, active: active && tab === 'general', showChat: startedOff && !assistant })),
        tab === 'workspaces' && active && h(Workspaces, { ...controls, run, sessionId, navigate }),
        tab === 'apps' && active && (cobotEnabled ? !settings.readOnly && h(Connectors, { disabled }) :
          h(Notice, { navigate }, t('prefs.enableApps'))),
        tab === 'mcp' && active && h(Mcp, { ...controls, navigate }),
        tab === 'mobile' && active && h(ui.mobile.Settings),
        visited.models && h('div', { hidden: tab !== 'models', className: 'mb-model-settings' },
          !enabled && h(Notice, { navigate }, t('enableForModels')),
          active && tab === 'models' && h(AutoOrganizeSetting, { disabled: disabled || !enabled }),
          enabled && h(MemoryModel, { ...controls, key: route(settings.memory) + settings.allowCrossProvider })),
        visited.limits && h('div', { hidden: tab !== 'limits' },
          cobotEnabled ? h(Limits, { ...controls, key: dailyBudget + '/' + taskBudget }) :
            h(Notice, { navigate }, t('prefs.enableLimits'))),
        visited.appearance && h('div', { hidden: tab !== 'appearance' },
          cobotEnabled ? h(avatars.Settings, { Toggle, locked: disabled, active: active && tab === 'appearance' }) :
            h(Notice, { navigate }, t('enableForAppearance')))))
  }

  const Library = ui.createLibrary({ ...ui, Status, Preferences, memoryIssue })
  return Library
}
