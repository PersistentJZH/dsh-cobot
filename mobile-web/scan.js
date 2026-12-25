import jsQR from 'jsqr'

const previewCrops = [1, 0.5, 1, 0.34]

// Read the square visible in the preview and a closer crop from the original
// frame. Downscaling the entire video can erase small QR modules on a phone.
function reader() {
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d', { willReadFrequently: true })
  if (!context) throw new Error('Canvas unavailable')
  return {
    read(source, w, h, fraction, pixels) {
      const side = Math.round(Math.min(w, h) * fraction)
      if (canvas.width !== pixels) canvas.width = canvas.height = pixels
      context.drawImage(source, Math.floor((w - side) / 2), Math.floor((h - side) / 2), side, side,
        0, 0, pixels, pixels)
      const frame = context.getImageData(0, 0, pixels, pixels)
      return jsQR(frame.data, pixels, pixels, { inversionAttempts: 'dontInvert' })?.data
    },
    close() {
      canvas.width = canvas.height = 0
    },
  }
}

export async function scanPhoto(file) {
  if (!file.size || file.size > 24 * 1024 * 1024) throw new Error('Unsupported photo size')
  const bitmap = await createImageBitmap(file)
  let decoder
  try {
    decoder = reader()
    for (const fraction of [1, 0.5, 0.25]) {
      const data = decoder.read(bitmap, bitmap.width, bitmap.height, fraction, 960)
      if (data) return data
    }
  } finally {
    decoder?.close()
    bitmap.close()
  }
}

export function scanCamera(video, found, failed, progress) {
  let stream, decoder, timer, started, lastFrame, lastTime
  let stopped = false, frames = 0, errors = 0, retried = false
  const deadline = setTimeout(() => fail('timeout'), 90000)
  function stop() {
    stopped = true
    clearTimeout(timer)
    clearTimeout(deadline)
    stream?.getTracks().forEach(track => track.stop())
    stream = undefined
    video.srcObject = null
    decoder?.close()
    window.removeEventListener('pagehide', stop)
    document.removeEventListener('visibilitychange', visibility)
  }
  function visibility() {
    if (document.hidden) stop()
  }
  function fail(reason) {
    if (stopped) return
    stop()
    failed(reason)
  }
  function play() {
    // An unresolved play() promise must not gate decoding. Poll actual
    // frame readiness, including during autoplay and permission transitions.
    video.play().catch(() => { /* Retry once if frames aren't advancing. */ })
  }
  function detect() {
    if (stopped || document.hidden) return stop()
    const { videoWidth: w, videoHeight: h, currentTime } = video
    const now = performance.now()
    if (video.readyState >= 2 && w && h) {
      // Use the media clock to spot a stalled preview, not to gate a read.
      // Even one available frame can be tried at several scales.
      if (currentTime !== lastTime) {
        lastTime = currentTime
        lastFrame = now
        retried = false
      }
      let value
      try {
        value = decoder.read(video, w, h, previewCrops[frames % previewCrops.length], 672)
        errors = 0
      } catch {
        // A camera changing resolution can briefly deliver an unreadable frame.
        if (++errors >= 5) return fail('frames')
      }
      if (value) {
        stop()
        return found(value)
      }
      frames++
    }
    const stalled = now - lastFrame
    if (stalled > 7000) return fail('frames')
    if (stalled > 2000 && !retried) {
      retried = true
      play()
    }
    progress(stalled > 2000 ? 'waiting' : !frames ? 'starting' : now - started > 4000 ? 'closer' : 'reading')
    timer = setTimeout(detect, 160)
  }
  async function start() {
    try {
      if (document.hidden) return stop()
      decoder = reader()
      stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
        audio: false,
      })
      if (stopped || document.hidden) return stop()
      for (const track of stream.getTracks()) track.addEventListener('ended', () => fail('frames'), { once: true })
      video.muted = video.playsInline = true
      video.srcObject = stream
      started = lastFrame = performance.now()
      play()
    } catch { return fail('camera') }
    detect()
  }
  window.addEventListener('pagehide', stop)
  document.addEventListener('visibilitychange', visibility)
  void start()
  return stop
}
