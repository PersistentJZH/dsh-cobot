// Run the DSH background model through real tool calls without a paid route.
export function fixtureAdapter(Adapter) {
  return new (class extends Adapter {
    async resolveModel(provider, id) {
      return { provider, id, name: id, context: { contextWindow: 128000 }, defaultMaxTokens: 8192 }
    }
    async *stream({ messages, tools }) {
      const first = messages[0],
        kind = first.source.kind
      let text = 'Done.'
      if (kind === 'cobot-extract') {
        const { turns } = JSON.parse(first.content[0].text)
        const message = turns[0].messages[0].text
        const quote = 'Across projects, use pnpm test.'
        const personal = message.includes(quote) ? [{ text: 'Default to pnpm test.', quote, stated: true }] : []
        text = JSON.stringify({ summary: '# Commands\n' + message, private: [], forget: [], personal })
      } else if (kind === 'cobot-organize') {
        const { changed, candidates } = JSON.parse(first.content[0].text)
        if (candidates) {
          if (changed.length || candidates.length !== 1 || !candidates[0].stated) throw Error('missing candidate')
          text = JSON.stringify({
            summary: 'Default to pnpm test.',
            adopted: [{ ids: [candidates[0].id], text: 'Default to pnpm test.' }],
            dropped: [],
          })
        } else if (messages.length === 1) {
          if (!tools.some((t) => t.name === 'read_session')) throw Error('missing organizer tools')
          yield { type: 'block-start', index: 0, blockType: 'tool-call' }
          yield {
            type: 'block-end',
            index: 0,
            block: {
              type: 'tool-call',
              id: 'read',
              name: 'read_session',
              arguments: JSON.stringify({ path: changed[0].path }),
            },
          }
          yield { type: 'finish', reason: { kind: 'tool-calls' } }
          return
        } else {
          const result = JSON.parse(messages.at(-1).content[0].text)
          text = JSON.stringify({ summary: '# Verified\n' + result.body })
        }
      } else if (
        messages.some((m) => m.source.kind === 'cobot-memory-context' && m.content[0].text.includes('pnpm test'))
      )
        text = '<choice>A</choice>'
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  })()
}
