import { sessionActions } from '../mobile/src/session-actions'
import { inboxCache } from '../mobile/src/inbox-cache'

// Keep the invitation out of history even if storage is blocked.
const invitation = /^#invite=([A-Za-z0-9_-]{43})$/
let invite = invitation.exec(location.hash)?.[1]
if (location.hash) history.replaceState(null, '', '/')

const zh = navigator.language.startsWith('zh')
document.documentElement.lang = zh ? 'zh' : 'en'
const text = (cn, en) => zh ? cn : en
const disconnected = text('暂时无法连接，正在重试…', 'Connection lost. Retrying…')
const limited = text('请求过于频繁，稍后重试。', 'Too many requests. Try again shortly.')
const uncertain = text('结果待确认。请核对对话和任务，避免重复操作。', 'Result unknown. Check chat and tasks before trying again.')
const expired = text('连接已失效', 'Access expired')
const checkTrust = text('如果浏览器显示「不安全」，请停止配对。按电脑「手机访问」里的「首次连接」指引核对并信任证书，再扫码。',
  'If the browser says “Not Secure”, stop pairing. Verify and trust the certificate using the first connection guide in Mobile access before scanning again.')
const lan = /^(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\./.test(location.hostname)
const key = 'cobot.csrf'
let token, pending, view, parked, cache, requestId, busy = false, active = false
let poll, timer, lastFull = 0, expiresAt = 0, failures = 0, session = new AbortController()
let waiting = false, refreshQueued = false, suspended = false, retryOnNetwork = false
let paint, entry, clearDraft = 0, notice = ''

// Keep the invitation, cookies, CSRF token and pending claim outside React.
// pagehide may precede visibilitychange. A late request must not restore
// session data to a backgrounded page or to its back/forward cache snapshot.
function hidden() {
  return suspended || document.hidden
}
function publish() {
  const visible = !hidden()
  paint({
    landing: visible ? entry : undefined,
    view: visible ? view : undefined,
    parked,
    busy, clearDraft,
    notice: visible && view ? notice : '',
    lookup: Boolean(visible && view && requestId && !busy),
    logout: Boolean(visible && token),
  })
}

async function post(path, data, signal) {
  const response = await fetch('/mobile/v1/' + path, {
    method: 'POST', cache: 'no-store', mode: 'same-origin', redirect: 'error', credentials: 'same-origin',
    keepalive: path === 'logout',
    // WebKit otherwise applies the page's no-referrer policy to Origin too,
    // sending "null" on same-origin POSTs. Only send the clean site root.
    referrerPolicy: 'same-origin', referrer: location.origin + '/',
    headers: { 'Content-Type': 'application/json', ...(!path.startsWith('pair/') && { 'X-CoBot-CSRF': token }) },
    body: JSON.stringify(data), signal: AbortSignal.any ? AbortSignal.any([signal, AbortSignal.timeout(12000)]) : signal,
  })
  if (!response.ok) throw { status: response.status, retry: Number(response.headers.get('Retry-After')) * 1000 }
  return response.json()
}

function landing(title, hint, canPair = false) {
  view = undefined
  entry = {
    title, hint, canPair, connect: Boolean(invite), code: pending?.code,
    expires: pending && text('请在以下时间前确认 · ', 'Confirm by ') +
      new Date(pending.expiresAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' }),
  }
  publish()
}
function recovering(note) {
  view = undefined
  entry = { recovery: { note, ...(cache?.expiresAt > Date.now() && { cache }) } }
  publish()
}
function stopPolling() {
  clearTimeout(timer)
  poll?.abort()
  waiting = refreshQueued = retryOnNetwork = false
}
function reset() {
  stopPolling()
  session.abort()
  session = new AbortController()
  token = pending = requestId = invite = undefined
  busy = active = false
  failures = expiresAt = 0
  try { sessionStorage.removeItem(key) } catch { /* Storage disabled. */ }
  entry = view = parked = cache = undefined
  notice = ''
  clearDraft++
}
function rescan(title = expired, hint) {
  reset()
  landing(title, hint || text('在电脑「手机访问」中生成新二维码，再点下方按钮扫码。',
    'Create a new code in Mobile access on your computer, then scan it here.'), window.isSecureContext)
}

// A Home Screen app has its own tab state. Accept a new invitation inside
// that app, without navigating to a URL or sharing a grant with Safari.
function review(value, scanned = false) {
  reset()
  invite = value
  landing(scanned ? text('已识别配对码', 'Pairing code detected') : text('连接电脑上的 CoBot', 'Connect to CoBot'),
    text('请核对电脑地址，点「申请连接」，再到电脑上输入手机显示的六位数字。',
      'Check the address, tap “Request access”, then enter the six digits on your computer.') +
    (lan ? text('如浏览器提示不安全，请先核对证书。',
      ' If the browser shows a security warning, verify the certificate first.') : ''))
}

function acceptLink(raw) {
  if (!entry?.canPair || hidden() || !window.isSecureContext || raw.length > 512) return false
  const link = raw.trim()
  const base = location.origin + '/'
  if (!link.startsWith(base)) return false
  const value = invitation.exec(link.slice(base.length))?.[1]
  if (!value) return false
  review(value, true)
  return true
}

async function connect() {
  if (!invite || busy || hidden()) return
  const { signal } = session
  const value = invite
  invite = undefined
  busy = true
  landing(text('正在申请…', 'Requesting access…'), '')
  try {
    const result = await post('pair/start', { invite: value }, signal)
    if (signal.aborted) return
    pending = result
    busy = false
    if (!hidden()) resume()
  } catch (error) {
    if (signal.aborted) return
    if (error.status === 429) return rescan(limited)
    if (error.status === 400 || error.status === 401) return rescan(text('配对码已失效', 'Pairing code no longer valid'))
    if (error.status === 403) return rescan(text('无法验证网页来源', 'Could not verify the page origin'),
      text('请用系统浏览器直接扫描电脑上的新二维码，避免通过其他网页或代理转发。',
        'Scan a new code directly in the system browser. Avoid links forwarded by other sites or proxies.'))
    rescan(text('无法连接到电脑', 'Could not reach the computer'), lan
      ? text('请确认手机和电脑仍连接同一网络，电脑的局域网入口已开启。',
        'Check that both devices are on the same network and LAN access is on. ') + checkTrust
      : text('请检查网络和电脑上的手机访问入口，然后重新扫码。',
        'Check the network and Mobile access on the computer, then scan again.'))
  }
}
async function logout() {
  if (!token) return
  const ending = new AbortController()
  const fallback = !AbortSignal.any && setTimeout(() => ending.abort(), 12000)
  const result = post('logout', {}, ending.signal)
  reset()
  landing(text('正在断开连接…', 'Disconnecting…'))
  try {
    await result
    rescan(text('已断开连接', 'Disconnected'))
  } catch {
    rescan(text('已清除本页登录', 'Signed out on this page'),
      text('无法确认授权已撤销，请在电脑上断开此设备。', 'Could not confirm revocation. Disconnect this device on your computer.'))
  } finally {
    if (fallback) clearTimeout(fallback)
  }
}

export const commands = {
  ...sessionActions(() => {
    const { signal } = session
    return async (action, data) => {
      if (signal.aborted || hidden() || !token || !view) throw Error('unavailable')
      return post(action, data, signal)
    }
  }, () => crypto.randomUUID()),
  connect, logout, refresh, acceptLink,
  send(value, context, saveTask, taskId) {
    if (value.trim()) return submit('send', { text: value, context, ...(saveTask && { saveTask }), ...(taskId && { taskId }) })
  },
  cancelReply() {
    if (view?.replyId) return submit('cancelReply', { replyId: view.replyId })
  },
  cancelTask(task) {
    if (busy || hidden() || view?.role !== 'control') return
    const current = view.tasks.find(item => item.id === task.id)
    const prompt = current?.workspaceIds?.length > 1
      ? text('确认取消所有关联工作区中的这项任务？', 'Cancel this task across all linked workspaces?')
      : text('确认取消此任务？', 'Cancel this task?')
    if (current?.cancellable && confirm(prompt + '\n' + current.title))
      return submit('cancelTask', { taskId: current.id })
  },
  lookup() {
    if (requestId) return submit('result', {})
  },
}

// A proxy may keep an upstream request alive after a browser abort. Finish
// the one permitted long poll before starting a requested full refresh.
function refresh() {
  if (hidden() || !token) return
  if (waiting) refreshQueued = true
  else sync(true)
}

function render(page) {
  expiresAt = page.expiresAt
  if (view?.role !== page.role && page.role !== 'control') clearDraft++
  if (page.messages) {
    view = page
    cache = inboxCache(page)
    // Keep selection and unsent drafts in the mounted component, but remove
    // all private content until a fresh authenticated foreground snapshot.
    parked = { role: page.role, permissions: page.permissions, messages: [], tasks: [], running: false, draft: '' }
    lastFull = Date.now()
  } else {
    view = { ...view, cursor: page.cursor, role: page.role, draft: view.draft + page.append, expiresAt }
  }
  entry = undefined
  publish()
}

// Reserve an ID before the first await. Never replay a write, including when
// hiding the page interrupts its response. A lookup only reads the receipt.
async function submit(path, fields) {
  if (busy || hidden() || !view || (path !== 'result' && view.role !== 'control')) return
  const { signal } = session
  const lookup = path === 'result'
  if (requestId && !lookup && !confirm(uncertain)) return
  if (!lookup) requestId = crypto.randomUUID()
  busy = true
  notice = text('正在确认…', 'Checking…')
  publish()
  try {
    const reply = await post(path, { ...fields, requestId }, signal)
    if (signal.aborted) return
    if (path === 'send') clearDraft++
    notice = ({
      accepted: text('已受理', 'Accepted'), rejected: text('未受理', 'Rejected'),
      stopping: text('停止中', 'Stopping'), stopped: text('已停止', 'Stopped'),
    })[reply.status] ?? uncertain
    if (!['pending', 'uncertain'].includes(reply.status)) requestId = undefined
  } catch (error) {
    if (signal.aborted) return
    if (error.status === 401) return rescan()
    const message = ({
      400: text('请检查输入。', 'Check your input.'), 403: text('权限不足。', 'Permission denied.'),
      409: text('操作目标已变更，请重新核对。', 'The target changed. Review the refreshed view.'),
      413: text('消息太长。', 'Message too long.'), 429: limited,
    })[error.status]
    if (!lookup && message) requestId = undefined
    if (path === 'send' && !message) clearDraft++
    notice = message || uncertain
  }
  busy = false
  publish()
  refresh()
}

// A single cancellable poll owns each UI update. A restored tab starts from
// a fresh authenticated snapshot, including when returning from bfcache.
async function sync(full = false) {
  stopPolling()
  if (hidden() || (!pending && !token)) return
  poll = new AbortController()
  waiting = true
  const { signal } = poll
  let delay = 300
  try {
    if (pending) {
      if (pending.expiresAt <= Date.now()) return rescan()
      const result = await post('pair/finish', { claim: pending.claim }, signal)
      if (signal.aborted) return
      if (result.csrf) {
        pending = undefined
        token = result.csrf
        expiresAt = result.expiresAt
        try { sessionStorage.setItem(key, token) } catch { /* Keep this tab in memory only. */ }
        recovering()
        delay = 0
      } else delay = result.retryAfter * 1000
    } else {
      const args = !full && view && Date.now() - lastFull < 7500 ? { cursor: view.cursor, wait: true } : {}
      if (active && expiresAt != null) args.active = true
      active = false
      const page = await post('view', args, signal)
      if (signal.aborted) return
      render(page)
    }
    failures = 0
  } catch (error) {
    if (signal.aborted) return
    if ([400, 401, 403, 404].includes(error.status) || (pending && error.status === 409) ||
      (expiresAt && Date.now() >= expiresAt)) return rescan()
    retryOnNetwork = !!token && !error.status
    const note = error.status === 429 ? limited : disconnected
    if (token) recovering(note)
    else landing(note, '')
    delay = Math.max(error.retry || 0, Math.min(15000, 1000 * 2 ** failures++))
  }
  waiting = false
  timer = setTimeout(() => sync(refreshQueued), delay)
}
function resume() {
  if (document.hidden || waiting) return
  suspended = false
  if (pending) landing(text('核对设备', 'Verify this phone'),
    text('在电脑的「手机访问」中输入以上六位数字，核对权限后批准。请保持本页打开。',
      'Enter these six digits under Mobile access on your computer. Check the permissions before approving. Keep this page open.'))
  else if (token) recovering()
  else return publish()
  sync(true)
}
function suspend() {
  suspended = true
  stopPolling()
  active = false
  view = undefined
  if (pending || token) entry = undefined
  publish()
}

export function startSession(onChange) {
  if (paint) throw new Error('Mobile session already started')
  paint = onChange
  try { token = sessionStorage.getItem(key) } catch { /* An invitation still works for this page. */ }
  for (const type of ['pointerdown', 'keydown', 'input'])
    document.addEventListener(type, event => { if (event.isTrusted && view?.expiresAt != null) active = true })
  document.addEventListener('visibilitychange', () => document.hidden ? suspend() : resume())
  window.addEventListener('pagehide', suspend)
  // pagehide can be the only suspension signal. Revalidate on the matching
  // pageshow even when the browser did not mark the page as a bfcache restore.
  window.addEventListener('pageshow', event => { if (suspended || event.persisted) resume() })
  // Wake a failed read promptly after a network switch. Never retry writes,
  // race an in-flight poll, or shorten an HTTP Retry-After interval.
  window.addEventListener('online', () => { if (retryOnNetwork && !hidden()) resume() })

  if (!window.isSecureContext) {
    rescan(text('连接不安全', 'Connection is not secure'), lan ? checkTrust :
      text('请检查电脑上的 HTTPS 设置，不要忽略浏览器的证书警告。', 'Check HTTPS settings on the computer. Never ignore certificate warnings.'))
  } else if (invite) review(invite)
  else if (token) resume()
  else rescan(text('连接到电脑', 'Connect your computer'),
    text('在电脑的「手机访问」中生成配对码。用下方按钮扫码，即可在这里完成配对。',
      'Create a code in Mobile access on your computer. Scan it here to pair in this window.'))
}
