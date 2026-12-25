import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { registerAvatarSkill } from '../src/avatar-skill.ts'

test('The optional DSH skills provider advertises and loads the bundled creator with its scripts', async () => {
  let provider: any
  registerAvatarSkill({
    inject(services, mount) {
      assert.deepEqual(services, ['skills'])
      mount({ skills: { registerProvider: (create: () => unknown) => { provider = create() } } })
    },
  })
  const candidates = await provider.list()
  assert.equal(candidates.length, 1)
  const [candidate] = candidates
  assert.equal(candidate.provider, provider.name)
  assert.equal(candidate.source, 'bundled')
  assert.equal(candidate.name, 'cobot-avatar-creator')
  assert.equal(candidate.rank, 600)
  assert.deepEqual(candidate.invocation, { modelInvocable: true, userInvocable: true })
  const skill = await provider.get(candidate)
  const dir = fileURLToPath(new URL('../skills/cobot-avatar-creator/', import.meta.url))
  assert.equal(skill.resourceBase.kind, 'directory')
  assert.equal(join(skill.resourceBase.path, 'SKILL.md'), join(dir, 'SKILL.md'))
  const source = readFileSync(join(dir, 'SKILL.md'), 'utf8')
  assert.ok(source.includes('description: ' + candidate.description))
  assert.equal(skill.content, source.split(/\r?\n---\r?\n/u)[1].trim())
  for (const script of ['create.mjs', 'preview.mjs', 'pack.mjs', 'catalog.mjs', 'animate.mjs']) {
    assert.ok(skill.content.includes('scripts/' + script))
    assert.ok(readFileSync(join(skill.resourceBase.path, 'scripts', script)).length)
  }
})
