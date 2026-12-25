import { strict as assert } from 'node:assert'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { replyPreview } from '../src/cobot-writes.ts'
import { connectors } from '../src/cobot-connectors.ts'
import { readBatch, type Cursor } from '../src/cobot-discovery.ts'
import { State } from '../src/state.ts'
import { cliRead, cliStatus } from '../src/cobot-cli.ts'
import type { Host } from '../src/host.ts'
import { tempDirectory } from './temp-directory.ts'

const posix = { skip: process.platform === 'win32' }
const signal = new AbortController().signal
const host = (file?: string) => ({
  systemPrompt: {
    refreshContext: () => ({ contexts: file ? [{
      name: 'feishu:cli',
      text: 'Feishu CLI: run `lark-cli` by its absolute path ' + JSON.stringify(file) +
        '; the bare name may resolve to another installation or to none.',
    }] : [] }),
  },
}) as unknown as Host

function stub(file: string, status: unknown, response: unknown = { ok: true }) {
  writeFileSync(file, `#!/bin/sh
printf '%s\\n' "$@" > "$0.args"
if [ -n "$GH_TOKEN" ] || [ -n "$LARK_APP_SECRET" ]; then exit 3; fi
case "$1" in
  api|auth) echo '${JSON.stringify(status)}';;
  *) echo '${JSON.stringify(response)}';;
esac
`, { mode: 0o700 })
  return () => readFileSync(file + '.args', 'utf8').trimEnd().split('\n')
}

test('GitHub binds the verified identity and allows only fixed searches and numeric lookups', posix, async t => {
  const bin = tempDirectory('fake gh ')
  const args = stub(join(bin, 'gh'), 518)
  const saved = process.env
  process.env = { ...saved, PATH: bin, GH_CONFIG_DIR: bin, GH_TOKEN: 'canary', LARK_APP_SECRET: 'canary' }
  t.after(() => { process.env = saved })
  const status = await cliStatus(host(), 'github', signal)
  assert.equal(status.connected, true)
  assert.match(status.identity!, /^[a-f0-9]{64}$/)
  assert.deepEqual(args(), ['api', 'user', '--jq', '.id'])
  const query = '--web repo:owner/project review-requested:@me label:"needs review"'
  assert.deepEqual(await cliRead(host(), 'github', 'prs', { query, limit: 3 }, signal), { ok: true })
  assert.deepEqual(args().slice(0, 4), ['search', 'prs', '--limit', '3'])
  assert.deepEqual(args().slice(-5), ['--', '--web', 'repo:owner/project', 'review-requested:@me', 'label:needs review'])
  await cliRead(host(), 'github', 'issues', { query: 'assignee:@me' }, signal)
  assert.deepEqual(args().slice(0, 2), ['search', 'issues'])
  for (const op of ['pr', 'issue']) {
    await cliRead(host(), 'github', op, { repo: 'owner/project', number: 42 }, signal)
    assert.deepEqual(args().slice(0, 5), [op, 'view', '42', '--repo', 'owner/project'])
    assert.equal(args().at(-1)!.includes('statusCheckRollup'), op === 'pr')
  }
  stub(join(bin, 'gh'), 519)
  assert.notEqual(status.identity, (await cliStatus(host(), 'github', signal)).identity)
})

test('Feishu uses the live DSH path, checks the signed-in user and scopes all messaging reads', posix, async () => {
  const file = join(tempDirectory('fake lark "cli" '), 'lark-cli')
  const status = (verified: boolean, openId?: string) =>
    ({ appId: 'app', identities: { user: { available: true, verified, openId } } })
  const args = stub(file, status(true, 'ou_1'))
  const ctx = host(file)
  assert.deepEqual(await cliStatus(host(), 'feishu', signal), { connected: false })
  assert.deepEqual(await cliStatus(host('/bad/file'), 'feishu', signal), { connected: false })
  const first = await cliStatus(ctx, 'feishu', signal)
  assert.equal(first.connected, true)
  assert.deepEqual(args(), ['auth', 'status', '--verify', '--json'])
  stub(file, status(true, 'ou_2'))
  assert.notEqual((await cliStatus(ctx, 'feishu', signal)).identity, first.identity)
  for (const user of [status(true), status(false, 'ou_2')]) {
    stub(file, user)
    assert.deepEqual(await cliStatus(ctx, 'feishu', signal), { connected: false })
  }
  stub(file, status(true, 'ou_1'))
  await cliRead(ctx, 'feishu', 'chats', {}, signal)
  assert.deepEqual(args().slice(0, 4), ['im', '+chat-list', '--as', 'user'])
  assert.ok(args().includes('p2p,group'))
  await cliRead(ctx, 'feishu', 'chats', { query: '研发' }, signal)
  assert.equal(args()[1], '+chat-search')
  const start = '2026-01-01T00:10:00+08:00'
  await cliRead(ctx, 'feishu', 'messages', { chatId: 'oc_123', start }, signal)
  assert.equal(args()[1], '+chat-messages-list')
  assert.deepEqual(args().slice(-4), ['--chat-id', 'oc_123', '--start', start])
  await cliRead(ctx, 'feishu', 'messages', { query: '--as=bot', mentions: true, direct: true }, signal)
  assert.deepEqual(args().slice(0, 4), ['im', '+messages-search', '--as', 'user'])
  assert.deepEqual(args().slice(-4), ['--query=--as=bot', '--chat-type', 'p2p', '--is-at-me'])
  assert.equal(args().includes('--as=bot'), false)
})

test('discovery searches use one fixed interval and leave explicit lookups unchanged', posix, async t => {
  const bin = tempDirectory('cobot-window-')
  const file = join(bin, 'lark-cli')
  const gh = stub(join(bin, 'gh'), 518)
  const feishu = stub(file, {})
  const saved = process.env
  process.env = { ...saved, PATH: bin, GH_CONFIG_DIR: bin }
  t.after(() => { process.env = saved })
  const ctx = host(file)
  const window = { start: Date.parse('2026-12-31T23:00:00Z'), end: Date.parse('2027-01-01T04:00:00Z') }
  const query = 'involves:@me updated:>=2026-01-01 label:"needs review" -UPDATED:2026-10-01'
  for (const operation of ['prs', 'issues']) {
    await cliRead(ctx, 'github', operation, { query, limit: 4 }, signal, window)
    const args = gh()
    assert.deepEqual(args.slice(0, 4), ['search', operation, '--limit', '4'])
    assert.deepEqual(args.slice(args.indexOf('--')), ['--', 'involves:@me', 'label:needs review',
      'updated:2026-12-31T23:00:00Z..2027-01-01T03:59:59Z'])
  }
  await cliRead(ctx, 'github', 'prs', { query }, signal)
  assert.deepEqual(gh().slice(-4), ['involves:@me', 'updated:>=2026-01-01', 'label:needs review', '-UPDATED:2026-10-01'])
  await cliRead(ctx, 'github', 'pr', { repo: 'owner/project', number: 3 }, signal, window)
  assert.equal(gh().some(arg => arg.startsWith('updated:')), false)

  const params = { start: '2026-01-01T00:00:00+08:00', end: '2028-01-01T00:00:00+08:00' }
  for (const filters of [{}, { chatId: 'oc_example' }]) {
    await cliRead(ctx, 'feishu', 'messages', { ...params, ...filters }, signal, window)
    const args = feishu()
    assert.equal(args[1], filters.chatId ? '+chat-messages-list' : '+messages-search')
    assert.deepEqual(args.slice(-4), ['--start', '2026-12-31T23:00:00Z', '--end', '2027-01-01T04:00:00Z'])
  }
  await cliRead(ctx, 'feishu', 'messages', params, signal)
  assert.deepEqual(feishu().slice(-4), ['--start', params.start, '--end', params.end])
  await cliRead(ctx, 'feishu', 'thread', { threadId: 'omt_example' }, signal, window)
  assert.equal(feishu().includes('--start'), false)
})

test('missed and truncated reads keep their own lower bounds while other grants advance', posix, async t => {
  const granted = Date.parse('2026-12-31T14:10:00Z')
  t.mock.method(Date, 'now', () => granted)
  const dir = tempDirectory('cobot-progress-')
  const state = new State(dir)
  const saved = process.env
  process.env = { ...saved, PATH: dir }
  t.after(() => { process.env = saved; state.close() })
  const file = join(dir, 'lark-cli')
  const ctx = host(file)
  const account = { appId: 'app', identities: { user: { available: true, verified: true, openId: 'ou_1' } } }
  stub(join(dir, 'gh'), 101, [])
  const feishu = () => stub(file, account, { items: [] })
  feishu()
  const apps = connectors(ctx, state, () => true)
  for (const id of ['feishu', 'github'])
    await apps.settings({ action: 'set', id, value: true }, signal, () => {})
  const since = () => Object.values(state.get('cobotConnectors', {})).map(grant =>
    Object.values(grant.scans ?? {})[0]?.since ?? grant.since)
  const at = Date.parse('2027-01-01T00:00:00Z')
  const hour = 3600000
  const search = { app: 'feishu', operation: 'messages', params: { mentions: true } }
  const issues = { app: 'github', operation: 'issues', params: { query: 'assignee:@me' } }
  const first = apps.followUp(at, 3600)
  writeFileSync(file, '#!/bin/sh\\nexit 1\\n')
  await assert.rejects(apps.read(search, signal, () => {}, first), /connector_unavailable/)
  await apps.read(issues, signal, () => {}, first)
  first.commit()
  assert.deepEqual(since(), [granted, at])

  // Reopen the connector service without any in-memory progress.
  const restarted = connectors(ctx, state, () => true)
  const second = restarted.followUp(at + hour, 3600)
  writeFileSync(file, `#!/bin/sh
if [ "$1" = auth ]; then echo '${JSON.stringify(account)}'; else echo '"${'x'.repeat(25000)}"'; fi
`)
  assert.ok((await restarted.read(search, signal, () => {}, second)).truncated)
  second.commit()
  assert.deepEqual(since(), [granted, at])
  feishu()
  const third = restarted.followUp(at + 5 * hour, 3600)
  const result = await restarted.read(search, signal, () => {}, third)
  assert.deepEqual(result.window, { start: new Date(granted).toISOString(), end: '2027-01-01T05:00:00.000Z' })
  third.commit()
  assert.deepEqual(since(), [at + 5 * hour, at], 'skipping GitHub preserves its progress')
  first.commit()
  assert.deepEqual(since(), [at + 5 * hour, at])
})

test('routine searches isolate scopes, cache within a turn and resume the exact batch after restart', posix, async t => {
  const dir = tempDirectory('cobot-scan-')
  const state = new State(dir)
  const saved = process.env
  process.env = { ...saved, PATH: dir }
  t.after(() => { process.env = saved; state.close() })
  const gh = join(dir, 'gh')
  const apps = connectors(host(), state, () => true)
  stub(gh, 101, [])
  await apps.settings({ action: 'set', id: 'github', value: true }, signal, () => {})
  const first = apps.followUp(60_000, 60)
  const query = 'repo:private/repo'
  const inferred = await apps.read({ operation: 'prs', params: { repo: 'private/repo', query } }, signal, () => {})
  assert.equal(inferred.app, 'github')
  await assert.rejects(apps.read({ operation: 'prs', params: { repo: 'different/repo', query } },
    signal, () => {}), /invalid_input/)
  await assert.rejects(apps.read({ app: 'feishu', operation: 'prs', params: { query } },
    signal, () => {}), /invalid_operation/)
  const read = (scan, operation, params) => apps.read({ app: 'github', operation, params }, signal, () => {}, scan)
  await read(first, 'prs', { query })
  await read(first, 'issues', { query: query + ' assignee:@me' })
  first.commit()

  const batch = Array.from({ length: 46 }, (_, number) => ({ number, title: 'private issue ' + number }))
  stub(gh, 101, batch)
  const second = apps.followUp(120_000, 60)
  const result = await read(second, 'issues', { query, limit: 16 })
  assert.equal(result.window.start, new Date(0).toISOString())
  assert.equal(result.truncated, true)
  assert.deepEqual(JSON.parse(result.text), batch.slice(0, 16))
  assert.equal((await read(second, 'issues', { query: query + ' updated:2026-01-01' })).cached, true)
  stub(gh, 102, [])
  await assert.rejects(read(second, 'issues', { query }), /connector_unavailable/)
  second.commit()
  assert.doesNotMatch(JSON.stringify(state.get('cobotConnectors', {})), /private/)

  stub(gh, 101, batch)
  const restarted = connectors(host(), state, () => true)
  const next = restarted.followUp(180_000, 60)
  const tail = await restarted.read({ app: 'github', operation: 'issues', params: { query } }, signal, () => {}, next)
  assert.deepEqual(tail.window, result.window)
  assert.deepEqual(JSON.parse(tail.text), batch.slice(16))
  next.commit()
  assert.equal((await read(apps.followUp(240_000, 60), 'issues', { query })).window.start, result.window.end)
})

test('long issue and PR details can be reconstructed through the last comment', posix, async t => {
  const dir = tempDirectory('cobot-discussion-')
  const state = new State(dir)
  const saved = process.env
  process.env = { ...saved, PATH: dir }
  t.after(() => { process.env = saved; state.close() })
  const prefix = '{"comments":[{"body":"'
  const body = 'x'.repeat(10999 - prefix.length) + '🐟' + 'y'.repeat(15000)
  const record = { comments: [{ body }, { body: 'RETEST_OK' }] }
  stub(join(dir, 'gh'), 101, record)
  const apps = connectors(host(), state, () => true)
  await apps.settings({ action: 'set', id: 'github', value: true }, signal, () => {})
  for (const operation of ['issue', 'pr']) {
    const read = (offset?: number) => apps.read({ app: 'github', operation,
      params: { repo: 'demo/signup', number: 27, offset } }, signal, () => {})
    const first = await read()
    assert.equal(first.nextOffset, 10999)
    assert.doesNotMatch(first.text, /RETEST_OK/)
    const last = await read(first.nextOffset)
    assert.equal(last.truncated, false)
    assert.match(last.text, /RETEST_OK/)
    assert.deepEqual(JSON.parse(JSON.parse(first.text).preview + JSON.parse(last.text).preview), record)
    await assert.rejects(read(-1), /invalid_input/)
  }
})

test('Feishu follows the next page, resolves a docx and previews a message with null metadata', posix, async t => {
  const file = join(tempDirectory('cobot-wiki-'), 'lark-cli')
  const state = new State(tempDirectory('cobot-feishu-'))
  t.after(() => state.close())
  writeFileSync(file, `#!/bin/sh
case "$*" in
  auth*) echo '{"appId":"app","identities":{"user":{"available":true,"verified":true,"openId":"ou_1"}}}';;
  *--page-token=privatePage*) echo '{"data":{"messages":[{"message_id":"om_b"}],"has_more":false,"page_token":null}}';;
  *+messages-search*|*+threads-messages-list*) echo '{"data":{"messages":[{"message_id":"om_a"}],"has_more":true,"page_token":"privatePage"}}';;
  wiki*) echo '{"data":{"node":{"obj_type":"docx","obj_token":"Docx123","access_token":"privateKey","secret":23456}}}';;
  docs*--doc*Docx123*) echo '{"markdown":"Excel"}';;
  *+messages-mget*) echo '{"data":{"items":[{"message_id":"om_b","text":"Confirm?"}],"page_token":null}}';;
  *) exit 1;;
esac
`, { mode: 0o700 })
  const apps = connectors(host(file), state, () => true)
  const app = 'feishu'
  for (const action of ['set', 'write']) await apps.settings({ id: app, action, value: true }, signal, () => {})
  const scan = apps.followUp(60_000, 60)
  const result = await apps.read({ app, operation: 'messages' }, signal, () => {}, scan)
  scan.commit()
  assert.deepEqual(JSON.parse(result.text).data.messages.map(m => m.message_id), ['om_a', 'om_b'])
  assert.equal(result.truncated, false)
  assert.doesNotMatch(result.text + JSON.stringify(state.get('cobotConnectors', {})), /privatePage/)
  const thread = (threadId: string, cursor?: string) =>
    apps.read({ app, operation: 'thread', params: { threadId, cursor } }, signal, () => {})
  const page = await thread('omt_a')
  assert.equal(page.truncated, true)
  assert.ok(page.nextCursor)
  assert.doesNotMatch(JSON.stringify(page), /privatePage/)
  await assert.rejects(thread('omt_b', page.nextCursor), /invalid_cursor/)
  const last = await thread('omt_a', page.nextCursor)
  assert.match(last.text, /om_b/)
  assert.equal(last.truncated, false)
  assert.equal(last.nextCursor, undefined)
  const wiki = await apps.read({ app, operation: 'wiki', params: { token: 'Node' } }, signal, () => {})
  assert.doesNotMatch(wiki.text, /privateKey|23456/)
  const token = JSON.parse(wiki.text).data.node.obj_token
  assert.match((await apps.read({ app, operation: 'doc', params: { token } }, signal, () => {})).text, /Excel/)
  await assert.rejects(apps.propose({ app, params: { action: 'reply', messageId: 'om_wrong', text: 'Yes' } },
    'chat', () => {}, signal), /reply_target_unverified/)
  assert.equal(apps.changes('chat').length, 0)
  await apps.propose({ app, params: { action: 'reply', messageId: 'om_b', text: 'Yes' } }, 'chat', () => {}, signal)
  assert.equal(apps.changes('chat')[0].preview, 'Confirm?')
})

test('full GitHub results and a repeating Feishu token fall back to bounded, non-overlapping slices', async () => {
  const rows = Array.from({ length: 121 }, (_, number) => ({ number }))
  for (const github of [true, false]) {
    let cursor: Cursor = { since: 0 }
    let pageToken: string | undefined
    const ids: number[] = []
    for (let n = 0; cursor.since < 3600000 && n < 50; n++) {
      let calls = 0
      const batch = await readBatch(cursor, { start: cursor.since, end: 3600000, pageToken }, github, 30,
        async ({ start, end, fetch }) => {
          assert.ok(++calls <= 4)
          const matches = rows.filter(r => r.number * 1000 >= start && r.number * 1000 < end).reverse()
          const items = matches.slice(0, fetch)
          return github ? items : { items, has_more: matches.length > items.length, page_token: 'repeated' }
        })
      const data = JSON.parse(batch.text)
      ids.push(...(data.items ?? data).map(row => row.number))
      cursor = batch.next!
      pageToken = batch.resume
    }
    assert.equal(cursor.since, 3600000)
    assert.deepEqual(ids.sort((a, b) => a - b), rows.map(row => row.number))
  }
})

test('a saturated second drains across ticks, including an oversized item and a lost page token', posix, async t => {
  const dir = tempDirectory('cobot-flood-')
  const file = join(dir, 'lark-cli')
  const state = new State(dir)
  t.after(() => state.close())
  writeFileSync(file, `#!${process.execPath}
const args = process.argv.slice(2)
if (args[0] === 'auth') console.log('{"appId":"app","identities":{"user":{"available":true,"verified":true,"openId":"ou_1"}}}')
else {
  const start = Number(args.find(arg => arg.startsWith('--page-token='))?.split('private')[1] ?? 0)
  const end = Math.min(start + 30, 151)
  const items = Array.from({ length: end - start }, (_, i) => ({
    message_id: 'om_' + (start + i), text: start + i ? 'hello' : 'DB_PASSWORD=hidden ' + 'x'.repeat(25000),
  }))
  console.log(JSON.stringify({ items, has_more: end < 151, page_token: 'private' + end }))
}
`, { mode: 0o700 })
  let apps = connectors(host(file), state, () => true)
  await apps.settings({ action: 'set', id: 'feishu', value: true }, signal, () => {})
  const ids: string[] = []
  for (let tick = 1; ids.length < 151 && tick <= 10; tick++) {
    if (tick === 7) apps = connectors(host(file), state, () => true)
    const scan = apps.followUp(tick * 1000, 1)
    const result = await apps.read({ app: 'feishu', operation: 'messages' }, signal, () => {}, scan)
    scan.commit()
    assert.doesNotMatch(result.text + JSON.stringify(state.get('cobotConnectors', {})), /private|hidden/)
    assert.equal(result.window.end, new Date(1000).toISOString())
    const items = JSON.parse(result.text).items
    if (tick === 1) assert.equal(items[0].truncated, true)
    ids.push(...items.map(m => m.message_id))
  }
  assert.deepEqual(ids, Array.from({ length: 151 }, (_, i) => 'om_' + i))
})

test('Malformed requests and cancelled reads fail before launching a process', async () => {
  const file = join(tempDirectory('no-spawn-'), 'lark-cli')
  stub(file, {})
  for (const params of [{ direct: 'false' }, { query: 'ok', limit: 31 }, { chatId: '--help' },
    { query: 'ok', file: '/tmp' }, { start: 'yesterday' }, { query: 'x'.repeat(257) }])
    await assert.rejects(cliRead(host(file), 'feishu', 'messages', params, signal), /invalid_input/)
  await assert.rejects(cliRead(host(file), 'feishu', 'send', {}, signal), /invalid_operation/)
  for (const params of [{ repo: 'owner/..', number: 5 }, { repo: 'a/b', number: '--web' }, { repo: 'x/a/b', number: 4 }])
    await assert.rejects(cliRead(host(), 'github', 'pr', params, signal), /invalid_input/)
  await assert.rejects(cliRead(host(), 'github', 'merge', {}, signal), /invalid_operation/)
  await assert.rejects(cliRead(host(file), 'feishu', 'chats', {}, AbortSignal.abort()), { name: 'AbortError' })
  assert.equal(existsSync(file + '.args'), false)
})

test('Invalid JSON and subprocess errors never expose native output or executable paths', posix, async () => {
  const file = join(tempDirectory('private-'), 'lark-cli')
  for (const output of ['echo secret', 'echo secret >&2; exit 1']) {
    writeFileSync(file, '#!/bin/sh\n' + output + '\n', { mode: 0o700 })
    assert.deepEqual(await cliStatus(host(file), 'feishu', signal), { connected: false })
    await assert.rejects(cliRead(host(file), 'feishu', 'chats', {}, signal), { message: 'connector_read_failed' })
  }
})

test('grants stay with one account and revocation works offline, even during a read', posix, async t => {
  const bin = tempDirectory('cobot-grants-')
  const state = new State(bin)
  const saved = process.env
  process.env = { ...saved, PATH: bin }
  t.after(() => { process.env = saved; state.close() })
  const ctx = host()
  ctx.get = key => key === 'schedule' ? {} : undefined
  const apps = connectors(ctx, state, () => true)
  const cli = join(bin, 'gh')
  const change = (value: boolean, id = 'github') => apps.settings({ action: 'set', id, value }, signal, () => {})
  const list = async () => (await apps.settings({ action: 'list' }, signal, () => {})).items!
  const read = (record = (_id: string) => {}) =>
    apps.read({ app: 'github', operation: 'issues', params: { query: 'assignee:@me' } }, signal, record)

  stub(cli, 101)
  assert.deepEqual((await list()).map(a => [a.id, a.enabled]), [['feishu', false], ['github', false]])
  await assert.rejects(change(true, 'unknown'), /invalid_input/)
  await assert.rejects(change(true, 'feishu'), /connector_unavailable/)
  await assert.rejects(read(), /connector_disabled/)
  await change(true)
  const first = apps.origins()[0]
  assert.ok((await list())[1].background)
  assert.equal(state.get('cobotSchedules', null), null)
  await assert.rejects(apps.settings({ action: 'default', id: 'github' }, signal, () => {}), /invalid_input/)
  assert.deepEqual(await read(origin => assert.equal(origin, first)), {
    app: 'github', text: '{"ok":true}', truncated: false,
  })
  stub(cli, 102)
  assert.equal((await list())[1].available, false)
  await assert.rejects(read(() => assert.fail('account changed')), /connector_unavailable/)
  await assert.rejects(change(true), /access_changed/)
  writeFileSync(cli, '#!/bin/sh\nexit 1\n')
  await change(false)
  assert.equal(state.get('cobotSchedules', null), null)
  stub(cli, 101)
  await change(true)
  assert.notEqual(apps.origins()[0], first)
  let revoked: Promise<unknown> | undefined
  await assert.rejects(read(() => { revoked = change(false) }), /revoked/)
  await revoked
  assert.deepEqual(apps.origins(), [])
  ctx.get = () => undefined
  await change(true)
  assert.equal((await list())[1].background, false)
  assert.equal(state.get('cobotSchedules', null), null)
})

test('pausing routine checks is per connector, persists and cannot restore a revoked grant', posix, async t => {
  const bin = tempDirectory('cobot-routine-')
  const state = new State(bin)
  const saved = process.env
  process.env = { ...saved, PATH: bin }
  t.after(() => { process.env = saved; state.close() })
  const file = join(bin, 'lark-cli')
  stub(file, { appId: 'app', identities: { user: { available: true, verified: true, openId: 'ou_1' } } })
  stub(join(bin, 'gh'), 101, [])
  const ctx = host(file)
  ctx.get = key => key === 'schedule' ? {} : undefined
  let apps = connectors(ctx, state, () => true)
  const settings = (id: string, value: boolean, action = 'set') =>
    apps.settings({ action, id, value }, signal, () => {})
  const read = (routine: boolean) => apps.read({ app: 'github', operation: 'issues', params: { query: 'assignee:@me' } },
    signal, () => {}, routine ? apps.followUp(Date.now() + 3600_000, 3600) : undefined)
  await settings('feishu', true)
  await settings('github', true)
  await settings('github', true, 'write')
  const access = apps.accessVersion()
  apps.setRoutine('github', false)
  apps = connectors(ctx, state, () => true)
  assert.deepEqual(apps.enabled(true), ['feishu'])
  assert.deepEqual(apps.enabled(), ['feishu', 'github'])
  assert.deepEqual(apps.writable(), ['github'])
  assert.equal(apps.accessVersion(), access)
  const { items } = await apps.settings({ action: 'list' }, signal, () => {})
  assert.deepEqual(items!.map(app => [app.id, app.background]), [['feishu', true], ['github', false]])
  await assert.rejects(read(true), /connector_disabled/)
  assert.equal((await read(false)).text, '[]')
  apps.setRoutine('github', true)
  assert.deepEqual(apps.enabled(true), ['feishu', 'github'])
  assert.ok((await read(true)).window)
  await settings('github', false)
  assert.throws(() => apps.setRoutine('github', true), /connector_disabled/)
  await assert.rejects(read(false), /connector_disabled/)
  await assert.rejects(read(true), /connector_disabled/)
})

test('a write grant permits a preview only, approval binds the exact app, payload and account', posix, async t => {
  const bin = tempDirectory('cobot-changes-')
  const state = new State(bin)
  const saved = process.env
  process.env = { ...saved, PATH: bin }
  t.after(() => { process.env = saved; state.close() })
  const lark = join(bin, 'lark-cli')
  const gh = join(bin, 'gh')
  const github = stub(gh, 101)
  const feishu = stub(lark, { appId: 'app', identities: { user: { available: true, verified: true, openId: 'ou_1' } } },
    { ok: true, items: [{ message_id: 'om_a', text: 'A' }, { message_id: 'om_b', text: 'B' }] })
  let open = true
  const apps = connectors(host(lark), state, () => open)
  const change = (id: string, action: string, value = true) => apps.settings({ action, id, value }, signal, () => {})
  const propose = (params: object, app = 'github') => apps.propose({ app, params }, 'session', () => {}, signal)
  const approve = (id: string, action = 'approve') =>
    apps.decide({ id, action, params: { number: 99 } }, () => 'session', signal, () => {})
  const repo = 'demo/signup'
  const close = { action: 'close', repo, number: 23 }
  await assert.rejects(change('github', 'write'), /connector_disabled/)
  await change('github', 'set')
  await assert.rejects(propose(close), /connector_write_disabled/)
  await change('github', 'write')
  await change('feishu', 'set')
  await assert.rejects(propose({ action: 'reply', text: 'Hi', messageId: 'om_id' }, 'feishu'), /connector_write_disabled/)
  await change('feishu', 'write')
  assert.deepEqual(apps.writable().sort(), ['feishu', 'github'])
  for (const params of [
    { ...close, repo: 'owner/../repo' }, { ...close, number: '-F' }, { ...close, path: 'other' },
    { action: 'release', repo, tag: '--target', text: 'x' },
    { action: 'deploy', repo, workflow: '../run.yml', ref: 'main' },
    { action: 'deploy', repo, workflow: 'deploy.yml', ref: 'main\nfoo' },
    { action: 'reply', messageId: 'om_a', text: 'Hi' },
  ]) await assert.rejects(propose(params), /invalid_/)
  for (const text of ['\u202etest', 'DB_PASSWORD="not-an-actual-value"', ' ', 'x'.repeat(2001)])
    await assert.rejects(propose({ action: 'reply', messageId: 'om_a', text }, 'feishu'), /invalid_input/)
  const original = await propose(close)
  assert.equal((await propose(close)).id, original.id)
  assert.deepEqual(github(), ['api', 'user', '--jq', '.id'])
  const pending = approve(original.id)
  await assert.rejects(approve(original.id), /conflict/)
  await pending
  assert.deepEqual(github(), ['issue', 'close', '23', '--repo', repo])
  await assert.rejects(approve(original.id), /conflict/)
  await approve((await propose({ action: 'release', repo, tag: 'v1.1.0', text: 'Update' })).id)
  assert.deepEqual(github(), ['release', 'create', 'v1.1.0', '--repo', repo, '--verify-tag', '--notes=Update'])
  await approve((await propose({ action: 'deploy', repo, workflow: 'deploy.yml', ref: 'v1.1.0' })).id)
  assert.deepEqual(github(), ['api', 'repos/demo/signup/actions/workflows/deploy.yml/dispatches',
    '--method', 'POST', '--header', 'X-GitHub-Api-Version: 2026-03-10', '--raw-field', 'ref=v1.1.0'])
  const reply = { action: 'reply', messageId: 'om_a', text: '@file' }
  const item = await propose(reply, 'feishu')
  assert.deepEqual(feishu(), ['auth', 'status', '--verify', '--json'])
  reply.text = 'changed'
  await approve(item.id)
  assert.deepEqual(feishu(), ['im', '+messages-reply', '--as', 'user', '--format', 'json', '--message-id', 'om_a',
    '--idempotency-key', item.id, '--msg-type', 'text', '--content', '{"text":"@file"}'])
  const results = (automatic = true) => apps.results(() => 'session', automatic)
  const batch = results()!
  assert.deepEqual(batch.origins, new Set(apps.origins()))
  assert.deepEqual(batch.facts, [
    { app: 'github', ...close, status: 'done' },
    { app: 'github', action: 'release', repo, tag: 'v1.1.0', status: 'done' },
    { app: 'github', action: 'deploy', repo, workflow: 'deploy.yml', ref: 'v1.1.0', status: 'done' },
    { app: 'feishu', action: 'reply', messageId: 'om_a', status: 'done' },
  ])
  batch.consume()
  assert.equal(results(false), undefined)
  const failed = await propose({ ...reply, messageId: 'om_b' }, 'feishu')
  writeFileSync(lark, `#!/bin/sh
if [ "$1" = auth ]; then echo '{"appId":"app","identities":{"user":{"available":true,"verified":true,"openId":"ou_1"}}}'
else echo '{"code":7,"ok":true,"data":{"message_id":"om_b"}}'; fi
`)
  await assert.rejects(approve(failed.id), /connector_write_failed/)
  assert.equal(results(), undefined)
  assert.deepEqual(results(false)?.facts, [{ app: 'feishu', action: 'reply', messageId: 'om_b', status: 'uncertain' }])
  await approve(failed.id, 'dismiss')
  assert.equal(results(false), undefined)
  const next = await propose({ ...close, number: 24 })
  stub(gh, 102)
  await assert.rejects(approve(next.id), /connector_unavailable/)
  assert.equal(github()[1], 'user')
  stub(gh, 101)
  open = false
  await assert.rejects(approve(next.id), /access_changed/)
  open = true
  const running = approve(next.id)
  await change('github', 'write', false)
  await assert.rejects(running, /revoked/)
  await change('github', 'write')
  await assert.rejects(approve(next.id), /access_changed/)
  assert.deepEqual(apps.changes('session').map(i => i.app), ['feishu'])
  const draft = await propose(close)
  await approve(draft.id, 'dismiss')
  await assert.rejects(approve(draft.id), /access_changed/)
  const last = await propose(close)
  writeFileSync(gh, '#!/bin/sh\nif [ "$1" = api ]; then echo 101; else exit 1; fi\n')
  await assert.rejects(approve(last.id), /connector_write_failed/)
  await assert.rejects(approve(last.id), /conflict/)
  assert.equal(apps.changes('session').at(-1)?.status, 'uncertain')
  assert.deepEqual(apps.changes('other'), [])
})

test('automatic results wait for sibling decisions, direct questions see partial progress', posix, async t => {
  const bin = tempDirectory('cobot-results-')
  const state = new State(bin)
  const saved = process.env
  process.env = { ...saved, PATH: bin }
  t.after(() => { process.env = saved; state.close() })
  stub(join(bin, 'gh'), 101)
  const apps = connectors(host(), state, () => true)
  const scope = () => 'chat'
  const enable = (action: string, value = true) => apps.settings({ action, id: 'github', value }, signal, () => {})
  await enable('set')
  await enable('write')
  const propose = (tag: string, owner: number) => apps.propose({ app: 'github',
    params: { action: 'release', repo: 'demo/app', tag, text: 'Private notes' } }, scope(), () => {}, signal, owner)
  const decide = (id: string, action = 'approve') => apps.decide({ action, id }, scope, signal, () => {})
  const first = await propose('v1', 1)
  const second = await propose('v2', 1)
  const third = await propose('v3', 1)
  await propose('unrelated', 2)
  await decide(first.id)
  await decide(first.id, 'dismiss')
  assert.ok(!apps.changes(scope()).some(item => item.id === first.id))
  assert.deepEqual(await propose('v1', 1), { id: first.id, status: 'done' })
  assert.equal(apps.results(scope, true), undefined)
  const partial = apps.results(scope, false)!
  assert.deepEqual(partial.facts, [{ app: 'github', action: 'release', repo: 'demo/app', tag: 'v1', status: 'done' }])
  await decide(second.id)
  await decide(third.id, 'dismiss')
  assert.equal(apps.results(scope, true)?.facts.length, 2)
  partial.consume()
  assert.deepEqual(apps.results(scope, true)?.facts, [{ app: 'github', action: 'release', repo: 'demo/app', tag: 'v2', status: 'done' }])
  await enable('write', false)
  await enable('write')
  assert.equal(apps.results(scope, false), undefined)
})

test('a dispatch survives unrelated grant changes but remains bound to its session and GitHub account', posix, async t => {
  const dir = tempDirectory('cobot-run-')
  const state = new State(dir)
  const saved = process.env
  process.env = { ...saved, PATH: dir }
  t.after(() => { process.env = saved; state.close() })
  const cli = join(dir, 'gh')
  const lark = join(dir, 'lark-cli')
  stub(lark, { appId: 'app', identities: { user: { available: true, verified: true, openId: 'ou_1' } } })
  writeFileSync(cli, `#!/bin/sh
if [ "$2" = user ]; then echo 101; else echo '{"workflow_run_id":731}'; fi
`, { mode: 0o700 })
  const ctx = host(lark)
  state.set('cobotSession', 'root')
  const session = { id: 'root', header: { createdAt: 1 } }
  ctx.agents = { get: id => id === session.id ? { session } : undefined }
  const apps = connectors(ctx, state, () => true)
  const change = (id, action, value) => apps.settings({ id, action, value }, signal, () => {})
  for (const id of ['github', 'feishu']) await change(id, 'set', true)
  await change('github', 'write', true)
  const params = { action: 'deploy', repo: 'fixture/cobot', workflow: 'deploy.yml', ref: 'main' }
  const review = () => apps.origins().join('|')
  const { id } = await apps.propose({ app: 'github', params }, review(), () => {}, signal)
  await apps.decide({ action: 'approve', id }, review, signal, () => {})
  const access = apps.deploymentAccess()!
  await change('feishu', 'set', false)
  assert.deepEqual(apps.deploymentAccess(), access)
  assert.equal(apps.deployments(access.scope)[0].runId, 731)
  const now = Math.floor(Date.now() / 1000) * 1000
  const grants = state.get('cobotConnectors', {} as any)
  grants.github.since = now - 30 * 86400000
  state.set('cobotConnectors', grants)
  stub(cli, 101, [])
  const recent = await apps.read({ app: 'github', operation: 'issues', params: { query: 'repo:fixture/cobot' } },
    signal, () => {}, apps.followUp(now + 3600000, 3600))
  assert.ok(Math.abs(Date.parse(recent.window.start) - now) <= 1000)
  session.header.createdAt++
  assert.deepEqual(apps.deployments(access.scope), [])
  session.header.createdAt--
  stub(cli, 102)
  await assert.rejects(apps.read({ app: 'github', operation: 'run', params: { repo: params.repo, runId: 731 } },
    signal, () => assert.fail('wrong GitHub identity')), /connector_unavailable/)
  await change('github', 'write', false)
  assert.equal(apps.deploymentAccess(), undefined)
  stub(cli, 101)
  await change('github', 'write', true)
  assert.notEqual(apps.deploymentAccess()!.scope, access.scope)
  assert.deepEqual(apps.deployments(apps.deploymentAccess()!.scope), [])
})

test('in-flight writes stay reserved through refresh and expiry, and receipts get a fresh lifetime', posix, async t => {
  const bin = tempDirectory('cobot-write-lifetime-')
  const state = new State(bin)
  const saved = process.env
  process.env = { ...saved, PATH: bin }
  t.after(() => { process.env = saved; state.close() })
  const file = join(bin, 'gh')
  writeFileSync(file, `#!/bin/sh
if [ "$1" = api ]; then echo 101; exit 0; fi
echo sent > "$0.sent"
while [ ! -f "$0.continue" ]; do /bin/sleep 0.02; done
`, { mode: 0o700 })
  const apps = connectors(host(), state, () => true)
  for (const action of ['set', 'write'])
    await apps.settings({ action, id: 'github', value: true }, signal, () => {})
  const proposal = () => apps.propose({ app: 'github',
    params: { action: 'close', repo: 'demo/signup', number: 23 } }, 'chat', () => {}, signal)
  const { id } = await proposal()
  const now = Date.now()
  const clock = t.mock.method(Date, 'now', () => now)
  const decide = (action: string) => apps.decide({ action, id }, () => 'chat', signal, () => {})
  const writing = decide('approve')
  try {
    for (let n = 0; n < 200 && !existsSync(file + '.sent'); n++)
      await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(existsSync(file + '.sent'))
    assert.deepEqual(await proposal(), { id, status: 'running' })
    await assert.rejects(decide('dismiss'), /conflict/)
    clock.mock.mockImplementation(() => now + 610_000)
    assert.deepEqual(await proposal(), { id, status: 'running' })
  } finally {
    writeFileSync(file + '.continue', '')
    await writing
  }
  assert.deepEqual(await proposal(), { id, status: 'done' })
  clock.mock.mockImplementation(() => now + 1_220_000)
  const receipt = apps.results(() => 'chat', false)!
  assert.equal(receipt.facts[0].status, 'done')
  receipt.consume()
  assert.equal(apps.results(() => 'chat', false), undefined)
  assert.deepEqual(apps.changes('chat'), [])
  await assert.rejects(decide('approve'), /access_changed/)
})

test('Feishu previews use only the exact source and omit sensitive text', () => {
  const data = { items: [
    { message_id: 'om_other', text: 'different message' },
    { message_id: 'om_id', body: { content: JSON.stringify({ text: 'Can we export?\nDB_PASSWORD="example"' }) } },
  ] }
  assert.equal(replyPreview({ data }, 'om_missing'), undefined)
  assert.equal(replyPreview({ data }, 'om_id'), 'Can we export? DB_PASSWORD="[REDACTED]"')
  assert.equal(replyPreview({ messages: [{ messageId: 'om_id', text: '名单怎么导出？' }] }, 'om_id'), '名单怎么导出？')
})
