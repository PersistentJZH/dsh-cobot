// Keep the invitation out of history even if storage is blocked.
let invite = new URLSearchParams(location.hash.slice(1)).get('invite')
if (location.hash) history.replaceState(null, '', '/')

const zh = navigator.language.startsWith('zh')
document.documentElement.lang = zh ? 'zh' : 'en'
const text = (cn, en) => zh ? cn : en
const $ = id => document.getElementById(id)
const labels = {
  logout: text('退出', 'Log out'), connect: text('申请连接', 'Request access'),
  chat: text('对话', 'Chat'), tasks: text('项目任务', 'Tasks'), refresh: text('刷新', 'Refresh'),
  stop: text('停止回复', 'Stop reply'), send: text('发送', 'Send'), lookup: text('查询操作结果', 'Check result'),
}
for (const [id, label] of Object.entries(labels)) $(id).textContent = label
$('input').placeholder = text('发送到电脑上的 Bond…', 'Message Bond on your computer…')
$('input').setAttribute('aria-label', $('input').placeholder)

const states = {
  running: text('执行中', 'Running'), active: text('进行中', 'Active'), queued: text('排队中', 'Queued'),
  creating: text('创建中', 'Starting'), waiting: text('等待输入', 'Waiting for input'),
  paused: text('已暂停', 'Paused'), blocked: text('受阻', 'Blocked'),
  resume_required: text('需手动恢复', 'Resume manually'), uncertain: text('结果待确认', 'Unconfirmed'),
  stopping: text('停止中', 'Stopping'), stopped: text('已停止', 'Stopped'), cancelled: text('已取消', 'Cancelled'),
  complete: text('已完成', 'Complete'), failed: text('失败', 'Failed'), ended: text('已结束', 'Ended'),
  unsent: text('未发送', 'Not sent'),
}
const disconnected = text('暂时无法连接，正在重试…', 'Connection lost. Retrying…')
const limited = text('请求过于频繁，稍后重试。', 'Too many requests. Try again shortly.')
const uncertain = text('结果待确认。请核对对话和任务，避免重复操作。', 'Result unknown. Check chat and tasks before trying again.')
const expired = text('连接已失效', 'Access expired')
const checkTrust = text('如果浏览器显示「不安全」，请停止配对。按电脑「手机访问」里的「首次连接」指引核对并信任证书，再扫码。',
  'If the browser says “Not Secure”, stop pairing. Verify and trust the certificate using the first connection guide in Mobile access before scanning again.')
const lan = /^(?:10|192\.168|172\.(?:1[6-9]|2\d|3[01]))\./.test(location.hostname)
const key = 'bond.csrf'
let token, pending, view, requestId, busy = false, onTasks = false, active = false
let poll, timer, lastFull = 0, expiresAt = 0, failures = 0, session = new AbortController()
let waiting = false, refreshQueued = false
try { token = sessionStorage.getItem(key) } catch { /* An invitation still works for this page. */ }

async function post(path, data, signal) {
  const response = await fetch('/mobile/v1/' + path, {
    method: 'POST', cache: 'no-store', mode: 'same-origin', redirect: 'error', credentials: 'same-origin',
    // WebKit otherwise applies the page's no-referrer policy to Origin too,
    // sending "null" on same-origin POSTs. Only send the clean site root.
    referrerPolicy: 'same-origin', referrer: location.origin + '/',
    headers: { 'Content-Type': 'application/json', ...(!path.startsWith('pair/') && { 'X-Bond-CSRF': token }) },
    body: JSON.stringify(data), signal: AbortSignal.any ? AbortSignal.any([signal, AbortSignal.timeout(12000)]) : signal,
  })
  if (!response.ok) throw { status: response.status, retry: Number(response.headers.get('Retry-After')) * 1000 }
  return response.json()
}

function landing(title, hint) {
  $('session').hidden = true
  $('pair').hidden = false
  $('headline').textContent = title
  $('hint').textContent = hint
  $('connect').hidden = !invite
  $('logout').hidden = !token
  $('code').textContent = pending?.code ?? ''
  $('expires').textContent = pending ? text('请在以下时间前确认 · ', 'Confirm by ') + clock(pending.expiresAt) : ''
}
function clock(at) {
  return new Date(at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })
}
function clearView() {
  view = undefined
  $('session').hidden = true
  $('history').replaceChildren()
  $('list').replaceChildren()
  $('draft').textContent = ''
}
function stopPolling() {
  clearTimeout(timer)
  poll?.abort()
  waiting = refreshQueued = false
}
function reset() {
  stopPolling()
  session.abort()
  session = new AbortController()
  token = pending = requestId = invite = undefined
  busy = onTasks = active = false
  failures = expiresAt = 0
  try { sessionStorage.removeItem(key) } catch { /* Storage disabled. */ }
  clearView()
  $('input').value = $('notice').textContent = ''
}
function rescan(title = expired, hint) {
  reset()
  landing(title, hint || text('在电脑的 Memory Bond 设置中打开「手机访问」，生成新二维码后，用这台手机重新扫码。',
    'Open Mobile access in Memory Bond settings on your computer. Generate a new code and scan it with this phone.'))
}

$('connect').onclick = async () => {
  if (!invite || busy) return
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
    resume()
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
$('logout').onclick = async () => {
  if (!token) return
  const result = post('logout', {}, new AbortController().signal)
  rescan(text('已退出', 'Logged out'))
  try { await result } catch {
    landing(text('已清除本页登录', 'Signed out on this page'),
      text('无法确认服务器已注销。请在电脑上撤销此设备。', 'Could not confirm logout. Revoke this device on your computer.'))
  }
}

function controls() {
  const write = view?.role === 'control'
  $('compose').hidden = !write || onTasks
  $('stop').hidden = !write || !view?.replyId || onTasks
  $('send').disabled = busy || !$('input').value.trim()
  $('input').disabled = $('stop').disabled = busy
  $('lookup').hidden = !requestId || busy
  for (const button of $('list').querySelectorAll('button')) button.disabled = busy
}
function tab(tasks) {
  onTasks = tasks
  $('tasks').setAttribute('aria-pressed', String(tasks))
  $('chat').setAttribute('aria-pressed', String(!tasks))
  $('messages').hidden = tasks
  $('list').hidden = !tasks
  controls()
}
$('tasks').onclick = () => tab(true)
$('chat').onclick = () => tab(false)
$('input').oninput = controls
$('send').onclick = () => submit('send', { text: $('input').value })
$('stop').onclick = () => submit('cancelReply', { replyId: view?.replyId })
$('lookup').onclick = () => submit('result', {})
// A proxy may keep an upstream request alive after a browser abort. Finish
// the one permitted long poll before starting a requested full refresh.
function refresh() {
  if (waiting) refreshQueued = true
  else sync(true)
}
$('refresh').onclick = refresh

function row(tag, body) {
  const node = document.createElement(tag)
  node.textContent = body
  return node
}
function taskRow(task) {
  const line = document.createElement('article')
  const label = row('div', task.title)
  label.append(row('small', Object.hasOwn(states, task.status) ? states[task.status] : task.status))
  line.append(label)
  if (view.role === 'control' && task.cancellable) {
    const button = row('button', text('取消任务', 'Cancel task'))
    button.onclick = () => {
      if (confirm(text('确认取消此任务？', 'Cancel this task?') + '\n' + task.title))
        submit('cancelTask', { taskId: task.id })
    }
    line.append(button)
  }
  return line
}
function render(page) {
  expiresAt = page.expiresAt
  const feed = $('messages')
  const bottom = !view || feed.scrollHeight - feed.scrollTop - feed.clientHeight < 60
  const roleChanged = view?.role !== page.role
  if (page.messages) {
    view = page
    lastFull = Date.now()
    $('history').replaceChildren(...view.messages.map(message => {
      const p = row('p', message.text)
      p.className = message.role
      p.dir = 'auto'
      return p
    }))
    if (!view.messages.length && !view.running) $('history').append(row('small', text('还没有消息', 'No messages yet')))
  } else {
    view.cursor = page.cursor
    view.draft += page.append
    view.role = page.role
  }
  if (page.messages || roleChanged) {
    if (view.role !== 'control') $('input').value = ''
    $('list').replaceChildren(...view.tasks.map(taskRow))
    if (!view.tasks.length) $('list').append(row('small', text('还没有项目任务', 'No tasks yet')))
    $('tasks').textContent = labels.tasks + ' · ' + view.tasks.length
  }
  $('draft').classList.toggle('working', !view.draft)
  $('draft').textContent = view.draft || (view.running ? text('处理中…', 'Working…') : '')
  const role = view.role === 'control' ? text('控制', 'Control') : text('仅查看', 'View only')
  $('role').textContent = role + text(' · 有效至 ', ' · Until ') + clock(page.expiresAt)
  $('pair').hidden = true
  $('session').hidden = $('logout').hidden = false
  tab(onTasks)
  if (bottom) feed.scrollTop = feed.scrollHeight
}

// Reserve an ID before the first await. Never replay a write, including when
// hiding the page interrupts its response. A lookup only reads the receipt.
async function submit(path, fields) {
  if (busy || !view || (path !== 'result' && view.role !== 'control')) return
  const { signal } = session
  const lookup = path === 'result'
  if (requestId && !lookup && !confirm(uncertain)) return
  if (!lookup) requestId = crypto.randomUUID()
  busy = true
  controls()
  $('notice').textContent = text('正在确认…', 'Checking…')
  try {
    const reply = await post(path, { ...fields, requestId }, signal)
    if (signal.aborted) return
    if (path === 'send') $('input').value = ''
    $('notice').textContent = ({
      accepted: text('已受理', 'Accepted'), rejected: text('未受理', 'Rejected'),
      stopping: states.stopping, stopped: states.stopped,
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
    if (path === 'send' && !message) $('input').value = ''
    $('notice').textContent = message || uncertain
  }
  busy = false
  controls()
  if (!document.hidden) refresh()
}

// A single cancellable poll owns each UI update. A restored tab starts from
// a fresh authenticated snapshot, including when returning from bfcache.
async function sync(full = false) {
  stopPolling()
  if (document.hidden || (!pending && !token)) return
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
        landing(text('已获授权', 'Approved'), text('正在同步…', 'Syncing…'))
        delay = 0
      } else delay = result.retryAfter * 1000
    } else {
      const args = !full && view && Date.now() - lastFull < 7500 ? { cursor: view.cursor, wait: true } : {}
      if (active) {
        args.active = true
        active = false
      }
      const page = await post('view', args, signal)
      if (signal.aborted) return
      render(page)
    }
    failures = 0
  } catch (error) {
    if (signal.aborted) return
    if ([400, 401, 403, 404].includes(error.status) || (pending && error.status === 409) ||
      (expiresAt && Date.now() >= expiresAt)) return rescan()
    clearView()
    landing(error.status === 429 ? limited : disconnected, '')
    delay = Math.max(error.retry || 0, Math.min(15000, 1000 * 2 ** failures++))
  }
  waiting = false
  timer = setTimeout(() => sync(refreshQueued), delay)
}
function resume() {
  if (document.hidden || waiting) return
  if (pending) landing(text('核对设备', 'Verify this phone'),
    text('在电脑的「手机访问」中输入以上六位数字，核对权限后批准。请保持本页打开。',
      'Enter these six digits under Mobile access on your computer. Check the permissions before approving. Keep this page open.'))
  else if (token) landing(text('正在验证…', 'Verifying access…'), '')
  else return
  sync(true)
}
function suspend() {
  stopPolling()
  active = false
  clearView()
  if (pending || token) $('pair').hidden = true
}
for (const type of ['pointerdown', 'keydown', 'input'])
  document.addEventListener(type, event => { if (event.isTrusted && view) active = true })
document.addEventListener('visibilitychange', () => document.hidden ? suspend() : resume())
window.addEventListener('pagehide', suspend)
window.addEventListener('pageshow', event => { if (event.persisted) resume() })

if (!window.isSecureContext) {
  rescan(text('连接不安全', 'Connection is not secure'), lan ? checkTrust :
    text('请检查电脑上的 HTTPS 设置，不要忽略浏览器的证书警告。', 'Check HTTPS settings on the computer. Never ignore certificate warnings.'))
} else if (invite) {
  const value = invite
  reset()
  invite = value
  landing(text('连接电脑上的 Bond', 'Connect to Bond'),
    text('仅使用自己电脑上的二维码。申请后需回到电脑核对设备并批准访问。',
      'Only use a code from your own computer. Return to your computer to approve this phone.') +
      (lan ? text('若地址栏显示「不安全」，请先按电脑上的「首次连接」指引核对证书。',
        ' If you see “Not Secure”, first verify the certificate using the setup guide on the computer.') : ''))
} else if (token) resume()
else rescan(text('扫码连接 Bond', 'Scan to connect to Bond'))
