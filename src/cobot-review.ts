import { existsSync } from 'node:fs'
import { join, resolve } from 'node:path'
import type { Agent, Host } from './host.ts'
import { check, integrationReady, type Worktree } from './cobot-ledger.ts'
import { digest } from './domain.ts'
import { redact } from './redact.ts'

type Confirmation = { revision: string; valid(): boolean; checkInputs?(): Promise<boolean> }
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/
const inProgress = ['MERGE_HEAD', 'rebase-merge', 'rebase-apply', 'CHERRY_PICK_HEAD', 'REVERT_HEAD', 'sequencer']
const env = {
  ...Object.fromEntries(Object.keys(process.env).filter(k => k.startsWith('GIT_')).map(k => [k, undefined])),
  GIT_TERMINAL_PROMPT: '0', GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1',
}

// Both directories come from the recorded DSH creation. No client or model
// argument is a working directory, Git option or environment override.
export async function worktreeGit(ctx: Host, agent: Agent, source: string, tree: Worktree,
  signal: AbortSignal, valid?: () => boolean, review = false) {
  check(oid.test(tree.baseCommit) && source !== tree.path)
  const processes = ctx.get('subprocess')
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
  const program = await processes.resolveExecutable('git', undefined, deadline)
  const config = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false']
  async function git(cwd: string, args: string[], codes = [0], input?: string) {
    check(cwd === source || cwd === tree.path)
    const policy = ctx.get('sandboxPolicy').resolve({ session: agent.session })
    check(policy.mode === 'danger-full-access' || policy.mode === 'workspace-write')
    const command = [program, '--no-optional-locks', ...config, ...args]
    // Like DSH worktrees.restore, bind source operations to the authorized
    // original checkout, keeping the session's sandbox mode and grants.
    const argv = policy.mode === 'danger-full-access' ? command :
      (await ctx.get('sandbox').confine(command, { ...policy, workspaceRoot: cwd }, deadline)).argv
    deadline.throwIfAborted()
    if (valid) check(valid(), 'revoked')
    const child = await processes.spawn({ argv, cwd, env, signal: deadline, graceMs: 500,
      stdio: { stdin: input === undefined ? 'ignore' : { data: input },
        stdout: { maxBytes: 256 * 1024 }, stderr: { maxBytes: 8192 } } })
    try {
      const { exitCode } = await child.done
      check(codes.includes(exitCode))
      const { text, lossy } = child.collected.stdout.readFrom(0)
      check(!lossy || args[0] === 'diff' || (args[0] === 'merge-tree' && exitCode === 1))
      return { text: text as string, truncated: !!lossy, exitCode }
    } finally {
      child.terminate()
      await child.waitForExit()
    }
  }

  // As in DSH checkout, suppress configured filters for these commands
  // only. Even git status can otherwise launch a repository's clean filter.
  const filters = await Promise.all([source, tree.path].map(cwd => git(cwd,
    ['config', '--null', '--name-only', '--get-regexp', '^filter\\..*\\.(clean|smudge|process|required)$'], [0, 1])))
  for (const key of new Set(filters.flatMap(r => r.text.split('\0')).filter(Boolean)))
    config.push('-c', key + (key.endsWith('.required') ? '=false' : '='))

  async function checkout(cwd: string) {
    const layout = await git(cwd, ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir', '--git-dir'])
    const [root, common, dir, extra] = layout.text.trimEnd().split(/\r?\n/)
    check(root && resolve(root) === cwd && common && dir && extra === undefined)
    // Preserve literal paths (including newlines) and both ends of a rename.
    // Only an actual review needs to enumerate new files inside a directory.
    const status = await git(cwd, ['status', '--porcelain=v2', '--branch', '--no-ahead-behind', '-z', '--no-renames',
      review && cwd === source ? '--untracked-files=all' : '--untracked-files=normal', '--ignore-submodules=none'])
    const records = status.text.split('\0')
    const header = (prefix: string) => records.find(r => r.startsWith(prefix))?.slice(prefix.length)
    const head = header('# branch.oid ')
    const branch = header('# branch.head ')
    check(head && oid.test(head) && branch)
    const changes = records.filter(line => line && !line.startsWith('# '))
    return { common, head, branch, changes, busy: inProgress.some(file => existsSync(join(dir, file))) }
  }

  const [original, task] = await Promise.all([checkout(source), checkout(tree.path)])
  check(original.common === task.common)

  async function ancestor(parent: string, head: string) {
    return oid.test(parent) && (parent === head ||
      !(await git(tree.path, ['merge-base', '--is-ancestor', parent, head], [0, 1, 128])).exitCode)
  }

  async function preview(cwd: string, left: string, right: string) {
    const result = await git(cwd, ['merge-tree', '--write-tree', left, right], [0, 1, 129])
    if (result.exitCode) return { reason: result.exitCode === 1 ? 'conflict' : 'unavailable' }
    const hash = result.text.split(/\r?\n/, 1)[0]
    check(oid.test(hash))
    return { hash }
  }

  async function commit(cwd: string, hash: string, left: string, right: string, message: string) {
    // Some DSH sandboxes have no global Git identity. Supply only missing
    // fields for synthetic commits, without changing the user's config.
    const identity: string[] = []
    for (const [key, value] of [['user.name', 'CoBot'], ['user.email', 'cobot@localhost']]) {
      if (!(await git(cwd, ['config', '--get', key], [0, 1])).text.trim()) identity.push('-c', key + '=' + value)
    }
    const head = (await git(cwd, [...identity, 'commit-tree', hash, '-p', left, '-p', right, '-m', message])).text.trim()
    check(oid.test(head))
    return head
  }

  async function advance(cwd: string, head: string) {
    await git(cwd, ['merge', '--ff-only', '--no-edit', '--no-autostash', '--no-squash', '--no-overwrite-ignore', head])
  }

  return { git, checkout, original, task, ancestor, preview, commit, advance }
}

// Git --numstat -z keeps tabs and newlines inside paths. A rename has an
// empty path followed by the old and new names. Never total a partial reply.
function changeStats(text: string) {
  if (!text.endsWith('\0')) return
  const fields = text.slice(0, -1).split('\0')
  const entries: { name: string; additions: number; deletions: number }[] = []
  let files = 0, additions = 0, deletions = 0
  for (let i = 0; i < fields.length; i++) {
    const match = /^(?:(\d+)\t(\d+)|-\t-)\t(.*)$/s.exec(fields[i])
    if (!match) return
    if (!match[3]) i += 2 // Skip the old path and use the new one.
    const name = match[3] || fields[i]
    if (!name) return
    files++
    if (!match[1]) continue // Binary files have no line counts.
    const added = Number(match[1]), removed = Number(match[2])
    additions += added
    deletions += removed
    if (entries.length < 5) entries.push({ name: redact(name), additions: added, deletions: removed })
  }
  return { files, additions, deletions, entries }
}

type Inspection = {
  state: 'clean' | 'changes' | 'uncommitted' | 'included' | 'unavailable' | 'wrongBranch'
  head: string
  originalHead: string
  originalBranch: string
  sourceDirty: boolean
  canClean: boolean
  canFastForward: boolean
  stats?: ReturnType<typeof changeStats>
}

export async function inspectWorktree(ctx: Host, agent: Agent, source: string, tree: Worktree,
  signal: AbortSignal, withStats = false): Promise<Inspection> {
  const info = { head: '', originalHead: '', originalBranch: '', sourceDirty: false, canClean: false, canFastForward: false }
  try {
    const { git, task, original, ancestor } = await worktreeGit(ctx, agent, source, tree, signal)
    info.head = task.head
    info.originalHead = original.head
    info.originalBranch = original.branch
    info.sourceDirty = original.changes.length > 0
    if (task.branch !== tree.branch || task.branch === original.branch ||
      (tree.baseBranch && original.branch !== tree.baseBranch)) return { ...info, state: 'wrongBranch' }
    if (task.changes.length) return { ...info, state: 'uncommitted' }
    if (task.busy || !(await ancestor(tree.baseCommit, task.head))) return { ...info, state: 'unavailable' }
    const atBase = task.head === tree.baseCommit
    const sameBranch = original.branch === tree.baseBranch
    const included = !atBase && sameBranch && await ancestor(task.head, original.head)
    info.canFastForward = sameBranch && (original.head === tree.baseCommit ||
      (await ancestor(original.head, task.head) && await ancestor(tree.baseCommit, original.head)))
    // An empty or reverted commit has no net diff, but it may still be the
    // only reference to local history. Only the untouched baseline is disposable.
    info.canClean = !original.busy && (atBase || included)
    if (atBase || tree.parentHead === task.head) return { ...info, state: 'clean' }
    const flags = withStats ? ['--numstat', '-z', '--exit-code'] : ['--quiet']
    const diff = await git(tree.path, ['diff', ...flags, '--no-ext-diff', '--no-textconv', '--no-color',
      '--ignore-submodules=none', tree.baseCommit, task.head, '--'], [0, 1])
    if (!diff.exitCode) return { ...info, state: 'clean' }
    const stats = withStats && !diff.truncated && changeStats(diff.text)
    return { ...info, state: included ? 'included' : 'changes', ...(stats && { stats }) }
  } catch {
    signal.throwIfAborted()
    return { ...info, state: 'unavailable', canClean: false, canFastForward: false }
  }
}

// Compose exact commits off the index. Even on conflict the new checkout
// receives only the clean prefix, and the assignee can finish the remaining
// commits there without leaving a merge in progress in the source checkout.
export async function prepareIntegration(ctx: Host, agent: Agent, source: string, tree: Worktree,
  signal: AbortSignal, valid: () => boolean) {
  const inputs = tree.integration?.inputs.map(input => input.head)
  check(inputs?.length && inputs.every(head => oid.test(head)) && !tree.snapshot)
  const { git, checkout, task, original, ancestor, preview, commit, advance } =
    await worktreeGit(ctx, agent, source, tree, signal, valid)
  check(tree.baseBranch && original.branch === tree.baseBranch && task.branch === tree.branch &&
    task.branch !== original.branch && task.head === tree.baseCommit && !task.busy && !task.changes.length &&
    await ancestor(tree.baseCommit, original.head))
  let head = task.head
  let remaining: string[] = []
  // Check the full list before handing any unresolved suffix to the agent.
  for (const input of inputs)
    check((await git(tree.path, ['rev-parse', '--verify', input + '^{commit}'])).text.trim() === input)
  for (const [i, input] of inputs.entries()) {
    const base = (await git(tree.path, ['merge-base', head, input])).text.trim()
    check(oid.test(base))
    if (base === input) continue
    if (base === head) {
      head = input
      continue
    }
    const result = await preview(tree.path, head, input)
    if (result.reason === 'conflict') {
      remaining = inputs.slice(i)
      break
    }
    check(result.hash)
    head = await commit(tree.path, result.hash, head, input, 'Merge ' + input + ' into ' + tree.branch)
  }
  const latest = await checkout(tree.path)
  check(latest.common === original.common && latest.head === task.head && latest.branch === tree.branch &&
    !latest.busy && !latest.changes.length, 'review_changed')
  if (head !== task.head) await advance(tree.path, head)
  return { conflict: remaining.length > 0, head, remaining }
}

// Compare the result that would actually land, including after a sibling
// merge. Treat file/directory replacements and case aliases as collisions.
function comparePaths(changes: string[], names: string) {
  const key = (path: string) => path.normalize('NFC').toLowerCase().replace(/\/$/, '')
  const parents = (path: string) => [...path.matchAll(/\//g)].map(match => path.slice(0, match.index))
  const local = new Set<string>()
  for (const entry of changes) {
    // porcelain v2 with --no-renames emits "? path" or "1 <7 fields> path".
    // Refuse unmerged index entries and any path we cannot decode exactly.
    const path = /^(?:\?|1(?: \S+){7}) (.+)$/s.exec(entry)?.[1]
    if (!path || path.includes('\ufffd')) return
    local.add(key(path))
  }
  if (names.includes('\ufffd')) return
  const directories = new Set([...local].flatMap(parents))
  const incoming = names.split('\0').filter(Boolean).map(key)
  const overlapCount = incoming.filter(path =>
    local.has(path) || directories.has(path) || parents(path).some(dir => local.has(dir))).length
  return { changeCount: incoming.length, sourceChangeCount: changes.length, overlapCount }
}

export async function reviewWorktree(ctx: Host, agent: Agent, source: string, tree: Worktree,
  signal: AbortSignal, merge?: Confirmation, ownerView = false) {
  const { git, checkout, original, task, ancestor, preview, commit, advance } =
    await worktreeGit(ctx, agent, source, tree, signal, merge?.valid, true)
  if (task.branch !== tree.branch) {
    check(!merge, 'review_changed')
    return { diff: '', truncated: false, revision: '', canMerge: false, reason: 'wrongBranch' }
  }
  const from = original.head
  let result = task.head
  let reason = tree.snapshot ? 'snapshot' : original.busy || task.busy ? 'unavailable'
    : !tree.baseBranch || original.branch !== tree.baseBranch ? 'wrongBranch'
    : task.changes.length ? 'uncommitted' : undefined
  if (!reason) {
    const base = (await git(source, ['merge-base', from, task.head], [0, 1])).text.trim()
    const integration = tree.integration
    if (!oid.test(base) || !(await ancestor(tree.baseCommit, base))) reason = integration ? 'retest' : 'unavailable'
    if (!reason && integration) {
      if (!integration.inputs.length) reason = 'incomplete'
      for (const input of integration.inputs) {
        if (!(await ancestor(input.head, task.head))) {
          reason = 'incomplete'
          break
        }
      }
      // A new merge commit on top of the candidate would invalidate its verification.
      if (!reason && base !== task.head && (base !== from || !integrationReady(integration.outcome, integration.requireTests) ||
        integration.verifiedHead !== task.head)) reason = 'retest'
    }
    if (!reason && base === task.head) reason = 'noChanges'
    if (!reason && base !== from) {
      // A sibling task may already have landed. Preview the actual result
      // without touching either checkout or leaving a conflicted index.
      const merged = await preview(source, from, task.head)
      if (merged.hash) result = merged.hash
      else reason = merged.reason
    }
  }
  const flags = ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=none']
  async function patch(cwd: string, range: string[], changes: string[]) {
    const args = [...flags, '--stat', '--patch']
    let data = await git(cwd, [...args, ...range, '--'])
    // An unstaged edit can cancel the staged patch against HEAD.
    if (cwd === source && !data.text && changes.some(line => line.startsWith('1 ')))
      data = await git(cwd, [...args, '--cached', ...range, '--'])
    const untracked = changes.filter(line => line.startsWith('? ')).map(line =>
      /[\r\n\t]/.test(line) ? '? ' + JSON.stringify(line.slice(2)) : line).join('\n')
    return { ...data, diff: redact([data.text, untracked].filter(Boolean).join('\n')) }
  }
  const [candidate, local] = await Promise.all([
    patch(tree.path, reason ? [tree.baseCommit] : [from, result], task.changes),
    ownerView && !merge && original.changes.length ? patch(source, [from], original.changes) : undefined,
  ])
  if (candidate.truncated) reason = 'unavailable'
  else if (!candidate.diff && !reason) reason = 'noChanges'
  let counts
  if (!reason) {
    const names = await git(source, [...flags, '--name-only', '-z', '--no-renames', from, result, '--'])
    counts = names.truncated ? undefined : comparePaths(original.changes, names.text)
    if (!counts) reason = 'unavailable'
    else if (counts.overlapCount) reason = 'dirtySource'
  }
  const revision = reason ? '' : digest(JSON.stringify([agent.id, from, task.head, result,
    candidate.text, tree.integration, original.changes]))
  if (merge) {
    check(!reason && revision === merge.revision, 'review_changed')
    if (tree.integration && merge.checkInputs) check(await merge.checkInputs(), 'review_changed')
    // Pin the exact reviewed tree even for a non-fast-forward merge. Never
    // auto-stash, overwrite ignored files or resolve conflicts in the user's checkout.
    if (result !== task.head)
      result = await commit(source, result, from, task.head, 'Merge ' + tree.branch + ' into ' + tree.baseBranch)
    const latest = await Promise.all([checkout(source), checkout(tree.path)])
    for (const [i, prior] of [original, task].entries()) {
      const { head, branch, busy, changes } = latest[i]
      check(head === prior.head && branch === prior.branch && !busy &&
        changes.join('\0') === prior.changes.join('\0'), 'review_changed')
    }
    await advance(source, result)
  }
  return { diff: candidate.diff, truncated: candidate.truncated, revision, canMerge: !reason, reason, ...counts,
    ...(local && { sourceDiff: local.diff, sourceTruncated: local.truncated }),
    ...(merge && { mergedHead: task.head }) }
}

// Only the owner's view receives the patch and the token for the exact revision.
export function reviewSummary(report: Awaited<ReturnType<typeof reviewWorktree>>) {
  const { canMerge, reason, changeCount, sourceChangeCount, overlapCount } = report
  return { confirmation: canMerge ? 'pending' : 'blocked', canMerge, reason, changeCount, sourceChangeCount, overlapCount }
}
