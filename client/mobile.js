// This module is only mounted in Desktop. Admission is independently checked
// on the server for every call, including status and emergency shutdown.
export function createMobile({ h, React, t, date, call, useView, useAction, openHub, relayURL }) {
  const { useState, useEffect } = React
  const label = (key, args) => t('mobile.' + key, args)
  const kinds = ['lan', 'tunnel', 'relay']
  const clock = at => new Date(at).toLocaleTimeString(t('language'))
  const remaining = at => label('seconds', { count: Math.max(0, Math.ceil((at - Date.now()) / 1000)) })
  const active = entry => entry && (!['off', 'error'].includes(entry.state) || entry.error === 'tunnel_cleanup')
  const icons = {
    check: 'm5 12 5 5L20 7',
    lan: 'M2 8a16 16 0 0 1 20 0M5 12a11 11 0 0 1 14 0M8.5 16a6 6 0 0 1 7 0M12 20h.01',
    tunnel: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M2 12h20M12 2Q3.5 12 12 22Q20.5 12 12 2Z',
    relay: 'M5 3h14a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm0 11h14a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2ZM7 6.5h1M7 17.5h1',
    qr: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h3v3h-3v4m7-7v4m-3 3h3M6.5 6.5h.01M17.5 6.5h.01M6.5 17.5h.01',
    phone: 'M8 2h8a3 3 0 0 1 3 3v14a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3V5a3 3 0 0 1 3-3Zm3 16.5h2',
    shield: 'M12 2 3.5 5v6c0 5 3.8 8.8 8.5 11 4.7-2.2 8.5-6 8.5-11V5L12 2ZM8.5 11.5l2.3 2.4 4.8-5',
    expand: 'm6 9 6 6 6-6',
    advanced: 'M3 6h8m4 0h6M3 18h5m4 0h9M11 4h4v4h-4zM8 16h4v4H8z',
    history: 'M3 5v5h5M3.5 10a9 9 0 1 1 1 7M12 7.5V12l3.5 2.5',
    stop: 'M12 2v9M6 5.2a9 9 0 1 0 12 0',
  }
  const icon = (name, size = 17) => h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('path', { d: icons[name] }))
  const button = (name, disabled, onClick, primary = false) => h('button', {
    type: 'button', 'data-memory': 'mobile-' + name, className: primary ? 'mb-solid' : undefined, disabled, onClick,
  }, name === 'stopAll' && icon('stop', 15), label(name))
  const errors = ['invalid_input', 'conflict', 'forbidden', 'lan_address', 'lan_port_busy', 'lan_certificate', 'lan_automatic', 'lan_reveal',
    'tunnel_unsupported',
    'tunnel_rate_limited', 'tunnel_denied', 'tunnel_service', 'tunnel_network',
    'tunnel_missing', 'tunnel_version', 'tunnel_failed', 'tunnel_timeout', 'tunnel_changed', 'tunnel_lost',
    'tunnel_exit', 'tunnel_cleanup', 'relay_config', 'relay_network', 'relay_certificate', 'relay_connect', 'relay_lost']
  function issue(code) {
    return code && h('p', { role: 'alert' }, label(errors.includes(code) ? code : 'unavailable'),
      ['tunnel_missing', 'tunnel_version'].includes(code) && h('a', {
        href: 'https://developers.cloudflare.com/tunnel/downloads/', target: '_blank', rel: 'noreferrer',
      }, ' ', label('install')))
  }
  // Shared endpoints keep the route easy to compare across the three cards.
  function Diagram({ kind }) {
    const ink = 'currentColor', paper = 'var(--mb-paper)', light = 'var(--mb-diagram-fill)'
    const accent = 'var(--mb-route-color)', tint = 'var(--mb-route-tint)'
    const path = (d, props) => h('path', { d, ...props })
    const box = (x, y, width, height, rx, fill = paper, stroke = ink) =>
      h('rect', { x, y, width, height, rx, fill, stroke })
    const dot = (cx, cy, r, fill = ink) => h('circle', { cx, cy, r, fill, stroke: 'none' })
    const route = kind === 'lan' ? 'M47 54H73 M115 54H145' : 'M43 48C60 48 59 30 75 30 M111 30C127 30 129 48 147 48'
    return h('svg', { className: 'mb-mobile-diagram', 'data-route': kind, viewBox: '0 0 180 78', 'aria-hidden': true,
      fill: 'none', stroke: ink, strokeWidth: 1.65, strokeLinecap: 'round', strokeLinejoin: 'round' },
      path('M4 68h51m80 0h39', { opacity: .15, strokeWidth: 3 }),
      path(route, { className: 'mb-mobile-route', strokeDasharray: '2 4', strokeWidth: 1.8 }),
      box(9, 36, 41, 28, 3, light),
      box(12, 39, 35, 22, 1, paper, 'none'),
      path('M5 63h49l-3 3H8Z', { fill: light }),
      path('M21 63h15M17 44h9m-9 5h20m-20 5h13', { opacity: .38 }),
      dot(42, 44, 2, accent),
      box(143, 27, 23, 39, 4, light),
      box(145.5, 29.5, 18, 34, 2, paper, 'none'),
      path('M152 30h5m-6 32h7'),
      box(148, 39, 13, 10, 3, accent, 'none'), path('M151 48v4l5-4', { fill: accent, stroke: 'none' }),
      dot(152, 44, 1, paper), dot(157, 44, 1, paper),
      kind === 'lan' ? h('g', null,
        path('M71 20q22-19 44 0M78 27q15-13 30 0M85 34q8-7 16 0', { strokeWidth: 2.7, stroke: accent }),
        dot(93, 40, 2.5, accent), path('M77 49V34m32 15V34'),
        box(71, 48, 44, 12, 4, tint), dot(79, 54, 1.8, accent), path('M97 54h4m4 0h3')) :
      kind === 'tunnel' ? h('g', null,
        path('M76 45a12 12 0 0 1-1-24 17 17 0 0 1 32 1 12 12 0 1 1 3 23Z', { fill: tint, stroke: accent }),
        h('circle', { cx: 92, cy: 37, r: 14, fill: paper }),
        h('ellipse', { cx: 92, cy: 37, rx: 6, ry: 14 }),
        path('M78 37h28M81 29q11 5 22 0M81 45q11-5 22 0', { strokeWidth: 1.2 })) :
        h('g', null,
          [11, 26, 41].map(y => h('g', { key: y, transform: 'translate(74 ' + y + ')' },
            box(0, 0, 37, 13, 3, tint), dot(6, 6.5, 1.8, accent),
            path('M13 6.5h6m9-1.5v3m4-3v3'))),
          path('M109 35q5 4 11 4c0 12-2 15-11 21-9-6-11-9-11-21q6 0 11-4Z', { fill: accent, stroke: paper, strokeWidth: 2 }),
          path('m105 47 3 3 6-7', { stroke: paper, strokeWidth: 2 })))
  }

  function Steps({ step, known }) {
    return h('ol', { className: 'mb-mobile-steps', 'aria-label': label('steps') },
      ['setup', known ? 'requestAccess' : 'scanTitle', 'authorize'].map((name, i) =>
        h('li', { key: name, 'aria-current': i === step ? 'step' : undefined, 'data-done': i < step },
          h('span', null, i < step ? icon('check', 14) : i + 1), label(name))))
  }

  function Lan({ addresses, locked, start }) {
    const [selected, choose] = useState('')
    const [manual, setManual] = useState(false)
    const [fields, set] = useState({ hostname: '', certPath: '', keyPath: '' })
    if (!addresses.length) return h('small', null, label('lan_address'))
    const address = selected || addresses[0]
    const available = addresses.includes(address)
    const input = name => h('label', { key: name }, label(name),
      h('input', { type: 'text', 'data-memory': 'mobile-' + name, value: fields[name], autoComplete: 'off',
        spellCheck: false, placeholder: name === 'hostname' ? address : undefined,
        onChange: e => set({ ...fields, [name]: e.target.value }) }))
    return h(React.Fragment, null,
      available ? h('p', { className: 'mb-mobile-listen' }, label('listen', { address })) : issue('lan_address'),
      h('p', { className: 'mb-mobile-hint' }, label(manual ? 'manualHelp' : 'automaticHelp')),
      h('details', { className: 'mb-mobile-advanced' },
        h('summary', null, icon('advanced'), label('advanced')),
        h('label', { className: 'mb-line' }, label('address'),
          h('select', { value: available ? address : '', 'data-memory': 'mobile-address', onChange: e => choose(e.target.value) },
            !available && h('option', { disabled: true, value: '' }, label('chooseAddress')),
            addresses.map(ip => h('option', { key: ip }, ip)))),
        h('label', { className: 'mb-mobile-check' },
          h('input', { type: 'checkbox', checked: manual, 'data-memory': 'mobile-manual',
            onChange: e => setManual(e.target.checked) }), label('manual')),
        manual && h('div', { className: 'mb-fields' }, Object.keys(fields).map(input))),
      button('startLan', locked || !available || (manual && (!fields.certPath.trim() || !fields.keyPath.trim())),
        () => start({ op: 'start', kind: 'lan', address, ...(manual ? {
          hostname: fields.hostname.trim() || address, certPath: fields.certPath, keyPath: fields.keyPath,
        } : { automatic: true }) }), true))
  }

  function Certificate({ certificate, busy, run }) {
    const groups = certificate.fingerprint.match(/.{1,24}/g) ?? []
    return h('details', { className: 'mb-mobile-certificate' },
      h('summary', null, icon('shield'), label('firstConnection')),
      h('p', { className: 'mb-mobile-warning' }, label('trustRisk')),
      h('ol', null,
        h('li', null, label('transfer'),
          button('revealCertificate', busy, () => run('mobile', { op: 'revealCertificate', kind: 'lan' }))),
        h('li', null, label('verify'),
          h('code', { dir: 'ltr' }, groups.map((part, key) => h('span', { key }, part))),
          h('small', null, label('certificateExpiry', { date: date(certificate.expiresAt) }))),
        h('li', null, h('strong', null, 'iOS'), ' · ', label('trustIos'),
          h('p', null, h('strong', null, 'Android'), ' · ', label('trustAndroid')))),
      h('small', null, label('removeCertificate')))
  }

  function Tunnel({ supported, locked, start }) {
    const [consent, confirm] = useState(false)
    if (!supported) return h('p', null, label('tunnel_unsupported'))
    return h(React.Fragment, null,
      h('p', { className: 'mb-mobile-warning' }, label('disclosure')),
      option('consent', consent, locked, confirm),
      button('startTunnel', locked || !consent, () => {
        if (locked || !consent) return
        confirm(false)
        return start({ op: 'start', kind: 'tunnel', confirmed: true })
      }, true))
  }

  function validRelay(url) {
    try {
      return Boolean(relayURL(url))
    } catch {
      return false
    }
  }

  function Relay({ locked, start, configuredUrl, trusted = [] }) {
    const [manual, setManual] = useState(false)
    const [address, setAddress] = useState('')
    const [token, setToken] = useState('')
    const [consent, confirm] = useState(false)
    const [trustedId, select] = useState('')
    const configured = !!configuredUrl && !manual
    const url = configured ? configuredUrl : address.trim()
    const change = update => value => { confirm(false); update(value) }
    const known = trusted.filter(device => device.url === url)
    const validUrl = validRelay(url) && (!trustedId || known.some(device => device.id === trustedId))
    const validToken = configured || (/^[a-f0-9]{64}$/.test(token) && !/^(.{1,32})\1+$/.test(token))
    const disabled = locked || !consent || !validUrl || !validToken
    return h(React.Fragment, null,
      configuredUrl && h('div', { className: 'mb-mobile-row mb-mobile-relay-source' },
        h('strong', null, label(configured ? 'relayConfigured' : 'relayCustom')),
        button(configured ? 'relayEnterManually' : 'relayUseLocal', false, () => {
          select('')
          setAddress('')
          setToken('')
          change(setManual)(!manual)
        })),
      configured ? h('code', { className: 'mb-mobile-origin', dir: 'ltr' }, url) :
        h('p', { className: 'mb-mobile-hint' }, label('relayHelp')),
      h('div', { className: configured ? 'mb-fields' : 'mb-fields mb-mobile-relay' },
        !configured && h('label', null, label('relayUrl'),
          h('input', { type: 'text', value: address, autoComplete: 'off', spellCheck: false, dir: 'ltr',
            'data-memory': 'mobile-relayUrl', placeholder: 'wss://relay.example.org/v1/link',
            'aria-invalid': !!address && !validUrl, onChange: e => { select(''); change(setAddress)(e.target.value) } })),
        !configured && h('label', null, label('relayToken'),
          h('input', { type: 'password', value: token, autoComplete: 'off', spellCheck: false, dir: 'ltr',
            'data-memory': 'mobile-relayToken', 'aria-invalid': !!token && !validToken,
            onChange: e => change(setToken)(e.target.value) })),
        (known.length > 0 || !!trustedId) && h('label', null, label('targetDevice'),
          h('select', { value: trustedId, 'data-memory': 'mobile-trustedId', disabled: locked,
            onChange: e => change(select)(e.target.value) },
            h('option', { value: '' }, label('pairNew')),
            trustedId && !validUrl && h('option', { disabled: true, value: trustedId }, label('expiredIdentity')),
            known.map(item => h('option', { key: item.id, value: item.id }, item.fingerprint))))),
      trustedId && h('small', null, label('trustedHelp')),
      h('label', { className: 'mb-mobile-check' },
        h('input', { type: 'checkbox', checked: consent, 'data-memory': 'mobile-relayConsent',
          onChange: e => confirm(e.target.checked) }), label('relayConsent')),
      button('startRelay', disabled, () => {
        if (disabled) return
        confirm(false)
        setToken('')
        return start({ op: 'start', kind: 'relay', url, confirmed: true,
          ...(trustedId && { trustedId }), ...(configured ? { configured: true } : { token }) })
      }, true))
  }

  function PairingText({ text, relay }) {
    const [expanded, show] = useState(false)
    const [result, mark] = useState()
    const field = React.useRef()
    const title = label(relay ? 'relayManual' : 'linkManual')
    async function copy() {
      try {
        await navigator.clipboard.writeText(text)
        mark(t('copied'))
      } catch {
        field.current?.focus()
        field.current?.select()
        mark(label('manualCopy'))
      }
    }
    return h('details', { className: 'mb-mobile-advanced', onToggle: e => {
      show(e.currentTarget.open)
      mark(undefined)
    } },
      h('summary', null, title),
      expanded && !relay && h('small', null, label('linkHelp')),
      expanded && h('textarea', { ref: field, 'data-memory': relay ? 'mobile-relayOffer' : 'mobile-pairLink',
        'aria-label': title, readOnly: true, spellCheck: false, autoComplete: 'off', dir: 'ltr', rows: 4, value: text }),
      expanded && h('div', { className: 'mb-line' }, button(relay ? 'copyOffer' : 'copyLink', false, copy),
        result && h('small', { role: 'status' }, result)))
  }

  function option(key, checked, disabled, change, title = label(key), help, role) {
    return h('label', { className: role ? 'mb-mobile-check mb-switch-row' : 'mb-mobile-check' },
      h('input', { type: 'checkbox', role, checked, disabled, 'data-memory': 'mobile-' + key,
        onChange: e => { if (!disabled) change(e.target.checked) } }),
      h('span', null, title, help && h('small', null, help)))
  }

  function Choices({ kind, id, project, selected, update, disabled, sessions }) {
    const { data, error } = useView('mobile', { op: 'choices', kind, id, ...(project && { project }) })
    if (error) return issue(error.code || 'unavailable')
    if (!data?.choices) return h('small', { role: 'status' }, label('loadingChoices'))
    const rows = project ? data.choices.sessions : data.choices.projects
    if (!rows?.length) return h('small', null, label('noChoices'))
    if (project) {
      const list = selected[project]
      return h('div', { className: 'mb-mobile-session-list' },
        rows.map(row => h('div', { key: row.id },
          option('session-' + row.id, list.includes(row.id), disabled,
            checked => update({ ...selected, [project]: checked ? [...list, row.id] : list.filter(x => x !== row.id) }),
            row.title || label('untitled')))))
    }
    return h('div', { className: 'mb-mobile-project-list' }, rows.map(row => {
      const checked = Object.hasOwn(selected, row.id)
      return h('div', { key: row.id },
        option('project-' + row.id, checked, disabled, yes => {
          const next = { ...selected }
          if (yes) next[row.id] = []
          else delete next[row.id]
          update(next)
        }, row.name),
        checked && sessions && h(Choices, { kind, id, project: row.id, selected, update, disabled }))
    }))
  }

  function Approval({ kind, pending, binding, ready, identity, trustAvailable }) {
    const { busy, run, error } = useAction('mobile')
    const locked = !ready || !binding || busy
    const [code, set] = useState('')
    const [choice, change] = useState({ preset: 'view' })
    const [selected, update] = useState({})
    const [remember, trust] = useState(false)
    const { id, createdAt, expiresAt, approved } = pending
    const canControl = !!binding?.control
    const access = !canControl && choice.preset !== 'custom' ? { preset: 'view' } : choice
    useEffect(() => {
      if (!canControl && (choice.control || choice.sendSession || choice.cancelReply || choice.cancelTask))
        change({ ...access, control: false, sendSession: false, cancelReply: false, cancelTask: false, fullAccess: false })
    }, [canControl])
    const { preset, restricted = false, shareStats, crew, shareSessions } = access
    const shareWorkspaces = access.shareWorkspaces || restricted
    const projects = Object.keys(selected)
    const sessions = Object.values(selected).flat()
    const local = kind !== 'relay'
    const sendCoBot = canControl && !restricted && !!access.control
    const sendSession = canControl && !!shareSessions && !!access.sendSession
    const cancelReply = canControl && !restricted && local && !!access.cancelReply
    const cancelTask = canControl && !restricted && local && !!access.cancelTask
    const fullAccess = (sendCoBot || sendSession) && !!access.fullAccess
    const role = sendCoBot || sendSession || cancelReply || cancelTask ? 'control' : 'view'
    const scopes = { cobot: !restricted, sendCoBot, sendSession, cancelReply, cancelTask, fullAccess, ...(crew && { crew }),
      ...(restricted && { projects, ...(shareSessions && { sessions }) }) }
    const invalid = locked || !/^\d{6}$/.test(code) || expiresAt <= Date.now() ||
      (restricted && (!projects.length || projects.length > 256 || (shareSessions && (!sessions.length || sessions.length > 512))))
    // Presets replace the previous grant. Only Custom carries the visible choices forward.
    function choosePreset(value) {
      if (locked || (!canControl && (value === 'chat' || value === 'team'))) return
      if (value === 'custom') return change({ ...access, preset: value })
      update({})
      change({ preset: value, control: value === 'chat' || value === 'team',
        shareWorkspaces: value === 'team', crew: value === 'team' })
    }
    function toggle(name, checked) {
      const next = { ...access, [name]: checked }
      if (name === 'shareWorkspaces' && !checked) {
        next.crew = false
        next.shareSessions = false
      }
      if (!next.shareSessions) next.sendSession = false
      if (name === 'shareSessions') update(Object.fromEntries(projects.map(key => [key, []])))
      if (['control', 'sendSession', 'shareSessions', 'shareWorkspaces'].includes(name)) next.fullAccess = false
      change(next)
    }
    const write = (name, checked, help) => option(name, checked, locked || !canControl,
      yes => toggle(name, yes), label(name === 'control' ? 'sendCoBot' : name), help, 'switch')
    const share = (name, help) => option(name, !!access[name], locked, yes => toggle(name, yes), label(name), help, 'switch')
    const apps = binding?.apps.map(id => ['feishu', 'github'].includes(id) ? t('connectors.' + id) : id).join(', ')
    const scope = binding && label('scope', { count: binding.workspaces }) + (apps ? ' · ' + apps : '')
    return h('div', { className: 'mb-mobile-approval' },
      h('div', { className: 'mb-mobile-row' },
        h('strong', { className: 'mb-mobile-row' }, icon('phone', 19), label(approved ? 'approved' : 'pending')),
        h('span', { className: 'mb-mobile-pill', 'data-state': 'waiting', title: clock(createdAt) }, remaining(expiresAt))),
      h('small', null, label('mode.' + kind), ' · ', label(identity?.id ? 'knownDevice' : 'newDevice'),
        identity && ' · ' + identity.fingerprint), issue(error?.code || (error && 'unavailable')),
      !approved && binding && h(React.Fragment, null,
        h('label', { className: 'mb-mobile-field mb-mobile-code' }, label('code'),
          h('input', { type: 'text', inputMode: 'numeric', placeholder: '000000', autoComplete: 'off',
            maxLength: 6, value: code, 'data-memory': 'mobile-code', onChange: e => set(e.target.value.replace(/\D/g, '')) }),
          h('small', null, label('codeHint'))),
        h('div', { className: 'mb-mobile-permissions' },
          h('label', { className: 'mb-mobile-field' }, label('access'),
            h('select', { 'data-memory': 'mobile-preset', value: preset, disabled: locked,
              onChange: e => choosePreset(e.target.value) },
              (canControl ? ['view', 'chat', 'team', 'custom'] : ['view', 'custom']).map(value =>
                h('option', { key: value, value }, label('preset.' + value))))),
          preset === 'custom' && h('label', { className: 'mb-mobile-field' }, label('range'),
            h('select', { 'data-memory': 'mobile-range', value: restricted ? 'limited' : 'global', disabled: locked,
              onChange: e => { update({}); change({ preset, restricted: e.target.value === 'limited' }) } },
              h('option', { value: 'global' }, label('globalScope')),
              h('option', { value: 'limited' }, label('limitedScope')))),
          h('p', { className: 'mb-mobile-caption', key: preset, 'aria-live': 'polite' },
            restricted ? label('limitedHelp') : preset === 'team' ? label('teamHelp', { count: binding.workspaces }) :
              label(preset === 'chat' ? 'chatHelp' : 'permission')),
          preset === 'custom' && h('div', { className: 'mb-mobile-custom' },
            restricted ? h(React.Fragment, null,
              share('shareSessions', shareSessions && label('chooseSessions')),
              h(Choices, { kind, id, selected, update, disabled: locked, sessions: shareSessions }),
              h('small', null, label('selection', { projects: projects.length, sessions: sessions.length }))) :
              h(React.Fragment, null,
                share('shareWorkspaces', shareWorkspaces ? scope : label('workspacesHint')),
                shareWorkspaces && h('div', { className: 'mb-mobile-children' },
                  share('crew', crew && label(sendCoBot ? 'crewHelp' : 'crewView')),
                  share('shareSessions', shareSessions && label(sendSession ? 'sessionsControl' : 'sessionsView'))),
                share('shareStats')),
            (!restricted || shareSessions) && h('div', { className: 'mb-mobile-writes' },
              !restricted && write('control', sendCoBot),
              shareSessions && write('sendSession', sendSession),
              !restricted && local && write('cancelReply', cancelReply),
              !restricted && local && write('cancelTask', cancelTask),
              (sendCoBot || sendSession) && write('fullAccess', fullAccess, label('fullAccessHelp')))),
          (sendCoBot || sendSession) && h('p', { className: 'mb-mobile-warning' }, label('controlHelp'))),
        identity && !identity.id && trustAvailable && option('remember', remember, locked, trust, label('remember'),
          remember && label('rememberHelp'))),
      h('div', { className: 'mb-line' },
        button('deny', busy, () => run('mobile', { op: 'deny', kind, id })),
        !approved && button(role === 'control' ? 'approveControl' : 'approveView', invalid, () => {
          if (invalid) return
          return run('mobile', { op: 'approve', kind, id, role, code,
            ...(remember && { remember: true }), ...(shareStats && { shareStats: true }),
            ...(shareWorkspaces && { shareWorkspaces: true }), ...(shareSessions && { shareSessions: true }),
            ...((restricted || crew || role === 'control') && { scopes }) })
        }, true)))
  }

  function Entry({ kind, data, selected }) {
    const { run, busy, error } = useAction('mobile')
    const [image, set] = useState()
    const automatic = React.useRef()
    const entry = data[kind]
    const { state, origin, pending, devices, inviteUntil } = entry
    const ready = state === 'ready'
    const relay = kind === 'relay'
    const canInvite = ready && !entry.identity?.id && !pending && devices.length < (relay ? 1 : 3)
    const locked = busy || !data.binding
    const showing = image && image.instanceId === entry.instanceId && image.until === inviteUntil && inviteUntil > Date.now()
    // A QR code is returned once. Discard it as soon as the server reports
    // consumption, expiration or a different invitation.
    useEffect(() => {
      if (!canInvite || !inviteUntil || !showing) set(undefined)
    }, [canInvite, inviteUntil, entry.instanceId])
    // The next status poll might be delayed. Never leave expired offers on screen.
    useEffect(() => {
      if (!image) return
      const timer = setTimeout(() => set(undefined), Math.max(0, image.until - Date.now()))
      timer.unref?.()
      return () => clearTimeout(timer)
    }, [image])
    function start(input) {
      automatic.current = undefined
      if (input.trustedId) return run('mobile', input)
      return run(async () => {
        const next = await call('mobile', input)
        automatic.current = next?.[kind]?.instanceId
      })
    }
    function invite(ifEmpty) {
      automatic.current = undefined
      set(undefined)
      return run(async () => {
        const next = await call('mobile', { op: 'invite', kind, ...(ifEmpty && { ifEmpty }) })
        set({ src: next.qr, until: next[kind].inviteUntil, instanceId: entry.instanceId,
          offer: relay ? next.relayOffer : next.pairLink })
      })
    }
    // Only the mounted panel that started this listener may issue its first
    // code. The server checks the same instance and empty window atomically.
    useEffect(() => {
      if (!automatic.current || automatic.current !== entry.instanceId || state === 'starting' || busy) return
      if (selected && ready && !locked && !pending && !inviteUntil && !devices.length && !entry.identity?.id) invite(automatic.current)
      else automatic.current = undefined
    }, [entry.instanceId, state, busy, locked, pending, inviteUntil, devices.length, selected])
    // Keep each listener's lifecycle and current QR in its own mounted Entry.
    // Unmount the form when switching modes to discard consent and token fields.
    if (!selected) return null
    // Once paired, the device row takes over. Only multi-device listeners
    // need separate actions to keep pairing or close the entry point.
    const paired = ready && !pending && devices.length > 0 && !inviteUntil
    if (paired && relay) return issue(error?.code || (error && 'unavailable') || entry.error) || null
    const step = pending ? 2 : ready ? 1 : 0
    return h('section', { className: 'mb-mobile-entry', 'data-mobile': kind, 'aria-label': label(kind), 'data-paired': paired },
      h('div', { className: 'mb-mobile-row mb-mobile-head' },
        paired ? h('strong', { className: 'mb-mobile-row' }, icon(kind), label('mode.' + kind)) :
          h(Steps, { step, known: entry.identity?.id }),
        paired && canInvite && button('pairDevice', locked, () => invite()),
        active(entry) && !(relay && ready && (pending || devices.length)) && button('stop', busy || state === 'stopping', () => {
          set(undefined)
          return run('mobile', { op: 'stop', kind })
        })),
      issue(error?.code || (error && 'unavailable') || entry.error),
      !active(entry) && h('div', { className: 'mb-mobile-setup' },
        kind === 'lan' ? h(Lan, { addresses: data.addresses, locked, start }) :
        relay ? h(Relay, { key: data.configuredRelayUrl, configuredUrl: data.configuredRelayUrl, trusted: data.trusted, locked, start }) :
          h(Tunnel, { supported: data.tunnelSupported, locked, start })),
      active(entry) && !ready && h('div', { className: 'mb-mobile-loading', role: 'status' },
        h('span', { 'aria-hidden': true }), label(state), ' · ', label('mode.' + kind)),
      ready && !pending && !devices.length && entry.identity?.id &&
        h('p', { className: 'mb-mobile-warning' }, label('waitingDevice', { fingerprint: entry.identity.fingerprint })),
      canInvite && (!devices.length || inviteUntil || showing) && h('div', { className: 'mb-mobile-scan', 'data-qr': !!showing },
        showing ? h('img', { src: image.src, alt: label('qr'), draggable: false }) :
          h('span', { className: 'mb-mobile-tile' }, icon('qr', 22)),
        h('div', null,
          h('strong', null, label(showing ? 'scanTitle' : 'pairDevice')),
          h('p', null, label(relay ? 'relayScan' : showing ? 'scan' : 'pairHelp')),
          origin && h('code', { className: 'mb-mobile-origin', dir: 'ltr' }, origin),
          inviteUntil && h('small', { className: 'mb-mobile-countdown' },
            !showing && label('replaceHelp') + ' · ', remaining(inviteUntil)),
          showing && entry.certificate && h('small', null, label('trustedScan')),
          showing && button('replace', locked, () => invite()),
          showing && image.offer && h(PairingText, { key: image.until, text: image.offer, relay })),
        !showing && button(inviteUntil ? 'replace' : 'invite', locked, () => invite(), true)),
      ready && kind === 'lan' && entry.certificate && !pending && !paired &&
        h(Certificate, { certificate: entry.certificate, busy, run }),
      pending && h(Approval, { key: pending.id, kind, pending, identity: entry.identity,
        trustAvailable: data.trustAvailable, binding: data.binding, ready }))
  }

  function DeviceRow({ kind, device, state, busy, revoke }) {
    const [expanded, expand] = useState(false)
    const { id, lastActive, shareWorkspaces, shareSessions, shareStats, scopes = {} } = device
    const limited = scopes.projects != null
    const sending = scopes.sendCoBot || scopes.sendSession
    const summary = scopes.fullAccess ? 'includesFullAccess' : sending ? 'messaging' :
      scopes.cancelReply || scopes.cancelTask ? 'control' : 'view'
    const name = label('device') + ' ' + id.slice(0, 8)
    const shared = limited ? [label('selection', { projects: scopes.projects, sessions: scopes.sessions ?? 0 })] :
      [label('cobotData'), shareWorkspaces && label('workspacesTag'), scopes.crew && label('crewView'),
        shareSessions && label('sessionsTag'), shareStats && label('statsTag')]
    const actions = [scopes.sendCoBot && label('sendCoBot'), scopes.sendCoBot && scopes.crew && label('teamActions'),
      scopes.sendSession && label('sendSession'), scopes.cancelReply && label('cancelReply'), scopes.cancelTask && label('cancelTask')]
    const join = items => items.filter(Boolean).join(' · ')
    return h('div', { className: 'mb-mobile-grant' },
      h('div', { className: 'mb-mobile-device mb-mobile-row' },
        h('span', { className: 'mb-mobile-tile', 'data-state': state, title: label(state) }, icon('phone', 22)),
        h('div', null,
          h('strong', null, name),
          h('small', null, label('mode.' + kind), ' · ', state !== 'ready' && label(state) + ' · ',
            label('activity', { time: clock(lastActive) }))),
        h('button', { type: 'button', 'data-memory': 'mobile-permissions', 'aria-expanded': expanded,
          title: label('details'), 'aria-label': [name, label('details'), label(summary)].join(' · '),
          className: scopes.fullAccess ? 'mb-mobile-risk' : undefined, onClick: () => expand(!expanded) },
          icon('shield', 16), label(summary), icon('expand', 15)),
        button('revoke', busy, revoke)),
      expanded && h('dl', { className: 'mb-mobile-details' },
        h('dt', null, label('range')), h('dd', null, join(shared)),
        h('dt', null, label('operations')), h('dd', null, join(actions) || label('view')),
        scopes.fullAccess && h(React.Fragment, null, h('dt', { className: 'mb-mobile-risk' }, label('includesFullAccess')),
          h('dd', null, label('fullAccess'), h('small', null, label('fullAccessHelp'))))))
  }

  function DeviceList({ devices }) {
    const { run, busy, error } = useAction('mobile')
    return h('section', { className: 'mb-mobile-devices mb-mobile-grants' },
      h('h3', null, label('devices'), h('span', { className: 'mb-mobile-total' }, devices.length)),
      issue(error?.code || (error && 'unavailable')),
      devices.map(({ kind, device, state }) => h(DeviceRow, { key: kind + device.id, kind, device, state, busy,
        revoke: () => run('mobile', { op: 'revoke', kind, id: device.id }) })))
  }

  function TrustedList({ devices }) {
    const { run, busy, error } = useAction('mobile')
    const [confirm, setConfirm] = useState()
    return h('section', { className: 'mb-mobile-devices' },
      h('small', null, label('trustedHelp')), issue(error?.code || (error && 'unavailable')),
      devices.map(({ id, url, fingerprint, lastSeen, expiresAt }) => h('div', {
        key: id, className: 'mb-mobile-device mb-mobile-row' },
        h('span', { className: 'mb-mobile-tile' }, icon('shield', 22)),
        h('div', null, h('strong', { dir: 'ltr' }, fingerprint),
          h('small', { dir: 'ltr' }, new URL(url).host),
          h('small', null, label('trustedDates', { last: date(lastSeen), until: date(expiresAt) }))),
        confirm === id ? h('div', { className: 'mb-line' },
          button('keepTrust', busy, () => setConfirm(undefined)),
          button('confirmForget', busy, () => run('mobile', { kind: 'relay', op: 'forget', id }))) :
          button('forget', busy, () => setConfirm(id)))))
  }

  function History({ rows, failed }) {
    const [open, toggle] = useState(false)
    const [filter, setFilter] = useState('all')
    const events = rows.filter(row => filter === 'all' || (filter === 'denied' ? !row.allowed : row.kind === filter))
    return h(React.Fragment, null,
      failed && h('small', { role: 'alert' }, label('auditFailed')),
      rows.length > 0 && h('details', { className: 'mb-mobile-log', onToggle: e => toggle(e.currentTarget.open) },
        h('summary', null, icon('history'), label('audit'), h('span', { className: 'mb-mobile-total' }, rows.length)),
        open && h('div', null, h('div', { className: 'mb-mobile-row' },
          h('small', null, label('auditHelp')),
          h('select', { value: filter, 'aria-label': label('audit'), onChange: e => setFilter(e.target.value) },
            ['all', ...kinds, 'denied'].map(k => h('option', { key: k, value: k }, label(k))))),
          h('div', { className: 'mb-mobile-history' }, events.map(row => h('div', {
            key: row.id, className: 'mb-mobile-row', title: row.id },
            h('span', null, label('event.' + row.action), row.device && ' · ' + row.device,
              h('small', null, date(row.at), ' · ', label('mode.' + row.kind))),
            h('span', { className: 'mb-mobile-pill', 'data-state': row.allowed ? 'ready' : 'error' },
              row.allowed ? label('allowed') : label('denied') + ' · ' + row.code))),
            !events.length && h('small', null, label('noEvents'))))))
  }

  function Connections({ data, mode }) {
    const available = kinds.filter(kind => data[kind])
    const [choice, select] = useState(available.find(kind => data[kind].pending) ||
      available.find(kind => active(data[kind])) || available.find(kind => data[kind].error) || 'lan')
    useEffect(() => { if (kinds.includes(mode)) select(mode) }, [mode])
    const selected = available.includes(choice) ? choice : available[0]
    const devices = available.flatMap(kind => data[kind].devices.map(device => ({ kind, device, state: data[kind].state })))
    return h(React.Fragment, null,
      available.map(kind => kind !== selected && data[kind].pending && h(Approval, { key: data[kind].pending.id, kind,
        pending: data[kind].pending, identity: data[kind].identity, trustAvailable: data.trustAvailable, binding: data.binding, ready: data[kind].state === 'ready' })),
      h('div', { className: 'mb-mobile-choices', role: 'group', 'aria-label': label('modes'),
        'data-compact': active(data[selected]) },
        available.map(kind => {
          const entry = data[kind]
          const state = entry.pending ? 'waiting' : entry.state
          return h('button', {
            type: 'button', key: kind, 'data-memory': 'mobile-mode-' + kind, 'aria-pressed': selected === kind,
            title: label(kind) + ' · ' + label(entry.pending ? 'pending' : entry.state), onClick: () => select(kind),
          }, h(Diagram, { kind }),
          h('span', { className: 'mb-mobile-choice-text' },
            h('strong', null, icon(kind, 17), label('mode.' + kind),
              state !== 'off' && h('span', { className: 'mb-mobile-dot', 'data-state': state },
                h('span', null, label(entry.pending ? 'pending' : entry.state)))),
            h('span', null, label('via.' + kind))),
          selected === kind && h('span', { className: 'mb-mobile-selected' }, icon('check', 13)))
        })),
      available.map(kind => h(Entry, { key: kind, kind, data, selected: kind === selected })),
      devices.length > 0 && h(DeviceList, { devices }),
      data.trusted?.length > 0 && h('details', { className: 'mb-mobile-log' },
        h('summary', null, icon('shield'), label('trustedDevices'), h('span', { className: 'mb-mobile-total' }, data.trusted.length)),
        h(TrustedList, { devices: data.trusted })))
  }

  function Settings({ mode } = {}) {
    const { data, error } = useView('mobile', { op: 'status' }, 1000)
    // Keep emergency stop independent from pending entry actions.
    const action = useAction('mobile')
    const opened = kinds.filter(kind => active(data?.[kind]))
    const onlyRelay = opened.length === 1 && opened[0] === 'relay' && data.relay.state === 'ready' && data.relay.devices.length
    return h('div', { className: 'mb-mobile' },
      (error || action.error) && issue(error?.code || action.error?.code || 'unavailable'),
      data && !data.binding && h('p', { className: 'mb-pref-notice' }, label('initialize')),
      data && h(Connections, { data, mode }),
      ((opened.length > 0 && !onlyRelay) || error || action.error) && h('div', { className: 'mb-mobile-row mb-mobile-stop' },
        h('small', null, label('stopHelp')), button('stopAll', action.busy, () => action.run('mobile', { op: 'stopAll' }))),
      data && h(History, { rows: data.audit, failed: data.auditFailed }))
  }

  let navigate
  function subscribe(fn) {
    navigate = fn
    return () => { if (navigate === fn) navigate = undefined }
  }
  // One compact desktop poll survives switching chats. The header only
  // subscribes to display state, never to pairing material or device records.
  const listeners = new Set()
  let status = null
  const readStatus = () => status
  function watch(listener) {
    listeners.add(listener)
    return () => listeners.delete(listener)
  }
  function publish(value) {
    status = value
    for (const listener of listeners) listener()
  }
  const visit = mode => navigate ? navigate(mode) : openHub('assistant', { tab: 'mobile', mode })

  function Monitor() {
    const { data } = useView('mobile', { op: 'status', compact: true }, 5000)
    const open = kinds.filter(kind => active(data?.[kind]))
    const waiting = open.find(kind => data[kind].pending && !data[kind].pending.approved)
    const mode = waiting || open.find(kind => data[kind].devices.length) || open[0]
    const request = waiting && data[waiting].pending
    const count = open.reduce((sum, kind) => sum + data[kind].devices.length, 0)
    const state = waiting ? 'waiting' : count ? 'connected' : data?.[mode]?.state
    const title = mode && [
      waiting ? label('pending') : label('connected', { count }),
      ...open.map(kind => label('mode.' + kind) + ' · ' + label(data[kind].state)),
    ].join(' · ')
    useEffect(() => { publish(mode ? { mode, state, title } : null) }, [mode, state, title])
    useEffect(() => () => publish(null), [])
    useEffect(() => {
      if (!request || typeof window === 'undefined' || !('dshDesktop' in window)) return
      // Never prompt for OS notification permission or expose the code on a lock screen.
      try {
        if (window.Notification?.permission !== 'granted') return
        const note = new window.Notification(t('cobotTitle'), { body: label('deviceNotice'),
          tag: 'cobot-device', silent: false })
        note.onclick = () => { note.close(); window.focus(); visit(waiting) }
        return () => { note.onclick = null; note.close() }
      } catch { /* The in-app indicator remains available. */ }
    }, [request?.id])
    return null
  }
  function Status() {
    const current = React.useSyncExternalStore(watch, readStatus)
    if (!current) return null
    const { mode, state, title } = current
    return h('button', { type: 'button', className: 'mb-crew-tool mb-mobile-status', 'data-memory': 'mobile-status',
      'data-state': state, 'aria-live': 'polite', 'aria-label': title, title, onClick: () => visit(mode) },
      icon('phone', 19), h('span', { 'aria-hidden': true }))
  }
  return { Settings, Monitor, Status, subscribe }
}
