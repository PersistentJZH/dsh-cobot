import { strict as assert } from 'node:assert'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { cliRead } from '../src/cobot-cli.ts'
import type { Host } from '../src/host.ts'
import { tempDirectory } from './temp-directory.ts'

const posix = { skip: process.platform === 'win32' }
const repo = 'owner/project'
const signal = new AbortController().signal
function read(operation: string, params = {}) {
  return cliRead({} as Host, 'github', operation, { repo, ...params }, signal)
}

function fake(t: TestContext) {
  const bin = tempDirectory('fake gh reads ')
  const file = join(bin, 'gh')
  const saved = process.env
  process.env = { ...saved, PATH: bin, GH_CONFIG_DIR: bin }
  t.after(() => { process.env = saved })
  writeFileSync(file, `#!/bin/sh
printf '%s\\n' "$@" > "$0.args"
exec /bin/cat "$0.reply"
`, { mode: 0o700 })
  writeFileSync(file + '.reply', '[]')
  return {
    args: () => existsSync(file + '.args') ? readFileSync(file + '.args', 'utf8').trimEnd().split('\n') : [],
    reply: (text: string) => writeFileSync(file + '.reply', text),
  }
}

test('PR patches and inline review replies are fixed, paged reads', posix, async t => {
  const { args } = fake(t)
  await read('diff', { number: 12, limit: 2, page: 3 })
  assert.deepEqual(args().slice(0, 5), ['api', 'repos/owner/project/pulls/12/files?per_page=2&page=3', '--method', 'GET', '--jq'])
  assert.match(args().at(-1)!, /patch/)
  await read('reviews', { number: 12 })
  assert.equal(args()[1], 'repos/owner/project/pulls/12/comments?per_page=15&page=1')
  assert.match(args().at(-1)!, /in_reply_to_id/)
})

test('only repository text is decoded, with redaction before paging and no download URL', posix, async t => {
  const { args, reply } = fake(t)
  const file = { path: '.github/a b.md', ref: 'fix/foo' }
  const content = (value: string) => reply(JSON.stringify({
    type: 'file', encoding: 'base64', sha: '123', html_url: 'link', download_url: 'private',
    content: Buffer.from(value).toString('base64'),
  }))
  content('API_KEY=private\n' + '.'.repeat(12000) + '中文')
  const first = await read('file', file) as { nextOffset: number }
  assert.equal(first.nextOffset, 12000)
  assert.doesNotMatch(JSON.stringify(first), /private/)
  assert.deepEqual(args(), ['api', 'repos/owner/project/contents/.github/a%20b.md?ref=fix%2Ffoo', '--method', 'GET'])
  assert.doesNotMatch(JSON.stringify(await read('file', { ...file, offset: 8 })), /private/)
  assert.match(JSON.stringify(await read('file', { ...file, offset: first.nextOffset })), /中文/)
  content('A\0B')
  await assert.rejects(read('file', file), /binary_or_missing/)
  reply('[]')
  await assert.rejects(read('file', file), /file_unavailable/)
})

test('workflow and release reads use explicit IDs, bounded logs and the selected repo', posix, async t => {
  const { args, reply } = fake(t)
  const sha = '1'.repeat(40)
  await read('runs', { sha, limit: 5 })
  assert.deepEqual(args().slice(0, 6), ['run', 'list', '--repo', repo, '--limit', '5'])
  assert.deepEqual(args().slice(-2), ['--commit', sha])
  await read('run', { runId: 102 })
  assert.deepEqual(args().slice(0, 5), ['run', 'view', '102', '--repo', repo])
  assert.match(args().at(-1)!, /jobs/)
  await read('releases')
  assert.deepEqual(args().slice(0, 4), ['release', 'list', '--repo', repo])
  await read('release', { tag: 'v1.0.0-rc.2' })
  assert.deepEqual(args().slice(-2), ['--', 'v1.0.0-rc.2'])
  reply('Earlier\n' + 'x'.repeat(13000) + '\nError: publish failed\nAPI_KEY=private')
  const result = await read('logs', { runId: 102 }) as { truncated: boolean; tail: string }
  assert.deepEqual(args(), ['run', 'view', '--repo', repo, '102', '--log-failed'])
  assert.equal(result.truncated, true)
  assert.equal(result.tail.length, 12000)
  assert.match(result.tail, /publish failed/)
  assert.doesNotMatch(result.tail, /Earlier|private/)
  await read('logs', { jobId: 234 })
  assert.deepEqual(args(), ['run', 'view', '--repo', repo, '--job', '234', '--log'])
  reply('private'.repeat(310000))
  await assert.rejects(read('logs', { jobId: 234 }), { message: 'connector_output_too_large' })
})

test('GitHub reads reject malformed paths, flags and arbitrary API requests before spawning', posix, async t => {
  const { args } = fake(t)
  for (const path of ['/tmp/local', '../a', 'x/../env', 'https://bad', 'x?ref=y', 'x%2f..', 'X:\\local'])
    await assert.rejects(read('file', { path }), /invalid_input/)
  for (const [op, params] of [
    ['api', { endpoint: 'user' }], ['diff', { number: 2, method: 'POST' }], ['reviews', { number: 1, page: 0 }],
    ['file', { path: 'x', ref: '@private' }], ['logs', {}], ['logs', { runId: 3, jobId: 5 }], ['logs', { jobId: -1 }],
    ['run', { runId: '--web' }], ['runs', { sha: '--web' }], ['release', { tag: '--web' }],
    ['releases', { repo: 'https://elsewhere' }], ['release', { tag: 'v1/../../x' }], ['release', { repo: 'a/..' }],
  ] as const) await assert.rejects(read(op, params), /invalid_(input|operation)/)
  assert.deepEqual(args(), [])
})
