import { strict as assert } from 'node:assert'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { connectors } from '../src/bond-connectors.ts'
import { State } from '../src/state.ts'
import { cliRead, cliStatus } from '../src/bond-cli.ts'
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

function stub(file: string, status: unknown) {
  writeFileSync(file, `#!/bin/sh
printf '%s\\n' "$@" > "$0.args"
if [ -n "$GH_TOKEN" ] || [ -n "$LARK_APP_SECRET" ]; then exit 3; fi
case "$1" in
  api|auth) echo '${JSON.stringify(status)}';;
  *) echo '{"ok":true}';;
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
  const bin = tempDirectory('bond-window-')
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
  const dir = tempDirectory('bond-progress-')
  const state = new State(dir)
  const saved = process.env
  process.env = { ...saved, PATH: dir }
  t.after(() => { process.env = saved; state.close() })
  const file = join(dir, 'lark-cli')
  const ctx = host(file)
  const account = { appId: 'app', identities: { user: { available: true, verified: true, openId: 'ou_1' } } }
  stub(join(dir, 'gh'), 101)
  const feishu = () => stub(file, account)
  feishu()
  const apps = connectors(ctx, state, () => true)
  for (const id of ['feishu', 'github'])
    await apps.settings({ action: 'set', id, value: true }, signal, () => {})
  const since = () => Object.values(state.get('bondConnectors', {})).map(grant => grant.since)
  const at = Date.parse('2027-01-01T00:00:00Z')
  const hour = 3600000
  const search = { app: 'feishu', operation: 'messages', params: { mentions: true } }
  const issues = { app: 'github', operation: 'issues', params: { query: 'assignee:@me' } }
  const first = apps.followUp(at, 3600)
  writeFileSync(file, '#!/bin/sh\\nexit 1\\n')
  await assert.rejects(apps.read(search, signal, () => {}, first), /connector_unavailable/)
  await apps.read(issues, signal, () => {}, first)
  first.commit()
  assert.deepEqual(since(), [at - hour, at])

  // Reopen the connector service without any in-memory progress.
  const restarted = connectors(ctx, state, () => true)
  const second = restarted.followUp(at + hour, 3600)
  writeFileSync(file, `#!/bin/sh
if [ "$1" = auth ]; then echo '${JSON.stringify(account)}'; else echo '"${'x'.repeat(25000)}"'; fi
`)
  assert.ok((await restarted.read(search, signal, () => {}, second)).truncated)
  second.commit()
  assert.deepEqual(since(), [at - hour, at])
  feishu()
  const third = restarted.followUp(at + 5 * hour, 3600)
  const result = await restarted.read(search, signal, () => {}, third)
  assert.deepEqual(result.window, { start: '2026-12-31T23:00:00.000Z', end: '2027-01-01T05:00:00.000Z' })
  third.commit()
  assert.deepEqual(since(), [at + 5 * hour, at], 'skipping GitHub preserves its progress')
  first.commit()
  assert.deepEqual(since(), [at + 5 * hour, at])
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
  const bin = tempDirectory('bond-grants-')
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
  assert.equal(state.get('bondSchedules', null), null)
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
  assert.equal(state.get('bondSchedules', null), null)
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
  assert.equal(state.get('bondSchedules', null), null)
})
