// Provision or rotate a deployment token via stdin, never a command-line
// argument. Updating/removing a profile requires the already bound WSS URL.
import { createHash, randomUUID } from 'node:crypto'
import { realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { readRelayProfile, relayCredentials, relayProfilePath } from '../src/mobile/access/relay-profile.ts'
import { relayURL } from '../src/mobile/protocol/link.ts'

function status({ url, token }) {
  const id = createHash('sha256').update(token).digest('hex').slice(0, 12)
  console.log('Desktop relay  ' + url + '\nConfigured token ID  ' + id)
}

async function main() {
  const args = process.argv.slice(2)
  const action = args[0]?.startsWith('--') ? args.shift() : '--add'
  if (!['--add', '--status', '--rotate', '--remove'].includes(action) ||
    args.length !== (action === '--status' ? 0 : 1)) throw Error()
  const home = process.env.DSH_HOME || join(homedir(), '.dsh')
  if (!isAbsolute(home)) throw Error()
  const base = join(realpathSync(join(home, 'profiles', 'desktop')), 'cobot')
  const path = relayProfilePath(base)
  const prior = readRelayProfile(base)
  if (action === '--status') {
    if (prior) status(prior)
    else console.log('No valid desktop relay configuration.')
    return
  }
  const url = relayURL(args[0])
  if (action !== '--add' && prior?.url !== url) throw Error()
  if (action === '--remove') {
    rmSync(path)
    console.log('Removed the saved desktop relay. Close any active connection in Mobile access.')
    return
  }
  if (process.stdin.isTTY) throw Error()
  let input = ''
  for await (const chunk of process.stdin) {
    input += chunk
    if (input.length > 66) throw Error()
  }
  const next = relayCredentials(url, input.replace(/\r?\n$/, ''))
  const save = dest => writeFileSync(dest, JSON.stringify(next) + '\n', { flag: 'wx', mode: 0o600, flush: true })
  if (action === '--rotate') {
    const tmp = path + '.' + randomUUID()
    try {
      save(tmp)
      const current = readRelayProfile(base)
      if (current?.url !== url || current.token !== prior.token) throw Error()
      renameSync(tmp, path)
    } finally {
      rmSync(tmp, { force: true })
    }
  } else save(path)
  status(next)
  console.log('Confirm in Mobile access to connect.')
}

main().catch(error => {
  console.error(error?.code === 'EEXIST' ? 'Existing desktop relay configuration left untouched.' :
    'Check the bound WSS URL, deployment token on stdin and private desktop profile (macOS or Linux).')
  process.exitCode = 1
})
