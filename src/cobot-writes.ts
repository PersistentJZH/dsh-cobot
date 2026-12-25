import { check, field } from './cobot-ledger.ts'
import { redact } from './redact.ts'

export type Change =
  | { app: 'feishu'; action: 'reply'; messageId: string; text: string }
  | { app: 'github'; action: 'close'; repo: string; number: number }
  | { app: 'github'; action: 'release'; repo: string; tag: string; text: string }
  | { app: 'github'; action: 'deploy'; repo: string; workflow: string; ref: string }

export const writeHelp = 'Only on a direct user request, operation propose prepares one change for review in CoBot chat. ' +
  'Use only apps listed in writable. Feishu params {action:"reply",messageId,text} plain text. GitHub params ' +
  '{action:"close",repo,number} issue, {action:"release",repo,tag,text} notes for an existing remote tag, or ' +
  '{action:"deploy",repo,workflow,ref} dispatch an existing .yml workflow without inputs. ' +
  'Nothing is executed until the user clicks the individual confirmation. Stop and ask them to review. ' +
  'Reconcile drafts with later results before reuse. Never infer success from a proposal or equate dispatch with deployment. Verify runs before proposing dependent actions.'

export function changeFor(app: unknown, raw: unknown): Change {
  check(raw && typeof raw === 'object' && !Array.isArray(raw), 'invalid_input')
  const params = raw as Record<string, unknown>
  const only = (...keys: string[]) => check(Object.keys(params).every(k => k === 'action' || keys.includes(k)), 'invalid_input')
  const body = () => {
    const text = field(params.text, 2000)
    check(!/[\x00-\x09\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/u.test(text) && redact(text) === text, 'invalid_input')
    return text
  }
  const { action } = params
  if (app === 'feishu') {
    check(action === 'reply', 'invalid_operation')
    only('messageId', 'text')
    const messageId = field(params.messageId)
    check(/^om_[a-zA-Z0-9_-]{1,128}$/.test(messageId), 'invalid_input')
    return { app, action, messageId, text: body() }
  }
  check(app === 'github' && (action === 'close' || action === 'release' || action === 'deploy'), 'invalid_operation')
  const repo = field(params.repo, 160)
  check(/^[a-zA-Z0-9][a-zA-Z0-9-]*\/[\w-][\w.-]*$/.test(repo), 'invalid_input')
  if (action === 'close') {
    only('repo', 'number')
    const { number } = params
    check(typeof number === 'number' && Number.isSafeInteger(number) && number > 0, 'invalid_input')
    return { app, action, repo, number }
  }
  const ref = field(action === 'release' ? params.tag : params.ref)
  check(/^[\w][\w./+-]*$/.test(ref) && !/(\.\.|\/\/|\/\.|[./]$|\.lock$)/.test(ref), 'invalid_input')
  if (action === 'release') {
    only('repo', 'tag', 'text')
    return { app, action, repo, tag: ref, text: body() }
  }
  only('repo', 'workflow', 'ref')
  const workflow = field(params.workflow, 128)
  check(/^[\w][\w.-]*\.ya?ml$/.test(workflow), 'invalid_input')
  return { app, action, repo, workflow, ref }
}

// IM versions differ in their envelope and whether text is JSON-encoded.
// This string is untrusted UI context only. It never becomes a command.
export function replyPreview(raw: unknown, id: string) {
  const object = (v: unknown) => v && typeof v === 'object' ? v as Record<string, unknown> : {}
  const envelope = object(raw).data ?? raw
  const data = object(envelope)
  const items = data.items ?? data.messages ?? envelope
  const match = (Array.isArray(items) ? items : [items]).map(object)
    .find(row => (row.message_id ?? row.messageId) === id)
  if (!match) return
  const content = match.text ?? object(match.body).content ?? match.content
  let text = content
  if (typeof content === 'string' && content.startsWith('{')) {
    try { text = object(JSON.parse(content)).text } catch { return }
  }
  if (typeof text !== 'string' || !text.trim()) return
  const clean = redact(text).replace(/[\s\u202a-\u202e\u2066-\u2069]+/gu, ' ').trim()
  return clean.length > 90 ? clean.slice(0, 90) + '…' : clean
}
