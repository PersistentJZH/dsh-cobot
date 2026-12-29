import { readFileSync } from 'node:fs'
import { check, integrationReady, type Dispatch, type Handoff, type Worktree } from './cobot-ledger.ts'
import { human } from './conversation-search.ts'
import { integrationReport } from './cobot-worktrees.ts'
import { type Agent, type HostEvent, messageText } from './host.ts'
import { modelErrorCode } from './model-errors.ts'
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

export function assignmentInput(row: Dispatch, event: HostEvent) {
  const source = event.data.source as { kind?: string; goalId?: string } | undefined
  return event.type === 'user/message' && (row.goalId
    ? source?.kind === 'goal' && source.goalId === row.goalId
    : draftMessage(row, event) || source?.kind === 'cobot' && !!row.messageId && event.data.id === row.messageId)
}

// Only the project that received the whole request can opt into direct delivery.
export const directAnswerGuide = 'If you have fully addressed the owner’s request and your answer is ready to send verbatim, put COBOT_FINAL alone on the first line. Omit it for partial results, blockers, questions or work needing coordination.\n'

// A user can continue chatting in a delegated session before CoBot catches up.
// Only quote the final answer to the assignment, never a later turn, a tool
// result or an intermediate step. A settled turn alone proves no file change.
export function assignedAnswer(memory: ProjectMemory, row: Dispatch, agent: Agent) {
  const events = agent.session.snapshotEvents()
  const index = events.findLastIndex(event => assignmentInput(row, event))
  if (index < 0) return
  const end = events.findIndex((event, i) => i > index && event.type === 'turn/end')
  if (end < 0 || events[end].data.reason?.kind !== 'completed') return
  const start = events.findLastIndex((event, i) => i < index && event.type === 'turn/start')
  if (start < 0 || events.slice(start, end).some(event =>
    event.type === 'user/message' && (event.data.source?.principal !== undefined ||
      (!assignmentInput(row, event) && ['user', 'schedule', 'cobot', 'goal'].includes(event.data.source?.kind ?? ''))))) return
  const turn = events.slice(index + 1, end)
  const last = turn.findLast(event => ['assistant/message', 'tool/call', 'tool/result'].includes(event.type))
  if (last?.type !== 'assistant/message' || memory.hidden(row.sessionId, last.seq, row.path)) return
  const reply = redact(messageText(last.data.message)).trim()
  const direct = /^COBOT_FINAL(?:\r?\n|$)/u.test(reply) && messageText(events[index].data).startsWith(directAnswerGuide)
  const text = direct ? reply.slice('COBOT_FINAL'.length).trim() : reply
  if (!text) return
  // The final step belongs to this exact delivery, even if the user has
  // since continued the session. No additional log scan or tool content.
  const steps = last.data.step
  const from = events[start].time
  const to = events[end].time
  const seconds = from !== undefined && to !== undefined && to >= from ? Math.round((to - from) / 1000) : undefined
  return { seq: last.seq, text, ...(direct && { direct }), ...(steps && { lastTurn: { steps, seconds } }) }
}

const excerptGap = '\n[…]\n'

function excerpt(text: string, side: number) {
  if (text.length <= side * 2) return text
  const chars = Array.from(text)
  return chars.length <= side * 2 ? text : chars.slice(0, side).join('') + excerptGap + chars.slice(-side).join('')
}

// Keep both the outcome and the closing checks or caveats in a short receipt.
export function projectAnswer(memory: ProjectMemory, row: Dispatch, agent: Agent):
  { seq: number; text: string; truncated?: true; lastTurn?: { steps: number; seconds?: number } } | undefined {
  const answer = assignedAnswer(memory, row, agent)
  if (!answer) return
  const text = excerpt(answer.text, 600)
  return text === answer.text ? answer : { ...answer, truncated: true, text }
}

// A follow-up needs every project ref for integration. Share the preview
// budget across reports and let the model page through the rest on demand.
export function compactResults<T extends { answer?: string; truncated?: boolean }>(results: T[]): T[] {
  const budget = 24000
  const sizes = results.map(r => r.answer ? Buffer.byteLength(JSON.stringify(r.answer)) : 0)
  if (sizes.reduce((sum, size) => sum + size, 0) <= budget) return results
  const limit = Math.floor(budget / sizes.filter(Boolean).length)
  const available = limit - Buffer.byteLength(JSON.stringify(excerptGap))
  return results.map((row, i) => {
    if (!row.answer || sizes[i] <= limit) return row
    let side = Math.max(1, Math.floor(Array.from(row.answer).length * available / sizes[i] / 2))
    let answer = excerpt(row.answer, side)
    while (side > 1 && Buffer.byteLength(JSON.stringify(answer)) > limit) {
      side = Math.floor(side / 2)
      answer = excerpt(row.answer, side)
    }
    return { ...row, answer, truncated: true }
  })
}

// Resolve and redact the bound answer again on every page. Offsets count
// Unicode code points in the visible text, after removing any protocol header.
export function projectAnswerPage(memory: ProjectMemory, row: Dispatch, agent: Agent, offset = 0, integration = false) {
  check(Number.isSafeInteger(offset) && offset >= 0, 'invalid_input')
  if (agent.id !== row.sessionId || agent.session.id !== row.sessionId) return
  const answer = assignedAnswer(memory, row, agent)
  if (!answer) return
  const chars = Array.from(integration ? integrationReport(answer.text).text : answer.text)
  check(offset <= chars.length, 'invalid_input')
  const end = offset + 4000
  return { seq: answer.seq, text: chars.slice(offset, end).join(''), ...(end < chars.length && { nextOffset: end }) }
}

// Only expose a reason code. Exception messages may contain paths,
// provider payloads or credentials that don't belong in a notification.
export function projectIssue(memory: ProjectMemory, row: Dispatch, agent: Agent) {
  if (row.goalId) {
    const goal = memory.ctx.get('goals')?.get(agent)
    if (goal?.id === row.goalId) return goal.blockedReason?.code as string | undefined
  }
  if (row.status !== 'failed') return
  const events = agent.session.snapshotEvents()
  const index = events.findLastIndex(event => assignmentInput(row, event))
  if (index < 0) return
  const reason = events.find((e, i) => i > index && e.type === 'turn/end')?.data.reason
  if ((reason?.kind === 'error' || reason?.kind === 'failure') &&
    modelErrorCode(reason.failure ?? reason.error) === 'model_quota') return 'model_quota'
  return reason?.kind
}

export function quotaNotice(zh: boolean, provider?: string) {
  return zh
    ? `执行时，${provider || '模型提供商'} 提示额度不足。我已停止自动重试。额度恢复后可以让我继续，也可以指定其他提供商重新派发。`
    : `${provider || 'The execution provider'} reported insufficient credits. I’ve stopped automatic retries. Ask me to resume once credits are available or specify another provider for a new assignment.`
}

// The log carries the stable code. Show the same explanation as the UI in chat.
export function reportFailure(zh: boolean, code: string) {
  if (code === 'daily_budget') return zh ? '今日自动唤醒次数已用完。' : 'Today’s automatic wakeup limit was reached.'
  let reason = code
  try {
    const { ui } = JSON.parse(readFileSync(new URL(zh ? '../locale/zh.json' : '../locale/en.json', import.meta.url), 'utf8'))
    reason = ui['memoryFailure.' + code] ?? ui['error.' + code] ?? code
  } catch { /* A missing translation must not prevent delivery of the results. */ }
  return zh ? '汇总失败（' + reason + '）。' : 'The report failed (' + reason + ').'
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
  if (answer.endsWith('…') || answer.includes(excerptGap)) return full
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
  answer?: { seq: number; text: string }, reason?: string, provider?: string) {
  const zh = row.language === 'zh'
  const name = project.workspaceTitle || project.workspace
  const title = project.title || name
  const message = (text: string, kind: Report['kind'], extra?: Partial<Report>) =>
    ({ text, report: { project, kind, ...extra } })
  // Keep the foreground open for the rest of a parallel batch. A later
  // checkout can fail and CoBot must still be able to explain what was missed.
  if (delegated && project.worktree) {
    const { integration, snapshot } = project.worktree
    if (integration) return message(zh
      ? `正在一起核对 ${name} 的 ${integration.count} 项改动。`
      : `Checking the ${integration.count} changes in ${name} together.`,
      'delegated')
    if (snapshot) return message(zh
      ? `已为 ${name} 创建本地检查快照。只包含符合条件的已跟踪文本改动，不含未跟踪、敏感或忽略的文件。`
      : `Created a local inspection snapshot of ${name} with eligible tracked text edits. Untracked, sensitive and ignored files are excluded.`,
      'delegated')
    return message(zh
      ? `我已把「${title}」安排在独立工作树里，基于已有提交执行。原目录的未提交改动会留在原处。`
      : `I’ve assigned “${title}” to a separate worktree based on committed changes. Local edits stay in the original checkout.`,
      'delegated', row.owner === -1 ? { fromPanel: true } : undefined)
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
      if (integration && !integrationReady(integration.outcome)) {
        const failed = integration.outcome === 'failed'
        const heading = failed
          ? zh ? `「${title}」的集成检查未通过。`
            : `Checks failed for “${title}”.`
          : zh ? `「${title}」的集成结果尚未确认。`
            : `The combined changes for “${title}” are unverified.`
        return message(heading + (body ? '\n\n' + body : ''), failed ? 'failed' : 'attention',
          answer && { resultSeq: answer.seq })
      }
      if (answer) {
        const verdict = integration && (integration.outcome === 'reviewed'
          ? zh ? '项目会话已核对集成结果，判断无需运行测试。'
            : 'The project session reviewed the combined changes and found no applicable tests.'
          : zh ? '项目会话报告测试已通过。'
            : 'The project reported passing tests.')
        return message(resultPrefix(project, zh) + [verdict, body].filter(Boolean).join('\n\n'),
          'complete', { resultSeq: answer.seq })
      }
      return message(zh ? `「${title}」执行已结束，暂时没有可核实的结果。请打开任务会话查看。`
        : `“${title}” ended without a verifiable result. Open the task conversation to review it.`,
        'attention', { project: { ...project, status: 'ended' } })
    }
    case 'failed':
      if (reason === 'model_quota') return message((zh ? `「${title}」未完成。` : `“${title}” didn’t finish. `) +
        quotaNotice(zh, provider), 'failed')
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
