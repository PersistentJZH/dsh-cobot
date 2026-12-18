#!/usr/bin/env node
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { State } from '../src/state.ts'
import { instructions } from '../src/prompts.ts'
import { copyVerificationBundle } from './verification-bundle.mjs'

const [mode, archive] = process.argv.slice(2)
const installed = mode === '--install-smoke'
if ((mode && !installed) || process.argv.length > 4) throw Error('Expected --install-smoke [path/to/archive.tgz]')
const packageName = 'dsh-memory-bond'
const project = fileURLToPath(new URL('../', import.meta.url))
const resources = join(process.env.DSH_APP ?? '/Applications/DeepSeek Harness.app', 'Contents/Resources')
const currentHost = {
  installDir: process.env.DSH_INSTALL_DIR ?? join(resources, 'app.asar/dsh'),
  cli: process.env.DSH_CLI ?? join(resources, 'runtime/cli/bin/dsh'),
  version: process.env.DSH_EXPECT_VERSION,
}
if ((!installed || !archive) && !existsSync(join(project, 'dist/index.js')))
  throw Error('Build the plugin with npm run build before verifying.')
const trial = realpathSync(
  mkdtempSync(join(process.platform === 'darwin' ? '/private/tmp' : tmpdir(), 'dsh-memory-verify-'))
)
const bundle = join(trial, 'plugin')
const home = join(trial, 'home')
const dshHome = join(home, 'dsh')
const profile = join(dshHome, 'profiles', 'headless')
const repoA = join(trial, 'A'),
  repoB = join(trial, 'B')
const env = {
  HOME: home,
  DSH_HOME: dshHome,
  DSH_AGENTS_HOME: join(home, 'agents'),
  PATH: [dirname(process.execPath), dirname(currentHost.cli), '/usr/bin:/bin:/usr/sbin:/sbin'].join(':'),
  TMPDIR: join(trial, 'temp'),
  LANG: 'en_US.UTF-8',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
  XDG_CONFIG_HOME: join(home, 'config'),
  XDG_DATA_HOME: join(home, 'data'),
  SHELL: '/bin/bash',
  DSH_TELEMETRY_DISABLED: '1',
  DSH_TELEMETRY_MODE: 'DISABLED',
}
const stage = (text) => console.log('✓ ' + text)
let serial = 0
function run(
  repo,
  task,
  {
    session,
    calls = [],
    write = false,
    completePrompt = false,
    runtimeContext = true,
    withoutPlugin = false,
    memoryEnabled = !withoutPlugin,
  } = {}
) {
  const base = join(trial, 'run-' + ++serial)
  const trace = base + '.jsonl'
  const requiredServices = ['headlessStartup', 'memoryVerificationReady']
  const entries = [{ id: 'project-memory-verification', name: join(project, 'test/dsh-observer.cjs') }]
  const plugin = { id: packageName }
  if (!withoutPlugin) {
    requiredServices.push('projectMemoryReady')
    if (!installed) entries.unshift({ ...plugin, name: join(bundle, 'dist/index.js') })
  }
  const patch = [
    ...(installed && !withoutPlugin ? [plugin] : []),
    ...(!runtimeContext ? [{ id: 'system-prompt', config: { includeRuntimeContext: false } }] : []),
    { id: 'headless-runner', inject: requiredServices },
    { id: 'agent-default-model', config: { provider: 'memory-fixture', model: 'scripted' } },
    { id: 'session-log-deepseek', config: { enabled: false } },
    { id: 'session-persistence-jsonl', config: { root: join(trial, 'sessions'), compression: 'none' } },
    { id: 'llm-deepseek', disabled: true },
    { insert: entries },
  ]
  writeFileSync(base + '.yml', JSON.stringify(patch))
  writeFileSync(
    base + '.json',
    JSON.stringify({
      installDir: currentHost.installDir,
      repo,
      trace,
      calls,
      write,
      completePrompt,
      memoryEnabled,
      instructions,
    }),
    { mode: 0o600 }
  )
  const args = [
    '--profile',
    'headless',
    '--patch',
    base + '.yml',
    '--json',
    ...(session ? ['--session-id', session] : []),
    task,
  ]
  const result = spawnSync(currentHost.cli, args, {
    cwd: repo,
    env: { ...env, DSH_MEMORY_TRIAL: base + '.json' },
    input: '',
    encoding: 'utf8',
    timeout: 25000,
    maxBuffer: 4_000_000,
  })
  const records = existsSync(trace)
    ? readFileSync(trace, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
    : []
  const stream =
    result.stdout
      ?.split('\n')
      .filter((s) => s.startsWith('{'))
      .map((s) => JSON.parse(s)) ?? []
  const final = stream.findLast((r) => r.type === 'final')
  const ready = records.find((r) => r.type === 'ready')
  if (!ready || result.status !== 0 || final?.reason?.kind !== 'completed') {
    throw Error(
      JSON.stringify({
        exit: result.status,
        error: result.error?.message,
        reason: final?.reason,
        messages: stream.filter((r) => r.type === 'error'),
        stderr: result.stderr?.slice(-1500),
        ready,
      })
    )
  }
  if (currentHost.version) assert.equal(ready.dsh, currentHost.version)
  const requests = records.filter((r) => r.type === 'request')
  assert.ok(requests.length)
  assert.equal(requests[0].tools.includes('memory_read'), memoryEnabled)
  assert.equal(records[1].type, 'request', 'no model call before the first step')
  return {
    session: stream.find((r) => r.type === 'session')?.sessionId,
    requests,
    index: requests[0].index,
    results: records.filter((r) => r.type === 'result'),
  }
}

function tool(repo, text, name, args) {
  const turn = run(repo, text, { calls: [{ name, args }], write: name === 'memory_note' })
  assert.equal(turn.results.length, 1)
  const result = turn.results[0]
  assert.equal(result.error, false, result.text)
  return { ...turn, value: JSON.parse(result.text) }
}

function verify() {
  const text = '以后本项目发布说明标明「青竹计划」。'
  const original = text + '本次演练用的批次是 QZ-4817。'
  const saved = tool(repoA, original, 'memory_note', { scope: 'project', text, action: 'remember' })
  assert.equal(saved.value.status, 'saved', JSON.stringify(saved.value))
  const next = run(repoA, 'Draft a changelog.')
  const background = next.requests[0].background
  assert.match(background, /青竹计划/)
  assert.match(background, /sessionRef/)
  assert.doesNotMatch(background, /QZ-4817/)
  assert.doesNotMatch(next.index, /青竹计划/)
  const fresh = run(repoB, 'Draft a changelog.')
  assert.doesNotMatch(fresh.requests[0].background, /青竹计划/)
  stage('Pending note reaches a new session before its first step only in the originating project')

  const sections = JSON.parse(background.split('\n').at(-1))
  const ref = sections.find((s) => s.scope === 'project').recent[0].sessionRef
  assert.ok(ref)
  const history = tool(repoA, 'Which batch did we use in the drill?', 'conversation_search', { sessionRef: ref })
  assert.doesNotMatch(history.requests[0].background, /QZ-4817/)
  assert.ok(
    history.value.records.some((r) => r.sessionRef === ref && r.passages.some((p) => p.text === original)),
    JSON.stringify(history.value)
  )
  assert.ok(tool(repoA, '核对原话。', 'conversation_search', { query: '青竹计划' }).value.records.length)
  assert.deepEqual(tool(repoB, '继续。', 'conversation_search', { sessionRef: ref }).value.records, [])
  stage('An authorized reference retrieves an omitted detail from cold history and fails in a different project')
  const privateTurn = tool(repoA, '这段只在本次对话里用。火烈鸟九号。', 'memory_note', { action: 'private' })
  assert.equal(privateTurn.value.status, 'private')
  const lookup = tool(repoA, '查一下代号。', 'conversation_search', { query: '火烈鸟九号' })
  assert.deepEqual(lookup.value.records, [])
  stage('Private turns are filtered from the next process')

  const preference = '我叫林晴。写周报先写结论，再列进度。'
  assert.equal(
    tool(repoA, preference, 'memory_note', { scope: 'global', action: 'remember', text: preference }).value.status,
    'saved'
  )
  // The scripted model chooses to correct a personal fact without a save request.
  const corrected = tool(repoA, '我叫林岚。', 'memory_note', {
    scope: 'global',
    action: 'correct',
    text: '用户叫林岚。',
  })
  assert.match(corrected.requests[0].background, /林晴/)
  assert.ok(
    corrected.requests[0].memoryGuide,
    'Current memory instructions must reach the model before its first decision'
  )
  assert.equal(corrected.value.status, 'saved')
  const local = run(repoA, '我叫什么？')
  const shared = run(repoB, '请写周报。')
  for (const turn of [local, shared]) {
    const sections = JSON.parse(turn.requests[0].background.split('\n').at(-1))
    const personal = sections.find((s) => s.scope === 'global')
    assert.ok(
      personal?.pendingNotes.some((note) => note.includes('林岚')),
      'missing pending name correction'
    )
  }
  stage('A pending personal correction reaches the first request in both projects before background organization')
  assert.match(shared.requests[0].background, /先写结论/)
  const suppressed = run(repoB, '请写周报。', { runtimeContext: false })
  assert.ok(suppressed.requests.every((req) => !req.background))
  stage('Global notes and the DSH runtime-context switch work across sessions')

  const state = new State(profile)
  try {
    state.set('preferences', { enabled: false })
    const off = run(repoA, '继续。', { session: next.session, memoryEnabled: false })
    assert.doesNotMatch(off.requests[0].background, /青竹计划/)
  } finally {
    state.set('preferences', { enabled: true })
    state.close()
  }
  const forgotten = tool(repoA, '忘掉青竹计划。', 'memory_note', { action: 'forget' })
  assert.equal(forgotten.value.status, 'forgotten', JSON.stringify(forgotten.value))
  const resumed = run(repoA, '继续。', { session: next.session })
  assert.doesNotMatch(resumed.requests[0].background, /青竹计划/)
  assert.match(resumed.requests[0].background, /先写结论/)
  stage('Disable and erase withdraw previous context from an open session')
  return next.session
}

function plugin(...args) {
  const result = spawnSync(currentHost.cli, ['plugin', '--profile', 'headless', ...args], {
    env,
    cwd: repoA,
    input: '',
    encoding: 'utf8',
    timeout: 120000,
  })
  assert.equal(result.status, 0, result.error?.message ?? result.stdout + result.stderr)
  return JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8'))
}
function installPackage() {
  let source = archive
  if (!source) {
    const packed = spawnSync(
      'npm',
      ['pack', '--json', '--ignore-scripts', '--cache', join(trial, 'cache'), '--pack-destination', trial],
      { cwd: project, encoding: 'utf8' }
    )
    assert.equal(packed.status, 0, packed.stderr)
    source = join(trial, JSON.parse(packed.stdout)[0].filename)
  }
  const manifest = plugin('add', '--offline', realpathSync(resolve(source)))
  assert.ok(manifest.dependencies[packageName])
  assert.ok(manifest.dsh.profile.bundles.includes(packageName))
}

try {
  for (const dir of [home, env.TMPDIR, env.DSH_AGENTS_HOME, repoA, repoB])
    mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const repo of [repoA, repoB]) {
    const git = spawnSync('/usr/bin/git', ['init', '-q', '-b', 'main'], { cwd: repo, env })
    assert.equal(git.status, 0)
  }
  if (installed) installPackage()
  else copyVerificationBundle(bundle)
  if (!installed) {
    const input = join(trial, 'case.json'),
      output = join(trial, 'result.json')
    writeFileSync(
      input,
      JSON.stringify({
        id: 'tool',
        topic: 'build',
        projects: { setup: 'A', write: 'A', query: 'B' },
        setup: 'Only A has a local lint target.',
        preference: 'Across projects, use pnpm test. Only A has a private-build target.',
        question: 'How should I test?',
        options: ['pnpm', 'npm', 'yarn', 'bun'],
      })
    )
    const result = spawnSync(
      process.execPath,
      [join(project, 'scripts/prefeval-worker.mjs'), '--input', input, '--output', output, '--arm', 'on', '--offline'],
      {
        cwd: repoA,
        env: {
          ...env,
          DSH_INSTALL_DIR: process.env.DSH_INSTALL_DIR,
          DSH_APP: process.env.DSH_APP,
          PREFEVAL_REPO: trial,
        },
        encoding: 'utf8',
        timeout: 55000,
      }
    )
    assert.equal(result.status, 0, result.error?.message ?? result.stderr)
    const report = JSON.parse(readFileSync(output, 'utf8'))
    assert.ok(report.trace.firstRequestBody && report.answer === '<choice>A</choice>')
    assert.equal(report.calls.filter((c) => c.kind === 'extract').length, 2)
    assert.match(report.setupState.projectSummary, /local lint target/)
    assert.equal(report.calls.filter((c) => c.kind === 'organize').length, 3)
    assert.match(report.writeState.projectSummary, /private-build/)
    assert.deepEqual(report.writeState.personalEntries, [{ kind: 'note', session: report.preferenceTurn.session }])
    assert.deepEqual(report.querySummaries, { global: 'Default to pnpm test.' })
    stage('DSH extracts, verifies and adopts a personal preference, keeping project evidence local')
  }
  const session = verify()
  if (installed) {
    const manifest = plugin('remove', packageName)
    assert.ok(!manifest.dependencies?.[packageName])
    const resumed = run(repoA, '继续。', { session, withoutPlugin: true })
    assert.equal(resumed.session, session)
    stage('离线安装和卸载后恢复会话')
  }
} finally {
  rmSync(trial, { recursive: true, force: true })
}
