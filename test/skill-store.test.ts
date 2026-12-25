import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import type { Source } from '../src/files.ts'
import type { Host } from '../src/host.ts'
import { ProjectMemory } from '../src/service.ts'
import { SkillStore } from '../src/skill-store.ts'
import { tempDirectory } from './temp-directory.ts'

const name = 'cobot-learned-release-check'
const skill = { name, description: 'Before a release: check the package', body: '1. Run tests.\n2. Check the tarball.' }
const source = (sessionId: string, taskId?: string): Source => ({
  sessionId, taskId, origin: 'user', start: 2, end: 7, time: 101, provider: 'local',
})

async function setup(t: TestContext) {
  const denied = new Set<string>()
  const services: Record<string, unknown> = {
    remoteAccess: { allows: ({ id, kind }: { id?: string; kind: string }) => !denied.has(id ?? kind) },
  }
  const ctx = { agents: new Map(), get: (id: string) => services[id], logger: { warn() {} } } as unknown as Host
  const memory = new ProjectMemory(ctx, tempDirectory('skill-profile-'), async () => assert.fail('no model needed'))
  t.after(() => memory.close())
  const project = memory.project(tempDirectory('skill-project-'))!.id
  const { skills, state } = memory
  assert.equal(memory.settings().skillsEnabled, false)
  await memory.update({ skillsEnabled: true })
  const view = (scope = project) => skills.list(scope)[0]
  const change = (op: string, fields: object = {}, scope = project) =>
    skills.change(scope, { op, name, version: view(scope)?.version, ...fields })
  const dir = join(state.directory, 'projects', project)
  const active = join(dir, 'skills', name, 'SKILL.md')
  const draft = join(dir, 'skill-drafts', name, 'SKILL.md')
  const history = join(dir, 'skill-history', name)
  return { memory, skills, project, change, view, active, draft, history, denied, services }
}

test('owner-created skills are active in the chosen scope and keep their identity across edits only', async t => {
  const { memory, skills, project, active, view, change } = await setup(t)
  change('create', { ...skill, name: 'release-check' })
  const { id } = view()
  assert.ok(id)
  assert.equal(view().mode, 'auto')
  assert.equal(view().name, name)
  assert.deepEqual(view().active?.sources, [])
  assert.equal(view().draft, undefined)
  assert.equal(skills.list(project, true)[0].active?.body, skill.body)
  assert.ok(existsSync(active))
  assert.throws(() => change('create', { ...skill, body: 'Replace' }), /conflict/)
  change('create', { ...skill, mode: 'manual' }, 'global')
  assert.equal(view('global').mode, 'manual')
  assert.notEqual(view('global').id, id)
  change('approve', { body: 'Update' })
  change('mode', { mode: 'off' })
  assert.equal(view().id, id)
  change('restore', { index: 0 })
  assert.equal(new SkillStore(memory).list(project)[0].id, id)
  assert.equal(view().active?.body, skill.body)
  change('remove')
  change('create', skill)
  assert.notEqual(view().id, id)
})

test('manual creation respects write access, validation and existing drafts or files', async t => {
  const { memory, skills, project, services, change, active } = await setup(t)
  const create = (fields = {}) => change('create', { ...skill, ...fields })
  for (const fields of [{ name: '../test' }, { mode: 'foo' }, { body: ' ' }, { description: 'a\nb' }])
    assert.throws(() => create(fields), /invalid_input/)
  await memory.update({ skillsEnabled: false })
  assert.throws(() => create(), /unavailable/)
  await memory.update({ skillsEnabled: true })
  services.sandboxPolicy = { resolve: () => ({ mode: 'read-only' }) }
  assert.throws(() => create(), /read_only/)
  delete services.sandboxPolicy
  skills.propose(project, skill, source('writer'), false)
  assert.throws(() => create(), /conflict/)
  change('dismiss')
  mkdirSync(dirname(active), { recursive: true })
  writeFileSync(active, 'Unreviewed local file')
  assert.throws(() => create(), /conflict/)
  assert.equal(readFileSync(active, 'utf8'), 'Unreviewed local file')
})

test('automatic suggestions use independent tasks, a single provider and an explicit approval', async t => {
  const { memory, skills, project, active, draft, view, change, denied } = await setup(t)
  const tasks: Record<string, string> = { a: 'one', b: 'one', c: 'two', d: 'three', e: 'four' }
  memory.cobot = {
    isCoBot: () => false, workspace: () => undefined, taskId: (id: string) => tasks[id], close: async () => {},
    changed: async () => {},
  } as unknown as ProjectMemory['cobot']
  skills.propose(project, skill, source('a', 'one'), true)
  skills.propose(project, skill, source('b', 'one'), true)
  assert.deepEqual(skills.names(project, 'other'), [])
  skills.propose(project, skill, { ...source('c', 'two'), provider: 'other' }, true)
  assert.deepEqual(skills.list(project), [])
  assert.deepEqual(skills.names(project, 'local'), [name])
  assert.ok(!existsSync(draft))
  const observed = { ...skill, body: 'Run tests and inspect the generated files.' }
  skills.propose(project, observed, source('c', 'two'), true)
  assert.deepEqual(skills.names(project, 'other'), [])
  assert.equal(view().draft?.body, observed.body)
  assert.deepEqual(view().draft?.sources.map(s => s.sessionId), ['a', 'c'])
  assert.ok(view().draft?.automatic)
  assert.ok(existsSync(draft) && !existsSync(active))
  denied.add('a')
  assert.deepEqual(skills.list(project), [])
  assert.deepEqual(skills.names(project, 'local'), [])
  denied.clear()
  await memory.update({ skillsEnabled: false })
  assert.equal(view(), undefined)
  await memory.update({ skillsEnabled: true })
  change('approve', { body: skill.body, mode: 'manual' })
  assert.equal(view().mode, 'manual')
  assert.equal(view().active?.body, skill.body)
  assert.ok(!existsSync(draft))
  assert.equal(readFileSync(active, 'utf8'),
    '---\nname: ' + name + '\ndescription: ' + JSON.stringify(skill.description) + '\n---\n\n' + skill.body + '\n')
  const raw = memory.state.db.prepare('SELECT data FROM learned_skills').get()!
  assert.ok(!String(raw.data).includes('tarball'))
  assert.deepEqual(new SkillStore(memory).list(project)[0], view())
  skills.propose(project, observed, source('a', 'one'), true)
  skills.propose(project, observed, source('d', 'three'), true)
  assert.equal(view().draft, undefined)
  skills.propose(project, observed, source('e', 'four'), true)
  assert.equal(view().draft?.body, observed.body)
  assert.equal(view().active?.body, skill.body)
  await memory.update({ skillsEnabled: false })
  assert.equal(view(), undefined)
  assert.deepEqual(skills.list(project, true), [])
  assert.deepEqual(skills.suggestions(), [])
  await memory.update({ skillsEnabled: true })
  assert.equal(view().draft?.body, observed.body)
  assert.equal(view().active?.body, skill.body)
  change('dismiss')
  assert.equal(view().draft, undefined)
  assert.equal(view().active?.body, skill.body)
})

test('steps survive a rename, unrelated same-name workflows require their own evidence', async t => {
  const { skills, project, view } = await setup(t)
  const migration = { name, description: 'Check a database migration', body: 'Back up. Verify rollback.' }
  skills.propose(project, skill, source('package'), true)
  skills.propose(project, migration, source('db'), true)
  assert.deepEqual(skills.suggestions(), [])
  skills.propose(project, { ...skill, name: name + '-alias', body: '- Run tests.\n- Check the tarball.' }, source('again'), true)
  assert.equal(view().name, name)
  assert.deepEqual(view().draft?.sources.map(s => s.sessionId), ['package', 'again'])
  assert.equal(view().active, undefined)
  assert.ok(!('steps' in view().draft!.sources[0]))
})

test('a revoked first observation cannot strand subsequent independent tasks', async t => {
  const { skills, project, view, denied } = await setup(t)
  skills.propose(project, skill, source('a'), true)
  denied.add('a')
  skills.propose(project, skill, source('b'), true)
  assert.equal(view(), undefined)
  skills.propose(project, skill, source('c'), true)
  assert.deepEqual(view().draft?.sources.map(s => s.sessionId), ['b', 'c'])
})

test('a recent candidate after the eighth name remains discoverable under a bounded prompt', async t => {
  const { skills, project } = await setup(t)
  for (let i = 0; i < 30; i++)
    skills.propose(project, { ...skill, name: name + '-' + i, body: skill.body + ' Step ' + i },
      { ...source('test-' + i), time: 1000 + i }, true)
  const hints = skills.names(project, 'local')
  assert.equal(hints[0], name + '-29')
  assert.ok(hints.length > 8 && JSON.stringify(hints).length <= 641)
  skills.propose(project, { ...skill, name: name + '-renamed', body: skill.body + ' Step 0' }, source('extra'), true)
  assert.equal(skills.suggestions()[0].name, name + '-0')
})

test('losing access to an update leaves the approved skill under owner control', async t => {
  const { skills, project, view, change, denied } = await setup(t)
  skills.propose(project, skill, source('writer'), false)
  change('approve')
  skills.propose(project, { ...skill, body: 'Revised steps' }, source('other'), false)
  denied.add('other')
  assert.equal(view().active?.body, skill.body)
  assert.equal(view().draft, undefined)
  change('mode', { mode: 'off' })
  assert.equal(view().mode, 'off')
})

test('manual drafts, edits, rollback, use counters and deletion obey the review version', async t => {
  const { memory, skills, project, active, draft, history, view, change } = await setup(t)
  let changed = 0
  skills.changed = () => { changed++ }
  skills.propose(project, skill, source('writer'), false)
  assert.ok(!view().draft?.automatic)
  assert.equal(changed, 1)
  assert.throws(() => change('approve', { version: 'expired' }), /conflict/)
  change('approve')
  assert.equal(changed, 2)
  const version = view().version
  skills.used(project, name)
  assert.equal(view().uses, 1)
  assert.ok(view().lastUsed)
  assert.equal(view().version, version)
  change('mode', { mode: 'off' })
  assert.throws(() => change('approve', { version, body: 'old form' }), /conflict/)
  skills.used(project, name)
  assert.equal(view().uses, 1)
  change('mode', { mode: 'auto' })
  for (let i = 1; i <= 7; i++) change('approve', { body: 'Revision ' + i })
  assert.deepEqual(view().history.map(r => r.body), [6, 5, 4, 3, 2].map(n => 'Revision ' + n))
  assert.equal(readdirSync(history).length, 5)
  assert.throws(() => change('restore', { index: 5 }), /invalid_input/)
  change('restore', { index: 1 })
  assert.equal(view().active?.body, 'Revision 5')
  assert.equal(view().history[0].body, 'Revision 7')
  assert.equal(view().history.length, 5)
  skills.propose(project, skill, source('update'), false)
  assert.ok(existsSync(draft))
  assert.throws(() => change('approve', { personal: true }), /invalid_input/)
  change('remove')
  assert.ok(!existsSync(active) && !existsSync(draft) && !existsSync(history))
  assert.deepEqual(skills.list(project), [])
})

test('provider changes never combine observations or strand a workflow on its first provider', async t => {
  const { skills, project, view } = await setup(t)
  skills.propose(project, skill, source('first'), true)
  skills.propose(project, skill, { ...source('second'), provider: 'new' }, true)
  assert.equal(view(), undefined)
  skills.propose(project, skill, { ...source('third'), provider: 'new' }, true)
  assert.deepEqual(view().draft?.sources.map(s => s.sessionId), ['second', 'third'])
  assert.deepEqual(skills.names(project, 'local'), [])
})

test('a corrupt old version cannot silently change the selected rollback or hide the active approval', async t => {
  const { view, change, skills, project, history } = await setup(t)
  skills.propose(project, skill, source('author'), false)
  change('approve')
  change('approve', { body: 'Revision 2' })
  const { version } = view()
  writeFileSync(join(history, readdirSync(history)[0]), 'Unexpected content')
  assert.equal(view().active?.body, 'Revision 2')
  assert.deepEqual(view().history, [])
  assert.throws(() => change('restore', { index: 0, version }), /conflict/)
  change('mode', { mode: 'off' })
  assert.equal(view().mode, 'off')
})

test('edited files need fresh approval and a stale draft cannot be approved', async t => {
  const { skills, project, view, draft, change, active } = await setup(t)
  skills.propose(project, skill, source('writer'), false)
  const version = view().version
  writeFileSync(draft, readFileSync(draft, 'utf8') + '\nNew step.')
  assert.throws(() => change('approve', { version }), /conflict/)
  change('approve')
  assert.match(view().active!.body, /New step/)
  writeFileSync(active, readFileSync(active, 'utf8') + '\nReview this change.')
  assert.equal(view().active, undefined)
  assert.equal(view().canPromote, false)
  assert.equal(view().draft?.external, true)
  assert.match(view().draft!.body, /Review this change/)
  change('approve')
  assert.match(view().active!.body, /Review this change/)
  assert.equal(view().draft, undefined)
})

test('promoted skills retain project permissions, session authorizations and erasure dependencies', async t => {
  const { memory, skills, project, view, change, denied, services, draft } = await setup(t)
  const writer = source('writer')
  skills.propose(project, skill, writer, false)
  assert.equal(view().canPromote, true)
  services.sandboxPolicy = { resolve: () => ({ mode: 'read-only' }) }
  assert.throws(() => change('approve', { personal: true }), /read_only/)
  delete services.sandboxPolicy
  change('approve', { personal: true })
  assert.ok(!existsSync(draft))
  assert.equal(view(), undefined)
  assert.equal(view('global').active?.sources[0].project, project)
  const file = join(memory.state.directory, 'global', 'skills', name, 'SKILL.md')
  assert.ok(existsSync(file))
  change('approve', { body: 'Second version' }, 'global')
  memory.enable(project, false)
  assert.equal(view('global'), undefined)
  memory.enable(project, true)
  denied.add(writer.sessionId)
  assert.equal(view('global'), undefined)
  denied.clear()
  await memory.update({ skillsEnabled: false })
  assert.equal(view('global'), undefined)
  await memory.update({ skillsEnabled: true })
  assert.equal(view('global').history.length, 1)
  memory.files.forget(project, [writer])
  assert.equal(view('global'), undefined)
  skills.purge()
  assert.ok(!existsSync(file))
  assert.ok(!existsSync(join(memory.state.directory, 'global', 'skill-history', name)))
  assert.deepEqual(skills.names('global'), [])
})

test('a legacy suggestion opt-out keeps learning off until the owner explicitly re-enables it', async t => {
  const { memory, skills, project, change, view } = await setup(t)
  skills.propose(project, skill, source('author'), false)
  change('approve')
  const updated = { ...skill, body: 'Updated procedure' }
  skills.propose(project, updated, source('same-chat'), true)
  skills.propose(project, updated, { ...source('same-chat'), start: 10, end: 14 }, true)
  assert.equal(view().draft, undefined)
  skills.propose(project, updated, source('another-chat'), true)
  assert.equal(view().draft?.automatic, true)
  memory.state.set('preferences', { skillsEnabled: true, skillSuggestions: false })
  assert.equal(memory.settings().skillsEnabled, false)
  assert.ok(!('skillSuggestions' in memory.settings()))
  assert.equal(view(), undefined)
  skills.propose(project, { ...skill, name: name + '-manual' }, source('manual'), false)
  await memory.update({ dailyBudget: 6 })
  assert.equal(memory.settings().skillsEnabled, false)
  await memory.update({ skillsEnabled: true })
  assert.deepEqual(memory.state.get('preferences', {}), { skillsEnabled: true, dailyBudget: 6 })
  assert.equal(skills.list(project).length, 1)
  assert.equal(view().draft?.body, updated.body)
  assert.throws(() => skills.propose(project, skill, source('manual'), false), /conflict/)
  assert.equal(skills.list(project, true)[0].active?.body, skill.body)
  assert.equal(skills.list(project, true)[0].draft, undefined)
  assert.deepEqual(skills.list(project, true)[0].history, [])
})

test('a damaged draft cannot block cleanup of another skill and is retried after repair', async t => {
  const { memory, skills, project, draft } = await setup(t)
  const writer = source('writer')
  const other = name + '-other'
  skills.propose(project, skill, writer, false)
  skills.propose(project, { ...skill, name: other }, writer, false)
  const backup = draft + '.original'
  renameSync(draft, backup)
  mkdirSync(draft)
  memory.files.forget(project, [writer])
  assert.doesNotThrow(() => skills.purge())
  assert.ok(!existsSync(join(dirname(dirname(draft)), other, 'SKILL.md')))
  rmdirSync(draft)
  renameSync(backup, draft)
  assert.deepEqual(skills.list(project), [])
  skills.purge()
  assert.ok(!existsSync(draft))
})

test('profile clients reject stale edits and dismissing an external change removes orphaned history', async t => {
  const { memory, skills, project, active, history, view, change } = await setup(t)
  const other = new ProjectMemory(memory.ctx, dirname(memory.state.directory), async () => assert.fail('unexpected'))
  t.after(() => other.close())
  skills.propose(project, skill, source('writer'), false)
  change('approve')
  const { version } = other.skills.list(project)[0]
  change('approve', { body: 'Updated' })
  assert.throws(() => other.skills.change(project, { name, version, op: 'remove' }), /conflict/)
  assert.ok(existsSync(history))
  writeFileSync(active, readFileSync(active, 'utf8') + '\nHand edit.')
  assert.equal(view().draft?.external, true)
  change('dismiss')
  assert.ok(!existsSync(active) && !existsSync(history))
  assert.deepEqual(other.skills.list(project), [])
})

test('a personal mask removes a matching proposal and seed without deleting other sources', async t => {
  const { memory, skills, project, change, view, draft, active } = await setup(t)
  skills.propose(project, skill, source('approved'), false)
  change('approve')
  const writer = source('writer')
  skills.propose(project, { ...skill, body: 'Update.' }, writer, false)
  skills.propose(project, { ...skill, name: name + '-other' }, writer, true)
  assert.equal(skills.names(project).length, 2)
  memory.files.forget('global', [writer])
  assert.equal(view(), undefined)
  skills.purge()
  assert.ok(!existsSync(draft) && existsSync(active))
  memory.files.clean(memory.files.view('global', true), null, {})
  assert.equal(view().active?.body, skill.body)
  assert.deepEqual(skills.names(project), [name])
})

test('invalid or cross-project content cannot become a skill and credentials are redacted before persistence', async t => {
  const { skills, project, draft, view, change } = await setup(t)
  const propose = (overrides: object) => skills.propose(project, { ...skill, ...overrides }, source('writer'), false)
  for (const bad of ['cobot-learned-../a', 'unprefixed', 'cobot-learned--test', 'cobot-learned-Foo', name.repeat(4)])
    assert.throws(() => propose({ name: bad }), /invalid_input/)
  assert.throws(() => propose({ description: 'Injected\nother: value' }), /invalid_input/)
  assert.throws(() => propose({ body: 'x'.repeat(8001) }), /invalid_input/)
  assert.throws(() => skills.propose(project, skill, { ...source('writer'), project: 'other' }, false), /access_changed/)
  propose({ body: 'Use API_TOKEN=hide-me' })
  assert.doesNotMatch(readFileSync(draft, 'utf8'), /hide-me/)
  assert.match(view().draft!.body, /REDACTED/)
  change('dismiss')
  assert.ok(!existsSync(draft))
})

test('dismissing a proposed update does not require access to a past revision', async t => {
  const { skills, project, change, view, denied } = await setup(t)
  skills.propose(project, skill, source('old'), false)
  change('approve')
  skills.propose(project, { ...skill, body: 'Current steps' }, source('current'), false)
  change('approve')
  const update = { ...skill, body: 'New proposal' }
  skills.propose(project, update, source('new-a'), true)
  skills.propose(project, update, source('new-b'), true)
  denied.add('old')
  assert.equal(skills.suggestions()[0].update, true)
  change('dismiss')
  assert.equal(view().active?.body, 'Current steps')
  assert.equal(view().draft, undefined)
  denied.clear()
  assert.equal(view().history[0].body, skill.body)
})
