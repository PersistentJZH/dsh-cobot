import React from 'react'
import { Platform, ScrollView, Text, View } from 'react-native'
import { Lexer, type MarkedToken, type Token } from 'marked'
import { useTheme } from './ui'
import { reserveTouch } from './swipe-back'

type Props = { text: string; compact?: boolean; nativeID?: string }
const mono = Platform.select({ ios: 'Menlo', default: 'monospace' })

// Use the lexer only. Message content can produce text and layout, never
// markup, navigation, or network requests (including Markdown images).
export const MessageBody = React.memo(function MessageBody({ text, compact, nativeID }: Props) {
  const t = useTheme()
  const size = compact ? 15 : 16
  const body = { color: t.ink, fontSize: size, lineHeight: size + 10 }
  const code = { fontFamily: mono, fontSize: size - 2, backgroundColor: t.dim }
  let remaining = 1200
  function check(depth: number) {
    if (--remaining < 0 || depth > 12) throw Error('Excessive Markdown nesting or size')
  }
  function inline(tokens: Token[], depth = 0): React.ReactNode {
    return tokens.map((item, i) => {
      check(depth)
      const token = item as MarkedToken
      switch (token.type) {
        case 'text':
        case 'escape':
          return token.text
        case 'br':
          return '\n'
        case 'codespan':
          return <Text key={i} style={code}>{token.text}</Text>
        case 'strong':
        case 'em':
        case 'del': {
          const style = token.type === 'strong' ? { fontWeight: '700' as const }
            : token.type === 'em' ? { fontStyle: 'italic' as const } : { textDecorationLine: 'line-through' as const }
          return <Text key={i} style={style}>{inline(token.tokens, depth + 1)}</Text>
        }
        case 'link':
        case 'image':
          return (
            <Text key={i}>
              {inline(token.tokens, depth + 1)}
              {token.href && token.href !== token.text && <Text style={{ color: t.sub }}> ({token.href})</Text>}
            </Text>
          )
        default:
          return token.raw
      }
    })
  }
  function blocks(tokens: Token[], depth = 0): React.ReactNode {
    return tokens.map((item, i) => {
      check(depth)
      const b = item as MarkedToken
      switch (b.type) {
        case 'space':
          return null
        case 'hr':
          return <View key={i} style={{ height: 1, backgroundColor: t.line }} />
        case 'code':
          return (
            <Text key={i} selectable style={[body, code, { lineHeight: size + 6, padding: 12, borderRadius: 10 }]}>
              {b.text}
            </Text>
          )
        case 'blockquote':
          return (
            <View key={i} style={{ borderLeftWidth: 3, borderColor: t.line, paddingLeft: 12, gap: 6 }}>
              {blocks(b.tokens, depth + 1)}
            </View>
          )
        case 'list':
          return (
            <View key={i} style={{ gap: b.loose ? 9 : 4 }}>
              {b.items.map((row, n) => (
                <View key={n} style={{ flexDirection: 'row', gap: 7 }}>
                  <Text selectable style={[body, { color: t.sub, minWidth: 12, textAlign: 'center' }]}>
                    {row.task ? (row.checked ? '☑' : '☐') : b.ordered ? Number(b.start) + n + '.' : '•'}
                  </Text>
                  <View style={{ flex: 1, gap: 5 }}>{blocks(row.tokens, depth + 1)}</View>
                </View>
              ))}
            </View>
          )
        case 'table': {
          const width = b.header.length <= 2 ? 132 : 115
          return (
            <ScrollView key={i} horizontal onTouchStart={reserveTouch} contentContainerStyle={{ flexGrow: 1 }}>
              <View style={{ flexGrow: 1 }}>
                {[b.header, ...b.rows].map((row, r) => (
                  <View key={r} style={{ flexDirection: 'row', borderBottomWidth: 1, borderColor: t.line }}>
                    {row.map((cell, c) => (
                      <Text key={c} selectable style={[body, {
                        flexGrow: 1, width, padding: 7, fontSize: size - 1, textAlign: b.align[c] ?? 'auto',
                        fontWeight: r ? '400' : '600', backgroundColor: r ? undefined : t.dim,
                      }]}>
                        {inline(cell.tokens)}
                      </Text>
                    ))}
                  </View>
                ))}
              </View>
            </ScrollView>
          )
        }
        case 'heading':
        case 'paragraph':
        case 'text':
          return (
            <Text key={i} selectable style={[body, b.type === 'heading' && {
              fontSize: size + Math.max(1, 5 - b.depth), fontWeight: '700', lineHeight: size + 13,
            }]}>
              {b.tokens ? inline(b.tokens) : b.text}
            </Text>
          )
        default:
          return <Text key={i} selectable style={body}>{b.raw}</Text>
      }
    })
  }

  // Keep incomplete streamed messages readable even if parsing fails. Bound
  // wide tables before lexing, as GFM pads every row to the header width.
  try {
    const tokens = Lexer.lex(text, { gfm: !/\|(?:[^\n|]*\|){40}/.test(text), breaks: true })
    return <View nativeID={nativeID} style={{ gap: 9 }}>{blocks(tokens)}</View>
  } catch {
    return <Text nativeID={nativeID} selectable style={body}>{text}</Text>
  }
})
