import assert from 'node:assert/strict'
import { test } from 'node:test'
import manifest from '../package.json' with { type: 'json' }
import lock from '../package-lock.json' with { type: 'json' }

test('DSH release candidates are declared consistently for the host and its peers', () => {
  const range = manifest.engines.dsh
  const versions = range.split('||').map(value => value.trim())
  for (const version of ['0.4.0-rc.1', '0.4.0-rc.2'])
    assert.ok(versions.includes(version), `Missing DSH ${version} in engines.dsh`)

  const root = lock.packages['']
  assert.equal(root.engines.dsh, range, 'package-lock.json engines.dsh')
  for (const peer of ['@deepseek-ai/dsh-llm', '@deepseek-ai/dsh-session-store']) {
    assert.equal(manifest.peerDependencies[peer], range, `package.json ${peer}`)
    assert.equal(root.peerDependencies[peer], range, `package-lock.json ${peer}`)
  }
})
