// The HTTP allowlist is deliberately smaller than the plugin bundle.
import { copyFileSync, cpSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'

const output = new URL('../dist/mobile-web/', import.meta.url)
rmSync(output, { recursive: true, force: true })
mkdirSync(output, { recursive: true })
for (const name of ['index.html', 'app.js', 'app.css'])
  copyFileSync(new URL('../mobile-web/' + name, import.meta.url), new URL(name, output))

// Keep the encoder with the server so an offline install needs no npm lookup.
mkdirSync(new URL('../mobile/', output), { recursive: true })
copyFileSync(new URL(import.meta.resolve('qrcode-generator')), new URL('../mobile/qrcode.mjs', output))

// Keep the certificate library server-side too. Its CommonJS sources and
// license ship unchanged, so DSH can install the tarball fully offline.
const forge = new URL('../mobile/forge/', output)
const source = new URL('./', import.meta.resolve('node-forge'))
cpSync(source, forge, { recursive: true })
copyFileSync(new URL('../LICENSE', source), new URL('LICENSE', forge))
writeFileSync(new URL('package.json', forge), '{"type":"commonjs"}\n')
