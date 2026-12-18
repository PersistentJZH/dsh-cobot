// Also bundled in the browser. A changed filename must lose its old binding,
// even when the old name is a prefix (for example README -> README.md).
export function hasFileMention(text: string, token: string): boolean {
  if (!token.startsWith('@')) return false
  for (let at = text.indexOf(token); at >= 0; at = text.indexOf(token, at + token.length)) {
    if (at > 0 && /[a-zA-Z0-9_@.+%\-]/u.test(text[at - 1])) continue
    if (/^(?:$|[\s,;:!?，。！？、；：（）【】《》“”‘’…(){}\[\]<>"'\x60]|\.(?:\s|$))/u.test(text.slice(at + token.length)))
      return true
  }
  return false
}
