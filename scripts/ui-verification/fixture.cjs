// Standalone fixture, copied into verify.mjs's throwaway profile.
const { existsSync, readFileSync, realpathSync, writeFileSync } = require('node:fs')
const { execFileSync } = require('node:child_process')
const { createRequire } = require('node:module')
const { randomUUID } = require('node:crypto')
const { delimiter, dirname, join, resolve } = require('node:path')
const { setTimeout: delay } = require('node:timers/promises')
exports.name = 'cobot-ui-fixture'
exports.inject = ['llm', 'agents', 'appReady', 'workspaceRegistry', 'sessionController', 'settings', 'schedule', 'workingDirectory']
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
  async function waitForRelease(file, signal, timeout = 30000) {
    for (let i = 0; i * 100 < timeout; i++) {
      if (existsSync(file)) return
      await delay(100, undefined, { signal })
    }
    throw Error('UI did not release the fixture response: ' + file)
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
  function *call(name, args, intro) {
    if (intro) {
      yield { type: 'block-start', blockType: 'text', index: 0 }
      yield { type: 'text-delta', index: 0, text: intro }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: intro } }
    }
    const index = intro ? 1 : 0
    yield { type: 'block-start', blockType: 'tool-call', index }
    yield { type: 'block-end', index, block: { type: 'tool-call', id: randomUUID(), name,
      arguments: JSON.stringify(args) } }
    yield { type: 'finish', reason: { kind: 'tool-calls' } }
  }
  const projectReads = []
  const personalReads = [['memory_read', { scope: 'global', path: 'SUMMARY.md' }]]
  let saved = false
  let correction
  let workspaceId, docsTask, delegateStep = 0, parallelStep = 0, parallelTask, teamAvailable, reviewStep = 0
  const crewChecks = [], crewWorkers = new Set()
  const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
  let crewStep = 0
  let handoffStep = 0, handoffTask
  let crewTest
  let readingFile = false, simulateFailure = true
  class Offline extends LlmAdapter {
    async listModels(provider) { return [await this.resolveModel(provider, 'fixture'), await this.resolveModel(provider, 'executor')] }
    async resolveModel(provider, id) {
      const model = { provider, id, name: id, inputModalities: id === 'executor' ? ['text', 'image'] : ['text'] }
      if (id === 'executor') model.reasoning = { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] }
      return model
    }
    async *stream(req) {
      try {
        return yield* this.simulate(req)
      } catch (error) {
        // DSH turns adapter exceptions into a generic failed reply. Preserve the
        // first unexpected fixture error for the test runner in the same profile.
        const failure = spec.release.project + '.failure'
        if (!req.signal?.aborted && error.message !== 'Transient offline failure' && !existsSync(failure))
          writeFileSync(failure, error.stack || String(error))
        throw error
      }
    }
    async *simulate(req) {
      const first = req.messages[0]?.source?.kind
      if (req.messages.some(m => m.source?.kind === 'cobot-crew-agent' &&
        m.content?.some(block => block.text === 'Use the dedicated cleanup test session'))) {
        writeFileSync(spec.release.project + '.native', req.sessionId)
        return yield* reply('Dedicated session ready.')
      }
      if (first === 'cobot-chat') {
        if (req.system?.includes('Write one concise task handoff')) {
          const { messages } = JSON.parse(req.messages[0].content[0].text)
          if (req.tools?.length || !messages.some(m => m.role === 'user' && m.text === 'Open the example.'))
            throw Error('Expected a read-only handoff of the visible DSH conversation')
          return yield* reply(JSON.stringify({ title: 'Continue checking the release',
            summary: 'Goal: verify the release.\nTried: checked the documentation.\nNext: run the tests.' }))
        }
        const { group, self, note, owner, scheduledAt, files, results, supplements, activeTasks = [] } = JSON.parse(req.messages[0].content[0].text)
        if (owner === 'Use the dedicated cleanup test session') return yield* call('cobot_execute', {})
        if (owner === 'Review installed plugins') {
          if (results) {
            if (results[0]?.status === 'waiting') return yield* reply('Pending plugin review.')
            if (results[0]?.answer !== 'Both decisions verified.') throw Error('Missing native approval decisions')
            return yield* call('cobot_task', { action: 'finish', reply: 'Plugin review finished.' })
          }
          if (req.messages.length === 1) return yield* call('cobot_task', { action: 'delegate',
            key: 'review', workspace: workspaceId, brief: 'Inspect the fixture plugin inventory.' })
          return yield* reply('Review started.')
        }
        if (owner?.includes('Tried: checked the documentation.')) {
          if (results) {
            if (results[0]?.answer !== 'Reviewed the handoff.') throw Error('Missing delegated project report')
            if (req.messages.length === 1) return yield* call('cobot_task', { action: 'finish' })
            return yield* reply('The handoff checks passed.')
          }
          if (self?.name !== 'Reviewer' || owner.includes('Open the example.')) throw Error('Expected only the assigned brief')
          if (req.messages.length === 1) return yield* call('cobot_task', { action: 'delegate',
            key: 'check', title: 'Review the handoff', brief: 'Inspect the assigned handoff.', workspace: workspaceId })
          return yield* reply('Review started.')
        }
        if (group && !self) throw Error('Unexpected group speaker selection')
        if (results) {
          if (owner === 'Review private documents')
            await waitForRelease(spec.release.project + '.private', req.signal)
          if (owner === 'Review private documents')
            return yield* call('cobot_task', { action: 'finish', reply: 'Review complete.' })
          if (owner === 'Check the bblog guide in a new session' && req.messages.length === 1)
            return yield* call('cobot_task', { action: 'finish' })
          if (owner === 'Check the bblog guide in a new session')
            return yield* streamReply(['Guide check com', 'plete.'], () => waitForRelease(spec.release.project + '.report', req.signal))
          if (owner === spec.crewExample.secondRequest) {
            if (results.length !== 1 || results[0].answer !== 'Glossary verified.')
              throw Error('The glossary should have its own result')
            if (!supplements?.length)
              return yield* call('cobot_task', { action: 'await_user', reply: spec.crewExample.glossaryQuestion })
            if (supplements.length !== 1 || supplements[0] !== spec.crewExample.glossaryAnswer)
              throw Error('The glossary should receive only its own answer')
            return yield* call('cobot_task', { action: 'finish', reply: spec.crewExample.secondSummary })
          }
          if (owner !== spec.crewExample.request) return yield* reply('Review complete.')
          if (supplements?.length !== 1 || supplements[0] !== spec.crewExample.supplement)
            throw Error('Expected the owner’s supplement on the original assignment, received ' + JSON.stringify(supplements))
          // The archive can finish before either input. Only the two
          // worktree reports are prerequisites for this combined check.
          const inputs = results.filter(r => r.checkout === 'worktree' && !r.integration)
          if (inputs.length !== 2) throw Error('Expected two independent worktrees')
          if (inputs.some(r => !r.answer)) return yield* call('cobot_task', { action: 'wait' })
          if (results.length === 3 && req.messages.length === 1) {
            const refs = inputs.map(r => r.ref)
            return yield* call('cobot_task', { action: 'integrate', refs, brief: 'Verify links and style together',
              requireTests: true, reply: '' })
          }
          if (results.some(r => !r.answer)) return yield* call('cobot_task', { action: 'wait' })
          const combined = results.find(p => p.integration)
          if (results.length !== 4 || combined?.integration.outcome !== 'passed' || combined.answer !== 'Verified both changes.')
            throw Error('Expected all three project receipts and the verified integration, received ' + JSON.stringify(results))
          if (req.messages.length !== 1 || !req.tools.some(t => t.name === 'cobot_task'))
            throw Error('Expected the coordinator to be able to deliver the task in one call')
          await waitForRelease(spec.release.project + '.summary', req.signal, 60000)
          return yield* call('cobot_task', { action: 'finish', reply: spec.crewExample.summary })
        }
        const has = name => req.tools?.some(t => t.name === name)
        const result = () => JSON.parse(req.messages.at(-1).content[0].text)
        if (owner === spec.crewExample.secondRequest) {
          if (req.messages.length === 1) {
            if (activeTasks.length !== 1 || activeTasks[0].goal !== spec.crewExample.request)
              throw Error('Expected the original parallel task to be active')
            return yield* call('cobot_task', { action: 'delegate', workspace: workspaceId, worktree: true, key: 'glossary',
              title: spec.crewExample.secondTitle, brief: 'Check the glossary independently', team: false })
          }
          if (!result().dispatched) throw Error('Glossary dispatch failed: ' + result().error)
          return yield* streamReply([spec.crewExample.secondIntro, '…'],
            () => waitForRelease(spec.release.project + '.glossaryReply', req.signal))
        }
        if (owner === spec.crewExample.glossaryAnswer) {
          const [task] = activeTasks
          if (activeTasks.length !== 1 || !task?.selected || task.goal !== spec.crewExample.secondRequest ||
            task.phase !== 'awaiting_user') throw Error('Reply was not bound to the waiting glossary task')
          return yield* call('cobot_task', { action: 'supplement', reply: 'OK.' })
        }
        if (owner === spec.crewExample.question || owner === spec.crewExample.supplement) {
          const original = activeTasks.find(task => task.goal === spec.crewExample.request)
          const glossary = activeTasks.find(task => task.goal === spec.crewExample.secondRequest)
          if (activeTasks.length !== 2 || !original?.ref || !glossary?.ref || original.ref === glossary.ref)
            throw Error('Expected two distinct active tasks in the same conversation')
          if (owner === spec.crewExample.question) return yield* reply(spec.crewExample.answer)
          if (req.messages.length !== 1) throw Error('Supplement failed: ' + result().error)
          return yield* call('cobot_task', { action: 'supplement', ref: original.ref, reply: spec.crewExample.supplemented })
        }
        if (owner === 'Retry the review') {
          if (simulateFailure) {
            simulateFailure = false
            throw Error('Transient offline failure')
          }
          return yield* reply('Review recovered.')
        }
        if (owner.startsWith('Check attachment')) {
          if (req.model !== 'executor' || req.reasoningEffort !== 'high')
            throw Error('Incorrect Bot model or reasoning effort')
          if (!req.messages[0].content.some(p => p.type === 'image') ||
            files?.length !== 1 || files[0].workspace !== workspaceId || files[0].path !== 'guide.md')
            throw Error('Missing image or file reference')
          if (req.messages.length === 1) return yield* call('cobot_workspace', { workspace: files[0].workspace, path: files[0].path })
          if (result().text !== 'Getting started') throw Error('Missing file contents')
          const docs = join(realpathSync(spec.repo), 'docs')
          return yield* reply([
            'Checked the image and guide.',
            `[Open prototype](<${join(docs, 'settings.html')}>) · **14 → 13 px**`,
            `![Settings preview](<${join(docs, 'settings preview.png')}>)`,
            `![Remote preview](${spec.crewExample.remoteImage})`,
          ].join('\n\n'))
        }
        if (owner === '@Reviewer Check the feedback forms' || owner === 'Review private documents') {
          if (self.name !== 'Reviewer' || !has('cobot_task') || has('ask_member') !== !!group) throw Error('Incorrect dispatch recipient')
          if (req.messages.length === 1) return yield* call('cobot_task', { action: 'delegate', workspace: workspaceId, worktree: true })
          if (!result().dispatched) throw Error('Dispatch failed')
          return yield* reply('Review started.')
        }
        if (owner === 'Show authorized workspaces') {
          if (req.model !== 'fixture' || req.reasoningEffort !== undefined)
            throw Error('Bot retained the previous model or reasoning effort')
          if (req.messages.length === 1) return yield* call('cobot_task', { action: 'list' })
          const spaces = result().workspaces
          if (spaces.length !== 1 || spaces[0].id !== workspaceId) throw Error('Wrong workspace scope')
          return yield* reply('Authorized workspace: ' + spaces[0].title + '.')
        }
        if (owner === 'Check the bblog guide in a new session') {
          if (req.messages.length === 1) return yield* call('cobot_task', { action: 'list', scope: 'models' }, spec.crewExample.intro)
          const options = result()
          if (options.dispatched) {
            await waitForRelease(spec.release.project + '.dispatch', req.signal)
            return yield* streamReply(['Guide check sta', 'rted.'], () => waitForRelease(spec.release.project + '.reply', req.signal))
          }
          const model = options.executionModels.find(m => m.model === 'executor' && m.reasoningEfforts?.includes('low'))
          return yield* call('cobot_task', { action: 'delegate', workspace: workspaceId, model: model.model,
            provider: model.provider, reasoningEffort: 'low', team: false })
        }
        if (owner === spec.crewExample.request) {
          if (req.messages.length === 1) return yield* call('cobot_task', { action: 'list' })
          const response = result()
          if (response.workspaces) {
            const other = response.workspaces.find(w => w.title === 'dsh-memory')
            crewChecks.push(
              { key: 'links', workspace: workspaceId, worktree: true, brief: 'Check guide links', model: 'executor',
                reasoningEffort: 'high', team: true, requireTests: true },
              { key: 'style', workspace: workspaceId, worktree: true, brief: 'Review guide style', model: 'executor',
                reasoningEffort: 'low', team: false },
              { key: 'archive', workspace: other.id, worktree: false, brief: 'Inspect archive', model: 'fixture', team: false })
          } else if (!response.dispatched) throw Error('Parallel crew dispatch failed: ' + response.error)
          const job = crewChecks[crewStep++]
          if (!job) throw Error('An extra model call followed the closing reply')
          return yield* call('cobot_task', { action: 'delegate', provider: 'ui-offline', title: spec.crewExample.titles[job.key],
            ...job, ...(crewStep === crewChecks.length && { reply: spec.crewExample.reply }) })
        }
        if (owner === 'Check workspace revocation') {
          if (has('cobot_workspace') || has('cobot_task') || req.messages[0].content[0].text.includes('Authorized workspace:'))
            throw Error('Stale workspace grant')
          return yield* reply('Workspace access revoked.')
        }
        if (owner === 'Check the plan') {
          if (self.name !== 'Reviewer' || note || has('memory_note') || has('conversation_search'))
            throw Error('A private room entered a consultation')
          return yield* reply('Reviewer recommends integration testing.')
        }
        if (owner === 'Research DSH plugins in 12 seconds' && has('cobot_schedule')) {
          if (req.messages.length === 1) return yield* call('cobot_schedule', { action: 'create', type: 'briefing',
            title: 'DSH plugins', text: 'Research DSH plugins now', timing: { kind: 'after', after_seconds: 12 } })
          if (result().id) return yield* reply('Research scheduled.')
          throw Error('Schedule failed')
        }
        if (scheduledAt && owner === 'Research DSH plugins now') {
          if (note !== spec.crewExample.note || has('cobot_schedule') || !has('cobot_connector')) throw Error('Wrong permissions')
          if (req.messages.length === 1) return yield* call('cobot_connector', { app: 'github',
            operation: 'repos', params: { query: 'dsh plugin' } })
          return yield* reply('GitHub result: ' + JSON.parse(result().text)[0].fullName)
        }
        if (owner === 'Check access' && !has('cobot_connector') && !req.messages[0].content[0].text.includes('example/dsh-plugin'))
          return yield* reply('Access revoked.')
        if (!group) return yield* reply('Private draft ready.')
        if (note === spec.crewExample.note) throw Error('Private memory crossed into a group')
        if (owner === 'Hi everyone!' || owner === 'Any thoughts on QA?') {
          if (group.lead || has('ask_member') || has('cobot_task') || !req.system.includes('[[SILENT]]'))
            throw Error('Expected an independent group reply')
          if (owner === 'Hi everyone!') return yield* reply('Hi from ' + self.name + '!')
          return yield* reply(self.name === 'Reviewer' ? 'I can test the release.' : '[[SILENT]]')
        }
        if (self.name === 'CoBot' && req.messages.length === 1)
          return yield* call('ask_member', { name: 'Reviewer', question: 'What needs testing?' })
        if (self.name === 'Reviewer') return yield* reply('Check both feedback forms.')
        return yield* reply('Ready for integration testing.')
      }
      if (first === 'cobot-extract') return yield* reply('{"summary":"","private":[],"forget":[]}')
      if (first === 'cobot-organize' || first === 'cobot-clean') {
        const { summary } = JSON.parse(req.messages[0].content[0].text)
        return yield* reply(JSON.stringify({ summary, edits: {}, complete: true }))
      }
      const incoming = req.messages.findLast(m => ['schedule', 'user', 'cobot'].includes(m.source?.kind))
      if (incoming?.source.kind === 'cobot' && req.tools?.length) {
        if (incoming.content.some(b => b.text?.includes('Inspect the fixture plugin inventory.'))) {
          // Two read-only operations use DSH's actual approval service in the temporary profile.
          const events = ctx.agents.get(req.sessionId).session.snapshotEvents()
          const decisions = events.filter(e => e.type === 'approval/decided').map(e => e.data.outcome)
          const actions = ['list_bundles', 'list_plugins']
          const calls = events.filter(e => e.type === 'tool/result').length
          if (decisions.length !== calls || decisions.some((value, i) => value !== ['allowed-once', 'rejected'][i]))
            throw Error('Unexpected project approval outcomes: ' + JSON.stringify(decisions))
          if (calls < actions.length) return yield* call('plugin_manager', { action: actions[calls], limit: 1 })
          return yield* reply('Both decisions verified.')
        }
        if (incoming.content.some(b => b.text?.includes('Inspect the assigned handoff.'))) {
          const cwd = ctx.workingDirectory.get(ctx.agents.get(req.sessionId).session)
          if (realpathSync(cwd) !== realpathSync(spec.repo)) throw Error('Reviewer used the wrong workspace')
          return yield* reply('Reviewed the handoff.')
        }
        if (handoffTask && incoming.source.taskId === handoffTask) {
          const cwd = ctx.workingDirectory.get(ctx.agents.get(req.sessionId).session)
          if (realpathSync(cwd) !== realpathSync(spec.archive)) throw Error('Handoff reached the wrong checkout')
          return yield* reply('Verified in the selected workspace.')
        }
        if (incoming.content.some(item => item.text?.includes('Check the glossary independently'))) {
          await waitForRelease(spec.release.project + '.glossary', req.signal, 60000)
          return yield* reply('Glossary verified.')
        }
        const matches = crewChecks.filter(job => incoming.content.some(item => item.text?.includes(job.brief)))
        if (matches.length) {
          const [job] = matches
          if (matches.length !== 1 || req.model !== job.model || req.reasoningEffort !== job.reasoningEffort ||
            req.tools.some(t => t.name === 'team_task_create') !== job.team)
            throw Error('Unexpected crew brief, model, effort or team tools')
          // No worker can finish before all three reach the adapter.
          crewWorkers.add(req.sessionId)
          if (crewWorkers.size === 3) writeFileSync(spec.release.project + '.crew', '')
          await waitForRelease(spec.release.project + '.crew', req.signal)
          await waitForRelease(spec.release.project + '.chat', req.signal, 120000)
          if (job.worktree) {
            const cwd = ctx.workingDirectory.get(ctx.agents.get(req.sessionId).session)
            if (realpathSync(cwd) === realpathSync(spec.repo) ||
              realpathSync(resolve(cwd, git(cwd, 'rev-parse', '--git-common-dir'))) !== realpathSync(join(spec.repo, '.git')))
              throw Error('Expected an isolated worktree of the fixture')
            const file = job.key + '.txt'
            writeFileSync(join(cwd, file), job.brief)
            git(cwd, 'add', file)
            git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'commit', '-qm', job.key)
          } else if (job.key === 'archive') {
            writeFileSync(join(spec.archive, 'review.txt'), 'Keep the original-directory change', { flag: 'wx' })
          }
          return yield* reply('Review complete.')
        }
        if (incoming.content.some(item => item.text?.includes('Verify links and style together'))) {
          if (!crewTest) {
            crewTest = req.sessionId
            return yield* call('bash', { command: 'test -s links.txt && test -s style.txt' })
          }
          const cwd = ctx.workingDirectory.get(ctx.agents.get(req.sessionId).session)
          if (req.sessionId !== crewTest || crewWorkers.has(crewTest)) throw Error('Expected a fresh integration session')
          await waitForRelease(spec.release.project + '.integration', req.signal)
          return yield* reply('COBOT_TEST passed ' + git(cwd, 'rev-parse', 'HEAD') + '\nVerified both changes.')
        }
        if (incoming.content.some(item => item.text?.includes('COBOT_TEST')))
          return yield* reply('COBOT_TEST failed\nOne integration check failed.')
        if (parallelTask && incoming.source.taskId === parallelTask) {
          if (incoming.content.some(item => item.text?.includes(spec.delegation.check)))
            return yield* reply([spec.delegation.verified, ...Array.from({ length: 24 }, (_, i) => '- Check ' + (i + 1))].join('\n'))
          // Check the actual host request, independently of the pending selection shown by the panel.
          const events = ctx.agents.get(req.sessionId).session.snapshotEvents()
          const config = events.findLast(e => e.type === 'request/header')?.data.header.config
          const tests = incoming.content.some(item => item.text?.includes(spec.delegation.titles[1]))
          if (config?.provider !== 'ui-offline' || config.model !== 'executor' || config.reasoningEffort !== (tests ? 'high' : 'low'))
            throw Error('The worktree did not use its assigned model or reasoning level')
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
      if (text?.includes('[CoBot assigned workspace]') && req.tools?.length) {
        const { archiveWorkspaceId } = JSON.parse(readFileSync(spec.marker, 'utf8'))
        if (!text.includes('workspaceId=' + archiveWorkspaceId)) throw Error('Missing handoff destination')
        if (++handoffStep === 1) return yield* call('cobot_task', { action: 'list' })
        const result = ctx.agents.get(req.sessionId).session.snapshotEvents().findLast(e => e.type === 'tool/result')
        const data = JSON.parse(result.data.message.content[0].text)
        if (handoffStep === 2) {
          const [task] = data.tasks
          if (data.tasks.length !== 1 || task.stage !== 'proposed' || !task.summary?.includes('checked the documentation') ||
            !text.includes('taskId=' + task.id) || data.workspaces.length !== 1 || data.workspaces[0].id !== archiveWorkspaceId)
            throw Error('Expected the same pending task, its brief and only the chosen workspace')
          handoffTask = task.id
          return yield* call('cobot_task', { action: 'accept', taskId: handoffTask })
        }
        if (handoffStep === 3 && data.stage === 'approved')
          return yield* call('cobot_task', { action: 'delegate', key: 'handoff', taskId: handoffTask,
            workspace: archiveWorkspaceId, brief: 'Run the remaining tests.' })
        if (!data.sessionId) throw Error('Expected a new assigned session')
        return yield* reply('The verification is underway.')
      }
      if (text === 'Ask Reviewer to check the plan') {
        const events = ctx.agents.get(req.sessionId).session.snapshotEvents()
        const result = events.findLast(e => e.type === 'tool/result')
        if (!result || result.seq < events.findLast(e => e.type === 'user/message').seq)
          return yield* call('cobot_crew', { action: 'ask', name: 'Reviewer', question: 'Check the plan' })
        return yield* reply(JSON.parse(result.data.message.content[0].text).text)
      }
      if (text?.startsWith('List tagged chats ')) {
        const events = ctx.agents.get(req.sessionId).session.snapshotEvents()
        const result = events.findLast(e => e.type === 'tool/result')
        if (!result || result.seq < events.findLast(e => e.type === 'user/message').seq)
          return yield* call('cobot_crew', { action: 'list', tag: text.slice('List tagged chats '.length) })
        const { bots, groups } = JSON.parse(result.data.message.content[0].text)
        return yield* reply('Tagged chats found: ' + [...bots.map(bot => bot.name), ...groups].join(', ') + '.')
      }
      if (text === 'Create the writing team') {
        const events = ctx.agents.get(req.sessionId).session.snapshotEvents()
        const result = events.findLast(e => e.type === 'tool/result')
        if (!result || result.seq < events.findLast(e => e.type === 'user/message').seq)
          return yield* call('cobot_crew', { action: 'create', bots: [{ name: 'Writer', role: 'Editing' }],
            group: 'Writing', goal: 'Prepare release notes', members: ['CoBot', 'Writer'] })
        return yield* reply(result.data.message.content[0].text)
      }
      if (text === spec.prose.question) return yield* reply(spec.prose.answer)
      if (text === spec.delegation.parallel && req.tools?.length) {
        if (++parallelStep === 1) {
          await waitForRelease(spec.release.parallel, req.signal)
          return yield* call('cobot_task', { action: 'list' })
        }
        const result = ctx.agents.get(req.sessionId).session.snapshotEvents().findLast(e => e.type === 'tool/result')
        const response = JSON.parse(result.data.message.content[0].text)
        if (parallelStep === 2) {
          const model = response.executionModels.find(m => m.provider === 'ui-offline' && m.model === 'executor')
          if (!model?.reasoningEfforts?.includes('high')) throw Error('Missing execution model or reasoning level')
          teamAvailable = response.teamAvailable
          writeFileSync(spec.release.parallel + '.team', JSON.stringify(teamAvailable))
          return yield* call('cobot_task', { action: 'start', key: 'parallel' })
        }
        if (parallelStep === 3) parallelTask = response.id
        const title = spec.delegation.titles[parallelStep - 3]
        if (title) return yield* call('cobot_task', { action: 'delegate', taskId: parallelTask, key: title,
          provider: 'ui-offline', model: 'executor', reasoningEffort: parallelStep === 3 ? 'low' : 'high',
          ...(teamAvailable && { team: parallelStep === 4 }),
          title, workspace: workspaceId, worktree: true, brief: title })
        if (parallelStep === spec.delegation.titles.length + 3) {
          await waitForRelease(spec.release.verify, req.signal)
          const check = spec.delegation.check
          return yield* call('cobot_task', { action: 'delegate', taskId: parallelTask, key: 'verification',
            title: check, workspace: workspaceId, brief: check })
        }
        return yield* reply(spec.delegation.parallelNote)
      }
      if (text === spec.delegation.combine && req.tools?.length) {
        const events = ctx.agents.get(req.sessionId).session.snapshotEvents()
        const result = events.findLast(e => e.type === 'tool/result')
        if (!result || result.seq < events.findLast(e => e.type === 'user/message').seq)
          return yield* call('cobot_task', { action: 'results', taskId: parallelTask })
        const response = JSON.parse(result.data.message.content[0].text)
        if (response.projects) {
          const edits = response.projects.filter(p => p.worktree && p.git?.state === 'changes')
          if (response.id !== parallelTask || response.projects.length !== 3 || edits.length !== 2)
            throw Error('Expected two worktree changes and a read-only check in the original task')
          return yield* call('cobot_task', { action: 'integrate', taskId: parallelTask, key: 'check-both',
            sessionIds: edits.map(p => p.sessionId), brief: text, requireTests: true })
        }
        if (!response.sessionId || response.worktree?.integration?.count !== 2)
          throw Error('Integration dispatch failed: ' + response.error)
        return yield* reply(spec.delegation.combining)
      }
      if (text === spec.delegation.review && req.tools?.length) {
        if (++reviewStep === 1) return yield* call('cobot_task', { action: 'results', taskId: parallelTask })
        const result = ctx.agents.get(req.sessionId).session.snapshotEvents().findLast(e => e.type === 'tool/result')
        const response = JSON.parse(result.data.message.content[0].text)
        if (reviewStep === 2) {
          const docs = response.projects.find(p => p.title === spec.delegation.titles[0])
          return yield* call('cobot_task', { action: 'review', taskId: parallelTask, sessionId: docs.sessionId })
        }
        return yield* reply(response.confirmation === 'pending' ? spec.delegation.reviewNote : 'No review available.')
      }
      if (text?.startsWith(spec.mention.prefix + '@bblog/') && req.tools?.length) {
        if (readingFile) {
          const result = ctx.agents.get(req.sessionId).session.snapshotEvents().findLast(e => e.type === 'tool/result')
          const file = JSON.parse(result.data.message.content[0].text)
          return yield* reply(file.text ?? file.error)
        }
        const mapping = text.split('\n[CoBot file references]\n')[1]
        const refs = mapping && JSON.parse(mapping)
        const file = refs?.find(ref => ref.token === '@"bblog/docs/file name.md"')
        if (!file || refs.length !== 2 || refs.some(ref => ref.workspace !== workspaceId) ||
          !refs.some(ref => ref.path === 'README.md') || text.includes(spec.mention.content))
          return yield* reply('Invalid file references.')
        readingFile = true
        return yield* call('cobot_workspace', { workspace: file.workspace, path: file.path })
      }
      if (text === spec.delegation.request && req.tools?.length) {
        if (++delegateStep === 1) return yield* call('cobot_task', { action: 'start', key: 'docs' })
        if (delegateStep === 2) {
          const result = ctx.agents.get(req.sessionId).session.snapshotEvents().findLast(e => e.type === 'tool/result')
          const taskId = JSON.parse(result.data.message.content[0].text).id
          docsTask = taskId
          return yield* call('cobot_task', { action: 'delegate', key: 'readme', taskId, workspace: workspaceId,
            title: spec.delegation.title, brief: spec.delegation.brief })
        }
        if (delegateStep === 3) return yield* call('cobot_task', {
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
        return yield* call('cobot_task', { action: 'list' })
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
    const creator = await ctx.get('skills')?.get('cobot-avatar-creator')
    if (creator?.provider !== 'dsh-cobot' || !creator.content.includes('scripts/create.mjs') ||
        !existsSync(join(creator.resourceBase.path, 'scripts', 'pack.mjs')))
      throw Error('The bundled CoBot avatar creator is missing from the DSH skills catalog')
    const deployer = await ctx.get('skills')?.get('cobot-relay-deploy')
    if (deployer?.provider !== 'dsh-cobot' || !deployer.content.includes('scripts/deploy.mjs') ||
        !existsSync(join(deployer.resourceBase.path, 'scripts', 'deploy.mjs')))
      throw Error('The bundled CoBot relay deployment skill is missing from the DSH skills catalog')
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
    if (schedule.code) throw Error('CoBot heartbeat failed: ' + schedule.code)
    for (let i = 0; i < 1200 && !existsSync(spec.release.history); i++) await delay(100)
    if (!existsSync(spec.release.history)) return
    const { appendPluginRecord } = load('@deepseek-ai/dsh-session-store')
    const { session } = ctx.agents.get(schedule.target.sessionId)
    // Exercise a saved briefing when paging back, without changing the four page boundaries.
    appendPluginRecord(session, 'plugin:cobot/notification',
      { text: spec.briefing, keys: ['follow-up/' + randomUUID()], workspaces: [] })
    // The newest page cannot fill a viewport. Further back an entire page is invisible.
    let number = 0
    for (const visible of [32, 0, 32, 1]) {
      for (let i = 0; i < 256; i++) {
        if (i < visible) appendPluginRecord(session, 'plugin:cobot/notification',
          { text: 'History item ' + ++number, keys: [], workspaces: [] })
        else appendPluginRecord(session, 'plugin:memory-ui-example/padding', {})
      }
    }
    writeFileSync(spec.release.history + '.ready', '')
  }
}
