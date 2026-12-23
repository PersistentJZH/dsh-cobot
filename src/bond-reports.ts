import type { Dispatch, Handoff, Worktree } from './bond-ledger.ts'
import { human } from './conversation-search.ts'
import { integrationReport } from './bond-worktrees.ts'
import { type Agent, type HostEvent, messageText } from './host.ts'
import { redact } from './redact.ts'
import type { ProjectMemory } from './service.ts'

export type Project = {
  sessionId: string
  taskId?: string
  worktree?: Omit<Worktree, 'path' | 'integration' | 'parentHead'> & {
    integration?: { count: number; outcome?: string }
  }
  workspace: string
  workspaceTitle?: string
  title?: string
  status: string
}
export type Report = {
  project: Project
  kind: 'delegated' | 'complete' | 'failed' | 'attention' | 'progress'
  fromPanel?: boolean
  resultSeq?: number
}

export function draftMessage(row: Dispatch, event: HostEvent) {
  return row.request === 'draft/' + row.sessionId && !!row.messageId && event.data.id === row.messageId &&
    human(event) && typeof event.surfaceOp !== 'object'
}

function belongs(row: Dispatch, event: HostEvent) {
  const source = event.data.source as { kind?: string; goalId?: string } | undefined
  return event.type === 'user/message' && (row.goalId
    ? source?.kind === 'goal' && source.goalId === row.goalId
    : draftMessage(row, event) || source?.kind === 'bond' && !!row.messageId && event.data.id === row.messageId)
}

// A user can continue chatting in a delegated session before Bond catches up.
// Only quote the final answer to the assignment, never a later turn, a tool
// result or an intermediate step. A settled turn alone proves no file change.
export function projectAnswer(memory: ProjectMemory, row: Dispatch, agent: Agent) {
  const events = agent.session.snapshotEvents()
  const index = events.findLastIndex(event => belongs(row, event))
  if (index < 0) return
  const end = events.findIndex((event, i) => i > index && event.type === 'turn/end')
  if (end < 0 || events[end].data.reason?.kind !== 'completed') return
  const start = events.findLastIndex((event, i) => i < index && event.type === 'turn/start')
  if (start < 0 || events.slice(start, end).some(event =>
    event.type === 'user/message' && (event.data.source?.principal !== undefined ||
      (!belongs(row, event) && ['user', 'schedule', 'bond', 'goal'].includes(event.data.source?.kind ?? ''))))) return
  const turn = events.slice(index + 1, end)
  const last = turn.findLast(event => ['assistant/message', 'tool/call', 'tool/result'].includes(event.type))
  if (last?.type !== 'assistant/message' || memory.hidden(row.sessionId, last.seq, row.path)) return
  const text = redact(messageText(last.data.message)).trim()
  if (!text) return
  const chars = Array.from(text)
  return { seq: last.seq, text: chars.length > 1200 ? chars.slice(0, 1200).join('') + '…' : text }
}

// Only use the host's reason code. Exception messages may contain paths,
// provider payloads or credentials that don't belong in a notification.
export function projectIssue(memory: ProjectMemory, row: Dispatch, agent: Agent) {
  if (row.goalId) {
    const goal = memory.ctx.get('goals')?.get(agent)
    if (goal?.id === row.goalId) return goal.blockedReason?.code as string | undefined
  }
  if (row.status !== 'failed') return
  const events = agent.session.snapshotEvents()
  const index = events.findLastIndex(event => belongs(row, event))
  if (index >= 0) return events.find((e, i) => i > index && e.type === 'turn/end')?.data.reason?.kind
}

function resultPrefix(project: Project, zh: boolean) {
  const title = project.title || project.workspaceTitle || project.workspace
  return (zh ? `「${title}」有结果了。` : `Results for “${title}”`) + '\n\n'
}

// Project only the already-authorized report. The task link carries its title.
// Keep all prose visible, including anything after the command block. Never
// treat an arbitrary code example or a clipped response as an execution log.
export function reportView(notice: Partial<Report> & { text: string }) {
  const { project, kind, text } = notice
  if (kind !== 'complete' || !project || notice.resultSeq === undefined) return
  const prefix = [resultPrefix(project, true), resultPrefix(project, false)].find(p => text.startsWith(p))
  if (!prefix) return
  const answer = text.slice(prefix.length)
  if (!answer) return
  const full = { summary: answer }
  if (answer.endsWith('…')) return full
  const lines = answer.split(/\r?\n/u)
  // Only consider the first fence, so an example can't itself contain a match.
  const marker = /^\s*(?:```|~~~)/u
  const start = lines.findIndex(line => marker.test(line))
  if (start < 2) return full
  const fence = /^(```|~~~)\s*(?:bash|sh|zsh|shell|console|powershell)?\s*$/iu.exec(lines[start])
  if (!fence) return full
  const heading = lines.findLastIndex((line, i) => i < start && !!line.trim())
  if (heading < 1) return full
  const label = lines[heading].replace(/^#{1,6}\s+|\*\*|__/gu, '').trimEnd()
  if (!/^(?:(?:实际)?执行的?(?:核心|关键)?命令|执行详情|验证步骤|commands? (?:run|executed)|execution details|verification steps)[:：]?$/iu.test(label))
    return full
  const before = lines.slice(0, heading).join('\n').trimEnd()
  if (!before || /[:：]$/u.test(before)) return full
  const end = lines.findIndex((line, i) => i > start && marker.test(line))
  if (end <= start + 1 || lines[end].trimEnd() !== fence[1]) return full
  const details = lines.slice(heading, end + 1).join('\n')
  if (/失败|出错|错误|警告|未通过|无法|不确定|⚠|❌|\b(?:fail(?:ed|ure)?|error|warning|blocked|uncertain)\b/iu.test(details))
    return full
  const after = lines.slice(end + 1).join('\n').replace(/^(?:[ \t]*\n)+/u, '')
  return { summary: [before, after].filter(Boolean).join('\n\n'), details }
}

export function taskReport(row: Handoff, project: Project, delegated: boolean,
  answer?: { seq: number; text: string }, reason?: string) {
  const zh = row.language === 'zh'
  const name = project.workspaceTitle || project.workspace
  const title = project.title || name
  const message = (text: string, kind: Report['kind'], extra?: Partial<Report>) =>
    ({ text, report: { project, kind, ...extra } })
  // Keep the foreground open for the rest of a parallel batch. A later
  // checkout can fail and Bond must still be able to explain what was missed.
  if (delegated && project.worktree) {
    const { integration, snapshot } = project.worktree
    if (integration) return message(zh
      ? `我已安排在独立工作树中集成并测试这 ${integration.count} 项改动。合回 ${name} 前需要你确认。`
      : `I’ve scheduled a joint test of the ${integration.count} changes in a separate worktree. Merging into ${name} requires your approval.`,
      'delegated')
    if (snapshot) return message(zh
      ? `已为 ${name} 创建本地检查快照。只包含符合条件的已跟踪文本改动，不含未跟踪、敏感或忽略的文件。`
      : `Created a local inspection snapshot of ${name} with eligible tracked text edits. Untracked, sensitive and ignored files are excluded.`,
      'delegated')
    return message(zh
      ? `我已把「${title}」安排在独立工作树里，基于已提交的代码执行。原目录的未提交改动会留在原处。`
      : `I’ve assigned “${title}” to a separate worktree based on committed code. Local edits stay in the original checkout.`,
      'delegated')
  }
  if (delegated && row.owner === -1) return message(zh
    ? `已将「${title}」交给 ${name} 执行，结果会发到这里。`
    : `Assigned “${title}” to ${name}. Results will appear here.`, 'delegated', { fromPanel: true })
  if (delegated) return message(zh
    ? `我已安排「${title}」，有结果会在这里告诉你。`
    : `I’ve assigned “${title}”. I’ll report back here.`,
    'delegated')
  switch (row.status) {
    case 'complete': {
      if (reason === 'worktree_branch_changed' && project.worktree)
        return message(zh
          ? `「${title}」偏离了指定的任务分支。请保存改动，核对并将需要的提交带回 ${project.worktree.branch}，然后刷新工作树。`
          : `“${title}” left its assigned branch. Save local edits, review and bring the intended commits back to ${project.worktree.branch}, then refresh the worktree.`,
        'attention', { project: { ...project, status: 'ended' } })
      const integration = project.worktree?.integration
      // Decode the assignee's wire format only for integrations. The verdict
      // comes from the host's independent checks, never from the prose.
      const body = integration && answer ? integrationReport(answer.text).text : answer?.text
      if (integration && integration.outcome !== 'passed') {
        const failed = integration.outcome === 'failed'
        const heading = failed
          ? zh ? `「${title}」集成测试失败。请查看失败原因，修复后重新测试。`
            : `Integration tests failed for “${title}”. Review the failure, fix it and test again.`
          : zh ? `「${title}」尚未确认集成测试通过。请在任务会话中核对并重新测试。`
            : `Integration tests for “${title}” are unverified. Review the task conversation and test again.`
        return message(heading + (body ? '\n\n' + body : ''), failed ? 'failed' : 'attention',
          answer && { resultSeq: answer.seq })
      }
      if (answer) {
        const verdict = integration && (zh
          ? '项目会话报告集成测试已通过。请核对测试范围，再决定是否合并。'
          : 'The project reported passing integration tests. Review what the tests covered before approving a merge.')
        return message(resultPrefix(project, zh) + [verdict, body].filter(Boolean).join('\n\n'),
          'complete', { resultSeq: answer.seq })
      }
      return message(zh ? `「${title}」执行已结束，暂时没有可核实的结果。请打开任务会话查看。`
        : `“${title}” ended without a verifiable result. Open the task conversation to review it.`,
        'attention', { project: { ...project, status: 'ended' } })
    }
    case 'failed':
      if (reason === 'aborted') return message(zh ? `「${title}」中途停止了。请先检查已有改动，再决定是否重试。`
        : `“${title}” was interrupted. Check for partial changes before retrying.`, 'failed')
      if (reason === 'max-tokens') return message(zh ? `「${title}」达到输出上限，未能完成。可以拆成更小的任务继续。`
        : `“${title}” hit the output limit. Try splitting it into smaller steps.`, 'failed')
      return message(zh ? `「${title}」执行失败了。请打开任务会话查看原因，重试前先检查已有改动。`
        : `“${title}” failed. Open the task conversation for details. Some changes may remain.`, 'failed')
    case 'waiting':
      return message(zh ? `「${title}」正在等你确认。请打开任务会话处理。`
        : `“${title}” needs your input. Open the task conversation to respond.`, 'attention')
    case 'uncertain':
      return message(zh ? `还无法确认「${title}」是否送达，我会继续检查。`
        : `Delivery of “${title}” is unconfirmed. I’ll keep checking.`, 'attention')
    case 'blocked':
    case 'paused':
    case 'resume_required':
      if (reason === 'round-limit') return message(zh ? `「${title}」已达到执行轮数上限。请查看进展，确认后再让我继续。`
        : `“${title}” reached its round limit. Review the progress and let me know if I should continue.`, 'attention')
      return message(zh ? `「${title}」暂时无法继续。请查看任务会话，再决定是否继续。`
        : `“${title}” can’t continue. Review the task conversation before deciding whether to resume.`, 'attention')
  }
}
