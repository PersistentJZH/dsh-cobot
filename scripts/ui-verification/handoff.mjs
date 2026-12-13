import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'

export async function verifyHandoff({page, mode, repo, t, seed, beginTask, command, screenshot, holdSummary}) {
  await seed()
  const zh = t('language') === 'zh'
  const goal = zh ? '修复导出后残留临时目录的问题' : 'Repair temporary directory cleanup after export'
  const next = zh ? '核对临时目录的清理顺序，再运行导出用例，确认写入失败时也会回收临时文件。' : 'Compare temporary directory cleanup.'
  const attempts = zh ? '调整等待时间后仍能复现。已排除超时，接手时可以直接检查清理函数。' : 'Increasing the timeout did not help.'
  const blocker = zh ? '写入失败时偶尔会留下空目录，触发条件还需要确认。' : 'A failed write occasionally leaves an empty directory.'
  const secondGoal = zh ? '核对两轮会话中的导出检查' : 'Review the export checks across both turns'
  const generatedNext = zh ? '比对两轮的导出结果。' : 'Compare the two export results.'
  const chat = page.locator('[data-conversation-session]').first()
  const source = await chat.getAttribute('data-conversation-session')
  const dialog = page.getByRole('dialog', {name:t('handoff.menu')})
  const editor = page.locator('[data-composer-input][contenteditable=true]')
  const click = key => dialog.getByRole('button', {name:t('handoff.' + key), exact:true}).click()
  const field = key => dialog.getByRole('textbox', {name:t('handoff.' + key), exact:true})
  const product = page.locator('[data-composer-card]:visible button[data-memory-toolbar]')
  const entry = page.getByRole('menuitem', {name:t('handoff.menu')})
  const progress = dialog.getByRole('region', {name:t('handoff.progress')})
  const confirmation = page.getByRole('dialog', {name:t('handoff.deleteTitle'), exact:true})
  const confirmButton = confirmation.getByRole('button', {name:t('handoff.delete'), exact:true})
  const noteField = number => progress.getByRole('textbox', {name:t('handoff.progressNumber', {number}), exact:true})
  const evidence = count => progress.locator('.bh-evidence > summary').filter({hasText:t('handoff.evidenceCount', {count})})
  const option = cmd => progress.locator('.bh-option').filter({has:page.getByText(cmd, {exact:true})})
  const include = cmd => option(cmd).locator('label.bh-choice').first().getByRole('checkbox')
  const logoAsset = readFileSync(new URL('../../client/memory-icon.svg', import.meta.url), 'utf8')
  async function verifyLogo(svg) {
    assert.ok(await svg.evaluate((el, asset) => {
      const paths = image => Array.from(image.querySelectorAll('path'), path => path.getAttribute('d')).join(' ')
      return paths(el) === paths(new DOMParser().parseFromString(asset, 'image/svg+xml')) &&
        el.getAttribute('aria-hidden') === 'true'
    }, logoAsset), 'the product menu and handoff dialog use the project logo')
  }
  async function openFromMenu() { await product.click(); await entry.click() }
  async function expand(key) {
    const summary = dialog.locator('summary').filter({hasText:t('handoff.' + key)})
    if (!await summary.evaluate(el => el.parentElement.open)) await summary.click()
  }
  async function pick(title) { await dialog.getByRole('button', {name:title, exact:true}).click() }
  async function selectMode(value) {
    await product.click()
    await page.getByRole('menuitemradio', {name:t('projectMode.' + value), exact:true}).click()
    await page.locator('[data-composer-card]:visible button[data-memory-toolbar="' + value + '"]').waitFor()
  }
  async function sendCard() {
    const content = await editor.innerText()
    for (const part of [command, goal, next, attempts, 'handoff-verification']) assert.ok(content.includes(part), part)
    assert.doesNotMatch(content, /Selected project agreement|附带的项目约定/, 'no attached agreement text in the editable draft')
    await editor.press('Enter')
    await page.getByText('Resumed from verified handoff.', {exact:true}).waitFor()
  }

  // Playwright can pause the Web HTTP request. Desktop routes the same RPC through native IPC.
  async function verifyConfirmationRecovery(saved) {
    const confirm = '**/api/project-memory-ui/handoff-confirm'
    const changeCheckout = async route => {
      execFileSync('git', ['-C', repo, 'switch', '-qc', 'handoff-verification-retry'])
      await route.continue()
    }
    await page.route(confirm, changeCheckout, {times:1})
    await click('loadDiff')
    await dialog.getByText(t('error.handoff_changed'), {exact:false}).waitFor()
    assert.equal((await editor.innerText()).trim(),'','a rejected, untouched draft was retired')
    assert.match(await dialog.locator('.bh-warning').innerText(), /handoff-verification-retry/)

    const pause = () => ({started:Promise.withResolvers(), release:Promise.withResolvers()})
    const first = pause(), second = pause(), attemptsToHold = [first,second]
    // Keep one route installed for both overlapping requests. Removing the last route
    // while one request is paused can cause Chromium to continue it automatically.
    const intercept = async route => {
      const attempt = attemptsToHold.shift()
      if (!attempt) return route.continue()
      const packet = route.request().postDataJSON()
      attempt.started.resolve({request:route.request(), payload:packet.payload})
      await attempt.release.promise
      if (attempt === first) return route.continue({postData:JSON.stringify({...packet,payload:{...packet.payload,id:'invalid'}})})
      await route.continue()
    }
    await page.route(confirm,intercept)
    let original
    const addition = ' Please keep my note.'
    try {
      await click('loadDiff')
      const held = await first.started.promise
      original = held.payload
      await dialog.getByText(t('handoff.confirming'), {exact:true}).waitFor()
      await click('close')
      await saved.click()
      await pick(goal)
      await click('loadDiff')
      const retry = await second.started.promise
      assert.deepEqual(retry.payload.ticket,original.ticket)
      first.release.resolve()
      await (await held.request.response()).finished()
      await click('close')
      assert.ok((await editor.innerText()).includes(goal),'an older failure preserves the draft being confirmed by the retry')
      await editor.click()
      await editor.evaluate(el => {
        const range = document.createRange()
        range.selectNodeContents(el); range.collapse(false)
        const selection = getSelection()
        selection.removeAllRanges(); selection.addRange(range)
      })
      await page.keyboard.insertText(addition)
      // The second request still holds a genuine, now stale ticket. Going back
      // to the same mode must not make that ticket valid again.
      await selectMode('temporary')
      await selectMode('all')
      second.release.resolve()
      await (await retry.request.response()).finished()
    } finally {
      first.release.resolve(); second.release.resolve()
      await page.unroute(confirm,intercept)
    }
    const edited = await editor.innerText()
    assert.ok(edited.includes(addition.trim()),'a failed acknowledgement preserves later edits')
    await saved.click()
    await pick(goal)
    const writes = []
    const track = req => { if (/\/handoff-(input|confirm)$/.test(req.url())) writes.push(req.url().split('-').at(-1)) }
    let recovery, renewed
    const disconnect = async route => {
      const {payload} = route.request().postDataJSON()
      if (payload.submittedOnly) {
        recovery = payload
        return route.continue()
      }
      renewed = payload
      await route.abort('internetdisconnected')
    }
    await page.route(confirm, disconnect)
    page.on('request',track)
    try {
      await click('loadDiff')
      await dialog.getByText(t('error.handoff_draft_unconfirmed'), {exact:false}).waitFor()
    } finally {
      page.off('request',track)
      await page.unroute(confirm, disconnect)
    }
    assert.deepEqual(writes, ['confirm','input','confirm'], 'check for a sent card before renewing a rejected ticket')
    assert.deepEqual(recovery.ticket, original.ticket)
    assert.equal(recovery.firstSeq, original.firstSeq)
    assert.ok(renewed.ticket.projectGeneration > original.ticket.projectGeneration)
    assert.equal(renewed.ticket.digest, original.ticket.digest)
    assert.equal(await editor.innerText(), edited, 'renewing a rejected ticket leaves the edited draft intact')
    writes.length = 0
    const sent = Promise.withResolvers()
    await page.route(confirm, async route => { await sent.promise; await route.abort('internetdisconnected') }, {times:1})
    const retried = page.waitForRequest(confirm)
    const disconnected = page.waitForEvent('requestfailed', req => req.url().endsWith('/handoff-confirm'))
    page.on('request',track)
    try {
      await click('loadDiff')
      const retry = (await retried).postDataJSON().payload
      assert.deepEqual(retry.ticket,renewed.ticket)
      assert.equal(retry.firstSeq,renewed.firstSeq)
      await click('close')
      await selectMode('temporary')
      assert.ok((await editor.innerText()).includes(addition.trim()))
      await sendCard()
    } finally { sent.resolve(); page.off('request',track) }
    await disconnected
    assert.deepEqual(writes,['confirm'],'a network error retries the same confirmation')

    await page.reload({waitUntil:'domcontentloaded'})
    await page.getByText('Resumed from verified handoff.', {exact:true}).waitFor()
    const pending = page.locator('[data-memory-turn-receipts]').first()
    await pending.locator('[data-handoff-omitted]').waitFor()
    assert.equal(await pending.locator('[data-handoff-omitted]').innerText(), t('handoff.omitted', {count:1}))
    await pending.locator(':scope > summary').click()
    await pending.locator('[data-handoff-unconfirmed]').waitFor()
    assert.equal(await pending.locator('[data-handoff-unconfirmed]').innerText(), t('handoff.unconfirmed', {count:1}))
    assert.equal(await pending.locator('[data-handoff-received]').count(), 0, 'issuing a ticket does not confirm receipt')
    assert.equal(await pending.getByText(t('turnReceipts.empty'), {exact:true}).count(), 0)
    await pending.locator(':scope > summary').click()
    await selectMode('all')
    const freshDraft = 'My next question about a different task.'
    await editor.fill(freshDraft)
    await openFromMenu()
    await click('library')
    await pick(goal)
    writes.length = 0
    page.on('request',track)
    try {
      const repairing = page.waitForRequest(confirm)
      await click('loadDiff')
      const repair = (await repairing).postDataJSON().payload
      assert.equal(repair.submittedOnly,true)
      assert.deepEqual(repair.ticket,renewed.ticket)
      assert.equal(repair.firstSeq,renewed.firstSeq)
      await page.getByText(t('handoff.sentUnconfirmed', {count:1}), {exact:true}).waitFor()
      await dialog.waitFor({state:'detached'})
    } finally { page.off('request',track) }
    assert.deepEqual(writes,['confirm'],'repairing a sent card never initializes a second draft')
    assert.equal(await editor.innerText(),freshDraft)
  }

  async function verifyLateConfirmation() {
    // A normal acknowledgement can also arrive after the user closes the dialog
    // and sends. It must report the omission without waiting for manual recovery.
    const confirm = '**/api/project-memory-ui/handoff-confirm'
    const release = Promise.withResolvers()
    const alert = page.getByText(t('handoff.sentUnconfirmed', {count:1}), {exact:true})
    await alert.waitFor({state:'hidden'})
    await editor.fill('')
    await openFromMenu()
    await click('library')
    await pick(goal)
    const hold = async route => { await release.promise; await route.continue() }
    await page.route(confirm, hold, {times:1})
    try {
      const sent = page.waitForRequest(confirm)
      await click('loadDiff')
      const request = await sent
      assert.equal(request.postDataJSON().payload.submittedOnly, undefined)
      await dialog.getByText(t('handoff.confirming'), {exact:true}).waitFor()
      await click('close')
      await editor.press('Enter')
      const turn = page.locator('[data-memory-turn-receipts]').nth(1)
      await turn.locator('[data-handoff-omitted]').waitFor()
      release.resolve()
      await alert.waitFor()
      assert.equal((await editor.innerText()).trim(), '', 'a late confirmation never resends the draft')
    } finally {
      release.resolve()
      await page.unroute(confirm, hold)
    }
  }

  await openFromMenu()
  await verifyLogo(dialog.getByRole('heading', {name:t('handoff.menu'), exact:true}).locator('svg'))
  await dialog.getByText(t('handoff.noTask'), {exact:true}).waitFor()
  assert.equal(await dialog.locator('footer, textarea').count(), 0)
  assert.equal(await dialog.getByRole('button', {name:t('handoff.retry')}).count(), 0)
  await screenshot(dialog, 'handoff-no-task')
  await click('library')
  await dialog.getByText(t('handoff.empty'), {exact:true}).waitFor()
  await click('close')
  await openFromMenu()
  await dialog.getByText(t('handoff.noTask'), {exact:true}).waitFor()
  await click('close')
  await beginTask()
  await verifyLogo(product.locator('svg').first())
  assert.equal(await product.locator('[data-memory-toolbar-label]').textContent(), 'Memory Bond')
  await product.click()
  await entry.waitFor()
  await entry.locator('svg[aria-hidden=true] path').waitFor()
  await screenshot(page.getByRole('menu').filter({has:entry}).first(), 'handoff-menu')
  await entry.click()
  await dialog.getByRole('heading', {name:secondGoal}).waitFor()
  assert.ok(await dialog.evaluate(el => el.matches(':modal')))
  assert.equal(await dialog.getByRole('textbox').count(), 0, 'opens as a readable brief')
  await dialog.getByText(generatedNext, {exact:true}).waitFor()
  assert.ok(await dialog.locator('.bh-next').evaluate(el => {
    const css = getComputedStyle(el)
    return css.borderLeftWidth === '0px' && css.backgroundColor === 'rgba(0, 0, 0, 0)' && !el.querySelector('svg')
  }), 'next step uses the host text layout')

  assert.equal(await progress.locator('.bh-record:visible').count(), 0)
  await evidence(2).click()
  assert.deepEqual(await progress.locator('.bh-record pre:first-of-type').allInnerTexts(), [command, 'echo handoff-second-check'])
  await screenshot(dialog, 'handoff-evidence')
  await click('adjustRecords')
  const second = 'echo handoff-second-check'
  assert.ok(await include(command).isChecked() && await include(second).isChecked())
  assert.equal(await include('pwd').isChecked(), false)
  await screenshot(dialog, 'handoff-record-picker')
  await include(command).uncheck()
  await include(second).uncheck()
  await click('done')
  assert.equal(await progress.locator('.bh-evidence').count(), 0)
  assert.ok(await progress.locator('.bh-progress-item p').isVisible(), 'text-only progress remains visible')
  await click('adjustRecords')
  await include('pwd').check()
  await click('done')
  await progress.getByText(t('handoff.additionalCount',{count:1}),{exact:true}).waitFor()
  await click('adjustRecords')
  await option('pwd').locator('summary').filter({hasText:t('handoff.additional')}).click()
  await option('pwd').locator('details .bh-choice input').check()
  await click('done')
  await evidence(1).click()
  assert.equal(await progress.locator('.bh-record pre:first-of-type').innerText(), 'pwd')
  await click('adjustRecords')
  await include('pwd').uncheck()
  await include(command).check()
  await include(second).check()
  await click('done')
  await click('edit')
  await field('goal').fill(goal)
  await field('next').fill('')
  assert.ok(await dialog.getByRole('button', {name:t('handoff.save'), exact:true}).isDisabled())
  await field('next').fill(next)
  await click('addProgress')
  await noteField(2).fill('Temporary edit')
  await progress.locator('.bh-progress-item').nth(1).getByRole('button',{name:t('handoff.removeProgress')}).click()
  await noteField(1).fill(attempts.repeat(5))
  await dialog.evaluate(el => el.style.setProperty('inline-size', '320px'))
  assert.ok(await noteField(1).evaluate(el => el.scrollHeight <= el.clientHeight + 2), 'wrapped draft has no inner scroll')
  assert.ok(await dialog.evaluate(el => {
    const b = el.querySelector('.bh-body'), f = el.querySelector('footer').getBoundingClientRect()
    b.scrollTop = b.scrollHeight
    return b.scrollWidth <= b.clientWidth + 1 && f.bottom <= el.getBoundingClientRect().bottom + 1
  }), 'narrow dialog keeps its actions visible')
  await dialog.evaluate(el => el.style.removeProperty('inline-size'))
  await noteField(1).fill(attempts)
  await click('addBlocker')
  await field('blocker').fill(blocker)
  await screenshot(dialog, 'handoff-edit')
  await click('adjustRecords')
  await include(second).uncheck()
  await click('done')
  await expand('agreements')
  const agreement = dialog.locator('label.bh-agreement').first()
  const receiptLabel = await agreement.locator('small').innerText()
  const turnIds = await chat.locator('[data-chat-turn]').evaluateAll(rows => rows.map(row => row.dataset.chatTurn))
  const receiptTurn = turnIds.find(turn => t('handoff.receipt', {turn, rev:1}) === receiptLabel)
  assert.ok(receiptTurn, 'the selected agreement refers to a turn in this session')
  await agreement.getByRole('checkbox').check()

  // Draft text and evidence selections survive navigation. Copying does not create a card.
  await click('library')
  await dialog.getByText(t('handoff.empty'), {exact:true}).waitFor()
  await click('current')
  assert.equal(await noteField(1).inputValue(), attempts)
  await expand('agreements')
  assert.ok(await dialog.getByRole('checkbox').first().isChecked())
  await click('adjustRecords')
  assert.equal(await include(second).isChecked(), false)
  await include(second).check()
  await click('done')
  await click('preview')
  await dialog.getByRole('heading', {name:goal}).waitFor()
  await click('close')
  await openFromMenu()
  await dialog.getByRole('heading', {name:goal}).waitFor()
  await expand('agreements')
  assert.ok(await dialog.getByRole('checkbox').first().isChecked(), 'returning from the chat restores reviewed selections')
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {configurable:true,
    value:{writeText:async text => {window.testHandoffClipboard = text}}}))
  await dialog.getByText(t('handoff.agreementDelivery'), {exact:true}).waitFor()
  await agreement.getByRole('checkbox').uncheck()
  await click('copy')
  await dialog.getByRole('button', {name:t('handoff.copied')}).waitFor()
  assert.doesNotMatch(await page.evaluate(() => window.testHandoffClipboard), /Selected project agreement|附带的项目约定/,
    'available agreements stay out of the copy until selected')
  await agreement.getByRole('checkbox').check()
  await click('copy')
  await dialog.getByRole('button', {name:t('handoff.copied')}).waitFor()
  const exported = await page.evaluate(() => window.testHandoffClipboard)
  assert.match(exported, /^# (Task handoff|任务交接)/)
  assert.match(exported, /Selected project agreement|附带的项目约定/, 'explicit export includes the selected agreement')
  for (const part of [goal, next, blocker, attempts, command, second]) assert.ok(exported.includes(part), part)
  assert.ok(!exported.includes('pwd'))
  assert.ok(!exported.includes(source))
  await click('library')
  await dialog.getByText(t('handoff.empty'), {exact:true}).waitFor()
  await click('current')
  await screenshot(dialog, 'handoff-preview')
  await evidence(2).click()
  await click('save')
  await dialog.getByText(t('handoff.saved'), {exact:true}).waitFor()
  await page.evaluate(() => Object.defineProperty(navigator, 'clipboard', {configurable:true,
    value:{writeText:async () => {throw Error('clipboard unavailable')}}}))
  await click('copy')
  assert.equal(await dialog.getByLabel(t('handoff.copyManual')).inputValue(), exported)
  await evidence(2).click()
  await progress.locator('.bh-turn-link').first().click()
  await dialog.waitFor({state:'detached'})

  // The user can retry and browse saved cards during generation, then continue without editing.
  holdSummary('fail')
  try {
    await openFromMenu()
    await dialog.getByText(t('error.handoff_generation_failed'), {exact:true}).waitFor()
    await dialog.getByRole('alert').getByRole('heading', {name:t('handoff.generationError')}).waitFor()
    assert.equal(await dialog.getByRole('textbox').count(), 0)
    assert.equal(await dialog.locator('.bh-wait-logo').count(), 0)
    await screenshot(dialog, 'handoff-retry')
    await click('backToChat')
    await dialog.waitFor({state:'detached'})
    await openFromMenu()
    await dialog.getByText(t('error.handoff_generation_failed'), {exact:true}).waitFor()
    holdSummary(true)
    await click('retry')
    await dialog.getByText(t('handoff.suggesting'), {exact:true}).waitFor()
    const mark = dialog.getByRole('status').locator('.bh-wait-logo')
    await verifyLogo(mark.locator('svg'))
    await page.emulateMedia({reducedMotion:'no-preference'})
    assert.ok(await mark.evaluate(async el => {
      const first = getComputedStyle(el).transform
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
      return el.getAnimations().some(animation => animation.playState === 'running') && getComputedStyle(el).transform !== first
    }), 'the project logo rotates during generation')
    await screenshot(dialog, 'handoff-waiting')
    await page.emulateMedia({reducedMotion:'reduce'})
    assert.equal(await mark.evaluate(el => getComputedStyle(el).animationName), 'none')
    await page.emulateMedia({reducedMotion:null})
    assert.equal(await dialog.getByRole('button', {name:t('handoff.edit'), exact:true}).count(), 0)
    assert.equal(await dialog.locator('footer').count(), 0)
    await click('library')
    await dialog.getByRole('button', {name:goal, exact:true}).waitFor()
    await click('current')
    await dialog.getByText(t('handoff.suggesting'), {exact:true}).waitFor()
  } finally { holdSummary(false) }
  await dialog.getByRole('heading', {name:secondGoal}).waitFor()
  await dialog.getByText(generatedNext, {exact:true}).waitFor()
  await click('edit')
  await click('removeProgress')
  await click('preview')
  await progress.getByRole('heading', {name:t('handoff.progress')}).waitFor()
  await progress.getByText(t('handoff.none'), {exact:true}).waitFor()
  assert.equal(await progress.locator('.bh-record').count(), 0)
  await screenshot(dialog, 'handoff-no-progress')
  await click('continue')
  await page.waitForFunction(({source, secondGoal}) =>
    document.querySelector('[data-conversation-session]')?.dataset.conversationSession !== source &&
    !document.querySelector('.bond-handoff-dialog') &&
    document.querySelector('[data-composer-input][contenteditable=true]')?.innerText.includes(secondGoal),
    {source, secondGoal})
  assert.ok((await editor.innerText()).includes(t('handoff.none')))
  assert.equal(await page.locator('[data-handoff-received]').count(), 0)

  // A different checkout requires explicit confirmation; loading cannot replace an existing draft.
  execFileSync('git', ['-C', repo, 'switch', '-qc', 'handoff-verification'])
  try {
    const saved = page.locator('[data-handoff-resume]')
    await verifyLogo(saved.locator('svg'))
    await saved.click()
    const search = dialog.getByRole('searchbox', {name:t('handoff.search')})
    await dialog.getByRole('button', {name:secondGoal, exact:true}).waitFor()
    await screenshot(dialog, 'handoff-library')
    await search.fill('unmatched-handoff-query')
    await dialog.getByText(t('handoff.noMatches'), {exact:true}).waitFor()
    await search.fill(goal)
    await pick(goal)
    assert.match(await dialog.locator('.bh-warning').innerText(), /main.*handoff-verification/)
    await screenshot(dialog, 'handoff-branch')
    const issued = []
    const captureInputs = request => { if (request.url().endsWith('/handoff-input')) issued.push(request) }
    page.on('request', captureInputs)
    try {
      await click('loadDiff')
      await dialog.getByText(t('error.handoff_draft_busy')).waitFor()
    } finally { page.off('request', captureInputs) }
    assert.equal(issued.length, 0, 'a busy editor does not create a pending handoff')
    await click('close')
    assert.ok((await editor.innerText()).includes(secondGoal))
    await editor.click()
    await editor.press('ControlOrMeta+a')
    await editor.press('Backspace')
    await page.waitForFunction(() => document.querySelector('[data-composer-input][contenteditable=true]')?.innerText.trim() === '')
    await saved.click()
    await pick(goal)
    if (mode === 'web') await verifyConfirmationRecovery(saved)
    else {
      await click('loadDiff')
      await dialog.waitFor({state:'detached'})
      await sendCard()
    }
    const receipt = page.locator('[data-memory-turn-receipts]').first()
    await receipt.locator(':scope > summary').click()
    const received = receipt.locator('[data-handoff-received]')
    await received.getByText(goal).waitFor()
    const version = received.getByText(t('turnReceipts.version', {rev:1}), {exact:false})
    const unconfirmed = received.getByRole('status')
    if (mode === 'desktop') {
      await version.waitFor()
      assert.equal(await receipt.locator('[data-handoff-unconfirmed]').count(), 0)
      assert.equal(await unconfirmed.count(), 0, 'a delivered agreement needs no retry notice')
    } else {
      assert.equal(await version.count(), 0, 'repairing an unconfirmed input cannot claim delivery of its agreements')
      assert.equal(await unconfirmed.innerText(), t('handoff.unconfirmed', {count:1}))
      assert.equal(await receipt.getByText(t('turnReceipts.empty'), {exact:true}).count(), 0)
      await verifyLateConfirmation()
    }
    await openFromMenu()
    await click('library')
    await pick(goal)
    await expand('agreements')
    await dialog.getByRole('button', {name:receiptLabel, exact:true}).click()
    await chat.locator('[data-project-memory-turn="' + receiptTurn + '"] details[open]').waitFor()
    assert.equal(await chat.getAttribute('data-conversation-session'), source)
    await openFromMenu()
    await click('library')
    await pick(goal)
    await click('delete')
    await confirmation.getByText(goal, {exact:true}).waitFor()
    await confirmation.getByRole('button', {name:t('cancel'), exact:true}).click()
    await dialog.getByRole('heading', {name:goal, exact:true}).waitFor()
    await click('delete')
    await confirmButton.click()
    await dialog.getByText(t('handoff.deleted'), {exact:true}).waitFor()
    assert.equal(await dialog.getByRole('button', {name:goal, exact:true}).count(), 0)
    await pick(secondGoal)
    await progress.getByText(t('handoff.none'), {exact:true}).waitFor()
    await click('library')
    const removeSaved = dialog.getByRole('button', {name:t('handoff.deleteNamed', {goal:secondGoal}), exact:true})
    await removeSaved.click()
    await confirmation.getByText(secondGoal, {exact:true}).waitFor()
    await screenshot(confirmation, 'handoff-delete')
    await page.keyboard.press('Escape')
    await confirmation.waitFor({state:'detached'})
    assert.ok(await removeSaved.evaluate(el => el === document.activeElement), 'cancel restores focus to the saved card action')
    await removeSaved.click()
    await confirmButton.click()
    await dialog.getByText(t('handoff.empty'), {exact:true}).waitFor()
  } finally { execFileSync('git', ['-C', repo, 'switch', '-q', 'main']) }
}
