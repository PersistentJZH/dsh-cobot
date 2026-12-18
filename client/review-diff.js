// The review endpoint returns Git's --stat --patch followed by any untracked
// names. Keep the display model local to the client and use only the redacted text.
export function parseReviewDiff(text) {
  const files = []
  function path(name, prefixed = false) {
    // Git C-quotes unusual paths, including octal UTF-8 bytes by default.
    if (name.startsWith('"') && name.endsWith('"')) {
      name = name.slice(1, -1).replace(/\\(["\\])|(?:\\[0-7]{3})+/g, (run, literal) => {
        if (literal) return literal
        const bytes = run.match(/[0-7]{3}/g).map(octal => parseInt(octal, 8))
        try { return new TextDecoder('utf-8', { fatal: true }).decode(new Uint8Array(bytes)) }
        catch { return run }
      })
    }
    return prefixed ? name.replace(/^[abciw]\//, '') : name
  }
  function start(name, status) {
    const file = { path: name, status, additions: 0, deletions: 0, rows: [] }
    files.push(file)
    return file
  }

  let file, old, next
  for (const line of text.split(/\r?\n/)) {
    if (!line) continue
    if (line.startsWith('diff --git ')) {
      const header = /^diff --git "?[aci]\/.+? ("?[biw]\/.+)$/.exec(line)
      if (!header) return []
      file = start(path(header[1], true), 'modified')
      old = undefined
      continue
    }
    if (line.startsWith('? ')) {
      start(path(line.slice(2)), 'untracked')
      file = undefined
      continue
    }
    if (!file) {
      // If the patch starts mid-hunk, keep the raw preview instead of
      // silently omitting changes before the first complete file.
      if (/^(?:@@ |[+-])/.test(line)) return []
      continue
    }
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line)
    if (hunk) {
      old = Number(hunk[1])
      next = Number(hunk[2])
      file.rows.push({ type: 'hunk', text: line })
    } else if (old !== undefined) {
      const text = line.slice(1)
      if (line[0] === '+') {
        file.additions++
        file.rows.push({ type: 'add', new: next++, text })
      } else if (line[0] === '-') {
        file.deletions++
        file.rows.push({ type: 'del', old: old++, text })
      } else if (line[0] === ' ') {
        file.rows.push({ type: 'context', old: old++, new: next++, text })
      } else file.rows.push({ type: 'meta', text: line })
    } else if (line.startsWith('--- ') || line.startsWith('+++ ')) {
      const name = line.slice(4).replace(/\t$/, '')
      if (name === '/dev/null') file.status = line[0] === '-' ? 'added' : 'deleted'
      else file.path = path(name, true)
    } else if (line.startsWith('rename from ')) {
      file.oldPath = path(line.slice(12))
      file.status = 'renamed'
    } else if (line.startsWith('rename to ')) {
      file.path = path(line.slice(10))
    } else if (!line.startsWith('index ')) {
      if (line.startsWith('new file mode ')) file.status = 'added'
      if (line.startsWith('deleted file mode ')) file.status = 'deleted'
      if (line.startsWith('Binary files ')) file.status = 'binary'
      file.rows.push({ type: 'meta', text: line })
    }
  }
  return files
}
