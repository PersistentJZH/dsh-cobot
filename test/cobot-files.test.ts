import { strict as assert } from 'node:assert'
import { linkSync, mkdirSync, renameSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { test } from 'node:test'
import { attachReplyFiles, droppedFiles, searchFiles, validateFiles } from '../src/cobot-files.ts'
import type { Host } from '../src/host.ts'
import { tempDirectory } from './temp-directory.ts'

function fixture() {
  const root = tempDirectory('mentions-')
  const state = join(root, 'profile', 'cobot')
  const repo = { id: 'A', title: 'blog', path: root }
  const other = { id: 'B', title: 'My Docs', path: tempDirectory('mentions-') }
  const grants = [repo, other]
  const rows = new Map<string, string[]>()
  function file(path: string, w = repo) {
    const full = join(w.path, path)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, 'CONTENT-CANARY')
    rows.set(w.path, [...(rows.get(w.path) ?? []), path])
    return full
  }
  const calls: { root: string; query: string; includeHidden: boolean; respectGitignore: boolean; excludedPaths: string[] }[] = []
  const controller = new AbortController()
  const host = {
    async search({ workspaceRoot }, request, signal) {
      assert.equal(signal, controller.signal)
      calls.push({ root: workspaceRoot, ...request })
      const key = request.query
      const matches = (rows.get(workspaceRoot) ?? [])
        .filter(path => (key.includes('/') ? path : basename(path)).toLowerCase().includes(key))
        .map(path => ({ type: 'file', path }))
      return { matches: [{ type: 'directory', path: 'docs' }, ...matches] }
    },
  }
  const ctx = { get: name => name === 'workspaceFiles' ? host : undefined } as Host
  const search = (query: unknown) => searchFiles(ctx, () => grants, state, query, controller.signal)
  const validate = (text: string, files?: unknown) => validateFiles(() => grants, state, text, files)
  const drop = (paths: unknown) => droppedFiles(() => grants, state, paths)
  return { repo, other, grants, rows, host, file, calls, controller, search, validate, drop }
}

test('Markdown file previews stay within the speaker’s grants and leave reply text intact', () => {
  const { repo, other, file } = fixture()
  const state = join(repo.path, 'profile', 'cobot')
  const page = file('docs/index.html')
  const image = file('docs/示例 1.png')
  const outside = file('other.png', other)
  const link = join(repo.path, 'link.png')
  if (process.platform !== 'win32') symlinkSync(outside, link)
  const blocked = [outside, link, file('profile/cobot/hidden.png'), file('.git/secret.png'), '%zz', 'https://example.org/a.png']
  const text = ['[Open](<' + page + '>)', '**14 → 13 px**', '![preview](<' + image + '>)',
    '[notes](docs/index.html#L12)', ...blocked.map(path => '![blocked](<' + path + '>)')].join('\n\n')
  const message = { text }
  attachReplyFiles(message, [repo.path], state)
  assert.deepEqual(message, { text, replyFiles: { paths: [[page, page], [image, image], ['docs/index.html', page]], unavailable: true } })
  const ambiguous = { text: '[notes](docs/index.html)' }
  attachReplyFiles(ambiguous, [repo.path, other.path], state)
  assert.deepEqual(ambiguous.replyFiles, { paths: [], unavailable: true })
  const web = { text: '[remote](https://example.org/%zz) · [email](mailto:user@example.org) · [anchor](#content)' }
  attachReplyFiles(web, [], state)
  assert.ok(!('replyFiles' in web))
})

test('A reply can preview its own nested worktree without exposing hidden files or other checkouts', () => {
  const { repo, file } = fixture()
  const state = join(repo.path, 'profile', 'cobot')
  const dir = '.agents/worktrees/preview'
  const tree = join(repo.path, dir)
  file(dir + '/.git')
  const image = file(dir + '/docs/概览 1.png')
  const page = file(dir + '/docs/index.html')
  const text = '[Open](<' + page + '>)\n\n![Preview](<' + image + '>)'
  const preview = (body: string, trees: string[] = []) => {
    const message = { text: body }
    attachReplyFiles(message, [repo.path], state, trees)
    return message.replyFiles
  }
  assert.deepEqual(preview(text), { paths: [], unavailable: true })
  assert.deepEqual(preview(text, [tree]), { paths: [[page, page], [image, image]], unavailable: false })
  for (const path of [dir + '/.env', dir + '/.secret/data.png', '.agents/worktrees/sibling/docs/index.html']) {
    const blocked = file(path)
    assert.deepEqual(preview('[File](<' + blocked + '>)', [tree]), { paths: [], unavailable: true })
  }
  renameSync(image, image + '.old')
  assert.deepEqual(preview(text, [tree]), { paths: [[page, page]], unavailable: true })
})

test('Desktop drops bind only explicit files in authorized roots and revalidate on send', () => {
  const { repo, other, file, grants, drop, validate } = fixture()
  const first = file('one.ts')
  const second = file('docs/My notes.md', other)
  const refs = drop([first, second, first])
  assert.deepEqual(refs, [
    { token: '@blog/one.ts', workspace: 'A', path: 'one.ts' },
    { token: '@"My Docs/docs/My notes.md"', workspace: 'B', path: 'docs/My notes.md' },
  ])
  const text = refs.map(ref => ref.token).join(' ')
  assert.equal(validate(text, refs).length, 2)
  grants.pop()
  assert.throws(() => validate(text, refs), /file_unavailable/)
  const blocked = ['.env', 'credentials.json', 'profile/cobot/secret.md', 'cert.pem', 'a.png'].map(f => file(f))
  if (process.platform !== 'win32') {
    for (const [name, source] of [['same.md', first], ['outside.md', second]]) {
      const path = join(repo.path, name)
      symlinkSync(source, path)
      blocked.push(path)
    }
  }
  for (const bad of [null, first, [], [false], [repo.path], [first, second], ['one.ts'],
    Array(21).fill(first), ...blocked.map(path => [path])])
    assert.throws(() => drop(bad), /file_unavailable/)
})

test('CoBot suggests relative paths, prioritizes filenames and binds quoted mentions to the right workspace', async () => {
  const { other, file, search, validate, calls } = fixture()
  file('new-readme.md')
  file('README.md')
  file('Makefile')
  file('docs/Readme 说明.md', other)
  const { files } = await search('ReadME')
  assert.deepEqual(files.map(f => f.token), ['@blog/README.md', '@"My Docs/docs/Readme 说明.md"', '@blog/new-readme.md'])
  const selected = files.slice(0, 2)
  assert.deepEqual(validate('对比' + selected[0].token + ' 和 ' + selected[1].token, selected), [
    { workspace: 'A', title: 'blog', path: 'README.md', token: '@blog/README.md' },
    { workspace: 'B', title: 'My Docs', path: 'docs/Readme 说明.md', token: '@"My Docs/docs/Readme 说明.md"' },
  ])
  assert.deepEqual((await search('My Docs/docs/re')).files, [selected[1]])
  assert.equal(calls.length, 3)
  assert.equal(calls[2].root, other.path)
  assert.equal(calls[2].query, 'docs/re')
  assert.deepEqual((await search('make')).files.map(f => f.token), ['@blog/Makefile'])
  assert.deepEqual(validate('mail@example.com'), [])
})

test('Scoped DSH file searches pass only the selected grant and its local directory', async () => {
  const { repo, host, file, search } = fixture()
  file('guide.md')
  const original = host.search
  Object.assign(host, {
    search(scope, location, request, signal) {
      assert.deepEqual(scope.roots, [{ host: { kind: 'local' }, rootDir: repo.path }])
      assert.deepEqual(location, { path: repo.path })
      return original({ workspaceRoot: location.path }, request, signal)
    },
  })
  assert.deepEqual((await search('blog/guide')).files.map(f => f.path), ['guide.md'])
})

test('Bare @ applies ignore rules and skips hidden, sensitive, linked, private and oversized files', async () => {
  const { calls, grants, repo, other, file, rows, search, validate } = fixture()
  grants.pop()
  file('archive.md', other)
  file('index.ts')
  file('nested/.git/HEAD')
  file('nested/README.md')
  file('node_modules/driver/index.js')
  file('.env')
  file('credentials.json')
  file('profile/cobot/state.json')
  truncateSync(file('large.txt'), 2_000_001)
  linkSync(file('source.txt'), join(repo.path, 'copy.txt'))
  if (process.platform !== 'win32') {
    symlinkSync(join(other.path, 'archive.md'), join(repo.path, 'link.md'))
    symlinkSync(join(repo.path, 'index.ts'), join(repo.path, 'alias.ts'))
  }
  const invalid = ['../outside.txt', 'index.ts/', 'copy.txt', 'link.md', 'alias.ts', ...rows.get(repo.path)!.slice(1)]
  rows.set(repo.path, ['index.ts', ...invalid])
  const result = await search('')
  assert.deepEqual(result.files.map(f => f.path), ['index.ts'])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].root, repo.path)
  assert.equal(calls[0].includeHidden, false)
  assert.equal(calls[0].respectGitignore, true)
  assert.ok(calls[0].excludedPaths.includes('profile/cobot'))
  for (const path of invalid) {
    const token = '@blog/' + path
    assert.throws(() => validate(token, [{ workspace: 'A', path, token }]), /file_unavailable/)
  }
})

test('Workspace labels disambiguate checkouts, and sending checks current grants, token boundaries and files', async () => {
  const { repo, other, file, grants, search, validate } = fixture()
  other.title = repo.title
  const path = file('index.ts')
  file('index.ts', other)
  const { files } = await search('index')
  assert.equal(new Set(files.map(f => f.token)).size, 2)
  const chosen = files.find(f => f.workspace === repo.id)!
  const { token } = chosen
  assert.deepEqual(validate(token, [{ ...chosen, title: 'forged', content: 'extra' }]), [chosen])
  for (const text of ['removed', 'mail' + token, token + 'x', token + '.bak'])
    assert.throws(() => validate(text, [chosen]), /file_unavailable/)
  for (const invalid of [null, 'bad', [null], [{ ...chosen, workspace: other.id }], Array(21).fill(chosen)])
    assert.throws(() => validate(token, invalid), /file_unavailable/)
  grants.reverse()
  assert.deepEqual(validate(token, [chosen]), [chosen])
  renameSync(path, path + '.bak')
  assert.throws(() => validate(token, [chosen]), /file_unavailable/)
  renameSync(path + '.bak', path)
  grants.pop()
  assert.throws(() => validate(token, [chosen]), /file_unavailable/)
})

test('Discovery rechecks grants after lookup, forwards cancellation and never searches without grants', async () => {
  const { controller, host, file, grants, calls, search } = fixture()
  file('private.md')
  const find = host.search
  host.search = async (...args) => {
    grants.length = 0
    return find(...args)
  }
  const empty = { files: [], hasWorkspaces: false }
  assert.deepEqual(await search('private'), empty)
  const previous = calls.length
  assert.deepEqual(await search(''), empty)
  assert.equal(calls.length, previous)
  await assert.rejects(search('x'.repeat(257)), /invalid_input/)
  controller.abort()
  await assert.rejects(search(''), { name: 'AbortError' })
})

test('CoBot caps suggestions and still returns matches if another workspace cannot be searched', async () => {
  const { host, file, other, search } = fixture()
  for (let i = 0; i < 30; i++) file('file-' + i + '.ts')
  const find = host.search
  host.search = async (...args) => {
    if (args[0].workspaceRoot === other.path) throw new Error('offline')
    return find(...args)
  }
  assert.equal((await search('file')).files.length, 20)
  await assert.rejects(search('My Docs/abc'), /file_unavailable/)
})
