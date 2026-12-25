// Selected chips own their workspace bindings. An @path typed into the
// draft alone never grants access to a file.
export function createMentions({ React, h, t, icon, call, useView, hasFileMention }) {
  const starts = (member, query) => member.name.toLowerCase().startsWith(query.toLowerCase())
  function match({ value, selectionStart: end, selectionEnd }, files, members) {
    if (end !== selectionEnd || !end) return
    // Moving into the middle of a word must not replace just its prefix.
    if (end < value.length && /[\p{L}\p{N}_./+\-]/u.test(value[end])) return
    const start = value.lastIndexOf('@', end - 1)
    if (start < 0 || (start && /[a-zA-Z0-9_@.+%\-]/u.test(value[start - 1]))) return
    const raw = value.slice(start + 1, end)
    const quoted = raw.startsWith('"')
    const query = quoted ? raw.slice(1) : raw
    if (query.length > 256 || /["\x00-\x1f\x7f]/u.test(query)) return
    if (!quoted && /\s/u.test(query) && !members?.some(m => starts(m, query))) return
    if (files.some(({ token }) => value.startsWith(token, start) && hasFileMention(value, token))) return
    return { start, end, query }
  }

  // Preserve the insertion point of each reference so "copy @a to @b"
  // reaches the model in that order, even after editing the leading text.
  function edit({ text, files }, value, caret) {
    if (!files.length || text === value) return files
    const delta = value.length - text.length
    const oldEnd = caret - delta
    let start = 0
    while (start < caret && start < oldEnd && text[start] === value[start]) start++
    return files.map(file => file.at <= start ? file :
      { ...file, at: file.at < oldEnd ? start : file.at + delta })
  }

  function insert(draft, { start, end }, file) {
    const text = draft.text.slice(0, start) + draft.text.slice(end)
    const files = edit(draft, text, start).filter(f => f.token !== file.token)
    files.push({ ...file, at: start })
    return { text, files: files.sort((a, b) => a.at - b.at), caret: start }
  }

  function serialize({ text, files }) {
    let body = '', offset = 0
    const refs = files.map(({ at, ...file }) => {
      if (!hasFileMention(text, file.token)) {
        body += text.slice(offset, at)
        if (body && !/\s$/u.test(body)) body += ' '
        body += file.token
        if (at < text.length && !/[\s,;:!?，。！？、；：]/u.test(text[at])) body += ' '
        offset = at
      }
      return file
    })
    return { text: (body + text.slice(offset)).trim(), files: refs }
  }

  async function search({ query, room }, signal) {
    if (query) await new Promise(resolve => setTimeout(resolve, 120))
    signal.throwIfAborted()
    return call('cobot', room ? { op: 'crew', action: 'files', room, query } : { op: 'files', query }, signal)
  }

  function usePicker(field, draft, write, readOnly, grants, crew) {
    const id = React.useId()
    const [target, setTarget] = React.useState()
    const [index, select] = React.useState(0)
    const caret = React.useRef(null)
    const composing = React.useRef(false)
    const open = !readOnly && !!target
    const full = draft.files.length >= 20
    const lookup = open && !full
    const { data, error } = useView(lookup ? search : null, lookup ? { query: target.query, grants, room: crew?.room } : {})
    // One list and one keyboard cursor. Members stay selectable while the
    // workspace search loads, even when the file limit is reached.
    const members = crew?.members
    const options = open && members ? members.filter(m => starts(m, target.query)) : []
    if (lookup) for (const file of data?.files || []) {
      if (!draft.files.some(selected => selected.token === file.token)) options.push(file)
    }
    const active = options[index] ? index : 0
    const list = React.useRef(null)
    React.useLayoutEffect(() => {
      if (caret.current === null || !field.current) return
      field.current.focus()
      field.current.setSelectionRange(caret.current, caret.current)
      caret.current = null
    }, [draft])
    React.useLayoutEffect(() => {
      list.current?.children[active]?.scrollIntoView({ block: 'nearest' })
    }, [active, data])

    function close() {
      setTarget(undefined)
      select(0)
    }
    function toggle() {
      const node = field.current
      node.focus()
      if (open) return close()
      const start = node.selectionEnd
      setTarget(match(node, draft.files, members) ||
        { start, end: start, query: '', suffix: node.value.slice(start) })
      select(0)
    }
    function track(node) {
      if (composing.current || readOnly) return close()
      let next = match(node, draft.files, members)
      // The toolbar opens the same search without inserting a literal @.
      const end = node.selectionEnd
      if (!next && target?.suffix !== undefined && end === node.selectionStart &&
          end >= target.start && node.value.slice(end) === target.suffix) {
        const query = node.value.slice(target.start, end)
        if (query.length <= 256 && !/[\s@"\x00-\x1f\x7f]/u.test(query)) next = { ...target, end, query }
      }
      if (!next) return close()
      if (next.start !== target?.start || next.end !== target?.end || next.query !== target?.query) {
        setTarget(next)
        select(0)
      }
    }
    function choose(item) {
      if (item.token) {
        const result = insert(draft, target, item)
        caret.current = result.caret
        write(result.text, result.files)
      } else {
        const before = draft.text.slice(0, target.start)
        const prefix = before + (before && !/\s$/u.test(before) ? ' ' : '') + '@' + item.name + ' '
        const text = prefix + draft.text.slice(target.end)
        caret.current = prefix.length
        write(text, edit(draft, text, prefix.length))
      }
      close()
    }
    function keyDown(event) {
      if (composing.current || event.nativeEvent.isComposing || event.keyCode === 229) return true
      if (!open || event.shiftKey || event.ctrlKey || event.metaKey || event.altKey) return false
      const key = event.key
      if (key === 'Escape') close()
      else if ((key === 'ArrowDown' || key === 'ArrowUp') && options.length)
        select((active + (key === 'ArrowDown' ? 1 : -1) + options.length) % options.length)
      else if (key === 'Enter' || (key === 'Tab' && options.length)) {
        if (options.length) choose(options[active])
        else if (error || data || full) close()
      } else return false
      event.preventDefault()
      event.stopPropagation()
      return true
    }

    const input = {
      'aria-autocomplete': 'list',
      'aria-controls': open && options.length ? id : undefined,
      'aria-activedescendant': open && options.length ? id + '-' + active : undefined,
      onChange(event) {
        const node = event.currentTarget
        write(node.value, edit(draft, node.value, node.selectionStart))
        track(node)
      },
      onSelect(event) { if (open) track(event.currentTarget) },
      onClick: event => track(event.currentTarget),
      onBlur: close,
      onCompositionStart() { composing.current = true; close() },
      onCompositionEnd(event) { composing.current = false; track(event.currentTarget) },
    }
    const title = t(members ? 'crew.mentionAll' : 'mentionTitle')
    const popup = open && h('div', { className: 'mb-mentions', onMouseDown: e => e.preventDefault() },
      h('div', { className: 'mb-mentions-heading' },
        h('span', null, title),
        !!options.length && h('span', { 'aria-hidden': true }, t('mentionKeys'))),
      options.length ? h('div', { id, ref: list, role: 'listbox', 'aria-label': title },
        options.map((item, i) => {
          const props = { role: 'option', key: item.token || item.id, id: id + '-' + i,
            'aria-selected': i === active, onMouseMove: () => select(i), onClick: () => choose(item) }
          if (!item.token) return h('div', props, crew.face(item), h('b', { dir: 'auto' }, '@' + item.name),
            h('small', null, item.role))
          const slash = item.path.lastIndexOf('/')
          const folder = item.title + (slash < 0 ? '' : '/' + item.path.slice(0, slash))
          return h('div', { ...props, title: item.title + '/' + item.path },
            h('span', null, icon('file', 17)),
            h('b', null, item.path.slice(slash + 1)),
            folder && h('small', null, folder), icon('enter', 16))
        })) :
        h('div', { role: 'status' }, t(full ? 'mentionLimit' : error ? 'mentionError' : !data ? 'loading'
          : data.hasWorkspaces ? 'mentionEmpty' : crew ? 'crew.mentionAccess' : 'mentionAccess')))
    return { popup, input, keyDown, close, toggle, open }
  }
  return { usePicker, match, insert, edit, serialize }
}
