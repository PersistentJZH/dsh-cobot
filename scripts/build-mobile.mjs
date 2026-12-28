// The HTTP allowlist is deliberately smaller than the plugin bundle.
import { copyFileSync, cpSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

const output = new URL('../dist/mobile-web/', import.meta.url)
const clients = { 'mobile-web': 'index.jsx', 'relay-web': 'Relay.jsx' }
for (const name of Object.keys(clients)) {
  const dest = new URL('../' + name + '/', output)
  rmSync(dest, { recursive: true, force: true })
  mkdirSync(dest, { recursive: true })
  for (const file of ['index.html', 'app.css', 'manifest.webmanifest'])
    copyFileSync(new URL('../mobile-web/' + file, import.meta.url), new URL(file, dest))
  copyFileSync(new URL('../mobile/assets/icon.png', import.meta.url), new URL('icon.png', dest))
}

// Each independent entry uses the same live screens, without shipping the
// Expo runtime, camera, or sample data. Resolve dependencies from root even when
// the optional Expo workspace has its own dependencies installed.
const root = fileURLToPath(new URL('../', import.meta.url))
const { metafile } = await build({
  absWorkingDir: root, outdir: 'dist',
  entryPoints: Object.entries(clients).map(([dir, file]) => ({ in: 'mobile-web/' + file, out: dir + '/app' })),
  loader: { '.webp': 'dataurl' },
  bundle: true, platform: 'browser', format: 'iife', target: ['safari15.4', 'chrome100'],
  minify: true, metafile: true, charset: 'utf8',
  // React Native Web's animation driver cancels pending frames through global.
  define: { 'process.env.NODE_ENV': '"production"', __DEV__: 'false', global: 'globalThis' },
  alias: {
    react: resolve(root, 'node_modules/react'), 'react-dom': resolve(root, 'node_modules/react-dom'),
    'react-native': resolve(root, 'node_modules/react-native-web'),
    'react-native-svg': resolve(root, 'mobile-web/svg.js'),
    marked: fileURLToPath(import.meta.resolve('marked')),
    tweetnacl: resolve(root, 'node_modules/tweetnacl'),
  },
})
mkdirSync(new URL('../mobile/', output), { recursive: true })
const licenses = new Set()
for (const { inputs } of Object.values(metafile.outputs)) {
  for (const [file, { bytesInOutput }] of Object.entries(inputs)) {
    if (!bytesInOutput || !file.startsWith('node_modules/')) continue
    const pkg = file.match(/^node_modules\/(?:@[^/]+\/)?[^/]+/)[0]
    licenses.add(pkg)
  }
}
const notices = [...licenses].sort().map(pkg => {
  // normalize-colors refers to React Native's root license, identical to
  // Meta's MIT text in React. Its npm tarball omits the monorepo root.
  const folder = resolve(root, pkg === 'node_modules/@react-native/normalize-colors' ? 'node_modules/react' : pkg)
  const license = readdirSync(folder).find(file => /^licen[cs]e(\.(txt|md))?$/i.test(file))
  if (!license) throw Error('Missing license for ' + pkg)
  return pkg.slice('node_modules/'.length) + '\n' + readFileSync(resolve(folder, license), 'utf8')
})
writeFileSync(new URL('../mobile/web-licenses.txt', output), notices.join('\n\n'))

// Keep the encoder with the server so an offline install needs no npm lookup.
copyFileSync(new URL(import.meta.resolve('qrcode-generator')), new URL('../mobile/qrcode.mjs', output))

// Keep the certificate library server-side too. Its CommonJS sources and
// license ship unchanged, so DSH can install the tarball fully offline.
const forge = new URL('../mobile/forge/', output)
const source = new URL('./', import.meta.resolve('node-forge'))
cpSync(source, forge, { recursive: true })
copyFileSync(new URL('../LICENSE', source), new URL('LICENSE', forge))
writeFileSync(new URL('package.json', forge), '{"type":"commonjs"}\n')

// Desktop connects out to a user-managed relay. Keep its dependencies and
// license files in the offline plugin, outside the web asset allowlist.
const box = new URL('../mobile/nacl/', output)
mkdirSync(box, { recursive: true })
const nacl = new URL(import.meta.resolve('tweetnacl'))
copyFileSync(nacl, new URL('nacl-fast.cjs', box))
copyFileSync(new URL('LICENSE', nacl), new URL('LICENSE', box))
const sockets = new URL('../mobile/ws/', output)
mkdirSync(sockets, { recursive: true })
const ws = new URL('./', import.meta.resolve('ws'))
for (const file of ['lib', 'wrapper.mjs', 'LICENSE']) cpSync(new URL(file, ws), new URL(file, sockets), { recursive: true })
writeFileSync(new URL('package.json', sockets), '{"type":"commonjs"}\n')
