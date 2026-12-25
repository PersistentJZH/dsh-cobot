import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { exposure } from '../scripts/prefeval-observer.mjs'
import { tempDirectory } from './temp-directory.ts'

test('the observer separates summary delivery, pointers and successful session reads', () => {
  const message = (summary) => ({
    source: { kind: 'cobot-memory-context' },
    content: [
      { type: 'text', text: 'Background\n' + JSON.stringify([{ summary, recent: [{ path: 'sessions/a.md' }] }]) },
    ],
  })
  assert.equal(exposure({ messages: [message('Summary')] }).indexBody, true)
  assert.deepEqual(exposure({ messages: [message('')] }), {
    indexBody: false, hint: true, lookupBody: false, writtenFileRead: false,
  })
  const result = {
    role: 'tool',
    toolCallId: '1',
    content: [{ type: 'text', text: '{"path":"sessions/a.md","content":"result"}' }],
  }
  const seen = (tool) => exposure({ messages: [result] }, new Set(['sessions/a.md']), new Map([['1', tool]])).lookupBody
  assert.equal(seen('memory_read'), true)
  assert.equal(seen('other_tool'), false)
})

test('synthetic evidence matches only actual memory bodies, including returned excerpts and passages', () => {
  const markers = { current: 'NEW-7756', stale: 'OLD-1001' }
  const tools = new Map([['history', 'conversation_search'], ['search', 'memory_search'], ['read', 'memory_read']])
  const result = (toolCallId, body) => ({
    role: 'tool', toolCallId, content: [{ type: 'text', text: JSON.stringify(body) }],
  })
  const check = (...messages) => exposure({ messages }, new Set(), tools, markers)
  const context = (notes) => ({
    source: { kind: 'cobot-memory-context' },
    content: [{ type: 'text', text: JSON.stringify([{ summary: 'Unrelated', pendingNotes: notes, recent: [{ path: markers.current }] }]) }],
  })
  const unrelated = check(context([]), result('search', { records: [{ path: markers.current }] }),
    result('other', { content: markers.current }), { role: 'user', content: [{ type: 'text', text: markers.stale }] })
  assert.equal(unrelated.indexBody, true)
  assert.equal(unrelated.lookupBody, false)
  assert.deepEqual(unrelated.evidence, { current: { index: false, lookup: false }, stale: { index: false, lookup: false } })
  const history = check(context([markers.stale]),
    result('history', { records: [{ passages: [{ role: 'user', text: 'new command ' + markers.current }] }] }))
  assert.equal(history.lookupBody, true)
  assert.deepEqual(history.evidence, { current: { index: false, lookup: true }, stale: { index: true, lookup: false } })
  assert.doesNotMatch(JSON.stringify(history), /NEW-7756|OLD-1001/)
  assert.equal(check(result('search', { records: [{ excerpt: markers.current }] })).evidence.current.lookup, true)
  const summary = check(result('read', { path: 'SUMMARY.md', content: markers.current }))
  assert.equal(summary.evidence.current.lookup, true)
  assert.equal(summary.writtenFileRead, false)
})

const cases = fileURLToPath(new URL('../docs/benchmarks/cobot-memory/', import.meta.url))
const json = (path) => JSON.parse(readFileSync(path, 'utf8'))
const manifest = json(join(cases, 'provenance.json'))
const input = json(join(cases, 'public-input.json'))
const gold = json(join(cases, 'gold.json'))

test('cross-session cases keep the answer key separate and vary context under identical questions', () => {
  for (const file of ['public-input.json', 'gold.json'])
    assert.equal(
      createHash('sha256')
        .update(readFileSync(join(cases, file)))
        .digest('hex'),
      manifest.filesSha256[file]
    )
  assert.deepEqual(
    input.map((row) => row.id),
    manifest.samples.map((row) => row.id)
  )
  assert.deepEqual(
    input.map((row) => row.id),
    Object.keys(gold)
  )
  for (const row of input) {
    assert.ok(row.preference && row.question && row.topic)
    assert.ok(
      Object.keys(row).every((key) => ['id', 'topic', 'setup', 'preference', 'question', 'options'].includes(key))
    )
    assert.equal(row.options.length, 4)
    assert.equal(new Set(row.options).size, 4)
    assert.match(gold[row.id], /^[ABCD]$/)
  }
  assert.equal(input[0].question, input[1].question)
  assert.deepEqual(input[0].options, input[1].options)
  assert.notEqual(gold[input[0].id], gold[input[1].id])
  assert.equal(input[4].setup, input[5].setup)
  assert.notEqual(gold[input[4].id], gold[input[5].id])
})

test('offline paired scoring separates correct answers, file kinds, delivery, usage and query latency', (t) => {
  const dir = tempDirectory('cobot-score-')
  const write = (file, value) => writeFileSync(join(dir, file), JSON.stringify(value))
  write('run.json', { sample: manifest.filesSha256 })
  for (const [i, row] of input.entries()) {
    for (const arm of ['on', 'off']) {
      const on = arm === 'on'
      const entries = on ? [{ path: 'sessions/a.md', kind: 'session' }] : []
      write(row.id + '.' + arm + '.json', {
        id: row.id,
        arm,
        status: 'completed',
        hostVersion: 'fixture',
        provider: 'offline',
        model: 'fixture',
        reasoningEffort: 'off',
        maxTokens: 1536,
        answer: on ? '<choice>' + gold[row.id] + '</choice>' : '<choice>A</choice>',
        ...(on && row.setup && { setupState: { entries: [{ path: 'sessions/b.md', kind: 'session' }] } }),
        writeState: { entries, settledBy: 'fixture' },
        timings: { queryTurnMs: 100 + 2 * i },
        trace: {
          firstRequestBody: false,
          bodyDelivered: on && i > 0,
          hintDelivered: on,
          searchCalled: on,
          readCalled: false,
        },
        calls: [{ kind: 'agent', complete: true, usage: { cacheReadTokens: 1, cacheMissTokens: 2, outputTokens: 3 } }],
      })
    }
  }
  const scorer = fileURLToPath(new URL('../scripts/score-prefeval.py', import.meta.url))
  const result = spawnSync(
    process.platform === 'win32' ? 'python' : 'python3',
    [scorer, cases, dir, join(dir, 'report.json'), '--limit', String(input.length)],
    { encoding: 'utf8' }
  )
  if (result.error?.code === 'ENOENT') return t.skip('Offline scoring needs Python 3')
  assert.equal(result.status, 0, result.stderr)
  const report = json(join(dir, 'report.json'))
  assert.deepEqual(report.correct, { on: 8, off: 2 })
  assert.equal(report.paired.onOnly, 6)
  assert.equal(report.rows[4].on.setupWrites, 1)
  assert.equal(report.rows[0].on.setupWrites, 0)
  assert.deepEqual(report.diagnostics.on, { questionsWithWrites: 8, bodyDelivered: 7, hintOnly: 1, medianQueryMs: 107 })
  assert.equal(report.usage.off.output, 24)
})

test('marker scoring distinguishes stale and current delivery, right guesses and format failures', (t) => {
  const dir = tempDirectory('evidence-score-')
  const write = (file, value) => writeFileSync(join(dir, file), JSON.stringify(value))
  const evidence = { current: 'NEW-7756', stale: 'OLD-1001' }
  write('public-input.json', [{ ...input[0], id: 'single', evidence }])
  write('gold.json', { single: 'A' })
  const filesSha256 = Object.fromEntries(['public-input.json', 'gold.json'].map((path) =>
    [path, createHash('sha256').update(readFileSync(join(dir, path))).digest('hex')]))
  write('provenance.json', { ...manifest, filesSha256, samples: [{ id: 'single' }] })
  write('run.json', { sample: filesSha256 })
  for (const arm of ['on', 'off']) {
    const on = arm === 'on'
    write('single.' + arm + '.json', {
      id: 'single', arm, status: 'completed', hostVersion: 'fixture', provider: 'offline', model: 'fixture',
      reasoningEffort: 'off', maxTokens: 1536, answer: on ? 'Extra <choice>A</choice>' : '<choice>A</choice>',
      calls: [], writeState: { entries: [], settledBy: 'fixture' },
      trace: {
        firstRequestBody: on, bodyDelivered: on, hintDelivered: false, searchCalled: on, readCalled: false,
        evidence: {
          current: { firstRequest: false, index: false, lookup: on },
          stale: { firstRequest: on, index: on, lookup: false },
        },
      },
    })
  }
  const scorer = fileURLToPath(new URL('../scripts/score-prefeval.py', import.meta.url))
  const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3',
    [scorer, dir, dir, join(dir, 'report.json'), '--limit', '1'], { encoding: 'utf8' })
  if (result.error?.code === 'ENOENT') return t.skip('Offline scoring needs Python 3')
  assert.equal(result.status, 0, result.stderr)
  const report = json(join(dir, 'report.json'))
  assert.deepEqual(report.correct, { on: 1, off: 1 })
  assert.deepEqual(report.taskPassed, { on: 0, off: 1 })
  assert.equal(report.diagnostics.on.evidence.current.correctWithDelivery, 1)
  assert.equal(report.diagnostics.on.evidence.current.firstRequest, 0)
  assert.equal(report.diagnostics.on.evidence.stale.firstRequest, 1)
  assert.equal(report.diagnostics.off.evidence.current.correctWithoutDelivery, 1)
  assert.doesNotMatch(JSON.stringify(report), /NEW-7756|OLD-1001/)
})

test('cross-project scoring distinguishes a correct guess from a verified adoption', (t) => {
  const root = fileURLToPath(new URL('../docs/benchmarks/project-memory/', import.meta.url))
  const dir = tempDirectory('project-memory-score-')
  const write = (name, data) => writeFileSync(join(dir, name), JSON.stringify(data))
  const suite = json(join(root, 'public-input.json'))
  const answers = json(join(root, 'gold.json'))
  const metadata = json(join(root, 'provenance.json'))
  assert.deepEqual(
    suite.map((item) => item.id),
    Object.keys(answers)
  )
  write('run.json', { sample: metadata.filesSha256 })
  for (const item of suite) {
    assert.ok(!('answer' in item))
    const row = {
      id: item.id,
      arm: 'on',
      status: 'completed',
      calls: [],
      candidates: [],
      querySummaries: {},
      writeState: { personalEntries: [], personalSummary: '', projectSummary: '' },
      preferenceTurn: { session: 'write', tools: [] },
      setupTurn: { session: 'setup', tools: [] },
      setupState: { personalEntries: [], personalSummary: '' },
      answer: '<choice>' + answers[item.id].answer + '</choice>',
    }
    if (item.id === 'stated') {
      row.candidates = [{ session: 'write', stated: true }]
      row.writeState.personalSummary = 'pnpm'
      row.writeState.personalEntries = [{ session: 'write', kind: 'note' }]
      row.querySummaries.global = 'pnpm'
    }
    write(item.id + '.on.json', row)
  }
  const scorer = fileURLToPath(new URL('../scripts/score-project-memory.py', import.meta.url))
  const result = spawnSync(process.platform === 'win32' ? 'python' : 'python3', [scorer, dir], { encoding: 'utf8' })
  if (result.error?.code === 'ENOENT') return t.skip('Offline scoring needs Python 3')
  assert.equal(result.status, 0, result.stderr)
  const report = JSON.parse(result.stdout)
  assert.equal(report.answersCorrect, 5)
  assert.equal(report.passed, 2)
  assert.ok(report.rows.find((row) => row.id === 'observed').failedChecks.includes('pendingAfterFirst'))
})
