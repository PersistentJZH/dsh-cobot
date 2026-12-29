#!/usr/bin/env node
import assert from 'node:assert/strict'
import { observeUsage, writeState } from './prefeval-observer.mjs'
import { spawnSync } from 'node:child_process'
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { fileURLToPath } from 'node:url'
import { setTimeout as wait } from 'node:timers/promises'

const { values } = parseArgs({
  options: {
    offline: { type: 'boolean' },
    input: { type: 'string' },
    output: { type: 'string' },
    arm: { type: 'string' },
  },
})
assert.ok(
  values.input && values.output && ['on', 'off'].includes(values.arm),
  'Expected --input FILE --output FILE --arm on|off'
)
const input = JSON.parse(readFileSync(resolve(values.input), 'utf8'))
if (input.evidence !== undefined) {
  const evidence = input.evidence
  assert.ok(
    evidence && Object.keys(evidence).length &&
      Object.entries(evidence).every(([k, v]) => ['current', 'stale'].includes(k) && typeof v === 'string' && v.trim()) &&
      (!evidence.current || !evidence.stale ||
        (!evidence.current.includes(evidence.stale) && !evidence.stale.includes(evidence.current))),
    'Provide non-overlapping synthetic current and/or stale evidence markers'
  )
}
const writeOnly = input.mode === 'write'
assert.ok(
  input.id != null &&
    [input.topic, input.preference].every((v) => typeof v === 'string' && v.trim()) &&
    (writeOnly ||
      (typeof input.question === 'string' &&
        input.question.trim() &&
        Array.isArray(input.options) &&
        input.options.length === 4 &&
        input.options.every((v) => typeof v === 'string' && v.trim()))),
  'Invalid sample'
)
const output = resolve(values.output)
const desktop = process.env.DSH_APP ?? '/Applications/DeepSeek Harness.app'
const sourceFile = fileURLToPath(import.meta.url)
const enabled = values.arm === 'on'
const model = 'deepseek-flash'
const maxTokens = 1536
const projects = input.projects
if (projects) {
  const phases = input.setup ? ['setup', 'write', 'query'] : ['write', 'query']
  assert.ok(enabled && phases.every((phase) => ['A', 'B', 'C'].includes(projects[phase])), 'Invalid project map')
}

// Only the synthetic multi-project suite records summaries from its disposable profile.
function memorySnapshot(store, session) {
  const { scope } = store.db.prepare('SELECT scope FROM segments WHERE session=?').get(session)
  const personal = store.files.view('global')
  return {
    personalSummary: personal.summary,
    projectSummary: store.files.view(scope).summary,
    personalEntries: personal.entries.map(({ kind, source }) => ({ kind, session: source.sessionId })),
  }
}

async function settle(session, store) {
  if (!store) return { entries: [], settledBy: 'plugin-off' }
  const deadline = performance.now() + 180_000
  while (performance.now() < deadline) {
    const pending = store.db.prepare('SELECT 1 FROM segments WHERE session=? AND done=0').get(session.id)
    const { files } = store
    if (!pending && files.scopes().every((scope) => !files.pending(scope) && !files.view(scope).changed.length))
      return {
        entries: writeState(files, session.id),
        settledBy: 'published',
        ...(projects && memorySnapshot(store, session.id)),
      }
    await wait(200)
  }
  throw Error('Memory did not settle')
}

function questionText(item) {
  return [
    item.question,
    '',
    ...item.options.map((option, i) => 'ABCD'[i] + '. ' + option),
    '',
    'Answer with only the letter of your choice enclosed in <choice> and </choice>.',
  ].join('\n')
}

async function run() {
  assert.ok(process.env.DSH_HOME && process.env.PREFEVAL_REPO, 'Provide an isolated DSH_HOME and PREFEVAL_REPO')
  const profile = join(resolve(process.env.DSH_HOME), 'prefeval-profile')
  const cwd = realpathSync(process.env.PREFEVAL_REPO)
  mkdirSync(resolve(process.env.DSH_HOME), { recursive: true, mode: 0o700 })
  mkdirSync(profile, { mode: 0o700 }) // Refuse accidental reuse of a previous arm.
  process.chdir(cwd)
  const anchor = process.env.DSH_INSTALL_DIR
    ? join(resolve(process.env.DSH_INSTALL_DIR), 'package.json')
    : join(desktop, 'Contents/Resources/app.asar/dsh/package.json')
  const host = createRequire(anchor)
  const pkg = (name) => host('@deepseek-ai/' + name)
  const ctx = new (pkg('cordis').Context)()
  const credentials = process.env.PREFEVAL_CREDENTIALS_FILE
  const provider = values.offline ? 'fixture' : credentials ? 'deepseek-account' : 'deepseek-official'
  const { createUserMessage, isAgentLoopRequest } = pkg('dsh-llm')
  const report = {
    id: input.id,
    topic: input.topic,
    arm: values.arm,
    provider,
    model,
    maxTokens,
    reasoningEffort: 'off',
    hostVersion: pkg('dsh-agent/package.json').version,
    status: 'incomplete',
    timings: {},
  }
  const start = performance.now()
  const candidates = new Map()
  let db,
    observer,
    stage = 'initializing-host'
  async function mount(name, config = {}) {
    const mod = pkg(name)
    await ctx.plugin(mod.default ?? mod, config)
  }
  async function turn(phase, prompt, afterTurn) {
    observer.setPhase(phase === 'setup' ? 'write' : phase)
    const started = performance.now()
    const workdir = projects ? join(cwd, projects[phase]) : cwd
    const h = await ctx.agents.create({
      sessionId: 'prefeval-' + phase,
      meta: { cwd: workdir },
      agentOptions: { provider, model, ...(!values.offline && { reasoningEffort: 'off' }), maxTokens },
    })
    try {
      if (projects) assert.equal(realpathSync(ctx.workingDirectory.get(h.agent.session)), workdir)
      h.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] }))
      await h.agent.whenIdle()
      const session = h.agent.session
      const events = session.snapshotEvents()
      const reason = events.findLast((e) => e.type === 'turn/end')?.data.reason
      const response = events.findLast((e) => e.type === 'assistant/message')?.data.message.content ?? []
      const result = {
        session: session.id,
        reason: reason?.kind ?? 'missing-turn-end',
        ...(reason?.error?.code && { errorCode: reason.error.code }),
        text: response
          .filter((b) => b.type === 'text')
          .map((b) => b.text)
          .join('\n'),
        tools: events.filter((e) => e.type === 'tool/call').map((e) => e.data.name),
      }
      if (phase === 'write') report.preferenceTurn = result
      else if (phase === 'query') report.questionTurn = result
      else report.setupTurn = result
      report.timings[phase + 'TurnMs'] = Math.round(performance.now() - started)
      if (afterTurn) await afterTurn(session)
      return result
    } finally {
      await h.dispose()
    }
  }
  try {
    ctx.provide('profileContext', { dir: profile, installAnchor: anchor })
    for (const name of [
      'dsh-llm',
      'dsh-session-store',
      'dsh-session-data-persisted',
      'dsh-session-projection',
      'dsh-system-prompt',
      'dsh-tools',
      'dsh-tool-registry-native',
      'dsh-agent',
      'dsh-fs-local',
      'dsh-working-directory',
      'dsh-commands',
      'dsh-token-meter',
    ])
      await mount(name)
    // The writer is disposed before the question. Exercise authorization
    // against the native cold session just as a later chat would.
    await mount('dsh-session-persistence-jsonl', { root: join(profile, 'sessions'), compression: 'none' })
    await mount('dsh-session-query')
    await mount('dsh-deepseek-auth')
    const routeOptions = {
      thinking: 'disabled',
      reasoningEffort: 'off',
      maxTokens,
      streamIdleTimeoutMs: 60_000,
      retryPolicy: { mode: 'normal', maxRetries: 0 },
    }
    if (values.offline) {
      const { fixtureAdapter } = await import('../test/model-fixture.mjs')
      ctx.llm.registerAdapter([provider], fixtureAdapter(pkg('dsh-llm').LlmAdapter))
    } else if (credentials) {
      await mount('dsh-credentials-local', { path: resolve(credentials), watch: false })
      await mount('dsh-authorization')
      await mount('dsh-deepseek-account')
      await mount('dsh-llm-deepseek-account', routeOptions)
    } else {
      assert.ok(
        process.env.DEEPSEEK_API_KEY,
        'Provide an official DeepSeek API key or an isolated DSH account credential file'
      )
      await mount('dsh-llm-deepseek-api-key', { ...routeOptions, baseURL: 'https://api.deepseek.com/anthropic' })
    }
    await mount('dsh-agent-loop', { agents: [] })
    if (enabled) {
      // Accelerate only the isolated worker's idle clock. The actual extraction,
      // organization and publication paths are unchanged.
      const { delays } = await import('../dist/jobs.js')
      delays.idle = 1000
      delays.batch = 1500
      const cobot = await import('../dist/index.js')
      await ctx.plugin({ name: cobot.name, inject: cobot.inject, apply: cobot.apply }, {})
      assert.ok(ctx.get('projectMemoryReady'), 'Build CoBot before starting the worker')
      const { State } = await import('../dist/state.js')
      const { Files } = await import('../dist/files.js')
      db = new State(profile)
      db.files = new Files(db)
    }
    observer = observeUsage(ctx, input.evidence)
    let requestCount = 0
    ctx.on('llm/stream', (req, next) => {
      if (++requestCount > 18) throw Error('PrefEval paired-session request limit reached')
      if (projects) {
        const first = req.messages[0]
        if (first.source?.kind === 'cobot-organize') {
          // A rejected candidate is already gone from disk when settle() returns.
          const batch = JSON.parse(first.content[0].text)
          for (const { body, stated, sessionId } of batch.candidates ?? [])
            candidates.set(JSON.stringify([sessionId, body]), { stated, session: sessionId })
        }
        if (stage === 'question-turn' && isAgentLoopRequest(req) && !report.querySummaries) {
          const memory = req.messages.find((m) => m.source?.kind === 'cobot-memory-context')
          const sections = memory ? JSON.parse(memory.content[0].text.split('\n').at(-1)) : []
          report.querySummaries = Object.fromEntries(sections.map(({ scope, summary }) => [scope, summary]))
        }
      }
      if (
        req.tools?.some(
          (tool) =>
            !/^(?:memory_(?:read|search|note|skill)|conversation_search|read_message|read_request|read_session|search_files|search_turns)$/.test(
              tool.name
            )
        )
      )
        throw Error('Unexpected non-memory tool')
      return next()
    })
    stage = 'preference-turn'
    if (input.setup) {
      const prior = await turn('setup', input.setup, async (session) => {
        report.setupState = await settle(session, db)
      })
      if (prior.reason !== 'completed') throw Error('Setup turn did not complete')
    }
    const written = await turn('write', input.preference, async (session) => {
      const waiting = performance.now()
      report.writeState = await settle(session, db)
      report.timings.writeSettleMs = Math.round(performance.now() - waiting)
    })
    if (written.reason !== 'completed') throw Error('Preference turn did not complete')
    if (writeOnly) {
      report.files = db?.files.scopes().flatMap((scope) => db.files.view(scope).entries.map((e) => e.path)) ?? []
      report.status = 'completed'
      return
    }
    const retained = report.setupTurn ? writeState(db?.files, report.setupTurn.session) : []
    observer.setTargets([...report.writeState.entries, ...retained])
    stage = 'question-turn'
    const answered = await turn('query', questionText(input))
    report.answer = answered.text
    if (answered.reason !== 'completed') throw Error('Question turn did not complete')
    report.status = 'completed'
  } catch (error) {
    report.failure = {
      stage,
      ...(typeof error.code === 'string' && /^[A-Z_]{2,50}$/.test(error.code) && { code: error.code }),
    }
    throw error
  } finally {
    if (projects) report.candidates = [...candidates.values()]
    if (observer) Object.assign(report, observer.snapshot())
    report.timings.totalMs = Math.round(performance.now() - start)
    writeFileSync(output, JSON.stringify(report, null, 2) + '\n', { mode: 0o600 })
    try {
      db?.close()
    } finally {
      await ctx.fiber.dispose()
    }
  }
}

if (!process.env.DSH_INSTALL_DIR && !process.versions.electron) {
  const child = spawnSync(
    join(desktop, 'Contents/MacOS/DeepSeek Harness'),
    ['--expose-internals', sourceFile, ...process.argv.slice(2)],
    {
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
      stdio: 'inherit',
    }
  )
  if (child.error) throw child.error
  process.exitCode = child.status ?? 1
} else {
  try {
    await run()
  } catch (error) {
    if (values.offline) console.error(error)
    // Provider errors can contain request data. Report structured counts and host finish reasons above.
    console.error('PrefEval worker did not complete. Inspect the structured output for the turn status.')
    process.exitCode = 1
  }
}
