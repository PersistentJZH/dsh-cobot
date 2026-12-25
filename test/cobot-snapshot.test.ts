import { strict as assert } from 'node:assert'
import { execFileSync, spawnSync } from 'node:child_process'
import { existsSync, linkSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { prepareSnapshot } from '../src/cobot-snapshot.ts'
import type { Agent, Host } from '../src/host.ts'
import { tempDirectory } from './temp-directory.ts'

function fixture() {
  const root = tempDirectory('cobot snapshot ')
  const source = join(root, 'source')
  const path = join(root, 'snapshot')
  mkdirSync(source)
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  const git = (cwd: string, ...args: string[]) => execFileSync('git', args, {
    cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  }).trim()
  const write = (file: string, value: string | Buffer) => writeFileSync(join(source, file), value)
  git(source, 'init', '-b', 'main')
  // Compare snapshot bytes without inheriting the runner's checkout conversion.
  git(source, 'config', 'core.autocrlf', 'false')
  for (const file of ['README.md', 'old file', 'config.ts', 'ignored.txt', '.env', 'cert.pem', 'credentials.json',
    'link.txt', 'binary', '目录.ts', 'literal[1].ts']) write(file, 'initial\n')
  git(source, 'add', '-f', '.')
  git(source, '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '--no-gpg-sign', '-m', 'base')
  git(source, 'worktree', 'add', '-b', 'snapshot', path)
  const tree = { path, branch: 'snapshot', baseBranch: 'main', baseCommit: git(source, 'rev-parse', 'HEAD') }
  const services = {
    sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
    sandbox: { confine: (argv: string[], p: any) => ({ argv: [p.workspaceRoot, ...argv] }) },
    subprocess: {
      resolveExecutable: (program: string) => program,
      spawn({ argv: [bound, file, ...args], cwd, env, stdio }: any) {
        assert.equal(bound, cwd)
        assert.equal(file, 'git')
        const { status, stdout } = spawnSync(file, args, {
          cwd, encoding: 'utf8', input: stdio.stdin.data, env: { ...process.env, ...env },
        })
        const readFrom = () => ({ text: stdout, lossy: Buffer.byteLength(stdout) > stdio.stdout.maxBytes })
        return { done: { exitCode: status }, collected: { stdout: { readFrom } }, terminate() {}, waitForExit() {} }
      },
    },
  }
  const ctx = { get: (key: keyof typeof services) => services[key] } as unknown as Host
  const prepare = (valid = () => true) => prepareSnapshot(ctx, { session: {} } as Agent,
    source, tree, new AbortController().signal, valid)
  const copy = (name: string) => readFileSync(join(path, name), 'utf8')
  return { source, path, git, write, tree, prepare, copy }
}

test('snapshot captures tracked working files and deletions without touching the source branch or index', async () => {
  const { source, path, git, write, tree, prepare, copy } = fixture()
  write('README.md', 'staged')
  write('new file', 'tracked')
  git(source, 'add', 'README.md', 'new file')
  write('README.md', 'latest\n')
  write('目录.ts', '中文')
  write('literal[1].ts', 'literal\n')
  unlinkSync(join(source, 'old file'))
  write('untracked', 'private')
  const index = git(source, 'write-tree')
  const status = git(source, 'status', '--porcelain')
  const hash = await prepare()
  assert.equal(hash, git(path, 'rev-parse', 'HEAD'))
  assert.equal(tree.baseCommit, git(path, 'rev-parse', 'HEAD^'))
  assert.equal(git(path, 'status', '--porcelain'), '')
  assert.equal(copy('README.md'), 'latest\n')
  assert.equal(copy('new file'), 'tracked')
  assert.equal(copy('目录.ts'), '中文')
  assert.equal(copy('literal[1].ts'), 'literal\n')
  assert.ok(!existsSync(join(path, 'old file')))
  assert.ok(!existsSync(join(path, 'untracked')))
  assert.equal(git(source, 'rev-parse', 'HEAD'), tree.baseCommit)
  assert.equal(git(source, 'status', '--porcelain'), status)
  assert.equal(git(source, 'write-tree'), index)
})

test('ignored edits, credentials, links and binary contents never become snapshot changes', async () => {
  const { source, path, git, write, tree, prepare } = fixture()
  write('.gitignore', 'ignored.txt\n')
  for (const file of ['ignored.txt', '.env', 'cert.pem', 'credentials.json']) write(file, 'private')
  write('config.ts', 'const value = { password: "do-not-store" }\n')
  write('binary', Buffer.from([0, 1, 2]))
  unlinkSync(join(source, 'link.txt'))
  linkSync(join(source, 'ignored.txt'), join(source, 'link.txt'))
  if (process.platform !== 'win32') {
    symlinkSync(join(source, '.env'), join(source, 'link'))
    git(source, 'add', 'link')
  }
  assert.equal(await prepare(), tree.baseCommit)
  assert.equal(git(path, 'status', '--porcelain'), '')
  assert.equal(git(path, 'rev-parse', 'HEAD'), tree.baseCommit)
})

test('snapshot stops on revocation, dirty task or a changed source branch', async () => {
  const { source, path, git, write, tree, prepare } = fixture()
  write('README.md', 'not staged')
  await assert.rejects(prepare(() => false), /revoked/)
  writeFileSync(join(path, 'local'), 'keep me')
  await assert.rejects(prepare(), /review_changed/)
  unlinkSync(join(path, 'local'))
  git(source, 'switch', '-c', 'other')
  await assert.rejects(prepare(), /review_changed/)
  assert.equal(git(path, 'rev-parse', 'HEAD'), tree.baseCommit)
  assert.equal(git(path, 'status', '--porcelain'), '')
})

test('snapshot retries large diff batches but never applies a truncated patch', async () => {
  const { source, path, git, write, tree, prepare, copy } = fixture()
  const text = 'line of text\n'.repeat(12_000)
  write('README.md', text)
  write('config.ts', text + text)
  await assert.rejects(prepare())
  assert.equal(git(path, 'status', '--porcelain'), '')
  assert.equal(git(path, 'rev-parse', 'HEAD'), tree.baseCommit)
  write('config.ts', text)
  await prepare()
  assert.equal(copy('README.md'), text)
  assert.equal(copy('config.ts'), text)
  assert.equal(git(source, 'rev-parse', 'HEAD'), tree.baseCommit)
})
