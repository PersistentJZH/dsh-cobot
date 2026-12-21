// This module is only mounted in Desktop. Admission is independently checked
// on the server for every call, including status and emergency shutdown.
export function createMobile({ h, React, t, date, call, useView, useAction, openHub }) {
  const { useState, useEffect } = React
  const label = (key, args) => t('mobile.' + key, args)
  const kinds = ['lan', 'tunnel']
  const clock = at => new Date(at).toLocaleTimeString(t('language'))
  const remaining = at => label('seconds', { count: Math.max(0, Math.ceil((at - Date.now()) / 1000)) })
  const active = entry => !['off', 'error'].includes(entry.state) || entry.error === 'tunnel_cleanup'
  const number = (name, value, set, max) => h('label', null, label(name),
    h('input', { type: 'number', value, min: 1, max, required: true, 'data-memory': 'mobile-' + name,
      onChange: e => set(e.target.value) }))
  const valid = (value, max) => Number.isInteger(+value) && +value >= 1 && +value <= max
  const button = (name, disabled, onClick, primary = false) => h('button', {
    type: 'button', 'data-memory': 'mobile-' + name, className: primary ? 'mb-solid' : undefined, disabled, onClick,
  }, label(name))
  const errors = ['invalid_input', 'conflict', 'forbidden', 'lan_address', 'lan_certificate', 'lan_automatic', 'lan_reveal',
    'tunnel_unsupported',
    'tunnel_rate_limited', 'tunnel_denied', 'tunnel_service', 'tunnel_network',
    'tunnel_missing', 'tunnel_version', 'tunnel_failed', 'tunnel_timeout', 'tunnel_changed', 'tunnel_lost',
    'tunnel_exit', 'tunnel_cleanup']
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
      available ? h('p', null, label('listen', { address })) : issue('lan_address'),
      h('small', null, label('lanHelp'), ' ', label(manual ? 'manualHelp' : 'automaticHelp')),
      h('details', { className: 'mb-mobile-advanced' },
        h('summary', null, label('advanced')),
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
      h('summary', null, label('firstConnection')),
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

  function Approval({ kind, pending, binding, locked, busy, run }) {
    const [code, set] = useState('')
    const [control, choose] = useState(false)
    const [idle, limit] = useState(15)
    const { id, createdAt, expiresAt, approved } = pending
    const role = control && binding?.control ? 'control' : 'view'
    const invalid = locked || !/^\d{6}$/.test(code) || !valid(idle, 60) || expiresAt <= Date.now()
    return h('div', { className: 'mb-mobile-approval' },
      h('strong', null, label(approved ? 'approved' : 'pending'), ' · ', label(kind)),
      h('small', null, clock(createdAt), ' · ', remaining(expiresAt)),
      !approved && binding && h(React.Fragment, null,
        h('p', null, label('scope', { count: binding.workspaces,
          apps: binding.apps.map(id => ['feishu', 'github'].includes(id) ? t('connectors.' + id) : id).join(', ') || label('none') })),
        h('div', { className: 'mb-fields' },
          h('label', null, label('code'), h('input', { type: 'text', inputMode: 'numeric', autoComplete: 'off',
            maxLength: 6, value: code, 'data-memory': 'mobile-code', onChange: e => set(e.target.value) })),
          number('idle', idle, limit, 60)),
        h('small', null, label('permission')),
        h('label', { className: 'mb-mobile-check' },
          h('input', { type: 'checkbox', checked: role === 'control', disabled: locked || !binding.control,
            'data-memory': 'mobile-control', onChange: e => choose(e.target.checked) }), label('allowControl')),
        role === 'control' && h('p', { className: 'mb-mobile-warning' }, label('controlHelp'))),
      h('div', { className: 'mb-line' },
        button('deny', busy, () => run('mobile', { op: 'deny', kind, id })),
        !approved && button(role === 'control' ? 'approveControl' : 'approveView', invalid,
          () => run('mobile', { op: 'approve', kind, id, role, code, idleMinutes: +idle }), true)))
  }

  function Entry({ kind, data }) {
    const { run, busy, error } = useAction('mobile')
    const [image, set] = useState()
    const automatic = React.useRef()
    const entry = data[kind]
    const { state, origin, pending, devices, inviteUntil } = entry
    const ready = state === 'ready'
    const locked = busy || !data.binding
    const showing = image && image.until === inviteUntil && inviteUntil > Date.now()
    // A QR code is returned once. Discard it as soon as the server reports
    // consumption, expiration or a different invitation.
    useEffect(() => {
      if (!ready || !inviteUntil || (image && inviteUntil !== image.until)) set(undefined)
    }, [ready, inviteUntil])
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
      return run(async () => {
        const next = await call('mobile', { op: 'invite', kind, ...(ifEmpty && { ifEmpty }) })
        set({ src: next.qr, until: next[kind].inviteUntil })
      })
    }
    // Only the mounted panel that started this listener may issue its first
    // code. The server checks the same instance and empty window atomically.
    useEffect(() => {
      if (!automatic.current || automatic.current !== entry.instanceId || state === 'starting' || busy) return
      if (ready && !locked && !pending && !inviteUntil && !devices.length) invite(automatic.current)
      else automatic.current = undefined
    }, [entry.instanceId, state, busy, locked, pending, inviteUntil, devices.length])
    return h('section', { className: 'mb-pref-group mb-mobile-entry', 'data-mobile': kind },
      h('div', { className: 'mb-line' },
        h('h3', null, label(kind), h('small', { 'data-state': state }, label(state))),
        active(entry) && button('stop', busy || state === 'stopping', () => run('mobile', { op: 'stop', kind }))),
      issue(error?.code || (error && 'unavailable') || entry.error),
      entry.expiresAt && h('p', null, lifetime(entry)),
      origin && h('small', null, origin),
      !active(entry) && (kind === 'lan' ? h(Lan, { addresses: data.addresses, locked, start }) :
        h(Tunnel, { supported: data.tunnelSupported, locked, run })),
      ready && kind === 'lan' && entry.certificate && !pending &&
        h(Certificate, { certificate: entry.certificate, busy, run }),
      pending && h(Approval, { key: pending.id, pending, binding: data.binding, kind, busy, run, locked: locked || !ready }),
      ready && !pending && devices.length < 3 && h('div', { className: 'mb-mobile-scan' },
        showing && h('img', { src: image.src, alt: label('qr'), draggable: false }),
        h('div', null,
          inviteUntil && h('small', null, label(showing ? 'scan' : 'replaceHelp'), ' · ', remaining(inviteUntil)),
          entry.certificate && h('small', null, label('trustedScan')),
          button(inviteUntil ? 'replace' : 'invite', locked, () => invite(), !inviteUntil))),
      devices.map(({ id, role, lastActive, expiresAt, idleMinutes }) => h('div', {
        className: 'mb-line mb-mobile-device', key: id,
      }, h('span', null, label('device'), ' ', id.slice(0, 8), ' · ', label(role),
        h('small', null, label('activity', { time: clock(lastActive), count: idleMinutes, until: clock(expiresAt) }))),
      button('revoke', busy, () => run('mobile', { op: 'revoke', kind, id })))))
  }

  function Settings() {
    const { data, error } = useView('mobile', { op: 'status' }, 1000)
    // Keep emergency stop independent from pending entry actions.
    const action = useAction('mobile')
    const opened = data && kinds.some(kind => active(data[kind]))
    return h('div', { className: 'mb-mobile' },
      (opened || error) && h('div', { className: 'mb-line' },
        h('small', null, label('stopHelp')), button('stopAll', action.busy, () => action.run('mobile', { op: 'stopAll' }))),
      (error || action.error) && issue(error?.code || action.error?.code || 'unavailable'),
      data && !data.binding && h('p', { className: 'mb-pref-notice' }, label('initialize')),
      data && kinds.map(kind => h(Entry, { key: kind, kind, data })),
      data && data.audit.length > 0 && h('details', { className: 'mb-mobile-log' },
        h('summary', null, label('audit')),
        data.audit.map(row => h('small', { key: row.id },
          date(row.at), ' · ', label(row.kind), ' · ', row.action, ' · ', label(row.allowed ? 'allowed' : 'denied'),
          row.code && ' · ' + row.code, ' · ', row.ms, ' ms · ', row.id))))
  }

  let navigate
  function subscribe(fn) {
    navigate = fn
    return () => { if (navigate === fn) navigate = undefined }
  }
  function Sidebar({ wide }) {
    const { data } = useView('mobile', { op: 'status', compact: true }, 5000)
    if (!data) return null
    const open = kinds.filter(kind => active(data[kind]))
    if (!open.length) return null
    const count = open.reduce((n, kind) => n + data[kind].devices.length, 0)
    const title = open.map(kind => label(kind) + ' · ' + label(data[kind].state)).join(' / ')
    const pending = open.some(kind => data[kind].pending && !data[kind].pending.approved)
    return h('button', { type: 'button', className: 'mb-mobile-link', title, 'aria-label': title,
      onClick: () => navigate ? navigate() : openHub('assistant', { tab: 'mobile' }) },
      h('svg', { width: 17, height: 17, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
        strokeWidth: 1.7, 'aria-hidden': true }, h('rect', { x: 5, y: 2, width: 14, height: 20, rx: 3 }),
      h('path', { d: 'M10 18h4' })),
      wide && h('span', null, pending ? label('pending') : label('connected', { count }),
        h('small', null, data.tunnel.state === 'ready' ? lifetime(data.tunnel) : title)))
  }
  return { Settings, Sidebar, subscribe }
}
