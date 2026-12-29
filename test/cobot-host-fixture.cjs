// Loaded only by scripts/verify-cobot.mjs. Drive the real CoBot tools via DSH
// model calls so the host handles inbox admission, persistence and execution.
const assert = require('node:assert/strict')
const { execFileSync } = require('node:child_process')
const { randomUUID } = require('node:crypto')
const { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const { join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
const png = 'iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAYAAACqaXHeAAAAKUlEQVR4nO3BAQ0AAAzDoPo3/etYAlRdAAAAAAAAAAAAAAAAAAAAwLIHP8QBADhnLVcAAAAASUVORK5CYII='

exports.name = 'cobot-host-fixture'
exports.inject = [
  'appReady',
  'llm',
  'tools',
  'systemPrompt',
  'workingDirectory',
  'agents',
  'sessionController',
  'agentPresets',
  'workspaceRegistry',
  'goals',
  'schedule',
]
exports.apply = async (ctx, { dir, marker, ptc, context, compression, connectors, worktrees, mobileSessions, crewTools, followup: followupTest }) => {
  assert.equal(ctx.profileContext.dir, join(dir, 'home/dsh/profiles/web'))
  const { ProjectMemory } = await import('../dist/service.js')
  const { registerCoBot } = await import('../dist/cobot.js')
  const { replyStyle } = await import('../dist/cobot-voice.js')
  const { registerUsage } = await import('../dist/usage.js')
  const { invoke, registerMemoryTools } = await import('../dist/memory-tools.js')
  const { registerContext } = await import('../dist/index.js')
  const requireHost = createRequire(ctx.profileContext.installAnchor)
  const sdk = requireHost('@deepseek-ai/dsh-llm')
  const { LlmAdapter } = sdk
  let crewTurn, holdContract
  const chatModel = crewTools && (await import('../dist/model.js')).hostModel(ctx, sdk)
  const memory = new ProjectMemory(ctx, ctx.profileContext.dir, async request => {
    const { kind, input, tools } = request
    if (kind === 'clean') return { complete: true, summary: '', edits: {} }
    if (kind === 'chat' && chatModel) return chatModel(request)
    if (kind === 'chat' && crewTurn) return crewTurn(input, tools)
    throw Error('Unexpected memory model call')
  })
  const sent = []
  const experiments = compression ? { compression } : { references: !!context, prune: !!context }
  registerContext(ctx, memory, sdk, experiments)
  const cobot = (memory.cobot = registerCoBot(ctx, memory, experiments))
  registerMemoryTools(memory)
  const usage = registerUsage(memory, experiments)
  const sample = () => ({ type: 'usage', usage: {
    inputTokens: 67, cacheReadTokens: 30, cacheWriteTokens: 0, outputTokens: 13, totalTokens: 110,
  } })
  const signal = AbortSignal.timeout(worktrees ? 90000 : 32000)
  const answers = [],
    actions = []
  const workers = new Set()
  const checks = new Set()
  const cobotSchemas = []
  const nativeCalls = []
  const approvals = []
  let pauseApproval = false
  if (crewTools) {
    ctx.on('tools/pre-execute', async (exec, next) => exec.name === 'read' && cobot.crewUsage(exec.agent?.id)
      ? { kind: 'ask', reason: 'Verify native crew approval' } : next(), { prepend: true })
    ctx.on('approval/request', async (request, next) => {
      const { agent, toolName, callId } = request
      const actor = cobot.crewUsage(agent.id)
      if (!actor || toolName !== 'read') return next()
      const current = async (room, id = callId) => (await cobot.call({
        op: 'approvalCurrent', room, sessionId: agent.id, toolName, callId: id,
      }, signal)).current
      approvals.push([await current(actor.room), await current('cobot'), await current(actor.room, 'stale')])
      if (!pauseApproval) return 'allowed-once'
      await new Promise(resolve => request.signal.addEventListener('abort', resolve, { once: true }))
      return 'cancelled'
    }, { prepend: true })
  }
  let switchAttempt, teamLead
  let latest,
    readInProject,
    requests = 0
  ctx.on('session/event', (session, event) => {
    memory.capture(session, event)
    if (event.type === 'tool/result' && event.surfaceOp === 'append' && cobot.isCoBot(session.id))
      answers.push(JSON.parse(event.data.message.content[0].text))
  })
  class Offline extends LlmAdapter {
    async listModels(provider) {
      return Promise.all(['scripted', 'worker'].map(id => this.resolveModel(provider, id)))
    }
    async resolveModel(provider, id) {
      if (compression) return { provider, id, name: id, context: { contextWindow: 1_048_576 }, defaultMaxTokens: 256_000 }
      return { provider, id, name: id, ...(worktrees && { inputModalities: ['text', 'image'] }) }
    }
    async *stream(req) {
      if (++requests > (worktrees ? 64 : context ? 48 : 31)) throw Error('Exceeded fixture budget')
      if (context) sent.push({ purpose: req.purpose, messages: req.messages })
      if (req.purpose === 'compaction') {
        const text = JSON.stringify(req.messages).includes('ERASE-ONE') ? 'Summarized ERASE-ONE' : 'Synthetic checkpoint.'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield sample()
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      if (req.tools?.length) {
        let call
        if (crewTools && req.messages[0]?.source?.kind === 'cobot-chat') {
          const { owner } = JSON.parse(req.messages[0].content[0].text)
          const names = req.tools.map(t => t.name)
          if (owner.includes('native.txt') || owner === 'Continue here') {
            assert.ok(names.includes('cobot_execute'))
            call = ['cobot_execute', {}]
          } else if (owner === 'Hello') assert.ok(names.includes('cobot_execute') && names.includes('cobot_task'))
          else assert.ok(!names.includes('cobot_execute'))
        } else if (crewTools && !cobot.isCoBot(req.sessionId)) {
          nativeCalls.push({ room: cobot.crewUsage(req.sessionId)?.room, req })
          if (!workers.has(req.sessionId)) {
            workers.add(req.sessionId)
            // Neither conversation can finish before both have entered this checkout.
            await until(() => workers.size >= 2, 'parallel crew sessions in the same directory')
            call = ['read', { file_path: 'native.txt' }]
          } else if (!checks.has(req.sessionId)) {
            checks.add(req.sessionId)
            const file_path = JSON.stringify(req.messages).includes('PRIVATE-DM-MARKER') ? 'icon.svg' : 'README.md'
            call = ['write', { file_path, content: req.sessionId }]
          }
        } else if (cobot.isCoBot(req.sessionId)) {
          // The live registry may already have changed by pre-step. Inspect
          // the actual declarations delivered to the adapter on cold start.
          if (followupTest) sent.push(req)
          if (!context && !connectors && !worktrees) cobotSchemas.push(req.tools)
          const system = req.messages.filter(m => m.role === 'system').flatMap(m => m.content.map(b => b.text)).join('\n')
          assert.ok(system.includes(replyStyle), 'The shared reply guidance reaches the CoBot model')
          latest = req.messages
          call = actions.shift()?.()
          if (worktrees && call?.[1].key === 'parallel') {
            const task = req.tools.find(tool => tool.name === 'cobot_task')
            assert.match(task.description, /fit each new assignment/)
            assert.match(task.description, /cobot-offline.*worker/)
          }
        } else if (worktrees && JSON.stringify(req.messages).includes('COBOT_TEST')) {
          const full = JSON.stringify(req.messages).includes('Run failing check')
          const key = req.sessionId + full
          if (!checks.has(key) && !JSON.stringify(req.messages).includes('Review both labels')) {
            checks.add(key)
            call = ['bash', { command: full ? 'node -e "process.exit(1)"' : 'test -s pet.txt && test -s settings.txt' }]
          }
        } else if (worktrees && cobot.taskId(req.sessionId) && !workers.has(req.sessionId) && workers.size < 3) {
          workers.add(req.sessionId)
          // All three sessions must be live together. Each writes the same relative path.
          await until(() => workers.size === 3, 'parallel workers')
          call = ['write', { file_path: 'result.txt', content: req.sessionId }]
        } else if (worktrees && workers.has(req.sessionId) && !teamLead &&
          req.tools.some(tool => tool.name === 'team_task_create')) {
          teamLead = req.sessionId
          call = ['team_task_create', { subject: 'Review search', description: 'Verify result.txt' }]
        } else if (worktrees && workers.has(req.sessionId) && !switchAttempt) {
          // Replay an accidental second checkout through the real DSH bash tool.
          switchAttempt = req.sessionId
          call = ['bash', { command: 'git switch -c feat/signup-mail-confirmation && git branch --show-current' }]
        } else if (readInProject && cobot.workspace(req.sessionId) === readInProject.root) {
          call = ['memory_read', { scope: 'project', path: readInProject.path }]
          readInProject = undefined
        }
        if (call) {
          const [name, args] = call
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield {
            type: 'block-end',
            index: 0,
            block: { type: 'tool-call', id: randomUUID(), name, arguments: JSON.stringify(args) },
          }
          yield sample()
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        }
      }
      const recheck = workers.has(req.sessionId) && JSON.stringify(req.messages).includes('Recheck search')
      let reply = recheck ? 'Rechecked.' : 'Checked.'
      if (holdContract && JSON.stringify(req.messages).includes('Check contract A'))
        await until(() => !holdContract, 'independent follow-up before A completes')
      if (worktrees && JSON.stringify(req.messages).includes('Recheck both contracts')) reply = 'Contracts match.'
      if (worktrees && JSON.stringify(req.messages).includes('Compare the screenshot.')) {
        const input = req.messages.find(m => m.content.some(p => p.text?.includes('Compare the screenshot.')))
        assert.ok(input.content.some(p => p.type === 'image'))
        assert.doesNotMatch(JSON.stringify(req.messages), /PRIVATE-OWNER-TEXT|two contracts together/)
        reply = 'Screenshot received.'
      }
      if (worktrees && JSON.stringify(req.messages).includes('Verify the README heading.')) {
        assert.match(JSON.stringify(req.messages), /COBOT_FINAL/)
        reply = 'COBOT_FINAL\nThe README heading is correct.'
      }
      if (mobileSessions && JSON.stringify(req.messages).includes('CONTINUE-FROM-PHONE')) {
        assert.match(JSON.stringify(req.messages), /START-ON-DESKTOP/)
        reply = 'Continued here.'
      }
      if (worktrees && !cobot.isCoBot(req.sessionId) && JSON.stringify(req.messages).includes('COBOT_TEST')) {
        const cwd = ctx.workingDirectory.get(ctx.agents.get(req.sessionId).session)
        const head = execFileSync('git', ['-C', cwd, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
        assert.equal(readFileSync(join(cwd, 'pet.txt'), 'utf8').length, 36)
        assert.equal(readFileSync(join(cwd, 'settings.txt'), 'utf8').length, 36)
        reply = JSON.stringify(req.messages).includes('Review both labels')
          ? 'COBOT_TEST reviewed ' + head + '\nBoth labels are present. Only text changed.'
          : JSON.stringify(req.messages).includes('Run failing check')
          ? 'COBOT_TEST failed\nPrivate retest details.'
          : 'COBOT_TEST passed ' + head + '\nVerified both changes.'
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: reply } }
      yield sample()
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  // Cover the actual policy route matching without a provider or credentials.
  ctx.llm.registerAdapter(compression ? ['cobot-offline', 'deepseek-official', 'deepseek-account'] : ['cobot-offline'], new Offline())
  async function until(check, label, expectedError) {
    for (let i = 0; i < 300; i++) {
      if (answers.some((a) => a.error && a.error !== expectedError)) throw Error(JSON.stringify(answers))
      if (await check()) return
      await delay(50)
    }
    throw Error('Timed out waiting for ' + label + ' ' + JSON.stringify(answers))
  }
  // A live append can succeed even when replay would reject a developer
  // message outside its recorded step. Run the same check as DSH's JSONL reader.
  function assertReplayable(session, kind) {
    const { KNOWN_SESSION_EVENT_TYPES } = requireHost('@deepseek-ai/dsh-session')
    const { assertReleasedV4Relationships } = requireHost('@deepseek-ai/dsh-session-format-v3-to-v4')
    const events = session.snapshotEvents()
    assert.ok(events.some(e => e.type === 'developer/message' && e.data.message.source.kind === kind),
      'Expected the fixture to exercise ' + kind)
    assertReleasedV4Relationships({
      header: session.header, inheritedEventCount: session.inheritedEventCount, events,
    }, KNOWN_SESSION_EVENT_TYPES)
  }
  async function verify() {
    const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, '-c', 'user.name=Fixture',
      '-c', 'user.email=fixture@example.org', ...args], { encoding: 'utf8' }).trim()
    if (worktrees) for (const cwd of [join(dir, 'a'), join(dir, 'b')]) {
      git(cwd, 'init', '-q', '-b', 'main')
      writeFileSync(join(cwd, 'base.txt'), 'committed')
      git(cwd, 'add', 'base.txt')
      git(cwd, 'commit', '-qm', 'base')
      writeFileSync(join(cwd, 'base.txt'), 'local edits')
    }
    async function workspace(path, title) {
      const row = await ctx.workspaceRegistry.create(path, title)
      return { id: row.id, title: row.title, path: row.path ?? ctx.workspaceRegistry.environments.mainDirectory(row.defaultEnvironmentId),
        attachSession: id => row.attachSession(id) }
    }
    const a = await workspace(join(dir, 'a'), 'A')
    const b = await workspace(join(dir, 'b'), 'B')
    await memory.update({
      enabled: !ptc,
      cobotEnabled: true,
      ...(compression && { cobot: { provider: 'deepseek-official', model: 'deepseek-flash' } }),
      workspaces: [a.id, b.id],
    })
    const root = ctx.agents.get((await cobot.call({ op: 'status' }, signal)).sessionId)
    const send = (text) => cobot.call({ op: 'send', text, requestId: randomUUID() }, signal)
    const view = () => cobot.call({ op: 'view' }, signal)
    const brief = async sessionId => (await cobot.call({ op: 'assignment', sessionId }, signal)).brief
    if (crewTools) {
      writeFileSync(join(a.path, 'native.txt'), 'DSH-FILE-CANARY')
      const crew = args => cobot.call({ op: 'crew', ...args }, signal)
      const { id: bot } = await crew({ action: 'saveBot', bot: { name: 'Researcher', workspaceIds: [a.id] } })
      const { id: group } = await crew({ action: 'saveGroup', group: { name: 'Team', members: [bot, 'cobot'] } })
      const grant = workspaceIds => crew({ action: 'workspaces', room: bot, workspaceIds })
      async function post(room, text) {
        const start = nativeCalls.length
        await crew({ action: 'send', room, text })
        const chat = () => crew({ action: 'chat', room })
        await until(async () => !(await chat()).running, 'native reply')
        const page = await chat()
        assert.equal(page.error, undefined, JSON.stringify({ text, error: page.error, calls: nativeCalls.length }))
        assert.equal(page.messages.at(-1).text, 'Checked.')
        return nativeCalls.slice(start).findLast(call => call.room === room)?.req
      }
      await post(bot, 'Hello')
      assert.equal(nativeCalls.length, 0)
      const [first, other] = await Promise.all([
        post(bot, 'Read native.txt and write icon.svg PRIVATE-DM-MARKER'),
        post(group, '@Researcher Read native.txt and write README.md GROUP-MARKER'),
      ])
      assert.notEqual(first.sessionId, other.sessionId)
      assert.equal(readFileSync(join(a.path, 'icon.svg'), 'utf8'), first.sessionId)
      assert.equal(readFileSync(join(a.path, 'README.md'), 'utf8'), other.sessionId)
      assert.match(JSON.stringify(first.messages), /DSH-FILE-CANARY/)
      assert.doesNotMatch(JSON.stringify(first.messages), /GROUP-MARKER/)
      assert.equal((await post(bot, 'Continue here')).sessionId, first.sessionId)
      assert.doesNotMatch(JSON.stringify(other.messages), /PRIVATE-DM-MARKER/)
      assert.match(JSON.stringify(other.messages), /DSH-FILE-CANARY/)
      const names = other.tools.map(t => t.name)
      for (const name of ['read', 'write', 'grep', 'bash', 'ask_member'])
        assert.ok(names.includes(name), name + ' missing from ' + names)
      if (await ctx.get('web')?.fetchReady?.('cobot-offline')) assert.ok(names.includes('web_fetch'))
      assert.ok(!names.includes('memory_search') && !names.includes('crew_conversation_search'))
      assert.deepEqual(approvals, [[true, false, false], [true, false, false]])
      const count = nativeCalls.length
      await post(group, '@all check')
      await grant([])
      await post(bot, 'Chat without a workspace')
      await post(group, '@Researcher chat')
      assert.equal(nativeCalls.length, count)
      pauseApproval = true
      await grant([a.id])
      await crew({ action: 'send', room: group, text: '@Researcher Read native.txt again' })
      await until(() => approvals.length === 3, 'pending native approval')
      await grant([])
      const chat = () => crew({ action: 'chat', room: group })
      await until(async () => !(await chat()).running, 'stopped after revocation')
      assert.equal((await chat()).messages.at(-1).sender, 'user')
      // A direct native execution session is disposable. The group ran in
      // the very same checkout and must keep its session and files.
      await crew({ action: 'remove', room: group })
      await grant([a.id])
      const plan = await crew({ action: 'removePreview', room: bot })
      assert.equal(plan.native, 1, JSON.stringify(plan))
      const removal = await crew({ action: 'remove', room: bot, version: plan.version })
      await until(async () => (await crew({ action: 'cleanupList' })).items.some(item =>
        item.room === bot && item.status === 'done'), 'verified private session removal ' + JSON.stringify(removal))
      const records = await ctx.get('sessionQuery').listSessions(signal)
      assert.ok(!records.some(record => record.header.id === first.sessionId))
      assert.ok(records.some(record => record.header.id === other.sessionId))
      assert.equal(readFileSync(join(a.path, 'icon.svg'), 'utf8'), first.sessionId)
      return
    }
    if (mobileSessions) {
      const { MobileService } = await import('../dist/mobile/service.js')
      const service = new MobileService(cobot, memory)
      const guard = () => assert.ok(service.binding()?.control)
      const live = await ctx.sessionController.create({ workspaceId: a.id })
      // Own one agent handle so we can unload a real persisted conversation
      // without unloading the other conversation or the CoBot session.
      const cold = randomUUID()
      const handle = await ctx.agents.create({
        sessionId: cold, meta: { cwd: b.path, agentPreset: live.agentPreset },
        agentOptions: { provider: 'cobot-offline', model: 'scripted' },
        setup: async agentCtx => {
          requireHost('@deepseek-ai/dsh-agent').installModelSelection(agentCtx)
          await ctx.agentPresets.mount(agentCtx, live.agentPreset)
        },
      })
      await b.attachSession(cold)
      for (const sessionId of [live.sessionId, cold]) {
        const result = await ctx.sessionController.prompt({
          sessionId, requestId: randomUUID(), mode: 'queue', content: [{ type: 'text', text: 'START-ON-DESKTOP' }],
        }, signal)
        assert.ok(result.accepted)
        const agent = ctx.agents.get(sessionId)
        await agent.whenIdle()
        assert.ok(await ctx.get('sessions').flush(agent.session))
      }
      await handle.dispose()
      assert.equal(ctx.agents.get(cold), undefined)
      for (const [label, id] of [['A', live.sessionId], ['B', cold]]) {
        const project = (await service.choices()).projects.find(p => p.name === label)
        const choices = await service.choices(project.id)
        assert.equal(choices.sessions.length, 1)
        const phone = { role: 'control', shareWorkspaces: true, shareSessions: true, shareStats: false,
          scopes: { cobot: false, sendCoBot: false, sendSession: true, cancelReply: false, cancelTask: false,
            projects: [project.id], sessions: [choices.sessions[0].id], fullAccess: true } }
        const page = await service.view({}, guard, signal, phone)
        assert.deepEqual(page.workspaces.map(w => w.name), [label])
        assert.deepEqual(page.messages, [])
        assert.equal(page.permissions.sendCoBot, false)
        const workspaceId = page.workspaces[0].id
        const read = args => service.readSession({ workspaceId, ...args }, guard, signal, phone)
        const list = await read({ action: 'sessions' })
        assert.equal(list.sessions.length, 1, 'missing ordinary session in ' + label)
        const sessionId = list.sessions[0].id
        assert.notEqual(sessionId, id)
        const open = () => read({ action: 'session', sessionId })
        const chat = await open()
        assert.equal(chat.writable, true)
        assert.deepEqual(chat.messages.map(m => m.text), ['START-ON-DESKTOP', 'Checked.'])
        assert.ok(!JSON.stringify(chat).includes(id))
        if (id === cold) assert.equal(ctx.agents.get(id), undefined, 'reading must not resume a cold session')
        const result = await service.write({ action: 'sendSession', workspaceId, sessionId,
          text: 'CONTINUE-FROM-PHONE', requestId: randomUUID() }, guard, signal, phone)
        assert.equal(result.status, 'accepted')
        const original = ctx.agents.get(id)
        await original.whenIdle()
        assert.deepEqual((await open()).messages.map(m => m.text),
          ['START-ON-DESKTOP', 'Checked.', 'CONTINUE-FROM-PHONE', 'Continued here.'])
        assert.match(JSON.stringify(original.session.snapshotEvents()), /CONTINUE-FROM-PHONE/)
        assert.doesNotMatch(JSON.stringify(root.session.snapshotEvents()), /CONTINUE-FROM-PHONE/)
      }
      return
    }
    if (worktrees) {
      assert.ok(ctx.get('worktrees')?.create)
      const policy = (room, value) => cobot.call({ op: 'crew', action: 'saveDispatchPolicy', room, policy: value }, signal)
      const worker = { provider: 'cobot-offline', model: 'worker' }
      const planner = { provider: 'cobot-offline', model: 'scripted' }
      await policy('cobot', { mode: 'auto', models: [planner, worker], preference: 'balanced' })
      const base = git(a.path, 'rev-parse', 'HEAD')
      const before = git(a.path, 'status', '--porcelain')
      // Batch the three completions into one real project event. Otherwise
      // DSH may deliver the first alone and rate-limit the next for a minute.
      const [tick] = Object.keys(memory.state.get('cobotSchedules', {}))
      const heartbeat = active => ctx.schedule.edit({ id: tick, action: 'update', patch: { active } }, root.id)
      await heartbeat(false)
      actions.push(() => ['cobot_task', { action: 'start', key: 'parallel' }])
      for (const key of ['search', 'pet', 'settings']) actions.push(() => ['cobot_task', {
        action: 'delegate', taskId: answers[0].id, workspace: a.id, key, worktree: true, team: key === 'search',
        title: key, brief: 'Write a result for ' + key, ...(key === 'pet' ? worker : planner),
      }])
      await send('Run three independent development tasks in parallel, without touching my edits. Use a DSH team for search.')
      await until(() => answers.length === 4, 'worktree dispatches')
      const assignments = answers.slice(1)
      await until(async () => (await view()).messages.filter(m => m.kind === 'complete').length === 3, 'reports')
      await root.whenIdle()
      const taskId = answers[0].id
      const summary = 'Search, pet and settings each produced a result. The original checkout is unchanged.'
      actions.push(() => {
        assert.ok(JSON.stringify(latest).includes('[CoBot event] ' + taskId))
        return ['cobot_task', { action: 'results', taskId }]
      }, () => ['cobot_notify', { taskId, text: summary }])
      await heartbeat(true)
      await cobot.changed()
      await until(() => answers.length === 6, 'parallel task summary')
      await root.whenIdle()
      const [results, notice] = answers.splice(4)
      assert.deepEqual(results.projects.map(p => p.title).sort(), ['pet', 'search', 'settings'])
      assert.ok(results.projects.every(p => p.report.includes('Checked.')))
      assert.equal(notice.published, true)
      assert.equal(new Set(assignments.map(r => r.worktree.branch)).size, 3)
      assert.equal(teamLead, assignments[0].sessionId)
      assert.ok(ctx.agents.get(teamLead).session.snapshotEvents().some(e => e.type === 'team/task'))
      assert.equal(ctx.get('agentTeams').isEnabled(root), false)
      const attempts = ctx.agents.get(switchAttempt).session.snapshotEvents().filter(e => e.type === 'tool/result')
      assert.match(JSON.stringify(attempts), /DSH already assigned/)
      const { tasks, messages } = await view()
      const summaries = messages.filter(m => m.text === summary)
      assert.equal(summaries.length, 1)
      assert.deepEqual(summaries[0].taskIds, [taskId])
      assert.deepEqual(summaries[0].covers, messages.filter(m => m.kind === 'complete').map(m => m.id))
      assert.equal(messages.filter(m => m.role === 'user').length, 1)
      assert.equal(tasks[0].projects.length, 3)
      for (const project of tasks[0].projects)
        assert.equal(project.execution.model, project.sessionId === assignments[1].sessionId ? worker.model : planner.model)
      assert.equal(root.model.current().model, planner.model)
      await policy('cobot', null)
      assert.equal(tasks[0].origin, messages.find(m => m.role === 'user').id)
      assert.match(tasks[0].title, /^Run three independent/)
      assert.equal(messages.filter(m => m.kind === 'delegated' && m.project.worktree).length, 3)
      assert.ok(usage.view().rows.some(r => r.kind === 'delegated' && r.calls))
      for (const { sessionId, worktree } of assignments) {
        const agent = ctx.agents.get(sessionId)
        const cwd = ctx.workingDirectory.get(agent.session)
        assert.notEqual(cwd, a.path)
        assert.equal(worktree.baseCommit, base)
        assert.equal(git(cwd, 'branch', '--show-current'), worktree.branch)
        assert.equal(readFileSync(join(cwd, 'base.txt'), 'utf8'), 'committed')
        assert.equal(readFileSync(join(cwd, 'result.txt'), 'utf8'), sessionId)
        assert.equal(memory.scope(agent), memory.project(a.path).id)
        assert.ok(messages.some(m => m.kind === 'complete' && m.project.sessionId === sessionId && m.text.includes('Checked.')))
      }
      assert.equal(git(a.path, 'status', '--porcelain'), before)
      assert.equal(git(a.path, 'rev-parse', 'HEAD'), base)
      assert.equal(readFileSync(join(a.path, 'base.txt'), 'utf8'), 'local edits')
      const { sessionId } = assignments[0]
      const status = id => cobot.call({ op: 'treeStatus', sessionId: id }, signal)
      assert.equal((await status(sessionId)).state, 'uncommitted')
      assert.equal(await brief(sessionId), 'Write a result for search')
      const checkout = ctx.workingDirectory.get(ctx.agents.get(sessionId).session)
      const inspect = () => ['cobot_task', { action: 'status', taskId: tasks[0].id, sessionId }]
      actions.push(inspect)
      await cobot.call({ op: 'send', text: 'Check search results.', requestId: randomUUID(), taskId: tasks[0].id }, signal)
      await until(() => answers.length === 5, 'worktree evidence')
      await root.whenIdle()
      const follow = (await view()).messages.findLast(m => m.role === 'user')
      assert.equal(follow.text, 'Check search results.')
      assert.equal(follow.reference, tasks[0].title)
      assert.match(JSON.stringify(answers[4].evidence), /Checked\./)
      actions.push(() => ['cobot_task', { action: 'continue', taskId: tasks[0].id, sessionId, brief: 'Recheck search' }])
      await send('Recheck search in the same session.')
      await until(async () => (await view()).messages.some(m => m.kind === 'complete' &&
        m.project.sessionId === sessionId && m.text.includes('Rechecked.')), 'second completion')
      await root.whenIdle()
      assert.equal(answers[5].sessionId, sessionId)
      assert.equal(await brief(sessionId), 'Recheck search')
      assert.equal(ctx.workingDirectory.get(ctx.agents.get(sessionId).session), checkout)
      assert.equal((await view()).tasks[0].projects.length, 3)
      actions.push(inspect)
      await send('Show the latest search results.')
      await until(() => answers.length === 7, 'latest evidence')
      await root.whenIdle()
      assert.match(JSON.stringify(answers[6].evidence), /Rechecked\./)
      git(checkout, 'add', 'result.txt')
      git(checkout, 'commit', '-qm', 'review me')
      const review = () => cobot.call({ op: 'review', sessionId }, signal)
      const preserved = await review()
      assert.ok(preserved.canMerge && preserved.sourceChangeCount > 0 && preserved.overlapCount === 0)
      assert.match(preserved.sourceDiff, /base\.txt/)
      writeFileSync(join(a.path, 'base.txt'), 'committed')
      const { revision, diff, canMerge } = await review()
      assert.ok(canMerge && diff.includes('+' + sessionId), diff)
      assert.equal((await cobot.call({ op: 'merge', sessionId, revision }, signal)).decision, 'merged')
      assert.equal(readFileSync(join(a.path, 'result.txt'), 'utf8'), sessionId)
      assert.equal((await view()).tasks[0].projects.find(p => p.sessionId === sessionId).worktree.decision, 'merged')
      const ids = assignments.slice(1).map(r => r.sessionId)
      const heads = []
      for (const [i, id] of ids.entries()) {
        const cwd = ctx.workingDirectory.get(ctx.agents.get(id).session)
        const file = ['pet.txt', 'settings.txt'][i]
        renameSync(join(cwd, 'result.txt'), join(cwd, file))
        git(cwd, 'add', file)
        git(cwd, 'commit', '-qm', file)
        const check = await status(id)
        assert.equal(check.state, 'changes')
        heads.push(check.head)
      }
      // The old panel action must be unavailable even with valid, current inputs.
      await assert.rejects(cobot.call({ op: 'integrate', sessionIds: ids, heads, requestId: randomUUID(),
        brief: 'Assert both files are non-empty.' }, signal), /unavailable/)
      actions.push(() => ['cobot_task', { action: 'delegate', taskId: tasks[0].id, workspace: a.id,
        worktree: true, dependsOn: ids[0], key: 'child', brief: 'Read the committed pet change.' }])
      await send('Review the first committed change in a fresh dependent worktree.')
      await until(() => answers.length === 8, 'dependency')
      await root.whenIdle()
      const child = ctx.workingDirectory.get(ctx.agents.get(answers[7].sessionId).session)
      assert.equal(git(child, 'rev-parse', 'HEAD'), heads[0])
      assert.deepEqual(answers[7].worktree.dependsOn, [assignments[1].worktree.branch])
      const integrate = async (key, brief, requireTests) => {
        const next = answers.length
        actions.push(() => ['cobot_task', { action: 'integrate', taskId: tasks[0].id, key,
          sessionIds: ids, brief, requireTests }])
        await send('Combine pet and settings. ' + brief + (requireTests ? ' Tests are required.' : ''))
        await until(() => answers.length === next + 1, key)
        await root.whenIdle()
        const result = answers[next]
        assert.equal(result.worktree.integration.count, ids.length)
        assert.equal(!!result.worktree.integration.requireTests, requireTests)
        return result
      }
      // A review-only report is bound to the current commit and never satisfies a required test.
      for (const requireTests of [false, true]) {
        const { sessionId } = await integrate(requireTests ? 'required' : 'labels', 'Review both labels.', requireTests)
        await until(async () => (await view()).tasks.flatMap(t => t.projects).some(p =>
          p.sessionId === sessionId && p.worktree.integration.outcome === (requireTests ? 'unknown' : 'reviewed')), 'review verdict')
        assert.equal((await cobot.call({ op: 'review', sessionId }, signal)).canMerge, !requireTests)
        assert.equal((await status(sessionId)).retest, requireTests)
        assert.equal(git(a.path, 'ls-files', 'pet.txt'), '')
      }
      const integration = await integrate('checks', 'Assert both files are non-empty.', true)
      const report = async () => (await view()).tasks.flatMap(t => t.projects)
        .find(p => p.sessionId === integration.sessionId)
      await until(async () => (await report())?.worktree.integration.outcome === 'passed', 'integration report')
      const after = await view()
      const combined = after.tasks.find(t => t.projects.some(p => p.sessionId === integration.sessionId))
      assert.equal(combined.id, tasks[0].id)
      assert.equal(combined.origin, tasks[0].origin)
      assert.match(await brief(integration.sessionId), /Assert both files are non-empty/)
      assert.equal((await status(integration.sessionId)).retest, false)
      assert.equal(git(a.path, 'ls-files', 'pet.txt'), '')
      const preview = () => cobot.call({ op: 'review', sessionId: integration.sessionId }, signal)
      const candidate = await preview()
      assert.ok(candidate.canMerge && candidate.diff.includes('pet.txt') && candidate.diff.includes('settings.txt'))
      const late = join(ctx.workingDirectory.get(ctx.agents.get(ids[0]).session), 'late.txt')
      writeFileSync(late, 'uncommitted')
      await assert.rejects(cobot.call({ op: 'merge', sessionId: integration.sessionId, revision: candidate.revision }, signal),
        /review_changed/)
      assert.equal(git(a.path, 'ls-files', 'pet.txt'), '')
      unlinkSync(late)
      const retest = await ctx.sessionController.prompt({ sessionId: integration.sessionId, requestId: randomUUID(),
        mode: 'queue', content: [{ type: 'text', text: 'Run failing check' }] }, signal)
      assert.ok(retest.accepted)
      await ctx.agents.get(integration.sessionId).whenIdle()
      assert.equal((await status(integration.sessionId)).retest, true)
      assert.equal((await preview()).canMerge, false)
      assert.equal((await report()).worktree.integration.outcome, 'failed')
      assert.doesNotMatch(JSON.stringify((await view()).messages), /Private retest details/)
      await assert.rejects(cobot.call({ op: 'merge', sessionId: integration.sessionId, revision: candidate.revision }, signal),
        /review_changed/)
      const fresh = await integrate('fresh', 'Assert both files are non-empty.', true)
      assert.notEqual(fresh.sessionId, integration.sessionId)
      const reviewFresh = () => cobot.call({ op: 'review', sessionId: fresh.sessionId }, signal)
      await until(async () => (await view()).tasks.flatMap(t => t.projects)
        .some(p => p.sessionId === fresh.sessionId && p.worktree.integration.outcome === 'passed'), 'fresh integration')
      await cobot.call({ op: 'merge', sessionId: fresh.sessionId, revision: (await reviewFresh()).revision }, signal)
      for (const [i, id] of ids.entries()) {
        assert.equal((await status(id)).state, 'included')
        assert.equal(git(a.path, 'merge-base', heads[i], 'HEAD'), heads[i])
      }
      writeFileSync(join(a.path, 'base.txt'), 'snapshot only')
      const next = answers.length
      actions.push(() => ['cobot_task', { action: 'delegate', taskId: tasks[0].id, workspace: a.id,
        worktree: true, snapshot: true, key: 'snapshot', brief: 'Inspect only' }])
      await send('Inspect the local snapshot of my tracked edits in a new worktree.')
      await until(() => answers.length === next + 1, 'snapshot')
      const snap = answers[next].sessionId
      await until(async () => (await view()).messages.some(m => m.project?.sessionId === snap && m.kind === 'complete'), 'snapshot receipt')
      const local = ctx.workingDirectory.get(ctx.agents.get(snap).session)
      assert.equal(readFileSync(join(local, 'base.txt'), 'utf8'), 'snapshot only')
      const info = await status(snap)
      assert.equal(info.state, 'clean')
      assert.ok(info.canClean && info.sourceDirty)
      assert.equal((await cobot.call({ op: 'review', sessionId: snap }, signal)).canMerge, false)
      assert.ok((await cobot.call({ op: 'cleanTree', sessionId: snap, head: info.head }, signal)).cleaned)
      assert.equal(git(a.path, 'rev-parse', answers[next].worktree.branch), info.head)
      assert.equal(git(a.path, 'status', '--porcelain'), before)

      // A single owner message should reach a final reply via native project
      // turns. No extra owner input and no receipt in the main CoBot thread.
      const crew = args => cobot.call({ op: 'crew', ...args }, signal)
      const { id: room } = await crew({ action: 'saveBot', bot: { name: 'Engineering', workspaceIds: [a.id, b.id] } })
      await policy(room, { mode: 'fixed', models: [worker], preference: 'balanced' })
      const chat = () => crew({ action: 'chat', room })
      const requests = []
      const replies = []
      // Hold one native turn until the other has completed a second round.
      holdContract = true
      crewTurn = async ({ results }, tools) => {
        requests.push(results)
        if (!results) {
          for (const { id, title } of [a, b]) replies.push(await tools.cobot_task.run({
            action: 'delegate', workspace: id, worktree: id === b.id, key: title, title, brief: 'Check contract ' + title,
          }))
          return { text: 'Both checks started.' }
        }
        if (results.some(p => p.answer === 'Contracts match.')) {
          if (holdContract) {
            assert.equal((await tools.cobot_task.run({ action: 'wait' })).waiting, true)
            holdContract = false
            return { text: '' }
          }
          const reply = 'Ready for review.'
          assert.ok((await tools.cobot_task.run({ action: 'await_user', reply })).waiting)
          return { text: reply }
        }
        replies.push(await tools.cobot_task.run({ action: 'continue', ref: results.find(p => p.title === 'B').ref,
          brief: 'Recheck both contracts' }))
        return { text: 'Checking compatibility.' }
      }
      await crew({ action: 'send', room, text: 'Check the two contracts together.' })
      await until(async () => {
        const page = await chat()
        if (page.error || replies.some(r => !r.dispatched)) throw Error(JSON.stringify({ error: page.error, replies }))
        return page.messages.length >= 3
      }, 'crew receipt')
      await until(async () => (await chat()).messages.length >= 4, 'crew follow-up')
      const final = await chat()
      assert.deepEqual(final.messages.map(m => m.text), ['Check the two contracts together.', 'Both checks started.',
        'Checking compatibility.', 'Ready for review.'])
      assert.equal(requests.length, 4)
      assert.deepEqual(requests.slice(1).map(rows => rows.filter(p => p.updated).map(p => p.title)), [['B'], ['B'], ['A']])
      assert.deepEqual(requests[1].map(p => p.answer), [undefined, 'Checked.'])
      assert.deepEqual(requests[1].map(p => p.checkout), ['original', 'worktree'])
      assert.deepEqual(requests[3].map(p => p.answer), ['Checked.', 'Contracts match.'])
      assert.ok(replies.every(r => r.dispatched))
      assert.equal(final.tasks.length, 1)
      assert.equal(final.tasks[0].projects.length, 2)
      for (const project of final.tasks[0].projects)
        assert.equal(ctx.agents.get(project.sessionId).model.current().model, worker.model)
      assert.equal(root.model.current().model, planner.model)
      await policy(room, null)
      assert.equal(final.tasks[0].replyId, final.messages.at(-1).id)
      assert.doesNotMatch(JSON.stringify((await view()).messages), /Contracts match|Checking compatibility|Ready for review/)

      // A chat request opens review. Only the owner's confirmation changes
      // the original checkout and sends the decision back to the coordinator.
      const target = final.tasks[0].projects.find(p => p.title === 'B').sessionId
      const cwd = ctx.workingDirectory.get(ctx.agents.get(target).session)
      writeFileSync(join(cwd, 'contract.txt'), 'verified')
      git(cwd, 'add', 'contract.txt')
      git(cwd, 'commit', '-qm', 'contract')
      writeFileSync(join(b.path, 'base.txt'), 'committed')
      crewTurn = async ({ results }, tools) => {
        const run = tools.cobot_task.run
        if (!results) {
          const receipt = (await run({ action: 'results' })).results.find(p => p.title === 'B')
          assert.equal(receipt.treeState, 'changes')
          const prompt = await run({ action: 'review', ref: receipt.ref })
          assert.ok(prompt.canMerge && !prompt.revision && !prompt.diff)
          return { text: 'Please confirm the changes.' }
        }
        const changed = results.filter(p => p.updated)
        assert.deepEqual(changed.map(p => p.decision), ['merged'])
        assert.equal(changed[0].mergedHead, git(b.path, 'rev-parse', 'HEAD'))
        const reply = 'Applied to the original branch.'
        assert.ok((await run({ action: 'finish', reply })).finished)
        return { text: reply }
      }
      await crew({ action: 'send', room, text: 'Apply the changes from B.' })
      await until(async () => (await chat()).messages.at(-1)?.text === 'Please confirm the changes.', 'private review')
      const roomView = () => cobot.call({ op: 'view', room }, signal)
      assert.equal((await roomView()).taskPrompt, undefined)
      assert.equal((await chat()).messages.at(-1).referenceTaskId, final.tasks[0].id)
      assert.equal(existsSync(join(b.path, 'contract.txt')), false)
      const contract = await cobot.call({ op: 'review', room, sessionId: target }, signal)
      await cobot.call({ op: 'merge', room, sessionId: target, revision: contract.revision, viaChat: true }, signal)
      await until(async () => (await chat()).messages.at(-1)?.text === 'Applied to the original branch.', 'private delivery')
      assert.equal((await roomView()).taskPrompt, undefined)
      assert.equal(readFileSync(join(b.path, 'contract.txt'), 'utf8'), 'verified')

      // Forward the admitted image alongside a scoped brief, keeping the owner's text private.
      let reportAttempts = 0
      crewTurn = async ({ results }, tools) => {
        if (results) {
          reportAttempts++
          throw Error('model_timeout')
        }
        const sent = await tools.cobot_task.run({ action: 'delegate', workspace: a.id, key: 'compare', title: 'Preview',
          brief: 'Compare the screenshot.', includeImages: true })
        assert.ok(sent.dispatched, JSON.stringify(sent))
        return { text: 'Checking preview.' }
      }
      await crew({ action: 'send', room, text: 'Check this design. PRIVATE-OWNER-TEXT', images: ['data:image/png;base64,' + png] })
      await until(async () => (await chat()).messages.at(-1)?.text.endsWith('Screenshot received.'), 'scoped image fallback')
      assert.equal(reportAttempts, 2)
      const failed = (await chat()).tasks.find(t => t.phase === 'report_failed')
      assert.ok(failed)
      const budget = () => memory.state.get('cobotBudget', {}).count
      const beforeRequest = budget()
      crewTurn = async ({ results, activeTasks, supplements }, { cobot_task }) => {
        if (!results) {
          const target = activeTasks.find(t => t.phase === 'report_failed')
          assert.ok((await cobot_task.run({ action: 'supplement', ref: target.ref })).supplemented)
          return { text: 'Using the existing result.' }
        }
        assert.deepEqual(supplements, ['Summarize that again.'])
        assert.equal(results[0].answer, 'Screenshot received.')
        const reply = 'Preview confirmed.'
        assert.ok((await cobot_task.run({ action: 'finish', reply })).finished)
        return { text: reply }
      }
      await crew({ action: 'send', room, text: 'Summarize that again.' })
      await until(async () => (await chat()).messages.at(-1)?.text === 'Preview confirmed.', 'report from chat')
      const recovered = (await chat()).tasks.find(t => t.id === failed.id)
      assert.equal(recovered.phase, 'delivered')
      assert.deepEqual(recovered.projects.map(p => p.sessionId), failed.projects.map(p => p.sessionId))
      assert.equal(budget(), beforeRequest)

      // A single project can return the complete answer without a second Bot call.
      let directTurns = 0
      crewTurn = async ({ results }, tools) => {
        directTurns++
        if (results) return { text: 'Unexpected summary.' }
        const sent = await tools.cobot_task.run({ action: 'delegate', workspace: a.id })
        assert.ok(sent.dispatched, JSON.stringify(sent))
        return { text: 'Checking the heading.' }
      }
      const count = (await chat()).messages.length
      await crew({ action: 'send', room, text: 'Verify the README heading.' })
      await until(async () => (await chat()).messages.length >= count + 3, 'direct project delivery')
      const direct = await chat()
      assert.equal(directTurns, 1)
      assert.equal(direct.messages.at(-1).text, 'The README heading is correct.')
      assert.equal(direct.tasks.find(t => t.replyId === direct.messages.at(-1).id)?.phase, 'delivered')
      await memory.update({ workspaces: [b.id] })
      assert.equal(await brief(sessionId), undefined)
      await assert.rejects(cobot.call({ op: 'review', sessionId: assignments[1].sessionId }, signal))
      assert.equal((await view()).tasks.length, 0)
      assert.ok(!(await view()).messages.some(m => m.project || m.text === summary))
      return
    }
    if (connectors) {
      ctx.systemPrompt.context({
        name: 'feishu:cli', required: true, interpolate: false, order: 30,
        text: () => 'Feishu CLI: run `lark-cli` by its absolute path ' + JSON.stringify(join(dir, 'lark-cli')) +
          '; the bare name may resolve to another installation or to none.',
      })
      const apps = (id, value) => cobot.call({ op: 'connectors', action: id ? 'set' : 'list', id, value,
        language: 'zh', zone: 'Asia/Shanghai' }, signal)
      const names = () => root.ctx.tools.getAll(root).map(tool => tool.name)
      const catalog = await apps()
      assert.deepEqual(catalog.items.map(item => item.id), ['feishu', 'github'])
      assert.ok(!names().includes('cobot_connector'))
      const initial = memory.state.get('cobotSchedules', {})
      const [tick] = Object.keys(initial)
      assert.deepEqual(Object.values(initial).map(s => s.type), ['heartbeat'])
      for (const id of ['github', 'feishu']) {
        const app = catalog.items.find(item => item.id === id)
        assert.ok(app.available && !app.enabled, JSON.stringify(catalog))
        await apps(id, true)
      }
      assert.ok(names().includes('cobot_connector'))
      assert.deepEqual(memory.state.get('cobotSchedules', {}), initial)
      if (followupTest) return require('./cobot-followup-host.cjs')({
        ctx, root, memory, cobot, experiments, send, sent, actions, answers, a, b, tick, marker, assertReplayable,
      })
      assert.ok(!('schedules' in await view()))
      const grants = () => memory.state.get('cobotConnectors', {})
      const mentions = () => ['cobot_connector', { app: 'feishu', operation: 'messages', params: { mentions: true } }]
      const reviews = () => ['cobot_connector', { app: 'github', operation: 'prs', params: { query: 'review-requested:@me' } }]
      const iso = ms => new Date(ms).toISOString().replace('.000Z', 'Z')
      const checkWindow = (feishu, github, since) => {
        const start = root.session.snapshotEvents().findLast(e => e.type === 'turn/start').time
        const end = Math.floor(start / 1000) * 1000
        const messages = JSON.parse(feishu.text).args
        const prs = JSON.parse(github.text)[0].args
        assert.equal(messages[messages.indexOf('--start') + 1], iso((since && Object.values(since.feishu.scans)[0].since) ?? end - 5 * 3600000))
        assert.equal(messages[messages.indexOf('--end') + 1], iso(end))
        const from = (since && Object.values(since.github.scans)[0].since) ?? end - 5 * 3600000
        assert.ok(prs.includes('updated:' + iso(from) + '..' + iso(end - 1000)), JSON.stringify(prs))
        assert.deepEqual(Object.values(grants().feishu.scans).map(c => c.since), [end])
        assert.deepEqual(Object.values(grants().github.scans).map(c => c.since), [end, end])
      }
      // A real DSH heartbeat can investigate without any project work or custom briefing.
      await ctx.schedule.edit({ id: tick, action: 'update', patch: {
        timing: { kind: 'every', every_seconds: 5 * 3600 },
      } }, root.id)
      actions.push(() => {
        assert.equal(cobot.status().mood, 'working')
        return ['cobot_connector', { operation: 'list' }]
      })
      actions.push(mentions)
      actions.push(() => ['cobot_connector', { app: 'feishu', operation: 'thread', params: { threadId: 'omt_123' } }])
      actions.push(reviews)
      actions.push(() => ['cobot_connector', { app: 'github', operation: 'diff', params: { repo: 'fixture/cobot', number: 6 } }])
      const preview = 'A new review is waiting for you.'
      const proposal = { title: 'Review export changes', summary: 'The Feishu mention requests a review of PR #27.',
        refs: ['feishu:om_export_review', 'github:fixture/cobot#27'] }
      actions.push(() => ['cobot_notify', { text: 'Review available', preview, items: [proposal] }])
      const beforeTick = requests
      const ran = await ctx.schedule.run({ id: tick })
      assert.ok(ran.lastDelivery, JSON.stringify(ran))
      await root.whenIdle()
      assert.equal(cobot.status().mood, 'idle')
      assert.deepEqual(answers[0]?.apps, ['github', 'feishu'], JSON.stringify(answers))
      assert.match(answers[1]?.text ?? '', /FEISHU-CANARY/, JSON.stringify(answers))
      assert.match(answers[2]?.text ?? '', /FEISHU-CANARY/)
      assert.match(answers[3]?.text ?? '', /GH-CANARY/)
      assert.match(answers[4]?.text ?? '', /GH-PATCH/)
      assert.deepEqual(answers[1].taskRefs, [proposal.refs[0]])
      assert.deepEqual(answers[3].taskRefs, [proposal.refs[1]])
      assert.equal(answers[5]?.published, true, JSON.stringify(answers[5]))
      assert.equal(requests - beforeTick, 6, 'five reads and one notification, no invisible summary')
      const discovery = latest.flatMap(m => m.content).findLast(part => part.text?.startsWith('[CoBot routine checks'))?.text
      for (const ref of proposal.refs) assert.ok(discovery?.includes('"taskRefs":["' + ref + '"]'))
      const { rounds, rows } = usage.view()
      const [followup] = rounds.filter(row => row.kind === 'followup')
      assert.equal(rounds.filter(row => row.kind === 'followup').length, 1)
      assert.equal(followup.connectorCalls, 5, 'three automatic searches and two details, excluding list and repeated queries')
      assert.equal(followup.calls, rows.find(r => r.kind === 'followup').calls)
      assert.equal(followup.input + followup.output, followup.calls * 110)
      checkWindow(answers[1], answers[3])
      assert.doesNotMatch(answers[2].text, /--start|--end/)
      assert.doesNotMatch(answers[4].text, /updated:/)
      const { messages, tasks } = await view()
      assert.ok(messages.some(m => m.text === 'Review available'), JSON.stringify(answers))
      assert.equal(tasks.length, 1, 'the Feishu request and GitHub review are one proposal')
      const [pending] = tasks
      assert.equal(pending.stage, 'proposed')
      assert.equal(pending.title, proposal.title)
      assert.deepEqual(pending.evidence.map(source => source.ref), proposal.refs)
      assert.deepEqual(messages.find(m => m.text === 'Review available').taskIds, [pending.id])
      assert.equal(pending.status, 'ended')
      assert.deepEqual(pending.projects, [], 'discovery alone cannot delegate work')
      assert.equal(existsSync(join(dir, 'gh.writes')), false)
      assert.equal(messages.filter(m => m.text === 'Review available').length, 1)
      assert.equal(cobot.status().reminder?.kind, 'briefing')
      assert.equal(cobot.petPreview(cobot.status().reminder.at), preview)
      assert.ok(!JSON.stringify([messages, cobot.status(), await cobot.call({ op: 'status' }, signal)]).includes(preview))
      assert.equal(memory.state.get('cobotBudget', { count: 0 }).count, 1)
      const journal = () => memory.activity.view({ source: 'cobot' })
      const first = journal()
      assert.equal(first.total, 1)
      assert.equal(first.rows[0].kind, 'followup')
      assert.equal(first.rows[0].notified, true)
      // Parallel discoveries can have the same timestamp and finish in any order.
      assert.deepEqual(first.rows[0].reads.map(r => r.app + '/' + r.operation).sort(),
        ['feishu/messages', 'feishu/thread', 'github/diff', 'github/issues', 'github/prs'])
      assert.doesNotMatch(JSON.stringify(first), /Review available|FEISHU-CANARY|GH-CANARY|GH-PATCH|omt_123|fixture\/cobot/)

      // Stagger the last successful checks. A foreground search must leave both untouched.
      const prior = grants()
      for (const scan of Object.values(prior.feishu.scans)) scan.since -= 8 * 3600000
      for (const scan of Object.values(prior.github.scans)) scan.since -= 2 * 3600000
      memory.state.set('cobotConnectors', prior)
      actions.push(mentions, reviews, () => ['cobot_connector', { operation: 'list' }])
      await send('What changed?')
      await root.whenIdle()
      assert.doesNotMatch(answers.at(-3).text, /--start|--end/)
      assert.doesNotMatch(answers.at(-2).text, /updated:/)
      assert.deepEqual(grants(), prior)
      assert.equal(answers.at(-1)?.previous?.[0].text, 'Review available', JSON.stringify(answers))
      const foreground = usage.view()
      const [chat] = foreground.rounds.filter(row => row.kind === 'chat')
      assert.equal(chat.connectorCalls, 2, 'an ordinary chat can use both apps without duplicating usage')
      assert.equal(chat.calls, foreground.rows.find(row => row.kind === 'chat').calls)
      assert.equal(journal().total, 1, 'Foreground chat never appears as background activity')

      // DSH rate-limits repeat deliveries by schedule ID. Recreate the isolated
      // fixture's heartbeat and verify that progress belongs to each grant.
      await ctx.schedule.edit({ id: tick, action: 'delete' }, root.id)
      await cobot.changed()
      const renewed = memory.state.get('cobotSchedules', {})
      assert.deepEqual(Object.values(renewed), Object.values(initial))
      actions.push(mentions, reviews)
      const next = await ctx.schedule.run({ id: Object.keys(renewed)[0] })
      assert.ok(next.lastDelivery, JSON.stringify(next))
      await root.whenIdle()
      checkWindow(answers.at(-2), answers.at(-1), prior)
      assert.equal(journal().total, 2)
      assert.equal(journal().rows[0].notified, false)
      assert.ok(!memory.history.list('global').some(s => s.source.sessionId === root.id))
      const history = root.session.snapshotEvents()
      const quiet = history.slice(history.findLastIndex(e => e.type === 'turn/start'))
      const retired = quiet.flatMap(e => e.type === 'user/message' && e.data.source.kind === 'schedule' ? [e.data.id] :
        e.type === 'assistant/message' || e.type === 'tool/result' ? [e.data.message.id] : [])
      const before = root.session.deriveMessages()
      assert.ok(retired.length >= 6 && retired.every(id => before.some(message => message.id === id)))
      await send('Continue the foreground conversation')
      await root.whenIdle()
      assert.ok(!latest.some(message => retired.includes(message.id)), 'no silent connector exchange in the next request')
      assert.ok(!latest.some(message => message.source.kind === 'cobot-heartbeat-retired'))
      assert.match(JSON.stringify(latest), /Review available/)
      assert.match(JSON.stringify(latest), /What changed\?/)
      assert.deepEqual(root.session.snapshotEvents().slice(0, history.length), history)
      assert.equal(journal().total, 2)

      // A real foreground turn can prepare a change. Only the chat decision
      // should reach the offline CLI, even if the user confirms twice.
      const writes = join(dir, 'gh.writes')
      const change = { action: 'close', repo: 'fixture/cobot', number: 23 }
      await cobot.call({ op: 'connectors', action: 'write', id: 'github', value: true }, signal)
      actions.push(() => ['cobot_connector', { app: 'github', operation: 'propose', params: change }])
      await send('Close issue #23 in fixture/cobot, then draft a reply for review.')
      await root.whenIdle()
      const { id } = answers.at(-1)
      assert.ok(id)
      assert.deepEqual((await view()).connectorChanges, [{ id, app: 'github', ...change, status: 'pending' }])
      assert.equal(existsSync(writes), false)
      // Capture the very first model input after approval, before any tool
      // could look up a status. The result itself cannot authorize a write.
      const results = () => latest.filter(m => m.source.kind === 'cobot-result')
        .flatMap(m => JSON.parse(m.content[0].text.split('\n')[0].slice('[CoBot action results] '.length)))
      const draft = 'Thanks for the report. Issue #23 is now closed.'
      const beforeApproval = requests
      let delivered
      actions.push(() => {
        delivered = results()
        return ['cobot_connector', { app: 'github', operation: 'propose', params: { ...change, number: 24 } }]
      }, () => ['cobot_notify', { text: draft }])
      const approve = () => cobot.call({ op: 'connectorDecision', action: 'approve', id }, signal)
      assert.deepEqual(await approve(), { status: 'done' })
      await assert.rejects(approve(), /conflict/)
      await until(() => delivered, 'automatic action follow-up', 'direct_request_required')
      await root.whenIdle()
      assert.equal(requests, beforeApproval + 2, 'no invisible model summary after the two scripted tool calls')
      assert.deepEqual(delivered, [{ app: 'github', ...change, status: 'done' }])
      assert.equal(answers.at(-2)?.error, 'direct_request_required')
      const activity = journal()
      assert.equal(activity.total, 3)
      assert.equal(activity.rows[0].notified, true)
      assert.deepEqual(activity.rows[0].reads, [], 'no routine scans on approval')
      assert.equal(readFileSync(writes, 'utf8'), JSON.stringify(['issue', 'close', '23', '--repo', change.repo]) + '\n')
      const after = await view()
      assert.deepEqual(after.connectorChanges, [{ id, app: 'github', ...change, status: 'done' }])
      assert.equal(after.messages.filter(m => m.text === draft).length, 1)
      await send('Make the draft shorter.')
      await root.whenIdle()
      assert.deepEqual(results(), delivered)
      assert.ok(JSON.stringify(latest).includes(draft))

      const deployment = { action: 'deploy', repo: 'fixture/cobot', workflow: 'deploy.yml', ref: 'main' }
      actions.push(() => ['cobot_connector', { app: 'github', operation: 'propose', params: deployment }])
      await send('Deploy the approved revision')
      await root.whenIdle()
      const dispatch = answers.at(-1).id
      await cobot.call({ op: 'connectorDecision', action: 'approve', id: dispatch }, signal)
      // A foreground turn arriving first consumes the same queued evidence.
      const beforeQuestion = requests
      await send('Which run did that start?')
      await root.whenIdle()
      assert.equal(requests, beforeQuestion + 1)
      assert.deepEqual(results(), [...delivered, { app: 'github', ...deployment, status: 'done', runId: 731 }])
      assert.equal((await view()).connectorChanges.find(item => item.id === dispatch).runId, 731)
      assert.equal(grants().github.deployments[0].completed, undefined)
      // No scripted tools at all. A real tick must supply new issue evidence
      // and verify only the acknowledged run, without replaying the POST.
      const count = answers.length
      let replacement = renewed
      async function checkWorkflow() {
        await ctx.schedule.edit({ id: Object.keys(replacement)[0], action: 'delete' }, root.id)
        await cobot.changed()
        replacement = memory.state.get('cobotSchedules', {})
        const cursors = grants()
        // The watch is a separate cursor. Simulate one minute since dispatch
        // even when both real host ticks land within the very same second.
        cursors.github.deployments[0].dispatchedAt -= 60000
        for (const grant of Object.values(cursors))
          for (const scan of Object.values(grant.scans ?? {})) scan.since -= 60000
        memory.state.set('cobotConnectors', cursors)
        await ctx.schedule.run({ id: Object.keys(replacement)[0] })
        await root.whenIdle()
      }
      // Only fail the first flush immediately after the workflow receipt.
      // The host log already contains its record when the next tick retries.
      const workflow = e => e.type === 'plugin:cobot/notification' && e.data.text.includes('/actions/runs/731')
      const sessions = ctx.get('sessions')
      const flush = sessions.flush
      const priorLatest = cobot.status().latest
      let failed = false
      sessions.flush = function (session, ...args) {
        if (!failed && session === root.session && workflow(session.snapshotEvents().at(-1))) {
          failed = true
          return false
        }
        return flush.call(this, session, ...args)
      }
      try {
        await checkWorkflow()
      } finally {
        sessions.flush = flush
      }
      assert.equal(failed, true)
      assert.equal(grants().github.deployments[0].completed, undefined)
      assert.equal(cobot.status().latest, priorLatest)
      assert.equal(root.session.snapshotEvents().filter(workflow).length, 1)
      // Changing an unrelated grant invalidates mixed-source drafts and
      // observations, while the verified GitHub dispatch remains actionable.
      await apps('feishu', false)
      assert.ok(!(await view()).tasks.some(task => task.id === pending.id), 'revocation hides the mixed-source proposal')
      await apps('feishu', true)
      await checkWorkflow()
      const recovered = cobot.status()
      assert.ok(recovered.latest > priorLatest)
      assert.deepEqual(recovered.reminder, { kind: 'briefing', at: recovered.latest })
      assert.equal(root.session.snapshotEvents().filter(workflow).length, 1)
      assert.equal(answers.length, count)
      const routineMarker = '[CoBot routine checks'
      const evidence = latest.flatMap(m => m.content).findLast(part => part.text?.startsWith(routineMarker))?.text
      assert.match(evidence, /Feedback on export/)
      assert.match(evidence, /repo:fixture\/cobot/)
      assert.match(evidence, /"runId":731.*"conclusion":"success"/)
      assert.equal(grants().github.deployments[0].completed, true)
      assert.equal((await view()).messages.filter(m => m.text.includes('/actions/runs/731')).length, 1)
      assert.equal(journal().rows[0].notified, true)
      assert.equal(readFileSync(writes, 'utf8').trim().split('\n').length, 2)
      assert.equal(journal().rows[0].reads.length, 5)
      assert.equal(journal().rows[0].reads.find(r => r.app === 'feishu').empty, true)
      assert.ok(!(await view()).messages.some(m => m.text.includes(routineMarker)))
      assert.ok(!JSON.stringify(journal()).includes('Feedback on export'))
      await apps('feishu', false)
      assert.equal(journal().total, 0, 'Revoking one app hides mixed-source observations')
      assert.equal((await view()).messages.filter(m => m.text.includes('/actions/runs/731')).length, 1)
      assert.ok(names().includes('cobot_connector'))
      assert.ok(!(await view()).messages.some(m => m.text === 'Review available'))
      await apps('github', false)
      assert.equal((await view()).messages.filter(m => m.text.includes('/actions/runs/731')).length, 0)
      assert.equal(cobot.status().reminder, undefined)
      assert.ok(!names().includes('cobot_connector'))
      await send('After revocation')
      await root.whenIdle()
      assert.doesNotMatch(JSON.stringify(latest), /GH-CANARY|FEISHU-CANARY/)
      assert.deepEqual(results(), [])
      assert.ok(!JSON.stringify(latest).includes(draft))
      assert.deepEqual(memory.state.get('cobotSchedules', {}), replacement)
      assertReplayable(root.session, 'cobot-heartbeat-retired')
      return
    }
    if (context) {
      const session = root.session
      const ask = async text => {
        const previous = sent.length
        await send(text)
        await root.whenIdle()
        const end = session.snapshotEvents().findLast(e => e.type === 'turn/end')
        assert.equal(end.data.reason.kind, 'completed', JSON.stringify(end.data.reason))
        assert.ok(sent.length > previous)
        assert.match(JSON.stringify(latest), new RegExp(text))
      }
      if (compression) return require('./cobot-compression.cjs')({ ctx, sdk, root, ask, a, compression, usage, actions, sent })
      const source = { sessionId: 'synthetic', origin: 'user', time: 101, start: 1, end: 3, provider: 'cobot-offline' }
      memory.rememberRoute('global', { provider: 'cobot-offline', model: 'scripted' })
      const seed = value => memory.files.append('global', 'note', source, value).path
      const forget = path => memory.pipeline.forget('global', [source], [], { selected: { scope: 'global', path } })
      const engine = ctx.agentPresets.serviceFor(root, 'compaction')
      const compact = () => engine.compactNow(root, signal)
      actions.push(() => ['memory_search', { scope: 'global', query: 'nothing' }])
      actions.push(() => ['conversation_search', { scope: 'global', query: 'nothing' }])
      await ask('Empty lookups preserve this question')
      assert.equal(latest.filter(m => m.role === 'tool').length, 2)
      const first = seed('ERASE-ONE')
      const longTurn = '证'.repeat(9000)
      await ask('Seed note ' + longTurn)
      assert.match(JSON.stringify(latest), /ERASE-ONE/)
      // After the first update moves the background past the long turn,
      // the next edit must preserve that prefix in the actual provider input.
      const edit = text => memory.files.edit('global', memory.files.view('global').version, first, text)
      edit('ERASE-ONE revision A')
      await ask('Check the first edit')
      const background = latest.findIndex(m => JSON.stringify(m).includes('revision A'))
      assert.ok(background > 0)
      const prefix = latest.slice(0, background)
      assert.ok(JSON.stringify(prefix).includes(longTurn))
      edit('ERASE-ONE revision B')
      await ask('Check the second edit')
      assert.deepEqual(latest.slice(0, prefix.length), prefix)
      assert.doesNotMatch(JSON.stringify(latest), /revision A/)
      assert.equal(latest.filter(m => JSON.stringify(m).includes('revision B')).length, 1)
      await compact()
      await ask('Before erasure')
      assert.match(JSON.stringify(latest), /Summarized ERASE-ONE/)
      await forget(first)
      const after = sent.length
      await ask('After erasure')
      assert.doesNotMatch(JSON.stringify(sent.slice(after)), /ERASE-ONE/)
      Object.assign(source, { start: 6, end: 8 })
      const second = seed('ERASE-TWO')
      await ask('Another note')
      assert.match(JSON.stringify(latest), /ERASE-TWO/)
      await forget(second)
      const count = sent.length
      // Manual compaction bypasses pre-step. The final gate must reject the
      // stale request before the adapter is reached.
      await assert.rejects(compact())
      assert.equal(sent.length, count)
      await ask('Clean context')
      await compact()
      assert.doesNotMatch(JSON.stringify(sent.slice(count)), /ERASE-ONE|ERASE-TWO/)
      const file = 'abcdef '.repeat(250)
      writeFileSync(join(a.path, 'read.txt'), file)
      for (let i = 0; i < 3; ++i) actions.push(() => ['cobot_workspace', { workspace: a.id, path: 'read.txt' }])
      await ask('Read repeatedly')
      const results = latest.filter(m => m.role === 'tool')
      assert.equal(results.length, 3)
      assert.equal(JSON.parse(results[0].content[0].text).text, file)
      for (const result of results.slice(1)) assert.equal(JSON.parse(result.content[0].text).sameAsCall, results[0].toolCallId)
      const seq = session.surface.nodes.find(seq => session.eventAt(seq).type === 'tool/result')
      // Force the host's next automatic compaction to split this tool group.
      const check = engine.compactIfNeeded
      engine.compactIfNeeded = (agent, reason, signal) => engine.compactRegion(session.surface.nodes[1], seq, agent, signal)
      try {
        await ask('Check retained evidence')
      } finally {
        engine.compactIfNeeded = check
      }
      const remaining = latest.filter(m => m.role === 'tool')
      assert.equal(remaining.length, 2)
      for (const result of remaining) assert.equal(JSON.parse(result.content[0].text).text, file)
      // Large plain-text results, with old and current turns in the same
      // long-lived session. Only completed independently readable turns qualify.
      const old = '旧证据'.repeat(3500) + 'MID-FILE-MARKER' + '原文'.repeat(5400)
      for (let i = 0; i < 4; ++i) {
        const path = 'large-' + i
        writeFileSync(join(a.path, path), old + i)
        actions.push(() => ['cobot_workspace', { workspace: a.id, path }])
        await ask('Large read ' + i)
      }
      await ask('Retain three completed turns')
      const projections = latest.filter(m => m.role === 'tool').map(m => JSON.parse(m.content[0].text))
      assert.equal(projections.filter(p => p.omitted).length, 1)
      const locator = projections.find(p => p.omitted).conversation_search
      assert.equal(projections.filter(p => p.text?.includes('MID-FILE-MARKER')).length, 3)
      writeFileSync(join(a.path, 'large-0'), 'New file body')
      let offset = 0, raw = ''
      do {
        const page = await invoke(memory, root, 'conversation_search', { ...locator, offset })
        raw += page.records.flatMap(r => r.passages.map(p => p.text)).join('')
        offset = page.nextOffset
      } while (offset !== undefined)
      assert.equal(JSON.parse(raw).text, old + '0')
      const wrong = await invoke(memory, root, 'conversation_search', { ...locator, eventVersion: '0'.repeat(64) })
      assert.deepEqual(wrong.records, [])
      await memory.update({ workspaces: [b.id] })
      await assert.rejects(invoke(memory, root, 'conversation_search', locator), /unavailable/)
      await ask('Withdraw old workspace')
      assert.doesNotMatch(JSON.stringify(latest), /MID-FILE-MARKER|旧证据/)
      const daily = usage.view({ days: 1 })
      assert.ok(daily.rows.some(r => r.kind === 'compaction' && r.calls))
      assert.ok(daily.rows.some(r => r.kind === 'chat' && r.replySamples && r.replyMs > 0))
      assert.ok(daily.diagnostics.some(r => r.references === 'visible'))
      assert.ok(daily.diagnostics.some(r => r.prune === 'visible'))
      assert.ok(daily.diagnostics.some(r => r.compression === 'default'))
      assertReplayable(session, 'cobot-memory-moved')
      return
    }
    function checkToolPrefix() {
      const [first, continuation] = cobotSchemas
      assert.ok(first && continuation, 'expected an initial request and a tool continuation')
      const names = first.map(tool => tool.name)
      assert.ok(names.includes('cobot_task'))
      assert.equal(names.includes('memory_read'), !ptc)
      for (const name of ['bash', 'run_code', 'write', 'read_file', 'schedule_create'])
        assert.ok(!names.includes(name), 'unexpected tool in the first CoBot request: ' + name)
      assert.deepEqual(continuation.map(tool => tool.name), names)
      assert.ok(JSON.stringify(continuation) === JSON.stringify(first), 'tool schemas and order remain stable')
    }
    if (ptc) {
      // Run this in a separate host so the delivery floor stays clear for
      // the project event tested below. The schedule itself is still active.
      const heartbeat = Object.entries(memory.state.get('cobotSchedules', {})).find(([, row]) => row.type === 'heartbeat')
      assert.ok(heartbeat, 'CoBot registers a recurring check')
      const before = requests
      const delivery = await ctx.schedule.run({ id: heartbeat[0] })
      assert.equal(delivery.lastDelivery?.targetSessionId, root.id)
      await root.whenIdle()
      assert.equal(requests, before, 'An idle heartbeat must not call the model')
      assert.equal(memory.state.get('cobotBudget', { count: 0 }).count, 0, 'An idle heartbeat costs no daily wakeup')
      const lastTurn = root.session.snapshotEvents().findLast(e => e.type === 'turn/end')
      assert.equal(lastTurn?.data.reason.kind, 'completed', 'Idle checks are successful no-ops')
      const old = await ctx.schedule.edit({
        id: heartbeat[0], action: 'update', patch: {
          title: 'CoBot', prompt: '[CoBot heartbeat] Check active tasks and the plan. Stay silent unless something useful changed.',
          active: false, timing: { kind: 'every', every_seconds: 7200 },
        },
      }, root.id)
      memory.state.set('cobotLanguage', 'zh')
      await cobot.changed()
      const upgraded = await ctx.schedule.view({ id: heartbeat[0] })
      assert.match(upgraded.title, /任务跟进/)
      assert.match(upgraded.prompt, /没有待跟进事项/)
      assert.equal(upgraded.status, 'paused')
      assert.equal(upgraded.everySeconds, 7200)
      assert.equal(upgraded.scheduledAt, old.scheduledAt)
      assert.deepEqual(upgraded.lastDelivery, delivery.lastDelivery)
      assert.deepEqual(
        ctx.tools.getAll().map((t) => t.name),
        ['run_code']
      )
      actions.push(() => ['cobot_task', { action: 'list' }])
      await send('List workspaces')
      await until(() => answers.length === 1, 'CoBot tool under PTC')
      await root.whenIdle()
      checkToolPrefix()
      assert.equal(answers[0].workspaces.length, 2)
      const { rows } = usage.view({ days: 1 })
      assert.equal(rows.find(r => r.kind === 'followup')?.skipped, 1)
      assert.ok(rows.some(r => r.kind === 'chat' && r.calls > 0))
      assert.ok(!root.ctx.tools.getAll(root).some((t) => t.name === 'run_code'))
      for (const enabled of [true, false]) {
        const before = cobotSchemas.length
        await memory.update({ enabled })
        await send('Check the current memory setting')
        await root.whenIdle()
        assert.ok(cobotSchemas.length > before)
        assert.equal(cobotSchemas[before].some(t => t.name === 'memory_read'), enabled)
      }
      return
    }
    const scope = memory.project(b.path).id
    const source = {
      sessionId: 'earlier',
      start: 0,
      end: 8,
      time: 100,
      project: scope,
      origin: 'user',
      provider: 'cobot-offline',
    }
    const { path } = memory.files.append(scope, 'session', source, '# ONLY-OLD-DETAIL')
    memory.rememberRoute(scope, { provider: 'cobot-offline', model: 'scripted' })
    readInProject = { root: b.path, path }
    actions.push(() => ['cobot_task', { action: 'start', key: 'request' }])
    for (const w of [a, b])
      actions.push(() => [
        'cobot_task',
        {
          action: 'delegate',
          taskId: answers[0].id,
          key: 'first',
          workspace: w.id,
          brief: 'Inspect only ' + w.title,
          goal: w === a,
          rounds: 2,
        },
      ])
    await send('Private marker 1701')
    await until(() => answers.length >= 3, 'delegations')
    checkToolPrefix()
    const goalAgent = ctx.agents.get(answers[1].sessionId)
    const singleAgent = ctx.agents.get(answers[2].sessionId)
    await until(() => ctx.goals.get(goalAgent)?.phase === 'blocked', 'goal round cap')
    assert.equal(ctx.goals.get(goalAgent).roundsStarted, 2)
    assert.equal(ctx.goals.get(goalAgent).blockedReason.code, 'round-limit')
    await singleAgent.whenIdle()
    const delegatedIds = [goalAgent.id, singleAgent.id]
    const badges = await cobot.call({ op: 'assignments', sessionIds: [...delegatedIds, root.id] }, signal)
    assert.deepEqual(badges.sessionIds.sort(), delegatedIds.sort())
    assert.equal(await brief(goalAgent.id), 'Inspect only ' + a.title)
    assert.equal(await brief(singleAgent.id), 'Inspect only ' + b.title)
    assert.ok(
      singleAgent.session.snapshotEvents().some((e) => e.type === 'user/message' && e.data.source.kind === 'cobot')
    )
    await until(
      async () => (await view()).messages.some((m) => m.role === 'activity' && m.text === 'event'),
      'event wake'
    )
    await root.whenIdle()

    // Count accepted streams once, including the tool step and its follow-up.
    // The scripted adapter supplies the same split for all synthetic calls.
    const { rows } = usage.view({ days: 1 })
    for (const kind of ['chat', 'followup', 'delegated'])
      assert.ok(rows.some(row => row.kind === kind && row.calls > 0), 'missing ' + kind + ' usage')
    for (const row of rows) {
      assert.equal(row.reports, row.calls)
      assert.equal(row.cacheReports, row.calls)
      assert.equal(row.input, row.calls * 97)
      assert.equal(row.hit, row.calls * 30)
      assert.equal(row.output, row.calls * 13)
    }
    const taskId = answers[0].id
    const reports = async () => (await view()).messages.filter(m => m.project)
    await until(async () => (await reports()).some(m => m.kind === 'complete'), 'automatic completion')
    const initial = await reports()
    assert.equal(initial.filter(m => m.kind === 'delegated').length, 2)
    const done = initial.filter(m => m.project.sessionId === singleAgent.id)
    assert.deepEqual(done.map(m => m.kind), ['delegated', 'complete'])
    assert.match(done[1].text, /Checked\./)
    assert.doesNotMatch(JSON.stringify(done), /ONLY-OLD-DETAIL/)
    assert.ok((await cobot.call({ op: 'status' }, signal)).notification.at)
    const search = async (scope, query) =>
      (await invoke(memory, singleAgent, 'conversation_search', { scope, query })).records
    const read = singleAgent.session.snapshotEvents().find((e) => e.type === 'tool/result')
    assert.match(JSON.stringify(read?.data.message.content), /ONLY-OLD-DETAIL/)
    await memory.pipeline.forget(scope, [source], [], { selected: { scope, path } })
    assert.equal((await invoke(memory, singleAgent, 'memory_read', { scope: 'project', path })).status, 'not_found')
    assert.deepEqual(await search('project', 'ONLY-OLD-DETAIL'), [])
    actions.push(() => ['cobot_task', { action: 'status', taskId, sessionId: singleAgent.id }])
    await send('Check the task in B')
    await until(() => answers.length === 4, 'delegation evidence')
    await root.whenIdle()
    assert.doesNotMatch(JSON.stringify(answers[3]), /ONLY-OLD-DETAIL/)
    assert.match(JSON.stringify(answers[3].evidence), /Checked\./)
    assert.deepEqual(await search('project', 'Check the task in B'), [])
    const own = await invoke(memory, root, 'conversation_search', {
      scope: 'project',
      workspace: b.id,
      query: 'Check the task in B',
    })
    assert.equal(own.records.length, 1)
    assert.deepEqual(await search('project', 'ONLY-OLD-DETAIL'), [])
    actions.push(() => ['cobot_task', { action: 'status', taskId, sessionId: goalAgent.id }])
    await send('Why did A stop?')
    await until(() => answers.length === 5, 'goal status')
    await root.whenIdle()
    assert.equal(answers[4].blockedReason, 'round-limit')
    assert.equal((await view()).tasks[0].remaining, 9)
    const goalId = ctx.goals.get(goalAgent).id
    actions.push(() => ['cobot_task', { action: 'resume', taskId, sessionId: goalAgent.id }])
    await send('Continue A for one more round.')
    await until(() => ctx.goals.get(goalAgent).roundsStarted === 3, 'continued goal')
    await root.whenIdle()
    await goalAgent.whenIdle()
    assert.equal(answers[5].maxGoalRounds, 3)
    assert.equal(ctx.goals.get(goalAgent).id, goalId)
    assert.equal((await view()).tasks[0].remaining, 8)
    assert.equal((await view()).tasks[0].projects.length, 2)

    const timing = {
      kind: 'daily',
      daily: { time: new Date(Date.now() + 4500).toISOString().slice(11, 19), time_zone: 'UTC' },
    }
    actions.push(() => ['cobot_workspace', { workspace: a.id, path: '.' }])
    // A mixed envelope still needs the briefing model and the original
    // workspace history. Its reminders always keep their registered wording.
    for (const title of ['A-ONLY-CANARY', 'Second', 'Briefing']) {
      const type = title === 'Briefing' ? 'briefing' : 'reminder'
      actions.push(() => ['cobot_schedule', { action: 'create', type, title, text: title, timing }])
    }
    await send('Set reminders A-ONLY-CANARY and Second, plus Briefing')
    await until(() => answers.length === 10, 'schedule creation')
    await root.whenIdle()
    const reminders = answers.slice(-3, -1).map(({ id, scheduledAt }) => ({ id, due: scheduledAt }))
    actions.push(() => ['cobot_notify', { text: 'Only first', reminders: reminders.slice(0, 1) }])
    const notices = async () => (await view()).messages.filter((m) => m.role === 'notification' && !m.project).map((m) => m.text)
    await until(async () => (await notices()).length === 2, 'reminder fallback')
    // Local notices can arrive before the mixed turn has even reached its
    // model. Avoid splicing the next human message into the scheduled turn.
    await until(() => answers.length === 11, 'merged briefing tool result')
    await root.whenIdle()
    const ids = await Promise.all(
      reminders.map(async ({ id }) => (await ctx.schedule.history({ id, limit: 1 })).records[0].messageId)
    )
    assert.equal(ids[0], ids[1])
    actions.push(() => ['cobot_notify', { text: 'Late duplicate', reminders }])
    await send('Check late notification')
    await root.whenIdle()
    assert.deepEqual(await notices(), ['A-ONLY-CANARY', 'Second'])
    assert.equal(answers.at(-1).published, false)
    const scopeA = memory.project(a.path).id
    const deliveries = memory.history.list(scopeA).filter((s) => s.source.cobot && s.source.origin === 'schedule')
    assert.equal(deliveries.length, 1)
    assert.equal(deliveries[0].workspace, a.path)
    assert.ok(
      (await memory.history.search(scopeA, 'A-ONLY-CANARY', undefined, 0, root.id)).records.some(
        (row) => row.origin === 'schedule' && row.passages.some((p) => p.role === 'schedule')
      )
    )
    assert.deepEqual(await search('global', 'A-ONLY-CANARY'), [])

    // A panel decision writes a receipt, without impersonating an owner
    // message or waking the model. The next real question carries the update.
    assert.ok((await view()).tasks.find(t => t.id === taskId)?.canCancel)
    const priorEvents = root.session.snapshotEvents().length
    const priorCalls = requests
    const cancelled = await cobot.call({ op: 'cancelTask', taskId }, signal)
    assert.ok(['cancelled', 'stopping'].includes(cancelled.status))
    await root.whenIdle()
    const appended = root.session.snapshotEvents().slice(priorEvents)
    assert.ok(!appended.some(e => e.type === 'user/message' || e.type === 'turn/start'))
    assert.equal(requests, priorCalls, 'panel cancellation must not ask the model to summarize it')
    const receipts = (await view()).messages.filter(m => m.taskAction?.taskId === taskId && m.taskAction.action === 'cancel')
    assert.equal(receipts.length, 1)
    assert.equal(receipts[0].role, 'notification')
    assert.equal(receipts[0].taskAction.source, 'panel')
    assert.equal(receipts[0].taskAction.status, cancelled.status)
    assert.match(receipts[0].text, /取消|停止|cancel|stop/i)
    assert.ok(!receipts[0].text.includes(taskId), 'the internal task ID belongs in metadata only')
    const question = 'What changed since we last spoke?'
    await send(question)
    await root.whenIdle()
    const updateAt = latest.findLastIndex(m => m.source?.kind === 'cobot-task-updates')
    const questionAt = latest.findLastIndex(m => m.source?.kind === 'user' && m.content.some(p => p.text?.includes(question)))
    assert.ok(updateAt >= 0 && updateAt < questionAt, 'the task update precedes the real question')
    const update = latest[updateAt].content.map(p => p.text).join('')
    assert.match(update, /^\[CoBot task updates\]/)
    const facts = JSON.parse(update.split('\n', 1)[0].slice('[CoBot task updates]'.length))
    const fact = facts.find(item => item.taskId === taskId && item.action === 'cancel')
    assert.equal(fact?.source, 'panel')
    assert.equal(fact.status, cancelled.status)
    assert.ok(fact.completedSessionIds.includes(singleAgent.id), 'cancellation keeps the completed result')
    assert.equal((await view()).messages.findLast(m => m.role === 'user').text, question)

    await memory.update({ workspaces: [b.id] })
    assert.deepEqual(await notices(), [])
    assert.ok(!(await view()).messages.some(m => m.taskAction?.taskId === taskId))
    assert.ok((await reports()).every(m => m.project.sessionId === singleAgent.id))
    assert.equal((await reports()).filter(m => m.kind === 'complete').length, 1)
    assert.equal(memory.history.authorized(deliveries[0]), false)
    assert.deepEqual(await search('global', 'A-ONLY-CANARY'), [])
    assert.deepEqual(await search('project', 'A-ONLY-CANARY'), [])
    assert.deepEqual((await memory.history.search(scopeA, 'A-ONLY-CANARY', undefined, 0, root.id)).records, [])
    await send('After revocation')
    await root.whenIdle()
    assert.ok(!latest.some(m => m.source?.kind === 'cobot-task-updates'))
    assert.doesNotMatch(JSON.stringify(latest), /Private marker 1701|A-ONLY-CANARY/)
    assert.match(JSON.stringify(latest), /After revocation/)
    assert.deepEqual(
      (await view()).tasks[0].projects.map((row) => row.workspace),
      [b.id]
    )
    // A reminder by itself needs neither a model request nor wake-up credit.
    actions.push(() => ['cobot_schedule', {
      action: 'create', type: 'reminder', title: 'Walk', text: 'Walk', timing: { kind: 'every', every_seconds: 3600 },
    }])
    await send('Remind me to Walk')
    await root.whenIdle()
    const alarm = answers.at(-1)
    assert.ok(alarm.id)
    const before = requests
    const count = memory.settings().dailyBudget
    memory.state.set('cobotBudget', { day: new Date().toDateString(), count })
    await ctx.schedule.run({ id: alarm.id })
    await root.whenIdle()
    await until(async () => (await notices()).includes('Walk'), 'local reminder')
    assert.deepEqual(await notices(), ['Walk'])
    assert.equal(requests, before)
    assert.equal(memory.state.get('cobotBudget', {}).count, count)
    // Exercise the real controller's image admission and the owner's history read.
    const upload = images => cobot.call({ op: 'send', text: '', images, requestId: randomUUID() }, signal)
    await assert.rejects(upload(['data:image/png;base64,YWJj']), /image_invalid/)
    assert.ok((await upload(['data:image/png;base64,' + png])).accepted)
    await root.whenIdle()
    assert.ok(latest.findLast(m => m.source?.kind === 'user').content.some(p => p.type === 'image'))
    const photo = (await view()).messages.findLast(m => m.role === 'user')
    assert.equal(photo.imageCount, 1)
    assert.equal(photo.text, '')
    const receipt = await cobot.call({ op: 'images', sessionId: root.id, id: photo.id }, signal)
    assert.match(receipt.images[0], /^data:image\//)
  }
  function finish(result) {
    writeFileSync(marker + '.tmp', result)
    renameSync(marker + '.tmp', marker)
  }
  ctx.appReady.onReady(
    () =>
      void verify().then(
        () => finish('ok'),
        (error) => finish(error.stack || String(error))
      )
  )
}
