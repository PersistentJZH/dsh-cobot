import assert from 'node:assert/strict'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { connectors } from '../src/cobot-connectors.ts'
import type { Host } from '../src/host.ts'
import { State } from '../src/state.ts'
import { tempDirectory } from './temp-directory.ts'

const posix = { skip: process.platform === 'win32' }
const signal = new AbortController().signal
const search = { operation: 'repos', params: { query: 'dsh plugin --web in:name,description', limit: 4 } }

async function setup(t: TestContext) {
  const dir = tempDirectory('cobot-room-grants-')
  const state = new State(dir)
  const saved = process.env
  process.env = { ...saved, PATH: dir, GH_CONFIG_DIR: dir }
  t.after(() => { process.env = saved; state.close() })
  const file = join(dir, 'gh')
  writeFileSync(file, `#!/bin/sh
if [ "$1" = api ]; then
  if [ -f "$0.switched" ]; then echo 102; else echo 101; fi
  exit
fi
printf '%s\\n' "$@" > "$0.args"
while [ -f "$0.wait" ] && [ ! -f "$0.done" ]; do /bin/sleep 0.01; done
echo '[{"fullName":"test/dsh-plugin"}]'
`, { mode: 0o700 })
  const create = () => connectors({} as Host, state, () => true)
  const apps = create()
  const set = (value: boolean, action = 'set') =>
    apps.settings({ id: 'github', action, value }, signal, () => {})
  await set(true)
  return { apps, create, set, file }
}

test('existing account grants apply only to CoBot, with independent consent per speaker and room', posix, async t => {
  const { apps, create, set, file } = await setup(t)
  const main = apps.accessVersion()
  const [origin] = apps.origins()
  const child = apps.scoped('research', 'research')
  const group = apps.scoped('research', 'team')
  const delegate = apps.scoped('research', 'cobot')
  assert.deepEqual(apps.permissions('cobot').items.map(item => [item.id, item.enabled, item.allowed]),
    [['feishu', false, false], ['github', true, true]])
  assert.deepEqual(child.enabled(), [])
  assert.deepEqual(delegate.enabled(), [])
  await assert.rejects(child.read(search, signal, assert.fail), /connector_disabled/)
  assert.throws(() => apps.setPermission('research', 'feishu', true), /connector_disabled/)
  assert.throws(() => apps.setPermission('research', 'github', 1), /invalid_input/)
  assert.equal(apps.setPermission('team', 'github', true).items[1].allowed, true)
  assert.deepEqual(group.enabled(), [])
  assert.deepEqual(apps.scoped('cobot', 'team').enabled(), ['github'])
  apps.setPermission('research', 'github', true)
  assert.equal(apps.accessVersion(), main)
  assert.deepEqual(create().scoped('research', 'team').origins(), [origin])
  assert.deepEqual(apps.scoped('research', 'other').enabled(), [])
  assert.deepEqual(delegate.enabled(), ['github'])
  const result = await group.read(search, signal, path => assert.equal(path, origin))
  assert.equal(result.app, 'github')
  assert.match(result.text, /test\/dsh-plugin/)
  assert.deepEqual(readFileSync(file + '.args', 'utf8').trim().split('\n'), [
    'search', 'repos', '--limit', '4', '--sort', 'updated', '--json',
    'fullName,description,url,language,stargazersCount,updatedAt', '--', 'dsh', 'plugin', '--web', 'in:name,description',
  ])
  for (const params of [{}, { query: 'dsh', limit: 31 }, { query: 'dsh', config: 'extra' }])
    await assert.rejects(group.read({ operation: 'repos', params }, signal, () => {}), /invalid_input/)
  await assert.rejects(child.read({ app: 'github', operation: 'propose' }, signal, assert.fail), /invalid_operation/)
  apps.setPermission('cobot', 'github', false)
  assert.deepEqual(apps.enabled(), [])
  assert.deepEqual(apps.enabled(true), [])
  assert.deepEqual(delegate.enabled(), [])
  assert.deepEqual(group.enabled(), ['github'])
  assert.deepEqual(create().scoped('research', 'research').enabled(), ['github'])
  apps.clearPermissions('team')
  assert.deepEqual(group.enabled(), [])
  assert.deepEqual(child.enabled(), ['github'])
  await set(false)
  assert.deepEqual(child.enabled(), [])
  await set(true)
  assert.notEqual(apps.origins()[0], origin)
  assert.deepEqual(child.enabled(), [])
  assert.equal(apps.permissions('research').items[1].allowed, false)
})

test('a revoked and re-granted permission invalidates pending reads and write confirmations', posix, async t => {
  const { apps, file, set } = await setup(t)
  await set(true, 'write')
  const change = { app: 'github', params: { action: 'close', repo: 'test/project', number: 42 } }
  const propose = () => apps.propose(change, 'session', () => {}, signal)
  const { id } = await propose()
  const approve = () => apps.decide({ id, action: 'approve' }, () => 'session', signal, () => {})
  apps.setPermission('cobot', 'github', false)
  assert.deepEqual(apps.writable(), [])
  await assert.rejects(approve(), /access_changed/)
  await assert.rejects(propose(), /connector_write_disabled/)
  apps.setPermission('cobot', 'github', true)
  await assert.rejects(approve(), /access_changed/)
  assert.deepEqual(apps.changes('session'), [])
  assert.notEqual((await propose()).id, id)
  const group = apps.scoped('review', 'team')
  apps.setPermission('review', 'github', true)
  apps.setPermission('team', 'github', true)
  const before = group.accessVersion()
  await assert.rejects(group.read(search, signal, () => {
    apps.setPermission('team', 'github', false)
    apps.setPermission('team', 'github', true)
  }), /revoked/)
  assert.notEqual(group.accessVersion(), before)
  assert.equal(existsSync(file + '.args'), false)
  writeFileSync(file + '.wait', '')
  const pending = group.read(search, signal, () => {})
  try {
    for (let i = 0; i < 200 && !existsSync(file + '.args'); i++) await new Promise(resolve => setTimeout(resolve, 10))
    assert.ok(existsSync(file + '.args'))
    apps.setPermission('review', 'github', false)
    apps.setPermission('review', 'github', true)
  } finally {
    writeFileSync(file + '.done', '')
    await assert.rejects(pending, /revoked/)
  }
  writeFileSync(file + '.switched', '')
  await assert.rejects(group.read(search, signal, assert.fail), /connector_unavailable/)
})

test('Feishu thread cursors belong to one speaker, room and permission lifetime', posix, async t => {
  const dir = tempDirectory('cobot-room-thread-')
  const state = new State(dir)
  t.after(() => state.close())
  const file = join(dir, 'lark-cli')
  writeFileSync(file, `#!/bin/sh
case "$*" in
  auth*) echo '{"appId":"app","identities":{"user":{"available":true,"verified":true,"openId":"ou_a"}}}';;
  *--page-token=opaque*) echo '{"data":{"messages":[{"message_id":"om_b"}],"has_more":false}}';;
  *) echo '{"data":{"messages":[{"message_id":"om_a"}],"has_more":true,"page_token":"opaque"}}';;
esac
`, { mode: 0o700 })
  const text = 'Feishu CLI: run `lark-cli` by its absolute path ' + JSON.stringify(file) +
    '; the bare name may resolve to another installation or to none.'
  const ctx = { systemPrompt: { refreshContext: () => ({ contexts: [{ name: 'feishu:cli', text }] }) } } as unknown as Host
  const apps = connectors(ctx, state, () => true)
  await apps.settings({ id: 'feishu', action: 'set', value: true }, signal, () => {})
  for (const room of ['a', 'b', 'team']) apps.setPermission(room, 'feishu', true)
  const thread = (bot: string, room: string, cursor?: string) => apps.scoped(bot, room).read({
    operation: 'thread', params: { threadId: 'omt_a', cursor },
  }, signal, () => {})
  const page = await thread('a', 'team')
  assert.ok(page.nextCursor)
  await assert.rejects(thread('a', 'a', page.nextCursor), /invalid_cursor/)
  await assert.rejects(thread('b', 'team', page.nextCursor), /invalid_cursor/)
  assert.match((await thread('a', 'team', page.nextCursor)).text, /om_b/)
  apps.clearPermissions('a')
  apps.setPermission('a', 'feishu', true)
  await assert.rejects(thread('a', 'team', page.nextCursor), /invalid_cursor/)
})
