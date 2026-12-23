import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import type { avatars } from './avatars.ts'
import { check } from './bond-ledger.ts'
import type { Bond } from './bond.ts'
import type { PetAssistant } from './pet-assistant.ts'
import { changePetOptions, petOptions } from './pet-options.ts'
import { petPanel } from './pet-panel.ts'
import { launchPet } from './pet-runtime.ts'
import type { State } from './state.ts'

type Status = ReturnType<Bond['status']>
type Input = Record<string, unknown>
type Child = ChildProcessWithoutNullStreams
type Point = { x: number; y: number }
type Language = 'zh' | 'en'

const effects = {
  delegated: 'delegated', complete: 'success', failed: 'error', attention: undefined, progress: undefined,
  reminder: 'greeting', briefing: 'greeting', skill: 'greeting',
}
type PetFrame = Pick<Status, 'mood' | 'activity'> & {
  type: 'status'; kind?: keyof typeof effects; action?: string; bubble?: string
}

// A status projection can be sampled while the renderer is minimized. Never
// replay an old receipt after startup, profile changes or quiet hours.
export function petFrame(before: Status | undefined, status: Status, copy: Record<string, string>): PetFrame | undefined {
  const { mood, activity, notification, delegated, reminder } = status
  const frame: PetFrame = { type: 'status', mood, ...(activity && { activity }) }
  const after = before?.sessionId && before.sessionId === status.sessionId ? before.latest : undefined
  const kind = after === undefined || status.quiet || status.enabled === false ? undefined :
    reminder && reminder.at > Math.max(after, notification?.at ?? 0, delegated ?? 0) ? reminder.kind :
    notification && notification.at > Math.max(after, delegated ?? 0) ? notification.kind :
    delegated && delegated > after ? 'delegated' : undefined
  if (kind && Object.hasOwn(effects, kind)) {
    return { ...frame, kind, action: effects[kind], bubble: copy['pet.' + kind] }
  }
  // Looking up a file and searching the web share the same animation.
  if (before?.mood !== mood || before?.activity !== activity || before?.activeCount !== status.activeCount)
    return { ...frame, action: !before && mood === 'idle' ? 'greeting' : undefined }
}

export function desktopPet(state: State, status: Bond['status'], avatar: ReturnType<typeof avatars>,
  allowed: () => boolean, launch = launchPet, assistant?: Pick<PetAssistant, 'view' | 'command'>,
  enabled = () => true, preview?: Bond['petPreview']) {
  let child: Child | undefined
  let controller: AbortController | undefined
  let starting: Promise<void> | undefined
  let failed = false
  let disposed = false
  let language: Language = 'en'
  let theme: 'light' | 'dark' | undefined
  let pendingOpen = 0
  let target = 'bond'
  let dirty = false
  let unread = false
  let readThrough = 0
  let displayed: number | undefined
  let snooze = state.get('petSnooze', 0)
  let attempts = 0
  let retry: NodeJS.Timeout | undefined
  let options = petOptions(state)
  const listeners = new Set<() => void>()
  const wake = () => { for (const done of listeners) done() }
  const changed = () => { dirty = true; wake() }
  const active = () => !disposed && allowed() && enabled()
  const wanted = () => state.get('desktopPet', true)

  function stop() {
    displayed = undefined
    const current = child
    child = undefined
    controller?.abort()
    controller = undefined
    starting = undefined
    clearTimeout(retry)
    retry = undefined
    pendingOpen = 0
    if (current) {
      current.stdin.end()
      const force = setTimeout(() => current.kill(), 1500)
      current.once('close', () => clearTimeout(force))
      force.unref()
    }
    wake()
  }
  function fail(retryable = true) {
    failed = true
    stop()
    if (retryable && active() && wanted() && attempts < 3) {
      retry = setTimeout(() => {
        retry = undefined
        if (active() && wanted()) {
          failed = false
          void ensure().then(changed)
        }
      }, [1500, 5000, 15000][attempts++])
      retry.unref()
    }
  }
  function send(data: object) {
    if (child?.stdin.writable) child.stdin.write(JSON.stringify(data) + '\n')
  }
  function updateTheme(next: unknown) {
    check(next === 'light' || next === 'dark', 'invalid_input')
    if (next === theme) return
    theme = next
    send({ type: 'theme', theme })
  }
  function artwork() {
    if (!child) return
    try {
      if (!active()) return stop()
      const catalog = avatar({ op: 'list' }, true)
      check('items' in catalog && catalog.items)
      const { selected: id, items } = catalog
      const art = avatar({ op: 'get', id, variant: 'pet' }, true)
      const point = state.get<Point | undefined>('petPosition', undefined)
      const characters = items.map(item => ({ id: item.id, name: item.name[language] }))
      const portrait = items.find(item => item.id === id)?.preview
      send({ ...art, type: 'setup', lang: language, theme, motion: options.motion, options, characters, selected: id,
        portrait, hostPid: process.ppid, x: point?.x, y: point?.y })
    } catch { fail() }
  }
  function configure(value: unknown) {
    changePetOptions(state, value)
    options = petOptions(state)
    artwork()
    changed()
  }
  function setSnooze(at: number) {
    snooze = at
    state.set('petSnooze', at || undefined)
  }
  function acknowledge(later = false) {
    displayed = undefined
    unread = false
    if (later || snooze) setSnooze(later ? Date.now() + 600000 : 0)
    send({ type: 'status', unread: false })
  }

  async function start(signal: AbortSignal) {
    const proc = await launch(signal)
    proc.stderr.resume()
    proc.stdin.on('error', () => { if (child === proc) fail() })
    proc.on('error', () => { if (child === proc) fail() })
    proc.once('close', () => {
      if (child !== proc) return
      child = undefined
      fail()
    })
    if (signal.aborted || !active()) {
      proc.stdin.end()
      return
    }
    child = proc
    const panel = assistant && petPanel(assistant, active, () => language, send, changed, signal)
    const lines = createInterface({ input: proc.stdout })
    let ready!: () => void
    const handshake = new Promise<void>(resolve => { ready = resolve })
    const timeout = setTimeout(fail, 10000)
    signal.addEventListener('abort', () => {
      clearTimeout(timeout)
      lines.close()
      ready()
    }, { once: true })
    lines.on('line', line => {
      if (child !== proc || line.length > 256 * 1024) return
      try {
        if (!active()) return stop()
        const event = JSON.parse(line)
        const { type, x, y } = event
        if (type === 'ready') {
          clearTimeout(timeout)
          ready()
        } else if (type === 'position' && Number.isFinite(x) && Number.isFinite(y)) {
          state.set('petPosition', { x, y })
        } else if (type === 'open') {
          target = ['library', 'settings'].includes(event.target) ? event.target : 'bond'
          pendingOpen = Date.now() + 15000
          acknowledge()
          wake()
        } else if (type === 'hide') {
          state.set('desktopPet', false)
          stop()
        } else if (type === 'panel') {
          panel?.display(event.visible === true)
          if (event.visible === true) acknowledge()
        } else if (type === 'dismiss' || type === 'snooze') {
          acknowledge(type === 'snooze')
        } else if (type === 'options') {
          configure(event.options)
        } else if (type === 'select') {
          avatar({ op: 'select', id: event.id }, false)
          artwork()
          changed()
        } else void panel?.handle(event)
      } catch {
        // Ignore malformed UI events. An invalid setting must not tear down
        // the user's open conversation.
      }
    })
    artwork()
    await handshake
    if (signal.aborted) return
    const stable = setTimeout(() => { attempts = 0 }, 60000)
    stable.unref()
    const labels = (lang: Language): Record<string, string> =>
      JSON.parse(readFileSync(new URL('../locale/' + lang + '.json', import.meta.url), 'utf8')).ui
    const copy = { zh: labels('zh'), en: labels('en') }
    let previous: Status | undefined
    let nextBreak = Date.now() + 3600000
    let day = state.get('petGreeting', '')
    function update() {
      try {
        if (!active()) return stop()
        const current = status()
        const now = new Date()
        const t = copy[language]
        const silent = current.quiet || options.quiet || current.enabled === false || panel?.visible()
        // The main window can mark the message read before our next tick.
        const frame = petFrame(previous && readThrough > (previous.latest ?? 0)
          ? { ...previous, latest: readThrough } : previous, current, t)
        const info = { type: 'status', mood: current.mood, activity: current.activity, activeCount: current.activeCount ?? 0 }
        previous = current
        // Only ask for private text after selecting a fresh, unread alert.
        // Keep monitoring that exact alert while a bubble may still be open.
        const readPreview = (at: number) => {
          if (silent || !options.previews || at !== current.latest) return
          try { return preview?.(at) } catch { return }
        }
        if (displayed !== undefined && !readPreview(displayed)) {
          send({ type: 'status', clearBubble: true })
          displayed = undefined
        }
        const at = frame?.kind === 'briefing' ? current.reminder?.at :
          frame?.kind === 'progress' ? current.notification?.at : undefined
        const hint = at !== undefined && frame?.bubble ? readPreview(at) : undefined
        if (hint) displayed = at
        if (frame?.bubble && !silent) unread = true
        if (frame) send({ ...info, ...frame, bubble: silent ? undefined : hint ?? frame.bubble,
          ...(hint && { hasPreview: true }), unread })
        if (silent || frame?.bubble || current.mood !== 'idle') return
        if (snooze && now.getTime() >= snooze) {
          setSnooze(0)
          unread = true
          send({ ...info, unread, kind: 'reminder', bubble: t['pet.snoozed'] })
        } else if (!unread && options.frequency !== 'off' && day !== now.toDateString()) {
          day = now.toDateString()
          state.set('petGreeting', day)
          const time = now.getHours() < 12 ? 'morning' : now.getHours() < 18 ? 'afternoon' : 'evening'
          send({ ...info, kind: 'greeting', action: 'greeting', bubble: t['pet.' + time] })
        } else if (!unread && options.frequency === 'normal' && now.getTime() >= nextBreak) {
          nextBreak = now.getTime() + 3600000
          send({ ...info, kind: 'greeting', action: 'greeting', bubble: t['pet.break'] })
        }
      } catch { fail() }
    }
    const timer = setInterval(update, 900)
    timer.unref()
    signal.addEventListener('abort', () => { clearInterval(timer); clearTimeout(stable) }, { once: true })
    update()
  }

  async function ensure() {
    if (starting) return starting
    if (child || failed || !active()) return
    const { signal } = controller = new AbortController()
    starting = start(signal).catch(error => {
      // A missing Qt environment needs installation before an explicit retry.
      if (!signal.aborted) fail(error?.message !== 'pet_runtime')
    }).finally(() => {
      if (!signal.aborted) starting = undefined
    })
    await starting
  }

  function wait(signal: AbortSignal) {
    return new Promise<void>(resolve => {
      const done = () => {
        clearTimeout(timeout)
        signal.removeEventListener('abort', done)
        listeners.delete(done)
        resolve()
      }
      const timeout = setTimeout(done, 8000)
      listeners.add(done)
      signal.addEventListener('abort', done, { once: true })
    })
  }

  async function call({ op, value, lang, theme: scheme }: Input, signal: AbortSignal) {
    check(!disposed && !signal.aborted, 'unavailable')
    let open = false
    let refresh = false
    if (op !== 'status') {
      check(allowed(), 'read_only')
      if (op === 'watch') {
        if ((child || retry || starting) && !dirty && pendingOpen < Date.now()) await wait(signal)
        signal.throwIfAborted()
        open = pendingOpen > Date.now()
        pendingOpen = 0
        refresh = dirty
        dirty = false
      } else if (op === 'theme') {
        updateTheme(scheme)
      } else if (op === 'reset') {
        check(child, 'unavailable')
        send({ type: 'reset' })
      } else if (op === 'options') configure(value)
      else if (op === 'read') {
        const latest = state.get<number>('bondLatest', 0)
        readThrough = Math.max(readThrough, typeof value === 'number' && Number.isSafeInteger(value)
          ? Math.min(value, latest) : latest)
        if (unread && readThrough >= latest) acknowledge()
      } else {
        check(op === 'sync' || (op === 'set' && typeof value === 'boolean'), 'invalid_input')
        check(lang === 'zh' || lang === 'en', 'invalid_input')
        if (scheme !== undefined) updateTheme(scheme)
        if (language !== lang) {
          language = lang
          if (child) artwork()
        }
        if (op === 'set') {
          failed = false
          clearTimeout(retry)
          retry = undefined
          attempts = 0
        }
        if (op === 'set' ? value : wanted()) {
          if (op === 'set') check(enabled(), 'assistant_disabled')
          await ensure()
          if (op === 'set' && child && active()) state.set('desktopPet', true)
        } else if (op === 'set') {
          state.set('desktopPet', false)
          stop()
        }
      }
    }
    return { available: true, enabled: !!child, starting: !!starting, retrying: !!retry, failed, open, target,
      refresh, platform: process.platform, options }
  }
  return { call, artwork, suspend: stop, dispose() { disposed = true; stop() } }
}
