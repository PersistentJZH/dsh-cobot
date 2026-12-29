import { stat } from 'node:fs/promises'

// The small public DSH surface used by this plugin. Session payloads are a
// merge-extensible union owned by the individual DSH event providers.
export interface Message {
  id?: string
  role?: string
  source?: {
    kind?: string
    rpcId?: string
    name?: string
    entries?: readonly { name: string; description: string }[]
    taskId?: string
    goalId?: string
    provider?: string
    model?: string
    callId?: string
    outcome?: string
    principal?: unknown
    clientTimeZone?: string
  }
  content?: { type: string; text?: string; id?: string; name?: string; arguments?: string }[]
}
export interface HostEvent {
  type: string
  seq: number
  time?: number
  surfaceOp?: 'append' | { op: 'replace'; startSeq: number; endSeq: number }
  sourceEventSeqs?: number[]
  data: Message & {
    header?: { config: { provider: string; model: string; reasoningEffort?: string } }
    operation?: string
    goal?: { id: string; objective: string }
    turn?: number
    step?: number
    callId?: string
    message?: Message & { isError?: boolean; toolCallId?: string }
    toolName?: string
    name?: string
    arguments?: string
    error?: unknown
    cwd?: string
    mode?: string
    reason?: { kind: string; failure?: unknown; error?: unknown }
  }
}
export const retiredHeartbeatKind = 'cobot-heartbeat-retired'
export const movedContextKind = 'cobot-memory-moved'
type ProjectionKind = typeof retiredHeartbeatKind | typeof movedContextKind
type Replacement = { surfaceOp: { op: 'replace'; startSeq: number; endSeq: number }; sourceEventSeqs: number[] }
type Projection = ['developer/message', { turn: number; step: number; message: Message }, Replacement]
export type SurfaceEdit = Projection | ['user/message', Message, { surfaceOp: 'append' }]
  | ['compaction/prune', { shadowedRange: { start: number; end: number }; shadowedSeqs: number[]; shadowedTokenCount: number }]
  | ['tool/result', HostEvent['data'], Replacement]

// DSH keeps the cited nodes in the audit log, but derives no model message
// for an empty developer record. A user message would still reach the model.
export function emptyProjection(sdk: { createDeveloperMessage(input: object): Message },
  kind: ProjectionKind, turn: number, step: number, sourceEventSeqs: number[]): Projection {
  return ['developer/message', {
    turn, step, message: sdk.createDeveloperMessage({ source: { kind }, content: [] }),
  }, {
    surfaceOp: { op: 'replace', startSeq: sourceEventSeqs[0], endSeq: sourceEventSeqs.at(-1)! },
    sourceEventSeqs,
  }]
}

export function isEmptyProjection(event: HostEvent, kind: ProjectionKind) {
  return event.type === 'developer/message' && event.data.message?.source?.kind === kind &&
    Array.isArray(event.data.message.content) && event.data.message.content.length === 0
}
export const retiredHeartbeat = (event: HostEvent) => isEmptyProjection(event, retiredHeartbeatKind)

// DSH rejects developer records written before step/start on cold replay.
// Session observers cannot append reentrantly. Wait for publication to finish
// and skip the optional edit if the step closed before we got to run.
export function afterStepStart(ctx: Host, session: Session, event: HostEvent, edit: (turn: number, step: number) => void) {
  const { turn, step } = event.data
  if (event.type !== 'step/start' || !turn || !step) return
  queueMicrotask(() => {
    try {
      if (!session.seq || !session.eventAt || session.seq <= event.seq) return
      for (let i = session.seq - 1; i > event.seq; i--) {
        const next = session.eventAt(i)
        if (!next || next.type.startsWith('step/') || next.type.startsWith('turn/')) return
      }
      const start = session.eventAt(event.seq)
      if (start?.type === 'step/start' && start.data.turn === turn && start.data.step === step) edit(turn, step)
    } catch {
      ctx.logger.warn('CoBot kept the existing context layout.')
    }
  })
}

export interface Session {
  readonly seq?: number
  surface?: { nodes: readonly number[] }
  requestHeader?(): { config: { provider: string; model: string } } | undefined
  eventAt?(seq: number): HostEvent | undefined
  append?(type: 'user/message', message: unknown, intent: Replacement): unknown
  append?(batch: SurfaceEdit[]): unknown
  id: string
  header: { cwd?: string; createdAt: number; origin?: string; parentSession?: string }
  inheritedEventCount: number
  snapshotEvents(from?: number, toExclusive?: number): HostEvent[]
}
export interface Agent {
  ctx?: {
    tools?: {
      getAll?(agent: Agent): readonly { name: string }[]
      restrict?(filter: { deny: string[] }): () => void
    }
  }
  id: string
  session: Session
  status?: string
  model?: {
    current(): { provider: string; model: string; reasoningEffort?: string } | undefined
    select?(route: { provider: string; model: string; reasoningEffort?: string }): void
  }
}
export interface Execution {
  name: string
  agent?: Agent
  signal?: AbortSignal
  callId: string
  arguments: unknown
  concludeTurn?(): void
}
export interface Host {
  agents: { get(id: string): Agent | undefined; list?(): Agent[] }
  workingDirectory: { get(session: Session): string; defaultDirectory?: string }
  systemPrompt: { section(value: object): void; context(value: object): void }
  tools: {
    include(registry: { get(name: string, scope?: object): object | undefined; getAll(scope?: object): object[] }): void
    guard(fn: (exec: Execution) => string | undefined): unknown
  }
  // Cordis hook and optional service signatures vary by installed composition.
  on(name: string, listener: (...args: any[]) => any, options?: object): void
  get(name: string): any
  inject(services: string[], callback: (ctx: any) => any): unknown
  provide(name: string, value: unknown): void
  effect(dispose: () => () => void): void
  logger: { warn(message: string): void }
}

// DSH 0.4 resolves a workspace's local directory through its default
// environment. Keep the original 0.3 registry when it provides paths directly.
export function workspaceRegistry(ctx: Host) {
  const registry = ctx.get('workspaceRegistry')
  if (!registry?.environments?.mainDirectory) return registry
  function resolve(row: { id: string; title: string; sessionIds: string[]; path?: string; defaultEnvironmentId: string }) {
    if (!row || row.path) return row
    try {
      const path = registry.environments.mainDirectory(row.defaultEnvironmentId)
      if (path) return { id: row.id, title: row.title, sessionIds: row.sessionIds, path,
        status: async () => (await stat(path)).isDirectory() && registry.environments.mainDirectory(row.defaultEnvironmentId) === path
          ? 'ok' : 'unavailable' }
    } catch { /* A removed environment cannot grant project access. */ }
  }
  return {
    list: () => registry.list().map(resolve).filter(Boolean),
    get: (id: string) => resolve(registry.get(id)),
    archivedSessionIds: registry.archivedSessionIds,
    pinnedSessionIds: registry.pinnedSessionIds,
  }
}

export function registerConditionalTool<T extends { name: string }>(
  ctx: Host,
  tool: T,
  visible: (agent?: Agent) => boolean
) {
  const available = (scope?: object) =>
    visible(scope && 'session' in scope && 'id' in scope ? (scope as Agent) : undefined)
  ctx.tools.include({
    get: (name, scope) => (name === tool.name && available(scope) ? tool : undefined),
    getAll: (scope) => (available(scope) ? [tool] : []),
  })
}
export const fileReferenceHeader = '\n[CoBot file references]\n'
export const taskReferenceHeader = '\n[CoBot task reference]\ntaskId='
export const taskWorkspaceHeader = '\n[CoBot assigned workspace]\nworkspaceId='
export const mobileReferenceHeader = '\n[CoBot mobile topic]\n'

// Only the separate routing block on a phone-originated owner input is
// metadata. A user pasting the same characters in their message is just text.
export function mobileReference(message?: Message) {
  const source = message?.source, parts = message?.content
  if (source?.kind !== 'user' || source.principal !== undefined ||
    typeof source.rpcId !== 'string' || !source.rpcId.startsWith('cobot/mobile/') ||
    !(parts?.length === 2 || (parts?.length === 3 && parts[2]?.type === 'text' && parts[2].text?.startsWith(taskReferenceHeader))) ||
    parts[0]?.type !== 'text' || parts[1]?.type !== 'text' || typeof parts[1].text !== 'string' ||
    !parts[1].text.startsWith(mobileReferenceHeader)) return
  return parts[1].text.slice(mobileReferenceHeader.length)
}

// A workspace is selected by the task panel, never by matching words in a
// pasted prompt. Keep this block separate from the optional task reference.
export function taskWorkspace(message?: Message) {
  const block = message?.content?.[1]
  if (message?.source?.kind === 'user' && block?.type === 'text' && block.text?.startsWith(taskWorkspaceHeader))
    return block.text.slice(taskWorkspaceHeader.length)
}

// Attachments follow the text and its optional routing blocks. Do not
// interpret interleaved user content as routing metadata.
function routingParts(message?: Message) {
  const parts = message?.content
  if (parts?.at(-1)?.type !== 'image') return parts
  const first = parts.findIndex(part => part.type === 'image')
  return parts.every((part, i) => i < first || part.type === 'image') ? parts.slice(0, first) : parts
}

export function taskReference(message?: Message) {
  const parts = routingParts(message)
  if (message?.source?.kind !== 'user' || !parts || parts[0]?.type !== 'text' ||
    !(parts.length === 2 || (parts.length === 3 && parts[1].type === 'text' &&
      (parts[1].text?.startsWith(fileReferenceHeader) || taskWorkspace(message) || mobileReference(message) !== undefined)))) return
  const last = parts.at(-1)!
  if (last.type === 'text' && last.text?.startsWith(taskReferenceHeader))
    return last.text.slice(taskReferenceHeader.length)
}

export function messageText(message: Message | undefined) {
  // CoBot adds separate routing blocks for the model. Keep them out of
  // conversation history, user quotations and memory extraction.
  const parts = routingParts(message)
  if (message?.source?.kind === 'user' && parts?.[0]?.type === 'text' &&
    (taskReference(message) || taskWorkspace(message) || mobileReference(message) !== undefined || parts.length === 2 && parts[1].type === 'text' &&
      parts[1].text?.startsWith(fileReferenceHeader))) return parts[0].text ?? ''
  return (message?.content ?? [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text ?? '')
    .join('\n')
}

// A replacement targets only an active node from the same context provider.
export function surfaceContext(session: Session, kind: string) {
  const nodes = session.surface?.nodes
  if (!nodes || !session.eventAt) return
  for (let i = nodes.length - 1; i >= 0; i--) {
    const event = session.eventAt(nodes[i])
    if (event?.type === 'user/message' && event.data.source?.kind === kind) return event
  }
}
