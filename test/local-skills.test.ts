import assert from 'node:assert/strict'
import { existsSync, linkSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { parseLocalSkill, pickSkillDirectory, readLocalSkillFile, scanLocalSkills } from '../src/local-skills.ts'
import { linkedSkillLabel, listLinkedResources, readLinkedResource, readLinkedSkill } from '../src/skill-links.ts'
import { tempDirectory } from './temp-directory.ts'

function skill(name: string, description = 'Do a review.', body = 'Check the changes.') {
  return '---\nname: ' + name + '\ndescription: ' + description + '\n---\n\n' + body + '\n'
}

function write(root: string, folder: string, raw: string | Buffer) {
  const file = join(root, folder, 'SKILL.md')
  mkdirSync(dirname(file), { recursive: true })
  writeFileSync(file, raw)
  return file
}

test('local imports handle exported, wrapped, quoted and block text, dropping extra frontmatter', () => {
  const expected = { name: 'weekly-check', description: "This week's review.", body: '# Steps\n\nRead it.' }
  const source = skill('cobot-learned-weekly-check', JSON.stringify(expected.description), expected.body)
  assert.deepEqual(parseLocalSkill('\uFEFF' + source.replaceAll('\n', '\r\n')), expected)
  for (const description of ["'This week''s review.' # quoted", ">-\n  This week's\n  review.", "|\n  This week's review.",
    "This week's\n  review. # note"]) {
    const raw = skill("'weekly-check'", description, expected.body)
      .replace('name:', 'metadata:\n  name: other\nallowed-tools: Bash\nname:')
    assert.deepEqual(parseLocalSkill(raw), expected)
  }
  const masked = parseLocalSkill(skill('weekly-check', 'token=replace-me', 'password: replace-me'))
  assert.doesNotMatch(JSON.stringify(masked), /replace-me/)
})

test('the parser rejects malformed metadata and out-of-range text before installation', () => {
  const ok = skill('weekly-check')
  for (const raw of ['', 'No header', ok.replace('name:', '  name:'), ok.replace('name:', 'name: one\nname:'),
    skill('check', '"not closed'), skill('check', '[a, b]'), skill('check', 'x', '  '), skill('check', 'x', 'a\0b')])
    assert.throws(() => parseLocalSkill(raw), { message: 'format' })
  for (const name of ['UPPER', 'no_spaces', 'a--b', '../escape'])
    assert.throws(() => parseLocalSkill(skill(name)), { message: 'name' })
  for (const raw of [skill('a'.repeat(51)), skill('check', 'a'.repeat(1025)), skill('check', 'x', 'a'.repeat(32001)),
    ok.replace('name:', 'metadata: ' + '字'.repeat(22000) + '\nname:')])
    assert.throws(() => parseLocalSkill(raw), { message: 'tooLong' })
  const max = parseLocalSkill(skill('a'.repeat(50), 'a'.repeat(1024), 'x'.repeat(32000)))
  assert.equal(max.description.length, 1024)
  assert.equal(max.body.length, 32000)
  const padded = ok.padEnd(65536)
  assert.deepEqual(parseLocalSkill(padded), parseLocalSkill(ok))
  assert.throws(() => parseLocalSkill(padded + ' '), { message: 'tooLong' })
  // The original fits, but the namespaced copy would exceed the file limit.
  const full = skill('check', 'x', '字'.repeat(Math.floor((65536 - skill('check', 'x', '').length) / 3)))
  assert.ok(Buffer.byteLength(full) <= 65536)
  assert.throws(() => parseLocalSkill(full), { message: 'tooLong' })
})

test('only configured roots and the selected project are scanned, without copying resources or executing scripts', async () => {
  const home = tempDirectory('local-home-'), project = tempDirectory('local-project-')
  const raw = skill('weekly-check')
  const file = write(home, '.agents/skills/weekly-check', raw)
  const copy = write(home, '.claude/skills/copy', raw.replaceAll('\n', '\r\n'))
  const marker = join(home, 'executed')
  writeFileSync(join(dirname(copy), 'run.js'), 'require("node:fs").writeFileSync(' + JSON.stringify(marker) + ', "ran")')
  write(home, '.codex/skills/one', skill('same-name', 'One'))
  write(home, '.codex-cli/skills/.system/two', skill('same-name', 'Two'))
  write(home, '.codex-cli/skills/.private/hidden', skill('hidden'))
  write(home, 'random/.agents/skills/personal', skill('ignored'))
  write(home, '.agents/skills/weekly-check/references/another', skill('resource'))
  write(project, '.agents/skills/project', skill('project'))
  write(project, '.claude/skills/docs', skill('docs'))
  write(project, '.codex/skills/build', skill('build'))
  write(project, '.codex-cli/skills/other', skill('ignored'))
  const personal = await scanLocalSkills({ home })
  assert.equal(personal.truncated, false)
  assert.equal(personal.items.length, 4)
  assert.deepEqual(personal.items.map(item => item.source), ['agents', 'claude', 'codex', 'codex'])
  const list = await scanLocalSkills({ home, project })
  assert.equal(list.items.length, 7)
  assert.equal(list.items.filter(item => item.source === 'project').length, 3)
  assert.ok(list.items.every(item => !item.path.includes(home) && !item.path.includes(project)))
  const first = list.items[0]
  assert.equal(first.path, '~/.agents/skills/weekly-check/SKILL.md')
  assert.equal(first.aliases, undefined)
  assert.deepEqual(first.link, { root: join(home, '.agents', 'skills'), file })
  assert.equal(list.items[1].link?.file, copy)
  assert.notEqual(first.id, list.items[1].id)
  assert.ok(!JSON.stringify(list).includes(home) && !JSON.stringify(list).includes(project))
  assert.equal(first.resources, true)
  assert.equal(first.body, 'Check the changes.')
  assert.deepEqual(await scanLocalSkills({ home, project }), list)
  assert.equal(readFileSync(file, 'utf8'), raw)
  assert.equal(existsSync(marker), false)
  writeFileSync(file, skill('weekly-check', 'Updated'))
  const updated = await scanLocalSkills({ home, project })
  assert.equal(updated.items.length, 7)
  assert.notEqual(updated.items[0].id, first.id)
  assert.equal(updated.items[0].aliases, undefined)
})

test('invalid or oversized files remain explainable but cannot supply a partial body', async () => {
  const home = tempDirectory('bad-skill-')
  const root = join(home, '.agents', 'skills')
  write(root, 'a', 'plain text')
  write(root, 'b', skill('bad_name'))
  write(root, 'c', skill('big', 'test', 'x'.repeat(32001)))
  write(root, 'd', Buffer.alloc(65537))
  write(root, 'e', Buffer.from([0xc3, 0x28]))
  write(root, 'f', skill('valid'))
  const { items } = await scanLocalSkills({ home })
  assert.deepEqual(items.map(i => i.issue), ['format', 'name', 'tooLong', 'tooLong', 'format', undefined])
  assert.ok(items.slice(0, -1).every(i => !i.body))
  const direct = join(root, 'dsh.md')
  writeFileSync(direct, skill('standalone'))
  assert.deepEqual(await readLocalSkillFile(root, direct), { raw: skill('standalone'), resources: false })
  assert.equal((await scanLocalSkills({ home })).items.length, 6)
  await assert.rejects(readLocalSkillFile(root, join(root, 'missing', 'SKILL.md')), { message: 'unavailable' })
})

test('redirected roots and outside aliases are skipped, safe in-root aliases count once',
  { skip: process.platform === 'win32' }, async () => {
    const home = tempDirectory('links-'), outside = tempDirectory('unrelated-')
    const root = join(home, '.agents', 'skills')
    const other = write(outside, 'private', skill('private'))
    const current = write(root, 'valid', skill('valid'))
    symlinkSync(dirname(current), join(root, 'same'))
    symlinkSync(dirname(other), join(root, 'out'))
    symlinkSync(join(root, 'cycle'), join(root, 'cycle'))
    for (const name of ['bad-link', 'hard-link']) mkdirSync(join(root, name))
    symlinkSync(other, join(root, 'bad-link', 'SKILL.md'))
    linkSync(other, join(root, 'hard-link', 'SKILL.md'))
    mkdirSync(join(home, '.claude'))
    symlinkSync(outside, join(home, '.claude', 'skills'))
    write(outside, 'skills/redirected', skill('redirected'))
    symlinkSync(outside, join(home, '.codex'))
    const { items } = await scanLocalSkills({ home })
    assert.deepEqual(items.map(item => item.path), ['~/.agents/skills/valid/SKILL.md'])
    assert.equal(items[0].aliases, undefined)
    await assert.rejects(readLocalSkillFile(root, other), { message: 'unavailable' })
    await assert.rejects(readLocalSkillFile(root, join(root, 'bad-link', 'SKILL.md')), { message: 'unavailable' })
  })

test('scans are bounded and cancellation propagates without emitting partial results', async () => {
  const home = tempDirectory('bounded-')
  assert.deepEqual(await scanLocalSkills({ home }), { items: [], truncated: false })
  for (let i = 0; i < 202; i++) write(home, '.agents/skills/item-' + i, skill('item-' + i))
  const { items, truncated } = await scanLocalSkills({ home })
  assert.equal(items.length, 200)
  assert.equal(truncated, true)
  const controller = new AbortController()
  const pending = scanLocalSkills({ home, signal: controller.signal })
  controller.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  await assert.rejects(scanLocalSkills({ home, signal: controller.signal }), { name: 'AbortError' })
})

test('a manually chosen directory keeps its own path, reflects edits and reads resources on demand', async () => {
  const parent = tempDirectory('linked-')
  const file = write(parent, 'chosen', skill('review'))
  const other = write(parent, 'copy', skill('review'))
  const folder = dirname(file)
  const chosen = await pickSkillDirectory(folder)
  const link = chosen.link!
  assert.deepEqual(link, { root: folder, file })
  assert.equal(chosen.resources, false)
  assert.equal(chosen.id, (await pickSkillDirectory(folder)).id)
  assert.notEqual(chosen.id, (await pickSkillDirectory(dirname(other))).id)
  assert.ok(!JSON.stringify(chosen).includes(parent))
  assert.deepEqual(readLinkedSkill(link), { ...parseLocalSkill(skill('review')), directory: folder })
  assert.deepEqual(listLinkedResources(link), [])
  mkdirSync(join(folder, 'references', 'deep'), { recursive: true })
  writeFileSync(join(folder, 'tool.py'), 'raise Exception("never run this")')
  const path = 'references/deep/guide.md'
  const resource = join(folder, path)
  writeFileSync(resource, 'hello')
  assert.deepEqual(listLinkedResources(link), [path, 'tool.py'])
  assert.deepEqual(readLinkedResource(link, path), { path, content: 'hello' })
  writeFileSync(resource, 'Change. password: replace-me')
  assert.deepEqual(readLinkedResource(link, path), { path, content: 'Change. password: [REDACTED]' })
  const before = await pickSkillDirectory(folder)
  writeFileSync(file, skill('review', 'Other summary', 'Changed body'))
  assert.notEqual(before.id, (await pickSkillDirectory(folder)).id)
  assert.equal(readLinkedSkill(link).body, 'Changed body')
  unlinkSync(file)
  assert.throws(() => readLinkedSkill(link), /unavailable/)
  assert.throws(() => readLinkedResource(link, path), /unavailable/)
  await assert.rejects(pickSkillDirectory(folder), /unavailable/)
  await assert.rejects(pickSkillDirectory('relative'), /unavailable/)
})

test('the picker and displayed file location resolve aliases of a parent directory', { skip: process.platform === 'win32' }, async () => {
  const root = tempDirectory('linked-parent-')
  const file = write(root, 'notes', skill('notes'))
  const parent = join(tempDirectory('alias-'), 'home')
  symlinkSync(root, parent)
  const { link } = await pickSkillDirectory(join(parent, 'notes'))
  assert.equal(link?.file, file)
  unlinkSync(file)
  assert.equal(linkedSkillLabel(link!, parent), 'notes/SKILL.md')
})

test('resource reads mask before paging, preserve Unicode and reject binary and oversized files', async () => {
  const file = write(tempDirectory('paged-'), 'review', skill('review'))
  const folder = dirname(file)
  const { link } = await pickSkillDirectory(folder)
  const path = 'steps.txt'
  const read = (offset?: number) => readLinkedResource(link!, path, offset)
  const head = 'x'.repeat(7999)
  writeFileSync(join(folder, path), head + '🐈 next')
  assert.deepEqual(read(), { path, content: head, nextOffset: 7999 })
  assert.deepEqual(read(7999), { path, content: '🐈 next' })
  for (const offset of [-1, 0.1, 8000, 9999, NaN]) assert.throws(() => read(offset), /invalid_input/)
  writeFileSync(join(folder, path), 'x'.repeat(7985) + ' password=do-not-show')
  const first = read()
  assert.equal(first.content + read(first.nextOffset).content, 'x'.repeat(7985) + ' password=[REDACTED]')
  for (const bad of [Buffer.alloc(1024 * 1024 + 1, 65), Buffer.from([0xff]), Buffer.from('a\0b')]) {
    writeFileSync(join(folder, path), bad)
    assert.throws(() => read(), /unavailable/)
  }
})

test('resource listings and lookups reject unsafe names, redirected paths, hard links and source replacement',
  { skip: process.platform === 'win32' }, async () => {
    const parent = tempDirectory('restricted-')
    const file = write(parent, 'review', skill('review'))
    const folder = dirname(file)
    const outside = write(parent, 'outside', skill('private'))
    const { link } = await pickSkillDirectory(folder)
    const paths = ['.env', '.git/config', 'credentials.json', 'id_rsa', 'test.key', 'node_modules/dep',
      '__pycache__/cache', 'file.pyc', 'secrets/key', 'test.pem', 'weird\\name', 'NUL']
    for (const path of paths) {
      mkdirSync(dirname(join(folder, path)), { recursive: true })
      writeFileSync(join(folder, path), 'private')
    }
    symlinkSync(dirname(outside), join(folder, 'redirect'))
    symlinkSync(outside, join(folder, 'soft.txt'))
    linkSync(outside, join(folder, 'hard.txt'))
    assert.deepEqual(listLinkedResources(link!), [])
    for (const path of [...paths, 'redirect/SKILL.md', 'soft.txt', 'hard.txt', '../outside/SKILL.md', 'a/../SKILL.md',
      'SKILL.md', 'skILL.md', 'a//c', '', '/etc/passwd', 'C:/path', 'a\0b'])
      assert.throws(() => readLinkedResource(link!, path), /unavailable/)
    assert.throws(() => readLinkedSkill({ root: file, file }), /unavailable/)
    assert.throws(() => readLinkedSkill({ root: dirname(outside), file }), /unavailable/)
    renameSync(folder, join(parent, 'moved'))
    symlinkSync(join(parent, 'moved'), folder)
    assert.throws(() => readLinkedSkill(link!), /unavailable/)
    await assert.rejects(pickSkillDirectory(folder), /unavailable/)
    unlinkSync(folder)
    renameSync(join(parent, 'moved'), folder)
    unlinkSync(file)
    symlinkSync(outside, file)
    assert.throws(() => readLinkedSkill(link!), /unavailable/)
    await assert.rejects(pickSkillDirectory(folder), /unavailable/)
  })

test('resources beyond the bounded list remain available by safe relative name', async () => {
  const folder = dirname(write(tempDirectory('many-'), 'large', skill('large')))
  const paths = Array.from({ length: 129 }, (_, i) => i + '.txt')
  for (const path of paths) writeFileSync(join(folder, path), path)
  const { link } = await pickSkillDirectory(folder)
  const resources = listLinkedResources(link!)
  assert.equal(resources.length, 128)
  const omitted = paths.find(path => !resources.includes(path))!
  assert.equal(readLinkedResource(link!, omitted).content, omitted)
})
