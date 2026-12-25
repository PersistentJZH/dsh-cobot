// Older replies sometimes end with a separate paragraph of "label: URL"
// pairs. Move only unambiguous pairs into plain prose in this same message.
// Each surface still owns Markdown rendering and link handling.
export function inlineSources(text: string) {
  if (text.length > 32_768 || !text.includes('://')) return text
  const trimmed = text.trimEnd()
  const tail = trimmed.split(/\r?\n[ \t]*\r?\n/u).at(-1)!
  if (tail === trimmed) return text
  const footer = tail.replace(/^(?:links|sources|链接|来源)[：:]?[ \t]*\r?\n/iu, '')
  const body = trimmed.slice(0, -tail.length).trimEnd()
  // Don't reinterpret examples, quoted text, HTML, or existing Markdown
  // links. This is a fallback for plain source lists, not a Markdown parser.
  if (/[\[\]<>`\\]|~~~|^(?: {4}|\t)/mu.test(body)) return text
  const pair = /(?:[-*][ \t]+)?([#\p{L}\p{N}][\p{L}\p{N} ._/-]{1,79})[：:][ \t]*(https?:\/\/\S+)(?:\s+|$)/iuy
  const refs = new Map<string, string>()
  while (pair.lastIndex < footer.length) {
    const match = pair.exec(footer)
    if (!match || refs.size >= 24) return text
    const label = match[1].trimEnd(), href = match[2]
    if (label.length < 2 || refs.has(label) || /[\p{C}<>"'`\\()\[\]]|[.,;!?，。；！？…]$/u.test(href)) return text
    const url = URL.parse(href)
    if (!url || url.username || url.password) return text
    refs.set(label, href)
  }
  const edits: { start: number; end: number; link: string }[] = []
  for (const [label, href] of refs) {
    let start = -1
    for (let pos = body.indexOf(label); pos !== -1; pos = body.indexOf(label, pos + 1)) {
      // Keep #12 distinct from #123 and don't change fragments inside URLs.
      if (/[a-z0-9_@#/!-]/i.test(body[pos - 1] ?? '') ||
          /[a-z0-9_#/-]/i.test(body[pos + label.length] ?? '')) continue
      if (start !== -1) return text
      start = pos
    }
    if (start === -1 || /:\/\/\S*$/u.test(body.slice(0, start))) return text
    edits.push({ start, end: start + label.length, link: `[${label}](${href})` })
  }
  // Remove the footer only if every source has a distinct destination.
  let result = '', offset = 0
  for (const { start, end, link } of edits.sort((a, b) => a.start - b.start)) {
    if (start < offset) return text
    result += body.slice(offset, start) + link
    offset = end
  }
  return result + body.slice(offset)
}
