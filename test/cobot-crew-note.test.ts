import { strict as assert } from 'node:assert'
import { test, type TestContext } from 'node:test'
import { CrewStore } from '../src/cobot-crew-store.ts'
import { crewTools } from '../src/cobot-crew-tools.ts'
import type { ProjectMemory } from '../src/service.ts'
import { State } from '../src/state.ts'
import { tempDirectory } from './temp-directory.ts'

function fixture(t: TestContext, initial: string) {
  const state = new State(tempDirectory('crew-note-'))
  t.after(() => state.close())
  const store = new CrewStore(state)
  const bot = store.saveBot({ name: 'Editor' })
  const note = () => store.note(bot.id)
  const edit = (text: string) => store.saveNote(bot.id, text, note().version)
  edit(initial)
  let mutations = 0
  const memory = { state, ctx: { get() {} } } as unknown as ProjectMemory
  const tool = (text: string, room = bot.id, direct = true) => crewTools(memory, store, {
    bot, room, direct, request: { text }, validate() {}, onMutation() { mutations++ },
    access: { enabled: () => [], origins: () => [] }, projects: { workspaces: () => [] },
  } as any).tools.memory_note
  return { tool, edit, text: () => note().text, mutations: () => mutations }
}

test('a private note keeps whole owner quotes across multiple writes in one turn', async t => {
  const f = fixture(t, '周报只写三行')
  const note = f.tool('记住：只写三行；格式如下：\n先结论\n再风险')
  for (const text of ['只写三行', '先结论\n再风险', '只写三行', '先结论\n再风险'])
    assert.deepEqual(await note.run({ text }), { saved: true })
  assert.equal(f.text(), '周报只写三行\n只写三行\n先结论\n再风险')
  assert.equal(f.mutations(), 2)
})

test('correction replaces exactly one complete note line and preserves unrelated text', async t => {
  const f = fixture(t, '周报用中文\n  用中文\n用中文\n\n先结论')
  const note = f.tool('更正为用英文，记住。')
  assert.deepEqual(await note.run({ text: '用英文', replace: '中文' }), { error: 'conflict' })
  assert.deepEqual(await note.run({ text: '英文回复', replace: '用中文' }), { error: 'owner_quote_required' })
  assert.deepEqual(await note.run({ text: '用英文', replace: '  用中文' }), { saved: true })
  assert.equal(f.text(), '周报用中文\n用英文\n用中文\n\n先结论')
  assert.equal(f.mutations(), 1)
  assert.equal(f.tool('记住', 'group'), undefined)
  assert.equal(f.tool('记住', undefined, false), undefined)
})

test('ambiguous replacements, stale writes and stale duplicate acknowledgements fail closed', async t => {
  const f = fixture(t, '中文\n中文')
  const note = f.tool('记住英文和短句')
  assert.deepEqual(await note.run({ text: '英文', replace: '中文' }), { error: 'conflict' })
  assert.deepEqual(await note.run({ text: '英文' }), { saved: true })
  f.edit('手动编辑')
  for (const text of ['英文', '短句'])
    assert.deepEqual(await note.run({ text }), { error: 'conflict' })
  assert.equal(f.text(), '手动编辑')
  assert.equal(f.mutations(), 1)
})
