// Deploy the two allowlisted release archives. No working tree, local .env
// or desktop data is copied to a server. The token stays there unless imported.
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { relayURL } from '../dist/host.mjs'

const usage = 'node deploy.mjs --check|--deploy|--verify RELAY_SSH RELAY_HOST [WEB_SSH WEB_HOST]\n' +
  'node deploy.mjs --import RELAY_SSH RELAY_HOST'

function target(role, ssh, address) {
  // Only an SSH config alias / user@host and a bare public hostname or IPv4.
  if (!/^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*@)?[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(ssh))
    throw Error('Use an SSH alias or user@host, without options.')
  const host = address.toLowerCase()
  try {
    relayURL('wss://' + host + '/v1/link')
    if (!/^[a-z0-9.-]+$/.test(host) || /(?:^|\.)(?:example\.(?:com|org|net)|example|localhost|invalid|local|test)$/.test(host))
      throw Error()
  } catch { throw Error('Use a public DNS name or public IPv4 address you control.') }
  return { role, ssh, host, dir: role === 'relay' ? 'relay' : 'phone' }
}

function remote(site, command, input) {
  // Never log a process error object. It may carry private stdin or stdout.
  return execFileSync('ssh', ['-T', '-oBatchMode=yes', '-oStrictHostKeyChecking=yes', '-oConnectTimeout=12',
    site.ssh, 'set -eu; umask 077; cd "$HOME"; ' + command],
  { input, stdio: ['pipe', 'pipe', 'pipe'], timeout: input ? 600000 : 30000 })
}

function preflight(site) {
  const path = 'cobot-' + site.role
  const archive = readFileSync(new URL('../dist/' + site.role + '.tgz', import.meta.url))
  try {
    remote(site, `
      [ "$(uname -s)" = Linux ] && command -v tar >/dev/null || exit 10
      ` + (site.role === 'relay' ? 'command -v openssl >/dev/null || exit 10' : '') + `
      docker info >/dev/null && docker compose version >/dev/null || exit 11
      [ ! -e ${path} ] && [ ! -L ${path} ] || exit 12
      projects=$(docker compose ls --all --quiet)
      volumes=$(docker volume ls -q --filter label=com.docker.compose.project=${site.dir})
      [ -z "$volumes" ] && ! printf '%s\n' "$projects" | grep -Fxq ${site.dir} || exit 12
      if command -v ss >/dev/null; then
        ports=$(ss -H -ltn '( sport = :80 or sport = :443 )')
        [ -z "$ports" ] || exit 13
      fi`)
  } catch (e) {
    const issue = { 10: 'check Linux, tar and OpenSSL', 11: 'check Docker and Compose access',
      12: 'deployment directory, Compose project or volumes already exist', 13: 'TCP port 80 or 443 is occupied',
      255: 'check SSH access and the trusted host key' }[e.status]
    throw Error(site.role + ' preflight failed: ' + (issue || 'check SSH and Docker Compose'))
  }
  console.log(site.role + ' ready: ' + site.ssh + ':~/' + path + '/' + site.dir + ' -> ' + site.host)
  return archive
}

function install(site, archive, peer) {
  const path = 'cobot-' + site.role
  console.log('Installing ' + site.role + ' on ' + site.ssh)
  try {
    remote(site, `
      mkdir ${path}
      cd ${path}
      tar -xzf -
      cd ${site.dir}
      sh setup.sh ${site.host} ${peer?.host ?? ''}
      docker compose config --quiet
      docker compose up -d ${site.role === 'relay' ? '--build ' : ''}--wait`, archive)
  } catch {
    throw Error('Check ' + site.ssh + ':~/' + path + '/' + site.dir +
      ' and docker compose ps. Deployment may be partial. Do not overwrite existing files.')
  }
}

async function ping(url) {
  // A newly started Caddy instance may still be obtaining its certificate.
  for (let attempt = 1; attempt <= 12; attempt++) {
    try {
      return await fetch(url, { redirect: 'error', signal: AbortSignal.timeout(5000) })
    } catch {
      if (attempt === 12) throw Error('Cannot reach ' + url + ' with verified HTTPS.')
      await delay(2500)
    }
  }
}

async function verify(relay, web, url) {
  if (process.env.NODE_TLS_REJECT_UNAUTHORIZED === '0') throw Error('TLS verification must be enabled.')
  const base = 'https://' + relay.host
  const health = await ping(base + '/healthz')
  if (!health.ok || (await health.text()).trim() !== 'ok') throw Error('Unexpected relay health response.')
  for (const path of ['/', '/app.js'])
    if ((await ping(base + path)).status !== 404) throw Error('Relay must not serve the web client.')
  await new Promise((resolve, reject) => {
    const socket = new WebSocket(url)
    const timer = setTimeout(() => { socket.close(); reject(Error('WSS handshake timed out.')) }, 10000)
    socket.onopen = () => { clearTimeout(timer); socket.close(); resolve() }
    socket.onerror = () => { clearTimeout(timer); reject(Error('WSS handshake failed.')) }
  })
  console.log('Verified relay HTTPS and WSS: ' + url)
  if (web) {
    const page = 'https://' + web.host + '/'
    const response = await ping(page)
    if (!response.ok || !(await response.text()).includes('name="cobot-relay" content="' + url + '"'))
      throw Error('Check the relay address in the trusted web page.')
    console.log('Verified phone page: ' + page)
  }
}

function importProfile(relay, url) {
  if (process.platform === 'win32') throw Error('Use manual desktop configuration on Windows.')
  let token
  try {
    token = remote(relay, `
      cd cobot-relay/relay
      sh token.sh status >/dev/null
      grep -Fxq 'COBOT_DOMAIN=${relay.host}' .env
      sed -n 's/^COBOT_RELAY_TOKEN=//p' .env`)
    const configure = fileURLToPath(new URL('../dist/configure.mjs', import.meta.url))
    execFileSync(process.execPath, [configure, url], { input: token, stdio: ['pipe', 'inherit', 'inherit'] })
  } catch {
    throw Error('Could not import the matching relay. Check SSH, the domain and the desktop profile.')
  } finally { token?.fill(0) }
}

async function main([action, ...args]) {
  if (!['--check', '--deploy', '--verify', '--import'].includes(action) ||
      (args.length !== 2 && (action === '--import' || args.length !== 4))) throw Error(usage)
  const relay = target('relay', args[0], args[1])
  const web = args.length === 4 && target('web', args[2], args[3])
  const url = 'wss://' + relay.host + '/v1/link'
  if (web && (relay.host === web.host || relay.ssh.split('@').pop().toLowerCase() === web.ssh.split('@').pop().toLowerCase()))
    throw Error('Use an independent, trusted web host.')
  if (action === '--import') return importProfile(relay, url)
  if (action === '--verify') return verify(relay, web, url)
  const bundle = preflight(relay)
  const page = web && preflight(web)
  if (action === '--check') return
  install(relay, bundle, web)
  if (web) install(web, page, relay)
  await verify(relay, web, url)
}

main(process.argv.slice(2)).catch(error => {
  console.error(error.message)
  process.exitCode = 1
})
