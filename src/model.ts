import { randomUUID } from 'node:crypto'
import type { Host, Message } from './host.ts'
import type { ImageBlock } from './cobot-images.ts'
import { modelErrorCode, modelErrorCodes } from './model-errors.ts'
import { redact } from './redact.ts'

export type ModelRoute = { provider: string; model: string; reasoningEffort?: string }
type Block = { type: string; text?: string; name?: string; arguments?: string; id?: string }
export interface Sdk {
  createUserMessage(input: object): Message
  createDeveloperMessage(input: object): Message
  createAssistantMessage(input: object): Message
  createToolResultMessage(input: object): Message
  BlockAssembler: new () => { push(chunk: unknown): void; blocks(): Block[]; readonly replayState?: unknown }
}
export type Tool = {
  description: string
  fields: string[]
  properties?: Record<string, object>
  page?: boolean
  run: (input: Record<string, string>) => unknown
}
export type ModelProgress = { preparing?: true; name?: string; action?: string; callId?: string; result?: 'done' | 'failed' | 'ended' }
export type UsageOrigin = { bot: string; room: string; run: string; purpose?: 'coord' | 'followup'; task?: string }
export const cobotUsageRun = (sessionId: string, seq: number) => 'cobot:' + sessionId + ':' + seq
export type Request = {
  kind: 'extract' | 'organize' | 'clean' | 'chat'
  draft?: (text: string) => void
  update?: (text: string) => void
  // One chance to complete a missing tool decision within the same turn and budget.
  onPlainReply?: () => string | undefined
  // A background dispatch can invalidate this turn even if a sibling tool failed.
  stopAfterTools?: () => boolean
  // The optional second argument stays local to the observer, outside the status payload.
  progress?: (step: ModelProgress, value?: unknown) => void
  /** Local bookkeeping only. Never add the storage id to the provider input. */
  scope?: string
  usageOrigin?: UsageOrigin
  route: ModelRoute
  system: string
  input: unknown
  images?: ImageBlock[]
  tools?: Record<string, Tool>
  signal: AbortSignal
  check: () => void
}
export type Model = (request: Request) => Promise<Record<string, unknown>>

// Local only. A tool may deliver the assistant's closing line with its last successful call.
// Ordinary tool output (including third-party JSON) cannot end a chat turn.
export const chatReply = Symbol('chatReply')

// A job can issue multiple streams and jobs in different scopes overlap.
// Associate the local scope with its private abort signal, not the prompt.
export const memoryJobs = new WeakMap<AbortSignal, Pick<Request, 'kind' | 'scope' | 'usageOrigin'>>()

export function parseModelObject(text: string) {
  const value = JSON.parse(text.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi, ''))
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('invalid_response')
  return value
}

function invocation(call: Block, available: Record<string, Tool>, chat: boolean) {
  if (!call.name || !Object.hasOwn(available, call.name)) throw Error('unknown_tool')
  const tool = available[call.name]
  const args = chat ? JSON.parse(call.arguments ?? '') : parseModelObject(call.arguments ?? '')
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw Error('invalid_arguments')
  if (!tool.fields.every((field) => typeof args[field] === 'string' && (!chat || args[field].trim())))
    throw Error('invalid_arguments')
  if (args.offset !== undefined && (!tool.page || !Number.isSafeInteger(args.offset) || args.offset < 0))
    throw Error('invalid_arguments')
  // Enforce the same top-level fields exposed by the bot's tool declaration.
  if (chat) for (const [key, value] of Object.entries(args)) {
    if (key === 'offset') continue
    const property = tool.properties && Object.hasOwn(tool.properties, key)
      ? tool.properties[key] as { type?: string; enum?: unknown[]; items?: { type: string }; minItems?: number; maxItems?: number } : undefined
    if (property?.type === 'array' && property.items?.type === 'string') {
      if (!Array.isArray(value) || value.length < (property.minItems ?? 0) || value.length > (property.maxItems ?? 32) ||
        value.some(item => typeof item !== 'string' || !item.trim())) throw Error('invalid_arguments')
      continue
    }
    if ((!property && !tool.fields.includes(key)) || value === null || Array.isArray(value) ||
      (property?.type && typeof value !== property.type) || (property?.enum && !property.enum.includes(value)))
      throw Error('invalid_arguments')
  }
  return (progress?: Request['progress']) => {
    progress?.({ name: call.name, action: args.action }, args)
    return tool.run(args)
  }
}

async function toolResult(call: Block, tools: Record<string, Tool>, chat: boolean, progress?: Request['progress']) {
  let run
  try { run = invocation(call, tools, chat) }
  catch (error) {
    if (!chat) throw error
    return { value: '{"error":"invalid_arguments","hint":"Use a declared tool with a JSON object matching its schema."}', isError: true }
  }
  try {
    const output = await run(progress)
    const value = JSON.stringify(output)
    if (chat && !value) throw Error('model_tool_failed')
    const reply = chat && output && typeof output === 'object' && chatReply in output ? output[chatReply] : undefined
    return { value, reply, output, isError: chat && !!output && typeof output === 'object' && 'error' in output }
  } catch (error) {
    if (!chat) throw error
    if (error instanceof Error && modelErrorCodes.has(error.message)) throw error
    throw Error('model_tool_failed')
  }
}

const maxSteps = 12
const toolBudget = 96000
const omitted = '{"error":"result_omitted"}'
const finishChat = '\nTool use has stopped at the limit. Give a useful final answer now from verified results only. Explain what was interrupted or remains unconfirmed. Never claim that skipped calls or calls with omitted results succeeded.'
const retryChat = '\nThe last tool request was malformed. No calls from it ran. Use only declared tools, unique call IDs and JSON objects matching the schemas. Correct the request or explain what is missing.'

function invalidToolArguments(error: any) {
  try { return (error?.failure ?? error)?.code === 'INVALID_TOOL_ARGUMENTS' }
  catch { return false }
}

// Each request has its own transcript. Only the supplied tools are visible.
export function hostModel(ctx: Host, sdk: Sdk): Model {
  return async ({ kind, scope, usageOrigin, route, system, input, images = [], tools = {}, signal: caller, check,
    draft, update, progress, onPlainReply, stopAfterTools }) => {
    if (caller.aborted) throw Error('model_cancelled')
    const timeout = new AbortController()
    const signal = AbortSignal.any([caller, timeout.signal])
    const interrupted = () => Error(caller.aborted ? 'model_cancelled' : 'model_timeout')
    const adapterError = (error: unknown) => signal.aborted ? interrupted() : Error(modelErrorCode(error))
    const text = JSON.stringify(input)
    if (Buffer.byteLength(text) > 128000) throw Error('model_input_limit')
    const messages: Message[] = [
      sdk.createUserMessage({
        source: { kind: 'cobot-' + kind },
        content: [{ type: 'text', text }, ...images],
      }),
    ]
    const declarations = Object.entries(tools).map(([name, tool]) => ({
      name,
      description: tool.description,
      parameters: {
        type: 'object',
        required: tool.fields,
        additionalProperties: false,
        properties: {
          ...Object.fromEntries(tool.fields.map((f) => [f, { type: 'string' }])),
          ...tool.properties,
          ...(tool.page && { offset: { type: 'integer', minimum: 0 } }),
        },
      },
    }))
    const llm = ctx.get('llm')
    if (!llm) throw Error('model_unavailable')
    // Calls execute serially. Only an invocation that passed validation can
    // settle, including when cancellation wins the race with a slow tool.
    let inTool = false
    function settleTool(result: NonNullable<ModelProgress['result']>, output?: unknown) {
      if (!inTool) return
      inTool = false
      progress?.({ result }, output)
    }
    // Bound each chat model call and each tool independently. A completed
    // step must not eat into the time left for the next one. Maintenance
    // keeps its original overall deadline, as do any caller-owned limits.
    let timer: ReturnType<typeof setTimeout> | undefined
    function startStep() {
      signal.throwIfAborted()
      if (timer && kind !== 'chat') return
      clearTimeout(timer)
      timer = setTimeout(() => timeout.abort(), 120_000).unref()
    }
    const run = async () => {
      const chat = kind === 'chat'
      let toolBytes = 0
      let correction = false
      for (let step = 0; step < maxSteps; step++) {
        const final = chat && (step === maxSteps - 1 || toolBytes >= toolBudget)
        startStep()
        check()
        if (step) progress?.({})
        const config = { ...route, maxTokens: 8192 }
        let prepared
        try {
          prepared = await llm.prepareCall?.(config, signal)
        } catch (error) {
          throw adapterError(error)
        }
        const controls = prepared?.config ?? config
        if (controls.provider !== route.provider || controls.model !== route.model) throw Error('model_changed')
        if (images.length && prepared?.inputModalities && !prepared.inputModalities.includes('image'))
          throw Error('model_image_unsupported')
        signal.throwIfAborted()
        check()
        const assembler = new sdk.BlockAssembler()
        let preview = '', closed = ''
        let preparing = false
        let reason: { kind: string; failure?: unknown; error?: unknown } | undefined
        try {
          for await (const chunk of (prepared ?? llm).stream({
            ...controls,
            signal,
            system: system + (final ? finishChat : correction ? retryChat : ''),
            messages: [...messages],
            ...(!final && declarations.length && { tools: declarations }),
          })) {
            signal.throwIfAborted()
            assembler.push(chunk)
            if (draft && chunk.type === 'text-delta' && typeof chunk.text === 'string')
              draft(preview += chunk.text)
            // Some adapters emit only complete text blocks.
            if (draft && chunk.type === 'block-end' && chunk.block?.type === 'text' && typeof chunk.block.text === 'string') {
              closed += chunk.block.text
              if (closed !== preview) draft(preview = closed)
            }
            if (!preparing && ((chunk.type === 'block-start' && chunk.blockType === 'tool-call') ||
              chunk.type === 'tool-call-delta')) {
              preparing = true
              progress?.({ preparing: true })
            }
            if (chunk.type === 'finish') reason = chunk.reason
          }
        } catch (error) {
          // DSH can reject invalid JSON before emitting a finish chunk. Do
          // not replay a partial assistant turn or expose the provider error.
          if (!chat || signal.aborted || !invalidToolArguments(error)) throw adapterError(error)
          reason = { kind: 'error', failure: error }
        }
        check()
        signal.throwIfAborted()
        const finish = reason?.kind
        if (finish === 'error' || finish === 'failure') {
          const failure = reason?.failure ?? reason?.error ?? reason
          if (!chat || !invalidToolArguments(failure)) throw adapterError(failure)
          if (final) throw Error('model_tool_limit')
          if (correction) throw Error('model_tool_failed')
          draft?.('')
          correction = true
          continue
        }
        if (finish === 'max-tokens' || finish === 'length') throw Error('model_output_limit')
        if (finish !== 'stop' && finish !== 'tool-calls') throw Error('incomplete_response')
        const blocks = assembler.blocks()
        const calls = blocks.filter((b) => b.type === 'tool-call')
        let reply = blocks.filter(b => b.type === 'text').map(b => b.text).join('')
        if (finish === 'stop' && !calls.length) {
          if (chat && !reply.trim()) throw Error('incomplete_response')
          const reminder = chat && !final && step + 2 < maxSteps && onPlainReply?.()
          if (reminder) {
            onPlainReply = undefined
            draft?.('')
            messages.push(sdk.createAssistantMessage({ source: route, content: [{ type: 'text', text: reply }] }),
              sdk.createDeveloperMessage({ content: [{ type: 'text', text: reminder }] }))
            continue
          }
          return kind === 'chat' ? { text: reply } : parseModelObject(reply)
        }
        if (final && calls.length) throw Error('model_tool_limit')
        if (finish !== 'tool-calls' || !calls.length || (!chat && calls.length > 32)) throw Error('incomplete_response')
        if (chat && (calls.some(call => !call.id || !call.name) || new Set(calls.map(call => call.id)).size !== calls.length)) {
          if (correction) throw Error('model_tool_failed')
          draft?.('')
          correction = true
          continue
        }
        correction = false
        toolBytes += Buffer.byteLength(JSON.stringify(blocks))
        // Retain a whole call/result batch or none of it. An adapter can
        // reject even one unmatched call ID. Reserve room for error results.
        if (chat && (calls.length > 32 || toolBytes + calls.length * omitted.length > toolBudget)) {
          toolBytes = toolBudget
          continue
        }
        const replayState = chat ? assembler.replayState : undefined
        const source = replayState === undefined ? route : { ...route, replayState }
        messages.push(sdk.createAssistantMessage({ source, content: blocks }))
        // Commit the speaker's text once, when the first validated call starts.
        // Rejected batches, reasoning and tool arguments never become messages.
        const onCall = (step: ModelProgress, args?: unknown) => {
          if (chat && reply.trim()) update?.(reply)
          reply = ''
          progress?.(step, args)
          inTool = chat
        }
        let batchFailed = false
        for (const [index, call] of calls.entries()) {
          startStep()
          check()
          let response: { value: string; isError: boolean; reply?: unknown } = { value: '{"error":"not_run"}', isError: true }
          if (!chat || toolBytes < toolBudget) {
            const result = await toolResult(call, tools, chat, onCall)
            response = result
            settleTool(signal.aborted ? 'ended' : result.isError ? 'failed' : 'done', signal.aborted ? undefined : result.output)
            check()
            toolBytes += Buffer.byteLength(response.value)
            if (!chat && toolBytes > toolBudget) throw Error('tool_input_limit')
            if (chat && toolBytes + (calls.length - index - 1) * omitted.length > toolBudget) {
              response = { value: omitted, isError: true }
              toolBytes = toolBudget
            }
          }
          batchFailed ||= response.isError
          if (!batchFailed && index === calls.length - 1 && typeof response.reply === 'string')
            return { text: response.reply }
          messages.push(
            sdk.createToolResultMessage({
              callId: call.id,
              content: [{ type: 'text', text: response.value }],
              isError: response.isError,
            })
          )
        }
        if (chat && stopAfterTools?.()) return { text: '' }
      }
      throw Error(kind === 'chat' ? 'model_tool_limit' : 'organizer_budget')
    }
    let abort!: () => void
    const stopped = new Promise<never>((_, reject) => {
      abort = () => reject(interrupted())
      signal.addEventListener('abort', abort, { once: true })
    })
    // A single maintenance job can span several model calls around tool
    // results. Keep these together without joining concurrent jobs by scope.
    if (!usageOrigin && kind !== 'chat') usageOrigin = { bot: 'system', room: 'system', run: randomUUID() }
    memoryJobs.set(signal, { kind, scope, usageOrigin })
    try {
      return await Promise.race([run(), stopped])
    } finally {
      clearTimeout(timer)
      memoryJobs.delete(signal)
      signal.removeEventListener('abort', abort)
      settleTool(signal.aborted ? 'ended' : 'failed')
    }
  }
}

export function markdown(value: unknown) {
  if (typeof value !== 'string' || value.length > 64_000) throw Error('invalid_markdown')
  return redact(value.trim())
}
