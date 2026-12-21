import { redact } from './redact.ts'

// The desktop may be visible to bystanders. Fail closed on a questionable
// preview. Clipping the body or removing part of a sentence could expose
// private text or change the meaning of a warning.
export function petPreviewText(value: unknown) {
  if (typeof value !== 'string' || value.length > 160) return
  const text = value.trim().replace(/ +/gu, ' ')
  if (!text || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(text)) return
  const plain = text.normalize('NFKC')
  if (redact(text) !== text || redact(plain) !== plain) return
  if (/[/\\@<>{}\[\]`*]|__|~~|^(?:#{1,6}|[-+])\s/u.test(plain)) return
  if (/(?:^|[^a-z0-9])(?:[a-z0-9-]+\.)+[a-z]{2,}\b/iu.test(plain)) return
  if (/\b(?:password|passcode|otp|api[ _-]?key|bearer|authorization|token|secret)\b|密码|密钥|口令|验证码|令牌/iu.test(plain)) return
  if (/(?:\d[ ().+-]*){7}|[a-z0-9_-]{32}/iu.test(plain)) return
  // Reserve room for three short lines on both desktop renderers.
  let width = 0
  for (const ch of text) width += ch.codePointAt(0)! < 128 ? 1 : 2
  if (width <= 72 && /[\p{L}\p{N}]/u.test(text)) return text
}
