import assert from 'node:assert/strict'
import { test } from 'node:test'
import { bondToolPrefix } from '../src/bond-tool-prefix.ts'
import type { Agent } from '../src/host.ts'
import { measure } from '../src/usage-metrics.ts'

const allowed = new Set(['bond_task', 'bond_connector', 'web_search'])

function fixture() {
  const visible = new Set(['bash', 'bond_task', 'web_search'])
  const masks = new Set<string[]>()
  const changes: string[][] = []
  const names = () => [...visible].filter(name => ![...masks].some(mask => mask.includes(name))).sort()
  const tools = {
    getAll: (owner: Agent) => {
      assert.equal(owner, agent)
      return names().map(name => ({ name }))
    },
    restrict: ({ deny }: { deny: string[] }) => {
      assert.ok(!deny.includes('run_code'))
      masks.add(deny)
      changes.push(names())
      return () => {
        assert.equal(masks.delete(deny), true)
        changes.push(names())
      }
    },
  }
  const agent: Agent = {
    id: 'bond', ctx: { tools },
    session: { id: 'bond', inheritedEventCount: 0, header: { createdAt: 1 }, snapshotEvents: () => [] },
  }
  return { agent, visible, masks, names, changes }
}

test('the first tool capture and later steps share a prefix, while real grant changes remain visible', () => {
  const { agent, visible, names, changes } = fixture()
  const prefix = bondToolPrefix(allowed)
  const request = () => {
    prefix.prepare(agent)
    return {
      provider: 'offline', model: 'scripted', tools: agent.ctx!.tools!.getAll!(agent),
      messages: [{ role: 'user', content: [{ type: 'text', text: 'long history '.repeat(1_000) }] }],
    }
  }
  const first = measure(request(), undefined, 1)
  assert.deepEqual(names(), ['bond_task', 'web_search'])
  const next = request()
  next.messages.push({ role: 'assistant', content: [{ type: 'text', text: 'next step' }] })
  assert.equal(measure(next, first.current, 2).change, 'append')
  visible.add('bond_connector')
  assert.equal(measure(request(), first.current, 3).change, 'tools')
  visible.delete('web_search')
  assert.deepEqual(request().tools.map(t => t.name), ['bond_connector', 'bond_task'])
  assert.equal(changes.length, 1)
})

test('late plugins are masked without briefly unmasking previous tools or leaking restrictions across restores', () => {
  const first = fixture()
  const restored = fixture()
  const prefix = bondToolPrefix(allowed)
  prefix.prepare(first.agent)
  first.visible.add('read_file')
  prefix.prepare(first.agent)
  prefix.prepare(first.agent)
  assert.deepEqual(first.changes, Array(3).fill(['bond_task', 'web_search']))
  assert.equal(first.masks.size, 1)
  assert.ok(restored.names().includes('bash'))
  prefix.prepare(restored.agent)
  prefix.release(first.agent)
  assert.deepEqual(first.names(), ['bash', 'bond_task', 'read_file', 'web_search'])
  assert.deepEqual(restored.names(), ['bond_task', 'web_search'])
  prefix.close()
  prefix.release(restored.agent)
  assert.equal(restored.masks.size, 0)
})

test('a failed refresh leaves the prior scoped filter in place until the next successful capture', () => {
  const { agent, visible, names } = fixture()
  const prefix = bondToolPrefix(allowed)
  prefix.prepare(agent)
  visible.add('read_file')
  const tools = agent.ctx!.tools!
  const restrict = tools.restrict
  tools.restrict = () => { throw Error('unavailable') }
  assert.throws(() => prefix.prepare(agent), /unavailable/)
  assert.ok(!names().includes('bash'))
  tools.restrict = restrict
  prefix.prepare(agent)
  assert.deepEqual(names(), ['bond_task', 'web_search'])
})
