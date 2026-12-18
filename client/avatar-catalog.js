// The renderer only requests a catalog and then a specific ZIP on user action.
// No catalog URLs, metadata or credentials cross the avatar import RPC.
export function createCatalog({ React, h, t, useAction, Problem, importFile }) {
  function check(ok) {
    if (!ok) throw { code: 'catalog' }
  }

  function address(input, base) {
    check(typeof input === 'string' && input.length <= 2048 && input.trim())
    const url = new URL(input, base)
    check(url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash)
    check(!base || url.origin === base.origin)
    return url
  }

  async function read(url, limit, signal) {
    const response = await fetch(url, {
      mode: 'cors', credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer', cache: 'no-store', signal,
    })
    check(response.ok && !response.redirected && Number(response.headers.get('content-length')) <= limit)
    // Content-Length can be absent or describe a compressed representation.
    const bytes = new Uint8Array(limit)
    const reader = response.body.getReader()
    let offset = 0
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return bytes.subarray(0, offset)
      check(offset + value.length <= limit)
      bytes.set(value, offset)
      offset += value.length
    }
  }

  async function load(input, signal) {
    const url = address(input)
    const bytes = await read(url, 65536, signal)
    const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes))
    check(data.schemaVersion === 1 && Array.isArray(data.items) && data.items.length <= 32)
    const ids = new Set()
    return data.items.map(({ id, name, author, license, url: file, sha256 }) => {
      check(typeof id === 'string' && /^[a-z0-9][a-z0-9-]{0,47}$/u.test(id) && id !== 'logo' && !ids.has(id))
      ids.add(id)
      check(typeof sha256 === 'string' && /^[a-f0-9]{64}$/iu.test(sha256))
      for (const text of [name.en, name.zh, author, license])
        check(typeof text === 'string' && text.trim() && text.length <= 128 && !/[\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(text))
      return { id, name, author, license, url: address(file, url), sha256: sha256.toLowerCase() }
    })
  }

  async function download(entry, signal) {
    const bytes = await read(entry.url, 2 * 1024 * 1024 + 16384, signal)
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
    check(Array.from(digest, value => value.toString(16).padStart(2, '0')).join('') === entry.sha256)
    return new Blob([bytes], { type: 'application/zip' })
  }

  return function Catalog({ items, disabled, updated, active = true }) {
    const [source, setSource] = React.useState('')
    const [entries, show] = React.useState()
    const [notice, inform] = React.useState()
    const pending = React.useRef()
    const { run, busy, error } = useAction()
    React.useEffect(() => {
      if (!active) pending.current?.abort('hidden')
    }, [active])
    React.useEffect(() => () => pending.current?.abort(), [])
    const locked = !active || busy || disabled
    function request(entry, update) {
      if (locked) return
      void run(async () => {
        inform(null)
        if (!entry) show(undefined)
        const controller = new AbortController()
        pending.current = controller
        const timeout = setTimeout(() => controller.abort(), 20000)
        try {
          let result
          try {
            result = await (entry ? download(entry, controller.signal) : load(source, controller.signal))
            controller.signal.throwIfAborted()
          } catch {
            if (controller.signal.reason === 'hidden') return
            throw { code: 'catalog' }
          } finally {
            clearTimeout(timeout)
          }
          if (!entry) return show(result)
          await importFile({ file: result, expectedId: entry.id, update }, controller.signal)
          updated()
          inform(entry.id)
        } finally {
          controller.abort()
          pending.current = undefined
        }
      })
    }

    function row(entry) {
      const local = items.find(item => item.id === entry.id)
      const status = !local ? 'install' : !local.local ? 'bundled' :
        local.sha256 === entry.sha256 ? 'installed' : 'update'
      return h('li', { key: entry.id },
        h('div', null, h('strong', null, entry.name[t('language')] || entry.name.en),
          h('small', null, entry.author, ' · ', entry.license),
          h('small', { title: entry.sha256 }, entry.id, ' · SHA-256 ', entry.sha256.slice(0, 12))),
        h('button', { type: 'button', disabled: locked || status === 'installed' || status === 'bundled',
          'data-memory': 'catalog-' + entry.id, onClick: () => request(entry, local?.id) }, t('catalog.' + status)))
    }

    return h('details', { className: 'mb-catalog', 'aria-busy': busy },
      h('summary', null, t('catalog.title')), h('small', null, t('catalog.hint')),
      h('div', { className: 'mb-catalog-source' },
        h('input', { type: 'url', value: source, disabled: locked, autoComplete: 'off', spellCheck: false,
          placeholder: t('catalog.url'), 'aria-label': t('catalog.url'), maxLength: 2048,
          onChange(event) { show(undefined); inform(null); setSource(event.target.value) } }),
        h('button', { type: 'button', disabled: locked || !source.trim(), 'data-memory': 'catalog-load',
          onClick: () => request() }, t(busy ? 'loading' : 'catalog.load'))),
      error?.code === 'catalog' ? h('small', { role: 'alert' }, t('catalog.failed')) : h(Problem, { error }),
      notice && h('small', { role: 'status' }, t('avatarImported'), ' ', notice),
      entries && (entries.length ? h('ul', null, entries.map(row)) : h('small', null, t('catalog.empty'))))
  }
}
