import type { PetAssistant } from './pet-assistant.ts'

type Event = Record<string, unknown>
const operations = new Set(['send', 'cancel', 'cancelTask', 'drop'])
const errors = ['assistant_disabled', 'file_unavailable', 'read_only', 'invalid_input', 'model_unavailable',
  'project_unavailable', 'task_missing', 'unavailable',
  'image_limit', 'image_invalid', 'image_unavailable', 'model_image_unsupported']

// Only an open, explicitly requested mini window gets conversation data.
// Navigation invalidates pending reads. Never replay a command after a crash.
export function petPanel(assistant: Pick<PetAssistant, 'view' | 'command'>, active: () => boolean,
  language: () => 'en' | 'zh', send: (data: object) => void, changed: () => void, lifetime: AbortSignal) {
  let opened: AbortController | undefined
  let next: NodeJS.Timeout | undefined
  let last = ''
  let reading = false
  let refresh = false
  const pending = new Map<string, AbortController>()

  function close() {
    clearTimeout(next)
    opened?.abort()
    opened = undefined
    last = ''
    reading = refresh = false
  }
  lifetime.addEventListener('abort', close, { once: true })

  async function update() {
    const signal = opened?.signal
    if (!signal || !active()) return
    if (reading) { refresh = true; return }
    clearTimeout(next)
    reading = true
    let delay = 1200
    try {
      const view = await assistant.view(signal)
      if (signal.aborted || !active()) return
      const stamp = JSON.stringify(view)
      if (stamp !== last) {
        send({ type: 'view', ...view })
        last = stamp
      }
      if (view.running) delay = 180
    } catch {
      if (!signal.aborted) {
        last = ''
        send({ type: 'view', error: 'unavailable' })
      }
    } finally {
      if (!signal.aborted) {
        reading = false
        next = setTimeout(update, refresh ? 0 : delay)
        next.unref()
        refresh = false
      }
    }
  }

  async function handle(event: Event) {
    const op = event.type
    if (typeof op !== 'string' || !operations.has(op) || !opened || !active()) return
    if (pending.has(op)) {
      if (pending.get(op) !== opened) send({ type: 'result', op, ok: false, error: 'unavailable' })
      return
    }
    const panel = opened
    pending.set(op, panel)
    try {
      // Closing the panel should not withdraw a request the user sent.
      const result = await assistant.command(event, language(), lifetime)
      if (!lifetime.aborted && active()) {
        if (opened === panel) send({ type: 'result', op, ok: true, ...result })
        if (op !== 'drop') {
          changed()
          void update()
        }
      }
    } catch (cause) {
      const code = cause instanceof Error ? cause.message : ''
      if (opened === panel && active())
        send({ type: 'result', op, ok: false, error: errors.includes(code) ? code : 'unavailable' })
    } finally { pending.delete(op) }
  }

  return {
    visible: () => !!opened,
    display(show: boolean) {
      close()
      if (show && active() && !lifetime.aborted) {
        opened = new AbortController()
        void update()
      }
    },
    handle,
  }
}
