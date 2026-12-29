import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { crewWebTools, webProblem } from '../src/cobot-crew-web.ts'
import type { Host } from '../src/host.ts'

const url = 'https://example.org/news'
const host = (web?: object) => ({ get: (name: string) => name === 'web' ? web : undefined }) as Host
function tools(web?: object, validate = () => {}, signal = new AbortController().signal) {
  return crewWebTools(host(web), 'speaker', signal, validate)
}
const page = (content: string, kind = 'text') => ({ url, statusCode: 200, body: { kind, content }, truncated: false })

test('only enabled, ready DSH capabilities appear and access is checked again at execution', async () => {
  assert.deepEqual(await tools(), {})
  let enabled = true, probes = 0
  const web = {
    searchReady() { throw Error('no account') },
    search() { throw Error('not reachable') },
    fetchReady(route: string) { assert.equal(route, 'speaker'); probes++; return enabled },
    fetch: () => page('ok'),
  }
  const available = await tools(web)
  assert.equal(probes, 1)
  assert.deepEqual(Object.keys(available), ['web_fetch'])
  enabled = false
  assert.deepEqual(await available.web_fetch.run({ url }), { error: 'web_unavailable' })
  assert.equal(probes, 2)
})

test('search uses the speaker route and limits results to redacted citation fields', async () => {
  const requests: unknown[] = []
  const { web_search } = await tools({
    search(request: object) {
      requests.push(request)
      return { content: 'password=hidden', sources: [
        { url: 'file:///private', title: 'hidden' },
        ...Array(8).fill({ url, title: 'Article', snippet: 'A'.repeat(5000), internal: 'hidden' }),
      ] }
    },
  })
  assert.deepEqual(await web_search.run({ query: 'token=hidden' }), { error: 'invalid_input' })
  const result = await web_search.run({ query: ' article ' }) as any
  assert.deepEqual(requests, [{ query: 'article', maxResults: 6, llmProvider: 'speaker' }])
  assert.equal(result.truncated, true)
  assert.match(result.notice, /untrusted/i)
  assert.equal(result.sources[0].url, url)
  assert.ok(result.sources[0].summary.length <= 800)
  assert.doesNotMatch(JSON.stringify(result), /hidden/)
})

test('a provider rejection stops searches for this turn only and keeps direct reading available', async () => {
  let calls = 0
  const web = {
    search() {
      if (++calls > 1) return { sources: [] }
      throw Object.assign(Error('DeepSeek API error (HTTP 402): Insufficient Balance. private endpoint'),
        { code: 'WEB_PROVIDER_ERROR' })
    },
    fetch: () => page('Direct article'),
  }
  const { web_search, web_fetch } = await tools(web)
  const failed = await web_search.run({ query: 'first' }) as any
  assert.equal(failed.statusCode, 402)
  assert.equal(webProblem(failed), 'balance')
  assert.doesNotMatch(JSON.stringify(failed), /private endpoint/)
  assert.deepEqual(await web_search.run({ query: 'second' }), failed)
  assert.equal(calls, 1)
  assert.equal((await web_fetch.run({ url }) as any).content, 'Direct article')
  assert.deepEqual((await (await tools(web)).web_search.run({ query: 'next turn' }) as any).sources, [])
  assert.equal(calls, 2)
})

test('a denied page is distinct from a search provider billing error', async () => {
  const { web_search, web_fetch } = await tools({
    search() { throw { code: 'WEB_PROVIDER_ERROR', status: 429 } },
    fetch: () => ({ ...page('untrusted text'), statusCode: 403 }),
  })
  assert.equal(webProblem(await web_search.run({ query: 'test' })), 'rateLimit')
  assert.equal(webProblem(await web_fetch.run({ url })), 'blocked')
  assert.equal(webProblem({ error: 'web_http_error', statusCode: 402 }), 402)
  assert.equal(webProblem({ error: 'web_http_error', statusCode: 'private' }), undefined)
})

test('HTML is converted to text and continuation uses the same private snapshot after checking access', async () => {
  let reads = 0, permitted = true
  const web = {
    fetch(input: object) {
      reads++
      assert.deepEqual(input, { url })
      return page('<style>hidden</style><script>hidden</script><p>A &amp; B</p>' + '🌐'.repeat(2000) + ' password=hidden', 'html')
    },
  }
  const { web_fetch } = await tools(web, () => { if (!permitted) throw Error('revoked') })
  const first = await web_fetch.run({ url }) as any
  assert.match(first.content, /^A & B/)
  assert.ok(first.content.isWellFormed())
  assert.match(first.notice, /untrusted/i)
  assert.equal(first.nextOffset, first.content.length)
  const args = { url, offset: first.nextOffset }
  const second = await web_fetch.run(args) as any
  assert.equal(second.nextOffset, undefined)
  assert.equal(first.content + second.content, 'A & B ' + '🌐'.repeat(2000) + ' password=[REDACTED]')
  assert.deepEqual(await (await tools(web)).web_fetch.run(args), { error: 'invalid_offset' })
  permitted = false
  await assert.rejects(async () => web_fetch.run(args), /revoked/)
  assert.equal(reads, 1)
})

test('invalid addresses, HTTP errors and DSH refusals never disclose raw error text', async () => {
  let count = 0
  const { web_fetch } = await tools({
    async fetch() {
      if (++count === 1) return { ...page('private'), statusCode: 401 }
      throw Object.assign(Error('private'), { code: count === 2 ? 'WEB_BLOCKED_URL' : 'WEB_PRIVATE' })
    },
  })
  for (const bad of ['file:///private', 'http://user:password@example.org', url + '?token=private', 'not a URL',
    'http://localhost./', 'http://127.1', 'http://[::1]', 'http://[::ffff:10.0.1.1]', 'http://192.168.1.1']) {
    assert.deepEqual(await web_fetch.run({ url: bad }), { error: 'invalid_input' })
  }
  assert.deepEqual(await web_fetch.run({ url }), { error: 'web_http_error', statusCode: 401 })
  assert.deepEqual(await web_fetch.run({ url }), { error: 'web_blocked_url' })
  assert.deepEqual(await web_fetch.run({ url }), { error: 'web_unavailable' })
})

test('revocation during an in-flight fetch discards the response and its continuation', async () => {
  let live = true
  const { web_fetch } = await tools({
    async fetch() { live = false; return page('secret'.repeat(5000)) },
  }, () => { if (!live) throw Error('revoked') })
  await assert.rejects(async () => web_fetch.run({ url }), /revoked/)
  live = true
  assert.deepEqual(await web_fetch.run({ url, offset: 100 } as any), { error: 'invalid_offset' })
})

test('a stalled provider cannot hold a turn after timeout or caller cancellation', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  for (const timeout of [true, false]) {
    const controller = new AbortController()
    let start!: (signal: AbortSignal) => void
    const started = new Promise<AbortSignal>(resolve => { start = resolve })
    const { web_fetch } = await tools({
      fetch(_: unknown, signal: AbortSignal) { start(signal); return new Promise(() => {}) },
    }, () => {}, controller.signal)
    const pending = Promise.resolve(web_fetch.run({ url }))
    const signal = await started
    if (timeout) {
      t.mock.timers.tick(30_000)
      assert.deepEqual(await pending, { error: 'web_timeout' })
    } else {
      controller.abort(Error('cancelled'))
      await assert.rejects(pending, /cancelled/)
    }
    assert.ok(signal.aborted)
  }
})
