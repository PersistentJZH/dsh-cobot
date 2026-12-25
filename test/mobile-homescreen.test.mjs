import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import { chromium, webkit } from 'playwright-core'
import qrcode from 'qrcode-generator'
import { assets } from '../src/mobile/http.ts'

const chrome = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const origin = 'https://cobot.test'
const invite = 'a'.repeat(43)
const link = origin + '/#invite=' + invite
const qr = qrcode(0, 'M')
qr.addData(link)
qr.make()
const axes = [...Array(qr.getModuleCount()).keys()]
const modules = axes.map(y => axes.map(x => qr.isDark(y, x)))

// A camera backed by a canvas. Exercise the bundled decoder, with no hardware
// access and no system prompts, and keep the real MediaStream track lifecycle.
function installCamera(modules) {
  Object.defineProperty(navigator, 'standalone', { value: true })
  const camera = window.camera = { tracks: [], showCode: false }
  Object.defineProperty(navigator, 'mediaDevices', { value: {
    async getUserMedia() {
      const canvas = document.createElement('canvas')
      canvas.width = canvas.height = (modules.length + 8) * 10
      const ctx = canvas.getContext('2d')
      const stream = canvas.captureStream(12)
      camera.tracks.push(...stream.getTracks())
      const timer = setInterval(() => {
        if (!stream.active) return clearInterval(timer)
        ctx.fillStyle = 'white'
        ctx.fillRect(0, 0, canvas.width, canvas.height)
        if (!camera.showCode) return
        ctx.fillStyle = 'black'
        modules.forEach((row, y) => row.forEach((dark, x) => {
          if (dark) ctx.fillRect((x + 4) * 10, (y + 4) * 10, 10, 10)
        }))
      }, 80)
      return stream
    },
  } })
}

async function homeScreen(t, browser) {
  const page = await browser.newPage({ locale: 'zh-CN', isMobile: true, hasTouch: true,
    viewport: { width: 390, height: 844 }, serviceWorkers: 'block' })
  t.after(() => page.close())
  page.setDefaultTimeout(5000)
  await page.addInitScript(installCamera, modules)
  const files = assets()
  const calls = [], errors = []
  const server = { approved: false, revoked: false }
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', route => {
    const request = route.request()
    const url = new URL(request.url())
    const file = files.get(url.pathname)
    if (url.origin === origin && file && request.method() === 'GET' && !url.search) return route.fulfill({
      headers: { 'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; " +
        "connect-src 'self'; img-src 'self' data:; manifest-src 'self'; base-uri 'none'; form-action 'none'" },
      body: file.data, contentType: file.mime,
    })
    if (url.origin !== origin || !url.pathname.startsWith('/mobile/v1/') || request.method() !== 'POST') {
      errors.push(request.url())
      return route.abort()
    }
    const action = url.pathname.slice('/mobile/v1/'.length)
    calls.push({ action, body: request.postDataJSON() })
    const expiresAt = Date.now() + 60000
    if (action === 'pair/start') return route.fulfill({ json: { code: '001234', claim: 'test', expiresAt } })
    if (action === 'pair/finish') return server.approved
      ? route.fulfill({ json: { csrf: 'fixture', role: 'view', expiresAt } })
      : route.fulfill({ status: 202, json: { retryAfter: 0.1 } })
    if (action === 'view' && !server.revoked && request.headers()['x-cobot-csrf'] === 'fixture')
      return route.fulfill({ json: { role: 'view', expiresAt, cursor: 'test', messages: [], tasks: [], draft: '' } })
    return route.fulfill({ status: 401, json: { code: 'unauthorized' } })
  })
  await page.goto(origin + '/')
  await page.locator('#scan').waitFor()
  await page.locator('#pastePair').waitFor()
  await page.locator('#photo').waitFor()
  assert.deepEqual(await page.evaluate(() => [camera.tracks.length, sessionStorage.length, localStorage.length]), [0, 0, 0])
  const changeVisibility = hidden => page.evaluate(hidden => {
    Object.defineProperty(document, 'hidden', { value: hidden, configurable: true })
    document.dispatchEvent(new Event('visibilitychange'))
  }, hidden)
  return { page, calls, errors, server, changeVisibility }
}

for (const [engine, executablePath] of [[webkit, webkit.executablePath()], [chromium, chrome]]) {
  test(engine.name() + ' can pair from an isolated Home Screen launch at the site root', {
    skip: !existsSync(executablePath) && 'Install the corresponding Playwright browser or set CHROME_BIN',
    timeout: 30000,
  }, async t => {
    const browser = await engine.launch({ executablePath, headless: true })
    t.after(() => browser.close())
    await t.test('only accepts fresh same-origin pairing links and can pair again after expiry', async t => {
      const { page, calls, errors, server } = await homeScreen(t, browser)
      for (const invalid of [link.replace('cobot.test', 'other.test'), link.replace('cobot.test', 'cobot.test:4567'),
        link.replace('https:', 'http:'), link.slice(0, -1)]) {
        await page.click('#pastePair')
        await page.fill('#pairLink', invalid)
        await page.click('#useLink')
        await page.getByRole('alert').waitFor()
        assert.ok(await page.isHidden('#connect'))
        assert.equal(page.url(), origin + '/')
      }
      await page.click('#pastePair')
      await page.fill('#pairLink', link)
      await page.click('#useLink')
      await page.locator('#connect').waitFor()
      assert.deepEqual(calls, [])
      assert.equal(page.url(), origin + '/')
      await page.click('#connect')
      await page.getByText('001234').waitFor()
      assert.deepEqual(calls[0], { action: 'pair/start', body: { invite } })
      server.approved = true
      await page.locator('#chat[aria-selected=true]').waitFor()
      assert.equal(page.url(), origin + '/')
      assert.deepEqual(await page.evaluate(() => [Object.values(sessionStorage), localStorage.length]), [['fixture'], 0])
      server.revoked = true
      await page.locator('#scan').waitFor()
      assert.equal(await page.evaluate(() => sessionStorage.length), 0)
      assert.ok(await page.isHidden('#session'))
      assert.deepEqual(errors, [])
    })
    await t.test('starts the camera on demand and releases it on cancel, background and successful scan', async t => {
      const { page, calls, errors, changeVisibility } = await homeScreen(t, browser)
      const stopped = () => page.waitForFunction(() => camera.tracks.every(track => track.readyState === 'ended'))
      const start = async count => {
        await page.click('#scan')
        await page.waitForFunction(n => camera.tracks.length === n && camera.tracks.at(-1).readyState === 'live', count)
      }
      await start(1)
      await page.click('#cancelScan')
      await stopped()
      await start(2)
      await changeVisibility(true)
      await stopped()
      await changeVisibility(false)
      await start(3)
      await page.getByText(/正在识别/).waitFor()
      await page.evaluate(() => { camera.showCode = true })
      await page.locator('#connect').waitFor()
      assert.equal(await page.textContent('#headline'), '已识别配对码')
      await stopped()
      assert.equal(page.url(), origin + '/')
      assert.deepEqual(calls, [])
      await page.click('#connect')
      await page.getByText('001234').waitFor()
      assert.deepEqual(calls[0], { action: 'pair/start', body: { invite } })
      assert.deepEqual(errors, [])
    })
    await t.test('stalled preview offers a photo, then releases the camera and permits retry', async t => {
      const { page, calls, errors } = await homeScreen(t, browser)
      await page.evaluate(() => {
        Object.defineProperty(HTMLVideoElement.prototype, 'readyState', { get: () => 0 })
        const now = performance.now.bind(performance)
        camera.delay = 0
        performance.now = () => now() + camera.delay
      })
      await page.tap('#scan')
      await page.waitForFunction(() => camera.tracks.length === 1)
      await page.evaluate(() => { camera.delay = 2500 })
      await page.getByText(/正在等待相机画面/).waitFor()
      assert.ok(await page.isVisible('#photo'))
      await page.evaluate(() => { camera.delay = 7500 })
      await page.getByText(/没有收到新的相机画面/).waitFor()
      assert.ok(await page.isVisible('#scan'))
      assert.equal(await page.evaluate(() => camera.tracks[0].readyState), 'ended')
      assert.deepEqual(calls, [])
      assert.deepEqual(errors, [])
    })
    await t.test('system camera can return a photo while the Home Screen app is hidden', async t => {
      const { page, calls, errors, changeVisibility } = await homeScreen(t, browser)
      const photo = await page.evaluate(modules => {
        const canvas = document.createElement('canvas')
        canvas.width = 1200
        canvas.height = 1600
        const ctx = canvas.getContext('2d')
        ctx.fillStyle = 'white'
        ctx.fillRect(0, 0, canvas.width, canvas.height)
        ctx.translate(600, 800)
        ctx.rotate(0.12)
        ctx.fillStyle = 'black'
        modules.forEach((row, y) => row.forEach((dark, x) => {
          if (dark) ctx.fillRect((x - modules.length / 2) * 10, (y - modules.length / 2) * 10, 10, 10)
        }))
        return canvas.toDataURL('image/jpeg').split(',')[1]
      }, modules)
      await page.locator('#pairPhoto').setInputFiles({
        name: 'broken.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('not a photo'),
      })
      await page.getByText(/无法读取照片/).waitFor()
      await page.tap('#scan')
      await page.waitForFunction(() => camera.tracks.length === 1)
      const [chooser] = await Promise.all([page.waitForEvent('filechooser'), page.tap('#photo')])
      assert.equal(await page.evaluate(() => camera.tracks[0].readyState), 'ended')
      await changeVisibility(true)
      await chooser.setFiles({ name: 'code.jpg', mimeType: 'image/jpeg', buffer: Buffer.from(photo, 'base64') })
      assert.ok(await page.isHidden('#pair'))
      await changeVisibility(false)
      await page.locator('#connect').waitFor()
      assert.equal(await page.textContent('#headline'), '已识别配对码')
      assert.equal(await page.inputValue('#pairPhoto'), '')
      assert.equal(page.url(), origin + '/')
      assert.deepEqual(calls, [])
      await page.tap('#connect')
      await page.getByText('001234').waitFor()
      assert.deepEqual(calls[0], { action: 'pair/start', body: { invite } })
      assert.deepEqual(errors, [])
    })
  })
}
