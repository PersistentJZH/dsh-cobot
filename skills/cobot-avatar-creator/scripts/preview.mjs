import { writeFileSync } from 'node:fs'
import { actions, readAvatar, states } from './pack.mjs'

const escape = value => value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')

function images(image, label, sizes) {
  if (!image) return '<small>Uses still</small>'
  return sizes.map(size =>
    `<img src="${image}" width="${size}" height="${size}" alt="${label} at ${size} px">`).join('')
}

function row(label, portrait, pet) {
  if (!portrait && !pet) return ''
  const pair = `<div>${images(portrait, label + ' portrait', [22, 40, 48])}</div><div>${images(pet, label + ' pet', [104])}</div>`
  return `<section><b>${label}</b><article>${pair}</article><article class="dark">${pair}</article></section>`
}

try {
  const [dir, output] = process.argv.slice(2)
  if (!dir || !output?.endsWith('.html')) throw new Error('Usage: node preview.mjs <folder> <preview.html>')
  const { name, author, license, preview, portrait, pet } = readAvatar(dir)
  const title = escape(name.zh + ' · ' + name.en)
  const rows = [
    row('still', portrait.idle, pet.idle),
    ...states.map(slot => row(slot, portrait.states[slot], pet.states[slot])),
    ...actions.map(slot => row(slot, portrait.actions[slot], pet.actions[slot])),
  ]
  const html = `<!doctype html>
<html lang="en">
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title>
<style>
body{background:#f1f3f8;color:#152539;font:15px system-ui,sans-serif;max-width:930px;margin:40px auto;padding:0 16px;overflow-wrap:anywhere}
h1{margin:0}p{color:#47546c;margin:8px 0 24px}section,div,article{display:flex;align-items:center;gap:12px}
section{margin-bottom:10px}b{width:90px}article{flex:1;background:#fff;padding:10px;border-radius:14px}
div{flex:1;justify-content:space-evenly}div:first-child{flex:1.6}small{opacity:.75}
img[width="40"]{background:#92affb2b;border-radius:11px}
.dark{background:#151821;color:white}@media(max-width:760px){section{align-items:stretch;flex-direction:column}article{flex-wrap:wrap}}
</style>
<h1>${title}</h1><p>${escape(author)} · ${escape(license)}</p>
${preview === portrait.idle ? '' : `<p>Catalog ${images(preview, 'Catalog preview', [44])}</p>`}
<p>Chat portrait · 22 / 40 / 48 px &nbsp; Desktop pet · 104 px</p>
${rows.join('\n')}
</html>`
  writeFileSync(output, html, { flag: 'wx' })
  console.log('Created ' + output)
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
