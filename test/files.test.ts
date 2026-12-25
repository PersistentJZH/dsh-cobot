import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import {
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test, type TestContext } from 'node:test'
import { gitRemoteKey, Projects, projectPath, repoRemoteKey } from '../src/domain.ts'
import { Files, type Decision, type Source } from '../src/files.ts'
import { State } from '../src/state.ts'
import { tempDirectory } from './temp-directory.ts'

const source: Source = { sessionId: 'abc', start: 2, end: 7, time: 1734312345678, origin: 'user' }
const projectTurn = { ...source, project: 'p1', provider: 'local', taskId: 'task' }

function open(t: TestContext, profile = tempDirectory('memory-')) {
  const state = new State(profile)
  t.after(() => state.db.isOpen && state.close())
  return { state, files: new Files(state), projects: new Projects(state), profile, root: state.directory }
}

test('Markdown carries the source, survives loss of state, and records reads separately', (t) => {
  const { files, root, profile, state } = open(t)
  const meta = { ...source, origin: 'cobot' as const, project: 'p1', taskId: 'task' }
  const session = files.append('p1', 'session', meta, '# Observations\n\nOne\n---\nTwo')
  const note = files.append('p1', 'note', meta, 'Remember: build with pnpm')
  files.append('global', 'candidate', projectTurn, 'May prefer TypeScript\n\n> Use TypeScript here', false)
  assert.deepEqual(files.scopes().sort(), ['global', 'p1'])
  assert.deepEqual(
    files.view('global').entries.map((entry) => entry.kind),
    ['candidate']
  )
  assert.deepEqual(files.view('p1').entries, [session, note])
  assert.equal(files.read('global', session.path), undefined)
  const text = readFileSync(join(root, 'projects/p1', session.path), 'utf8')
  assert.match(text, /^---\n.*"origin":"cobot".*"taskId":"task".*\n---\n# Observations/)
  const view = files.view('p1')
  assert.deepEqual(view.changed, [session.path, note.path])
  assert.equal(files.read('p1', session.path)?.reads, 1)
  assert.equal(files.read('p1', session.path)?.reads, 2)
  assert.ok(files.view('p1').entries[0].lastRead > 0)
  files.publish(view, 'Published once')
  assert.deepEqual(files.view('p1').changed, [])
  state.close()
  const db = readFileSync(join(root, 'state.sqlite'))
  for (const text of ['Published once', 'Observations', 'TypeScript', 'pnpm']) assert.ok(!db.includes(text))
  unlinkSync(join(root, 'state.sqlite'))
  const again = open(t, profile).files
  assert.deepEqual(again.view('p1').entries, [session, note])
  assert.deepEqual(again.view('p1').changed, [])
  assert.equal(again.view('p1').summary, 'Published once')
})

test('only personal candidates store a boolean stated flag, and pending evidence stays out of context', (t) => {
  const { files, root, profile } = open(t)
  const body = 'Prefers pnpm.\n\n> Always use pnpm.'
  const entry = files.append('global', 'candidate', projectTurn, body, false)
  const text = readFileSync(join(root, 'global', entry.path), 'utf8')
  assert.match(text, /"stated":false/)
  assert.equal(text.split('\n---\n')[1], body)
  assert.deepEqual(files.view('global').changed, [entry.path])
  assert.deepEqual(files.context('global'), { summary: '', entries: [] })
  assert.equal(open(t, profile).files.read('global', entry.path)?.stated, false)
  assert.throws(() => files.append('global', 'candidate', projectTurn, body), /invalid_entry/)
  assert.throws(() => files.append('p1', 'candidate', projectTurn, body, true), /invalid_entry/)
  assert.throws(
    () => files.append('global', 'candidate', { ...projectTurn, origin: 'cobot' }, body, true),
    /invalid_entry/
  )
  assert.throws(() => files.append('global', 'note', projectTurn, body, false), /invalid_entry/)
  writeFileSync(join(root, 'global', entry.path), text.replace(',"stated":false', ''))
  assert.deepEqual(files.view('global').skipped, [entry.path])
  assert.equal(files.read('global', entry.path), undefined)
})

test('extraction retries recognize pending and adopted evidence without suppressing another turn', (t) => {
  const { files, profile } = open(t)
  const scope = projectTurn.project
  const group = { ...projectTurn, end: 15 }
  const first = { source: projectTurn, body: 'Prefers pnpm.\n\n> Always use pnpm.', stated: true }
  const second = { ...first, source: { ...projectTurn, start: 8, end: 15 } }
  assert.equal(files.appendExtraction(scope, group, '', [first, first]), 1)
  assert.deepEqual(files.view(scope).entries, [])
  const pending = files.view('global')
  assert.equal(pending.entries.length, 1)
  assert.equal(pending.entries[0].stated, true)
  files.publish(pending, 'Prefers pnpm.', {
    providers: ['local'],
    decisions: [[pending.entries[0].path, 'Prefers pnpm.']],
  })
  const again = open(t, profile).files
  assert.equal(again.appendExtraction(scope, group, '', [first, second]), 1)
  assert.equal(again.appendExtraction(scope, group, 'Summary', [first, second]), 0)
  assert.equal(again.view(scope).entries[0].body, 'Summary')
  const global = again.view('global')
  assert.equal(global.entries.length, 2)
  assert.deepEqual(global.entries.find((e) => e.kind === 'candidate')?.source, second.source)
  again.forget(scope, [projectTurn])
  assert.throws(() => again.appendExtraction(scope, group, '', [first]), /source_blocked/)
})

test('failed session write removes only candidates created during that extraction', (t) => {
  const { files, profile } = open(t)
  const scope = projectTurn.project
  const existing = { source: projectTurn, body: 'First\n\n> First', stated: true }
  const added = { ...existing, body: 'Second\n\n> Second' }
  files.appendExtraction(scope, projectTurn, '', [existing])
  const before = files.view('global')
  const append = files.append.bind(files)
  t.mock.method(files, 'append', (...args: Parameters<typeof append>) => {
    if (args[1] === 'session') {
      assert.equal(files.view('global').entries.length, 2)
      throw new Error('session_write_failed')
    }
    return append(...args)
  })
  assert.throws(() => files.appendExtraction(scope, projectTurn, 'Summary', [existing, added]), /session_write_failed/)
  const resumed = open(t, profile).files
  assert.deepEqual(resumed.view('global'), before)
  assert.deepEqual(resumed.view(scope).entries, [])
})

test('adoption and dismissal consume their own changes, including across summary rollback', (t) => {
  const { files, root, state, profile } = open(t)
  const scope = 'global'
  const keep = files.append(scope, 'candidate', projectTurn, 'Prefers pnpm.\n\n> Always use pnpm.', true)
  const drop = files.append(scope, 'candidate', projectTurn, 'Duplicate.\n\n> Always use pnpm.', false)
  const wait = files.append(scope, 'candidate', projectTurn, 'May prefer Go.\n\n> Use Go.', false)
  files.publish(files.view(scope), 'before')
  assert.equal(files.read(scope, drop.path)?.reads, 1)
  const view = files.view(scope)
  assert.deepEqual(view.changed, [])
  files.publish(view, 'Prefers pnpm.', {
    providers: ['local'],
    decisions: [
      [keep.path, 'Prefers pnpm.'],
      [drop.path, null],
    ],
  })
  const id = files.snapshots(scope)[0]
  const adopted = files.read(scope, keep.path)!
  assert.equal(adopted.kind, 'note')
  assert.equal(adopted.body, 'Prefers pnpm.')
  assert.equal(adopted.evidence, 'Always use pnpm.')
  assert.deepEqual(adopted.source, keep.source)
  assert.doesNotMatch(readFileSync(join(root, scope, keep.path), 'utf8'), /"stated"/)
  assert.equal(existsSync(join(root, scope, drop.path)), false)
  assert.equal(state.db.prepare('SELECT * FROM file_reads WHERE path=?').get(drop.path), undefined)
  const baseline = JSON.parse(readFileSync(join(root, scope, '.baseline.json'), 'utf8'))
  assert.equal(baseline[keep.path], adopted.hash)
  assert.equal(baseline[drop.path], undefined)
  assert.equal(baseline[wait.path], wait.hash)
  assert.deepEqual(files.context(scope), { summary: 'Prefers pnpm.', entries: [] })
  const again = open(t, profile).files
  assert.deepEqual(again.view(scope).changed, [])
  assert.deepEqual(again.view(scope).deleted, [])
  assert.deepEqual(
    again.view(scope).entries.filter((e) => e.kind === 'candidate'),
    [wait]
  )
  again.restore(scope, id)
  assert.deepEqual(again.context(scope), { summary: 'before', entries: [] })
  assert.deepEqual(again.view(scope).changed, [])
  assert.deepEqual(again.view(scope).deleted, [])
  assert.equal(again.read(scope, keep.path)?.kind, 'note')
  assert.equal(again.read(scope, drop.path), undefined)
})

test('a stale, ambiguous or invalid decision cannot publish any candidate changes', (t) => {
  const { files, root } = open(t)
  const scope = 'global'
  const note = files.append(scope, 'note', projectTurn, 'Explicit')
  const entry = files.append(scope, 'candidate', projectTurn, 'Claim\n\n> Evidence', true)
  const view = files.view(scope)
  for (const invalid of [entry.path, note.path, 'notes/missing.md', '../SUMMARY.md']) {
    const decisions: Decision[] = [
      [entry.path, 'Keep.'],
      [invalid, null],
    ]
    assert.throws(() => files.publish(view, 'bad', { decisions }), /unknown_entry/)
  }
  const decisions: Decision[] = [[entry.path, null]]
  assert.throws(() => files.publish(view, 'bad', { deferred: new Set([entry.path]), decisions }), /unknown_entry/)
  assert.deepEqual(files.view(scope), view)
  assert.deepEqual(files.snapshots(scope), [])
  const path = join(root, scope, entry.path)
  writeFileSync(path, readFileSync(path, 'utf8').replace('"stated":true', '"stated":false'))
  assert.throws(() => files.publish(view, 'bad', { decisions }), /stale_view/)
  assert.equal(files.read(scope, entry.path)?.stated, false)
  assert.equal(files.view(scope).summary, '')
})

test('a late manual edit aborts publication and rolls back earlier candidate writes', (t) => {
  const { files, root } = open(t)
  const scope = 'global'
  const first = files.append(scope, 'candidate', projectTurn, 'First\n\n> First', true)
  const second = files.append(scope, 'candidate', projectTurn, 'Second\n\n> Second', false)
  files.publish(files.view(scope), 'before')
  const view = files.view(scope)
  const snapshots = files.snapshots.bind(files)
  t.mock.method(files, 'snapshots', (scope: string) => {
    const path = join(root, scope, second.path)
    writeFileSync(path, readFileSync(path, 'utf8').replace('Second', 'Edited'))
    return snapshots(scope)
  })
  const decisions: Decision[] = [
    [first.path, 'First'],
    [second.path, null],
  ]
  assert.throws(() => files.publish(view, 'bad', { decisions }), /stale_view/)
  const current = files.view(scope)
  assert.equal(current.summary, 'before')
  assert.deepEqual(current.changed, [second.path])
  assert.deepEqual(current.deleted, [])
  assert.equal(files.read(scope, first.path)?.kind, 'candidate')
  assert.match(files.read(scope, second.path)!.body, /Edited/)
})

test('editing the summary during snapshot creation aborts the pending replacement', (t) => {
  const { files, root } = open(t)
  files.publish(files.view('global'), 'original')
  const view = files.view('global')
  const snapshots = files.snapshots.bind(files)
  t.mock.method(files, 'snapshots', (scope: string) => {
    writeFileSync(join(root, scope, 'SUMMARY.md'), 'edited by hand')
    return snapshots(scope)
  })
  assert.throws(() => files.publish(view, 'stale draft'), /stale_view/)
  assert.equal(files.view('global').summary, 'edited by hand')
  assert.deepEqual(files.view('global').changed, ['SUMMARY.md'])
})

test('summary visibility follows its published sources across caches, deletion and rollback', (t) => {
  const { state, root } = open(t)
  let granted = true
  const files = new Files(state, (s) => granted || s.sessionId !== source.sessionId)
  const a = files.append('global', 'note', { ...source, provider: 'first' }, 'private')
  const b = files.append('global', 'note', { ...source, sessionId: 'other', provider: 'second' }, 'public')
  files.publish(files.view('global'), 'private and public')
  assert.equal(files.context('global').summary, 'private and public')
  granted = false
  assert.equal(files.context('global').summary, '')
  assert.equal(files.read('global', a.path, true), undefined)
  assert.equal(files.view('global').entries.find((e) => e.path === a.path)?.reads, 0)
  unlinkSync(join(root, 'global', a.path))
  const revoked = files.view('global')
  assert.equal(revoked.summary, '')
  assert.equal(revoked.rebuild, true)
  assert.equal(revoked.publishedSources?.[a.path].provider, 'first')
  files.publish(revoked, 'public')
  assert.equal(files.context('global').summary, 'public')
  assert.deepEqual(files.view('global').publishedSources, { [b.path]: b.source })
  const id = files.snapshots('global')[0]
  assert.throws(() => files.snapshotSummary('global', id), /snapshot_unavailable/)
  assert.throws(() => files.restore('global', id), /snapshot_unavailable/)
  granted = true
  files.restore('global', id)
  assert.equal(files.context('global').summary, 'private and public')
  files.append('global', 'note', { ...b.source, start: 30, end: 31 }, 'later')
  files.publish(files.view('global'), 'private and public and later')
  granted = false
  assert.equal(files.context('global').summary, '')
})

test('a revoked file outside the restored snapshot cannot block a later publication', (t) => {
  const { state } = open(t)
  let granted = true
  const files = new Files(state, (s) => granted || s.sessionId !== 'b')
  files.append('global', 'note', source, 'A')
  files.publish(files.view('global'), 'A')
  files.append('global', 'note', { ...source, sessionId: 'b' }, 'B')
  files.publish(files.view('global'), 'A B')
  files.restore('global', files.snapshots('global')[0])
  granted = false
  files.append('global', 'note', { ...source, sessionId: 'c' }, 'C')
  files.publish(files.view('global'), 'A C')
  assert.equal(files.context('global').summary, 'A C')
})

test('a published summary without provenance stays hidden until rebuilt', (t) => {
  const { files, root } = open(t)
  files.append('global', 'note', source, 'visible')
  files.publish(files.view('global'), 'old data')
  const path = join(root, 'global', '.baseline.json')
  const baseline = JSON.parse(readFileSync(path, 'utf8'))
  delete baseline.publishedSources
  writeFileSync(path, JSON.stringify(baseline))
  const view = files.view('global')
  assert.equal(view.rebuild, true)
  assert.equal(view.summary, '')
  assert.equal(files.context('global').summary, '')
  files.publish(view, 'rebuilt')
  assert.equal(files.context('global').summary, 'rebuilt')
  assert.throws(() => files.restore('global', files.snapshots('global')[0]), /snapshot_unavailable/)
})

test('publication rejects edits and deletion, leaving pure appends for the next batch', (t) => {
  const { files, profile, root } = open(t)
  const other = open(t, profile).files
  const scope = 'global'
  const session = files.append(scope, 'session', source, 'first')
  const path = join(root, scope, session.path)
  files.publish(files.view(scope), 'before')
  const stale = files.view(scope)
  writeFileSync(path, readFileSync(path, 'utf8').replace('first', 'later'))
  assert.equal(files.view(scope).entries[0].body, 'later')
  assert.throws(() => files.publish(stale, 'bad'), /stale_view/)
  const beforeEdit = files.view(scope)
  writeFileSync(join(root, scope, 'SUMMARY.md'), 'manual')
  assert.throws(() => files.publish(beforeEdit, 'bad'), /stale_view/)
  const userEdit = files.view(scope)
  assert.deepEqual(userEdit.changed, [session.path, 'SUMMARY.md'])
  unlinkSync(path)
  assert.throws(() => files.publish(userEdit, 'bad'), /stale_view/)
  const deletion = files.view(scope)
  assert.deepEqual(deletion.deleted, [session.path])
  const added = other.append(scope, 'note', source, 'new note')
  files.publish(deletion, 'manual kept')
  assert.deepEqual(files.context(scope).entries, [added])
  const retry = files.view(scope)
  assert.deepEqual(retry.changed, [added.path])
  assert.equal(retry.summary, 'manual kept')
  files.publish(retry, 'updated')
  assert.deepEqual(files.view(scope).deleted, [])
})

test('unrecognized Markdown is skipped without disabling valid memory', (t) => {
  const { files, root } = open(t)
  const scope = 'global'
  const first = files.append(scope, 'session', source, 'existing observation')
  files.publish(files.view(scope), 'existing summary')
  const paths = ['sessions/bad.md', 'notes/draft.md', 'notes/todo.md']
  writeFileSync(join(root, scope, paths[0]), '---\n{\n---\nNot finished')
  writeFileSync(join(root, scope, paths[1]), '---\n{"kind":"note"}\n---\nMissing source')
  writeFileSync(join(root, scope, paths[2]), 'Plain Markdown')
  const current = files.view(scope)
  assert.deepEqual(current.skipped, paths)
  assert.equal(current.summary, 'existing summary')
  assert.deepEqual(current.entries, [first])
  assert.deepEqual(current.changed, [])
  for (const path of paths) assert.equal(files.read(scope, path), undefined)
  files.publish(current, 'new summary')
  files.forget(scope, [source])
  const pending = files.view(scope, true)
  assert.deepEqual(pending.skipped, paths)
  files.clean(pending, '', {})
  assert.equal(readFileSync(join(root, scope, paths[2]), 'utf8'), 'Plain Markdown')
})

test('interactive context refreshes pending changes, publication, manual edits and cross-process privacy', (t) => {
  const { files, profile, root } = open(t)
  const scope = 'global'
  const other = open(t, profile).files
  assert.deepEqual(files.context(scope), { summary: '', entries: [] })
  const note = files.append(scope, 'note', source, 'pending')
  assert.deepEqual(files.context(scope).entries, [note])
  const path = join(root, scope, note.path)
  writeFileSync(path, readFileSync(path, 'utf8').replace('pending', 'changed'))
  assert.equal(files.context(scope).entries[0].body, 'changed')
  other.publish(other.view(scope), 'published')
  assert.deepEqual(files.context(scope), { summary: 'published', entries: [] })
  writeFileSync(join(root, scope, 'SUMMARY.md'), 'manual summary')
  assert.equal(files.context(scope).summary, 'manual summary')
  writeFileSync(path, readFileSync(path, 'utf8').replace('changed', 'updated'))
  files.view(scope) // The periodic scan notices an in-place edit of a published file.
  assert.equal(files.context(scope).entries[0].body, 'updated')
  other.forget(scope, [source])
  assert.throws(() => files.context(scope), /cleanup_pending/)
  other.clean(other.view(scope, true), '', {})
  assert.deepEqual(files.context(scope), { summary: '', entries: [] })
  const later = files.append(scope, 'note', { ...source, sessionId: 'later' }, 'new')
  assert.equal(files.context(scope).entries[0].path, later.path)
  unlinkSync(join(root, scope, later.path))
  assert.deepEqual(files.context(scope).entries, [])
})

test('partial publication leaves deferred new and edited inputs for their own provider', (t) => {
  const { files, root } = open(t)
  const scope = 'global'
  const a = files.append(scope, 'note', { ...source, provider: 'a' }, 'first')
  files.publish(files.view(scope), 'A')
  const path = join(root, scope, a.path)
  writeFileSync(path, readFileSync(path, 'utf8').replace('first', 'edited'))
  files.append(scope, 'session', { ...source, provider: 'b' }, 'second')
  const c = files.append(scope, 'session', { ...source, provider: 'c' }, 'third')
  assert.deepEqual(files.view(scope).publishedProviders, ['a'])
  files.publish(files.view(scope), 'A + B', { deferred: new Set([a.path, c.path]) })
  const deferred = files.view(scope)
  assert.deepEqual(deferred.publishedProviders.sort(), ['a', 'b'])
  assert.deepEqual(deferred.changed.sort(), [a.path, c.path].sort())
  files.publish(deferred, 'A edited + B + C')
  assert.deepEqual(files.view(scope).changed, [])
})

test('summary ownership survives deletion, restoration, cleanup and loss of the state database', (t) => {
  const { files, root, profile, state } = open(t)
  const scope = 'global'
  const baseline = () => JSON.parse(readFileSync(join(root, scope, '.baseline.json'), 'utf8'))
  const a = files.append(scope, 'session', { ...source, provider: 'a' }, 'A')
  files.publish(files.view(scope), 'A')
  assert.deepEqual(baseline().publishedProviders, ['a'])
  assert.equal(baseline()[a.path], a.hash)
  unlinkSync(join(root, scope, a.path))
  const b = files.append(scope, 'session', { ...source, provider: 'b' }, 'B')
  assert.deepEqual(files.view(scope).publishedProviders, ['a'])
  files.publish(files.view(scope), 'B', { providers: ['b'] })
  assert.deepEqual(baseline().publishedProviders, ['b'])
  const id = files.snapshots(scope)[0]
  const snap = JSON.parse(readFileSync(join(root, 'snapshots', scope, id + '.json'), 'utf8'))
  assert.deepEqual(snap.publishedProviders, ['a'])
  files.restore(scope, id)
  assert.equal(files.view(scope).summary, 'A')
  assert.deepEqual(files.view(scope).publishedProviders, ['a'])
  assert.equal(baseline()[b.path], b.hash)
  assert.deepEqual(files.view(scope).changed, [])
  const pending = files.append(scope, 'note', { ...source, provider: 'c' }, 'unpublished')
  files.forget(scope, [{ sessionId: 'elsewhere', start: 4, end: 7 }])
  files.clean(files.view(scope, true), 'clean A', {})
  assert.deepEqual(baseline().publishedProviders, ['a'])
  files.forget(scope, [{ sessionId: 'elsewhere', start: 8, end: 9 }])
  files.clean(files.view(scope, true), '', {}, [], { providers: [] })
  assert.deepEqual(baseline().publishedProviders, [])
  state.close()
  unlinkSync(join(root, 'state.sqlite'))
  const view = open(t, profile).files.view(scope)
  assert.deepEqual(view.publishedProviders, [])
  assert.deepEqual(view.changed, [pending.path])
})

test('rollback restores the summary and keeps later append-only files', (t) => {
  const { files } = open(t)
  const scope = 'global'
  for (let i = 1; i <= 7; i++) files.publish(files.view(scope), 'v' + i)
  const ids = files.snapshots(scope)
  assert.equal(ids.length, 5)
  const note = files.append(scope, 'note', source, 'later')
  files.restore(scope, ids[0])
  assert.equal(files.view(scope).summary, 'v6')
  assert.deepEqual(files.view(scope).changed, [note.path])
  files.restore(scope, ids[4])
  assert.equal(files.view(scope).summary, 'v2')
  assert.throws(() => files.restore(scope, '../global/' + ids[0]), /snapshot_unavailable/)
})

test('summary edits are immediate, versioned, and recoverable without consuming other changes', (t) => {
  const { files, profile } = open(t)
  const scope = 'global'
  assert.equal(files.updatedAt(scope), undefined)
  files.publish(files.view(scope), 'Original', { providers: ['local'] })
  assert.ok(files.updatedAt(scope)! > 0)
  assert.equal(files.snapshotSummary(scope, files.snapshots(scope)[0]), '')
  const pending = files.append(scope, 'note', source, 'New')
  const { version } = files.view(scope)
  assert.throws(() => files.edit(scope, version, 'SUMMARY.md', '字'.repeat(2501)), /summary_too_long/)
  assert.throws(
    () => files.edit(scope, version, 'SUMMARY.md', '<!-- cobot-provider:1234567890abcdef -->'),
    /invalid_input/
  )
  files.edit(scope, version, 'SUMMARY.md', '# Manual\n\napiKey=sk-123456789012345')
  const id = files.snapshots(scope)[0]
  assert.equal(files.snapshotSummary(scope, id), 'Original')
  assert.throws(() => files.snapshotSummary(scope, '../' + id), /snapshot_unavailable/)
  assert.equal(files.context(scope).summary, '# Manual\n\napiKey=[REDACTED]')
  assert.throws(() => files.edit(scope, version, 'SUMMARY.md', 'Stale'), /stale_view/)
  assert.throws(() => files.restore(scope, id, version), /stale_view/)
  const resumed = open(t, profile).files
  const now = resumed.view(scope)
  assert.deepEqual(now.changed.sort(), ['SUMMARY.md', pending.path])
  assert.deepEqual(now.publishedProviders, ['local'])
  resumed.restore(scope, id, now.version)
  assert.equal(resumed.context(scope).summary, 'Original')
  assert.deepEqual(resumed.view(scope).changed, [pending.path])
  resumed.publish(resumed.view(scope), '<!-- cobot-provider:1234567890abcdef -->\nLocal')
  assert.throws(() => resumed.edit(scope, resumed.view(scope).version, 'SUMMARY.md', 'Combined'), /invalid_input/)
})

test('the note editor keeps attribution, cleaned status and evidence outside the editable body', (t) => {
  const { files } = open(t)
  const scope = 'global'
  const candidate = files.append(scope, 'candidate', projectTurn, 'Original\n\n> Evidence', true)
  const session = files.append(scope, 'session', { ...source, sessionId: 'other' }, 'Read only')
  const view = files.view(scope)
  assert.deepEqual(files.noteParts(scope, candidate), { body: 'Original', evidence: 'Evidence' })
  for (const path of [candidate.path, session.path, 'notes/unknown.md', '../other.md'])
    assert.throws(() => files.edit(scope, view.version, path, 'forged'), /invalid_input/)
  const request = { sessionId: 'forget', start: 0, end: 2 }
  files.forget(scope, [request], request)
  files.clean(files.view(scope, true), '', { [candidate.path]: 'Existing\n\n> Evidence' })
  files.publish(files.view(scope), 'Existing', { providers: ['local'], decisions: [[candidate.path, 'Existing']] })
  const { version } = files.view(scope)
  for (const body of ['', ' ', 'a'.repeat(4001)])
    assert.throws(() => files.edit(scope, version, candidate.path, body), /invalid_input/)
  const reads = files.read(scope, candidate.path)!.reads
  files.edit(scope, version, candidate.path, 'Updated. password=secret123')
  const [entry] = files.context(scope).entries
  assert.deepEqual(entry.source, projectTurn)
  assert.equal(entry.reads, reads)
  assert.equal(entry.kind, 'note')
  assert.equal(entry.body, 'Updated. password=[REDACTED]')
  assert.deepEqual(files.noteParts(scope, entry), { body: 'Updated. password=[REDACTED]', evidence: 'Evidence' })
  assert.throws(() => files.edit(scope, version, candidate.path, 'Stale'), /stale_view/)
  files.forget(scope, [request], request)
  files.clean(files.view(scope, true), '', { [candidate.path]: 'Updated.' })
  assert.deepEqual(files.noteParts(scope, files.read(scope, candidate.path)!), { body: 'Updated.' })
})

test('discarding a candidate forgets no turn and leaves no baseline change for the organizer', (t) => {
  const { files, state, profile } = open(t)
  const scope = 'global'
  const published = files.append(scope, 'candidate', projectTurn, 'First\n\n> First', false)
  const note = files.append(scope, 'note', projectTurn, 'Keep')
  files.publish(files.view(scope), 'Keep')
  const unpublished = files.append(scope, 'candidate', projectTurn, 'Second\n\n> Second', true)
  const view = files.view(scope)
  assert.throws(() => files.discard(scope, view.version, note.path), /invalid_input/)
  assert.throws(() => files.discard(scope, view.version, '../other.md'), /invalid_input/)
  files.read(scope, published.path)
  files.discard(scope, view.version, published.path)
  assert.equal(state.db.prepare('SELECT * FROM file_reads WHERE path=?').get(published.path), undefined)
  assert.throws(() => files.discard(scope, view.version, unpublished.path), /stale_view/)
  files.discard(scope, files.view(scope).version, unpublished.path)
  const resumed = open(t, profile).files
  const current = resumed.view(scope)
  assert.deepEqual(current.entries, [note])
  assert.deepEqual(current.changed, [])
  assert.deepEqual(current.deleted, [])
  assert.deepEqual(resumed.ranges(scope), [])
  assert.equal(current.summary, 'Keep')
})

test('whole-file erasure survives restart without overriding cleanup of other files from the same turn', (t) => {
  const { files, root, profile } = open(t)
  const scope = 'global'
  const selected = files.append(scope, 'note', source, 'Forget this')
  const other = files.append(scope, 'note', source, 'Keep this')
  const session = files.append(scope, 'session', { ...source, sessionId: 'other' }, 'Also forget')
  files.publish(files.view(scope), 'Before')
  const { version } = files.view(scope)
  const id = files.snapshots(scope)[0]
  files.forget(scope, [selected.source], undefined, selected.path)
  files.forget(scope, [session.source], undefined, session.path)
  files.forget(scope, [{ sessionId: 'private', start: 0, end: Number.MAX_SAFE_INTEGER }])
  files.finishTurn(scope, 'private', 8)
  assert.equal(files.updatedAt(scope), undefined)
  assert.throws(() => files.snapshotSummary(scope, id), /snapshot_unavailable/)
  assert.throws(() => files.edit(scope, version, 'SUMMARY.md', 'Bad'), /cleanup_pending/)
  assert.throws(() => files.discard(scope, version, selected.path), /cleanup_pending/)
  const log = () => readFileSync(join(root, scope, 'forgotten.jsonl'), 'utf8')
  assert.doesNotMatch(log(), /notes\/|sessions\/|Forget this|Keep this|Also forget/)
  const resumed = open(t, profile).files
  resumed.clean(resumed.view(scope, true), 'Keep this', {
    [selected.path]: 'Rewrite selected note',
    [session.path]: 'Rewrite selected session',
    [other.path]: 'Keep this',
  })
  assert.equal(resumed.read(scope, selected.path), undefined)
  assert.equal(resumed.read(scope, session.path), undefined)
  assert.equal(resumed.read(scope, other.path)?.body, 'Keep this')
  assert.deepEqual(resumed.snapshots(scope), [])
  assert.doesNotMatch(log(), /pending|erase/)
})

test('rollback consumes undone publications while retaining unprocessed inputs and user edits', (t) => {
  const { files, root } = open(t)
  const scope = 'global'
  const original = files.append(scope, 'note', source, 'original')
  files.publish(files.view(scope), 'before')
  const undone = files.append(scope, 'session', source, 'undo my publication')
  files.publish(files.view(scope), 'after')
  const id = files.snapshots(scope)[0]
  const pending = files.append(scope, 'note', source, 'not yet processed')
  const path = join(root, scope, original.path)
  writeFileSync(path, readFileSync(path, 'utf8').replace('original', 'edited'))
  files.restore(scope, id)
  assert.equal(files.view(scope).summary, 'before')
  assert.deepEqual(files.view(scope).changed.sort(), [pending.path, original.path].sort())
  assert.equal(files.read(scope, undone.path)?.body, undone.body)
  files.append(scope, 'session', source, 'later work')
  assert.ok(!files.view(scope).changed.includes(undone.path))
})

test('unrelated private turns preserve rollback points even after closing their open ranges', (t) => {
  const { files, profile } = open(t)
  const scope = 'global'
  files.publish(files.view(scope), 'before')
  files.publish(files.view(scope), 'after')
  const ids = files.snapshots(scope)
  files.forget(scope, [{ sessionId: 'other', start: 5, end: Number.MAX_SAFE_INTEGER }])
  assert.deepEqual(files.snapshots(scope), [])
  files.clean(files.view(scope, true), 'after', {})
  files.finishTurn(scope, 'other', 8)
  const restarted = open(t, profile).files
  assert.deepEqual(restarted.snapshots(scope), ids)
  restarted.restore(scope, ids[0])
  assert.equal(restarted.view(scope).summary, 'before')
  assert.throws(() => restarted.append(scope, 'note', { ...source, sessionId: 'other' }, 'blocked'), /source_blocked/)
  const affected = restarted.append(scope, 'note', source, 'private')
  restarted.forget(scope, [source])
  restarted.clean(restarted.view(scope, true), 'before', { [affected.path]: '' })
  assert.deepEqual(restarted.snapshots(scope), [])
})

test('forgetting blocks all copies immediately and survives a restart, including a stale worker', (t) => {
  const { files, root, profile, state } = open(t)
  const scope = 'global'
  const session = files.append(scope, 'session', source, 'Forget this. Keep this.')
  const copy = files.append(scope, 'note', { ...source, start: 3, end: 3 }, 'Forget this.')
  const other = files.append(scope, 'note', { ...source, sessionId: 'other' }, 'Another note')
  files.publish(files.view(scope), 'Forget this.')
  files.publish(files.view(scope), 'Forget this. Keep this.')
  const id = files.snapshots(scope)[0]
  const snap = join(root, 'snapshots', scope, id + '.json')
  const oldSnapshot = readFileSync(snap, 'utf8')
  const oldView = files.view(scope)
  const openTurn = { sessionId: 'current', start: 72, end: Number.MAX_SAFE_INTEGER }
  const request = { sessionId: 'current', start: 72, end: 72 }
  files.forget(scope, [openTurn], request)
  assert.equal(existsSync(snap), false)
  assert.throws(() => files.view(scope), /cleanup_pending/)
  assert.throws(() => files.read(scope, session.path), /cleanup_pending/)
  assert.throws(() => files.publish(oldView, 'bad'), /cleanup_pending/)
  assert.throws(() => files.restore(scope, id), /snapshot_unavailable/)
  state.close()
  unlinkSync(join(root, 'state.sqlite'))
  const restarted = open(t, profile).files
  assert.ok(restarted.pending(scope))
  assert.deepEqual(restarted.requests(scope), [request])
  assert.ok(restarted.blocked(scope).some((range) => range.end === Number.MAX_SAFE_INTEGER))
  assert.deepEqual(restarted.snapshots(scope), [])
  const stale = restarted.view(scope, true)
  restarted.finishTurn(scope, 'current', 93)
  assert.throws(() => restarted.clean(stale, 'bad', {}), /stale_view/)
  restarted.clean(restarted.view(scope, true), 'Keep this.', { [session.path]: 'Keep this.' })
  assert.equal(restarted.pending(scope), false)
  assert.deepEqual(restarted.requests(scope), [])
  assert.equal(restarted.read(scope, session.path)?.body, 'Keep this.')
  assert.equal(restarted.read(scope, copy.path), undefined)
  assert.equal(restarted.read(scope, other.path)?.body, 'Another note')
  assert.equal(restarted.view(scope).summary, '')
  assert.ok(restarted.view(scope).changed.includes(session.path))
  assert.throws(() => restarted.publish(oldView, 'bad'), /stale_view/)
  assert.throws(() => restarted.append(scope, 'session', source, 'bad'), /source_blocked/)
  assert.throws(
    () => restarted.append(scope, 'note', { ...source, sessionId: 'current', start: 90, end: 90 }, 'bad'),
    /source_blocked/
  )
  restarted.append(scope, 'note', { ...source, sessionId: 'current', start: 94, end: 95 }, 'allowed')
  assert.doesNotMatch(readFileSync(join(root, scope, 'forgotten.jsonl'), 'utf8'), /Forget this|Keep this|origin|time/)
  writeFileSync(snap, oldSnapshot)
  assert.throws(() => restarted.restore(scope, id), /snapshot_expired/)
})

test('an interrupted cleanup keeps the scope blocked until all copies are removed', (t) => {
  const { profile, root, files } = open(t)
  const scope = 'global'
  const entry = files.append(scope, 'session', source, 'private')
  files.forget(scope, [source])
  const folder = join(root, 'snapshots', scope)
  mkdirSync(join(folder, '1.json'), { recursive: true })
  assert.throws(() => files.clean(files.view(scope, true), '', {}))
  renameSync(join(folder, '1.json'), join(folder, 'ignored'))
  const resumed = open(t, profile).files
  assert.equal(resumed.pending(scope), true)
  assert.deepEqual(resumed.requests(scope), [])
  assert.equal(resumed.blocked(scope)[0].sessionId, source.sessionId)
  resumed.clean(resumed.view(scope, true), '', {})
  assert.equal(resumed.read(scope, entry.path), undefined)
})

test('memory paths refuse traversal, leaf links and directory links', (t) => {
  const { files, root } = open(t)
  const scope = 'global'
  const entry = files.append(scope, 'session', source, 'private')
  assert.throws(() => files.view('../global'), /invalid_directory/)
  for (const path of ['../' + entry.path, 'notes/../' + entry.path, '/etc/passwd', 'notes/..\\outside.md'])
    assert.equal(files.read(scope, path), undefined)
  const alias = join(root, 'global/sessions/copy.md')
  linkSync(join(root, scope, entry.path), alias)
  assert.throws(() => files.read(scope, entry.path), /unsafe_file/)
  unlinkSync(alias)
  const external = tempDirectory('other-')
  symlinkSync(external, join(root, 'projects/alias'), 'junction')
  assert.throws(() => files.append('alias', 'note', source, 'bad'), /unsafe_directory/)
  assert.deepEqual(readdirSync(external), [])
})

function git(root: string, ...args: string[]) {
  return execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim()
}

function repo(remote?: string) {
  const cwd = tempDirectory('repo-')
  git(cwd, 'init', '--quiet')
  if (remote) git(cwd, 'config', '--local', 'remote.origin.url', remote)
  return cwd
}

test('remote hints normalize transports, omit credentials, distinguish forks, and reject local paths', () => {
  const key = gitRemoteKey('https://github.com/Example/App.git')
  assert.match(key!, /^[a-f0-9]{64}$/u)
  for (const candidate of [
    'git@github.com:example/app.git',
    'ssh://git@github.com:22/Example/App/',
    'git://github.com:9418/Example/App.git',
    'https://user:secret@GITHUB.COM:443/Example/App.git?auth=private',
  ])
    assert.equal(gitRemoteKey(candidate), key)
  for (const candidate of ['https://github.com/Fork/App.git', 'ssh://git@github.com:2222/Example/App'])
    assert.notEqual(gitRemoteKey(candidate), key)
  for (const candidate of [
    '/Users/name/project',
    'C:\\Users\\project',
    'D:/work/project',
    'file:///repo',
    '../repo',
    'ext::helper',
  ])
    assert.equal(gitRemoteKey(candidate), undefined)
  const checkout = repo()
  assert.equal(repoRemoteKey(checkout), undefined)
  git(checkout, 'config', '--local', 'remote.origin.url', 'git@github.com:Example/App')
  assert.equal(repoRemoteKey(checkout), key)
})

test('project IDs survive worktrees, remote moves, and a fresh profile without local bindings', (t) => {
  const { projects, root } = open(t)
  const oldRemote = 'https://user:password@github.com/O/Example.git'
  const newRemote = 'git@example.org:team/renamed.git'
  const cwd = repo(oldRemote)
  const project = projects.resolve(cwd)!
  assert.match(project.id, /^[a-f0-9-]{36}$/)
  const subdir = join(cwd, 'subdir')
  mkdirSync(subdir)
  assert.equal(projects.resolve(subdir)?.id, project.id)
  git(
    cwd,
    '-c',
    'user.name=Fixture',
    '-c',
    'user.email=fixture@example.org',
    '-c',
    'commit.gpgSign=false',
    'commit',
    '--quiet',
    '--allow-empty',
    '-m',
    'init'
  )
  const worktree = join(tempDirectory('trees-'), 'second')
  git(cwd, 'worktree', 'add', '--quiet', '--detach', worktree)
  assert.equal(projects.resolve(worktree)?.id, project.id)
  assert.equal(projects.resolve(worktree)?.root, worktree)
  git(cwd, 'config', '--local', 'remote.origin.url', newRemote)
  assert.equal(projects.resolve(cwd)?.id, project.id)
  const data = readFileSync(join(root, 'projects', project.id, 'project.json'), 'utf8')
  assert.deepEqual(JSON.parse(data).remotes, [gitRemoteKey(oldRemote), gitRemoteKey(newRemote)])
  assert.doesNotMatch(data, /password|github|example|team|renamed/i)
  const next = open(t)
  cpSync(join(root, 'projects'), join(next.root, 'projects'), { recursive: true })
  const checkout = repo(oldRemote)
  assert.deepEqual(next.projects.inspect(checkout), { id: project.id })
  assert.equal(next.projects.boundId(checkout), undefined)
  assert.equal(next.projects.resolve(checkout)?.id, project.id)
  assert.equal(next.projects.resolve(repo(newRemote))?.id, project.id)
  assert.notEqual(next.projects.resolve(repo())?.id, project.id)
})

test('two matching projects require an explicit choice, and a bound checkout stays bound', (t) => {
  const url = 'https://github.com/example/Repo.git'
  const { projects, root } = open(t)
  const first = projects.resolve(repo(url))!
  const another = open(t)
  const second = another.projects.resolve(repo(url))!
  cpSync(join(another.root, 'projects'), join(root, 'projects'), { recursive: true })
  const checkout = repo(url)
  assert.deepEqual(projects.inspect(checkout), { ambiguous: true })
  assert.equal(projects.boundId(checkout), undefined)
  assert.deepEqual(projects.inspect(first.cwd), { id: first.id })
  assert.equal(projects.resolve(checkout), undefined)
  assert.deepEqual(projects.choices(checkout), [first.id, second.id].sort())
  assert.throws(() => projects.bind(checkout, 'not-a-candidate'), /invalid_project_choice/)
  assert.equal(projects.bind(checkout, second.id).id, second.id)
  assert.throws(() => projects.bind(checkout, first.id), /invalid_project_choice/)
  assert.equal(projects.resolve(checkout)?.id, second.id)
  assert.equal(projects.resolve(first.cwd)?.id, first.id)
})

test('a displaced checkout without a remote can be explicitly reconnected', (t) => {
  const { projects, files } = open(t)
  const cwd = tempDirectory('local-checkout-')
  git(cwd, 'init', '--quiet')
  const first = projects.resolve(cwd)!
  files.append(first.id, 'note', source, 'Existing work')
  renameSync(join(cwd, '.git'), join(cwd, 'old-git'))
  git(cwd, 'init', '--quiet')
  assert.notEqual(projects.resolve(cwd)!.id, first.id)
  assert.deepEqual(projects.unbound(cwd), [first.id])
  assert.equal(projects.reconnect(cwd, first.id).id, first.id)
})

test('path-only bindings recover by explicit selection without overwriting new work', (t) => {
  const cwd = tempDirectory('folder-')
  const { projects, root, files } = open(t)
  const project = projects.resolve(cwd)!
  const old = files.append(project.id, 'session', source, 'Recover me')
  const other = open(t)
  cpSync(join(root, 'projects'), join(other.root, 'projects'), { recursive: true })
  const initial = other.projects.resolve(cwd)!
  assert.notEqual(initial.id, project.id)
  assert.deepEqual(other.projects.unbound(cwd), [project.id])
  const used = tempDirectory('in-use-')
  other.files.append(other.projects.resolve(used)!.id, 'note', source, 'New data')
  assert.throws(() => other.projects.reconnect(used, project.id), /invalid_project_choice/)
  const bound = other.projects.reconnect(cwd, project.id)
  assert.equal(bound.id, project.id)
  assert.equal(other.files.read(bound.id, old.path)?.body, 'Recover me')
  assert.deepEqual(other.projects.unbound(cwd), [])
  assert.equal(other.projects.resolve(cwd)?.id, project.id)
  assert.throws(() => projectPath(bound, '../outside'), /invalid_path/)
  git(cwd, 'init', '--quiet')
  assert.equal(other.projects.resolve(cwd)?.git, true)
  assert.notEqual(other.projects.resolve(cwd)?.id, project.id)
})

test('forgetting one turn of a project batch preserves other pending candidates and adopted notes', (t) => {
  const { files, profile } = open(t)
  const scope = projectTurn.project
  const first = { ...projectTurn, start: 2, end: 5 }
  const second = { ...projectTurn, start: 6, end: 9 }
  const third = { ...projectTurn, start: 10, end: 13 }
  const session = files.append(scope, 'session', { ...first, end: third.end }, 'First. Second. Third.')
  const keep = files.append('global', 'candidate', first, 'Keep\n\n> First', false)
  const drop = files.append('global', 'candidate', second, 'Drop\n\n> Second', false)
  const adopted = files.append('global', 'candidate', second, 'Paraphrase\n\n> Second', true)
  const other = files.append('global', 'candidate', third, 'Keep too\n\n> Third', true)
  files.publish(files.view('global'), 'Paraphrase. Keep too.', {
    providers: ['local'],
    decisions: [
      [adopted.path, 'Paraphrase'],
      [other.path, 'Keep too'],
    ],
  })
  const request = { sessionId: 'forget', start: 0, end: 2 }
  files.forget(scope, [request], request)
  files.clean(files.view(scope, true), '', { [session.path]: 'First. Third.' }, [second])
  const resumed = open(t, profile).files
  assert.deepEqual(resumed.blocked('global'), [{ sessionId: second.sessionId, start: second.start, end: second.end }])
  assert.deepEqual(resumed.ranges(scope), [request, ...resumed.blocked('global')])
  assert.throws(() => resumed.context('global'), /cleanup_pending/)
  resumed.clean(resumed.view('global', true), 'Keep too.', {})
  assert.deepEqual(resumed.snapshots('global'), [])
  assert.equal(resumed.read('global', drop.path), undefined)
  assert.equal(resumed.read('global', adopted.path), undefined)
  assert.equal(resumed.read('global', keep.path)?.stated, false)
  assert.equal(resumed.read('global', other.path)?.kind, 'note')
  assert.throws(() => resumed.append('global', 'candidate', second, 'Repeated', true), /source_blocked/)
  resumed.forget(scope, [third])
  resumed.clean(resumed.view(scope, true), '', { [session.path]: 'First.' })
  resumed.clean(resumed.view('global', true), '', {})
  assert.equal(resumed.read('global', other.path), undefined)
  assert.equal(resumed.read('global', keep.path)?.kind, 'candidate')
})

test('project erasure reaches candidates without a session summary and without an exact history hit', (t) => {
  const { files } = open(t)
  const scope = projectTurn.project
  const original = files.append('global', 'candidate', projectTurn, 'Claim\n\n> Evidence', true)
  files.forget(scope, [projectTurn])
  files.clean(files.view(scope, true), '', {})
  files.clean(files.view('global', true), '', {})
  assert.equal(files.read('global', original.path), undefined)

  const later = { ...projectTurn, sessionId: 'later' }
  const summary = files.append(scope, 'session', later, 'Original fact')
  const copy = files.append('global', 'candidate', { ...later, end: 3 }, 'Paraphrase\n\n> Evidence', true)
  const request = { sessionId: 'forget', start: 0, end: 2 }
  files.forget(scope, [request], request)
  files.clean(files.view(scope, true), '', { [summary.path]: '' })
  files.clean(files.view('global', true), '', {})
  assert.equal(files.read('global', copy.path), undefined)
})

test('cleanup rewrites retain stated evidence and the cleaned source remains readable after adoption', (t) => {
  const { files } = open(t)
  const scope = 'global'
  const entry = files.append(scope, 'candidate', projectTurn, 'Keep. Erase.\n\n> Keep. Erase.', false)
  const request = { sessionId: 'forget', start: 0, end: 2 }
  files.forget(scope, [request], request)
  files.clean(files.view(scope, true), '', { [entry.path]: 'Keep.\n\n> Keep.' })
  assert.equal(files.read(scope, entry.path)?.stated, false)
  files.publish(files.view(scope), 'Keep.', { providers: ['local'], decisions: [[entry.path, 'Keep.']] })
  assert.equal(files.read(scope, entry.path)?.body, 'Keep.')
  assert.equal(files.read(scope, entry.path)?.evidence, 'Keep.')
  assert.deepEqual(files.view(scope).changed, [])
})

test('a partial privacy range covers the whole affected session, linked notes and no other turn', (t) => {
  const { files } = open(t)
  const scope = 'global'
  const session = files.append(scope, 'session', source, 'only part of this survives')
  const note = files.append(scope, 'note', { ...source, end: 2 }, 'related')
  const next = files.append(scope, 'note', { ...source, start: 8, end: 11 }, 'next turn')
  files.forget(scope, [{ sessionId: source.sessionId, start: 6, end: 6 }])
  files.clean(files.view(scope, true), '', { [session.path]: 'survives' })
  assert.equal(files.read(scope, note.path), undefined)
  assert.equal(files.read(scope, session.path)?.body, 'survives')
  assert.equal(files.read(scope, next.path)?.body, 'next turn')
  assert.throws(() => files.append(scope, 'note', note.source, 'related'), /source_blocked/)
  files.forget(scope, [next.source])
  files.clean(files.view(scope, true), '', {})
  assert.equal(files.read(scope, session.path)?.body, 'survives')
})

test('a corrupted privacy log blocks injection, reads, writes and rollback', (t) => {
  const { root, files } = open(t)
  const entry = files.append('global', 'note', source, 'private')
  files.publish(files.view('global'), 'private')
  const snap = files.snapshots('global')[0]
  writeFileSync(join(root, 'global', 'forgotten.jsonl'), '{"sessionId":"abc"')
  assert.throws(() => files.view('global'))
  assert.throws(() => files.read('global', entry.path))
  assert.throws(() => files.append('global', 'note', source, 'duplicate'))
  assert.throws(() => files.restore('global', snap))
})

test('erasing a published source cannot expose a stale summary while rebuilding from survivors', (t) => {
  const { files } = open(t)
  const personal = () => files.view('global')
  const first = files.append('global', 'note', source, 'Default to pnpm')
  const other = files.append('global', 'note', { ...source, sessionId: 'other' }, 'Keep this')
  files.publish(personal(), 'Default to pnpm. Keep this.')
  files.forget('global', [source])
  const cleaned = files.clean(files.view('global', true), 'Default to pnpm. Keep this.', { [first.path]: '' })
  assert.equal(cleaned.rebuild, true)
  assert.equal(files.context('global').summary, '')
  assert.deepEqual(personal().changed, [other.path])
  assert.deepEqual(personal().deleted, [])
  files.publish(personal(), 'Keep this')
  files.forget('global', [other.source])
  files.clean(files.view('global', true), 'A different wording of the deleted information', {})
  assert.equal(files.context('global').summary, '')
  assert.deepEqual(personal().entries, [])
})

test('crash recovery rolls back publication and restore before another reader can see torn provenance', t => {
  for (const restoring of [false, true]) {
    for (const stage of ['.publication.json', 'SUMMARY.md', '.baseline.json', ...(restoring ? [] : ['candidate'])]) {
      const { state, files, profile } = open(t)
      files.publish(files.view('global'), 'safe')
      const entry = files.append('global', 'candidate', projectTurn, 'restricted\n\n> restricted', true)
      const args = [fileURLToPath(new URL('publication-crash.mjs', import.meta.url)), profile, 'global',
        stage === 'candidate' ? basename(entry.path) : stage]
      if (restoring) {
        files.publish(files.view('global'), 'restricted', { decisions: [[entry.path, 'restricted']] })
        files.publish(files.view('global'), 'another')
        const [restricted, clean] = files.snapshots('global')
        files.restore('global', clean)
        args.push(restricted)
      }
      const before = files.view('global')
      const child = spawnSync(process.execPath, args, { encoding: 'utf8' })
      assert.equal(child.status, 79, child.stderr)
      const denied = new Files(state, () => false)
      assert.doesNotMatch(denied.context('global').summary, /restricted/)
      assert.equal(denied.read('global', entry.path), undefined)
      assert.deepEqual(files.view('global'), before)
      assert.equal(existsSync(join(state.directory, 'global', '.publication.json')), false)
    }
  }
})

test('a second personal erasure of the same turn invalidates prior local rewrites and in-flight cleanup', t => {
  const { files } = open(t)
  const project = projectTurn.project
  const copy = files.append(project, 'note', projectTurn, 'name and signature')
  const personal = files.append('global', 'note', projectTurn, 'name and signature')
  files.forget(project, [projectTurn])
  files.clean(files.view(project, true), '', { [copy.path]: 'signature' })
  files.clean(files.view('global', true), '', { [personal.path]: 'signature' })
  assert.equal(files.read(project, copy.path)?.body, 'signature')
  files.publish(files.view(project), 'signature')
  files.forget(project, [projectTurn])
  const stale = files.view(project, true)
  files.forget('global', [projectTurn])
  files.clean(files.view('global', true), '', {})
  assert.throws(() => files.clean(stale, 'signature', { [copy.path]: 'signature' }), /stale_view/)
  files.clean(files.view(project, true), null, {})
  assert.equal(files.read(project, copy.path), undefined)
  assert.equal(files.context(project).summary, '')
})

test('a copied project file with another project in its source stays outside the library', t => {
  const { files, root } = open(t)
  const note = files.append(projectTurn.project, 'note', projectTurn, 'scoped')
  files.view('other')
  cpSync(join(root, 'projects', projectTurn.project, note.path), join(root, 'projects/other', note.path))
  assert.deepEqual(files.view('other').skipped, [note.path])
  assert.equal(files.read('other', note.path), undefined)
  assert.deepEqual(files.context('other').entries, [])
})

test('cached search rechecks permissions, edits and global masks before returning a page', t => {
  const { files, root } = open(t)
  const scope = projectTurn.project
  const first = files.append(scope, 'note', projectTurn, 'target password=hidden')
  const later = files.append(scope, 'note', { ...projectTurn, sessionId: 'other', time: source.time + 1 }, 'target 2')
  assert.deepEqual(files.search(scope, 'TARGET', 0).map(e => e.path), [later.path, first.path])
  assert.equal(files.search(scope, 'target', 1)[0].excerpt, 'target password=[REDACTED]')
  assert.deepEqual(files.search(scope, 'hidden', 0), [])
  assert.deepEqual(files.search(scope, 'target', 0, () => false), [])
  const file = join(root, 'projects', scope, first.path)
  writeFileSync(file, readFileSync(file, 'utf8').replace('target', 'updated'))
  assert.deepEqual(files.search(scope, 'target', 0).map(e => e.path), [later.path])
  assert.equal(files.search(scope, 'updated', 0)[0].path, first.path)
  files.forget('global', [projectTurn])
  assert.deepEqual(files.search(scope, 'updated', 0), [])
  assert.equal(files.search(scope, 'target', 0)[0].path, later.path)
})
