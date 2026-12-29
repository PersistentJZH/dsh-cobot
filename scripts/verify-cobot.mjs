// Build first. A real Web host supplies schedules, agents, goals and storage.
// Only the provider is scripted. No browser or configured DSH profile is used.
import { execFileSync, spawn } from 'node:child_process'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

if (!existsSync(new URL('../dist/cobot.js', import.meta.url))) throw Error('Run npm run build first.')
const cli =
  process.env.DSH_CLI ??
  join(process.env.DSH_APP ?? '/Applications/DeepSeek Harness.app', 'Contents/Resources/runtime/cli/bin/dsh')
const fixture = fileURLToPath(new URL('../test/cobot-host-fixture.cjs', import.meta.url))
const policies = ['default', 'conservative', 'balanced', 'early']
// A fresh host per arm ensures no preset, checkpoint or usage survives a switch.
if (process.argv.includes('--compression')) {
  for (const mode of policies)
    execFileSync(process.execPath, [fileURLToPath(import.meta.url), '--compression=' + mode], { stdio: 'inherit' })
  process.exit(0)
}
const compression = process.argv.find(arg => arg.startsWith('--compression='))?.slice('--compression='.length)
if (compression !== undefined && !policies.includes(compression)) throw Error('Unknown compression policy')
const context = !!compression || process.argv.includes('--context')
const followup = process.argv.includes('--followup')
const connectors = followup || process.argv.includes('--connectors')
const worktrees = process.argv.includes('--worktrees')
const mobileSessions = process.argv.includes('--mobile-sessions')
const crewTools = process.argv.includes('--crew-tools')
const ptc = process.argv.includes('--ptc')
const socket = createServer().listen(0, '127.0.0.1')
await once(socket, 'listening')
const port = String(socket.address().port)
socket.close()
await once(socket, 'close')

const dir = realpathSync(mkdtempSync(join(tmpdir(), 'cobot-host-')))
const home = join(dir, 'home'),
  dsh = join(home, 'dsh'),
  marker = join(dir, 'result')
let host
try {
  for (const path of [dsh, join(dir, 'a'), join(dir, 'b')]) mkdirSync(path, { recursive: true })
  if (connectors) {
    writeFileSync(join(dir, 'lark-cli'), `#!/usr/bin/env node
const args = process.argv.slice(2)
if (args[0] === 'auth') console.log('{"appId":"fixture","identities":{"user":{"available":true,"verified":true,"openId":"ou_1"}}}')
else if (args[0] === 'im') {
  const fs = require('node:fs')
  const seen = __filename + '.mention'
  const items = []
  if (args.includes('--start') && !fs.existsSync(seen)) {
    items.push({ message_id: 'om_export_review', text: 'Please review https://github.com/fixture/cobot/pull/27' })
    fs.writeFileSync(seen, '')
  }
  console.log(JSON.stringify({ name: 'FEISHU-CANARY', items, args }))
}
else process.exit(1)
`, { mode: 0o700 })
    writeFileSync(join(dir, 'gh'), `#!/usr/bin/env node
const args = process.argv.slice(2)
if (args[0] === 'api' && args[1] === 'user') console.log(101)
else if (args[0] === 'api' && args[1].startsWith('repos/fixture/cobot/pulls/6/files?'))
  console.log(JSON.stringify([{ name: 'GH-PATCH', args }]))
else if (args[0] === 'search') {
  const pr = args[1] === 'prs'
  console.log(JSON.stringify([{ name: 'GH-CANARY', number: pr ? 27 : 28, title: 'Feedback on export', state: 'OPEN',
    repository: { nameWithOwner: 'fixture/cobot' }, url: 'https://github.com/fixture/cobot/' + (pr ? 'pull/27' : 'issues/28'), args }]))
}
else if (args[0] === 'api' && args[1] === 'repos/fixture/cobot/actions/workflows/deploy.yml/dispatches') {
  require('node:fs').appendFileSync(__filename + '.writes', JSON.stringify(args) + '\\n')
  console.log(JSON.stringify({ workflow_run_id: 731 }))
} else if (args[0] === 'run' && args[1] === 'view' && args[2] === '731' && args[4] === 'fixture/cobot')
  console.log(JSON.stringify({ databaseId: 731, status: 'completed', conclusion: 'success' }))
else if (args[0] === 'issue' && args[1] === 'close')
  require('node:fs').appendFileSync(__filename + '.writes', JSON.stringify(args) + '\\n')
else process.exit(1)
`, { mode: 0o700 })
  }
  writeFileSync(
    join(dsh, 'cordis.patch.yml'),
    JSON.stringify([
      { id: 'agent-default-model', config: { provider: 'cobot-offline', model: 'scripted' } },
      { id: 'session-persistence-jsonl', config: { root: join(dir, 'sessions'), compression: 'none' } },
      { id: 'session-log-deepseek', config: { enabled: false } },
      { id: 'llm-deepseek', disabled: true },
      ...(compression ? [{ id: 'llm-deepseek-account', disabled: true }] : []),
      ...(ptc
        ? [
            { id: 'tool-registry-native', disabled: true },
            { id: 'tool-registry-ptc', disabled: false },
          ]
        : []),
      { insert: [
        ...(worktrees ? [{ id: 'worktree', name: '@deepseek-ai/dsh-experimental-worktree' }] : []),
        { id: 'cobot-host-fixture', name: fixture, config: { dir, marker, ptc, context, compression, connectors, worktrees, followup, mobileSessions, crewTools } },
      ] },
    ])
  )
  const env = {
    HOME: home,
    DSH_HOME: dsh,
    DSH_AGENTS_HOME: join(dir, 'agents'),
    TMPDIR: dir,
    SHELL: '/bin/sh',
    PATH: [...(connectors ? [dir] : []), dirname(process.execPath), dirname(cli), '/usr/bin', '/bin', '/usr/sbin', '/sbin'].join(':'),
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    XDG_CONFIG_HOME: join(home, 'config'),
    XDG_DATA_HOME: join(home, 'data'),
    DSH_TELEMETRY_DISABLED: '1',
    DSH_TELEMETRY_MODE: 'DISABLED',
  }
  host = spawn(cli, ['--profile', 'web', '--no-open', '--port', port], {
    env,
    cwd: dir,
    stdio: ['ignore', 'ignore', 'pipe'],
  })
  let diagnostic = ''
  host.stderr.on('data', (b) => (diagnostic = (diagnostic + b).slice(-2000)))
  host.on('error', (e) => (diagnostic = String(e)))
  for (let i = 0; i < (worktrees ? 1000 : 450) && !existsSync(marker) && host.exitCode === null && host.pid; i++) await delay(100)
  if (!existsSync(marker)) throw Error('DSH host failed or timed out. ' + diagnostic.replace(/token=[^\s]+/g, ''))
  const result = readFileSync(marker, 'utf8')
  if (result !== 'ok') throw Error(result)
  console.log(
    crewTools ? '✓ Parallel private and group DSH sessions in one checkout, native reads and writes, isolation and permission changes' :
    mobileSessions ? '✓ Phone resumes live and cold DSH workspace conversations with the original agent and history' :
    followup ? '✓ CoBot routine checks, stable tool prefix, full evidence and foreground recovery. Estimated input ' +
      readFileSync(marker + '.estimates', 'utf8') :
    worktrees ? '✓ DSH Team board, managed branches, worktrees, isolated writes, follow-up, review, integration, local merge, snapshot, cleanup and revocation' :
    connectors ? '✓ Automatic discovery, passive task proposals, query checkpoints, chat, confirmed writes, exact workflow receipts and revocation' :
    compression ? '✓ CoBot ' + compression + ' pressure, retained history, evidence lookup and overflow recovery' :
    context ? '✓ CoBot long session with real DSH compaction, erasure in both orders and tool reference recovery' : ptc
      ? '✓ CoBot native tools work in a PTC deployment with run_code unavailable'
      : '✓ DSH Goal extension and task budget, forgotten evidence, scoped merged reminders and revocation'
  )
} finally {
  if (host?.pid && host.exitCode === null) {
    const done = once(host, 'exit')
    host.kill('SIGTERM')
    const force = setTimeout(() => host.kill('SIGKILL'), 3000)
    await done
    clearTimeout(force)
  }
  rmSync(dir, { recursive: true, force: true })
}
