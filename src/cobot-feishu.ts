import { check, field } from './cobot-ledger.ts'

export const feishuHelp = 'feishu: chats {query?} (omit for recent DMs and groups), messages {query?,chatId?,start?,end?,mentions?,direct?} (oc_... chatId, ISO timestamps with offset, boolean mentions of me or DMs), message {messageId} (om_...), thread {threadId} (om_... or omt_..., newest replies first). ' +
  'For more thread replies, keep threadId and use cursor=nextCursor. For long pages use offset=nextOffset first. ' +
  'For linked Feishu documents use doc {token,keyword?} with the token after /docx/ or wiki {token} with the token after /wiki/ then doc with its docx obj_token. Never pass a URL. Lists accept limit 1-30.'

const validToken = (token: unknown): token is string => typeof token === 'string' && /^[a-zA-Z0-9]{1,128}$/.test(token)

// Only the docx identifier on the resolved node can be passed on to doc.
// Other token fields, including similarly named fields in content, stay masked.
export function documentNode(result: unknown) {
  const data = (result as { data?: unknown })?.data ?? result
  const node = ((data as { node?: unknown })?.node ?? data) as { obj_type?: string; obj_token?: unknown }
  if (node?.obj_type === 'docx' && validToken(node.obj_token)) return node
}

export async function feishuRead(operation: string, params: Record<string, unknown>,
  run: (args: string[]) => Promise<unknown>): Promise<unknown> {
  const validate = (...keys: string[]) => check(Object.keys(params).every(k => keys.includes(k)), 'invalid_input')
  const user = ['--as', 'user', '--format', 'json']
  if (operation === 'wiki' || operation === 'doc') {
    const { token, keyword } = params
    check(validToken(token), 'invalid_input')
    if (operation === 'wiki') {
      validate('token')
      return run(['wiki', '+node-get', ...user, '--node-token', token])
    }
    validate('token', 'keyword')
    // docs +fetch uses a JSON envelope without the IM --format flag.
    const args = ['docs', '+fetch', '--as', 'user', '--doc', token, '--doc-format', 'markdown']
    if (keyword !== undefined)
      args.push('--scope', 'keyword', '--keyword=' + field(keyword, 128), '--context-before', '1', '--context-after', '1')
    return run(args)
  }
  if (operation === 'message') {
    validate('messageId')
    const { messageId } = params
    check(typeof messageId === 'string' && /^om_[a-zA-Z0-9_-]{1,128}$/.test(messageId), 'invalid_input')
    return run(['im', '+messages-mget', ...user, '--message-ids', messageId])
  }
  const { limit = 15, query, chatId, mentions, direct } = params
  check(typeof limit === 'number' && Number.isInteger(limit) && limit >= 1 && limit <= 30, 'invalid_input')
  const args = [...user, '--page-size', String(limit)]
  if (operation === 'thread') {
    validate('threadId', 'limit')
    const { threadId } = params
    check(typeof threadId === 'string' && /^omt?_[a-zA-Z0-9_-]{1,128}$/.test(threadId), 'invalid_input')
    return run(['im', '+threads-messages-list', ...args, '--thread', threadId, '--order', 'desc'])
  }
  check(operation === 'chats' || operation === 'messages', 'invalid_operation')
  if (query !== undefined && !(operation === 'messages' && query === ''))
    args.push('--query=' + field(query, operation === 'chats' ? 64 : 256))
  if (operation === 'chats') {
    validate('query', 'limit')
    if (query === undefined) args.push('--types', 'p2p,group', '--sort', 'active_time')
    return run(['im', query === undefined ? '+chat-list' : '+chat-search', ...args])
  }
  validate('query', 'limit', 'chatId', 'start', 'end', 'mentions', 'direct')
  if (chatId !== undefined) {
    check(typeof chatId === 'string' && /^oc_[a-zA-Z0-9_-]{1,128}$/.test(chatId), 'invalid_input')
    args.push('--chat-id', chatId)
  }
  for (const key of ['start', 'end']) {
    if (params[key] === undefined) continue
    const time = field(params[key], 40)
    check(/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(time) && Number.isFinite(Date.parse(time)), 'invalid_input')
    args.push('--' + key, time)
  }
  for (const flag of [direct, mentions]) check(flag === undefined || typeof flag === 'boolean', 'invalid_input')
  if (direct) args.push('--chat-type', 'p2p')
  if (mentions) args.push('--is-at-me')
  const history = chatId && !query && !direct && !mentions
  return run(['im', history ? '+chat-messages-list' : '+messages-search', ...args])
}
