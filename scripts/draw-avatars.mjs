// Regenerate Ink Dot with librsvg and libwebp.
// node scripts/draw-avatars.mjs
// The application only needs the resulting PNG and WebP files.
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const ink = '#10111a'
const red = '#ff402b'
const cyan = '#85fbff'
const white = '#fff'
const blue = '#187aff'

function path(d, fill, stroke = 'none', width = 0) {
  return `<path d="${d}" fill="${fill}" stroke="${stroke}" stroke-width="${width}"/>`
}
const line = (d, color, width) => path(d, 'none', color, width)
const box = (x, y, w, h, fill, r = 0) =>
  `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${r}" fill="${fill}"/>`
const oval = (x, y, rx, ry, fill) =>
  `<ellipse cx="${x}" cy="${y}" rx="${rx}" ry="${ry}" fill="${fill}"/>`
const dot = (x, y, r, fill) => oval(x, y, r, r, fill)
const group = (transform, content) => `<g transform="${transform}">${content}</g>`
const at = (x, y, content) => group(`translate(${x} ${y})`, content)
const flip = (side, content) => group(`scale(${side} 1)`, content)
const rotate = (angle, content) => group(`rotate(${angle})`, content)
const both = (draw) => draw(-1) + draw(1)

function expression(state, i, length, portrait) {
  const phase = 2 * Math.PI * i / length
  const wave = Math.sin(phase)
  const bounce = (1 - Math.cos(phase)) / 2
  const once = Math.sin(Math.PI * i / (length - 1))
  const happy = ['greeting', 'petted', 'success'].includes(state)
  const thinking = state === 'thinking'
  const working = state === 'working'
  const speaking = state === 'speaking'
  const sleepy = state === 'sleeping'
  const worried = state === 'error'
  const blink = (state === 'idle' || state === 'waiting') && i === 1
  const open = speaking ? [6, 18, 12, 4, 12, 21, 10, 3][i] : 0
  // Keep the frame anchored when the moving element is a face or a prop.
  // WebP can then store a tiny changed region instead of the entire head.
  const lift = state === 'success' ? -10 * once : 0
  const tilt = thinking ? 7 : sleepy ? 8 : worried ? -6 : happy ? 4 : 0
  const gaze = thinking ? 9 * wave : state === 'delegated' ? 7 * once : 0
  return { state, portrait, i, phase, wave, bounce, once, happy, thinking, working, speaking,
    sleepy, worried, blink, open, lift, tilt, gaze }
}

function eyes(p) {
  return both(side => {
    const x = 43 * side + p.gaze * 0.55
    const y = p.thinking || p.state === 'delegated' ? -3 : p.sleepy ? 5 : 0
    const stroke = (d, width) => line(d, white, width)
    if (p.blink) return at(x, y, stroke('M-13 0H13', 9))
    if (p.sleepy) return at(x, y, stroke('M-15 0Q0 11 15 0', 8))
    if (p.happy) return at(x, y, stroke('M-16 1C-14-20 14-20 16 1', 13))
    if (p.worried) return at(x, y,
      dot(0, 0, 18, white) + dot(0, 0, 7, ink) + flip(side, stroke('M-10-30L9-36', 6)))
    if (p.working) return at(x, y, flip(side, path('M-16-1L13-15V2Q12 17-1 17Q-15 17-16-1', white)))
    return at(x, y, rotate(18, oval(0, 0, 22, 37, white)))
  })
}

function mouth(p) {
  if (p.worried) return oval(0, 27, 9, 10, white)
  if (p.happy) return path('M-14 14H14Q13 33 0 33Q-13 33-14 14', white)
  if (p.speaking) return oval(0, 21, 12, p.open * 0.72, white)
  return ''
}

function inkdot(p) {
  const bean = 'M-111 2C-108-41-92-78-31-78C36-78 107-31 111 18C116 72 59 81-9 73C-89 64-119 49-111 2Z'
  const point = at(-7 + (p.state === 'idle' ? p.wave * 8 : 0), -107 - (p.sleepy ? -5 : 5),
    dot(0, 0, 24, white) + dot(0, 0, 19, red))
  const shape = path(bean, ink, white, 7)
  const features = eyes(p) + at(0, 13, mouth(p)) + blush(p)
  const head = p.portrait
    ? group('scale(1 1.14)', shape) + point + group('scale(1.12)', features)
    : shape + point + features
  return at(128, 151 + p.lift, rotate((p.sleepy ? 0 : -7) + p.tilt, head))
}

function blush(p) {
  return p.state !== 'petted' ? '' : both(side => flip(side,
    line('M46 25l5-8m7 8 5-8', '#ff859f', 6)))
}

function props(p) {
  const { wave, once, bounce } = p
  const star = (x, y, radius, fill) => at(x, y, group(`scale(${radius})`,
    path('M0-1Q.16-.17 1 0Q.16.17 0 1Q-.16.17-1 0Q-.16-.17 0-1Z', fill, white, .11)))

  switch (p.state) {
    case 'thinking':
      return at(0, 4 * wave, [0, 1, 2].map(i => {
        const y = 51 - i * 8
        const r = 7 + (i === Math.floor(bounce * 2.99) ? 4 : 0)
        return at(165 + i * 29, y, dot(0, 0, r + 3, white) + dot(0, 0, r, ink))
      }).join(''))
    case 'working': {
      if (p.portrait) {
        return [0, 1, 2].map(i => {
          const h = 17 + 10 * Math.sin(p.phase + i * 2)
          return at(174 + 23 * i, 44,
            box(-11, -h - 4, 22, 2 * h + 8, white, 10) + box(-7, -h, 14, 2 * h, ink, 7))
        }).join('')
      }
      const board = box(-79, 0, 158, 50, white, 14) + box(-75, 4, 150, 42, ink, 10) +
        [-56, -28, 0, 28, 56].map(x => box(x - 9, 16, 18, 9, cyan, 3)).join('') +
        box(-28, 31, 56, 6, cyan, 3)
      const hands = both(side => at(side * (44 + 4 * Math.cos(p.phase)), side * wave * 10,
        oval(0, 0, 23, 18, white) + oval(0, 0, 20, 15, ink) + oval(0, 0, 16, 11, ink)))
      return at(128, 201, board + hands)
    }
    case 'waiting':
      return at(216, 44 - 5 * wave, dot(0, 0, 29, white) + dot(0, 0, 25, '#ffbf29') +
        box(-4, -16, 8, 19, ink, 4) + dot(0, 12, 4.5, ink))
    case 'sleeping':
      return at(193, 53 - 14 * bounce,
        [white, ink].map(fill => line('M-9-9H8L-9 9H8M17-25H29L17-12H29', fill, fill === white ? 11 : 6)).join(''))
    case 'greeting': {
      if (p.portrait) return at(196, 67, rotate(16 * wave,
        line('M0-32V-20M16-13L25-24M24-1L36-6', white, 11) +
        line('M0-32V-20M16-13L25-24M24-1L36-6', '#ffae28', 6)))
      const paw = 'M-20 13Q-34 0-30-18Q-26-25-17-13V-35Q-13-45-6-36V-42Q0-51 6-42V-37Q13-44 18-35L19-11Q28-21 30-11Q32 1 20 13Q7 24-8 23Z'
      return at(203, 211 - once * 20, rotate(12 + 20 * Math.sin(2 * p.phase),
        path(paw, ink, white, 10) + path(paw, ink, ink, 5)))
    }
    case 'delegated':
      return at(136 + 75 * p.i / 9, 81 - 44 * p.i / 9, rotate(5 * wave,
        path('M-32 2L32-30L16 29L-1 15L-14 24L-12 10Z', blue, white, 5) + line('M-12 10L13-10L-1 15', white, 4)))
    case 'success':
      return star(205, 63, 13 + 19 * once, '#ffb000') + star(37, 78, 24 - 9 * wave, '#ff6936') +
        star(165, 24, 8 + 5 * wave, '#ffb000')
    case 'error':
      return at(212, 64 + 55 * p.i / 9,
        path('M0-31C-3-17-20-3-20 6A20 20 0 0 0 20 6C20-3 3-17 0-31Z', '#40afff', white, 5) +
        line('M-10 7Q-9 13-5 14', white, 5))
    case 'petted':
      return at(194, 53 - 15 * once, rotate(8 * wave,
        group(`scale(${.76 + .32 * once})`,
          path('M0 27C-10 20-29 8-29-8Q-26-33 0-18Q26-33 29-8C29 8 10 20 0 27Z', '#ff416f', white, 5))))
    default:
      return ''
  }
}

function render(portrait, state, frame = 0, length = 8) {
  const pose = expression(state, frame, length, portrait)
  const size = portrait ? 160 : 256
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 256 256" width="${size}" height="${size}" stroke-linecap="round"
    stroke-linejoin="round">${inkdot(pose)}${props(pose)}</svg>`
  return execFileSync('rsvg-convert', { input: svg })
}

const loops = {
  idle: [2050, 105, 850, 150, 150, 170, 220, 380],
  thinking: Array(8).fill(240),
  speaking: Array(8).fill(125),
  working: Array(8).fill(125),
  waiting: [1100, 120, 280, 180, 180, 180, 180, 180],
  sleeping: Array(8).fill(400),
}
const reactions = ['greeting', 'delegated', 'success', 'error', 'petted']

function generateSet(folder, variant, temp) {
  const portrait = variant === 'portrait'
  mkdirSync(join(folder, variant), { recursive: true })
  const idle = variant + '/idle.png'
  writeFileSync(join(folder, idle), render(portrait, 'idle'))
  function animate(state, durations, once) {
    const target = `${variant}/${state === 'idle' ? 'rest' : state}.webp`
    const args = ['-loop', once ? '1' : '0']
    durations.forEach((d, i) => {
      const frame = join(temp, `${i}.png`)
      writeFileSync(frame, render(portrait, state, i, durations.length))
      args.push('-d', String(d), '-m', '4', frame)
    })
    execFileSync('img2webp', [...args, '-o', join(folder, target)], { stdio: ['ignore', 'ignore', 'pipe'] })
    return target
  }
  const states = {}
  const actions = {}
  for (const [key, durations] of Object.entries(loops)) states[key] = animate(key, durations, false)
  for (const key of reactions) actions[key] = animate(key, Array(10).fill(160), true)
  return { idle, states, actions }
}

const id = 'inkdot'
if (process.argv[2] && process.argv[2] !== id) throw new Error('Unknown avatar')
const temp = mkdtempSync(join(tmpdir(), 'bond-avatars-'))
try {
  const name = { zh: '墨点', en: 'Ink Dot' }
  const folder = join(root, 'avatars', id)
  const portrait = generateSet(folder, 'portrait', temp)
  const pet = generateSet(folder, 'pet', temp)
  const manifest = { schemaVersion: 1, id, name, author: 'Memory Bond contributors', license: 'MIT', portrait, pet }
  copyFileSync(join(root, 'LICENSE'), join(folder, 'LICENSE'))
  writeFileSync(join(folder, 'avatar.json'), JSON.stringify(manifest, null, 2) + '\n')
  console.log('Generated avatars/' + id)
} finally {
  rmSync(temp, { recursive: true, force: true })
}
