import { randomUUID } from 'node:crypto'
import { basename } from 'node:path'
import { compact } from '../cobot-compact.ts'
import { digest } from '../domain.ts'
import { mobileReference, mobileReferenceHeader, type Message } from '../host.ts'
import { check } from './contracts.ts'

type Workspace = { id: string; path: string; title: string }
export type Topic = { threadId: string; project?: string }

// This key never leaves the host. A reused registry id must not relabel an
// old conversation when a different project is mounted at a new location.
function projectKey(w: Workspace) {
  return digest(JSON.stringify([w.id, w.path]))
}

export function mobileProjects(available: Workspace[]) {
  return available.slice(0, 256).map((w, index) => {
    const title = w.title?.trim()
    const name = compact(title && !/[\\/]/.test(title) ? title : basename(w.path), 80).trim()
    return { project: projectKey(w), workspace: w.id, name: name && name !== '.' ? name : 'Project ' + (index + 1) }
  })
}

// DSH stores the prompt requestId as source.rpcId. Keep each operation unique,
// and keep the project hint separate from the text the person actually typed.
export function topicInput(topic: Topic, available: Workspace[]) {
  check(/^[a-zA-Z0-9_-]{16,64}$/.test(topic.threadId))
  const selected = topic.project && available.find(w => projectKey(w) === topic.project)
  check(topic.project === undefined || selected, 409, 'conflict')
  const data = { threadId: topic.threadId, ...(selected && { workspaceId: selected.id }) }
  return {
    requestId: 'cobot/mobile/' + (topic.project ?? 'global') + '/' + randomUUID(),
    block: { type: 'text', text: mobileReferenceHeader + JSON.stringify(data) },
  }
}

export function readTopic(message?: Message): Topic | undefined {
  const text = mobileReference(message)
  if (!text || text.length > 2048) return
  const key = /^cobot\/mobile\/([0-9a-f]{64}|global)\/[0-9a-f-]{36}$/.exec(message?.source?.rpcId ?? '')
  if (!key) return
  try {
    const { threadId } = JSON.parse(text)
    if (typeof threadId === 'string' && /^[a-zA-Z0-9_-]{16,64}$/.test(threadId))
      return { threadId, ...(key[1] !== 'global' && { project: key[1] }) }
  } catch { /* Ignore malformed historical metadata. */ }
}
