// Exit after a real file replacement, bypassing catch/finally and SQLite COMMIT.
import fs from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { basename } from 'node:path'
import { Files } from '../src/files.ts'
import { State } from '../src/state.ts'

const [profile, scope, stage, snapshot] = process.argv.slice(2)
const files = new Files(new State(profile))
const rename = fs.renameSync
fs.renameSync = (from, to) => {
  rename(from, to)
  if (basename(to) === stage) process.exit(79)
}
syncBuiltinESMExports()
if (snapshot) files.restore(scope, snapshot)
else {
  const view = files.view(scope)
  const decisions = view.entries.filter(e => e.kind === 'candidate').map(e => [e.path, 'restricted'])
  files.publish(view, 'restricted', { decisions })
}
