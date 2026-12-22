// Standalone fixture, copied into verify.mjs's throwaway profile.
const { existsSync, readFileSync, writeFileSync } = require('node:fs')
const { createRequire } = require('node:module')
const { randomUUID } = require('node:crypto')
const { delimiter, dirname, join } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
exports.name = 'memory-bond-ui-fixture'
exports.inject = ['llm', 'agents', 'appReady', 'workspaceRegistry', 'sessionController', 'settings', 'schedule']
exports.apply = (ctx, config) => {
  // Desktop may prepend the user's CLI directories at launch. Resolve the
  // test's offline gh first, just as the Web host does.
  process.env.PATH = dirname(config.spec) + delimiter + process.env.PATH
  const spec = JSON.parse(readFileSync(config.spec, 'utf8'))
  const load = createRequire(join(spec.runtime, 'package.json'))
  const { LlmAdapter } = load('@deepseek-ai/dsh-llm')
  function *reply(text) {
    yield { type: 'block-start', blockType: 'text', index: 0 }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    // Leave tool calls and streaming replies unreported to test partial coverage.
    yield { type: 'usage', usage: { inputTokens: 5000, cacheReadTokens: 5000, cacheWriteTokens: 0, outputTokens: 100 } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  async function waitForRelease(file, signal) {
    for (let i = 0; i < 300; i++) {
      if (existsSync(file)) return
      await delay(100, undefined, { signal })
    }
    throw Error('UI did not release the fixture response')
  }
  // Let Playwright observe the live text before the host can commit a message.
  async function *streamReply(parts, pause) {
    yield { type: 'block-start', blockType: 'text', index: 0 }
    for (const [index, text] of parts.entries()) {
      yield { type: 'text-delta', index: 0, text }
      if (index < parts.length - 1) await pause(index)
    }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: parts.join('') } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
  function *call(name, args) {
    yield { type: 'block-start', blockType: 'tool-call', index: 0 }
    yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: randomUUID(), name,
      arguments: JSON.stringify(args) } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
  const projectReads = []
  const personalReads = [['memory_read', { scope: 'global', path: 'SUMMARY.md' }]]
  let saved = false
  let correction
  let workspaceId, docsTask, delegateStep = 0, parallelStep = 0, parallelTask, reviewStep = 0
  let readingFile = false
  class Offline extends LlmAdapter {
    async listModels(provider) { return [await this.resolveModel(provider, 'fixture')] }
    async resolveModel(provider, id) { return { provider, id, name: id } }
    async *stream(req) {
      const first = req.messages[0]?.source?.kind
      if (first === 'bond-extract') return yield* reply('{"summary":"","private":[],"forget":[]}')
      if (first === 'bond-organize' || first === 'bond-clean') {
        const { summary } = JSON.parse(req.messages[0].content[0].text)
        return yield* reply(JSON.stringify({ summary, edits: {}, complete: true }))
      }
      const incoming = req.messages.findLast(m => ['schedule', 'user', 'bond'].includes(m.source?.kind))
      if (incoming?.source.kind === 'bond' && req.tools?.length) {
        if (incoming.content.some(item => item.text?.includes('BOND_TEST')))
          return yield* reply('BOND_TEST failed\nOne integration check failed.')
        if (parallelTask && incoming.source.taskId === parallelTask) {
          if (incoming.content.some(item => item.text?.includes(spec.delegation.check)))
            return yield* reply([spec.delegation.verified, ...Array.from({ length: 24 }, (_, i) => '- Check ' + (i + 1))].join('\n'))
          await waitForRelease(spec.release.trees, req.signal)
          return yield* reply('Committed the change for review.')
        }
        writeFileSync(spec.release.project + '.started', req.sessionId)
        await waitForRelease(spec.release.project, req.signal)
        const { summary, details, result } = spec.delegation
        return yield* reply([summary, details, result].join('\n\n'))
      }
      if (incoming?.source.kind === 'schedule') {
        yield* streamReply(['This check must', ' stay silent.'], () => {
          writeFileSync(spec.heartbeatStarted, '')
          return waitForRelease(spec.release.heartbeat, req.signal)
        })
        writeFileSync(spec.checked, 'done')
        return
      }
      const text = incoming?.content.map(b => b.text).join('')
      if (text === spec.prose.question) return yield* reply(spec.prose.answer)
      if (text === spec.delegation.parallel && req.tools?.length) {
        if (++parallelStep === 1) {
          await waitForRelease(spec.release.parallel, req.signal)
          return yield* call('bond_task', { action: 'start', key: 'parallel' })
        }
        if (parallelStep === 2) {
          const result = ctx.agents.get(req.sessionId).session.snapshotEvents().findLast(e => e.type === 'tool/result')
          parallelTask = JSON.parse(result.data.message.content[0].text).id
        }
        const title = spec.delegation.titles[parallelStep - 2]
        if (title) return yield* call('bond_task', { action: 'delegate', taskId: parallelTask, key: title,
          title, workspace: workspaceId, worktree: true, brief: title })
        if (parallelStep === spec.delegation.titles.length + 2) {
          await waitForRelease(spec.release.verify, req.signal)
          const check = spec.delegation.check
          return yield* call('bond_task', { action: 'delegate', taskId: parallelTask, key: 'verification',
            title: check, workspace: workspaceId, brief: check })
        }
        return yield* reply(spec.delegation.parallelNote)
      }
      if (text === spec.delegation.review && req.tools?.length) {
        if (++reviewStep === 1) return yield* call('bond_task', { action: 'results', taskId: parallelTask })
        const result = ctx.agents.get(req.sessionId).session.snapshotEvents().findLast(e => e.type === 'tool/result')
        const response = JSON.parse(result.data.message.content[0].text)
        if (reviewStep === 2) {
          const docs = response.projects.find(p => p.title === spec.delegation.titles[0])
          return yield* call('bond_task', { action: 'review', taskId: parallelTask, sessionId: docs.sessionId })
        }
        return yield* reply(response.confirmation === 'pending' ? spec.delegation.reviewNote : 'No review available.')
      }
      if (text?.startsWith(spec.mention.prefix + '@bblog/') && req.tools?.length) {
        if (readingFile) {
          const result = ctx.agents.get(req.sessionId).session.snapshotEvents().findLast(e => e.type === 'tool/result')
          const file = JSON.parse(result.data.message.content[0].text)
          return yield* reply(file.text ?? file.error)
        }
        const mapping = text.split('\n[Bond file references]\n')[1]
        const refs = mapping && JSON.parse(mapping)
        const file = refs?.find(ref => ref.token === '@"bblog/docs/file name.md"')
        if (!file || refs.length !== 2 || refs.some(ref => ref.workspace !== workspaceId) ||
          !refs.some(ref => ref.path === 'README.md') || text.includes(spec.mention.content))
          return yield* reply('Invalid file references.')
        readingFile = true
        return yield* call('bond_workspace', { workspace: file.workspace, path: file.path })
      }
      if (text === spec.delegation.request && req.tools?.length) {
        if (++delegateStep === 1) return yield* call('bond_task', { action: 'start', key: 'docs' })
        if (delegateStep === 2) {
          const result = ctx.agents.get(req.sessionId).session.snapshotEvents().findLast(e => e.type === 'tool/result')
          const taskId = JSON.parse(result.data.message.content[0].text).id
          docsTask = taskId
          return yield* call('bond_task', { action: 'delegate', key: 'readme', taskId, workspace: workspaceId,
            title: spec.delegation.title, brief: spec.delegation.brief })
        }
        if (delegateStep === 3) return yield* call('bond_task', {
          action: 'delegate', key: 'sample', taskId: docsTask, workspace: 'missing', worktree: true, brief: 'Check the sample',
        })
        const result = ctx.agents.get(req.sessionId).session.snapshotEvents().findLast(e => e.type === 'tool/result')
        if (JSON.parse(result.data.message.content[0].text).error !== 'workspace_unavailable')
          throw Error('Expected the second delegation to fail')
        return yield* reply(spec.delegation.caveat)
      }
      if (text === spec.delegation.followUp) return yield* reply(spec.delegation.answer)
      if (text === 'Check status') {
        await waitForRelease(spec.release.steer, req.signal)
        return yield* call('bond_task', { action: 'list' })
      }
      if (text === 'Only check docs')
        return yield* streamReply(['Checked', ' docs', ' only.'], i => waitForRelease(spec.release.docs[i], req.signal))
      if (text === 'Stop this reply')
        return yield* streamReply(['Interrupted reply', ' should never finish.'], async () => {
          try {
            await delay(30_000, undefined, { signal: req.signal })
          } finally {
            if (req.signal?.aborted) writeFileSync(spec.cancelled, '')
          }
        })
      if (req.tools?.length && correction && text === correction.prompt) {
        if (correction.sent) return yield* reply(correction.answer)
        correction.sent = true
        return yield* call('memory_note', { scope: 'global', action: 'correct', text: correction.body })
      }
      if (req.tools?.length && text === 'Remember my report preference') {
        if (saved) return yield* reply('Saved the preference.')
        saved = true
        return yield* call('memory_note', { scope: 'global', action: 'remember', text: 'Weekly reports should be brief.' })
      }
      if (req.tools?.length && (text === 'Check recent work' || text === 'Check my preferences')) {
        const project = text === 'Check recent work'
        const action = (project ? projectReads : personalReads).shift()
        if (action) return yield* call(...action)
        return yield* reply(project ? 'Checked recent work.' : 'Checked personal preferences.')
      }
      yield* reply('UI fixture completed.')
    }
  }
  ctx.llm.registerAdapter(['ui-offline'], new Offline())
  ctx.appReady.onReady(() => {
    void seed().catch(e => writeFileSync(spec.marker, JSON.stringify({ error: String(e.stack) })))
  })
  async function seed() {
    const creator = await ctx.get('skills')?.get('bond-avatar-creator')
    if (creator?.provider !== 'dsh-memory-bond' || !creator.content.includes('scripts/create.mjs') ||
        !existsSync(join(creator.resourceBase.path, 'scripts', 'pack.mjs')))
      throw Error('The bundled Bond avatar creator is missing from the DSH skills catalog')
    await ctx.settings.mutate('ui-settings-general', [{
      op: 'set', path: ['welcomeNoticeVersion'], value: '2026-09-28.1',
    }])
    const archive = await ctx.workspaceRegistry.create(spec.archive, 'dsh-memory')
    const { sessionId: archiveSessionId } = await ctx.sessionController.create({ workspaceId: archive.id })
    const workspace = await ctx.workspaceRegistry.create(spec.repo, 'bblog')
    workspaceId = workspace.id
    const { sessionId } = await ctx.sessionController.create({ workspaceId: workspace.id })
    await ctx.sessionController.rename({ sessionId, title: spec.conversation })
    ctx.agents.get(sessionId).model.select({ provider: 'ui-offline', model: 'fixture' })
    await ctx.sessionController.prompt({ sessionId, requestId: randomUUID(), mode: 'queue',
      content: [{ type: 'text', text: 'Open the example.' }] }, new AbortController().signal)
    writeFileSync(spec.marker, JSON.stringify({ sessionId, workspaceId: workspace.id, archiveSessionId, archiveWorkspaceId: archive.id }))
    for (let i = 0; i < 1200 && !existsSync(spec.lookup); i++) await delay(100)
    if (!existsSync(spec.lookup)) return
    const path = readFileSync(spec.lookup, 'utf8')
    projectReads.push(['memory_search', { scope: 'project' }], ['memory_read', { scope: 'project', path }])
    await ctx.sessionController.prompt({ sessionId, requestId: randomUUID(), mode: 'queue',
      content: [{ type: 'text', text: 'Check recent work' }] }, new AbortController().signal)
    for (let i = 0; i < 1200 && !existsSync(spec.correct); i++) await delay(100)
    if (!existsSync(spec.correct)) return
    correction = JSON.parse(readFileSync(spec.correct, 'utf8'))
    await ctx.sessionController.prompt({ sessionId, requestId: randomUUID(), mode: 'queue',
      content: [{ type: 'text', text: correction.prompt }] }, new AbortController().signal)
    for (let i = 0; i < 1200 && !existsSync(spec.trigger); i++) await delay(100)
    if (!existsSync(spec.trigger)) return
    const schedule = await ctx.schedule.run({ id: readFileSync(spec.trigger, 'utf8') })
    if (schedule.code) throw Error('Bond heartbeat failed: ' + schedule.code)
    for (let i = 0; i < 1200 && !existsSync(spec.release.history); i++) await delay(100)
    if (!existsSync(spec.release.history)) return
    const { appendPluginRecord } = load('@deepseek-ai/dsh-session-store')
    const { session } = ctx.agents.get(schedule.target.sessionId)
    // Exercise a saved briefing when paging back, without changing the four page boundaries.
    appendPluginRecord(session, 'plugin:memory-bond/notification',
      { text: spec.briefing, keys: ['follow-up/' + randomUUID()], workspaces: [] })
    // The newest page cannot fill a viewport. Further back an entire page is invisible.
    let number = 0
    for (const visible of [32, 0, 32, 1]) {
      for (let i = 0; i < 256; i++) {
        if (i < visible) appendPluginRecord(session, 'plugin:memory-bond/notification',
          { text: 'History item ' + ++number, keys: [], workspaces: [] })
        else appendPluginRecord(session, 'plugin:memory-ui-example/padding', {})
      }
    }
    writeFileSync(spec.release.history + '.ready', '')
  }
}
