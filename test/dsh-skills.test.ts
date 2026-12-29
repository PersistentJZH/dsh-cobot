import assert from 'node:assert/strict'
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { scanDshSkills } from '../src/dsh-skills.ts'
import { listLinkedResources } from '../src/skill-links.ts'
import { discoverSkills } from '../src/skill-import.ts'
import type { Host } from '../src/host.ts'
import { tempDirectory } from './temp-directory.ts'

const markdown = (name: string, body = 'Run tests.') => `---\nname: ${name}\ndescription: Local procedure\n---\n${body}`
function file(root: string, name: string, source = 'user-dsh', leaf = join(name, 'SKILL.md')) {
  const path = join(root, 'skills', leaf)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, markdown(name))
  return { name, path, source, provider: 'filesystem', invocation: { modelInvocable: true, userInvocable: true },
    resourceBase: { kind: 'directory', path: dirname(path) } }
}

function fixture(t: TestContext) {
  const home = tempDirectory('dsh-home-')
  const project = tempDirectory('project-')
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = home
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
  })
  const scope = {}
  const state = { released: 0, loads: 0, lookups: [] as Record<string, unknown>[] }
  const rows: unknown[] = []
  const services: Record<string, unknown> = {
    skills: {
      list(options: Record<string, unknown>) { state.lookups.push(options); return rows },
      get() { state.loads++; throw Error('provider body requested') },
    },
    agentPresets: { acquireScope: async () => ({ key: scope, [Symbol.asyncDispose]: async () => { state.released++ } }) },
  }
  const host = { get: (name: string) => services[name] } as Host
  const scan = (cwd?: string, signal = new AbortController().signal) => scanDshSkills(host, cwd, signal)
  return { home, project, scope, state, rows, services, host, scan }
}

test('DSH discovers registered user and selected project files, never fetching a provider body', async t => {
  const { home, project, scope, state, rows, scan } = fixture(t)
  const first = file(home, 'release')
  writeFileSync(join(dirname(first.path), 'more.md'), 'Resource content')
  file(home, 'unregistered')
  rows.push(first, first, file(join(project, '.dsh'), 'review', 'project-dsh', 'review.md'))
  const personal = await scan()
  assert.equal(personal.truncated, false)
  assert.equal(personal.items.length, 1)
  assert.equal(personal.items[0].path, '$DSH_HOME/skills/release/SKILL.md')
  assert.equal(personal.items[0].resources, true)
  assert.deepEqual(personal.items[0].link, { root: join(home, 'skills'), file: first.path })
  assert.deepEqual(listLinkedResources(personal.items[0].link!), ['more.md'])
  assert.equal(personal.items[0].body, 'Run tests.')
  assert.equal(state.lookups[0].scope, scope)
  assert.equal(state.lookups[0].cwd, undefined)
  const both = await scan(project)
  assert.equal(state.lookups[1].cwd, project)
  assert.equal(state.released, 2)
  assert.deepEqual(both.items.map(s => s.name), ['release', 'review'])
  assert.equal(both.items[1].path, '.dsh/skills/review.md')
  assert.equal(both.items[1].source, 'dsh')
  assert.equal(both.items[1].resources, false)
  assert.equal(both.items[1].link, undefined)
  assert.ok(!JSON.stringify(both).includes(home) && !JSON.stringify(both).includes(project))
  assert.equal(both.items[0].id, personal.items[0].id)
  writeFileSync(first.path, markdown('release', 'New release steps.'))
  const edited = await scan()
  assert.notEqual(edited.items[0].id, personal.items[0].id)
  assert.equal(edited.items[0].body, 'New release steps.')
  assert.equal(state.loads, 0)
})

test('DSH ignores other providers, remote, hidden, stale and cross-project entries', async t => {
  const { home, project, rows, state, scan } = fixture(t)
  const row = file(home, 'private')
  rows.push(
    { ...row, provider: 'dsh-cobot' }, { ...row, provider: 'dsh-cobot-learned' },
    { ...row, provider: 'third-party' }, { ...row, source: 'custom' },
    { ...row, resourceBase: { ...row.resourceBase, host: 'remote' } },
    { ...row, invocation: { userInvocable: false, modelInvocable: true } },
    { ...row, invocation: { userInvocable: true, modelInvocable: false } },
    file(home, 'internal', 'user-dsh', '.system/SKILL.md'),
    file(tempDirectory('elsewhere-'), 'other', 'project-dsh'),
    { ...file(home, 'changed'), name: 'stale' },
  )
  if (process.platform !== 'win32') {
    const alias = join(home, 'skills', 'alias')
    symlinkSync(dirname(row.path), alias)
    rows.push({ ...row, path: join(alias, 'SKILL.md'), resourceBase: { kind: 'directory', path: alias } })
  }
  assert.deepEqual((await scan(project)).items, [])
  assert.equal(state.loads, 0)
})

test('DSH discovery stays bounded, reports invalid files and cancels hung lookups', async t => {
  const { home, rows, state, services, scan } = fixture(t)
  const bad = file(home, 'bad')
  writeFileSync(bad.path, markdown('bad', 'x'.repeat(65537)))
  rows.push(bad, ...Array(1024).fill(null))
  const result = await scan()
  assert.equal(result.truncated, true)
  assert.equal(result.items[0].issue, 'tooLong')
  assert.equal(result.items[0].body, '')
  const controller = new AbortController()
  services.skills = { list() { controller.abort(); return new Promise(() => {}) } }
  await assert.rejects(scan(undefined, controller.signal), { name: 'AbortError' })
  assert.equal(state.released, 2)
  delete services.skills
  assert.deepEqual(await scan(), { items: [], truncated: false })
})

test('identical text from distinct source directories stays independently selectable', async t => {
  const { home, rows, host } = fixture(t)
  const key = process.platform === 'win32' ? 'USERPROFILE' : 'HOME'
  const previous = process.env[key]
  process.env[key] = home
  t.after(() => {
    if (previous === undefined) delete process.env[key]
    else process.env[key] = previous
  })
  const dsh = file(home, 'review')
  const local = file(join(home, '.agents'), 'review')
  rows.push(dsh)
  const { items } = await discoverSkills(host, undefined, new AbortController().signal)
  assert.deepEqual(items.map(item => item.link?.file), [local.path, dsh.path])
  assert.notEqual(items[0].id, items[1].id)
  assert.ok(!JSON.stringify(items).includes(home))
})
