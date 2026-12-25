import { lstatSync, realpathSync } from 'node:fs'
import { join, sep } from 'node:path'
import { messageText, type Agent, type Host, type HostEvent } from './host.ts'
import { evidenceEvents, human } from './conversation-search.ts'
import { check, integrationReady, type Worktree } from './cobot-ledger.ts'
import { worktreeGit } from './cobot-review.ts'
import { digest, inside } from './domain.ts'

// Catch direct checkout commands from a delegated worker. This is a
// convenience guard, not a shell parser. Review still checks Git itself.
export function changesCheckout(command: string) {
  return /(?:^|[;&|\n])\s*git\s+(?:switch\b|checkout\s+(?:-[bB]|--detach|--orphan)\b|branch\s+(?:-[mM]|--move)\b|worktree\s+(?:add|move|remove)\b)/u.test(command)
}

export function integrationBrief(tree: Worktree, remaining: string[], language: string) {
  const conflict = remaining.length ? 'A merge preview found conflicts. In this integration worktree only, merge ' +
    'these remaining commits in order, preserving their history: ' + remaining.join(', ') +
    '. Resolve straightforward conflicts locally. For ambiguous behavior, stop and report the decision needed. ' : ''
  return conflict + 'Review the combined diff against ' + tree.baseCommit + ' in this checkout. ' +
    'Commit any conflict resolutions here. Do not push or modify any other checkout. ' +
    (tree.integration?.requireTests ? 'Tests are required for this assignment. ' :
      'Choose checks that fit the goal, changes and project requirements. ') +
    'Run applicable or required tests on the clean final commit. For line one use exactly one marker ' +
    '(replace <HEAD> with the full hash from git rev-parse HEAD). ' +
    'Use "COBOT_TEST passed <HEAD>" only for tests run here that passed on this commit. ' +
    (tree.integration?.requireTests ? '' :
      'Use "COBOT_TEST reviewed <HEAD>" if review suffices and tests do not apply. Explain why and what you checked. ') +
    'Use "COBOT_TEST failed" if checks failed or "COBOT_TEST unknown" for blockers, unresolved conflicts or missing required checks. ' +
    'After the marker summarize evidence, commands run and gaps in ' +
    (language === 'zh' ? 'Chinese.' : 'English.')
}

// This is the assignee's report, not independent proof of test execution.
// A successful report is useful only for the exact commit reviewed later.
export function integrationReport(text: string) {
  const [line, ...rest] = text.split(/\r?\n/)
  const match = /^COBOT_TEST (?:(passed|reviewed) ([0-9a-f]{40}|[0-9a-f]{64})|(failed|unknown))$/.exec(line.trim())
  const outcome = match?.[1] === 'passed' || match?.[1] === 'reviewed' ? match[1] :
    match?.[3] === 'failed' ? 'failed' : 'unknown'
  return { outcome, verifiedHead: match?.[2], text: match ? rest.join('\n').trim() : text } as const
}

// A manual follow-up never authorizes quoting the new conversation in CoBot.
// Only the verdict, commit and turn number cross that boundary. A command
// receipt is necessary for a pass but cannot establish test coverage.
export function integrationVerdict(events: HostEvent[], head: string | undefined,
  assignmentSeq: number | undefined, hidden: (seq: number) => boolean, requireTests = false) {
  const unknown = { outcome: 'unknown' } as const
  const start = events.findLastIndex(e => e.type === 'turn/start')
  const end = events.findLastIndex(e => e.type === 'turn/end')
  if (start < 0 || end <= start || events[end].data.reason?.kind !== 'completed') return unknown
  const turn = events.slice(start + 1, end)
  const last = turn.findLast(e => ['assistant/message', 'tool/result', 'tool/call'].includes(e.type))
  if (last?.type !== 'assistant/message' || hidden(last.seq)) return unknown
  if (last.seq !== assignmentSeq && (!turn.some(human) || turn.some(e => e.type === 'user/message' &&
    (e.data.source?.principal !== undefined || ['cobot', 'goal', 'schedule'].includes(e.data.source?.kind ?? ''))))) return unknown
  const report = integrationReport(messageText(last.data.message).trim())
  if (report.outcome === 'failed' || report.outcome === 'unknown') return { outcome: report.outcome }
  if (!head || report.verifiedHead !== head) return unknown
  const verified = { outcome: report.outcome, verifiedHead: head, verifiedTurn: events[start].seq }
  if (report.outcome === 'reviewed') return !requireTests && report.text ? verified : unknown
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
  return verified
}

// Removing a checkout also drops ignored files, even without --force. Refuse
// to touch these and any index entries hidden from normal Git status.
async function removable(repo: Awaited<ReturnType<typeof worktreeGit>>, tree: Worktree, head: string) {
  const { git, original, task, ancestor, checkout } = repo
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
}

export async function cleanWorktree(ctx: Host, agent: Agent, source: string, tree: Worktree, head: string,
  signal: AbortSignal, valid: () => boolean) {
  check(inside(source, tree.path) && realpathSync(tree.path) === tree.path, 'clean_unavailable')
  const repo = await worktreeGit(ctx, agent, source, tree, signal, valid)
  await removable(repo, tree, head)
  await repo.git(source, ['worktree', 'remove', '--', tree.path])
}

// Capture only at DSH creation. A directory or branch recreated later at
// the same name and commit must not inherit the old checkout's eligibility.
function identity(path: string, directory: boolean, version = false) {
  const stat = lstatSync(path, { bigint: true })
  check(realpathSync(path) === path && stat.ino && stat.birthtimeNs &&
    (directory ? stat.isDirectory() : stat.isFile() && stat.nlink === 1n))
  return [path, stat.dev, stat.ino, stat.birthtimeNs, ...(version ? [stat.size, stat.mtimeNs] : [])].join(':')
}

function branchLog(source: string, tree: Worktree, version = false) {
  return identity(join(source, '.git', 'logs', 'refs', 'heads', tree.branch), false, version)
}

export function worktreeIdentity(source: string, tree: Worktree) {
  if (source === tree.path || !inside(source, tree.path) || !/^dsh-[a-z0-9-]+$/i.test(tree.branch)) return
  try {
    return digest(JSON.stringify([identity(join(source, '.git'), true), identity(tree.path, true),
      identity(join(tree.path, '.git'), false), branchLog(source, tree)]))
  } catch {
    // Missing reflogs, symlinks and unsupported layouts require manual cleanup.
    return
  }
}

// Automatic cleanup has a narrower scope than an owner's manual command.
// In particular, a branch being reachable now is not proof of what landed.
export async function reclaimWorktree(ctx: Host, agent: Agent, source: string, tree: Worktree,
  signal: AbortSignal, valid: (removed: boolean) => boolean) {
  const head = tree.decision === 'merged' ? tree.mergedHead : tree.baseCommit
  const recorded = tree.managed?.identity
  check(head && recorded && tree.baseBranch && !tree.snapshot && !tree.cleaned && tree.decision !== 'discarded' &&
    (!tree.integration || (tree.decision === 'merged' && integrationReady(tree.integration.outcome, tree.integration.requireTests) &&
      tree.integration.verifiedHead === head)))
  const owned = () => worktreeIdentity(source, tree) === recorded
  check(owned() && valid(false))
  const log = branchLog(source, tree, true)
  let removed = false
  const repo = await worktreeGit(ctx, agent, source, tree, signal, () => valid(removed) &&
    branchLog(source, tree, true) === log && (removed ? !lstatSync(tree.path, { throwIfNoEntry: false }) : owned()))
  const { git, original, task, ancestor } = repo
  check(original.branch === tree.baseBranch && !original.changes.length && !original.busy &&
    task.branch === tree.branch && task.head === head && !task.busy && !task.changes.length &&
    await ancestor(tree.baseCommit, head) && await ancestor(head, original.head))
  const ref = 'refs/heads/' + tree.branch
  const target = 'refs/heads/' + tree.baseBranch
  await git(source, ['check-ref-format', target])
  // A reset or a detached checkout can hide unique local commits in the
  // reflogs even when HEAD is back on the approved commit.
  const reflog = async (name: string) =>
    (await git(tree.path, ['reflog', 'show', '--format=%H', name])).text.trim().split(/\r?\n/)
  const branch = await reflog(ref)
  const local = await reflog('HEAD')
  const commits = [...new Set([...branch, ...local])]
  check(branch[0] === head && local[0] === head && branch.at(-1) === (tree.parentHead ?? tree.baseCommit) &&
    commits.length <= 128 && commits.every(id => /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(id)) &&
    (tree.decision === 'merged' || branch.length === 1 && commits.length === 1))
  if (commits.length > 1)
    check(!(await git(source, ['rev-list', '--max-count=1', ...commits, '--not', head, '--'])).text)
  async function privateBranch() {
    // Any branch-local settings (including an upstream) indicate ownership
    // outside this assignment. Never remove the settings or their branch.
    const config = await git(source, ['config', '--name-only', '--get-regexp', '^branch\\.' + tree.branch + '\\.'], [0, 1])
    check(config.exitCode === 1 && (await git(source, ['symbolic-ref', '-q', ref], [0, 1])).exitCode === 1)
    const list = (await git(source, ['worktree', 'list', '--porcelain', '-z'])).text
    const uses = list.split('\0\0').map(record => record.split('\0')).filter(fields => fields.includes('branch ' + ref))
    // Git for Windows lists paths with forward slashes. Preserve literal backslashes on POSIX.
    const gitPath = tree.path.split(sep).join('/')
    check(removed ? !uses.length : uses.length === 1 && uses[0].includes('worktree ' + gitPath) &&
      uses[0].includes('HEAD ' + head) && !uses[0].some(field => /^(locked|prunable)\b/.test(field)))
  }
  await privateBranch()
  await removable(repo, tree, head)
  await git(source, ['worktree', 'remove', '--', tree.path])
  removed = true
  try {
    await privateBranch()
    // Pin both refs in one Git transaction. Unlike an unchecked branch
    // deletion, a concurrent write to either side leaves the branch intact.
    await git(source, ['update-ref', '--no-deref', '--stdin'], [0],
      'verify ' + target + ' ' + original.head + '\ndelete ' + ref + ' ' + head + '\n')
    return true
  } catch {
    // The directory is already gone. Keep the branch and never retry its
    // deletion later, when the user may have taken ownership of that name.
    return false
  }
}
