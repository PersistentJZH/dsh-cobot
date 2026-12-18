import type { Host, Message } from './host.ts'
import { redact } from './redact.ts'

export type ModelRoute = { provider: string; model: string; reasoningEffort?: string }
type Block = { type: string; text?: string; name?: string; arguments?: string; id?: string }
export interface Sdk {
  createUserMessage(input: object): Message
  createDeveloperMessage(input: object): Message
  createAssistantMessage(input: object): Message
  createToolResultMessage(input: object): Message
  BlockAssembler: new () => { push(chunk: unknown): void; blocks(): Block[] }
}
export type Tool = {
  description: string
  fields: string[]
  page?: boolean
  run: (input: Record<string, string>) => unknown
}
export type Request = {
  kind: 'extract' | 'organize' | 'clean'
  /** Local bookkeeping only. Never add the storage id to the provider input. */
  scope?: string
  route: ModelRoute
  system: string
  input: unknown
  tools?: Record<string, Tool>
  signal: AbortSignal
  check: () => void
}
export type Model = (request: Request) => Promise<Record<string, unknown>>

// A job can issue multiple streams and jobs in different scopes overlap.
// Associate the local scope with its private abort signal, not the prompt.
export const memoryJobs = new WeakMap<AbortSignal, Pick<Request, 'kind' | 'scope'>>()

function parse(text: string) {
  const value = JSON.parse(text.trim().replace(/^\x60{3}(?:json)?\s*|\s*\x60{3}$/gi, ''))
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('invalid_response')
  return value
}

function result(call: Block, available: Record<string, Tool>) {
  if (!call.name || !Object.hasOwn(available, call.name)) throw Error('unknown_tool')
  const tool = available[call.name]
  const args = parse(call.arguments ?? '')
  if (!tool.fields.every((field) => typeof args[field] === 'string')) throw Error('invalid_arguments')
  if (args.offset !== undefined && (!tool.page || !Number.isSafeInteger(args.offset) || args.offset < 0))
    throw Error('invalid_arguments')
  return tool.run(args)
}

// The organizer uses native tool calls in an ephemeral transcript. It cannot
// resolve host tools, open a workspace or address any other scope.
export function hostModel(ctx: Host, sdk: Sdk): Model {
  return async ({ kind, scope, route, system, input, tools = {}, signal: caller, check }) => {
    const signal = AbortSignal.any([caller, AbortSignal.timeout(120_000)])
    memoryJobs.set(signal, { kind, scope })
    const text = JSON.stringify(input)
    if (Buffer.byteLength(text) > 128000) throw Error('model_input_limit')
    const messages: Message[] = [
      sdk.createUserMessage({
        source: { kind: 'bond-' + kind },
        content: [{ type: 'text', text }],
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
          ...(tool.page && { offset: { type: 'integer', minimum: 0 } }),
        },
      },
    }))
    const llm = ctx.get('llm')
    const run = async () => {
      let toolBytes = 0
      for (let step = 0; step < 12; step++) {
        signal.throwIfAborted()
        check()
        const config = { ...route, maxTokens: 8192 }
        const prepared = await llm.prepareCall?.(config, signal)
        const controls = prepared?.config ?? config
        if (controls.provider !== route.provider || controls.model !== route.model) throw Error('model_changed')
        signal.throwIfAborted()
        check()
        const assembler = new sdk.BlockAssembler()
        let finish = ''
        for await (const chunk of (prepared ?? llm).stream({
          ...controls,
          signal,
          system,
          messages: [...messages],
          ...(declarations.length && { tools: declarations }),
        })) {
          signal.throwIfAborted()
          assembler.push(chunk)
          if (chunk.type === 'finish') finish = chunk.reason.kind
        }
        check()
        signal.throwIfAborted()
        const blocks = assembler.blocks()
        const calls = blocks.filter((b) => b.type === 'tool-call')
        if (finish === 'stop' && !calls.length)
          return parse(
            blocks
              .filter((b) => b.type === 'text')
              .map((b) => b.text)
              .join('')
          )
        if (finish !== 'tool-calls' || !calls.length || calls.length > 32) throw Error('incomplete_response')
        toolBytes += Buffer.byteLength(JSON.stringify(blocks))
        messages.push(sdk.createAssistantMessage({ source: route, content: blocks }))
        for (const call of calls) {
          check()
          const value = JSON.stringify(await result(call, tools))
          check()
          toolBytes += Buffer.byteLength(value)
          if (toolBytes > 96000) throw Error('tool_input_limit')
          messages.push(
            sdk.createToolResultMessage({
              callId: call.id,
              content: [{ type: 'text', text: value }],
              isError: false,
            })
          )
        }
      }
      throw Error('organizer_budget')
    }
    let abort!: () => void
    const stopped = new Promise<never>((_, reject) => {
      abort = () => reject(Error(caller.aborted ? 'model_cancelled' : 'model_timeout'))
      signal.addEventListener('abort', abort, { once: true })
    })
    try {
      return await Promise.race([run(), stopped])
    } finally {
      memoryJobs.delete(signal)
      signal.removeEventListener('abort', abort)
    }
  }
}

export function markdown(value: unknown) {
  if (typeof value !== 'string' || value.length > 64_000) throw Error('invalid_markdown')
  return redact(value.trim())
}
