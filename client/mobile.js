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
    lan: 'M2 8a16 16 0 0 1 20 0M5 12a11 11 0 0 1 14 0M8.5 16a6 6 0 0 1 7 0M12 20h.01',
    tunnel: 'M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0M2 12h20M12 2Q3.5 12 12 22Q20.5 12 12 2Z',
    relay: 'M5 3h14a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2Zm0 11h14a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-3a2 2 0 0 1 2-2ZM7 6.5h1M7 17.5h1',
    qr: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h3v3h-3v4m7-7v4m-3 3h3M6.5 6.5h.01M17.5 6.5h.01M6.5 17.5h.01',
    phone: 'M8 2h8a3 3 0 0 1 3 3v14a3 3 0 0 1-3 3H8a3 3 0 0 1-3-3V5a3 3 0 0 1 3-3Zm3 16.5h2',
    shield: 'M12 2 3.5 5v6c0 5 3.8 8.8 8.5 11 4.7-2.2 8.5-6 8.5-11V5L12 2ZM8.5 11.5l2.3 2.4 4.8-5',
    advanced: 'M3 6h8m4 0h6M3 18h5m4 0h9M11 4h4v4h-4zM8 16h4v4H8z',
    history: 'M3 5v5h5M3.5 10a9 9 0 1 1 1 7M12 7.5V12l3.5 2.5',
    stop: 'M12 2v9M6 5.2a9 9 0 1 0 12 0',
  }
  const icon = (name, size = 17) => h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none',
    stroke: 'currentColor', strokeWidth: 1.75, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('path', { d: icons[name] }))
  const number = (name, value, set, max) => h('label', null, label(name),
    h('input', { type: 'number', value, min: 1, max, required: true, 'data-memory': 'mobile-' + name,
      onChange: e => set(e.target.value) }))
  const valid = (value, max) => Number.isInteger(+value) && +value >= 1 && +value <= max
  const button = (name, disabled, onClick, primary = false) => h('button', {
    type: 'button', 'data-memory': 'mobile-' + name, className: primary ? 'mb-solid' : undefined, disabled, onClick,
  }, name === 'stopAll' && icon('stop', 15), label(name))
  const errors = ['invalid_input', 'conflict', 'forbidden', 'lan_address', 'lan_port_busy', 'lan_certificate', 'lan_automatic', 'lan_reveal',
    'tunnel_unsupported',
    'tunnel_rate_limited', 'tunnel_denied', 'tunnel_service', 'tunnel_network',
    'tunnel_missing', 'tunnel_version', 'tunnel_failed', 'tunnel_timeout', 'tunnel_changed', 'tunnel_lost',
    'tunnel_exit', 'tunnel_cleanup', 'relay_config', 'relay_connect', 'relay_lost']
  function issue(code) {
    return code && h('p', { role: 'alert' }, label(errors.includes(code) ? code : 'unavailable'),
      ['tunnel_missing', 'tunnel_version'].includes(code) && h('a', {
        href: 'https://developers.cloudflare.com/tunnel/downloads/', target: '_blank', rel: 'noreferrer',
      }, ' ', label('install')))
  }
  function lifetime(entry) {
    if (!entry.expiresAt) return null
    const count = Math.max(0, Math.ceil((entry.expiresAt - Date.now()) / 60000))
    return h('span', { className: count <= 5 ? 'mb-mobile-ending' : undefined },
      label('remaining', { count, time: clock(entry.expiresAt) }))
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
      h('small', null, label('lanHelp'), ' ', label(manual ? 'manualHelp' : 'automaticHelp')),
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

  function Tunnel({ supported, locked, run }) {
    const [minutes, set] = useState(60)
    const [consent, confirm] = useState(false)
    if (!supported) return h('small', null, label('tunnel_unsupported'))
    return h(React.Fragment, null,
      h('div', { className: 'mb-fields' }, number('minutes', minutes, value => { set(value); confirm(false) }, 1440)),
      h('p', { className: 'mb-mobile-warning' }, label('disclosure', { count: valid(minutes, 1440) ? minutes : '—' })),
      h('label', { className: 'mb-mobile-check' },
        h('input', { type: 'checkbox', checked: consent, 'data-memory': 'mobile-consent',
          onChange: e => confirm(e.target.checked) }), label('consent')),
      button('startTunnel', locked || !consent || !valid(minutes, 1440), () => {
        confirm(false)
        run('mobile', { op: 'start', kind: 'tunnel', confirmed: true, minutes: +minutes })
      }, true))
  }

  function validRelay(url) {
    try {
      return Boolean(relayURL(url))
    } catch {
      return false
    }
  }

  function Relay({ locked, run, configuredUrl, trusted = [] }) {
    const [manual, setManual] = useState(false)
    const [address, setAddress] = useState('')
    const [token, setToken] = useState('')
    const [minutes, setMinutes] = useState(60)
    const [consent, confirm] = useState(false)
    const [trustedId, select] = useState('')
    const configured = !!configuredUrl && !manual
    const url = configured ? configuredUrl : address.trim()
    const change = update => value => { confirm(false); update(value) }
    const known = trusted.filter(device => device.url === url)
    const validUrl = validRelay(url) && (!trustedId || known.some(device => device.id === trustedId))
    const validToken = configured || (/^[a-f0-9]{64}$/.test(token) && !/^(.{1,32})\1+$/.test(token))
    const disabled = locked || !consent || !validUrl || !validToken || !valid(minutes, 1440)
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
        h('small', null, label('relayHelp')),
      h('div', { className: configured ? 'mb-fields' : 'mb-fields mb-mobile-relay' },
        !configured && h('label', null, label('relayUrl'),
          h('input', { type: 'text', value: address, autoComplete: 'off', spellCheck: false, dir: 'ltr',
            'data-memory': 'mobile-relayUrl', placeholder: 'wss://relay.example.org/v1/link',
            'aria-invalid': !!address && !validUrl, onChange: e => { select(''); change(setAddress)(e.target.value) } })),
        !configured && h('label', null, label('relayToken'),
          h('input', { type: 'password', value: token, autoComplete: 'off', spellCheck: false, dir: 'ltr',
            'data-memory': 'mobile-relayToken', 'aria-invalid': !!token && !validToken,
            onChange: e => change(setToken)(e.target.value) })),
        number('relayMinutes', minutes, change(setMinutes), 1440),
        (known.length > 0 || !!trustedId) && h('label', null, label('targetDevice'),
          h('select', { value: trustedId, 'data-memory': 'mobile-trustedId', disabled: locked,
            onChange: e => change(select)(e.target.value) },
            h('option', { value: '' }, label('pairNew')),
            trustedId && !validUrl && h('option', { disabled: true, value: trustedId }, label('expiredIdentity')),
            known.map(item => h('option', { key: item.id, value: item.id }, item.fingerprint))))),
      trustedId && h('small', null, label('trustedHelp')),
      h('p', { className: 'mb-mobile-warning' }, label(configured ? 'relayConfiguredWarning' : 'relayWarning')),
      h('label', { className: 'mb-mobile-check' },
        h('input', { type: 'checkbox', checked: consent, 'data-memory': 'mobile-relayConsent',
          onChange: e => confirm(e.target.checked) }), label('relayConsent')),
      button('startRelay', disabled, () => {
        if (disabled) return
        confirm(false)
        setToken('')
        return run('mobile', { op: 'start', kind: 'relay', url, minutes: +minutes, confirmed: true,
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

  function option(key, checked, disabled, change, title = label(key), help) {
    return h('label', { className: 'mb-mobile-check' },
      h('input', { type: 'checkbox', checked, disabled, 'data-memory': 'mobile-' + key,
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
    const [restricted, restrict] = useState(false)
    const [selected, update] = useState({})
    const [writes, grant] = useState({})
    const [remember, trust] = useState(false)
    const [shareStats, share] = useState(false)
    const [workspaces, shareProjects] = useState(false)
    const [shareSessions, setShareSessions] = useState(false)
    const [idle, limit] = useState(15)
    const { id, createdAt, expiresAt, approved } = pending
    const shareWorkspaces = workspaces || restricted
    const projects = Object.keys(selected)
    const sessions = Object.values(selected).flat()
    const canControl = !!binding?.control
    const local = kind !== 'relay'
    const sendCoBot = canControl && !restricted && !!writes.control
    const sendSession = canControl && shareSessions && !!writes.sendSession
    const cancelReply = canControl && !restricted && local && !!writes.cancelReply
    const cancelTask = canControl && !restricted && local && !!writes.cancelTask
    const fullAccess = (sendCoBot || sendSession) && !!writes.fullAccess
    const role = sendCoBot || sendSession || cancelReply || cancelTask ? 'control' : 'view'
    const scopes = { cobot: !restricted, sendCoBot, sendSession, cancelReply, cancelTask, fullAccess,
      ...(restricted && { projects, ...(shareSessions && { sessions }) }) }
    const invalid = locked || !/^\d{6}$/.test(code) || !valid(idle, 60) || expiresAt <= Date.now() ||
      (restricted && (!projects.length || projects.length > 256 || (shareSessions && (!sessions.length || sessions.length > 512))))
    const write = (name, checked, title, help) => option(name, checked, locked || !canControl,
      yes => grant({ ...writes, fullAccess: false, [name]: yes }), title, help)
    function sessionsChanged(yes) {
      grant({ ...writes, sendSession: false, fullAccess: false })
      setShareSessions(yes)
      update(Object.fromEntries(projects.map(key => [key, []])))
    }
    function changeScope(only) {
      if (restricted === only) return
      restrict(only)
      share(false)
      shareProjects(false)
      setShareSessions(false)
      update({})
      grant({})
    }
    return h('div', { className: 'mb-mobile-approval' },
      h('div', { className: 'mb-mobile-row' },
        h('strong', { className: 'mb-mobile-row' }, icon('phone', 19), label(approved ? 'approved' : 'pending')),
        h('span', { className: 'mb-mobile-pill', 'data-state': 'waiting', title: clock(createdAt) }, remaining(expiresAt))),
      h('small', null, label(kind), ' · ', label(identity?.id ? 'knownDevice' : 'newDevice'),
        identity && ' · ' + identity.fingerprint), issue(error?.code || (error && 'unavailable')),
      !approved && binding && h(React.Fragment, null,
        h('p', null, label('scope', { count: binding.workspaces,
          apps: binding.apps.map(id => ['feishu', 'github'].includes(id) ? t('connectors.' + id) : id).join(', ') || label('none') })),
        h('div', { className: 'mb-fields' },
          h('label', null, label('code'), h('input', { type: 'text', inputMode: 'numeric', autoComplete: 'off',
            maxLength: 6, value: code, 'data-memory': 'mobile-code', onChange: e => set(e.target.value) })),
          number('idle', idle, limit, 60)),
        identity && !identity.id && trustAvailable && option('remember', remember, locked, trust, label('remember'), label('rememberHelp')),
        h('div', { className: 'mb-mobile-modes mb-mobile-scope', role: 'group', 'aria-label': label('range') },
          ['globalScope', 'limitedScope'].map((key, i) => h('button', { key, type: 'button', disabled: locked,
            'data-memory': 'mobile-' + key, 'aria-pressed': restricted === !!i, onClick: () => changeScope(!!i) }, label(key)))),
        h('small', null, label(restricted ? 'limitedHelp' : 'permission')),
        !restricted && option('shareWorkspaces', shareWorkspaces, locked, yes => {
          shareProjects(yes)
          if (!yes) sessionsChanged(false)
        }),
        option('shareSessions', shareSessions, locked || !shareWorkspaces, sessionsChanged,
          label('shareSessions'), label(restricted ? 'chooseSessions' : !shareWorkspaces ? 'sessionsRequireWorkspaces' :
            sendSession ? 'sessionsControl' : 'sessionsView')),
        restricted && h(Choices, { kind, id, selected, update, disabled: locked, sessions: shareSessions }),
        restricted && h('small', null, label('selection', { projects: projects.length, sessions: sessions.length })),
        !restricted && option('shareStats', shareStats, locked, share),
        (!restricted || shareSessions) && h('div', { className: 'mb-mobile-rights' },
          h('b', null, label('operations')),
          !restricted && write('control', sendCoBot, label('sendCoBot')),
          shareSessions && write('sendSession', sendSession),
          !restricted && local && write('cancelReply', cancelReply),
          !restricted && local && write('cancelTask', cancelTask),
          (sendCoBot || sendSession) && write('fullAccess', fullAccess, label('fullAccess'), label('fullAccessHelp')),
          role === 'control' && h('p', { className: 'mb-mobile-warning' }, label('controlHelp')))),
      h('div', { className: 'mb-line' },
        button('deny', busy, () => run('mobile', { op: 'deny', kind, id })),
        !approved && button(role === 'control' ? 'approveControl' : 'approveView', invalid, () => {
          if (invalid) return
          return run('mobile', { op: 'approve', kind, id, role, code, idleMinutes: +idle,
            ...(remember && { remember: true }), ...(shareStats && { shareStats: true }),
            ...(shareWorkspaces && { shareWorkspaces: true }), ...(shareSessions && { shareSessions: true }),
            ...((restricted || role === 'control') && { scopes }) })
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
      if (!input.automatic) return run('mobile', input)
      return run(async () => {
        const next = await call('mobile', input)
        automatic.current = next.lan.instanceId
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
      if (selected && ready && !locked && !pending && !inviteUntil && !devices.length) invite(automatic.current)
      else automatic.current = undefined
    }, [entry.instanceId, state, busy, locked, pending, inviteUntil, devices.length, selected])
    // Keep each listener's lifecycle and current QR in its own mounted Entry.
    // Unmount the form when switching modes to discard consent and token fields.
    if (!selected) return null
    return h('section', { className: 'mb-mobile-entry', 'data-mobile': kind, 'aria-label': label(kind) },
      h('div', { className: 'mb-mobile-row mb-mobile-head' },
        h('h3', null, label(kind),
          h('span', { className: 'mb-mobile-pill', 'data-state': state }, label(state))),
        active(entry) && button('stop', busy || state === 'stopping', () => {
          set(undefined)
          return run('mobile', { op: 'stop', kind })
        })),
      issue(error?.code || (error && 'unavailable') || entry.error),
      entry.expiresAt && h('small', null, lifetime(entry)),
      origin && h('code', { className: 'mb-mobile-origin', dir: 'ltr' }, origin),
      !active(entry) && (kind === 'lan' ? h(Lan, { addresses: data.addresses, locked, start }) :
        relay ? h(Relay, { key: data.configuredRelayUrl, configuredUrl: data.configuredRelayUrl, trusted: data.trusted, locked, run }) :
          h(Tunnel, { supported: data.tunnelSupported, locked, run })),
      relay && ready && h('small', null, label('relayActive')),
      relay && ready && origin && h('small', null, label('relayBrowser', { url: origin })),
      relay && ready && !pending && !devices.length && entry.identity?.id &&
        h('p', { className: 'mb-mobile-warning' }, label('waitingDevice', { fingerprint: entry.identity.fingerprint })),
      canInvite && h('div', { className: 'mb-mobile-scan', 'data-qr': !!showing },
        showing ? h('img', { src: image.src, alt: label('qr'), draggable: false }) :
          h('span', { className: 'mb-mobile-tile' }, icon('qr', 22)),
        h('div', null,
          h('strong', null, label(showing ? 'scanTitle' : 'pairDevice')),
          relay ? h('small', null, label('relayScan')) :
            h('small', null, label(showing ? 'scan' : 'pairHelp')),
          inviteUntil && h('small', { className: 'mb-mobile-countdown' },
            !showing && label('replaceHelp') + ' · ', remaining(inviteUntil)),
          !relay && h('small', null, label('homeHelp')),
          showing && entry.certificate && h('small', null, label('trustedScan')),
          showing && button('replace', locked, () => invite()),
          showing && image.offer && h(PairingText, { key: image.until, text: image.offer, relay })),
        !showing && button(inviteUntil ? 'replace' : 'invite', locked, () => invite(), true)),
      ready && kind === 'lan' && entry.certificate && !pending &&
        h(Certificate, { certificate: entry.certificate, busy, run }))
  }

  function DeviceList({ devices }) {
    const { run, busy, error } = useAction('mobile')
    return h('section', { className: 'mb-mobile-devices' },
      h('h3', null, label('devices'), h('span', { className: 'mb-mobile-total' }, devices.length)),
      issue(error?.code || (error && 'unavailable')),
      devices.map(({ kind, device }) => {
        const { id, role, lastActive, expiresAt, idleMinutes, shareStats } = device
        return h('div', { className: 'mb-mobile-device mb-mobile-row', key: id },
          h('span', { className: 'mb-mobile-tile' }, icon('phone', 22)),
          h('div', null,
            h('div', { className: 'mb-mobile-tags' },
              h('strong', null, label('device'), ' ', id.slice(0, 8)),
              h('span', null, label(role)),
              device.scopes?.projects != null && h('span', null, label('selection', {
                projects: device.scopes.projects, sessions: device.scopes.sessions ?? 0 })),
              ...['sendCoBot', 'sendSession', 'cancelReply', 'cancelTask', 'fullAccess'].map(key => device.scopes?.[key] &&
                h('span', { key, className: key === 'fullAccess' ? 'mb-mobile-risk' : undefined }, label(key))),
              device.shareWorkspaces && h('span', null, label('workspacesTag')),
              device.shareSessions && h('span', { title: label(role === 'control' ? 'sessionsControl' : 'sessionsView') },
                label('sessionsTag')),
              shareStats && h('span', { title: label('statsShared') }, label('statsTag'))),
            h('small', null, label('mode.' + kind), ' · ',
              label('activity', { time: clock(lastActive), count: idleMinutes, until: clock(expiresAt) }))),
          button('revoke', busy, () => run('mobile', { op: 'revoke', kind, id })))
      }))
  }

  function TrustedList({ devices }) {
    const { run, busy, error } = useAction('mobile')
    const [confirm, setConfirm] = useState()
    return h('section', { className: 'mb-mobile-devices' },
      h('h3', null, label('trustedDevices'), h('span', { className: 'mb-mobile-total' }, devices.length)),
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
    const devices = available.flatMap(kind => data[kind].devices.map(device => ({ kind, device })))
    return h(React.Fragment, null,
      available.map(kind => data[kind].pending && h(Approval, { key: data[kind].pending.id, kind,
        pending: data[kind].pending, identity: data[kind].identity, trustAvailable: data.trustAvailable, binding: data.binding, ready: data[kind].state === 'ready' })),
      h('div', { className: 'mb-mobile-modes', role: 'group', 'aria-label': label('modes') },
        available.map(kind => {
          const entry = data[kind]
          const state = entry.pending ? 'waiting' : entry.state
          return h('button', {
            type: 'button', key: kind, 'data-memory': 'mobile-mode-' + kind, 'aria-pressed': selected === kind,
            title: label(kind) + ' · ' + label(entry.pending ? 'pending' : entry.state), onClick: () => select(kind),
          }, icon(kind, 18), label('mode.' + kind),
          state !== 'off' && h('span', { className: 'mb-mobile-dot', 'data-state': state },
            h('span', null, label(entry.pending ? 'pending' : entry.state))))
        })),
      available.map(kind => h(Entry, { key: kind, kind, data, selected: kind === selected })),
      devices.length > 0 && h(DeviceList, { devices }),
      data.trusted?.length > 0 && h(TrustedList, { devices: data.trusted }))
  }

  function Settings({ mode } = {}) {
    const { data, error } = useView('mobile', { op: 'status' }, 1000)
    // Keep emergency stop independent from pending entry actions.
    const action = useAction('mobile')
    const opened = data && kinds.some(kind => active(data[kind]))
    return h('div', { className: 'mb-mobile' },
      (error || action.error) && issue(error?.code || action.error?.code || 'unavailable'),
      data && !data.binding && h('p', { className: 'mb-pref-notice' }, label('initialize')),
      data && h(Connections, { data, mode }),
      (opened || error) && h('div', { className: 'mb-mobile-row mb-mobile-stop' },
        h('small', null, label('stopHelp')), button('stopAll', action.busy, () => action.run('mobile', { op: 'stopAll' }))),
      data && h(History, { rows: data.audit, failed: data.auditFailed }))
  }

  let navigate
  function subscribe(fn) {
    navigate = fn
    return () => { if (navigate === fn) navigate = undefined }
  }
  function Sidebar({ wide }) {
    const { data } = useView('mobile', { op: 'status', compact: true }, 5000)
    const request = data && kinds.map(kind => data[kind]?.pending).find(p => p && !p.approved)
    const visit = () => navigate ? navigate() : openHub('assistant', { tab: 'mobile' })
    useEffect(() => {
      if (!request || typeof window === 'undefined' || !('dshDesktop' in window)) return
      // Never prompt for OS notification permission or expose the code on a lock screen.
      try {
        if (window.Notification?.permission !== 'granted') return
        const note = new window.Notification(t('cobotTitle'), { body: label('deviceNotice'),
          tag: 'cobot-device', silent: false })
        note.onclick = () => { note.close(); window.focus(); visit() }
        return () => { note.onclick = null; note.close() }
      } catch { /* Keep the accessible sidebar indicator even if notifications are unavailable. */ }
    }, [request?.id])
    if (!data) return null
    const open = kinds.filter(kind => active(data[kind]))
    if (!open.length) return null
    const count = open.reduce((n, kind) => n + data[kind].devices.length, 0)
    const title = open.map(kind => label(kind) + ' · ' + label(data[kind].state)).join(' / ')
    const expiring = open.map(kind => data[kind]).filter(entry => entry.state === 'ready' && entry.expiresAt)
      .sort((a, b) => a.expiresAt - b.expiresAt)[0]
    const pending = Boolean(request)
    return h('button', { type: 'button', className: 'mb-mobile-link', 'data-pending': pending, title,
      'aria-live': 'polite', 'aria-label': pending ? label('deviceNotice') : title, onClick: visit },
      h('svg', { width: 17, height: 17, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, 'aria-hidden': true }, h('rect', { x: 5, y: 2, width: 14, height: 20, rx: 3 }),
      h('path', { d: 'M10 18h4' })),
      wide && h('span', null, pending ? label('pending') : label('connected', { count }),
        h('small', null, expiring ? lifetime(expiring) : title)))
  }
  return { Settings, Sidebar, subscribe }
}
