// Loaded only in the synthetic headless profiles created by verify-dsh.mjs.
'use strict'
const fs = require('node:fs')
const { createRequire } = require('node:module')
const { join } = require('node:path')

exports.name = 'project-memory-verification'
exports.inject = ['llm', 'tools', 'workingDirectory', 'systemPrompt']
exports.apply = function verify(ctx) {
  const spec = JSON.parse(fs.readFileSync(process.env.DSH_COBOT_TRIAL, 'utf8'))
  delete process.env.DSH_COBOT_TRIAL
  const load = createRequire(join(spec.installDir, 'package.json'))
  const { LlmAdapter, isAgentLoopRequest } = load('@deepseek-ai/dsh-llm')
  const note = (data) => fs.appendFileSync(spec.trace, JSON.stringify(data) + '\n', { mode: 0o600 })
  const marker = 'Fixture complete system prompt.'
  if (spec.completePrompt)
    ctx.systemPrompt.section({ name: 'verification-complete', order: 0, complete: true, text: marker })
  const read = ['memory_read', 'memory_search', 'conversation_search']
  const edit = ['memory_note', 'memory_skill']
  ctx.tools.guard((exec) => {
    if (
      spec.memoryEnabled &&
      exec.agent &&
      !exec.parent &&
      exec.agent.session.header.origin !== 'subagent' &&
      ctx.workingDirectory.get(exec.agent.session) === spec.repo &&
      (read.includes(exec.name) || (spec.write && edit.includes(exec.name)) ||
        (exec.name === 'skill' && exec.arguments?.name === 'cobot-learned-release-check'))
    )
      return
    return 'This tool is outside the memory verification fixture.'
  })

  let requests = 0
  ctx.on('llm/stream', (req, next) => {
    if (++requests > 18) throw Error('Verification request limit')
    if (!isAgentLoopRequest(req)) {
      note({ type: 'background', kind: req.messages[0]?.source?.kind })
      return next()
    }
    const tools = req.tools.map((t) => t.name)
    const sections = req.messages.findLast((m) => m.source?.kind === 'runtime-context')?.source.sections ?? []
    const index = sections
      .filter((s) => s.name.includes('memory'))
      .map((s) => s.text)
      .join('\n')
    const text = (role) =>
      req.messages
        .filter(role)
        .flatMap((m) => m.content.map((b) => b.text))
        .join('\n')
    const background = text((m) => m.source?.kind === 'cobot-memory-context')
    const system = text((m) => m.role === 'system')
    const complete = system.includes(marker)
    const memoryGuide = system.includes(spec.instructions)
    const skills = text((m) => m.source?.kind === 'skill-catalog')
    const invoked = text((m) => m.source?.kind === 'skill-invocation')
    note({ type: 'request', tools, index, background, complete, memoryGuide, skills, invoked })
    if (!spec.memoryEnabled && tools.some((name) => read.includes(name) || edit.includes(name)))
      throw Error('Unexpected memory after disabling or removing the plugin')
    return next()
  })
  ctx.on('session/event', (_session, event) => {
    if (event.type !== 'tool/result') return
    const message = event.data.message
    const text = message.content
      .filter((b) => b.type === 'text')
      .map((b) => b.text)
      .join('\n')
    note({ type: 'result', error: message.isError, text })
  })

  class Adapter extends LlmAdapter {
    async resolveModel(provider, id) {
      return { provider, id, name: id, context: { contextWindow: 1_000_000 }, defaultMaxTokens: 4096 }
    }
    async *stream(req) {
      const first = req.messages[0]
      let text = 'Fixture complete.'
      const kind = first?.source?.kind
      let action
      if (kind === 'cobot-clean') {
        let eraseTurns = []
        if (req.messages.length === 1 && req.tools?.some((tool) => tool.name === 'search_turns'))
          action = { name: 'search_turns', args: { query: '青竹计划' } }
        else if (req.messages.length > 1) {
          const result = JSON.parse(req.messages.at(-1).content[0].text)
          eraseTurns = result.records.filter((item) => item.excerpt.includes('青竹计划')).map((item) => item.id)
        }
        const data = JSON.parse(first.content[0].text)
        const edits = Object.fromEntries(data.files.filter((f) => f.body.includes('青竹计划')).map((f) => [f.path, '']))
        text = JSON.stringify({ summary: '', edits, eraseTurns, complete: true })
      } else if (kind === 'cobot-extract') text = '{"summary":"","private":[],"forget":[]}'
      else if (kind === 'cobot-organize') text = '{"summary":""}'
      else action = spec.calls.shift()
      if (action) {
        yield { type: 'block-start', index: 0, blockType: 'tool-call' }
        yield {
          type: 'block-end',
          index: 0,
          block: {
            type: 'tool-call',
            id: 'verify-' + requests,
            name: action.name,
            arguments: JSON.stringify(action.args),
          },
        }
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  ctx.llm.registerAdapter(['memory-fixture'], new Adapter())
  ctx.provide('memoryVerificationReady', {})
  note({ type: 'ready', dsh: load('@deepseek-ai/dsh-agent/package.json').version })
}
