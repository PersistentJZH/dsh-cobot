import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { createCatalog } from '../client/avatar-catalog.js'
import { zipAvatar } from '../skills/cobot-avatar-creator/scripts/pack.mjs'
import { tempDirectory } from './temp-directory.ts'

const source = 'https://community.example/pets/index.json'
const zip = Buffer.from('mock ZIP transport')
const entry = { id: 'square', name: { en: 'Square', zh: '方块' }, author: 'Test', license: 'MIT',
  url: 'square.zip', sha256: createHash('sha256').update(zip).digest('hex') }
const list = (...items) => JSON.stringify({ schemaVersion: 1, items })
const cli = fileURLToPath(new URL('../skills/cobot-avatar-creator/scripts/catalog.mjs', import.meta.url))
function buildCatalog(folder, ...packs) {
  execFileSync(process.execPath, [cli, 'catalog.json', ...packs], { cwd: folder, stdio: 'pipe' })
  return readFileSync(join(folder, 'catalog.json'), 'utf8')
}
function exampleZip(id) {
  const still = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAAKUlEQVR4nO3BAQ0AAAzDoPo3/etYAlRdAAAAAAAAAAAAAAAAAAAAwLIHP8QBADhnLVcAAAAASUVORK5CYII=', 'base64')
  const art = { idle: 'idle.png' }
  const manifest = { schemaVersion: 1, id, name: entry.name, author: entry.author, license: entry.license,
    portrait: art, pet: art, source: 'private draft' }
  return zipAvatar(new Map([['avatar.json', Buffer.from(JSON.stringify(manifest))], ['idle.png', still]]))
}

// Exercise the same component and action hooks that ship in the offline bundle.
// Every request gets a synthetic response. No browser or network is needed.
function panel(t) {
  const state = [], nodes = [], calls = [], imports = []
  let index, pending, error, close, updates = 0
  const ref = {}
  const React = {
    useRef: () => ref,
    useEffect(effect) { close = effect() },
    useState(initial) {
      const i = index++
      if (!(i in state)) state[i] = initial
      return [state[i], next => { state[i] = next }]
    },
  }
  const options = { catalog: list(entry), zip, items: [] }
  t.mock.method(globalThis, 'fetch', async (url, config) => {
    calls.push({ url: String(url), config })
    const body = url.pathname.endsWith('.zip') ? options.zip : options.catalog
    return new Response(body, options.response)
  })
  const Catalog = createCatalog({
    React, t: key => key === 'language' ? 'en' : key,
    h(tag, props, ...children) { nodes.push({ tag, ...props, children }) },
    useAction: () => ({
      error,
      run(action) {
        error = undefined
        pending = action().catch(e => { error = e.code })
      },
    }),
    importFile: async payload => { imports.push(payload) },
  })
  function render() {
    index = nodes.length = 0
    Catalog({ items: options.items, disabled: options.disabled, active: options.active, updated: () => updates++ })
    return nodes
  }
  const button = id => render().find(node => node['data-memory'] === 'catalog-' + id)
  return {
    options, calls, imports, button, render,
    get updates() { return updates },
    close() { close() },
    type(value) { render().find(node => node.tag === 'input').onChange({ target: { value } }) },
    async click(id) {
      const item = button(id)
      assert.equal(item.disabled, false)
      item.onClick()
      await pending
      return error
    },
  }
}

test('catalog reads and ZIP imports each need a user action, request no credentials and clear stale results', async t => {
  const ui = panel(t)
  ui.type(source)
  assert.equal(ui.calls.length, 0)
  assert.equal(await ui.click('load'), undefined)
  assert.equal(ui.calls.length, 1)
  assert.equal(ui.imports.length, 0)
  assert.equal(ui.button('square').children[0], 'catalog.install')
  assert.ok(!ui.render().some(node => ['img', 'iframe', 'script', 'a'].includes(node.tag)))
  assert.equal(await ui.click('square'), undefined)
  assert.equal(ui.updates, 1)
  assert.equal(ui.imports[0].expectedId, entry.id)
  assert.equal(ui.imports[0].update, undefined)
  assert.deepEqual(Buffer.from(await ui.imports[0].file.arrayBuffer()), zip)
  assert.deepEqual(ui.calls.map(c => c.url), [source, 'https://community.example/pets/square.zip'])
  for (const { config } of ui.calls) {
    assert.equal(config.credentials, 'omit')
    assert.equal(config.referrerPolicy, 'no-referrer')
    assert.equal(config.redirect, 'error')
    assert.equal(config.mode, 'cors')
    assert.equal(config.cache, 'no-store')
  }
  ui.options.items = [{ id: entry.id, local: true, sha256: entry.sha256 }]
  assert.equal(ui.button('square').disabled, true)
  ui.options.items = [{ id: entry.id, local: false }]
  assert.equal(ui.button('square').disabled, true)
  ui.options.items = [{ id: entry.id, local: true }]
  assert.equal(ui.button('square').children[0], 'catalog.update')
  assert.equal(await ui.click('square'), undefined)
  assert.equal(ui.imports[1].update, entry.id)
  ui.type(source + '2')
  assert.equal(ui.button('square'), undefined)
  ui.options.disabled = true
  assert.equal(ui.button('load').disabled, true)
})

test('catalog rejects untrusted URLs, malformed and oversized responses before any install', async t => {
  const ui = panel(t)
  for (const value of ['file:///local', 'http://community.example', 'https://name:secret@example.org',
    source + '?token=secret', source + '#fragment', 'javascript:alert(1)']) {
    ui.type(value)
    assert.equal(await ui.click('load'), 'catalog')
  }
  assert.equal(ui.calls.length, 0)
  ui.type(source)
  for (const body of ['{', list(entry, entry), JSON.stringify({ schemaVersion: 2, items: [] }),
    list(...Array.from({ length: 33 }, (_, i) => ({ ...entry, id: 'id-' + i }))),
    list({ ...entry, author: 'a\u202eb' }), list({ ...entry, id: '../out' }), list({ ...entry, sha256: 'wrong' }),
    list({ ...entry, url: '//example.org/x' }), list({ ...entry, url: 'https://user@community.example/x' }),
    list({ ...entry, url: 'data:application/zip;base64,AAAA' }), list(entry) + ' '.repeat(65536)]) {
    ui.options.catalog = body
    assert.equal(await ui.click('load'), 'catalog')
    assert.equal(ui.button('square'), undefined)
  }
  ui.options.catalog = list(entry)
  ui.options.response = { headers: { 'content-length': '65537' } }
  assert.equal(await ui.click('load'), 'catalog')
  assert.equal(ui.imports.length, 0)
})

test('a changed ZIP, excessive stream or unmounted panel never invokes the importer', async t => {
  const ui = panel(t)
  ui.type(source)
  assert.equal(await ui.click('load'), undefined)
  for (const bytes of [Buffer.from('edited'), Buffer.alloc(2 * 1024 * 1024 + 16385)]) {
    ui.options.zip = bytes
    assert.equal(await ui.click('square'), 'catalog')
  }
  ui.options.zip = zip
  const result = ui.click('square')
  ui.close()
  assert.equal(await result, 'catalog')
  assert.equal(ui.imports.length, 0)
  assert.equal(ui.updates, 0)
})

test('switching tabs aborts the catalog request quietly and keeps the typed address', async t => {
  const ui = panel(t)
  ui.type(source)
  const result = ui.click('load')
  ui.options.active = false
  assert.equal(ui.button('load').disabled, true)
  assert.equal(ui.calls[0].config.signal.aborted, true)
  assert.equal(await result, undefined)
  ui.options.active = true
  assert.equal(ui.render().find(node => node.tag === 'input').value, source)
  assert.equal(ui.button('square'), undefined)
  assert.equal(ui.calls.length, 1)
  assert.equal(await ui.click('load'), undefined)
  assert.equal(ui.button('square').disabled, false)
})

test('catalog CLI validates local ZIPs, preserves explicit order and round-trips through the renderer', async t => {
  const root = tempDirectory('catalog-')
  const archive = exampleZip('square')
  writeFileSync(join(root, 'square #1.zip'), archive)
  writeFileSync(join(root, 'other.zip'), exampleZip('other'))
  writeFileSync(join(root, 'draft.zip'), exampleZip('draft'))
  const text = buildCatalog(root, 'square #1.zip', 'other.zip')
  const data = JSON.parse(text)
  assert.equal(data.schemaVersion, 1)
  assert.deepEqual(data.items.map(item => item.id), ['square', 'other'])
  assert.deepEqual(data.items[0], { ...entry, url: 'square%20%231.zip',
    sha256: createHash('sha256').update(archive).digest('hex') })
  assert.doesNotMatch(text, /private draft|file:\/\//)
  assert.throws(() => buildCatalog(root, 'other.zip'), /EEXIST/)
  assert.equal(readFileSync(join(root, 'catalog.json'), 'utf8'), text)
  const ui = panel(t)
  ui.type(source)
  ui.options.catalog = text
  ui.options.zip = archive
  assert.equal(await ui.click('load'), undefined)
  assert.equal(await ui.click('square'), undefined)
  assert.equal(ui.calls[1].url, 'https://community.example/pets/square%20%231.zip')
  assert.deepEqual(Buffer.from(await ui.imports[0].file.arrayBuffer()), archive)
})

test('catalog CLI rejects invalid sets without leaving partial output', () => {
  const root = tempDirectory('catalog-fail-')
  writeFileSync(join(root, 'one.zip'), exampleZip('one'))
  writeFileSync(join(root, 'duplicate.zip'), exampleZip('one'))
  writeFileSync(join(root, 'bad.zip'), 'not a ZIP')
  assert.throws(() => buildCatalog(root), /Usage/)
  assert.throws(() => buildCatalog(root, ...Array(33).fill('one.zip')), /Usage/)
  assert.throws(() => buildCatalog(root, 'one.zip', 'duplicate.zip'), /Duplicate avatar ID/)
  assert.throws(() => buildCatalog(root, 'one.zip', 'bad.zip'), /Invalid avatar ZIP/)
  assert.throws(() => buildCatalog(root, '../other.zip'), /beside/)
  if (process.platform !== 'win32') {
    symlinkSync(join(root, 'one.zip'), join(root, 'linked.zip'))
    assert.throws(() => buildCatalog(root, 'linked.zip'), /regular/)
  }
  assert.ok(!existsSync(join(root, 'catalog.json')))
})
