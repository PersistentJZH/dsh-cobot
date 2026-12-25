import { lstatSync } from 'node:fs'
import { join } from 'node:path'
import { check, type Worktree } from './cobot-ledger.ts'
import { worktreeGit } from './cobot-review.ts'
import { projectPath } from './domain.ts'
import type { Agent, Host } from './host.ts'
import { redact } from './redact.ts'

const privatePath = /(?:^|\/)(?:\.|(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:[./]|$))|(?:^|[./_-])(?:credentials?|secrets?|tokens?)(?:[./_-]|$)|\.(?:key|pem|p12|pfx)$/iu

function eligible(root: string, name: string) {
  if (!name || name.startsWith(':') || privatePath.test(name) || redact(name) !== name) return false
  try {
    const file = projectPath({ root }, name)
    if (file !== join(root, name)) return false
    const stat = lstatSync(file, { throwIfNoEntry: false })
    return !stat || (stat.isFile() && stat.nlink === 1 && stat.size <= 2_000_000)
  } catch {
    return false
  }
}

// Snapshot only tracked edits against the pinned checkout. Never stage, stash
// or create a commit in the source. The patch stays inside the local host.
export async function prepareSnapshot(ctx: Host, agent: Agent, source: string, tree: Worktree,
  signal: AbortSignal, valid: () => boolean): Promise<string> {
  const { git, checkout, original, task } = await worktreeGit(ctx, agent, source, tree, signal, valid)
  const ready = (from: typeof original, to: typeof task) => !from.busy && !to.busy && !to.changes.length &&
    from.common === original.common && to.common === from.common && to.branch !== from.branch &&
    from.branch === tree.baseBranch && to.branch === tree.branch && from.head === tree.baseCommit && to.head === from.head
  check(ready(original, task), 'review_changed')
  const diff = ['diff', '--no-ext-diff', '--no-textconv', '--no-renames', '--ignore-submodules=all',
    '--diff-filter=AMD', '--no-color']
  const list = await git(source, [...diff, '--name-only', '-z', tree.baseCommit, '--'])
  check(!list.truncated && !list.text.includes('\ufffd'))
  const names = list.text.split('\0').filter(name => eligible(source, name))
  if (!names.length) return tree.baseCommit
  // --no-index also checks tracked files that have since been ignored.
  const ignored = await git(source, ['check-ignore', '--no-index', '--stdin', '-z'], [0, 1], names.join('\0') + '\0')
  const blocked = new Set(ignored.text.split('\0'))
  const patches: string[] = []
  let size = 0
  async function collect(paths: string[]) {
    if (!paths.length) return
    const result = await git(source, [...diff, '--full-index', '--src-prefix=a/', '--dst-prefix=b/',
      '--raw', '-z', '--patch', tree.baseCommit, '--', ...paths.map(p => ':(literal)' + p)])
    if (result.truncated) {
      check(paths.length > 1)
      const half = Math.floor(paths.length / 2)
      await collect(paths.slice(0, half))
      await collect(paths.slice(half))
      return
    }
    if (!result.text) return
    // With -z Git separates raw path records from the matching patches by
    // two NULs. A patch body line always has a prefix, even for empty lines.
    const [records, body, extra] = result.text.split('\0\0')
    check(body && extra === undefined)
    const raw = records.split('\0')
    const parts = body.split(/^(?=diff --git )/mu)
    check(raw.length === 2 * parts.length)
    for (const [i, patch] of parts.entries()) {
      const name = raw[2 * i + 1]
      check(paths.includes(name))
      if (!/^:(?:(?:100644|100755|000000) ){2}/u.test(raw[2 * i]) ||
        /^Binary files /mu.test(patch) || /[\0\ufffd]/u.test(patch) || redact(patch) !== patch) continue
      size += Buffer.byteLength(patch)
      check(size <= 8 * 1024 * 1024)
      patches.push(patch)
    }
  }
  const files = names.filter(name => !blocked.has(name))
  for (let i = 0; i < files.length; i += 64) await collect(files.slice(i, i + 64))
  if (!patches.length) return tree.baseCommit
  check(ready(await checkout(source), await checkout(tree.path)), 'review_changed')
  await git(tree.path, ['apply', '--index', '--whitespace=nowarn', '-'], [0], patches.join(''))
  await git(tree.path, ['-c', 'user.name=CoBot', '-c', 'user.email=cobot@localhost', 'commit', '--no-gpg-sign',
    '--quiet', '-m', 'CoBot local review snapshot'])
  const end = await checkout(tree.path)
  check(end.branch === tree.branch && !end.busy && !end.changes.length && end.head !== tree.baseCommit)
  return end.head
}
