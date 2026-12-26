import { disconnectRelay, openPhone } from '../mobile/src/relay-client.ts'
import { sessionActions } from '../mobile/src/session-actions'
import { parseOffer, relayURL } from '../src/mobile/protocol/link.ts'
import { validGrantTime } from '../src/mobile/protocol/resume.ts'
import { mountPhone } from './Phone'
import { forgetDesktop, newIdentity, rememberedDesktop } from './identity'

const zh = navigator.language.startsWith('zh')
const text = (cn, en) => zh ? cn : en
const secure = window.isSecureContext && location.protocol === 'https:'
const welcome = text('连接电脑上的 CoBot', 'Connect to CoBot')
const instructions = text('在电脑「手机访问」中开启自建中继，生成配对码后在这里扫码。仅使用你信任的中继网页。',
  'Enable your relay under Mobile access on the computer and scan its code here. Only use a relay page you trust.')
const uncertain = text('请先核对对话，避免重复发送。', 'Check the conversation before sending again.')
const errors = new Map([
  ['forbidden', text('电脑未允许发送，请核对访问权限。', 'Check your permissions on the computer.')],
  ['conflict', text('对话已更新，请核对后重试。', 'The conversation changed. Check it before retrying.')],
  ['rate_limit', text('操作过于频繁，请稍后重试。', 'Too many requests. Try again later.')],
  ['invalid_input', text('请检查消息内容。', 'Check your message.')],
])

// Keep the approved grant in this tab only. Never persist the
// invitation, chat, draft or code. Storage may be unavailable in private mode.
const storageKey = 'cobot.relay.tab.v1'
// Only the trusted static site's HTML selects the destination. Never consult
// a query parameter, the QR itself, or data fetched from the relay.
function relayAddress() {
  const entries = document.querySelectorAll('meta[name="cobot-relay"]')
  if (entries.length > 1) return ''
  try {
    return relayURL(entries.length ? entries[0].content : 'wss://' + location.host + '/v1/link')
  } catch {
    return ''
  }
}
const address = relayAddress()
const independent = Boolean(address && new URL(address).host !== location.host)
const supportsTrust = independent && secure && !!crypto.subtle && 'indexedDB' in window
let paint, landing, offer, controller, client, view, requestId, grant, parked
function save() {
  try {
    if (grant) sessionStorage.setItem(storageKey, JSON.stringify({ ...grant, requestId }))
    else sessionStorage.removeItem(storageKey)
  } catch { /* In-memory recovery still works. */ }
}
function restore() {
  if (!secure || !address) return
  try {
    const row = JSON.parse(sessionStorage.getItem(storageKey))
    if (row?.url !== address || typeof row.room !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(row.room) ||
      typeof row.key !== 'string' || !/^[a-f0-9]{64}$/.test(row.key) ||
      !validGrantTime(row.expiresAt)) return
    grant = { url: address, room: row.room, key: row.key, expiresAt: row.expiresAt }
    if (typeof row.requestId === 'string' && /^[0-9a-f-]{36}$/.test(row.requestId)) requestId = row.requestId
  } catch { /* No usable tab grant. */ }
}
let hidden = document.hidden, clearDraft = 0, nextActivity = 0, busy = false, notice = ''
function publish() {
  paint(hidden || document.hidden ? { parked, clearDraft } : {
    landing, view, parked, busy, clearDraft, notice, logout: Boolean(grant && !view),
    lookup: Boolean(requestId && !busy && view?.role === 'control'),
  })
}
function reset(title = welcome, hint = instructions) {
  controller?.abort()
  controller = client = view = offer = requestId = grant = parked = undefined
  save()
  busy = false
  nextActivity = 0
  notice = ''
  clearDraft++
  if (!secure) landing = {
    title: text('需要 HTTPS 连接', 'HTTPS required'),
    hint: text('请通过受信任的 HTTPS 地址打开中继。', 'Open the relay over a trusted HTTPS connection.'),
  }
  else if (!address) landing = {
    title: text('中继地址配置无效', 'Invalid relay configuration'),
    hint: text('请检查手机网页部署时绑定的 WSS 地址。', 'Check the WSS address configured for this site.'),
  }
  else landing = { title, hint, canPair: true }
  publish()
  if (supportsTrust && landing.canPair) {
    const page = landing
    void rememberedDesktop(address).then(saved => {
      if (page !== landing || !saved) return
      landing = { ...page, knownUntil: new Date(saved.contact.expiresAt).toLocaleDateString(), fingerprint: saved.identity.fingerprint }
      publish()
    }).catch(() => {})
  }
}
function acceptLink(raw) {
  if (!landing?.canPair || hidden || document.hidden) return false
  try {
    if (parseOffer(raw).url !== address) return false
  } catch {
    return false
  }
  offer = raw.trim()
  landing = {
    title: text('核对中继地址', 'Verify the relay'),
    hint: text('请与电脑上的中继地址核对。确认后，手机会通过该中继向电脑申请访问。',
      'Check this address against your computer. Confirm to request access through this relay.'),
    connect: true, cancel: true, supportsTrust,
  }
  publish()
  return true
}

async function connect(enroll = false, known = false) {
  if ((!offer && !grant && !known) || controller || hidden || document.hidden) return
  if ((known || enroll) && (!supportsTrust || grant || (known ? !landing?.knownUntil : !offer))) return
  const current = controller = new AbortController()
  let raw = grant || offer
  offer = undefined
  function recovering() {
    view = undefined
    landing = {
      title: text('正在恢复连接…', 'Reconnecting…'),
      hint: text('请保持网络畅通，原授权有效时会自动返回对话。', 'Keep this page online. Your conversation will reopen if access is still valid.'),
    }
    publish()
  }
  if (grant) recovering()
  else {
    landing = { title: text('正在连接…', 'Connecting…'), cancel: true }
    publish()
  }
  function lost() {
    if (current !== controller) return
    const hint = text('请在电脑上重新开启中继，生成新配对码后再试。', 'Restart the relay connection on your computer and create a new code.')
    const expired = grant?.expiresAt != null && Date.now() >= grant.expiresAt
    reset(expired ? text('授权已到期', 'Access expired') : client ? text('连接已断开', 'Disconnected') :
      text('配对未完成', 'Pairing unsuccessful'), requestId ? hint + ' ' + uncertain : hint)
  }
  function verify(code, fingerprint) {
    if (current !== controller) return
    landing = {
      title: text('等待电脑批准', 'Waiting for approval'), code, fingerprint, cancel: true,
      hint: text('请在电脑「手机访问」中输入以上六位数字，核对权限后批准。请保持此页打开。',
        'Enter these six digits under Mobile access on your computer and check the permissions before approving. Keep this page open.'),
    }
    publish()
  }
  let identity
  try {
    if (known) {
      const saved = await rememberedDesktop(address)
      raw = saved.contact
      identity = saved.identity
    } else if (enroll) identity = await newIdentity(address)
  } catch {
    if (current === controller) reset(text('无法使用设备身份', 'Device identity unavailable'),
      text('请使用支持设备密钥的浏览器，或重新扫码并关闭记住设备。', 'Use a compatible browser, or scan again without remembering this device.'))
    return
  }
  if (current !== controller) return
  try {
    const connection = await openPhone(raw, verify, lost, current.signal,
      () => crypto.getRandomValues(new Uint8Array(32)), url => new WebSocket(url), value => {
        if (current === controller) { grant = value; save() }
      }, identity)
    if (current !== controller) return connection.close()
    client = connection
    landing = { title: text('正在同步…', 'Syncing…') }
    publish()
    client.onReconnect(retry => {
      if (current === controller && retry) recovering()
    })
    client.subscribe(snapshot => {
      if (current !== controller) return
      if (view?.role !== snapshot.role && snapshot.role !== 'control') clearDraft++
      if (requestId && !busy) notice = uncertain
      view = snapshot
      parked = { role: snapshot.role, messages: [], tasks: [], draft: '', running: false }
      landing = undefined
      publish()
    })
    client.setActive(!hidden && !document.hidden)
  } catch {
    lost()
  }
}

// Only a receipt lookup can follow an ambiguous response. A disconnected
// client must never resend an operation via another session.
async function submit(value, context, saveTask) {
  const current = client
  const lookup = value === undefined
  if (!current || current.role !== 'control' || !view || hidden || document.hidden || busy) return
  if (lookup ? !requestId : requestId || !value.trim()) return
  busy = true
  notice = ''
  publish()
  try {
    requestId ??= crypto.randomUUID()
    save()
    const result = await current.request(lookup ? 'result' : 'send', lookup ? { requestId } :
      { requestId, text: value.trim(), context, ...(saveTask && { saveTask }) })
    if (current !== client) return
    if (result.status === 'accepted' || result.status === 'rejected') {
      const accepted = result.status === 'accepted'
      if (accepted) clearDraft++
      requestId = undefined
      notice = accepted ? text('电脑已受理', 'Accepted') : text('电脑未受理', 'Rejected')
    } else notice = uncertain
  } catch (error) {
    if (current !== client) return
    const rejected = !lookup && errors.get(error?.code)
    if (rejected || (lookup && error?.code === 'conflict')) requestId = undefined
    notice = rejected || (lookup || requestId ? uncertain : text('未发送，请检查浏览器环境。', 'Could not send. Check your browser.'))
  }
  busy = false
  save()
  publish()
}

function startSession(render) {
  paint = render
  if (location.hash || location.search) history.replaceState(null, '', '/')
  restore()
  if (!grant) reset()
  // Clear the visible tree synchronously, before any app-switcher snapshot.
  // Never restore a cached screen. A new authenticated snapshot is required.
  let away = false
  function update() {
    hidden = away || document.hidden
    if (client) client.setActive(!hidden)
    else if (!hidden && grant && !controller) void connect()
    publish()
  }
  document.addEventListener('visibilitychange', update)
  window.addEventListener('pagehide', () => { away = true; update() })
  window.addEventListener('pageshow', () => { away = false; update() })
  window.addEventListener('online', update)
  update()
  for (const type of ['pointerdown', 'keydown', 'input']) {
    document.addEventListener(type, event => {
      if (!event.isTrusted || hidden || document.hidden || !client || view?.expiresAt == null || Date.now() < nextActivity) return
      nextActivity = Date.now() + 15000
      void client.request('activity', {}).catch(() => {})
    })
  }
}
mountPhone(startSession, {
  ...sessionActions(() => {
    const current = client
    return (action, data) => {
      if (!current || current !== client || hidden || document.hidden || !view) throw Error('unavailable')
      return current.request(action, data)
    }
  }, () => crypto.randomUUID()),
  relay: true, relayHost: address && new URL(address).host, acceptLink, connect, cancel: () => reset(),
  known: () => connect(false, true),
  async forget() {
    const page = landing
    if (!page?.knownUntil) return
    try {
      await forgetDesktop(address)
      if (page === landing) reset()
    } catch {
      if (page === landing) reset(text('移除失败，请重试', 'Could not remove device. Try again.'))
    }
  },
  send: submit, lookup: () => submit(),
  async logout() {
    if (!client && !grant) return
    // Forget the local grant immediately. Detach listeners but keep the
    // authenticated channel open long enough for the revocation receipt.
    const current = controller, connection = client
    controller = client = view = parked = grant = requestId = undefined
    save()
    landing = { title: text('正在断开连接…', 'Disconnecting…') }
    publish()
    const confirmed = connection && await disconnectRelay(connection)
    current?.abort()
    if (confirmed) reset(text('已断开连接', 'Disconnected'))
    else reset(text('已清除本页登录', 'Signed out on this page'),
      text('无法确认授权已撤销，请在电脑上断开此设备。', 'Could not confirm revocation. Disconnect this device on your computer.'))
  },
})
