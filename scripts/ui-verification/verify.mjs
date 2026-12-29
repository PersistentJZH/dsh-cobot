// Run with npm run verify:web or npm run verify:desktop.
// Uses an offline model, a throwaway HOME and a separate DSH profile.
import assert from 'node:assert/strict'
import { spawn, execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync, symlinkSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer } from 'node:net'
import { zipAvatar } from '../../skills/cobot-avatar-creator/scripts/pack.mjs'

const mode = process.argv[2] ?? 'web'
assert.ok(['web', 'desktop'].includes(mode), 'Use web or desktop')
const nativePet = mode === 'desktop' && process.platform === 'darwin'
const defaultAvatar = 'whale-girl'
const petRequest = request => request.url().endsWith('/api/cobot/pet') && request.method() === 'POST'
const nickname = nativePet ? 'CoBot Jr.' : ''
const require = createRequire(import.meta.url)
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core')
const root = resolve(dirname(fileURLToPath(import.meta.url)), '../..')
const lang = process.env.DSH_COBOT_SETTINGS_DEMO || 'en'
assert.ok(['en', 'zh'].includes(lang))
const uiMessages = JSON.parse(readFileSync(join(root, 'locale', lang + '.json'), 'utf8')).ui
const t = (key, fields = {}) => uiMessages[key].replace(/\{(\w+)\}/g, (_, name) => fields[name])
const copy = (zh, en) => lang === 'zh' ? zh : en
const conversation = copy('提交信息必须带上用户姓名', 'Include the author’s name in commits')
const crewExample = {
  remoteImage: 'https://example.invalid/cobot-preview.png',
  intro: copy('我先核对一下指南里的操作步骤。', 'I’ll check the steps in the guide.'),
  secondRequest: copy('另外开一个独立任务，检查 bblog 的术语表。', 'Start a separate task to check the bblog glossary.'),
  secondTitle: copy('检查术语表', 'Check the glossary'),
  secondIntro: copy('我会单独检查术语表', 'I’ll check the glossary separately'),
  glossaryQuestion: copy('术语表里保留 FAQ 这个缩写吗？', 'Should the glossary keep the acronym FAQ?'),
  glossaryAnswer: copy('保留 FAQ，在首次出现时写明全称。', 'Keep FAQ and spell it out on first use.'),
  secondSummary: copy('术语表检查完成，没有发现问题。', 'The glossary check is complete. No issues found.'),
  question: copy('顺便问一下，FAQ 是什么意思？', 'By the way, what does FAQ stand for?'),
  answer: copy('FAQ 是常见问题的缩写。', 'FAQ stands for frequently asked questions.'),
  supplement: copy('刚才并行检查的任务，汇报时也请说明 bblog 的改动有没有合回原分支。',
    'For the original parallel review, also report whether the bblog changes were merged.'),
  supplemented: copy('好的，我会在并行检查的报告里说明合并情况。', 'I’ll include the merge status in the parallel review.'),
  delegate: t('chatProgress.task.delegate'),
  integrate: t('chatProgress.task.integrate'),
  finish: t('chatProgress.task.finish'),
  shell: t('crew.activity.shell'),
  note: copy('评审时先列出阻塞项，再附上回归测试结果。',
    'List blockers first, then include the regression test results.'),
  titles: {
    links: copy('检查指南链接', 'Check guide links'),
    style: copy('核对指南排版', 'Review guide style'),
    archive: copy('检查归档', 'Inspect archive'),
  },
  request: copy('帮我并行检查 bblog 和 dsh-memory，bblog 的两项改动最后一起测。',
    'Review bblog and dsh-memory in parallel.'),
  reply: copy('我会同时检查链接、排版和归档，再把 bblog 的两项改动放在一起测试。',
    'I’ll check links, formatting and the archive in parallel, then test both bblog changes together.'),
  summary: copy('bblog 的链接和排版改动一起测试通过了。dsh-memory 的归档也已核对。改动尚未合回原分支。',
    'Both bblog changes passed the combined check. I also reviewed the dsh-memory archive. The changes are still on separate branches.'),
}
const delegation = {
  parallel: copy('请在独立工作树里并行更新文档和测试。', 'Update docs and tests in separate worktrees.'),
  parallelNote: copy('如果其中一项需要你确认，另一项会继续执行。', 'If one assignment needs your input, the other can continue.'),
  check: copy('只读核验两项提交', 'Verify both commits without editing'),
  verified: copy('两项提交已核验。', 'Both commits were verified.'),
  combine: copy('把这两项一起验证', 'Verify these two changes together'),
  combining: copy('我会在新工作树里一起验证文档和测试改动。', 'I’ll verify the docs and test changes together in a new worktree.'),
  review: copy('只看这次文档的改动。', 'Show me just the docs changes.'),
  reviewNote: copy('文档改动已准备好，你可以在这里审阅。', 'The docs changes are ready to review here.'),
  titles: [copy('更新文档', 'Edit docs'), copy('更新测试', 'Edit tests')],
  title: copy('更新 README 安装说明', 'Update project README'),
  request: copy('帮我更新 bblog 的 README 安装说明，再检查示例项目。', 'Update the bblog README installation steps and check the sample project.'),
  caveat: copy('已安排文档更新。示例工作区不可用，检查尚未开始。', 'The docs update is underway. The sample workspace is unavailable, so that check has not started.'),
  brief: [
    copy('核对 README 中的安装步骤。', 'Check the README installation steps.'),
    copy('补充 `npm ci` 命令，保留 <version> 占位符。', 'Add `npm ci` and keep the <version> placeholder.'),
  ].join('\n'),
  summary: copy('已更新 README 安装说明。', 'Updated README installation instructions.'),
  details: [
    copy('**实际执行的核心命令**', '**Commands run**'),
    '```bash\ngit diff --check\ngit status --short\n```',
  ].join('\n\n'),
  result: copy('已验证。', 'Verified.'),
  followUp: copy('Markdown 怎么写一级标题？', 'How do I write a Markdown heading?'),
  answer: copy('在标题前加一个井号和一个空格。', 'Start the line with a hash and a space.'),
}
const mention = {
  prefix: copy('请阅读 ', 'Read '),
  content: copy('预览命令为 npm run preview。', 'The preview command is npm run preview.'),
}
const prose = {
  question: copy('上次说的表格导出问题解决了吗？', 'How did the spreadsheet export fix turn out?'),
  answer: copy(
    '你上次提到的空白行问题已经修好了。我对照了[修复记录](https://github.com/example/export/pull/42)和[复测结果](https://docs.example.org/export)，**带公式的单元格还没测**。\n\n如果今天要把表格发给客户，我会先试一下[对账样表](https://files.example.net/sample)里的 `金额` 列，确认导出的公式和计算结果都还在。',
    'The blank rows you flagged now survive export. I checked the [fix](https://github.com/example/export/pull/42) and the [test results](https://docs.example.org/export). **Formula cells are still untested.**\n\nBefore sharing the file, I’d export the `Amount` column in the [sample sheet](https://files.example.net/sample) and check both the formulas and their values.'
  ),
}
const briefingBody = copy(
  '你关注的 #1434 已经可以评审了，#1320 也有更新。\n\n#391 的检查还没通过。上次提到的 #1421 已合并。',
  'The revised RFC-21 is ready for review. DOC-58 covers the migration.\n\nPLAN-46 still needs an owner. PLAN-35 is complete.'
)
const briefingLinks = copy(
  [1434, 1320, 391].map(id => ['#' + id, 'https://github.com/openkruise/agents/pull/' + id]),
  [['RFC-21', 'https://docs.example.org/rfc/21'], ['DOC-58', 'https://wiki.example.net/docs/58'],
    ['PLAN-46', 'https://projects.example.org/plan/46']]
)
const briefing = briefingBody + '\n\n' + briefingLinks.map(([label, url]) => label + copy('：', ': ') + url).join('\n')
const app = process.env.DSH_APP || '/Applications/DeepSeek Harness.app'
const chrome = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const resources = join(app, 'Contents/Resources')
const cli = (mode === 'web' && process.env.DSH_CLI) || join(resources, 'runtime/cli/bin/dsh')
const runtime = (mode === 'web' && process.env.DSH_INSTALL_DIR) || join(resources, 'app.asar/dsh')
const temp = mkdtempSync(join(tmpdir(), 'dsh-cobot-ui-'))
const home = join(temp, 'home')
const dshHome = join(home, 'dsh')
const repo = join(temp, 'bblog')
const archive = join(temp, 'dsh-memory')
const marker = join(temp, 'seed.json')
const spec = join(temp, 'spec.json')
const area = join(temp, 'electron')
const lookup = join(temp, 'lookup')
const correct = join(temp, 'correct')
const release = {
  steer: join(temp, 'release-steer'),
  docs: [join(temp, 'release-first'), join(temp, 'release-second')],
  heartbeat: join(temp, 'release-heartbeat'),
  project: join(temp, 'release-project'),
  trees: join(temp, 'release-trees'),
  parallel: join(temp, 'release-parallel'),
  verify: join(temp, 'release-verification'),
  history: join(temp, 'release-history'),
}
const trigger = join(temp, 'trigger')
const heartbeatStarted = join(temp, 'heartbeat-started')
const checked = join(temp, 'checked')
const cancelled = join(temp, 'cancelled')
let host, browser, page, output = ''
async function until(test, description, timeout = 35_000) {
  for (let attempt = 0; attempt < timeout / 100; attempt++) {
    const value = await test()
    if (value) return value
    if (host?.exitCode != null) throw Error('DSH exited (' + host.exitCode + ') while waiting for ' + description)
    await delay(100)
  }
  throw Error('Timeout waiting for ' + description)
}
async function stopHost() {
  if (!host?.pid) return
  try { process.kill(-host.pid, 'SIGTERM') } catch {}
  for (let i = 0; i < 30 && host.exitCode === null && !host.signalCode; i++) await delay(100)
  try { process.kill(-host.pid, 'SIGKILL') } catch {}
  host = undefined
}
async function port() {
  const server = createServer()
  await new Promise(r => server.listen(0, '127.0.0.1', r))
  const p = server.address().port
  await new Promise(r => server.close(r))
  return p
}
async function openExample(page) {
  const title = page.getByText(conversation, { exact: true }).first()
  await title.waitFor({ timeout: 20_000 })
  await title.click()
  await page.locator('[data-chat-turn]').getByText('UI fixture completed.', { exact: true }).first().waitFor()
}
const settingsName = /^(Settings|设置)$/
const settingsDialog = () => page.getByRole('dialog', { name: settingsName })
const launcher = () => page.locator('[data-memory="cobot-launch"]:visible')
const hub = () => page.locator('.mb-hub:visible')
const hubControl = key => hub().locator('[data-memory="' + key + '"]:visible')
const settingsGroups = {
  general: ['general', 'limits', 'appearance'],
  models: ['models', 'workspaces'],
  ...(mode === 'desktop' ? { mobile: ['mobile', 'power'] } : {}),
}
const settingsGroup = tab => Object.keys(settingsGroups).find(group => settingsGroups[group].includes(tab)) || tab
const navigationGroups = {
  bot: ['overview', 'skills', 'nav-general', 'nav-apps'],
  memory: ['library', 'nav-models'],
  connections: ['nav-mcp', ...(mode === 'desktop' ? ['nav-mobile'] : [])],
  records: ['activity', 'usage'],
}
const navigation = Object.values(navigationGroups).flat()
const currentPage = key => hub().locator('.mb-hub-modes [data-memory="' + key + '"][aria-current=page]')
async function navigateHub(key) {
  const menu = hubControl('menu')
  await menu.or(hubControl('collapse-nav')).first().waitFor()
  if (await menu.isVisible()) await expand(menu)
  await hubControl(key).click()
  if (!navigation.includes(key)) return
  await currentPage(key).waitFor({ state: 'attached' })
  if (await menu.isVisible()) await menu.and(page.locator('[aria-expanded=false]')).waitFor()
}
// Returning from another DSH panel can mount a new hub or reuse the previous
// one. A normal hub tab switch below must remember the selected report.
async function selectReport(mode, ready) {
  const button = hubControl('report-' + mode)
  const view = hubControl(ready)
  await button.or(view).first().waitFor()
  if (!await view.isVisible()) await button.click()
  await view.waitFor()
}
async function verifyNavigationGroups() {
  const groups = await hub().locator('.mb-hub-modes > section:visible').evaluateAll(sections => sections.map(section =>
    [section.querySelector('h2').innerText, Array.from(section.querySelectorAll('button'), button => button.dataset.memory)]))
  assert.deepEqual(groups, Object.entries(navigationGroups).map(([name, keys]) => [t('hub.' + name), keys]))
}
async function verifyNavigation() {
  await hubControl('collapse-nav').waitFor()
  await verifyNavigationGroups()
  const links = hub().locator('.mb-hub-modes button:visible')
  const rows = await links.evaluateAll(nodes => nodes.map(node => {
    const { x, y, width, height } = node.getBoundingClientRect()
    return { key: node.dataset.memory, x, y, width, height }
  }))
  assert.deepEqual(rows.map(row => row.key), navigation)
  for (const [i, row] of rows.entries()) {
    assert.ok(Math.abs(row.x - rows[0].x) < 2 && row.width >= 125, 'Hub destinations form one left column')
    if (i) assert.ok(row.y >= rows[i - 1].y + rows[i - 1].height - 1, 'Navigation rows do not overlap')
  }
  assert.equal(await hubControl('settings').count(), 0)
  assert.equal(await hubControl('about').count(), 1)
  assert.equal(await hubControl('nav-mobile').count(), mode === 'desktop' ? 1 : 0)
  await hubControl('about').click()
  const about = hub().locator('dialog[open]').filter({ hasText: 'MIT' })
  const github = about.getByRole('link', { name: 'GitHub', exact: true })
  await github.click({ trial: true })
  assert.equal(await github.getAttribute('href'), 'https://github.com/PersistentJZH/dsh-cobot')
  assert.equal(await github.getAttribute('target'), '_blank')
  assert.equal(await github.getAttribute('rel'), 'noopener noreferrer')
  await hubControl('about-close').click()
  await hubControl('about-close').waitFor({ state: 'hidden' })
  const before = await hubControl('overview-page').boundingBox()
  assert.ok(rows[0].x + rows[0].width <= before.x + 1)
  await hubControl('collapse-nav').click()
  await until(async () => (await hubControl('overview-page').boundingBox())?.width > before.width + 60,
    'the collapsed sidebar to free space for the current page')
  assert.equal(await links.count(), navigation.length)
  for (const key of navigation) assert.ok(await hubControl(key).getAttribute('aria-label'))
  await screenshot(hub(), 'sidebar-collapsed')
  await hubControl('collapse-nav').click()
  await until(async () => Math.abs((await hubControl('overview-page').boundingBox())?.width - before.width) <= 1,
    'the expanded sidebar to restore the original width')
}
const sidebarPanel = name => page.locator('nav').getByRole('button', { name, exact: true })
const memoryPanel = () => sidebarPanel('CoBot')
async function expand(button, open = true) {
  await button.waitFor()
  const state = await button.getAttribute('aria-expanded')
  assert.ok(['true', 'false'].includes(state), 'Expandable controls announce their current state')
  if (state !== String(open)) await button.click()
  await button.and(page.locator('[aria-expanded="' + open + '"]')).waitFor()
}
async function expectSettings(tab) {
  const group = settingsGroup(tab)
  const settings = hub().locator('.mb-settings:visible')
  await settings.waitFor()
  await currentPage('nav-' + group).waitFor({ state: 'attached' })
  const tabs = settings.locator('[data-memory^="tab-"]:visible')
  if (settingsGroups[group]) await hubControl('tab-' + tab).and(page.locator('[aria-pressed=true]')).waitFor()
  assert.deepEqual(await tabs.evaluateAll(nodes => nodes.map(n => n.dataset.memory.slice(4))), settingsGroups[group] || [])
  assert.equal(await tabs.and(page.locator('[aria-pressed=true]')).count(), settingsGroups[group] ? 1 : 0)
  assert.equal(await hub().locator('.mb-explorer:visible, .mb-paper:visible').count(), 0)
  assert.equal(await hubControl('back').count(), 0)
}
async function settingsTab(tab) {
  const group = settingsGroup(tab)
  const target = hubControl('tab-' + tab)
  if (!settingsGroups[group] || !await target.isVisible()) await navigateHub('nav-' + group)
  if (settingsGroups[group] && await target.getAttribute('aria-pressed') !== 'true') await target.click()
  await expectSettings(tab)
}
async function returnToLibrary() {
  await navigateHub('library')
  await hub().locator('.mb-paper').waitFor()
  assert.equal(await hub().locator('.mb-settings:visible').count(), 0)
}
async function openHub() {
  await memoryPanel().click()
  await hubControl('overview-page').waitFor()
  await hub().locator('img.mb-cobot-mark').first().evaluate(img => img.decode())
  assert.equal(await hubControl('overview').getAttribute('aria-current'), 'page')
  await verifyNavigation()
  await hubControl('overview-event').nth(1).waitFor()
  await hubControl('overview-scope').first().filter({ hasText: t('hub.counts', { session: 1, note: 1 }) }).waitFor()
  await screenshot(hub(), 'overview')
  await hubControl('overview-cobot').click()
  await expectSettings('general')
  assert.equal(await hubControl('cobotEnabled').isChecked(), false)
  await navigateHub('overview')
  await hubControl('overview-memory').click()
  await expectSettings('workspaces')
  await hubControl('search-all').click()
  await hub().locator('.mb-command input').fill(t('auto.memory'))
  await hubControl('hit').getByText(t('modelsAndLimits'), { exact: true }).click()
  await expectSettings('models')
  assert.equal(await hub().locator('.mb-bookcase').count(), 0, 'Memory settings open independently of the library')
  await hubControl('search-all').click()
  for (const key of ['hub.overview', 'skills.library', 'prefs.assistant', 'prefs.apps'])
    await hub().getByRole('option', { name: t(key) + ' ' + t('hub.bot'), exact: true }).waitFor()
  if (mode === 'web') {
    for (const key of ['mobile.title', 'mobile.awake'])
      assert.equal(await hubControl('hit').getByText(t(key), { exact: true }).count(), 0)
  }
  await hub().locator('.mb-command input').fill(t('hub.bot'))
  await hub().getByRole('option', { name: t('prefs.assistant') + ' ' + t('hub.bot'), exact: true }).click()
  await expectSettings('general')
  await navigateHub('overview')
  await page.keyboard.press(process.platform === 'darwin' ? 'Meta+k' : 'Control+k')
  await hub().locator('.mb-command input').waitFor()
  await page.keyboard.press('Escape')
  await hub().locator('.mb-command').waitFor({ state: 'detached' })
  await hubControl('overview-event').first().click()
  await hubControl('activity-detail').waitFor()
  await hubControl('activity-close').click()
  await hubControl('report-runs').click()
  await hubControl('run-order').waitFor()
  assert.equal(await hubControl('run-status').and(page.locator('[aria-pressed=true]')).getAttribute('data-status'), 'all')
  await hubControl('run-order').selectOption('total')
  await hubControl('run-order').selectOption('time')
  await screenshot(hub(), 'activity-runs')
  // A search result targets an operation ID even when model runs are active.
  await hubControl('search-all').click()
  await hub().locator('.mb-command input').fill('example-provider')
  await hubControl('hit').filter({ hasText: t('journal.title') }).click()
  await hubControl('activity-detail').getByText('example-provider / example-small').waitFor()
  await hubControl('activity-close').click()
  await hubControl('report-runs').click()
  await hubControl('overview').click()
  await hubControl('overview-browse').click()
  await hub().locator('.mb-shelf .mb-folders').waitFor()
  await hub().locator('.mb-paper .mb-summary').waitFor()
  await hubControl('nav-general').waitFor()
  assert.equal(await memoryPanel().getAttribute('aria-current'), 'page')
  assert.equal(await hub().locator('.mb-explorer .mb-search input:visible').count(), 1)
  assert.equal(await hub().locator('.mb-hub-content').getByRole('button', { name: t('modelsAndLimits'), exact: true }).count(), 0)
  assert.equal(await hubControl('auto-organize').count(), 0)
  assert.equal(await hubControl('library').getAttribute('aria-current'), 'page')
  assert.equal(await hubControl('hub-back').count(), 0)
  return hub()
}
async function backFromHub() {
  await navigateHub('hub-back')
  await hub().waitFor({ state: 'hidden' })
}
async function openSettings(page) {
  const direct = page.getByRole('button', { name: settingsName })
  const accountMenu = page.getByRole('button', { name: /^(Account menu|账号菜单)$/ })
  await direct.or(accountMenu).filter({ visible: true }).first().waitFor()
  if (await accountMenu.isVisible()) {
    await accountMenu.click()
    await page.getByRole('menuitem', { name: /^(Settings|设置)/ }).click()
  } else {
    await direct.click()
  }
  return settingsDialog()
}
async function closeSettings(dialog) {
  await dialog.getByRole('button', { name: /^(Close|关闭)$/ }).click()
  await dialog.waitFor({ state: 'hidden' })
}
async function setHostLanguage(page, language = lang) {
  const settings = await openSettings(page)
  await settings.getByRole('button', { name: /^(General|通用设置)$/ }).click()
  await settings.getByRole('button', { name: /^(English|中文)$/ }).click()
  await page.getByRole('menu').getByText(language === 'zh' ? '中文' : 'English', { exact: true }).click()
  await page.waitForFunction(language => document.documentElement.lang.startsWith(language), language)
  const oldEntry = /^(Memory & assistant|记忆与助手|CoBot)$/
  assert.equal(await settings.getByRole('navigation').getByRole('button', { name: oldEntry }).count(), 0)
  await closeSettings(settings)
}
async function screenshot(locator, name, options = {}) {
  const destination = process.env.DSH_COBOT_UI_SCREENSHOTS
  if (!destination) return
  mkdirSync(destination, { recursive: true })
  await locator.screenshot({ animations: 'disabled', ...options, path: join(destination, name + '-' + lang + '.png') })
}

async function expandReceipt(container, count, name, reopened = false) {
  const receipt = container.locator('.mb-receipt:visible')
  const toggle = receipt.locator('button[data-memory="receipt"]')
  const sources = receipt.locator('button[data-memory="receipt-source"]:visible')
  await toggle.waitFor()
  await toggle.getByText(t('receiptTitle'), { exact: true }).waitFor()
  await toggle.locator('img.mb-cobot-mark').evaluate(img => img.decode())
  // Returning from the management panel may reuse the original turn.
  if (reopened && await toggle.getAttribute('aria-expanded') === 'true') await toggle.click()
  assert.equal(await sources.count(), 0, 'Memory receipts start collapsed')
  await toggle.click()
  await sources.first().waitFor()
  const automatic = page.locator('small').filter({ hasText: t('receiptAutomatic') })
  const explicit = sources.filter({ hasNot: automatic })
  assert.equal(await explicit.count(), count, 'Each explicitly consulted or saved source should appear once')
  if (name === 'receipt') {
    assert.equal(await sources.filter({ has: automatic }).count(), 1, 'The injected personal summary is separately labelled')
    await sources.filter({ has: automatic }).getByText(t('summary'), { exact: true }).waitFor()
  }
  await screenshot(receipt, name)
  return explicit
}

async function verifyChatProgress(message, tool, name) {
  const progress = message.locator('.mb-progress')
  const toggle = progress.locator('button[data-memory="chat-progress"]')
  const calls = progress.locator('.mb-progress-list li[data-tool="' + tool + '"]')
  assert.equal(await toggle.getAttribute('aria-expanded'), 'false', 'Tool details start collapsed')
  await expand(toggle)
  await calls.first().waitFor()
  if (tool === 'cobot_task') {
    await calls.getByText(t('chatProgress.task.start'), { exact: true }).first().waitFor()
    await calls.getByText(t('chatProgress.task.delegate'), { exact: true }).first().waitFor()
  }
  assert.doesNotMatch(await progress.innerText(), /SUMMARY\.md|taskId/, 'Tool arguments stay private')
  await screenshot(message, name)
  await expand(toggle, false)
  await calls.first().waitFor({ state: 'hidden' })
}

async function answerTail(text) {
  const answer = page.locator('[data-chat-turn]').filter({ has: page.getByText(text, { exact: true }) }).first()
  const turn = await answer.getAttribute('data-chat-turn')
  assert.match(turn, /^\d+$/)
  return page.locator('[data-turn-tail="' + turn + '"]')
}

// Give the host a chance to start its sidebar transition after a viewport resize.
async function waitForViewportLayout() {
  await page.evaluate(async () => {
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    await Promise.allSettled(document.getAnimations().filter(a => a instanceof CSSTransition).map(a => a.finished))
  })
}
async function narrow(selector, name, minWidth = 360) {
  await waitForViewportLayout()
  await page.waitForFunction(({ selector, minWidth }) => {
    const node = document.querySelector(selector)
    const box = node?.getBoundingClientRect()
    return box && box.width > minWidth && box.right <= innerWidth + 1 && node.scrollWidth <= node.clientWidth + 1 &&
      node.contains(document.elementFromPoint(box.left + 12, box.top + box.height / 2))
  }, { selector, minWidth }, { timeout: 4000 })
  await screenshot(page.locator(selector), name)
}

async function chatOverview(chat) {
  const toggle = chat.locator('.mb-chat-main [data-memory=chat-info]')
  const overview = chat.locator('.mb-crew-overview:visible')
  if (await toggle.getAttribute('aria-expanded') !== 'true') await toggle.click()
  await overview.waitFor()
  return overview
}
async function chatSettings(chat) {
  const overview = await chatOverview(chat)
  await overview.locator('[data-memory=chat-settings]').click()
}
async function verifyChatLayout(chat) {
  const wide = await chat.evaluate(node => node.clientWidth >= 744)
  await chat.locator('.mb-crew-overview').waitFor({ state: wide ? 'visible' : 'hidden' })
  const main = chat.locator('.mb-chat-main')
  assert.equal(await main.locator('[data-memory=chat-info]').getAttribute('aria-expanded'), String(wide))
  assert.deepEqual(await main.locator('.mb-chat-actions button').evaluateAll(nodes => nodes.map(n => n.dataset.memory)),
    ['chat-activity', 'chat-info'])
  const metrics = await main.evaluate(node => {
    const header = node.querySelector('header')
    const { left, width } = header.getBoundingClientRect()
    const portrait = header.querySelector('.mb-avatar').getBoundingClientRect()
    const rooms = header.querySelector('[data-memory=chat-rooms]').getBoundingClientRect()
    const title = header.querySelector('h2').getBoundingClientRect()
    const actions = header.querySelector('.mb-chat-actions button').getBoundingClientRect()
    const field = node.querySelector('.mb-composer textarea').getBoundingClientRect()
    const toolbar = node.querySelector('.mb-compose-bar').getBoundingClientRect()
    return { delta: portrait.left + portrait.width / 2 - left - width / 2, gap: actions.left - portrait.right,
      ordered: rooms.right <= title.left + 1 && title.right <= portrait.left + 1,
      rows: toolbar.top - field.bottom }
  })
  assert.ok(metrics.ordered && Math.abs(metrics.delta) <= 1 && metrics.gap >= 0 && metrics.rows >= 0, JSON.stringify(metrics))
}

// Reproduce the available CoBot content width, regardless of DSH's sidebar
// width. Start with the sidebar visible even when coming from a phone layout.
async function sizeTaskBoard(chat) {
  let width = 1280
  for (let i = 0; i < 4; i++) {
    await page.setViewportSize({ width, height: 820 })
    await waitForViewportLayout()
    const delta = 938 - (await chat.boundingBox()).width
    if (Math.abs(delta) <= 1) return
    width = Math.round(width + delta)
  }
  assert.fail('Expected 938px for CoBot, got ' + (await chat.boundingBox()).width)
}

async function verifyTaskSplit(chat) {
  await chat.locator('[data-memory=task-resize]').waitFor()
  // On a wide-to-wide resize the handle stays visible. Let ResizeObserver
  // and React commit the new panel width before measuring either pane.
  await chat.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  // The panel slides in on first mount unless reduced motion is enabled.
  await chat.locator('.mb-activity-layer').evaluate(el =>
    Promise.allSettled([...el.getAnimations(), ...el.querySelector('.mb-activity-layer .mb-activity').getAnimations()].map(a => a.finished)))
  const layout = await chat.evaluate(node => {
    const main = node.querySelector('.mb-chat-main')
    const activity = node.querySelector('.mb-activity-layer .mb-activity')
    const editor = main.querySelector('.mb-composer textarea').getBoundingClientRect()
    const shell = node.getBoundingClientRect()
    const left = main.getBoundingClientRect()
    const right = activity.getBoundingClientRect()
    const containers = node.querySelectorAll('.mb-chat-main, .mb-activity, .mb-activity-heading, .mb-center-nav, ' +
      '.mb-center-board, .mb-center-detail, .mb-center-info, .mb-center-actions, .mb-worktrees, .mb-tree-actions')
    return {
      shell: shell.width, chat: left.width, board: right.width, gap: right.left - left.right,
      interactive: !main.inert && activity.getAttribute('aria-modal') !== 'true' &&
        editor.width > 0 && editor.right <= right.left && right.right <= shell.right + 1,
      overflow: [node, ...containers].filter(el => el.clientWidth && el.scrollWidth > el.clientWidth + 1)
        .map(el => [el.className, el.clientWidth, el.scrollWidth]),
    }
  })
  const expected = Math.min(layout.shell * .56, 798)
  assert.ok(layout.interactive && Math.abs(layout.gap) <= 1 && layout.chat >= 340 &&
    Math.abs(layout.board - expected) <= 6 && layout.board <= layout.shell * .6, JSON.stringify(layout))
  assert.deepEqual(layout.overflow, [])
  return layout
}

// Exercise every desktop connection form without starting listeners or
// sending any credentials. Leaving a mode must discard its consent and token.
async function verifyMobileSettings() {
  await settingsTab('mobile')
  const field = key => hubControl('mobile-' + key)
  async function select(kind) {
    await field('mode-' + kind).click()
    await hub().locator('[data-mobile="' + kind + '"] .mb-mobile-setup').waitFor()
    assert.equal(await hub().locator('.mb-mobile-choices button').count(), 3)
    assert.equal(await hub().locator('.mb-mobile-setup .mb-mobile-diagram[data-route="' + kind + '"]').count(), 1)
    assert.equal(await field('awakeMode').count(), 0)
    assert.equal(await field('mode-' + kind).getAttribute('aria-pressed'), 'true')
    assert.equal(await field('invite').count(), 0)
    assert.equal(await field('stopAll').count(), 0)
  }
  await select('lan')
  assert.equal(await field('certPath').count(), 0)
  assert.equal(await field('keyPath').count(), 0)
  await screenshot(hub(), 'mobile-settings')
  await hubControl('tab-power').click()
  await expectSettings('power')
  await field('awakeMode').waitFor()
  assert.equal(await hub().locator('.mb-mobile-choices:visible').count(), 0)
  await hubControl('tab-mobile').click()
  await expectSettings('mobile')
  await select('lan')
  if (await field('startLan').count()) {
    const advanced = hub().locator('.mb-mobile-advanced > summary')
    await advanced.click()
    assert.ok(await field('address').inputValue())
    await field('manual').check()
    for (const name of ['hostname', 'certPath', 'keyPath']) await field(name).waitFor()
    assert.ok(await field('startLan').isDisabled())
    await field('manual').uncheck()
    await advanced.click()
  } else await hub().getByText(t('mobile.lan_address')).waitFor()
  await select('tunnel')
  if (await field('startTunnel').count()) {
    assert.ok(await field('startTunnel').isDisabled())
    assert.equal(await field('minutes').count(), 0)
    await field('consent').check()
    assert.ok(await field('startTunnel').isEnabled())
  } else await hub().getByText(t('mobile.tunnel_unsupported')).waitFor()
  await screenshot(hub(), 'mobile-tunnel-settings')
  await select('relay')
  if (await field('relayEnterManually').count()) await field('relayEnterManually').click()
  assert.ok(await field('startRelay').isDisabled())
  assert.equal(await field('relayToken').getAttribute('type'), 'password')
  assert.equal(await field('relayMinutes').count(), 0)
  await field('relayUrl').fill('https://example.invalid')
  await field('relayToken').fill('invalid')
  for (const key of ['relayUrl', 'relayToken']) assert.equal(await field(key).getAttribute('aria-invalid'), 'true')
  await field('relayConsent').check()
  assert.ok(await field('startRelay').isDisabled())
  await field('relayUrl').fill('wss://relay.example.org/v1/link')
  assert.equal(await field('relayConsent').isChecked(), false)
  await select('lan')
  await select('relay')
  if (await field('relayEnterManually').count()) await field('relayEnterManually').click()
  assert.equal(await field('relayToken').inputValue(), '')
  assert.equal(await field('relayConsent').isChecked(), false)
  await screenshot(hub(), 'mobile-relay-settings')
  await select('lan')
  await hubControl('search-all').click()
  await hub().locator('.mb-command input').fill(t('mobile.mode.relay'))
  await hubControl('hit').getByText(t('mobile.mode.relay'), { exact: true }).click()
  await expectSettings('mobile')
  await field('mode-relay').and(page.locator('[aria-pressed=true]')).waitFor()
}

async function verifyWelcome() {
  await launcher().click()
  const assistantGroup = page.locator('.mb-launch-label:visible')
  await assistantGroup.waitFor()
  await assistantGroup.getByText(t('assistantGroup'), { exact: true }).waitFor()
  await memoryPanel().waitFor()
  await memoryPanel().locator('svg[stroke="currentColor"]').waitFor()
  const panels = await page.locator('nav button[aria-describedby]').evaluateAll(nodes => nodes.map(n => n.ariaLabel))
  const index = panels.indexOf('CoBot')
  assert.ok(index >= 0, 'CoBot is a native sidebar panel')
  const schedule = panels.findIndex(name => /^(Automation tasks|自动化任务)$/.test(name))
  const review = panels.findIndex(name => /^(Code review|代码评审)$/.test(name))
  if (schedule >= 0) assert.ok(schedule < index)
  if (review >= 0) assert.ok(review > index)
  const chat = page.locator('.mb-chat')
  const start = chat.locator('[data-memory="start-cobot"]')
  const input = chat.locator('.mb-chat-main .mb-composer textarea')
  await input.waitFor()
  assert.ok(await input.isEditable(), 'A fresh install is ready to chat')
  await chat.locator(`.mb-chat-main header [data-avatar="${defaultAvatar}"]`).waitFor()
  assert.equal(await start.count(), 0)
  assert.equal(await chat.locator('[data-memory="chat-example"]').count(), 3)
  await screenshot(page, 'cobot-welcome')
  const quickAccess = page.getByRole('button', { name: t('panelGroup'), exact: true })
  const panelList = page.locator('nav').filter({ has: page.locator('button[aria-label="CoBot"]') })
  await expand(quickAccess, false)
  await panelList.waitFor({ state: 'hidden' })
  await launcher().waitFor()
  await page.getByText(conversation, { exact: true }).first().waitFor()
  await screenshot(page, 'quick-access-collapsed')
  const toggleSidebar = page.locator('[data-sidebar-toggle]:visible')
  await toggleSidebar.click()
  await page.locator('.mb-launch[data-wide=false]:visible').waitFor()
  assert.equal(await assistantGroup.count(), 0)
  assert.equal(await quickAccess.count(), 0)
  // macOS hides the rail and supplies an opener next to the window controls.
  const opener = page.locator('[data-sidebar-opener]:visible')
  if (await opener.isVisible()) await opener.click()
  else {
    await memoryPanel().locator('svg[stroke="currentColor"]').waitFor()
    await launcher().waitFor()
    await toggleSidebar.click()
  }
  await assistantGroup.waitFor()
  assert.equal(await quickAccess.getAttribute('aria-expanded'), 'false')
  await quickAccess.press('Enter')
  await panelList.waitFor()
  await memoryPanel().waitFor()
  const overview = await chatOverview(chat)
  assert.equal(await overview.locator('[data-memory=crew-capabilities]').innerText(), t('crew.capabilities'))
  assert.deepEqual(await overview.locator('.mb-crew-capability').evaluateAll(nodes => nodes.map(n => n.dataset.id)),
    ['workspaces', 'connectors', 'skills', 'automations'])
  await expand(overview.locator('[data-memory=crew-workspaces]'))
  const grants = overview.locator('[data-memory="workspace-grant"]')
  await grants.nth(1).waitFor()
  assert.equal(await grants.and(page.locator(':not(:checked)')).count(), 0, 'All workspaces are granted by default')
  await expand(overview.locator('[data-memory=crew-connectors]'))
  await overview.locator('[data-memory="room-connector"]').first().waitFor()
  await expand(overview.locator('[data-memory=crew-workspaces]'), false)
  await expand(overview.locator('[data-memory=crew-connectors]'), false)
  await expand(overview.locator('[data-memory=crew-skills]'))
  const save = overview.locator('[data-memory=crew-save-skills]')
  const avatar = overview.locator('input[name=skillIds][value="bundled:cobot-avatar-creator"]')
  await avatar.check()
  await save.click()
  await save.waitFor({ state: 'hidden' })
  await avatar.and(page.locator(':checked')).waitFor()
  await screenshot(overview, 'assistant-skills')
  await avatar.uncheck()
  await save.click()
  await save.waitFor({ state: 'hidden' })
  await avatar.and(page.locator(':not(:checked)')).waitFor()
  await chatSettings(chat)
  await expectSettings('general')
  const enabled = hubControl('cobotEnabled')
  assert.ok(await enabled.isChecked(), 'CoBot is on by default')
  // Check the untouched profile before exercising CoBot's off/on cycle.
  await settingsTab('appearance')
  await hubControl('avatar-' + defaultAvatar).and(page.locator('[aria-pressed=true]')).waitFor()
  if (nativePet) await hubControl('desktopPet').and(page.locator(':checked:enabled')).waitFor()
  else assert.equal(await hubControl('desktopPet').count(), 0)
  if (mode === 'desktop') await verifyMobileSettings()
  else assert.equal(await hubControl('nav-mobile').count(), 0)
  await settingsTab('workspaces')
  await hubControl('project').first().waitFor()
  assert.equal(await hubControl('workspace-grant').count(), 0, 'Project memory is separate from bot permissions')
  await settingsTab('apps')
  await hubControl('connector-grant').first().waitFor()
  assert.equal(await hubControl('connector-grant').and(page.locator(':checked')).count(), 0, 'No default connector grants')
  await settingsTab('general')
  await enabled.click()
  await hubControl('confirm-disable-cobot').click()
  await enabled.and(page.locator(':not(:checked)')).waitFor()
  await navigateHub('open-chat')
  await start.waitFor()
  assert.equal(await input.count(), 0)
  assert.equal(await chat.locator('.mb-feature').count(), 3)
  await start.click()
  await expectSettings('general')
  assert.equal(await hub().locator('.mb-bookcase').count(), 0, 'Direct setup loads the library only on demand')
  assert.equal(await hubControl('project-scopes').count(), 0, 'General settings do not load the workspace matrix')
  assert.equal(await enabled.isChecked(), false, 'Opening CoBot settings must not enable it')
  assert.equal(await hubControl('hub-back').count(), 0)
  await screenshot(hub(), 'cobot-setup')
  assert.equal(await hubControl('main-permissions').and(page.locator(':enabled')).count(), 0, 'Workspace grants require enabling CoBot')
  await settingsTab('models')
  assert.equal(await hub().locator('.mb-bookcase').count(), 0, 'Opening memory settings does not load any files')
  assert.equal(await hubControl('enabled').isChecked(), true, 'Memory is independent of assistant setup')
  await settingsTab('workspaces')
  await hubControl('project').first().and(page.locator(':enabled')).waitFor()
  await settingsTab('apps')
  await hub().locator('.mb-settings').filter({ hasText: t('prefs.enableApps') }).waitFor()
  assert.equal(await hubControl('connector-grant').count(), 0)
  await settingsTab('appearance')
  await hub().locator('.mb-settings').filter({ hasText: t('enableForAppearance') }).waitFor()
  assert.equal(await hub().locator('.mb-avatars').count(), 0)
  await navigateHub('open-chat')
  await start.waitFor()
  await sidebarPanel(/^(Plugins|插件)$/).click()
  await page.locator('[data-plugin-package="dsh-cobot"]').getByText('CoBot', { exact: true }).click()
  const detail = page.locator('[data-plugin-detail="dsh-cobot"]')
  const open = detail.locator('[data-memory="open-hub"]')
  await open.waitFor()
  await screenshot(page, 'plugin-detail')
  await open.click()
  await hubControl('overview-page').waitFor()
  assert.equal(await memoryPanel().getAttribute('aria-current'), 'page')
  await settingsTab('workspaces')
  assert.equal(await hubControl('open-chat').count(), 0, 'Plugin details have one return route')
  await backFromHub()
  await open.waitFor()
  await openExample(page)
  if (mode === 'desktop') {
    const support = await page.evaluate(() => ({ desktop: 'dshDesktop' in window, permission: window.Notification?.permission }))
    console.log('Desktop notification support', support)
  }
}

// Use the installed package's file format in the throwaway profile. The real
// background extractor waits for two minutes of inactivity before writing.
async function verifyLibrary(moduleRoot, profile, { sessionId, workspaceId, archiveSessionId, archiveWorkspaceId }) {
  const { State } = require(join(moduleRoot, 'dist/state.js'))
  const { ActivityLog } = require(join(moduleRoot, 'dist/activity.js'))
  const { Files } = require(join(moduleRoot, 'dist/files.js'))
  const { Projects } = require(join(moduleRoot, 'dist/domain.js'))
  const state = new State(profile)
  try {
    const files = new Files(state)
    const projects = new Projects(state)
    const project = projects.resolve(repo).id
    const archiveProject = projects.resolve(archive).id
    const source = seq => ({ sessionId, start: seq, end: seq, time: Date.now() - seq * 3600000,
      origin: 'user', provider: 'ui-offline' })
    const title = copy('默认用中文回复，先给结论，再说明理由。', 'Reply in English by default. Start with the conclusion, then explain why.')
    const personal = '- ' + title
    const revised = copy('每次给出一个可操作的建议。', 'Give one actionable recommendation.')
    const candidate = copy('可能偏好周报按主题分组', 'May prefer weekly reports grouped by topic')
    const evidence = copy('本周的进展按主题分组吧。', 'Group this week’s updates by topic.')
    const topic = copy('Git 提交规范', 'Git commit conventions')
    const note = copy('预览环境使用独立域名。', 'Use a separate domain for previews.')
    const edited = copy('预览环境只允许团队访问。', 'Restrict previews to team members.')
    const recent = copy('提交信息的签名规范', 'Signing commit messages')
    const older = copy('旧页面迁移', 'Page migration')
    files.publish(files.view('global'), personal)
    const signature = copy('提交时附上用户签名', 'Add the author’s signature to commits')
    const latest = files.append(project, 'session', source(2), recent + '\n\n' + signature)
    files.publish(files.view(project), signature)
    const savedNote = files.append(project, 'note', source(4), signature)
    const summary = [
      '## ' + topic,
      copy('- 每次提交都要在提交信息末尾附上用户签名。\n- 正文和签名之间留一个空行。',
        '- Sign every commit at the end of the message.\n- Leave a blank line before the signature.'),
      '```\n' + copy('修复文章列表的分页问题\n\nSigned-off-by: <姓名> <邮箱>',
        'Fix pagination in the article list\n\nSigned-off-by: <name> <email>') + '\n```',
    ].join('\n\n')
    files.publish(files.view(project), summary)
    const activity = new ActivityLog({ state, writable: () => true })
    activity.record(() => ({ kind: 'extract', scope: project, started: Date.now() - 60000,
      sources: [latest.source], turns: 3, summaries: 1 }))
    activity.record(() => ({ kind: 'organize', scope: project, started: Date.now() - 1000,
      sources: [latest.source], summaries: 1, notes: 1, changed: true, status: 'partial',
      code: 'model_not_configured', paused: true, route: { provider: 'example-provider', model: 'example-small' } }))
    // Exercise real server pagination without changing the example conversation or search results.
    const archived = copy('归档文档', 'Archived document')
    for (let i = 1; i <= 31; i++) {
      files.append(archiveProject, 'session', { ...source(i), sessionId: archiveSessionId, project: archiveProject },
        archived + ' ' + String(i).padStart(2, '0'))
    }
    const completed = files.append(archiveProject, 'session', { ...source(32), sessionId: archiveSessionId,
      project: archiveProject }, archived + ' 32')
    files.publish(files.view(archiveProject), '# ' + archived, { archive: new Map([[completed.path, 'history']]) })

    const library = hub().locator('.mb-shelf')
    const paper = library.locator('.mb-paper')
    const folders = library.locator('.mb-folders')
    const search = hub().locator('.mb-explorer .mb-search input')
    const control = hubControl
    const fileActions = new Set(['context', 'history', 'viewAll', 'source', 'locate', 'forget', 'discard'])
    async function click(key) {
      if (navigation.includes(key)) return navigateHub(key)
      if (fileActions.has(key)) await expand(paper.locator('[data-memory="more"]:visible'))
      await control(key).click()
    }
    const shown = text => paper.getByText(text).filter({ visible: true }).first().waitFor()
    const workspace = control('workspace').filter({ hasText: 'bblog' })
    const branch = folders.locator('[data-branch="' + workspaceId + '"]')
    const summaryFile = branch.locator('[data-memory="summary"]')
    const sessionFolder = branch.locator('[data-memory="folder"][data-kind="session"]')
    const notesFolder = branch.locator('[data-memory="folder"][data-kind="notes"]')
    const sessionFile = branch.locator('[data-memory="file"]').filter({ hasText: recent })
    const entries = control('entry')
    const reference = control('reference').filter({ hasText: recent })
    const detail = paper.locator('.mb-detail')
    async function checkSessionDetail() {
      await detail.getByText(recent, { exact: false }).first().waitFor()
      assert.equal(await control('edit').count(), 0, 'Session summaries are read only')
      assert.equal(await detail.locator('.mb-prose p').first().evaluate(node => getComputedStyle(node).fontSize), '15px')
      const info = detail.locator('[data-memory="file-info"]')
      await info.locator('[data-memory="copy-path"]').waitFor()
      const path = info.locator('[data-memory="path"]')
      const full = await path.getAttribute('title')
      assert.ok(full.endsWith(latest.path))
      await expand(path)
      assert.equal(await info.locator('.mb-full-path').innerText(), full, 'File details reveal the complete path')
      await screenshot(library, 'session-detail')
      await click('back')
      await detail.waitFor({ state: 'hidden' })
    }
    async function confirm(action) {
      await click(action)
      await click('confirm')
      await control('confirm').waitFor({ state: 'hidden' })
    }
    async function edit(value) {
      await click('edit')
      const editor = paper.locator('.mb-editor textarea')
      await editor.fill(value)
      await workspace.click()
      await library.locator('.mb-edit-warning').waitFor()
      assert.equal(await editor.inputValue(), value, 'Changing files cannot discard a draft')
      await settingsTab('workspaces')
      await returnToLibrary()
      await editor.waitFor()
      assert.equal(await editor.inputValue(), value, 'Switching modes preserves unsaved memory edits')
      await click('save')
      await editor.waitFor({ state: 'hidden' })
      await shown(value)
    }
    // The independent management panel is available even with CoBot turned off.
    await openHub()
    await shown(topic)
    await hubControl('search-all').click()
    const command = hub().locator('.mb-command input')
    await command.fill(recent)
    await hubControl('hit').filter({ hasText: recent }).first().waitFor()
    await screenshot(page, 'global-search')
    await command.press('Enter')
    await checkSessionDetail()
    await summaryFile.click()
    await shown(topic)
    await shown('Signed-off-by:')
    await paper.locator('.mb-summary .mb-toolbar [data-memory="path"]').filter({ hasText: 'SUMMARY.md' }).waitFor()
    assert.equal(await paper.locator('.mb-recent, .mb-summary-heading').count(), 0)
    assert.equal(await settingsDialog().count(), 0)
    assert.equal(await workspace.getAttribute('aria-expanded'), 'true')
    assert.ok(await workspace.getAttribute('aria-current'))
    await summaryFile.filter({ hasText: 'SUMMARY.md' }).waitFor()
    assert.ok(await branch.evaluate(el => {
      const toggle = el.querySelector('[data-memory=expand]').getBoundingClientRect()
      const label = el.querySelector('[data-memory=workspace]').getBoundingClientRect()
      return Math.abs(toggle.y - label.y) < 2 && label.width > 100
    }), 'The disclosure arrow and workspace name share one line')
    await sessionFolder.filter({ hasText: '1' }).waitFor()
    await notesFolder.filter({ hasText: '1' }).waitFor()
    assert.equal(await entries.count(), 0, 'The file view only renders its Markdown')
    await control('personal').waitFor()
    assert.ok(await library.evaluate(node => node.clientWidth > 730), 'Wide panel has room for the project list')
    const [treeBox, pageBox] = await Promise.all([folders.boundingBox(), paper.boundingBox()])
    assert.ok(treeBox.width > 160 && treeBox.x + treeBox.width <= pageBox.x + 1, 'Tree and document sit side by side')
    await screenshot(hub(), 'hub')
    await screenshot(page, 'hub-full')
    await screenshot(page, 'library')
    await click('viewAll')
    await shown(signature)
    await shown(recent)
    assert.equal(await entries.count(), 2)
    await click('back')
    await click('edit')
    const editor = paper.locator('.mb-editor textarea')
    assert.equal(await editor.inputValue(), summary, 'Editing starts with the Markdown source')
    await editor.fill(revised)
    await click('overview')
    await control('overview-scope').first().click()
    await control('overview-page').getByText(t('journal.editing')).waitFor()
    await returnToLibrary()
    assert.equal(await editor.inputValue(), revised, 'Workspace shortcuts cannot replace a hidden draft')
    await click('cancel')
    await shown(topic)
    assert.equal(files.view(project).summary, summary)
    if (mode === 'web') await verifySkills(moduleRoot, profile, project, source(2))
    else await verifyDesktopSkills()
    await click('activity')
    await click('report-operations')
    await control('activity-days').selectOption('30')
    await control('activity-source').selectOption('memory')
    const journal = control('activity-entry')
    await journal.nth(1).waitFor()
    const marks = await journal.locator('.mb-journal-node svg').evaluateAll(nodes => nodes.map(n => n.innerHTML))
    assert.equal(marks.length, 2)
    assert.equal(marks[0], marks[1], 'All memory activities share the system icon')
    await screenshot(hub(), 'activity-memory')
    await journal.and(page.locator('[data-kind=organize]')).click()
    const failedActivity = control('activity-detail')
    await failedActivity.getByText(t('memoryFailure.model_not_configured')).first().waitFor()
    await failedActivity.getByText(t('journal.paused')).waitFor()
    await failedActivity.getByText('example-provider / example-small').waitFor()
    await screenshot(hub(), 'activity-failure')
    await click('activity-close')
    for (const enabled of [false, true]) {
      await click('activity-enabled')
      await until(() => state.get('activityEnabled', true) === enabled, 'recording switch')
      await control('activity-enabled').and(page.locator(enabled ? ':checked' : ':not(:checked)')).waitFor()
      assert.equal(await journal.count(), 2, 'The switch does not remove existing records')
    }
    await journal.and(page.locator('[data-kind=extract]')).click()
    await click('activity-library')
    await checkSessionDetail()
    await summaryFile.click()
    await shown(topic)
    // Include idle days in this throwaway profile without inventing model calls.
    state.set('usageSince', '2000-01-01')
    await click('usage')
    await control('report-scope-all').and(page.locator('[aria-pressed=true]')).waitFor()
    assert.equal(await control('report-by-bot').getAttribute('aria-pressed'), 'true')
    await click('report-by-room')
    assert.equal(await control('report-by-room').getAttribute('aria-pressed'), 'true')
    await click('report-by-bot')
    await click('report-diagnostics')
    await control('usage-project').waitFor()
    assert.equal(await control('usage-7').getAttribute('aria-pressed'), 'true')
    assert.equal(await library.locator('.mb-paper:visible, .mb-settings:visible, .mb-folders:visible').count(), 0)
    for (const name of ['usage-memory', 'usage-cobot']) {
      assert.ok((await control(name).locator('h3').innerText()).includes(t('usage.days7')))
      await control(name).locator('strong').waitFor()
    }
    const days = library.locator('.mb-use-day')
    assert.equal(await days.count(), 7)
    const ring = library.locator('.mb-use-donut')
    const chartBox = await ring.boundingBox()
    const tableBox = await library.locator('.mb-use-table').boundingBox()
    assert.ok(chartBox.x + chartBox.width <= tableBox.x, 'The purpose chart sits to the left of the table')
    await page.mouse.move(chartBox.x + chartBox.width * .9, chartBox.y + chartBox.height / 2)
    await control('usage-project').and(page.locator('[data-highlight=true]')).waitFor()
    await page.mouse.down()
    await page.mouse.up()
    await control('usage-drawer').getByText(t('usage.project'), { exact: true }).waitFor()
    await click('usage-close')
    assert.ok((await control('usage-compaction').boundingBox()).height < 100,
      'An empty category keeps its request count below the label')
    await click('usage-cobot')
    assert.equal(await control('usage-cobot').getAttribute('aria-pressed'), 'true')
    await click('usage-sum')
    await days.first().click()
    await click('usage-clear-day')
    await click('usage-by-day')
    assert.equal(await ring.count(), 0)
    assert.equal(await library.locator('[data-memory^="usage-date-"]').count(), 7)
    await click('usage-by-purpose')
    await library.locator('.mb-usage-scroll').evaluate(node => { node.scrollTop = 0 })
    await screenshot(hub(), 'usage')
    const usageDrawer = control('usage-drawer')
    await click('usage-project')
    await usageDrawer.waitFor()
    assert.match(await usageDrawer.textContent(), /10,000/)
    assert.match(await usageDrawer.textContent(), /bblog/)
    await screenshot(page, 'usage-project')
    await page.keyboard.press('Escape')
    await usageDrawer.waitFor({ state: 'hidden' })
    await click('usage-1')
    assert.equal(await control('usage-1').getAttribute('aria-pressed'), 'true')
    await days.first().waitFor({ state: 'detached' })
    assert.ok((await control('usage-cobot').locator('h3').innerText()).includes(t('usage.today')))
    for (const key of ['usage-help', 'usage-project']) {
      await click(key)
      await usageDrawer.waitFor()
      await click('usage-close')
      await usageDrawer.waitFor({ state: 'hidden' })
      assert.equal(await control('usage-1').getAttribute('aria-pressed'), 'true')
    }
    await click('usage-7')
    await returnToLibrary()
    await click('context')
    await shown(topic)
    await shown(title)
    const contextLink = scope => paper.locator('[data-memory="context-source"][data-scope="' + scope + '"]')
    await contextLink('global').filter({ hasText: 'global/SUMMARY.md' }).waitFor()
    await contextLink('project').filter({ hasText: 'SUMMARY.md' }).waitFor()
    await screenshot(library, 'library-context')
    await screenshot(page, 'preview-full')
    const available = control('available')
    assert.equal(await available.evaluate(node => node.open), false)
    await available.locator('summary').click()
    assert.equal(await available.evaluate(node => node.open), true)
    await click('back')
    await shown(topic)
    await control('more').waitFor()
    await verifySettings(workspaceId, archiveWorkspaceId)
    await shown(topic)

    // Add pending material, citations and an invalid file to this same isolated store.
    files.append('global', 'candidate', { ...source(1), project }, candidate + '\n\n> ' + evidence, false)
    files.publish(files.view('global'), personal)
    const previousSession = files.append(project, 'session', source(3), older)
    const map = copy('记忆地图', 'Memory map')
    files.publish(files.view(project), [
      summary, '## ' + map,
      '- `' + latest.path + '`' + copy(' · 检查提交签名。', ' · Check commit signatures.') +
        '\n- [' + older + '](' + previousSession.path + ')' + copy(' · 核对需要保留的旧链接。', ' · Links to preserve.'),
    ].join('\n\n'))
    files.edit(project, files.view(project).version, savedNote.path, note)
    const invalid = 'notes/missing-source.md'
    writeFileSync(join(state.directory, 'projects', project, invalid), 'Missing source metadata')
    await click('context')
    await shown(note)
    assert.equal(await paper.getByText(candidate).count(), 0)
    await contextLink('global').click()
    await control('learning').waitFor()
    await click('context')
    await contextLink('project').click()
    await reference.waitFor()
    await click('context')
    await contextLink('global').click()
    await shown(title)
    await control('learning').waitFor()
    assert.ok(await control('personal').getAttribute('aria-current'))
    await edit(revised)
    assert.equal(files.view('global').summary, revised)
    await click('history')
    await shown(title)
    await shown(revised)
    await screenshot(library, 'library-history')
    await confirm('restore')
    await paper.getByText(revised).waitFor({ state: 'hidden' })
    await shown(title)
    assert.equal(files.view('global').summary, personal)
    await click('learning')
    await control('entry').filter({ hasText: candidate }).click()
    await shown(evidence)
    await confirm('discard')
    await until(() => !files.view('global').entries.length, 'candidate removal')
    await control('learning').waitFor({ state: 'hidden' })
    assert.deepEqual(files.ranges('global'), [])

    if (mode === 'web') {
      const previous = page.viewportSize()
      await page.setViewportSize({ width: 1100, height: 800 })
      await control('collapse-nav').waitFor()
      await narrow('.mb-paper', 'library-medium', 235)
      await page.setViewportSize({ width: 470, height: 740 })
      await expand(control('menu'))
      await control('nav-general').waitFor()
      await verifyNavigationGroups()
      assert.ok(await hub().locator('.mb-hub-modes').evaluate(node => {
        const bounds = node.getBoundingClientRect()
        return [...node.querySelectorAll('button')].every(button => {
          const row = button.getBoundingClientRect()
          return row.top >= bounds.top - 1 && row.bottom <= bounds.bottom + 1 && row.right <= bounds.right + 1
        })
      }), 'Opening the menu at 470 × 740 exposes every Web destination')
      await screenshot(hub(), 'navigation-narrow')
      await page.keyboard.press('Escape')
      await control('menu').and(page.locator('[aria-expanded=false]')).waitFor()
      await control('search-all').click()
      await command.waitFor()
      await page.keyboard.press('Escape')
      await command.waitFor({ state: 'hidden' })
      await click('overview')
      await narrow('.mb-overview', 'overview-narrow', 235)
      await returnToLibrary()
      await control('explorer').waitFor()
      await narrow('.mb-hub', 'hub-narrow', 300)
      await narrow('.mb-paper', 'library-narrow', 235)
      await click('explorer')
      await workspace.waitFor()
      await screenshot(hub(), 'explorer-narrow')
      await workspace.click()
      await shown(topic)
      await reference.waitFor()
      await narrow('.mb-paper', 'library-project-narrow', 235)
      await click('explorer')
      await search.fill(recent)
      await search.press('Enter')
      await paper.getByRole('heading', { name: t('results', { query: recent }) }).waitFor()
      await entries.filter({ hasText: recent }).waitFor()
      assert.equal(await entries.count(), 1)
      await narrow('.mb-paper', 'search-narrow', 235)
      await settingsTab('models')
      await returnToLibrary()
      await entries.filter({ hasText: recent }).waitFor()
      assert.equal(await search.inputValue(), recent, 'The narrow menu preserves library search across memory settings')
      await click('activity')
      await control('activity-source').selectOption('all')
      await journal.first().click()
      await control('activity-detail').waitFor()
      await narrow('.mb-journal-scroll', 'activity-narrow', 235)
      await click('activity-close')
      await click('report-runs')
      await control('run-order').waitFor()
      await narrow('.mb-reports-scroll', 'activity-runs-narrow', 235)
      await click('report-operations')
      await click('usage')
      await control('usage-project').waitFor()
      await narrow('.mb-usage-scroll', 'usage-narrow', 235)
      await click('report-usage')
      await control('report-scope-all').waitFor()
      await narrow('.mb-reports-scroll', 'usage-report-narrow', 235)
      await click('report-diagnostics')
      await settingsTab('workspaces')
      await control('project-scopes').waitFor()
      await narrow('.mb-prefs-scroll', 'permissions-narrow', 235)
      await settingsTab('general')
      await narrow('.mb-hub', 'settings-narrow', 300)
      await control('main-permissions').click()
      await control('room-connector').first().waitFor()
      await narrow('.mb-room-access-body', 'assistant-permissions-narrow', 235)
      await control('connector-close').click()
      await page.setViewportSize({ width: 360, height: 700 })
      await narrow('.mb-prefs-scroll', 'assistant-small', 235)
      await settingsTab('limits')
      await narrow('.mb-prefs-scroll', 'limits-small', 235)
      await settingsTab('workspaces')
      await control('project').first().waitFor()
      await narrow('.mb-prefs-scroll', 'workspaces-small', 235)
      await page.setViewportSize({ width: 470, height: 740 })
      await settingsTab('models')
      await control('auto-organize').waitFor()
      await narrow('.mb-prefs-scroll', 'memory-settings-narrow', 235)
      await navigateHub('skills')
      await control('skillsEnabled').waitFor()
      await control('skill-bundled').first().waitFor()
      await narrow('.mb-skills', 'learning-narrow', 235)
      await settingsTab('apps')
      await narrow('.mb-prefs-scroll', 'apps-narrow', 235)
      await settingsTab('mcp')
      await control('mcpEnabled').waitFor()
      await narrow('.mb-prefs-scroll', 'mcp-narrow', 235)
      await settingsTab('appearance')
      await control('avatar-inkdot').waitFor()
      await narrow('.mb-hub', 'appearance-narrow', 300)
      assert.ok(await library.locator('.mb-prefs-scroll').evaluate(node => node.scrollWidth <= node.clientWidth + 1),
        'The narrow appearance page fits without horizontal scrolling')
      await returnToLibrary()
      await entries.filter({ hasText: recent }).waitFor()
      await click('explorer')
      await click('personal')
      await shown(title)
      await page.setViewportSize(previous)
      await control('explorer').waitFor({ state: 'hidden' })
    }
    await control('workspace').filter({ hasText: 'dsh-memory' }).click()
    await shown(archived)
    await click('viewAll')
    await entries.filter({ hasText: archived + ' 30' }).waitFor()
    assert.equal(await entries.count(), 30)
    assert.equal(await control('prevPage').isDisabled(), true)
    const offset = await paper.evaluate(node => {
      node.scrollTop = 300
      return node.scrollTop
    })
    assert.ok(offset > 0, 'The archive overflows the reading pane')
    await settingsTab('workspaces')
    await returnToLibrary()
    assert.equal(await paper.evaluate(node => node.scrollTop), offset, 'Reading position survives a settings visit')
    await click('nextPage')
    await entries.filter({ hasText: archived + ' 31' }).waitFor()
    assert.equal(await entries.count(), 1)
    assert.equal(await control('nextPage').isDisabled(), true)
    await click('prevPage')
    await entries.filter({ hasText: archived + ' 01' }).waitFor()
    await click('archive')
    await entries.filter({ hasText: completed.body }).getByText(t('archived'), { exact: true }).waitFor()
    assert.equal(await entries.count(), 1)
    await expand(folders.locator('[data-kind="archive"]'))
    await folders.getByText(completed.body, { exact: true }).waitFor()
    await workspace.click()
    await shown(topic)
    await reference.waitFor()
    assert.equal(await control('reference').count(), 2)
    assert.ok(!(await library.innerText()).includes(latest.path))
    await screenshot(library, 'library-project')
    const skipped = control('skipped')
    const skippedPath = skipped.getByText(invalid, { exact: false })
    assert.equal(await skippedPath.isVisible(), false, 'Skipped paths start collapsed')
    await skipped.locator('summary').click()
    await skippedPath.waitFor()
    await skipped.locator('summary').click()
    await skippedPath.waitFor({ state: 'hidden' })
    await reference.click()
    await checkSessionDetail()
    await reference.waitFor()

    await click('viewAll')
    await control('origin').waitFor()
    await entries.filter({ hasText: note }).waitFor()
    assert.equal(await entries.count(), 3)
    await entries.filter({ hasText: note }).getByText(t('unprocessed')).waitFor()
    await entries.filter({ hasText: recent }).getByText(t('processed')).waitFor()
    for (const [index, text] of [recent, older, note].entries()) {
      assert.ok((await entries.nth(index).innerText()).includes(text), 'Records are listed newest first')
    }
    await screenshot(library, 'library-records')
    await control('origin').selectOption('cobot')
    await shown(t('noResults'))
    assert.equal(await entries.count(), 0)
    await control('origin').selectOption('chat')
    await entries.filter({ hasText: note }).waitFor()
    assert.equal(await entries.count(), 3)
    await click('session')
    await entries.filter({ hasText: note }).waitFor({ state: 'hidden' })
    await entries.filter({ hasText: older }).waitFor()
    assert.equal(await entries.count(), 2)
    await control('origin').selectOption('all')
    await click('all')
    await entries.filter({ hasText: note }).waitFor()
    assert.equal(await entries.count(), 3)
    await entries.filter({ hasText: recent }).click()
    await click('locate')
    await reference.waitFor()
    assert.ok(await reference.evaluate(node => document.activeElement === node))

    await expand(sessionFolder)
    await sessionFile.waitFor()
    assert.equal(await sessionFile.getAttribute('title'), latest.path)
    await expand(notesFolder)
    const noteFile = branch.locator('[data-memory="file"]').filter({ hasText: note })
    await noteFile.waitFor()
    assert.equal(await noteFile.getAttribute('title'), savedNote.path)
    await screenshot(library, 'library-files')
    await expand(sessionFolder, false)
    await sessionFile.waitFor({ state: 'hidden' })
    await expand(sessionFolder)
    await sessionFile.click()
    await detail.waitFor()
    assert.equal(await sessionFile.getAttribute('aria-current'), 'page')
    await settingsTab('workspaces')
    await returnToLibrary()
    assert.equal(await sessionFolder.getAttribute('aria-expanded'), 'true')
    assert.equal(await notesFolder.getAttribute('aria-expanded'), 'true')
    assert.equal(await sessionFile.getAttribute('aria-current'), 'page')
    await checkSessionDetail()
    await sessionFile.waitFor()
    await noteFile.click()
    await detail.getByText(note).waitFor()
    await summaryFile.click()
    await reference.waitFor()
    await search.fill(topic)
    await control('found-summary').click()
    await reference.waitFor()
    assert.equal(await search.inputValue(), '')
    await click('viewAll')
    await click('note')
    await entries.filter({ hasText: note }).waitFor()
    assert.equal(await entries.count(), 1)
    await control('entry').filter({ hasText: note }).click()
    await edit(edited)
    await confirm('forget')
    await until(() => !files.pending(project) && files.ranges(project).length, 'project note cleanup')
    assert.deepEqual(files.view(project, true).entries.map(e => e.kind), ['session', 'session'])
    assert.deepEqual(files.snapshots(project), [])
    // The offline organizer echoes its input. Once a source is forgotten the
    // old summary must be withdrawn, not reused for the search test.
    await summaryFile.click()
    await shown(t('blankSummary'))
    assert.equal(files.view(project).summary, '')
    await click('viewAll')
    await click('session')
    await entries.filter({ hasText: older }).waitFor()
    await screenshot(library, 'library-sessions')
    await click('all')
    await search.fill(recent)
    await paper.getByRole('heading', { name: t('results', { query: recent }) }).waitFor()
    await control('origin').waitFor()
    await entries.filter({ hasText: older }).waitFor({ state: 'hidden' })
    await entries.filter({ hasText: recent }).waitFor()
    assert.equal(await entries.count(), 1)
    await screenshot(library, 'library-search')
    await settingsTab('workspaces')
    await returnToLibrary()
    assert.equal(await search.inputValue(), recent)
    assert.equal(await entries.count(), 1)
    await entries.filter({ hasText: recent }).click()
    await click('source')
    await hub().waitFor({ state: 'hidden' })
    await page.locator('[data-chat-turn]').getByText('UI fixture completed.', { exact: true }).first().waitFor()
    assert.equal(await page.locator('.mb-receipt:visible').count(), 0)
    // Search finds two sessions. Reading one in full must not add a third row.
    writeFileSync(lookup, latest.path)
    const checked = await answerTail('Checked recent work.')
    const sources = await expandReceipt(checked, 2, 'receipt')
    await sources.filter({ hasText: older }).getByText(t('searchHit'), { exact: false }).waitFor()
    await sources.filter({ hasText: recent }).getByText(t('readBody'), { exact: false }).waitFor()
    await sources.filter({ hasText: recent }).click()
    await shown(recent)
    // Returning to the same answer must not revive a forgotten source.
    await confirm('forget')
    await until(() => !files.pending(project) && files.view(project).entries.length === 1, 'receipt source cleanup')
    await control('entry').filter({ hasText: older }).click()
    await click('source')
    await hub().waitFor({ state: 'hidden' })
    await page.locator('[data-chat-turn]').getByText('Checked recent work.', { exact: true }).first().waitFor()
    const remaining = await expandReceipt(checked, 1, 'receipt-after-forget', true)
    assert.equal(await remaining.filter({ hasText: recent }).count(), 0)
    await remaining.filter({ hasText: older }).waitFor()

    // A model-initiated correction on a direct self-report also gets a receipt.
    const body = copy('用户希望被称为林岚。', 'The user goes by Rowan.')
    const prompt = copy('我叫林岚。', 'My name is Rowan.')
    const answer = copy('好的，林岚。', 'Thanks, Rowan.')
    writeFileSync(correct, JSON.stringify({ prompt, body, answer }))
    const corrected = await answerTail(answer)
    await corrected.locator('[data-memory="receipt"]').filter({ hasText: t('receiptCorrected') }).waitFor()
    const saved = await expandReceipt(corrected, 1, 'receipt-corrected')
    await saved.click()
    await library.locator('.mb-detail').getByText(body, { exact: false }).waitFor()
    assert.ok(await control('personal').getAttribute('aria-current'))
    assert.ok((await detail.locator('[data-memory="path"]').getAttribute('title')).includes('/global/notes/'))
    await control('edit').waitFor()
    await backFromHub()
    await corrected.locator('[data-memory="receipt"]').waitFor()
    if (mode === 'web') await verifySkillReminder(moduleRoot, profile, project, source(2))
    const heartbeat = Object.entries(state.get('cobotSchedules', {})).find(([, row]) => row.type === 'heartbeat')
    assert.ok(heartbeat, 'Enabling CoBot registers its recurring check')
    return { personalTitle: title, ordinaryNote: body, heartbeatId: heartbeat[0] }
  } finally {
    state.close()
  }
}

async function openManualSkill() {
  await hubControl('skill-tab-create').click()
  await hubControl('skill-name').waitFor()
  assert.equal(await hub().locator('.mb-skills h2:visible').innerText(), t('skills.install'))
  const tabs = mode === 'desktop' ? ['local', 'file', 'github', 'create'] : ['file', 'github', 'create']
  for (const tab of tabs)
    assert.equal(await hubControl('skill-tab-' + tab).getAttribute('aria-pressed'), String(tab === 'create'))
}

async function verifyManualDraft(description, body) {
  const fields = { name: 'check-preview', description, body }
  for (const [key, value] of Object.entries(fields)) await hubControl('skill-' + key).fill(value)
  await hubControl('skill-tab-file').click()
  await hubControl('skill-file').waitFor()
  if (mode === 'desktop' && process.platform === 'darwin') {
    await hubControl('skill-directory').and(page.locator('button')).waitFor()
    await screenshot(hub(), 'skills-file')
  }
  await openManualSkill()
  for (const [key, value] of Object.entries(fields)) assert.equal(await hubControl('skill-' + key).inputValue(), value)
}

async function verifyDesktopSkills() {
  // The native shell and this fixture share the throwaway HOME and bblog checkout.
  function seed(root, name, description, body) {
    const folder = join(root, 'skills', name)
    mkdirSync(folder, { recursive: true })
    writeFileSync(join(folder, 'SKILL.md'), '---\nname: ' + name + '\ndescription: ' + description + '\n---\n\n' + body, { flag: 'wx' })
    return hubControl('skill-local-row').and(page.locator('[data-skill="' + name + '"]'))
  }
  const notes = seed(join(home, '.claude'), 'release-notes',
    copy('整理发布说明', 'Draft release notes'), copy('按功能、修复和文档分组。', 'Group changes by feature, fix and documentation.'))
  const notesFile = join(home, '.claude', 'skills', 'release-notes', 'SKILL.md')
  const original = readFileSync(notesFile, 'utf8')
  await navigateHub('skills')
  const scope = hubControl('skill-scope')
  const workspace = await scope.locator('option').filter({ hasText: 'bblog' }).getAttribute('value')
  await hubControl('skill-install').and(page.locator(':enabled')).waitFor()
  await screenshot(hub(), 'skills-entry')
  await scope.selectOption(workspace)
  await hubControl('skill-install').click()
  await hubControl('skill-tab-local').waitFor()
  await notes.waitFor()
  assert.equal(await scope.inputValue(), workspace)
  const body = copy('确认预览链接仅限团队访问。', 'Check that only the team can open the preview.')
  const description = copy('发布前检查预览权限', 'Check preview access before publishing')
  await openManualSkill()
  await verifyManualDraft(description, body)
  await page.mouse.move(0, 0)
  await screenshot(hub(), 'skills-manual')
  await hubControl('skill-tab-local').click()
  await notes.waitFor()
  const checks = seed(join(repo, '.agents'), 'release-check', description, body)
  await hubControl('skill-rescan').click()
  await checks.waitFor()
  const source = hubControl('skill-local-source')
  await source.selectOption('claude')
  await notes.waitFor()
  await checks.waitFor({ state: 'hidden' })
  await source.selectOption('all')
  const search = hubControl('skill-local-search')
  await search.fill('release-check')
  await notes.waitFor({ state: 'hidden' })
  await checks.locator('summary').click()
  await checks.getByText(body).waitFor()
  await search.fill('release')
  await notes.locator('input[type=checkbox]').check()
  await checks.locator('input[type=checkbox]').check()
  await page.mouse.move(0, 0)
  await screenshot(hub(), 'skills-local')
  await hubControl('skill-add-local').click()
  await hubControl('skill-install').waitFor()
  assert.equal(await scope.inputValue(), workspace)
  await hubControl('skill-filter-installed').click()
  const releaseNotes = page.locator('[data-skill="cobot-learned-release-notes"]')
  const target = hubControl('skill-open').and(releaseNotes)
  const remove = hubControl('skill-delete').and(releaseNotes)
  const other = hubControl('skill-open').and(page.locator('[data-skill="cobot-learned-release-check"]'))
  await target.waitFor()
  await other.waitFor()
  await target.getByText(copy('本机引用', 'Local link')).waitFor()
  await screenshot(hub(), 'skills-local-installed')
  const edit = copy('补充本次更新的兼容性说明。', 'Include compatibility notes for this update.')
  const revised = original + '\n\n' + edit
  writeFileSync(notesFile, revised)
  await target.click()
  await hub().getByText(edit, { exact: false }).first().waitFor({ timeout: 5000 })
  await hub().getByText('~/.claude/skills/release-notes/SKILL.md').waitFor()
  assert.equal(await hubControl('skill-edit').count(), 0)
  await screenshot(hub(), 'skills-linked-detail')
  await hubControl('skill-back').click()
  await target.waitFor()
  await target.hover()
  await remove.waitFor()
  const before = await remove.boundingBox()
  await screenshot(hub(), 'skills-row-hover')
  await remove.click()
  await hubControl('skill-confirm').waitFor()
  await other.waitFor()
  assert.equal((await remove.boundingBox()).y, before.y, 'Opening the confirmation keeps the skill row in place')
  await page.mouse.move(0, 0)
  await screenshot(hub(), 'skills-row-delete')
  await hubControl('skill-cancel').click()
  await hubControl('skill-confirm').waitFor({ state: 'hidden' })
  await target.waitFor()
  await other.waitFor()
  await target.hover()
  await remove.click()
  await hubControl('skill-confirm').click()
  await hubControl('skill-confirm').waitFor({ state: 'hidden' })
  await target.waitFor({ state: 'hidden' })
  await other.waitFor()
  assert.equal(await hubControl('skill-open').count(), 1)
  assert.equal(readFileSync(notesFile, 'utf8'), revised, 'Unlinking a skill preserves its source file')
  rmSync(join(repo, '.agents', 'skills', 'release-check', 'SKILL.md'))
  await scope.selectOption('-2')
  await other.getByText(copy('源文件不可用', 'Source unavailable')).waitFor()
  await screenshot(hub(), 'skills-source-unavailable')
  rmSync(notesFile)
}

async function verifySkills(moduleRoot, profile, project, source) {
  const { ProjectMemory } = require(join(moduleRoot, 'dist/service.js'))
  const memory = new ProjectMemory({ get() {}, agents: new Map() }, profile, () => assert.fail())
  const click = key => hubControl(key).click()
  const toggle = async (key, enabled) => {
    await click(key)
    await hubControl(key).and(page.locator(enabled ? ':checked' : ':not(:checked)')).waitFor()
  }
  const name = 'cobot-learned-check-preview'
  const description = copy('检查预览环境的访问范围', 'Check preview access before publishing')
  const body = copy('确认预览链接仅限团队访问。', 'Check that only the team can open the preview.')
  const updated = copy('核对团队成员和预览有效期。', 'Review the team members and preview expiry.')
  try {
    await click('search-all')
    await hub().locator('.mb-command input').fill(t('skillsEnabled'))
    await hub().getByRole('option', { name: t('skills.library') + ' ' + t('hub.bot'), exact: true }).click()
    await currentPage('skills').waitFor({ state: 'attached' })
    assert.equal(await hubControl('skillsEnabled').isChecked(), false)
    for (const id of ['cobot-avatar-creator', 'cobot-relay-deploy'])
      await hubControl('skill-bundled').and(page.locator('[data-skill="' + id + '"]')).waitFor()
    const scope = hubControl('skill-scope')
    const workspace = await scope.locator('option').filter({ hasText: 'bblog' }).getAttribute('value')
    await scope.selectOption(workspace)
    await screenshot(hub().locator('.mb-skills'), 'skills-disabled')
    const viewport = page.viewportSize()
    const panel = await hub().boundingBox()
    const desktop = { width: Math.round(viewport.width - panel.width + 970), height: Math.round(viewport.height - panel.height + 820) }
    for (const compact of [false, true]) {
      await page.setViewportSize(compact ? { width: 470, height: 740 } : desktop)
      await hubControl(compact ? 'menu' : 'collapse-nav').waitFor()
      await waitForViewportLayout()
      // Read both visible controls in one frame so a reflow cannot skew the comparison.
      const layout = await hubControl('skillsEnabled').or(hubControl('skill-search')).evaluateAll(nodes => {
        const boxes = Object.fromEntries(nodes.map(node => [node.dataset.memory, node.getBoundingClientRect()]))
        return { width: innerWidth, count: nodes.length,
          learningBottom: boxes.skillsEnabled?.bottom, searchTop: boxes['skill-search']?.top }
      })
      assert.equal(layout.count, 2, 'Expected one skill learning switch and one search field ' + JSON.stringify(layout))
      assert.ok(layout.learningBottom <= layout.searchTop,
        'Skill learning appears above the search field ' + JSON.stringify(layout))
      await click('skill-install')
      await hubControl('skill-file').waitFor()
      await openManualSkill()
      assert.equal(await scope.count(), 0)
      assert.equal(await hubControl('skill-save').isDisabled(), true)
      await page.mouse.move(0, 0)
      const suffix = compact ? '-narrow' : ''
      await narrow('.mb-hub', 'skill-create' + suffix, 300)
      const cancel = await hubControl('skill-cancel').boundingBox()
      const save = await hubControl('skill-save').boundingBox()
      const gap = save.x - cancel.x - cancel.width
      assert.ok(Math.abs(save.y - cancel.y) <= 2 && gap >= 0 && gap <= 24, 'Cancel sits beside Save')
      if (compact) {
        const usage = await hubControl('skill-mode').boundingBox()
        const footer = await hub().locator('.mb-skill-actions:visible').boundingBox()
        assert.ok(usage.y + usage.height <= footer.y, 'Sticky actions leave the usage selector visible')
      }
      await verifyManualDraft(description, body)
      await click('skill-preview')
      await hubControl('skill-editor').getByText(body).waitFor()
      assert.equal(await hubControl('skill-save').isEnabled(), true)
      await screenshot(hub(), 'skill-create-preview' + suffix)
      await click('skill-cancel')
      assert.equal(await scope.inputValue(), workspace)
      assert.deepEqual(memory.skills.list(project), [])
    }
    await page.setViewportSize(viewport)
    await hubControl('collapse-nav').waitFor()
    await click('skill-install')
    await hubControl('skill-tab-file').waitFor()
    assert.equal(await hubControl('skill-tab-local').count(), 0, 'Web installation only offers manual sources')
    await click('skill-tab-github')
    await hubControl('skill-url').waitFor()
    await click('skill-tab-file')
    await hubControl('skill-file').setInputFiles({ name: 'SKILL.md', mimeType: 'text/markdown',
      buffer: Buffer.from('---\nname: check-preview\ndescription: ' + description + '\n---\n\n' + body) })
    await hubControl('skill-body').waitFor()
    assert.deepEqual(memory.skills.list(project), [])
    await click('skill-save')
    await hubControl('skill-open').filter({ hasText: description }).waitFor()
    await scope.selectOption('-2')
    await hubControl('skill-open').filter({ hasText: description }).waitFor()
    await screenshot(hub(), 'skill-library')
    await click('skill-filter-installed')
    await page.setViewportSize({ width: 470, height: 740 })
    await hubControl('menu').waitFor()
    await hubControl('skill-open').hover()
    await click('skill-delete')
    await hubControl('skill-confirm').waitFor()
    await narrow('.mb-skills', 'skills-row-delete-narrow', 235)
    await click('skill-cancel')
    await hubControl('skill-confirm').waitFor({ state: 'hidden' })
    await hubControl('skill-open').filter({ hasText: description }).waitFor()
    assert.equal(memory.skills.list(project)[0]?.name, name)
    await page.setViewportSize(viewport)
    await hubControl('collapse-nav').waitFor()
    await hubControl('skill-search').fill('no-matches')
    await hubControl('skill-open').waitFor({ state: 'hidden' })
    await hubControl('skill-search').fill('check-preview')
    await click('skill-open')
    await click('skill-remove')
    await click('skill-confirm')
    await hubControl('skill-install').and(page.locator(':enabled')).waitFor()
    await until(() => memory.skills.list(project).length === 0, 'skill removal')
    await scope.selectOption(workspace)
    await toggle('skillsEnabled', true)
    await hubControl('skill-install').and(page.locator(':enabled')).waitFor()
    memory.skills.propose(project, { name, description, body }, source, false)
    await toggle('skillsEnabled', false)
    await hubControl('skills').locator('b').waitFor({ state: 'hidden' })
    await hubControl('skill-proposal').filter({ hasText: description }).waitFor()
    assert.equal(await hubControl('skill-install').and(page.locator(':enabled')).count(), 1)
    await click('skill-proposal')
    await hub().locator('.mb-skill-detail').filter({ hasText: body }).waitFor()
    for (const key of ['skill-edit', 'skill-approve', 'skill-dismiss', 'skill-mode'])
      assert.equal(await hubControl(key).and(page.locator(':enabled')).count(), 1, 'Learning is independent of managing drafts')
    await click('skill-back')
    await toggle('skillsEnabled', true)
    await hubControl('skills').locator('b').filter({ hasText: '1' }).waitFor()
    await click('skill-proposal')
    await click('skill-edit')
    await hubControl('skill-body').fill(updated)
    await click('skill-preview')
    await hubControl('skill-editor').getByText(updated).waitFor()
    await hubControl('skill-mode').selectOption('manual')
    await screenshot(hub(), 'skill-review')
    const previous = page.viewportSize()
    await page.setViewportSize({ width: 470, height: 740 })
    await narrow('.mb-skills', 'skills-narrow', 235)
    await page.setViewportSize(previous)
    await click('skill-approve')
    await click('skill-open')
    await hub().getByText(t('skills.manualHint', { name })).waitFor()
    const [download] = await Promise.all([page.waitForEvent('download'), click('skill-export')])
    assert.equal(download.suggestedFilename(), 'SKILL.md')
    assert.equal(readFileSync(await download.path(), 'utf8'),
      '---\nname: ' + name + '\ndescription: ' + JSON.stringify(description) + '\n---\n\n' + updated + '\n')
    await hubControl('skill-mode').selectOption('off')
    await hub().getByText(t('skills.offHint')).waitFor()
    await click('skill-edit')
    await hubControl('skill-body').fill(body)
    await click('skill-approve')
    await click('skill-open')
    await hub().locator('.mb-skill-history > summary').click()
    await click('skill-restore')
    await click('skill-confirm')
    await until(() => memory.skills.list(project)[0]?.active?.body === updated, 'skill restoration')
    await click('skill-open')
    await click('skill-remove')
    await click('skill-confirm')
    await hubControl('skill-install').and(page.locator(':enabled')).waitFor()
    assert.deepEqual(memory.skills.list(project), [])
    await toggle('skillsEnabled', false)
    await settingsTab('workspaces')
  } finally {
    await memory.close()
  }
}

// General settings have enabled CoBot and granted bblog.
// Two unrelated offline sessions supply evidence without running a model.
async function verifySkillReminder(moduleRoot, profile, project, source) {
  const chat = page.locator('.mb-chat')
  const message = chat.locator('.mb-log .mb-skill-suggestion')
  const pending = chat.locator('.mb-activity-layer .mb-skill-suggestion')
  const suggestion = {
    name: 'cobot-learned-preview-access',
    description: copy('发布前检查预览环境的访问范围', 'Check preview access before publishing'),
    body: copy('确认预览链接仅限团队访问。', 'Check that only the team can open the preview.'),
  }
  await launcher().click()
  await chatSettings(chat)
  await navigateHub('skills')
  await hubControl('skillsEnabled').click()
  await hubControl('skillsEnabled').and(page.locator(':checked:enabled')).waitFor()
  const { ProjectMemory } = require(join(moduleRoot, 'dist/service.js'))
  const memory = new ProjectMemory({ get() {}, agents: new Map() }, profile, () => assert.fail())
  try {
    for (const sessionId of ['preview-a', 'preview-b'])
      memory.skills.propose(project, suggestion, { ...source, sessionId }, true)
    await navigateHub('open-chat')
    await message.filter({ hasText: suggestion.description }).waitFor({ timeout: 25_000 })
    assert.equal(await message.locator('p').textContent(),
      t('skills.chatNew', { workspace: 'bblog', description: suggestion.description }))
    assert.equal(await message.locator('strong').count(), 0)
    assert.equal(await message.evaluate(node => getComputedStyle(node).borderWidth), '0px')
    assert.ok(!(await message.innerText()).includes(suggestion.body))
    await screenshot(chat, 'chat-skill')
    await message.locator('[data-memory="skill-review"]').click()
    await hubControl('skill-approve').waitFor()
    await hub().locator('.mb-skill-detail').filter({ hasText: suggestion.body }).waitFor()
    await backFromHub()
    await chat.locator('.mb-chat-main header [data-memory=chat-activity]').click()
    await pending.filter({ hasText: suggestion.description }).waitFor()
    assert.equal(await pending.locator('strong').textContent(), t('skills.suggestNew', { workspace: 'bblog' }))
    assert.equal(await pending.locator('p').textContent(), suggestion.description)
    assert.ok(await pending.evaluate(node => parseFloat(getComputedStyle(node).borderTopWidth) > 0))
    await chat.locator('.mb-activity-layer').getByText(t('emptyTasks')).waitFor()
    await screenshot(chat, 'chat-skill-activity')
    await pending.locator('[data-memory="skill-dismiss"]').click()
    await pending.waitFor({ state: 'detached' })
    await message.waitFor({ state: 'detached' })
    assert.deepEqual(memory.skills.list(project), [])
  } finally {
    await memory.close()
  }
  await chat.locator('[data-memory="chat-back"]').click()
  await chatSettings(chat)
  await navigateHub('skills')
  await hubControl('skillsEnabled').click()
  await hubControl('skillsEnabled').and(page.locator(':not(:checked)')).waitFor()
}

async function verifyMcp(change) {
  await settingsTab('mcp')
  const service = hubControl('mcpEnabled')
  const rows = hub().locator('.mb-mcp-target')
  const personal = rows.filter({ hasText: t('personalMemory') })
  const project = rows.filter({ hasText: 'bblog' })
  const access = row => row.locator('[data-memory="mcp-access"]')
  assert.equal(await service.isChecked(), false)
  assert.ok(await access(project).isDisabled())
  await change(service, true)
  await hub().getByText(t('mcp.ready')).waitFor({ timeout: 25000 })
  assert.equal(await hubControl('mcp-copy').count(), 0)
  for (const row of [personal, project]) {
    await change(access(row), true)
    const show = row.locator('[data-memory="mcp-show"]')
    await show.waitFor()
    assert.equal(await rows.locator('pre').count(), 0)
    await show.click()
    // Keep credentials in the temporary renderer, out of snapshots and logs.
    let valid
    try {
      valid = await row.locator('pre').evaluate((node, personal) => {
        try {
          const entries = Object.entries(JSON.parse(node.textContent).mcpServers)
          const [name, config] = entries[0]
          return entries.length === 1 && (name === 'cobot-personal') === personal &&
            config.command === 'node' && config.args[0].endsWith('mcp-stdio.js') &&
            !!config.env.COBOT_MCP_ENDPOINT && !!config.env.COBOT_MCP_TOKEN
        } catch { return false }
      }, row === personal)
    } finally {
      await show.click()
      await rows.locator('pre').waitFor({ state: 'detached' })
    }
    assert.ok(valid, 'A grant provides exactly one scoped MCP configuration')
  }
  assert.equal(await hubControl('mcp-copy').count(), 2)
  await screenshot(hub(), 'mcp-settings')
  await change(access(project), false)
  await personal.locator('[data-memory="mcp-copy"]').waitFor()
  assert.equal(await hubControl('mcp-copy').count(), 1)
  await change(service, false)
  await hubControl('mcp-copy').waitFor({ state: 'hidden' })
  assert.ok(await access(personal).isChecked(), 'Disabling MCP preserves remaining grants')
  await change(access(personal), false)
}

async function verifySettings(workspaceId, archiveWorkspaceId) {
  const panel = hub()
  const settings = panel.locator('.mb-settings')
  const toggle = name => settings.getByRole('switch', { name, exact: true })
  const checkbox = (name, id) => panel.locator(
    'label[data-workspace="' + id + '"] input[type=checkbox][data-memory="' + name + '"]:visible')
  async function change(target, value) {
    const control = typeof target === 'string' ? toggle(target) : target
    await control.waitFor()
    if (await control.isChecked() !== value) await control.click()
    await control.and(panel.locator(value ? ':checked' : ':not(:checked)')).waitFor()
  }
  async function save(key) {
    const submit = hubControl(key)
    await submit.click()
    await submit.waitFor({ state: 'hidden' })
  }
  await settingsTab('workspaces')
  const project = checkbox('project', workspaceId)
  const otherProject = checkbox('project', archiveWorkspaceId)
  const grant = checkbox('workspace-grant', workspaceId)
  const otherGrant = checkbox('workspace-grant', archiveWorkspaceId)
  await hubControl('project-scopes').waitFor()
  assert.equal(await project.isChecked(), true)
  assert.equal(await grant.count(), 0)
  assert.deepEqual(await settings.locator('.mb-workspace-head span').allTextContents(), [t('prefs.workspace'), t('prefs.useMemory')])
  const search = settings.locator('.mb-pref-body input[type=search]')
  await search.fill('BBLOG')
  assert.equal(await project.count(), 1)
  assert.equal(await otherProject.count(), 0)
  await search.fill('nonexistent-cobot-project')
  await settings.getByText(t('prefs.noWorkspacesFound')).waitFor()
  assert.equal(await project.count(), 0)
  await search.clear()
  await otherProject.waitFor()
  if (mode === 'web') await verifyMcp(change)
  await settingsTab('general')
  assert.equal(await toggle(t('cobotEnabled')).isChecked(), false)
  assert.equal(await hubControl('enabled').count(), 0)
  assert.equal(await hubControl('skillsEnabled').count(), 0)
  assert.equal(await hubControl('prefs-activity-enabled').count(), 0)
  const organize = hubControl('auto-organize')
  assert.equal(await organize.count(), 0)
  await settingsTab('models')
  assert.equal(await toggle(t('enabled')).isChecked(), true)
  assert.equal(await organize.isChecked(), true)
  await hubControl('memoryModel').waitFor()
  await screenshot(panel, 'memory-service')
  await change(organize, false)
  assert.equal(await toggle(t('enabled')).isChecked(), true, 'Pausing automatic organization keeps memory available')
  const recording = hubControl('activity-enabled')
  await navigateHub('activity')
  await selectReport('operations', 'activity-settings')
  await hubControl('activity-settings').click()
  const logSettings = hub().getByRole('dialog', { name: t('log.settings') })
  const record = logSettings.getByRole('switch', { name: t('journal.record') })
  await record.waitFor()
  await screenshot(hub(), 'activity-settings')
  await change(record, false)
  await logSettings.locator('[data-memory=record-close]').click()
  await recording.and(page.locator(':not(:checked)')).waitFor()
  await settingsTab('models')
  await change(t('enabled'), false)
  await settingsTab('workspaces')
  assert.equal(await project.isDisabled(), true)
  assert.equal(await project.isChecked(), true, 'Pausing memory keeps the per-project preference')
  await navigateHub('overview')
  await hubControl('overview-memory').click()
  await expectSettings('models')
  await navigateHub('skills')
  assert.equal(await hubControl('skillsEnabled').isDisabled(), true)
  await settingsTab('models')
  assert.equal(await organize.isDisabled(), true)
  assert.equal(await organize.isChecked(), false)
  await navigateHub('activity')
  assert.equal(await recording.isChecked(), false, 'The log switch is independent of memory')
  await change(recording, true)
  await hubControl('activity-settings').click()
  await hubControl('prefs-activity-enabled').and(page.locator(':checked')).waitFor()
  await page.keyboard.press('Escape')
  await logSettings.waitFor({ state: 'hidden' })
  await settingsTab('models')
  assert.equal(await toggle(t('enabled')).isChecked(), false)
  await change(t('enabled'), true)
  await organize.and(page.locator(':enabled')).waitFor()
  assert.equal(await organize.isChecked(), false, 'Restarting memory preserves the automatic organization preference')
  await change(organize, true)
  await settingsTab('workspaces')
  assert.equal(await project.isEnabled(), true)
  const details = settings.getByRole('button', { name: t('scopeDetails', { name: 'bblog' }), exact: true })
  await expand(details)
  await settings.locator('.mb-project-details').filter({ hasText: /bblog/ }).waitFor()
  await expand(details, false)
  await change(project, false)
  assert.equal(await otherProject.isChecked(), true, 'Project memory is scoped to one workspace')
  await change(project, true)
  await screenshot(panel, 'memory-settings')
  await settingsTab('models')
  await hubControl('memoryModel').selectOption({ label: 'ui-offline / fixture' })
  assert.equal(await toggle(t('cross')).isChecked(), false)
  await returnToLibrary()
  await settingsTab('models')
  assert.equal(await hubControl('memoryModel').locator('option:checked').innerText(), 'ui-offline / fixture',
    'Opening the library preserves the unsaved memory model selection')
  await save('save-memory')
  assert.equal(await hubControl('cobotModel').count(), 0)
  await settingsTab('limits')
  await settings.getByText(t('prefs.enableLimits')).waitFor()
  assert.equal(await hubControl('dailyBudget').count(), 0)
  await settingsTab('general')
  assert.equal(await toggle(t('cobotEnabled')).isChecked(), false)
  await change(t('cobotEnabled'), true)
  await hubControl('cobotEnabled').click()
  await hubControl('confirm-disable-cobot').click()
  await toggle(t('cobotEnabled')).and(settings.locator(':not(:checked)')).waitFor()
  await settingsTab('models')
  assert.equal(await toggle(t('enabled')).isChecked(), true, 'Closing CoBot leaves memory enabled')
  await settingsTab('general')
  await change(t('cobotEnabled'), true)
  await hubControl('main-permissions').click()
  await grant.waitFor()
  assert.equal(await grant.isEnabled(), true)
  assert.equal(await grant.isChecked(), true, 'Restarting CoBot preserves the default workspace grants')
  assert.equal(await otherGrant.isChecked(), true)
  await change(otherGrant, false)
  assert.equal(await grant.isChecked(), true, 'Revoking access affects only the selected workspace')
  const count = await panel.locator('[data-memory=workspace-grant]:checked').count()
  await screenshot(panel, 'workspace-permissions')
  await hubControl('connector-close').click()
  await hubControl('main-permissions').getByText(t('prefs.grantedCount', { count }), { exact: true }).waitFor()
  await settingsTab('workspaces')
  assert.equal(await otherProject.isChecked(), true, 'Revoking CoBot access leaves project memory enabled')
  await change(project, false)
  await hubControl('overview').click()
  assert.equal(await hubControl('overview-cobot').locator('.mb-stat-value b').textContent(), String(count),
    'Overview reflects only the primary assistant’s granted workspaces')
  await hubControl('overview-cobot').click()
  assert.equal(await grant.isChecked(), true, 'Project memory does not revoke assistant access')
  assert.equal(await otherGrant.isChecked(), false)
  await hubControl('connector-close').click()
  await hubControl('search-all').click()
  await panel.locator('.mb-command input').fill(t('mainPermissions'))
  await hubControl('hit').filter({ hasText: t('mainPermissions') }).click()
  await grant.waitFor()
  await page.keyboard.press('Escape')
  await grant.waitFor({ state: 'hidden' })
  await settingsTab('workspaces')
  await change(project, true)
  await settingsTab('general')
  await hubControl('cobotEnabled').click()
  await hubControl('confirm-disable-cobot').waitFor()
  await hubControl('cancel-disable-cobot').click()
  await hubControl('confirm-disable-cobot').waitFor({ state: 'hidden' })
  assert.equal(await toggle(t('cobotEnabled')).isChecked(), true)
  await returnToLibrary()
  await panel.locator('.mb-summary').waitFor()
  await settingsTab('general')
  assert.equal(await hubControl('open-chat').count(), 1, 'First-time setup offers one way to start chatting')
  await settings.getByRole('heading', { name: t('crew.capabilities'), exact: true }).waitFor()
  assert.equal(await hubControl('main-permissions').getAttribute('data-bot'), 'cobot')
  assert.equal(await settings.locator('.mb-general input[type=time]').count(), 0)
  await screenshot(panel, 'cobot-settings')
  await screenshot(page, 'settings-full')
  assert.equal(await settings.locator('[data-memory="attention"]').count(), 0)
  await hubControl('main-permissions').click()
  assert.equal(await grant.isChecked(), true, 'Workspace access survives navigation')
  assert.equal(await otherGrant.isChecked(), false, 'Workspace revocation survives navigation')
  await hubControl('connector-settings').click()
  await expectSettings('apps')
  const github = settings.locator('[data-connector="github"] [data-memory="connector-grant"]')
  await github.waitFor()
  assert.equal(await github.isChecked(), false)
  await github.click()
  await github.and(settings.locator(':checked')).waitFor()
  await settings.locator('[data-connector="github"] [data-status=background]').waitFor()
  const write = settings.locator('[data-connector="github"] [data-memory="connector-write"]')
  assert.equal(await write.isChecked(), false, 'Reading an app does not allow writes')
  await change(write, true)
  await hubControl('refresh-connectors').click()
  await write.and(settings.locator(':checked')).waitFor()
  await change(write, false)
  await screenshot(panel, 'cobot-connectors')
  await settingsTab('general')
  await settingsTab('apps')
  await github.and(settings.locator(':checked')).waitFor()
  await github.click()
  await github.and(settings.locator(':not(:checked)')).waitFor()
  await settingsTab('appearance')
  const choose = async id => {
    const button = hubControl('avatar-' + id)
    await button.click()
    await button.and(settings.locator('[aria-pressed=true]')).waitFor()
  }
  const demo = settings.locator('.mb-avatar-demo')
  const portrait = demo.locator('[data-variant=portrait] img')
  const pet = demo.locator('[data-variant=pet] img')
  async function pair(id, mood, { distinct = true, petMood = mood } = {}) {
    const clip = state => settings.locator(`[data-avatar="${id}"][data-mood="${state}"]`)
    await Promise.all([portrait.and(clip(mood)).waitFor(), pet.and(clip(petMood)).waitFor()])
    const [head, body] = await demo.locator('img').evaluateAll(images =>
      Promise.all(images.map(async img => { await img.decode(); return img.src })))
    assert.equal(head !== body, distinct, 'Preview uses the correct pair of images')
  }
  await pair(defaultAvatar, 'idle')
  assert.equal(await hubControl('avatar-logo').count(), 0)
  if (nativePet) {
    await toggle(t('desktopPet')).and(settings.locator(':checked:enabled')).waitFor()
    await change(t('desktopPet'), false)
    await hubControl('pet-preferences').waitFor({ state: 'hidden' })
    // Only the throwaway renderer changes palettes. The system appearance
    // stays untouched, so sending the OS preference here would fail.
    const theme = () => page.evaluate(() => document.documentElement.style.colorScheme)
    const scheme = await theme()
    const waitForPet = op => page.waitForRequest(request => petRequest(request) && request.postDataJSON().payload.op === op)
    const [setup] = await Promise.all([waitForPet('set'), change(t('desktopPet'), true)])
    assert.equal(setup.postDataJSON().payload.theme, scheme)
    for (const colorScheme of [scheme === 'dark' ? 'light' : 'dark', scheme]) {
      const [update] = await Promise.all([waitForPet('theme'), page.emulateMedia({ colorScheme })])
      assert.equal(await theme(), colorScheme)
      assert.equal(update.postDataJSON().payload.theme, colorScheme)
    }
    await expand(hubControl('pet-preferences'))
    await hubControl('pet-nickname').fill(nickname)
    await hubControl('pet-style').selectOption('gentle')
    await change(t('pet.follow'), true)
    assert.equal(await toggle(t('pet.previews')).isChecked(), true)
    await toggle(t('pet.quiet')).waitFor()
    await change(t('pet.previews'), false)
    await change(t('pet.clickThrough'), true)
    const size = hubControl('pet-size')
    const previousSize = await size.inputValue()
    const previousWidth = Number(await pet.getAttribute('width'))
    await size.press('End')
    assert.ok(Number(await pet.getAttribute('width')) > previousWidth, 'The preview immediately reflects the size draft')
    await settingsTab('general')
    await settingsTab('appearance')
    assert.equal(await size.inputValue(), await size.getAttribute('max'))
    assert.equal(await hubControl('pet-nickname').inputValue(), nickname)
    assert.equal(await launcher().getAttribute('aria-label'), t('cobotTitle'), 'Draft names stay in settings')
    await size.fill(previousSize)
    await save('pet-save')
    await launcher().getByText(nickname, { exact: true }).waitFor()
    await screenshot(settings.locator('.mb-pet-details'), 'pet-settings')
    await settingsTab('general')
    await settingsTab('appearance')
    assert.equal(await hubControl('pet-preferences').getAttribute('aria-expanded'), 'true')
    assert.equal(await hubControl('pet-nickname').inputValue(), nickname)
    assert.equal(await hubControl('pet-style').inputValue(), 'gentle')
    assert.equal(await toggle(t('pet.follow')).isChecked(), true)
    assert.equal(await toggle(t('pet.previews')).isChecked(), false)
    await hubControl('pet-nickname').fill('   ')
    await save('pet-save')
    await launcher().getByText(t('cobotTitle'), { exact: true }).waitFor()
    await hubControl('pet-nickname').fill(nickname)
    await change(t('pet.clickThrough'), false)
    await save('pet-save')
    await launcher().getByText(nickname, { exact: true }).waitFor()
    await expand(hubControl('pet-preferences'), false)
    await hubControl('pet-reset').click()
    await toggle(t('desktopPet')).and(settings.locator(':enabled')).waitFor()
    console.log('Verified automatic native pet startup, restart, light and dark themes, preferences, click-through recovery and reset')
  } else assert.equal(await toggle(t('desktopPet')).count(), 0)
  await choose('inkdot')
  await pair('inkdot', 'idle')
  await hubControl('avatar-demo').selectOption('thinking')
  await pair('inkdot', 'thinking')
  if (nativePet) {
    await change(t('pet.motion'), false)
    await save('pet-save')
    await pair('inkdot', 'thinking', { petMood: 'still' })
    await change(t('pet.motion'), true)
    await save('pet-save')
    await pair('inkdot', 'thinking')
  }
  await change(t('avatarMotion'), false)
  await pair('inkdot', 'still', { petMood: nativePet ? 'idle' : 'still' })
  await change(t('avatarMotion'), true)
  await launcher().locator('[data-avatar=inkdot]').waitFor()
  await hubControl('avatar-manage').click()
  await hubControl('avatar-import').waitFor()
  const file = settings.locator('input[data-memory=avatar-file]')
  const spec = { schemaVersion: 1, id: 'local-test', author: 'Tester', license: 'MIT',
    name: { zh: '本地头像', en: 'Local test' }, portrait: { idle: 'idle.png' }, pet: { idle: 'idle.png' } }
  const testPack = zipAvatar(new Map([['avatar.json', Buffer.from(JSON.stringify(spec))],
    ['idle.png', readFileSync(join(root, 'avatars/inkdot/portrait/idle.png'))]]))
  await file.setInputFiles({ name: 'example.cobot-avatar.zip', mimeType: 'application/zip', buffer: testPack })
  await choose('local-test')
  await pair('local-test', 'still', { distinct: false })
  await launcher().locator('[data-avatar=local-test]').waitFor()
  await hubControl('avatar-remove').click()
  await hubControl('avatar-confirm').click()
  await hubControl('avatar-local-test').waitFor({ state: 'hidden' })
  await pair(defaultAvatar, 'idle')
  await hubControl('avatar-manage').click()
  await screenshot(settings.locator('.mb-avatars'), 'avatars')
  await hubControl('avatar-demo').selectOption('working')
  await pair(defaultAvatar, 'working')
  await screenshot(settings.locator('.mb-avatars'), 'avatar-working')
  await hubControl('avatar-demo').selectOption('idle')
  await pair(defaultAvatar, 'idle')
  await panel.locator('.mb-prefs-scroll').evaluate(node => { node.scrollTop = 0 })
  await screenshot(panel, 'settings-appearance')
  if (nativePet) {
    await change(t('desktopPet'), false)
    await hubControl('pet-reset').waitFor({ state: 'hidden' })
  }
  await settingsTab('general')
  await screenshot(panel, 'settings-assistant')
  if (mode === 'desktop') {
    await hubControl('search-all').click()
    await hub().locator('.mb-command input').fill(t('mobile.acOnly'))
    await hub().getByRole('option', { name: t('mobile.awake') + ' ' + t('mobile.title'), exact: true }).click()
    await expectSettings('power')
    await hubControl('mobile-awakeMode').waitFor()
    assert.equal(await hubControl('mobile-awakeMode').inputValue(), 'always')
    assert.equal(await hubControl('mobile-acOnly').isChecked(), true)
    await screenshot(panel, 'settings-power')
  }
  await settingsTab('models')
  assert.equal(await toggle(t('cross')).isChecked(), false)
  assert.equal(await settings.locator('[data-memory="cobotModel"], [data-memory="save-cobot"]').count(), 0,
    'CoBot model selection has moved to the chat composer')
  await organize.waitFor()
  assert.equal(await hubControl('dailyBudget').count(), 0)
  await screenshot(panel, 'settings-memory')
  await hubControl('search-all').click()
  await hub().locator('.mb-command input').fill(t('taskBudget'))
  await hubControl('hit').filter({ hasText: t('budget') }).click()
  await expectSettings('limits')
  assert.equal(await organize.count(), 0)
  assert.equal(await hubControl('memoryModel').count(), 0)
  assert.equal(await hubControl('dailyBudget').inputValue(), '24')
  assert.equal(await hubControl('taskBudget').inputValue(), '12')
  await screenshot(panel, 'settings-limits')
  await hubControl('dailyBudget').fill('32')
  await hubControl('taskBudget').fill('16')
  await settingsTab('general')
  await settingsTab('limits')
  assert.equal(await hubControl('taskBudget').inputValue(), '16', 'Changing categories preserves unsaved budgets')
  await returnToLibrary()
  await settingsTab('limits')
  assert.equal(await hubControl('dailyBudget').inputValue(), '32', 'Opening the library preserves unsaved budgets')
  assert.equal(await hubControl('taskBudget').inputValue(), '16')
  await save('save-budget')
  await screenshot(panel, 'advanced-settings')
  await returnToLibrary()
}

async function verifyMentions(chat, input, replies) {
  const popup = chat.locator('.mb-mentions')
  const list = popup.getByRole('listbox')
  const options = list.getByRole('option')
  const readme = options.filter({ hasText: 'README.md' })
  const references = chat.locator('[data-memory="chat-reference"]')
  const sent = chat.locator('.mb-message[data-author="user"]')
  const before = await sent.count()
  await input.fill(mention.prefix)
  await input.press('Shift+Enter')
  assert.equal(await input.inputValue(), mention.prefix + '\n', 'Shift+Enter inserts a line break')
  await input.fill('@')
  await readme.waitFor()
  assert.doesNotMatch(await list.innerText(), /dsh-memory|README-private/)
  const active = list.getByRole('option', { selected: true })
  const initial = await active.innerText()
  await input.press('ArrowDown')
  assert.notEqual(await active.innerText(), initial)
  await input.press('ArrowUp')
  assert.equal(await active.innerText(), initial)
  await screenshot(chat, 'chat-files')
  await input.press('Escape')
  await list.waitFor({ state: 'hidden' })
  assert.equal(await input.inputValue(), '@')

  await input.fill('@no-such-file')
  await chat.getByText(t('mentionEmpty'), { exact: true }).waitFor()
  await input.fill('mail@example.com')
  await popup.waitFor({ state: 'hidden' })
  await input.fill('@readme')
  await readme.waitFor()
  assert.equal(await options.count(), 1, 'Only the authorized workspace contributes results')
  await input.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
  assert.equal(await input.inputValue(), '@readme', 'IME confirmation must not pick a file')
  await input.press('Tab')
  await list.waitFor({ state: 'hidden' })
  assert.equal(await input.inputValue(), '')
  await references.filter({ hasText: 'README.md' }).click()
  assert.equal(await references.count(), 0)

  await input.fill(mention.prefix)
  const add = chat.locator('button[data-memory="chat-add"]')
  const files = chat.locator('button[data-memory="chat-files"]')
  assert.equal(await files.count(), 0)
  await expand(add)
  await files.filter({ hasText: t('mentionFiles') }).waitFor()
  assert.equal(await popup.count(), 0, 'The add menu opens before file search')
  await screenshot(chat, 'chat-add')
  await page.keyboard.press('Escape')
  await files.waitFor({ state: 'hidden' })
  assert.equal(await input.inputValue(), mention.prefix)
  await expand(add)
  await files.click()
  await files.waitFor({ state: 'hidden' })
  await readme.click()
  await popup.waitFor({ state: 'hidden' })
  assert.equal(await input.inputValue(), mention.prefix)
  await references.filter({ hasText: 'README.md' }).click()
  assert.equal(await input.inputValue(), mention.prefix, 'Removing a file preserves the draft text')
  assert.equal(await references.count(), 0)

  await input.fill(mention.prefix + '@read')
  await readme.waitFor()
  await input.press('Enter')
  await list.waitFor({ state: 'hidden' })
  assert.equal(await input.inputValue(), mention.prefix)
  await references.filter({ hasText: 'README.md' }).waitFor()
  await page.keyboard.type('@file')
  await options.filter({ hasText: 'file name.md' }).click()
  await list.waitFor({ state: 'hidden' })
  assert.equal(await input.inputValue(), mention.prefix)
  assert.equal(await references.count(), 2)
  assert.equal(await sent.count(), before, 'Selecting a mention must not send the draft')
  await screenshot(chat, 'chat-references')
  await chatSettings(chat)
  await navigateHub('open-chat')
  assert.equal(await input.inputValue(), mention.prefix)
  assert.equal(await references.count(), 2, 'Remounting keeps the selected references')
  await input.press('Enter')
  const request = mention.prefix + '@bblog/README.md @"bblog/docs/file name.md"'
  await sent.getByText(request, { exact: true }).waitFor()
  assert.equal(await references.count(), 0, 'Sending clears the selected files')
  await replies.getByText(mention.content, { exact: true }).waitFor()
}

async function verifyUI({ personalTitle, ordinaryNote, heartbeatId }, ordinaryId) {
  const panel = hub()
  const library = panel.locator('.mb-paper')
  await launcher().click()
  const chat = page.locator('.mb-chat')
  const main = chat.locator('.mb-chat-main')
  const input = main.locator('.mb-composer textarea')
  async function send(text) {
    await input.fill(text)
    await main.getByRole('button', { name: t('send'), exact: true }).click()
    await main.locator('.mb-composer textarea:placeholder-shown').waitFor()
  }
  const examples = chat.locator('[data-memory="chat-example"]')
  await examples.first().waitFor()
  const name = nickname || 'CoBot'
  const chatTitle = nickname || t('cobotTitle')
  assert.equal(await main.locator('header h2').textContent(), chatTitle)
  assert.equal(await chat.locator('.mb-welcome h2').textContent(), t('cobotHello', { name }))
  assert.equal(await input.getAttribute('placeholder'), t('write', { name }))
  const headerAvatar = main.locator(`header [data-avatar="${defaultAvatar}"]`)
  await headerAvatar.waitFor()
  assert.equal(await headerAvatar.getAttribute('width'), '48')
  await verifyChatLayout(chat)
  assert.equal(await chat.locator('[data-memory="chat-manage"]').count(), 0)
  await main.locator('header .mb-pet').click()
  await main.locator('header [data-mood=petted]').waitFor()
  assert.equal(await examples.count(), 3)
  assert.equal(await chat.locator('[data-memory="chat-remind"]').count(), 0)
  await screenshot(chat, 'cobot-examples')
  await examples.first().click()
  const draft = await examples.first().locator('small').innerText()
  assert.equal(await input.inputValue(), draft)
  assert.equal(await chat.locator('.mb-message').count(), 0, 'Trying a suggestion must not submit it')
  const model = chat.locator('button[data-memory="cobotModel"]')
  const choices = chat.locator('.mb-model-list').getByRole('menuitemradio')
  // The default and the explicit selection resolve to the same offline model.
  const hostDefault = choices.filter({ hasText: t('hostDefault') })
  const fixture = choices.filter({ hasText: 'ui-offline', hasNotText: t('hostDefault') }).filter({ hasText: 'fixture' })
  await expand(model)
  await hostDefault.and(chat.locator('[aria-checked=true]')).waitFor()
  await fixture.waitFor()
  await screenshot(chat, 'chat-models')
  await fixture.click()
  await choices.first().waitFor({ state: 'hidden' })
  await model.filter({ hasText: 'fixture' }).and(chat.locator(':enabled')).waitFor()
  assert.equal(await input.inputValue(), draft, 'Changing the CoBot model preserves the draft')
  assert.equal(await chat.locator('.mb-message').count(), 0)
  await chatSettings(chat)
  await expectSettings('general')
  assert.equal(await hubControl('open-chat').count(), 1)
  assert.equal(await hubControl('hub-back').count(), 0)
  await returnToLibrary()
  await hubControl('personal').click()
  await library.getByText(personalTitle).first().waitFor()
  assert.equal(await hubControl('hub-back').count(), 0)
  await navigateHub('open-chat')
  await chatSettings(chat)
  await hubControl('cobotEnabled').waitFor()
  assert.ok(await hubControl('cobotEnabled').isChecked())
  await settingsTab('limits')
  assert.equal(await hubControl('dailyBudget').inputValue(), '32')
  assert.equal(await hubControl('taskBudget').inputValue(), '16')
  await navigateHub('open-chat')
  assert.equal(await input.inputValue(), draft, 'Settings shortcuts must preserve the draft')
  await expand(model)
  await fixture.and(chat.locator('[aria-checked=true]')).waitFor()
  assert.equal(await hostDefault.getAttribute('aria-checked'), 'false', 'An explicit model survives remount without a Save button')
  await page.keyboard.press('Escape')
  await choices.first().waitFor({ state: 'hidden' })
  const stop = main.getByRole('button', { name: t('stop'), exact: true })
  const streaming = chat.locator('.mb-message[data-streaming="true"]')
  const replies = chat.locator('.mb-message[data-author="assistant"]:not([data-streaming])')
  await send('Check status')
  await stop.waitFor()
  await chat.locator('.mb-typing').waitFor()
  const elapsed = chat.locator('.mb-typing [aria-live="off"]')
  const before = await elapsed.innerText()
  await until(async () => await elapsed.innerText() !== before, 'the live reply timer', 4000)
  await main.locator('header [data-mood=thinking]').waitFor()
  await send('Only check docs')
  writeFileSync(release.steer, '')
  await streaming.filter({ hasText: 'Checked' }).waitFor()
  await streaming.locator('[data-mood=speaking]').waitFor()
  await main.locator('header [data-mood=speaking]').waitFor()
  await launcher().locator('[data-mood=idle]').waitFor()
  assert.doesNotMatch(await streaming.innerText(), /Checked docs/)
  // Remounting the chat must recover the in-flight prefix before any new tokens arrive.
  await chatSettings(chat)
  await navigateHub('open-chat')
  await streaming.filter({ hasText: 'Checked' }).waitFor()
  writeFileSync(release.docs[0], '')
  await streaming.filter({ hasText: 'Checked docs' }).waitFor()
  assert.equal(await streaming.getAttribute('aria-label'), name)
  assert.equal(await input.getAttribute('placeholder'), t('steer', { name }))
  assert.doesNotMatch(await streaming.innerText(), /Checked docs only/)
  assert.equal(await streaming.locator('.mb-receipt').count(), 0)
  await screenshot(chat, 'chat-stream')
  writeFileSync(release.docs[1], '')
  await replies.getByText('Checked docs only.', { exact: true }).waitFor()
  await launcher().locator('.mb-chat-snippet').filter({ hasText: 'Checked docs only.' }).waitFor()
  await launcher().locator('.mb-chat-preview').getByText(chatTitle, { exact: true }).waitFor()
  assert.equal(await launcher().getAttribute('title'), chatTitle)
  assert.equal(await launcher().getAttribute('aria-label'), chatTitle)
  await launcher().locator('time').waitFor()
  const recentAvatar = launcher().locator(`[data-avatar="${defaultAvatar}"]`)
  assert.equal(await recentAvatar.getAttribute('width'), '32')
  await main.locator('header [data-mood=idle]').waitFor()
  assert.ok((await recentAvatar.getAttribute('src')) === (await headerAvatar.getAttribute('src')))
  const still = replies.first().locator('img[data-mood=still]')
  assert.equal(await still.getAttribute('width'), '31')
  assert.equal(await replies.first().locator(':scope > strong').count(), 0, 'The portrait replaces the speaker heading')
  const portrait = await still.boundingBox()
  const body = await replies.first().locator('.mb-message-body').boundingBox()
  assert.ok(portrait.x + portrait.width <= body.x && Math.abs(portrait.y - body.y) < portrait.height,
    'The portrait sits beside the first line of the reply')
  await screenshot(launcher(), 'sidebar-preview')
  await stop.waitFor({ state: 'hidden' })
  assert.equal(await streaming.count(), 0)
  assert.equal(await chat.locator('.mb-message').filter({ hasText: 'Checked' }).count(), 1,
    'The committed reply replaces both live prefixes')
  await screenshot(chat, 'chat')
  assert.equal(await chat.locator('.mb-receipt:visible').count(), 0,
    'Context carried over from the heartbeat is not a new foreground lookup')
  await send('Stop this reply')
  await streaming.filter({ hasText: 'Interrupted reply' }).waitFor()
  await stop.click()
  await until(() => existsSync(cancelled), 'the model stream to receive the stop signal', 10_000)
  await stop.waitFor({ state: 'hidden' })
  await streaming.waitFor({ state: 'detached' })
  await send('Check my preferences')
  await replies.getByText('Checked personal preferences.', { exact: true }).waitFor()
  assert.doesNotMatch(await chat.innerText(), /should never finish|This check must/)
  // DSH may keep the interrupted prefix as one final message in the session.
  assert.ok(await replies.filter({ hasText: 'Interrupted reply' }).count() <= 1)
  const checkedPreferences = replies.filter({ hasText: 'Checked personal preferences.' })
  await verifyChatProgress(checkedPreferences, 'memory_read', 'chat-progress')
  const sources = await expandReceipt(checkedPreferences, 1, 'receipt-cobot')
  await sources.first().click()
  await library.getByText(personalTitle).first().waitFor()
  await backFromHub()
  await chat.getByText('Checked personal preferences.', { exact: true }).waitFor()
  await send('Remember my report preference')
  const answer = chat.locator('.mb-message').filter({ hasText: 'Saved the preference.' })
  await answer.locator('[data-memory="receipt"]').filter({ hasText: t('receiptSaved') }).waitFor()
  await screenshot(answer, 'receipt-saved-collapsed')
  const saved = await expandReceipt(answer, 1, 'receipt-saved')
  const preference = 'Weekly reports should be brief.'
  await saved.filter({ hasText: preference }).click()
  await library.locator('.mb-detail').getByText(preference).waitFor()
  await library.locator('.mb-detail .mb-cobot-origin').filter({ hasText: t('cobotTitle') }).waitFor()
  await hubControl('back').click()
  await hubControl('personal').click()
  await hubControl('more').click()
  await hubControl('viewAll').click()
  const origin = hubControl('origin')
  const entries = hubControl('entry')
  await origin.selectOption('chat')
  await entries.filter({ hasText: ordinaryNote }).waitFor()
  assert.equal(await entries.filter({ hasText: preference }).count(), 0)
  await origin.selectOption('cobot')
  await entries.filter({ hasText: preference }).locator('.mb-cobot-origin').waitFor()
  assert.equal(await entries.count(), 1)
  await screenshot(panel, 'cobot-sources')
  await hubControl('back').click()
  await library.locator('.mb-summary').waitFor()
  await backFromHub()
  await answer.waitFor()
  // Hold the delegated project open until an independent CoBot turn finishes.
  await send(delegation.request)
  const links = main.locator('[data-memory="chat-project"]').filter({ hasText: delegation.title })
  await links.first().waitFor()
  await main.locator('header [data-mood=working]').waitFor()
  await until(() => existsSync(release.project + '.started'), 'the delegated project request')
  const sessionId = readFileSync(release.project + '.started', 'utf8')
  const sessionRow = id => page.locator('[data-row-key="session:' + id + '"]')
  const delegatedRow = sessionRow(sessionId).filter({ hasText: delegation.title })
  const ordinaryRow = sessionRow(ordinaryId)
  // DSH temporarily replaces trailing decorations with row actions on hover.
  await input.hover()
  const badge = delegatedRow.locator('[data-memory="assignment-badge"]')
  const staticImage = `img[data-avatar="${defaultAvatar}"][data-mood="still"]`
  const treeIcon = badge.locator('svg[aria-hidden=true]')
  await treeIcon.waitFor()
  assert.equal(await badge.getAttribute('aria-label'), t('assignment'))
  assert.equal(await badge.textContent(), '')
  assert.equal(await badge.locator('img, [data-avatar]').count(), 0)
  assert.ok(await treeIcon.evaluate(svg => svg.getBoundingClientRect().width === 16))
  await ordinaryRow.waitFor()
  assert.equal(await ordinaryRow.locator('[data-memory="assignment-badge"]').count(), 0)
  await stop.waitFor({ state: 'hidden' })
  await main.getByPlaceholder(t('write', { name }), { exact: true }).waitFor()
  assert.equal(await links.count(), 1, 'Dispatch is acknowledged once before the project finishes')
  await main.getByText(delegation.caveat, { exact: true }).waitFor()
  assert.doesNotMatch(await chat.innerText(), /已交给 bblog 工作区处理|I sent this to the bblog workspace/)
  await screenshot(page, 'chat-delegated')
  await delegatedRow.click()
  const composer = page.locator('[data-conversation-session="' + sessionId + '"] [data-composer-seat]')
  const assignment = composer.locator('details[data-memory="assignment"]')
  const preview = assignment.locator('summary').filter({ hasText: delegation.brief.split('\n')[0] })
  const brief = assignment.locator('[data-memory="assignment-brief"]')
  await preview.waitFor()
  await preview.locator(staticImage).waitFor()
  assert.equal(await assignment.evaluate(node => node.open), false)
  await preview.click()
  await brief.waitFor()
  assert.equal(await brief.textContent(), delegation.brief, 'Only the project brief appears, with line breaks intact')
  assert.equal(await brief.locator('*').count(), 0, 'The brief is plain text')
  await composer.locator('[data-composer-input]').waitFor()
  const aboveEditor = await composer.evaluate(node =>
    node.querySelector('[data-memory="assignment"]').getBoundingClientRect().bottom <=
    node.querySelector('[data-composer-input]').getBoundingClientRect().top)
  assert.ok(aboveEditor, 'The assignment sits above the native editor')
  await screenshot(page, 'assignment-brief')
  await launcher().click()
  await links.first().waitFor()
  // A heartbeat only needs the model while there is work to follow up on.
  writeFileSync(trigger, heartbeatId)
  await until(() => existsSync(heartbeatStarted), 'the first heartbeat text delta')
  const activity = chat.locator('.mb-activity-layer .mb-activity')
  await input.fill(delegation.followUp)
  const boardSize = mode === 'web' && page.viewportSize()
  if (boardSize) await page.setViewportSize({ width: 1640, height: 900 })
  await main.locator('header [data-memory="chat-activity"]').click()
  await activity.locator('[data-memory="chat-journal"]').waitFor()
  assert.equal(await activity.locator('.mb-center-events').count(), 0)
  const currentTask = activity.locator('[data-group=active] [data-memory=task-toggle]').filter({ hasText: delegation.title })
  const activeLane = activity.locator('[data-memory=task-lane-active]')
  if (await activeLane.isVisible()) await activeLane.click()
  await currentTask.waitFor()
  await main.locator('header [data-badge=active]').waitFor()
  if (boardSize) {
    const split = activity.locator('[data-memory=task-resize]')
    await split.waitFor()
    const width = async () => (await activity.boundingBox()).width
    const initial = (await verifyTaskSplit(chat)).board
    await split.press('ArrowRight')
    await until(async () => (await width()) < initial, 'resizing the board')
    await split.press('Enter')
    await until(async () => Math.abs(await width() - initial) < 1, 'restoring the default board width')
    await input.focus()
    assert.ok(await input.evaluate(node => document.activeElement === node))
    await screenshot(chat, 'task-board')
    const more = activity.locator('article').filter({ has: page.locator('[data-memory=task-toggle]').filter({
      hasText: delegation.title }) }).locator('[data-memory=task-more]')
    await currentTask.hover()
    await more.click()
    const menu = activity.getByRole('menu')
    await menu.locator('[data-memory=task-cancel]').waitFor()
    await screenshot(chat, 'task-board-menu')
    await menu.locator('[data-memory=task-cancel]').click()
    const confirm = activity.locator('.mb-center-confirm')
    await confirm.locator('[data-memory=task-cancel-confirm]').waitFor()
    await screenshot(chat, 'task-board-cancel')
    await confirm.getByRole('button', { name: t('center.keepTask'), exact: true }).click()
    await currentTask.waitFor()
    await activity.locator('[data-memory=task-list]').click()
    await activity.locator('.mb-center-list').waitFor()
    await screenshot(chat, 'task-board-list')
    const search = activity.locator('[data-memory=task-search]')
    await search.fill('deliberately-missing-title')
    await currentTask.waitFor({ state: 'hidden' })
    await search.fill('')
    await activity.locator('[data-memory=task-board]').click()
    await sizeTaskBoard(chat)
    const normal = await verifyTaskSplit(chat)
    if (await activeLane.isVisible()) await activeLane.click()
    await currentTask.waitFor()
    assert.equal(await input.inputValue(), delegation.followUp)
    await input.click()
    assert.ok(await input.evaluate(node => node === document.activeElement))
    await input.fill(delegation.followUp + '…')
    assert.equal(await input.inputValue(), delegation.followUp + '…')
    await input.fill(delegation.followUp)
    await screenshot(chat, 'task-board-938')
    await screenshot(page, 'task-board-host-938')
    const divider = await split.boundingBox()
    const x = divider.x + divider.width / 2
    const y = divider.y + divider.height / 2
    await page.mouse.move(x, y)
    await page.mouse.down()
    await page.mouse.move(x + 55, y, { steps: 6 })
    await page.mouse.up()
    await until(async () => Math.abs(await width() - (normal.board - 55)) < 2, 'dragging the shared edge')
    await split.dblclick()
    await verifyTaskSplit(chat)
    await split.press('Home')
    const home = await width()
    await split.press('End')
    const end = await width()
    const widest = Math.max(home, end)
    assert.ok(Math.min(home, end) < normal.board && widest > normal.board &&
      widest <= Math.min(normal.shell * .65, normal.shell - 340) + 1, JSON.stringify({ home, end, normal }))
    await split.press('Enter')
    await until(async () => Math.abs(await width() - normal.board) < 1, 'resetting the 938px split')
    const expand = activity.locator('[data-memory=task-expand]')
    await expand.click()
    await activity.locator('[data-memory=task-expand][aria-pressed=true]').waitFor()
    assert.ok(await main.evaluate(el => el.inert))
    assert.ok(Math.abs(await width() - normal.shell) <= 1)
    await expand.click()
    await verifyTaskSplit(chat)
    assert.equal(await input.inputValue(), delegation.followUp)
  }
  await currentTask.click()
  const activeCard = activity.locator('[data-group=active] article[data-expanded=true]')
  await expand(activeCard.locator('[data-memory=tree-toggle]').filter({ hasText: delegation.title }))
  await activeCard.locator('[data-memory=activity-project]').waitFor()
  await activeCard.locator('[data-memory=tree-execution]').filter({ hasText: 'fixture' }).waitFor()
  const currentId = await activeCard.getAttribute('data-task-id')
  assert.ok(currentId)
  assert.equal(await activeCard.locator('.mb-center-decisions, [data-memory=task-cleanup]').count(), 0,
    'An active assignment cannot be postponed, dismissed or cleaned up')
  if (boardSize) {
    await verifyTaskSplit(chat)
    await input.click()
    assert.equal(await input.inputValue(), delegation.followUp)
    await screenshot(chat, 'task-detail-938')
    await page.setViewportSize({ width: 470, height: 740 })
    await activity.locator('[data-memory=task-resize]').waitFor({ state: 'hidden' })
    await narrow('.mb-activity-layer .mb-activity', 'task-detail-narrow')
    assert.ok(await main.evaluate(el => el.inert))
    assert.equal(await activeCard.getAttribute('data-task-id'), currentId)
    await sizeTaskBoard(chat)
    await verifyTaskSplit(chat)
    assert.equal(await activeCard.getAttribute('data-task-id'), currentId)
    assert.equal(await input.inputValue(), delegation.followUp)
    await page.setViewportSize({ width: 1640, height: 900 })
    await verifyTaskSplit(chat)
  }
  await screenshot(chat, 'chat-task-center')
  await activity.locator('[data-memory="chat-back"]').press('Escape')
  await currentTask.waitFor()
  await activity.locator('[data-memory="chat-back"]').press('Escape')
  await activity.waitFor({ state: 'hidden' })
  assert.ok(await main.locator('header [data-memory=chat-activity]').evaluate(node => node === document.activeElement),
    'Closing the drawer returns focus to its trigger')
  if (boardSize) {
    const overview = chat.locator('.mb-crew-overview:visible')
    const task = overview.locator('.mb-overview-task[data-task-id="' + currentId + '"]')
    await task.locator('[data-memory=crew-overview-detail]').click()
    assert.equal(await activeCard.getAttribute('data-task-id'), currentId)
    await activity.locator('[data-memory=chat-back]').click()
    await overview.waitFor()
    await page.setViewportSize(boardSize)
  }
  assert.equal(await input.inputValue(), delegation.followUp, 'Closing the drawer preserves the draft')
  await main.locator('[data-memory=task-open]').first().click()
  assert.equal(await activeCard.getAttribute('data-task-id'), currentId, 'The dispatch link selects its own task')
  await activity.locator('[data-memory=task-origin]').click()
  await chat.locator('.mb-message[data-author=user]:focus').filter({ hasText: delegation.request }).waitFor()
  await main.locator('[data-memory=task-open]').first().click()
  await activity.locator('[data-memory=task-follow]').click()
  const reference = main.locator('[data-memory=task-reference]').filter({ hasText: delegation.title })
  await reference.waitFor()
  assert.equal(await input.inputValue(), delegation.followUp, 'Following a task preserves the current draft')
  await reference.click()
  await reference.waitFor({ state: 'detached' })
  await links.first().waitFor()
  assert.equal(await streaming.count(), 0, 'Background work must not stream into the chat')
  assert.doesNotMatch(await chat.innerText(), /This check must/)
  writeFileSync(release.heartbeat, '')
  await until(() => existsSync(checked), 'the DSH heartbeat')
  await stop.waitFor({ state: 'hidden' })
  assert.doesNotMatch(await chat.innerText(), /This check must/)
  await send(delegation.followUp)
  await replies.getByText(delegation.answer, { exact: true }).waitFor()
  const report = replies.filter({ hasText: delegation.summary })
  assert.equal(await report.count(), 0)
  writeFileSync(release.project, '')
  await report.locator('[data-memory="chat-project"]').waitFor()
  await report.locator('[data-mood=still]').waitFor()
  await links.first().filter({ hasText: t('complete') }).waitFor()
  await launcher().locator('.mb-chat-snippet').filter({ hasText: delegation.summary }).waitFor()
  await screenshot(page, 'chat-preview')
  assert.equal(await links.count(), 2, 'Dispatch and completion both link to the project')
  const details = report.locator('[data-memory="chat-details"]')
  const commands = report.getByText('git diff --check').first()
  assert.equal(await details.getAttribute('aria-expanded'), 'false')
  assert.ok(!await commands.isVisible(), 'The completion summary starts compact')
  await report.getByText(delegation.result).waitFor()
  await screenshot(chat, 'chat-completed')
  await expand(details)
  await commands.waitFor()
  // Markdown can remount between waitFor() and measurement. Reacquire both
  // boxes in that case, keeping the same visibility assertion below.
  const [viewport, box] = await until(async () => {
    const boxes = await Promise.all([main.locator('.mb-thread').boundingBox(), commands.boundingBox()])
    return boxes.every(Boolean) && boxes
  }, 'the expanded command and chat viewport', 3000)
  assert.ok(box.y >= viewport.y && box.y + box.height <= viewport.y + viewport.height,
    'Expanding execution details reveals the commands above the composer')
  await screenshot(chat, 'chat-details')
  await expand(details, false)
  await commands.waitFor({ state: 'hidden' })
  await links.last().click()
  await page.locator('[data-chat-turn]').getByText(delegation.summary, { exact: true }).first().waitFor()
  await preview.waitFor()
  await ordinaryRow.click()
  await page.locator('[data-conversation-session="' + ordinaryId + '"] [data-composer-seat]').waitFor()
  assert.equal(await page.locator('[data-memory="assignment"]:visible').count(), 0,
    'Switching to an ordinary conversation removes the assignment')
  await launcher().click()
  await report.waitFor()
  assert.equal(await report.count(), 1, 'Returning to CoBot does not replay the completion report')
  assert.equal(await chat.locator('[data-memory="chat-schedule"]').count(), 0)
  const avatarId = await main.locator('header .mb-avatar').getAttribute('data-avatar')
  assert.ok(avatarId)
  await main.locator('header [data-memory=chat-activity]').click()
  await activity.locator('[data-memory="chat-journal"]').click()
  assert.equal(await hubControl('activity-source').inputValue(), 'cobot')
  const cobotEntries = hubControl('activity-entry').and(page.locator('[data-source=cobot]'))
  await cobotEntries.and(page.locator('[data-kind=task]')).first().waitFor()
  await hubControl('activity-source').selectOption('all')
  const portraits = cobotEntries.locator('.mb-journal-node .mb-avatar[data-mood=still]')
  await portraits.first().waitFor()
  assert.equal(await portraits.count(), await cobotEntries.count())
  assert.ok(await portraits.evaluateAll((images, id) => images.every(image => image.dataset.avatar === id), avatarId))
  await screenshot(hub(), 'activity')
  await backFromHub()
  await report.waitFor()
  if (mode === 'web') {
    await page.setViewportSize({ width: 470, height: 740 })
    await input.waitFor()
    await narrow('.mb-chat', 'narrow')
    await verifyChatLayout(chat)
    const overview = await chatOverview(chat)
    await main.waitFor({ state: 'hidden' })
    assert.ok(await overview.evaluate(node => node.scrollWidth <= node.clientWidth + 1))
    await overview.locator('[data-memory=crew-close]').click()
    await input.waitFor()
  }
  await verifyMentions(chat, input, replies)
  await stop.waitFor({ state: 'hidden' })
  await chatSettings(chat)
  await navigateHub('usage')
  await selectReport('usage', 'report-scope-all')
  await hubControl('report-detail').first().waitFor()
  await screenshot(hub(), 'usage-report')
  await hubControl('report-logs').click()
  await currentPage('activity').waitFor({ state: 'attached' })
  await hubControl('run-step').first().waitFor()
  await screenshot(hub(), 'activity-calls')
  await navigateHub('usage')
  await hubControl('report-diagnostics').click()
  await hubControl('usage-tokens').waitFor()
  await screenshot(hub(), 'usage-assistant')
  await hubControl('usage-tokens').click()
  const usageDrawer = hubControl('usage-drawer')
  assert.match(await usageDrawer.textContent(), /50(?:\.0+)?%/)
  await hubControl('usage-close').click()
  await hubControl('usage-other').click()
  assert.match(await usageDrawer.textContent(), /bblog/)
  await hubControl('usage-close').click()
  await hubControl('usage-chat').click()
  await hubControl('usage-purpose').waitFor()
  await screenshot(page, 'usage-rounds')
  await hubControl('usage-close').click()
  await usageDrawer.waitFor({ state: 'hidden' })
  writeFileSync(release.history, '')
  await until(() => existsSync(release.history + '.ready'), 'the paged CoBot history')
  await navigateHub('open-chat')
  const thread = main.locator('.mb-thread')
  const history = replies.filter({ hasText: 'History item ' })
  const item = number => history.getByText('History item ' + number, { exact: true })
  await item(33).waitFor()
  assert.equal(await history.count(), 33, 'Initial loading fills the viewport without fetching all history')
  assert.equal(await thread.locator(':scope > button').count(), 0)
  await history.first().locator('[data-mood=still]').waitFor()
  assert.ok(await history.locator('[data-mood=still]').count() <= 2, 'Consecutive updates share a portrait')
  assert.ok(await history.last().getAttribute('title'), 'Each update has its full timestamp on hover')
  const breaks = await thread.locator('time.mb-time-break').count()
  assert.ok(breaks >= 1 && breaks <= 2, 'Consecutive updates share a time divider')
  assert.ok(await thread.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop < 2),
    'Opening the thread reveals the newest message')
  const scrollTo = (number, offset) => item(number).evaluate((node, y) => {
    node.closest('.mb-thread').scrollTop = y
    return node.getBoundingClientRect().top
  }, offset)
  const top = await scrollTo(33, 40)
  await item(1).waitFor()
  assert.ok(Math.abs((await item(33).boundingBox()).y - top) < 2, 'Prepending history preserves the reading position')
  const atTop = await scrollTo(1, 0)
  await answer.locator('[data-memory="receipt"]').waitFor()
  // The receipt can be in the DOM before the resize observer has delivered
  // its first frame. Measure the reading position after the browser paints.
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.ok(Math.abs((await item(1).boundingBox()).y - atTop) < 2, 'Late receipts above the viewport do not shift history')
  await thread.evaluate(node => { node.scrollTop = 0 })
  await thread.getByText('Check status', { exact: true }).waitFor()
  assert.equal(await history.count(), 65, 'Scrolling back to the first turn does not duplicate messages')
  const savedBriefing = replies.filter({ hasText: copy('#1421', 'PLAN-35') })
  await savedBriefing.scrollIntoViewIfNeeded()
  const anchors = savedBriefing.locator('a[href]')
  assert.deepEqual(await anchors.evaluateAll(links => links.map(a => [a.innerText.trim(), a.getAttribute('href')])),
    briefingLinks, 'Only labels with an explicit source become links')
  assert.equal((await savedBriefing.innerText()).replace(/\s+/gu, ''), briefingBody.replace(/\s+/gu, ''),
    'The original prose remains visible without a second list of URLs')
  await screenshot(savedBriefing, 'chat-source-links')
  await thread.evaluate(node => { node.scrollTop = 0 })
  const latest = chat.locator('[data-memory="chat-latest"]')
  await latest.waitFor()
  await screenshot(chat, 'chat-history')
  await latest.click()
  await latest.waitFor({ state: 'hidden' })
  assert.ok(await thread.evaluate(node => node.scrollHeight - node.clientHeight - node.scrollTop < 2),
    'Jumping to the latest message returns to the bottom')
  if (mode === 'web') {
    await send(delegation.parallel)
    const waiting = await chat.locator('.mb-typing').elementHandle()
    writeFileSync(release.parallel, '')
    const handoff = chat.locator('.mb-message[aria-busy=true]')
    const open = handoff.locator('[data-memory=task-open]')
    await open.waitFor()
    await verifyChatProgress(handoff, 'cobot_task', 'chat-progress-live')
    const receipt = replies.filter({ hasText: t('center.assigned', { count: 2 }) })
    assert.equal(await receipt.count(), 0, 'The live reply holds the link without a separate batch receipt')
    assert.ok(await waiting.evaluate(node => node.isConnected), 'Tool calls preserve the same waiting row')
    assert.equal(await thread.locator('.mb-worktrees, .mb-branch, .mb-tree-actions').count(), 0)
    await screenshot(chat, 'chat-worktree-handoff')
    await open.click()
    const expanded = activity.locator('article[data-expanded=true]')
    const card = expanded.locator('.mb-worktrees')
    const results = expanded.locator('.mb-center-reviews')
    const assignmentResult = async toggle => {
      const id = await toggle.getAttribute('data-session-id')
      assert.ok(id)
      return results.locator('.mb-center-result[data-session-id="' + id + '"]')
    }
    const closeCenter = () => activity.locator('[data-memory=chat-back]').click()
    const toggles = card.locator('[data-memory=tree-toggle]')
    const branches = toggles.locator('.mb-tree-name')
    await branches.nth(1).waitFor()
    const taskId = await expanded.getAttribute('data-task-id')
    assert.ok(taskId)
    assert.deepEqual(await toggles.evaluateAll(nodes => nodes.map(n => n.ariaExpanded)), ['false', 'false'])
    assert.equal(new Set(await branches.allTextContents()).size, 2, 'Both branch names are visible before expanding')
    await screenshot(chat, 'task-center-worktrees')
    const workspace = card.locator('[data-memory=tree-workspace]').filter({ hasText: 'bblog' })
    await expand(workspace, false)
    await toggles.first().waitFor({ state: 'hidden' })
    await expand(workspace)
    const execution = card.locator('[data-memory=tree-execution]')
    const teams = JSON.parse(readFileSync(release.parallel + '.team', 'utf8'))
    for (const [index, title] of delegation.titles.entries()) {
      const toggle = toggles.filter({ hasText: title })
      await expand(toggle)
      await card.locator('[data-memory=activity-project]').waitFor()
      assert.equal(await card.locator('[data-memory=tree-stop]').count(), 0)
      await execution.filter({ hasText: 'executor' }).filter({ hasText: index ? /high/i : /low/i }).waitFor()
      if (teams) await execution.getByText(t(index ? 'worktree.enabled' : 'worktree.disabled'), { exact: true }).waitFor()
      if (index) await narrow('.mb-activity-layer .mb-activity', 'task-worktree-expanded-narrow')
      await expand(toggle, false)
    }
    const previous = page.viewportSize()
    await sizeTaskBoard(chat)
    await verifyTaskSplit(chat)
    assert.equal(await expanded.getAttribute('data-task-id'), taskId)
    await screenshot(chat, 'task-worktrees-938')
    await page.setViewportSize(previous)
    const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' }).trim()
    const trees = git(repo, 'worktree', 'list', '--porcelain').split('\n').filter(line => line.startsWith('worktree ')).slice(1)
    assert.equal(trees.length, 2)
    for (const [index, tree] of trees.entries()) {
      const cwd = tree.slice('worktree '.length)
      await branches.filter({ hasText: git(cwd, 'branch', '--show-current') }).waitFor()
      const file = index + '.txt'
      writeFileSync(join(cwd, file), 'Isolated edit\n')
      git(cwd, 'add', file)
      git(cwd, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'commit', '-qm', 'Change')
    }
    assert.equal(git(repo, 'ls-files', '*.txt'), '')
    writeFileSync(release.trees, '')
    await results.locator('[data-memory=tree-review]').nth(1).waitFor()
    assert.equal(await card.locator('.mb-tree-stats, .mb-tree-dirty, [data-memory=tree-review]').count(), 0)
    assert.equal(await card.count(), 1, 'Completed assignments stay in one workspace')
    await expand(toggles.first())
    const details = (await assignmentResult(toggles.first())).locator('.mb-tree-result')
    await details.waitFor()
    assert.equal(await card.locator('[data-memory=tree-file]').count(), 0)
    if (!await details.evaluate(node => node.open)) await details.locator('summary').click()
    await details.getByText('Committed the change for review.').waitFor()
    await screenshot(chat, 'task-worktree-expanded')
    await expand(toggles.first(), false)
    await closeCenter()
    writeFileSync(release.verify, '')
    const verified = replies.filter({ hasText: delegation.verified })
    const taskDetails = verified.locator('[data-memory=task-open]')
    await taskDetails.waitFor()
    await stop.waitFor({ state: 'hidden' })
    await replies.filter({ hasText: delegation.parallelNote }).waitFor()
    assert.equal(await receipt.locator('[data-memory=task-open]').count(), 1, 'The original handoff remains actionable when results arrive')
    assert.equal(new Set(await thread.locator('.mb-result-name').allTextContents()).size, 2,
      'Parallel results are identified by the work assigned, even when their answers are identical')
    assert.equal(await thread.locator('.mb-worktrees, .mb-branch, .mb-tree-actions').count(), 0)
    await screenshot(chat, 'chat-worktree-results')
    await taskDetails.click()
    await activity.locator('[data-group=ended] [data-expanded=true] .mb-center-chip').filter({ hasText: t('complete') }).waitFor()
    assert.equal(await expanded.getAttribute('data-task-id'), taskId)
    assert.equal(await toggles.count(), 3, 'The verification stays with both worktrees in the same workspace')
    await toggles.filter({ hasText: delegation.check }).locator('[data-kind=original]').waitFor()
    await results.getByText(t('worktree.state.changes'), { exact: true }).nth(1).waitFor()
    const manual = expanded.locator('[data-memory=tree-pick], [data-memory=tree-select], [data-memory=tree-integrate], [data-memory=tree-existing]')
    assert.equal(await manual.count(), 0, 'Completed changes do not prompt for a branch selection')
    assert.equal(await toggles.locator('[data-kind=integratedTree]').count(), 0)
    assert.equal(await expanded.locator('[data-memory=task-cleanup]').count(), 0, 'Pending changes prevent cleanup')
    await screenshot(chat, 'task-center-results')
    await closeCenter()
    await send(delegation.combine)
    await replies.filter({ hasText: delegation.combining }).waitFor()
    await stop.waitFor({ state: 'hidden' })
    const failed = replies.filter({ hasText: 'One integration check failed.' })
    await failed.locator('[data-memory=task-open]').click()
    assert.doesNotMatch(await failed.innerText(), /COBOT_TEST/)
    assert.equal(await expanded.getAttribute('data-task-id'), taskId)
    // Wait for the Git status response. A failed verdict must remain visible
    // when the host also reports that the worktree requires a retest.
    const combined = card.locator('.mb-project').filter({ has: page.locator('[data-kind=integratedTree]') })
    const combinedResult = await assignmentResult(combined.locator('[data-memory=tree-toggle]'))
    await combinedResult.getByText(t('worktree.outcome.failed'), { exact: true }).waitFor()
    assert.equal(await toggles.count(), 4, 'The integration is a follow-up in the same task')
    await combined.locator('.mb-tree-outcome').filter({ hasText: t('worktree.sources') }).waitFor()
    assert.equal(await manual.count(), 0)
    await expanded.getByText(t('center.retest'), { exact: true }).waitFor()
    assert.equal(await input.inputValue(), '')
    assert.equal(git(repo, 'ls-files', '*.txt'), '')
    await screenshot(chat, 'task-integration-result')
    await expand(combined.locator('[data-memory=tree-toggle]'))
    await combined.locator('[data-memory=tree-report]').waitFor()
    await execution.filter({ hasText: 'fixture' }).waitFor()
    assert.doesNotMatch(await execution.innerText(), /executor/, 'Delegating with a model leaves the host default intact')
    await combinedResult.locator('[data-memory=tree-review]').click()
    const combinedReview = chat.locator('.mb-tree-review')
    await combinedReview.getByText(t('worktree.retest')).waitFor()
    assert.equal(await combinedReview.locator('[data-memory="tree-merge"]').count(), 0)
    await combinedReview.locator('[data-memory="tree-keep"]').click()
    await closeCenter()
    for (const op of ['merge', 'discard']) {
      if (op === 'merge') {
        await send(delegation.review)
        await replies.filter({ hasText: delegation.reviewNote }).waitFor()
        await stop.waitFor({ state: 'hidden' })
        await chat.locator('[data-memory=chat-approval]').getByText(delegation.titles[0]).waitFor()
        assert.equal(await activity.count(), 0)
        await screenshot(chat, 'chat-direct-review')
        await chat.locator('[data-memory=chat-confirm]').click()
      } else {
        const change = await assignmentResult(toggles.filter({ hasText: delegation.titles[1] }))
        await change.locator('[data-memory=tree-review]').click()
      }
      const review = chat.locator('.mb-tree-review')
      await review.locator('.mb-diff-line[data-change="add"] code').filter({ hasText: 'Isolated edit' }).waitFor()
      await review.locator('[data-memory="tree-raw"]').click()
      await review.locator('pre').filter({ hasText: '+Isolated edit' }).waitFor()
      await review.locator('[data-memory="tree-diff"]').click()
      await review.locator('[data-memory="tree-' + op + '"]').click()
      if (op === 'merge') await screenshot(page, 'chat-worktree-review')
      await review.locator('[data-memory="tree-confirm"]').click()
      if (op === 'merge') {
        await review.waitFor({ state: 'hidden' })
        await chat.locator('[data-memory=chat-approval]').waitFor({ state: 'hidden' })
        assert.equal(await activity.count(), 0)
        await taskDetails.click()
        assert.equal(await expanded.getAttribute('data-task-id'), taskId)
      }
      await results.getByText(t('worktree.' + (op === 'merge' ? 'merged' : 'discarded'))).waitFor()
    }
    assert.match(git(repo, 'ls-files', '*.txt'), /^[01]\.txt$/)
    await closeCenter()
    for (const action of ['merge', 'discard']) {
      const receipt = thread.locator('[data-memory=task-event][data-action=' + action + ']')
      await receipt.waitFor()
      assert.equal(await receipt.count(), 1)
      assert.equal(await receipt.locator('.mb-avatar').count(), 0)
    }
    await thread.evaluate(node => { node.scrollTop = node.scrollHeight })
    await screenshot(chat, 'chat-task-events')
    // Cancel the original task after its failed check, retaining the merge and its evidence.
    await page.setViewportSize({ width: 1640, height: 900 })
    await main.locator('header [data-memory=chat-activity]').click()
    const retry = activity.locator('[data-group=attention] .mb-center-card').filter({ hasText: t('center.retest') })
    await retry.hover()
    assert.equal(await retry.getAttribute('data-task-id'), taskId)
    await retry.locator('[data-memory=task-more]').click()
    await activity.getByRole('menu').locator('[data-memory=task-cancel]').click()
    await activity.locator('[data-memory=task-cancel-confirm]').click()
    const cancelled = thread.locator('[data-memory=task-event][data-action=cancel]')
    await cancelled.waitFor()
    await retry.waitFor({ state: 'detached' })
    await activity.locator('[data-memory=task-ended]').click()
    const kept = activity.locator('.mb-center-card[data-task-id="' + taskId + '"]')
    await kept.getByText(t('cancelled'), { exact: true }).waitFor()
    await thread.evaluate(node => { node.scrollTop = node.scrollHeight })
    await screenshot(chat, 'task-board-cancelled')
    await closeCenter()
    await cancelled.locator('[data-memory=task-open]').click()
    assert.equal(await expanded.getAttribute('data-task-id'), taskId)
    await expand(combined.locator('[data-memory=tree-toggle]'))
    await combinedResult.locator('[data-memory=tree-review]').waitFor()
    assert.equal(await expanded.locator('[data-memory=task-cancel]').count(), 0)
    await sizeTaskBoard(chat)
    await verifyTaskSplit(chat)
    assert.match(git(repo, 'ls-files', '*.txt'), /^[01]\.txt$/)
  }
  // Check the actual host renderer, including both site-specific and generic
  // glyphs. A block-level icon used to split every inline link onto new lines.
  await send(prose.question)
  await stop.waitFor({ state: 'hidden' })
  const reply = replies.filter({ has: page.locator('a[href="https://files.example.net/sample"]') })
  await reply.locator('code').waitFor()
  if (mode === 'web') {
    await verifyTaskSplit(chat)
    await activity.locator('article[data-expanded=true]').waitFor()
    await screenshot(chat, 'task-chat-reply-938')
    await activity.locator('[data-memory=chat-back]').click()
    await activity.waitFor({ state: 'hidden' })
    await verifyChatLayout(chat)
  }
  for (const width of mode === 'web' ? [470, 1360] : [null]) {
    if (width) await page.setViewportSize({ width, height: 800 })
    await reply.scrollIntoViewIfNeeded()
    const layout = await reply.evaluate(node => {
      const body = node.querySelector('[data-markdown-variant]')
      const [first, second] = body.querySelectorAll('p')
      const links = [...body.querySelectorAll('a[href]')]
      return {
        glyphs: links.map(link => getComputedStyle(link.querySelector('svg')).display),
        distinct: links.every(link => getComputedStyle(link).color !== getComputedStyle(first).color),
        gap: second.getBoundingClientRect().top - first.getBoundingClientRect().bottom,
        overflow: body.scrollWidth - body.clientWidth,
        codeLines: body.querySelector('code').getClientRects().length,
        emphasis: !!body.querySelector('strong'),
      }
    })
    assert.deepEqual(layout.glyphs, ['inline-block', 'inline-block', 'inline-block'])
    assert.equal(layout.codeLines, 1, 'Keep a short inline field name together')
    assert.ok(layout.distinct && layout.emphasis && layout.gap >= 8 && layout.overflow <= 1, JSON.stringify(layout))
    await screenshot(reply, width === 470 ? 'chat-prose-narrow' : 'chat-prose')
  }
}
try {
  mkdirSync(dshHome, { recursive: true })
  mkdirSync(area)
  mkdirSync(repo)
  mkdirSync(archive)
  mkdirSync(join(repo, 'docs'))
  writeFileSync(join(repo, 'guide.md'), 'Getting started')
  writeFileSync(join(repo, 'README.md'), 'Project overview')
  writeFileSync(join(repo, 'docs/file name.md'), mention.content)
  if (process.env.DSH_COBOT_CREW_ONLY) {
    writeFileSync(join(repo, 'docs/settings.html'), '<title>Settings</title>')
    copyFileSync(join(root, 'avatars/inkdot/portrait/idle.png'), join(repo, 'docs/settings preview.png'))
  }
  writeFileSync(join(archive, 'README-private.md'), 'Outside the granted workspace')
  execFileSync('git', ['init', '-q', '-b', 'main', repo])
  execFileSync('git', ['-C', repo, 'add', '.'])
  execFileSync('git', ['-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.org', 'commit', '-qm', 'Base'])
  const fixture = join(temp, 'fixture.cjs')
  copyFileSync(join(root, 'scripts/ui-verification/fixture.cjs'), fixture)
  writeFileSync(spec, JSON.stringify({
    repo, archive, conversation, crewExample, delegation, mention, prose, briefing, runtime, marker, lookup, correct, release, trigger, heartbeatStarted, checked, cancelled,
  }))
  const overlay = [
    { id: 'agent-default-model', config: { provider: 'ui-offline', model: 'fixture' } },
    { id: 'session-persistence-jsonl', config: { root: join(temp, 'sessions'), compression: 'none' } },
    { id: 'session-log-deepseek', config: { enabled: false } },
    { id: 'llm-deepseek', disabled: true },
    { insert: [
      // A fresh Desktop profile does not include the optional worktree service.
      ...(mode === 'web' || process.env.DSH_COBOT_CREW_ONLY
        ? [{ id: 'worktree', name: '@deepseek-ai/dsh-experimental-worktree' }] : []),
      { id: 'memory-ui-example', name: fixture, config: { spec } },
    ] },
  ]
  // The native shell can reorder PATH. Use the same Git that initialized the fixture.
  if (mode === 'desktop' && process.env.DSH_COBOT_CREW_ONLY)
    symlinkSync(execFileSync('which', ['git'], { encoding: 'utf8' }).trim(), join(temp, 'git'))
  // Keep connector discovery offline even on a host with a signed-in gh.
  writeFileSync(join(temp, 'gh'), `#!/bin/sh
if [ "$1" = api ]; then echo 101
elif [ "$1 $2" = "search repos" ]; then echo '[{"fullName":"example/dsh-plugin"}]'
else exit 1
fi
`, { mode: 0o700 })
  const env = { HOME: home, DSH_HOME: dshHome, DSH_AGENTS_HOME: join(temp, 'agents'),
    SHELL: '/bin/sh', PATH: [temp, dirname(process.execPath), dirname(cli), '/usr/bin:/bin:/usr/sbin:/sbin'].join(':'), LANG: 'en_US.UTF-8', TMPDIR: temp,
    GIT_CONFIG_NOSYSTEM: '1', XDG_DATA_HOME: join(home, 'xdg'),
    DSH_TELEMETRY_DISABLED: '1', DSH_TELEMETRY_MODE: 'DISABLED' }
  const hostVersion = execFileSync(cli, ['--version'], { cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
  if (mode === 'web' && process.env.DSH_EXPECT_VERSION) assert.equal(hostVersion, process.env.DSH_EXPECT_VERSION)
  const profile = join(dshHome, 'profiles', mode)
  if (mode === 'desktop') {
    // The bundled installer only accepts Desktop profiles initialized by the native shell.
    host = spawn(join(app, 'Contents/MacOS/DeepSeek Harness'), ['--user-data-dir=' + area], {
      cwd: repo, env, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    })
    host.stdout.on('data', b => { output += b })
    host.stderr.on('data', b => { output += b })
    await until(() => existsSync(join(profile, 'package.json')) && output.includes('dsh web:'),
      'the native desktop profile to initialize')
    await stopHost()
    output = ''
  }
  const tarball = process.argv[3] ? resolve(process.argv[3]) : join(temp, JSON.parse(execFileSync('npm',
    ['pack', '--json', '--silent', '--foreground-scripts=false', '--pack-destination', temp],
    { cwd: root, encoding: 'utf8' }))[0].filename)
  execFileSync(cli, ['plugin', '--profile', mode, 'add', '--offline', tarball], {
    cwd: repo, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 90_000,
  })
  const manifest = JSON.parse(readFileSync(join(profile, 'package.json'), 'utf8'))
  assert.ok(manifest.dependencies['dsh-cobot'])
  assert.ok(manifest.dsh.profile.bundles.includes('dsh-cobot'))
  const installed = createRequire(join(profile, 'package.json'))
  const moduleRoot = dirname(installed.resolve('dsh-cobot/package.json'))
  for (const path of ['dist/client.js', 'locale/zh.json', 'locale/en.json', 'locale/detail.zh.md', 'locale/detail.en.md',
    'dist/mobile/runtime.js', 'dist/mobile/qrcode.mjs', 'dist/mobile/access/automatic.js', 'dist/mobile/forge/index.js',
    'dist/mobile/forge/LICENSE', 'dist/mobile-web/index.html', 'dist/mobile-web/app.js', 'dist/mobile-web/app.css'])
    assert.ok(existsSync(join(moduleRoot, path)), 'missing installed file ' + path)
  assert.equal(installed.resolve('dsh-cobot/icon'), join(moduleRoot, installed('dsh-cobot/package.json').icon))
  for (const entry of ['client', 'icon', 'locale/en.json', 'locale/zh.json']) {
    assert.ok(existsSync(installed.resolve('dsh-cobot/' + entry)), 'unresolved installed UI export ' + entry)
  }
  writeFileSync(join(dshHome, 'cordis.patch.yml'), JSON.stringify(overlay))
  const endpointPort = await port()
  host = mode === 'web'
    ? spawn(cli, ['--profile', 'web', '--no-open', '--port', String(endpointPort)], { cwd: repo, env, detached: true })
    : spawn(join(app, 'Contents/MacOS/DeepSeek Harness'),
      ['--user-data-dir=' + area, '--remote-debugging-port=' + endpointPort], { cwd: repo, env, detached: true })
  host.stdout.on('data', b => { output += b })
  host.stderr.on('data', b => { output += b })
  // The fixture can create the file a moment before writing its JSON.
  const seed = JSON.parse(await until(() => existsSync(marker) && readFileSync(marker, 'utf8'),
    'the isolated example session'))
  assert.ok(!seed.error, seed.error)
  const webPetRequests = []
  if (mode === 'web') {
    const url = await until(() => output.match(/https?:\/\/[^\s<>]+\?token=[^\s<>]+/)?.[0], 'the browser launch URL')
    browser = await chromium.launch({ executablePath: chrome, headless: true })
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 },
      locale: lang === 'en' ? 'en-US' : 'zh-CN' })
    page = await context.newPage()
    page.on('request', request => {
      if (petRequest(request)) webPetRequests.push(request.postDataJSON().payload.op)
    })
    await page.goto(url, { waitUntil: 'domcontentloaded' })
  } else {
    browser = await chromium.connectOverCDP('http://127.0.0.1:' + endpointPort)
    const context = browser.contexts()[0]
    page = await until(() => context.pages().find(p => !p.url().startsWith('devtools:')), 'the desktop renderer')
    if (await page.locator('#api-key').isVisible().catch(() => false)) {
      await page.locator('#api-key').click()
      await page.locator('#skip-key').click()
      page = await until(() => context.pages().find(p => !p.isClosed() && !p.url().includes('welcome') &&
        p.url() !== 'about:blank' && !p.url().startsWith('devtools:')), 'the desktop workspace window')
    }
  }
  page.on('console', msg => { if (msg.type() === 'error' || msg.type() === 'warning') output += msg.text() + '\n' })
  page.on('pageerror', e => { output += e.message + '\n' })
  page.setDefaultTimeout(15_000)
  await openExample(page)
  await setHostLanguage(page)
  if (process.env.DSH_COBOT_CREW_ONLY) {
    // Only the full UI suite pauses the scheduled check to test silent delivery.
    writeFileSync(release.heartbeat, '')
    const { verifyCrew } = await import('./crew.mjs')
    // Leave a temporary uncommitted file in one source worktree. Task results
    // must react to an actual Git inspection, independently of the model reply.
    const worktrees = () => execFileSync('git', ['-C', repo, 'worktree', 'list', '--porcelain', '-z'], { encoding: 'utf8' })
    async function withPendingChange(verify) {
      const trees = worktrees().split('\0').filter(field => field.startsWith('worktree ')).map(field => field.slice(9))
      const source = process.env.DSH_COBOT_CLEANUP_ONLY && trees.length === 2 ? trees[1] :
        trees.find(path => existsSync(join(path, 'links.txt')) && !existsSync(join(path, 'style.txt')))
      assert.ok(source, 'Expected a temporary worktree of the isolated fixture')
      const pending = join(source, 'pending-review.txt')
      writeFileSync(pending, 'Pending review', { flag: 'wx' })
      try { await verify() } finally { rmSync(pending) }
    }
    // Include each checkout's path, branch and HEAD alongside the change in
    // the original workspace. Archiving conversations must preserve all four.
    function projectSnapshot() {
      const change = readFileSync(join(archive, 'review.txt'), 'utf8')
      assert.equal(change, 'Keep the original-directory change')
      return { trees: worktrees(), change }
    }
    function cleanupSnapshot() {
      const files = readdirSync(join(temp, 'sessions'), { recursive: true })
      const present = suffix => {
        const marker = release.project + suffix
        return existsSync(marker) && files.some(file => file.includes(readFileSync(marker, 'utf8')))
      }
      const branches = execFileSync('git', ['-C', repo, 'branch', '--list'], { encoding: 'utf8' })
      return { trees: worktrees(), branches, native: present('.native'), project: present('.started') }
    }
    await verifyCrew(page, seed.workspaceId, screenshot, (suffix = '') => writeFileSync(release.project + suffix, 'done'),
      crewExample, withPendingChange, projectSnapshot, openExample, cleanupSnapshot)
    console.log(process.env.DSH_COBOT_CLEANUP_ONLY
      ? 'Verified Bot cleanup previews, session deletion, Git reclamation and cleanup history with DSH ' + hostVersion
      : process.env.DSH_COBOT_BATCH_ONLY
      ? 'Verified Bot selection, group creation, guarded batch deletion, draft retention and narrow layout with DSH ' + hostVersion
      : process.env.DSH_COBOT_APPROVAL_ONLY
      ? 'Verified native project approval and rejection in a private Bot conversation with DSH ' + hostVersion
      : process.env.DSH_COBOT_HANDOFF_ONLY
      ? 'Verified session handoff, source navigation, cross-workspace delivery and Bot reassignment with DSH ' + hostVersion
      : process.env.DSH_COBOT_ROW_ACTIONS_ONLY
      ? 'Verified sidebar Bot settings and deletion, protected rows, keyboard focus, and narrow row layout with DSH ' + hostVersion
      : 'Verified crew chat, queued messages, task supplements, concurrent dispatch trees, conversation overview and settings, independent assistant and bot permissions, workspace grants and revocation, tag editing and lookup, pinning, task delivery, reversible session archiving, memory, automations and room reminder delivery with DSH ' + hostVersion)
  } else {
    await verifyWelcome()
    const records = await verifyLibrary(moduleRoot, profile, seed)
    await verifyUI(records, seed.sessionId)
    console.log('Verified collapsible sidebar and plugin navigation, assistant and memory settings, connector grants, token usage, library context restoration, receipts, chat layout, drafts, workspace access, file references, steering, streaming, cancellation, silent scheduled turns, task activity, completion reports and history scrolling' +
      (mode === 'web' ? ', narrow navigation, skill review, export and reminders, read-only MCP grants, parallel worktrees, review, merge and discard'
        : ', mobile LAN, tunnel and relay settings') + ' with DSH ' + hostVersion)
  }
  if (mode === 'web') assert.deepEqual(webPetRequests, [], 'Web never contacts the desktop pet service')
} catch (error) {
  const fixtureFailure = release.project + '.failure'
  if (existsSync(fixtureFailure)) console.error(readFileSync(fixtureFailure, 'utf8'))
  if (page) {
    await screenshot(page, 'failure').catch(() => {})
    console.error((await page.locator('body').innerText().catch(() => '')).slice(-1000))
  }
  console.error(output.replace(/([?&]token=)[^\s&]+/g, '$1<redacted>').slice(-3500))
  throw error
} finally {
  await Promise.all([stopHost(), mode === 'web' && browser?.close().catch(() => {})])
  rmSync(temp, { recursive: true, force: true, maxRetries: 3 })
}
