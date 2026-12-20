import { realpathSync } from 'node:fs'
import { messageText, type Agent, type Host, type HostEvent } from './host.ts'
import { evidenceEvents, human } from './conversation-search.ts'
import { check, type Worktree } from './bond-ledger.ts'
import { worktreeGit } from './bond-review.ts'
import { inside } from './domain.ts'

// Catch direct checkout commands from a delegated worker. This is a
// convenience guard, not a shell parser. Review still checks Git itself.
export function changesCheckout(command: string) {
  return /(?:^|[;&|\n])\s*git\s+(?:switch\b|checkout\s+(?:-[bB]|--detach|--orphan)\b|branch\s+(?:-[mM]|--move)\b|worktree\s+(?:add|move|remove)\b)/u.test(command)
}

export function integrationBrief(remaining: string[], language: string) {
  const conflict = remaining.length ? 'A merge preview found conflicts. In this integration worktree only, merge ' +
    'these remaining commits in order, preserving their history: ' + remaining.join(', ') +
    '. Resolve straightforward conflicts locally. For ambiguous behavior, stop and report the decision needed. ' : ''
  return conflict + 'Verify the combined changes here. Commit any local conflict resolutions before testing. ' +
    'Run the relevant project tests with the execution tools here on the clean final commit. Do not push or modify any other checkout. ' +
    'Start your final response with exactly one line: BOND_TEST passed <full HEAD hash> (use git rev-parse HEAD), ' +
    'or BOND_TEST failed if tests failed, or BOND_TEST unknown if blocked or untested. ' +
    'Use passed only if the checks actually ran and passed on that exact commit. ' +
    'Then summarize the commands, results and any outstanding conflicts in ' + (language === 'zh' ? 'Chinese.' : 'English.')
}

// This is the assignee's report, not independent proof of test execution.
// A successful report is useful only for the exact commit reviewed later.
export function integrationReport(text: string) {
  const [line, ...rest] = text.split(/\r?\n/)
  const match = /^BOND_TEST (?:passed ([0-9a-f]{40}|[0-9a-f]{64})|(failed|unknown))$/.exec(line.trim())
  const outcome = match?.[1] ? 'passed' : match?.[2] === 'failed' ? 'failed' : 'unknown'
  return { outcome, testedHead: match?.[1], text: match && rest.join('').trim() ? rest.join('\n').trim() : text } as const
}

// A manual follow-up never authorizes quoting the new conversation in Bond.
// Only the verdict, commit and turn number cross that boundary. A command
// receipt is necessary for a pass but cannot establish test coverage.
export function integrationVerdict(events: HostEvent[], head: string | undefined,
  assignmentSeq: number | undefined, hidden: (seq: number) => boolean) {
  const unknown = { outcome: 'unknown' } as const
  const start = events.findLastIndex(e => e.type === 'turn/start')
  const end = events.findLastIndex(e => e.type === 'turn/end')
  if (start < 0 || end <= start || events[end].data.reason?.kind !== 'completed') return unknown
  const turn = events.slice(start + 1, end)
  const last = turn.findLast(e => ['assistant/message', 'tool/result', 'tool/call'].includes(e.type))
  if (last?.type !== 'assistant/message' || hidden(last.seq)) return unknown
  if (last.seq !== assignmentSeq && (!turn.some(human) || turn.some(e => e.type === 'user/message' &&
    (e.data.source?.principal !== undefined || ['bond', 'goal', 'schedule'].includes(e.data.source?.kind ?? ''))))) return unknown
  const report = integrationReport(messageText(last.data.message).trim())
  if (report.outcome !== 'passed') return { outcome: report.outcome }
  if (!head || report.testedHead !== head) return unknown
  const evidence = evidenceEvents(turn)
  const commands = new Set<string>()
  for (const { type, data, seq } of evidence) {
    if (type !== 'tool/call' || !data.callId || (data.name !== 'bash' && data.name !== 'run_code') || hidden(seq)) continue
    // The required HEAD lookup cannot itself substantiate a test run or
    // supersede the exit status of the actual check.
    if (data.name === 'bash') {
      try {
        const { command } = JSON.parse(data.arguments ?? '')
        if (typeof command !== 'string' || !command.trim() || /^git\s+rev-parse\s+(?:--verify\s+)?HEAD$/u.test(command.trim())) continue
      } catch { continue }
    }
    commands.add(data.callId)
  }
  const result = evidence.findLast(e => e.type === 'tool/result' && e.data.message?.toolCallId &&
    commands.has(e.data.message.toolCallId))
  if (!result || result.data.error || result.data.message?.isError || hidden(result.seq)) return unknown
  return { outcome: 'passed', testedHead: head, testedTurn: events[start].seq } as const
}

// Removing a checkout also drops ignored files, even without --force. Refuse
// to touch these and any index entries hidden from normal Git status.
export async function cleanWorktree(ctx: Host, agent: Agent, source: string, tree: Worktree, head: string,
  signal: AbortSignal, valid: () => boolean) {
  check(inside(source, tree.path) && realpathSync(tree.path) === tree.path, 'clean_unavailable')
  const { git, original, task, ancestor, checkout } = await worktreeGit(ctx, agent, source, tree, signal, valid)
  check(!original.busy && task.branch !== original.branch && task.branch === tree.branch && task.head === head &&
    (head === tree.baseCommit || (original.branch === tree.baseBranch && await ancestor(head, original.head))),
    'clean_unavailable')
  const ignored = await git(tree.path, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'])
  check(!ignored.text && !ignored.truncated, 'clean_unavailable')
  const entries = await git(tree.path, ['ls-files', '-v', '-z'])
  check(!entries.truncated && entries.text.split('\0').every(entry => !entry || entry.startsWith('H ')), 'clean_unavailable')
  const latest = await checkout(tree.path)
  check(latest.common === original.common && latest.branch === tree.branch && latest.head === head &&
    !latest.busy && !latest.changes.length, 'clean_unavailable')
  await git(source, ['worktree', 'remove', '--', tree.path])
}
