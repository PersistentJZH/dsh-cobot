// Mask values at both sides of a model call. Terms like "password length",
// numbers, and requests to delete code are ordinary text.
const keyBlock = /-----BEGIN ([A-Z0-9 ]*PRIVATE KEY)-----[\s\S]*?(?:-----END \1-----|$)/gu
const token =
  /\b(?:sk-[a-zA-Z0-9_-]{12,}|AIza[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|npm_[A-Za-z0-9]{20,}|hf_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|(?:sk_live_|rk_test_|whsec_)[A-Za-z0-9]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|(?:LTAI|AKID)[A-Za-z0-9]{12,}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/gu
// Match the whole identifier (DB_PASSWORD, clientSecret), then distinguish
// literal values from references and type annotations. Tool arguments can
// also wrap a command or a snippet of configuration in a JSON string.
const value =
  /((?:\b[\w-]{0,128}(?:password|passwd|passphrase|secret|private[ _-]?key|api[ _-]?key|access[ _-]?key|token|authorization)[\w-]{0,128}\b|密码|密钥|令牌)(?:\\?["'])?[ \t]*(?:[:：]|=(?![=>]))[ \t]*|--(?:token|auth|credential|password)[ \t]+)((?:Bearer|Basic)[ \t]+)?(\\"[^"\r\n]*?\\"|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'|[^\s,，。；;&"'<>})]+)/giu
const reference =
  /^(?:\$\{?[a-zA-Z_]\w*$|[\w$.]+\(|(?:process|import\.meta)\.env\.|(?:string|boolean|number|unknown|any|void)(?:\[\])?$)/u

// Only unquoted counts in known usage/budget fields. A numeric credential
// or a string in a similarly named field remains subject to normal masking.
const counter = /^(?:(?:max(?:_output|_completion)?|completion|prompt|input|output|total|cached)_tokens|tokenBudget)$/iu

function mask(match: string, label: string, scheme: string | undefined, raw: string, at: number, text: string) {
  const quote = /^\\?["']/u.exec(raw)?.[0] ?? ''
  if (!quote && !scheme && !label.startsWith('--') && !/^authorization\b/iu.test(label)) {
    if (counter.test(label.match(/^[\w-]+/u)?.[0] ?? '') && /^\d+$/u.test(raw)) return match
    if (reference.test(raw)) return match
    if (/^[a-z_$][\w$.]*$/iu.test(raw) && /\b(?:const|let|var)\s+$/u.test(text.slice(Math.max(0, at - 32), at)))
      return match
  }
  return label + quote + '[REDACTED]' + quote
}

export function redact(text: string) {
  return text
    .replace(keyBlock, '[REDACTED]')
    .replace(/cobot_mcp_[a-f0-9]{64}/gu, '[REDACTED]')
    .replace(/(:\/\/)[^/\s@?#]+@/gu, '$1[REDACTED]@')
    .replace(value, mask)
    .replace(/\b(Bearer|Basic)[ \t]+[a-z0-9._~+\/-]{16,}=*/giu, '$1 [REDACTED]')
    .replace(token, '[REDACTED]')
}

// Mask values before encoding. Running text substitutions on serialized JSON
// can corrupt escapes or replace a number/null with an unquoted placeholder.
const sensitive = new RegExp(value.source, 'iu')
export function redactJson(data: unknown, documentNode?: object) {
  return JSON.stringify(data, (_key, item) => {
    if (typeof item === 'string') return redact(item)
    if (!item || typeof item !== 'object' || Array.isArray(item)) return item
    return Object.fromEntries(Object.entries(item).map(([key, raw]) => {
      const identifier = key === 'obj_token' && item === documentNode
      const count = typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0 && counter.test(key)
      const masked = raw !== null && !identifier && !count && sensitive.test(key + '="value"')
      return [redact(key), masked ? '[REDACTED]' : raw]
    }))
  })
}

// A mixed-language estimate. Charge CJK per character instead of treating it
// as four ASCII characters per token, and never split a surrogate pair.
export function bounded(text: string, tokens: number) {
  let units = tokens * 4,
    length = 0
  for (const char of text) {
    units -= char.charCodeAt(0) <= 127 ? 1 : 4 * char.length
    if (units < 0) break
    length += char.length
  }
  return text.slice(0, length)
}
