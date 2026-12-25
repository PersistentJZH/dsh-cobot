import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { existsSync } from 'node:fs'
import { test } from 'node:test'
import { chromium, webkit } from 'playwright-core'
import qrcode from 'qrcode-generator'
import { assets } from '../src/mobile/http.ts'

const chrome = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
const origin = 'https://192.168.1.35:59759'

// Match MobileRuntime's GIF encoding. Reading a perfectly aligned module grid
// misses the two resampling steps from a physical display to a camera frame.
function desktopCode(invite) {
  const qr = qrcode(0, 'M')
  qr.addData(origin + '/#invite=' + invite)
  qr.make()
  return Buffer.from(qr.createDataURL(6).split(',')[1], 'base64')
}

function camera({ width, height, displayWidth, codeSize, pendingPlay }) {
  Object.defineProperty(navigator, 'standalone', { value: true })
  if (pendingPlay) {
    // Keep real frames flowing even though the caller's play() never settles.
    const play = HTMLMediaElement.prototype.play
    HTMLMediaElement.prototype.play = function () {
      window.fixturePlayed = true
      void play.call(this).catch(() => {})
      return new Promise(() => {})
    }
  }
  Object.defineProperty(navigator, 'mediaDevices', { value: {
    async getUserMedia() {
      const gif = new Image()
      gif.src = '/fixture.gif'
      await gif.decode()
      const screen = document.createElement('canvas')
      screen.width = screen.height = displayWidth * 2 // Desktop CSS width at 2x pixel density
      const display = screen.getContext('2d')
      display.imageSmoothingEnabled = false
      display.drawImage(gif, 0, 0, screen.width, screen.height)
      const lens = document.createElement('canvas')
      lens.width = width
      lens.height = height
      const ctx = lens.getContext('2d')
      const stream = lens.captureStream(12)
      window.fixtureStream = stream
      let frame = 0
      const timer = setInterval(() => {
        if (!stream.active) return clearInterval(timer)
        ctx.fillStyle = '#202439'
        ctx.fillRect(0, 0, width, height)
        ctx.save()
        ctx.translate(width / 2 + 15, height / 2 - 35)
        // Slight hand movement avoids repeating an identical pixel grid.
        ctx.rotate((5.5 + 0.7 * Math.sin(frame++)) * Math.PI / 180)
        ctx.drawImage(screen, -codeSize / 2, -codeSize / 2, codeSize, codeSize)
        ctx.restore()
      }, 80)
      return stream
    },
  } })
}

const lenses = [
  { width: 720, height: 1280, displayWidth: 245, codeSize: 194, pendingPlay: true },
  { width: 720, height: 1280, displayWidth: 194, codeSize: 110 },
  { width: 1080, height: 1920, displayWidth: 194, codeSize: 152 },
]

for (const [engine, executablePath] of [[webkit, webkit.executablePath()], [chromium, chrome]]) {
  test(engine.name() + ' reads the desktop pairing GIF through a tilted phone camera', {
    timeout: 30000, skip: !existsSync(executablePath) && 'Install the matching Playwright engine or set CHROME_BIN',
  }, async t => {
    const browser = await engine.launch({ executablePath, headless: true })
    t.after(() => browser.close())
    const files = assets()
    for (const lens of lenses) {
      const title = lens.width + '×' + lens.height + ', code spans ' + lens.codeSize + ' camera pixels'
      await t.test(title + (lens.pendingPlay ? ', play() pending' : ''), async t => {
        const invite = randomBytes(32).toString('base64url')
        const gif = desktopCode(invite)
        const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 390, height: 844 },
          isMobile: true, hasTouch: true, serviceWorkers: 'block' })
        t.after(() => page.close())
        page.setDefaultTimeout(5000)
        await page.addInitScript(camera, lens)
        const calls = [], errors = []
        page.on('pageerror', error => errors.push(error.message))
        // All requests, including the LAN hostname in the test QR, stay in
        // the fixture. Neither a physical desktop nor a camera is accessed.
        await page.route('**/*', route => {
          const request = route.request()
          const { origin: host, pathname, search } = new URL(request.url())
          if (host !== origin || search) {
            errors.push('Unexpected URL: ' + host + pathname)
            return route.abort()
          }
          if (request.method() === 'GET') {
            if (pathname === '/fixture.gif') return route.fulfill({ body: gif, contentType: 'image/gif' })
            const file = files.get(pathname)
            if (file) return route.fulfill({ body: file.data, contentType: file.mime,
              headers: { 'Content-Security-Policy': "default-src 'none'; script-src 'self'; style-src 'self'; " +
                "img-src 'self'; connect-src 'self'; manifest-src 'self'; frame-ancestors 'none'" } })
          }
          if (request.method() === 'POST' && pathname === '/mobile/v1/pair/start') {
            calls.push(request.postDataJSON())
            return route.fulfill({ json: { code: '000789', claim: 'fixture', expiresAt: Date.now() + 60000 } })
          }
          if (request.method() === 'POST' && pathname === '/mobile/v1/pair/finish')
            return route.fulfill({ status: 202, json: { retryAfter: 2 } })
          errors.push(pathname)
          return route.abort()
        })
        await page.goto(origin + '/')
        await page.tap('#scan')
        await page.locator('#connect').waitFor()
        if (lens.pendingPlay) assert.ok(await page.evaluate(() => window.fixturePlayed))
        await page.waitForFunction(() => window.fixtureStream.getTracks().every(track => track.readyState === 'ended'))
        assert.deepEqual(calls, [])
        await page.tap('#connect')
        await page.getByText('000789').waitFor()
        assert.deepEqual(calls, [{ invite }])
        assert.deepEqual(errors, [])
        assert.equal(page.url(), origin + '/')
      })
    }
  })
}
