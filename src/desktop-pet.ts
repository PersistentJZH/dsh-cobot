import type { ChildProcessWithoutNullStreams } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createInterface } from 'node:readline'
import type { avatars } from './avatars.ts'
import type { PetTask } from './cobot-crew-projects.ts'
import { check } from './cobot-ledger.ts'
import type { CoBot } from './cobot.ts'
import type { PetAssistant } from './pet-assistant.ts'
import { changePetOptions, petOptions } from './pet-options.ts'
import { petPanel } from './pet-panel.ts'
import { petPreviewText } from './pet-preview.ts'
import { launchPet } from './pet-runtime.ts'
import type { State } from './state.ts'

type Status = ReturnType<CoBot['status']> & { crew?: ReturnType<CoBot['petStatus']>['crew'] }
type Input = Record<string, unknown>
type Child = ChildProcessWithoutNullStreams
type Point = { x: number; y: number }
type Language = 'zh' | 'en'

const effects = {
  delegated: 'delegated', complete: 'success', failed: 'error', attention: undefined, progress: undefined,
  reminder: 'greeting', briefing: 'greeting', skill: 'greeting',
}
const priority = (kind?: string) => kind === 'attention' ? 3 : kind === 'failed' ? 2 : kind === 'complete' ? 1 : 0
type PetFrame = Pick<Status, 'mood' | 'activity'> & {
  type: 'status'; kind?: keyof typeof effects; action?: string; bubble?: string
}

// A status projection can be sampled while the renderer is minimized. Never
// replay an old receipt after startup or profile changes.
export function petFrame(before: Status | undefined, status: Status, copy: Record<string, string>): PetFrame | undefined {
  const { mood, activity, notification, delegated, reminder } = status
  const frame: PetFrame = { type: 'status', mood, ...(activity && { activity }) }
  const after = before?.sessionId && before.sessionId === status.sessionId ? before.latest : undefined
  const kind = after === undefined || status.enabled === false ? undefined :
    reminder && reminder.at > Math.max(after, notification?.at ?? 0, delegated ?? 0) ? reminder.kind :
    notification && notification.at > Math.max(after, delegated ?? 0) ? notification.kind :
    delegated && delegated > after ? 'delegated' : undefined
  if (kind && Object.hasOwn(effects, kind)) {
    return { ...frame, kind, action: effects[kind], bubble: copy['pet.' + kind] }
  }
  // Looking up a file and searching the web share the same animation.
  if (before?.mood !== mood || before?.activity !== activity || before?.activeCount !== status.activeCount ||
      before?.waitingCount !== status.waitingCount)
    return { ...frame, action: !before && mood === 'idle' ? 'greeting' : undefined }
}

function sameTask(task: PetTask, current: Status) {
  return current.crew?.tasks.some(item => task.taskId === item.taskId && task.room === item.room &&
    task.revision === item.revision && task.kind === item.kind && task.name === item.name &&
    task.reviewReason === item.reviewReason && task.question === item.question)
}

// The desktop can be shared. Use only local labels, never the question,
// project name, branch or arbitrary text supplied as a review reason.
function taskPreview(task: PetTask, copy: Record<string, string>) {
  let label = copy['pet.crew.' + task.kind]
  if (task.kind === 'attention') {
    if (task.reviewReason) label = copy['pet.crew.review.' + task.reviewReason] ?? copy['pet.crew.review.unavailable']
    else if (task.question) label = copy['pet.crew.question']
  }
  return petPreviewText(label.replace('{name}', () => task.name))
}

// A task may need native approval before the Bot has posted a reply. All
// other notices require a new committed report, even after changing grants.
function newTasks(before: Status | undefined, current: Status) {
  const prior = before?.crew
  if (!prior || !before.sessionId || before.sessionId !== current.sessionId || !current.crew) return []
  return current.crew.tasks.filter(task => task.kind !== 'working' && (task.revision > prior.revision ||
    (task.kind === 'attention' && !task.revision && !task.question && !task.reviewReason &&
      !prior.tasks.some(t => t.taskId === task.taskId && t.kind === 'attention'))))
}

export function desktopPet(state: State, status: () => Status, avatar: ReturnType<typeof avatars>,
  allowed: () => boolean, launch = launchPet, assistant?: Pick<PetAssistant, 'view' | 'command'>,
  enabled = () => true, preview?: CoBot['petPreview']) {
  let child: Child | undefined
  let controller: AbortController | undefined
  let starting: Promise<void> | undefined
  let failed = false
  let disposed = false
  let language: Language = 'en'
  let theme: 'light' | 'dark' | undefined
  let pendingOpen = 0
  let target = 'cobot'
  let pendingTask: PetTask | undefined
  let token = 0
  let shown: { task: PetTask; token: number; at: number; count: number } | undefined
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
    if (shown) unread = false
    shown = pendingTask = undefined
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
    if (!shown && (later || snooze)) setSnooze(later ? Date.now() + 600000 : 0)
    displayed = undefined
    shown = undefined
    unread = false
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
      // Allow the base64 expansion of 8 MiB only for an image send. Keep
      // the original event limit for text, paths and other controls.
      if (child !== proc || line.length > 11 * 1024 * 1024) return
      try {
        if (!active()) return stop()
        const event = JSON.parse(line)
        const { type, x, y } = event
        if (line.length > 256 * 1024) {
          const { images, ...rest } = event
          if (type !== 'send' || !Array.isArray(images) || JSON.stringify(rest).length > 256 * 1024) return
        }
        if (type === 'ready') {
          clearTimeout(timeout)
          ready()
        } else if (type === 'position' && Number.isFinite(x) && Number.isFinite(y)) {
          state.set('petPosition', { x, y })
        } else if (type === 'open') {
          if (event.target === 'task' && (!shown || event.taskAlert !== shown.token || options.quiet ||
            Date.now() - shown.at >= 9000)) return
          pendingTask = event.target === 'task' ? shown?.task : undefined
          target = ['library', 'settings', 'task'].includes(event.target) ? event.target : 'cobot'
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
    let queue: PetTask[] = []
    let nextBreak = Date.now() + 3600000
    let day = state.get('petGreeting', '')
    function update() {
      try {
        if (!active()) return stop()
        const current = status()
        const now = new Date()
        const t = copy[language]
        const silent = options.quiet || current.enabled === false || panel?.visible()
        // The main window can mark the message read before our next tick.
        const before = previous && readThrough > (previous.latest ?? 0)
          ? { ...previous, latest: readThrough } : previous
        const frame = petFrame(before, current, t)
        const activeCount = current.activeCount ?? 0
        const overview = [activeCount && t['pet.active'].replace('{count}', String(activeCount)),
          current.waitingCount && t['pet.waiting'].replace('{count}', String(current.waitingCount))].filter(Boolean).join(' · ')
        const info = { type: 'status', mood: current.mood, activity: current.activity, activeCount, overview }
        queue = silent ? [] : [...queue.filter(task => sameTask(task, current)), ...newTasks(previous, current)]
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
        if (shown && (silent || !sameTask(shown.task, current) || Date.now() - shown.at >= 9000)) {
          shown = undefined
          unread = false
          send({ type: 'status', clearBubble: true, unread })
        }
        // One bubble per poll. Nearby completions share a count and link to
        // the latest delivery. Only a short-lived token crosses the pipe.
        const task = queue.sort((a, b) => priority(b.kind) - priority(a.kind) || b.revision - a.revision)[0]
        // Keep the main cursor until its alert can be shown or is read.
        const defer = frame?.kind && !silent && priority(frame.kind) < Math.max(priority(task?.kind), priority(shown?.task.kind))
        previous = defer ? { ...current, latest: before?.latest } : current
        if (task && task.kind !== 'working' && priority(task.kind) >= priority(shown?.task.kind) && (!frame?.kind || defer)) {
          const { kind } = task
          const recent = shown && Date.now() - shown.at < 2500 && shown.task.kind === 'complete' ? shown.count : 0
          const count = kind === 'complete' ? queue.length + recent : 1
          queue.splice(0, kind === 'complete' ? queue.length : 1)
          const preview = options.previews && taskPreview(task, t)
          const bubble = count > 1 ? t['pet.crew.batch'].replace('{count}', String(count)) : preview || t['pet.' + kind]
          shown = { task, token: ++token, at: Date.now(), count }
          displayed = undefined
          unread = true
          send({ ...info, kind, action: effects[kind], bubble, unread, taskAlert: token, ...(count > 1 && { batch: true }) })
          return
        }
        if (defer) {
          if (before?.activeCount !== activeCount || before?.waitingCount !== current.waitingCount || before?.activity !== current.activity)
            send(info)
          return
        }
        if (frame?.bubble && !silent) shown = undefined
        const at = frame?.kind === 'briefing' ? current.reminder?.at :
          frame?.kind === 'progress' ? current.notification?.at : undefined
        const hint = at !== undefined && frame?.bubble ? readPreview(at) : undefined
        if (hint) displayed = at
        if (frame?.bubble && !silent) unread = true
        if (frame) send({ ...info, ...frame, bubble: silent ? undefined : hint ?? frame.bubble,
          ...(hint && { hasPreview: true }), unread })
        if (silent || shown || frame?.bubble || current.mood !== 'idle') return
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
    let destination: { room: string; taskId: string } | undefined
    let refresh = false
    if (op !== 'status') {
      check(allowed(), 'read_only')
      if (op === 'watch') {
        if ((child || retry || starting) && !dirty && pendingOpen < Date.now()) await wait(signal)
        signal.throwIfAborted()
        open = pendingOpen > Date.now()
        if (open && pendingTask) {
          if (sameTask(pendingTask, status())) destination = { room: pendingTask.room, taskId: pendingTask.taskId }
          else open = false
        }
        pendingTask = undefined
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
        const latest = state.get<number>('cobotLatest', 0)
        readThrough = Math.max(readThrough, typeof value === 'number' && Number.isSafeInteger(value)
          ? Math.min(value, latest) : latest)
        if (unread && !shown && readThrough >= latest) acknowledge()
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
    return { available: true, enabled: !!child, starting: !!starting, retrying: !!retry, failed, open, target, ...destination,
      refresh, platform: process.platform, options }
  }
  return { call, artwork, suspend: stop, dispose() { disposed = true; stop() } }
}
