import { tokens } from './material.ts'
import type { Tool } from './model.ts'
import { bounded } from './redact.ts'

type Instruction = {
  messages: { seq: number; text: string }[]
  hint?: string
}

// Keep corrections in the same conversation with the cleaner. A page of
// log text is never an independent erasure order. All offsets refer to the
// already-redacted string, including after a restart.
export function erasureInput(instructions: Instruction[], tools: Record<string, Tool>, check: () => void) {
  const messages = instructions.flatMap(({ messages, hint }, index) =>
    messages.map(({ seq, text }, i) => ({ request: index + 1, seq, text, ...(!i && hint && { hint }) })))
  const requests: string[] = []
  const required = new Set<string>()
  const offsets: number[] = []
  let budget = 6000
  const requestDetails = messages.map(({ request, seq, text, hint }, i) => {
    const prefix = bounded(text, budget)
    budget -= tokens(prefix)
    requests.push(prefix)
    offsets.push(prefix.length)
    const id = String(i + 1)
    if (prefix.length < text.length || tokens(text) > 1500) required.add(id)
    return { id, request, seq, hint, ...(prefix.length < text.length && { nextOffset: prefix.length }) }
  })
  const incomplete = () => messages.some((m, i) => offsets[i] < m.text.length)
  if (incomplete()) tools.read_request = {
    description: 'Continue one user message. Use its requestDetails id and exact nextOffset until exhausted.',
    fields: ['id'],
    page: true,
    run({ id, offset }) {
      check()
      const i = requestDetails.findIndex(detail => detail.id === id)
      if (i < 0 || Number(offset) !== offsets[i]) throw Error('invalid_request_page')
      const text = bounded(messages[i].text.slice(offsets[i]), 4000)
      offsets[i] += text.length
      const end = offsets[i]
      return { id, text, ...(end < messages[i].text.length && { nextOffset: end }) }
    },
  }

  return {
    input: { requests, requestDetails, ...(required.size && { requireQuotes: [...required] }) },
    verify(answer: Record<string, unknown>) {
      if (incomplete()) throw Error('request_incomplete')
      if (!required.size) return
      if (!Array.isArray(answer.requestQuotes)) throw Error('request_unverified')
      for (const item of answer.requestQuotes) {
        const i = requestDetails.findIndex(detail => detail.id === item?.id)
        if (i < 0 || typeof item.quote !== 'string' || item.quote.trim().length < 2 ||
            !messages[i].text.includes(item.quote))
          throw Error('request_unverified')
        required.delete(item.id)
      }
      if (required.size) throw Error('request_unverified')
    },
  }
}
