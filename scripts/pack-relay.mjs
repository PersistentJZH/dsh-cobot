// Build disjoint deployments. The relay has no website and the trusted web
// host never needs the relay executable or the desktop registration token.
// Never recursively include a working deployment, its .env or Caddy storage.
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const root = fileURLToPath(new URL('../', import.meta.url))
const skill = process.argv[2] === '--skill'
const output = skill ? join(root, 'skills/cobot-relay-deploy/dist') : process.argv[2] || root
const temp = mkdtempSync(join(tmpdir(), 'cobot-relay-'))
const version = JSON.parse(readFileSync(join(root, 'relay/package.json'), 'utf8')).version
function include(bundle, src, name) {
  const path = join(temp, bundle, name)
  mkdirSync(dirname(path), { recursive: true })
  copyFileSync(join(root, src), path)
}
try {
  if (skill) {
    // Keep the bundled skill usable without a source checkout or npm on the desktop.
    mkdirSync(output, { recursive: true })
    await build({
      absWorkingDir: root, platform: 'node', target: 'node22', format: 'esm', bundle: true,
      entryPoints: { configure: 'scripts/configure-mobile-relay.mjs', host: 'src/mobile/protocol/link.ts' },
      outdir: output, outExtension: { '.js': '.mjs' },
    })
  }
  for (const bundle of ['relay', 'phone']) {
    for (const name of ['LICENSE', 'NOTICE.md']) include(bundle, name, name)
    for (const file of ['README.md', 'setup.sh', 'tls/ip.caddy', 'tls/domain.caddy', 'tls/internal.caddy'])
      include(bundle, 'relay/' + file, file)
  }
  for (const file of ['test-internal.sh', 'token.sh', '.dockerignore', '.gitignore', '.env.example',
    'Caddyfile', 'compose.yaml', 'compose.internal.yaml',
    'Dockerfile', 'main.js', 'server.js', 'package.json', 'package-lock.json', 'test/relay.test.js'])
    include('relay', 'relay/' + file, file)
  for (const file of ['Caddyfile', 'compose.yaml']) include('phone', 'relay/pwa/' + file, file)
  for (const file of ['app.css', 'app.js', 'icon.png', 'manifest.webmanifest'])
    include('phone', 'dist/relay-web/' + file, 'web/' + file)
  include('phone', 'dist/relay-web/index.html', 'index.template.html')
  include('phone', 'dist/mobile/web-licenses.txt', 'licenses/web.txt')
  for (const name of ['ws', 'forge', 'nacl']) include('relay', 'dist/mobile/' + name + '/LICENSE', 'licenses/' + name + '.txt')
  await build({
    absWorkingDir: root, entryPoints: ['scripts/verify-mobile-relay.ts'], platform: 'node',
    bundle: true, format: 'esm', target: 'node22', outfile: join(temp, 'relay', 'verify.mjs'),
    banner: { js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url)" },
  })
  for (const [bundle, name] of [['relay', 'relay'], ['phone', 'web']]) {
    const archive = join(output, skill ? name + '.tgz' : 'cobot-' + name + '-' + version + '.tgz')
    execFileSync('tar', ['-czf', archive, '-C', temp, bundle], { env: { ...process.env, COPYFILE_DISABLE: '1' } })
    console.log(archive)
  }
} finally {
  rmSync(temp, { recursive: true, force: true })
}
