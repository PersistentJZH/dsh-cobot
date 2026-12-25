import { check } from './cobot-ledger.ts'
import type { State } from './state.ts'

const defaults = {
  size: 112, opacity: 100, locked: false, wander: true, follow: false, clickThrough: false,
  hideFullscreen: false, quiet: false, previews: true, motion: true, talk: false, frequency: 'low', nickname: '', style: 'auto',
}

export type PetOptions = typeof defaults

const styles: Record<string, string> = {
  gentle: 'Use a warm and reassuring tone. Keep progress updates brief and concrete.',
  concise: 'Be calm and direct. Lead with the answer and use as few words as clarity allows.',
  playful: 'Use a light, friendly tone. Be matter-of-fact about errors, permissions and important decisions.',
}

export function petOptions(state: State): PetOptions {
  return { ...defaults, ...state.get('petOptions', {}) }
}

// Both the native menu and the private settings page send partial updates.
// Never persist a path, executable, free-form prompt or microphone source.
export function changePetOptions(state: State, input: unknown) {
  check(input && typeof input === 'object' && !Array.isArray(input), 'invalid_input')
  const entries = Object.entries(input)
  check(entries.length, 'invalid_input')
  for (const [name, value] of entries) {
    check(Object.hasOwn(defaults, name), 'invalid_input')
    let valid = false
    if (name === 'size' || name === 'opacity') {
      const [min, max] = name === 'size' ? [80, 192] : [40, 100]
      valid = Number.isInteger(value) && value >= min && value <= max
    } else if (name === 'frequency') valid = ['off', 'low', 'normal'].includes(value)
    else if (name === 'style') valid = typeof value === 'string' && (value === 'auto' || Object.hasOwn(styles, value))
    else if (name === 'nickname')
      valid = typeof value === 'string' && value.length <= 24 && !/[\p{Cc}\p{Cf}]/u.test(value)
    else valid = typeof value === 'boolean'
    check(valid, 'invalid_input')
  }
  state.write(() => state.set('petOptions', { ...petOptions(state), ...input }))
}

// Only fixed, developer-authored phrasing reaches the prompt. The nickname
// and all imported pack metadata stay in the UI.
export function petVoice(state: State) {
  const { style } = petOptions(state)
  const id = state.get<string>('avatarId', '')
  const choice = style !== 'auto' ? style : id === 'inkdot' ? 'concise' : id === 'whale-girl' ? 'playful' : ''
  return Object.hasOwn(styles, choice) ? '\n' + styles[choice] : ''
}
