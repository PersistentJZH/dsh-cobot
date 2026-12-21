import { redact } from './redact.ts'

// Compact text projections share the same redaction and Unicode-safe limits.
export function compact(input: string, limit = 8000, tail = false) {
  const text = redact(input).replace(/[\x00-\x08\x0b-\x1f\x7f\u202a-\u202e\u2066-\u2069]/gu, '')
  if (text.length <= limit) return text
  const part = tail ? text.slice(1 - limit).replace(/^[\udc00-\udfff]/u, '')
    : text.slice(0, limit - 1).replace(/[\ud800-\udbff]$/u, '')
  return tail ? '…' + part : part + '…'
}

const priority = ['waiting', 'blocked', 'resume_required', 'uncertain', 'paused', 'running', 'queued', 'creating',
  'stopping', 'failed', 'unsent', 'stopped', 'ended', 'complete']

export function taskStatus(task: { status: string; projects: { status: string }[] }) {
  return task.status === 'active'
    ? priority.find(s => task.projects.some(p => p.status === s)) ?? task.status : task.status
}
