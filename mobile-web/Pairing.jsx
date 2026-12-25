import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { Text, View } from 'react-native'
import { Tap, styles as s, useTheme } from '../mobile/src/ui'
import { scanCamera, scanPhoto } from './scan'

const zh = navigator.language.startsWith('zh')
const label = (cn, en) => (zh ? cn : en)
const tips = {
  starting: label('正在启动相机…', 'Starting the camera…'),
  reading: label('正在识别，请将完整二维码放入框内。', 'Scanning… Center the entire code in the frame.'),
  closer: label(
    '请靠近一点，避开反光，或试试拍照识别。',
    'Move closer, avoid glare, or try scanning a photo.',
  ),
  waiting: label('正在等待相机画面，可改用拍照识别。', 'Waiting for video. You can also scan a photo.'),
}
const issues = {
  frames: label(
    '没有收到新的相机画面。请重试，或点「拍照识别」。',
    'No new camera frames. Retry or scan a photo.',
  ),
  timeout: label(
    '扫码超时。请在电脑上生成新配对码后重试。',
    'Scan timed out. Create a new code and try again.',
  ),
  camera: label(
    '无法打开相机。请允许相机访问，或粘贴电脑提供的配对信息。',
    'Allow camera access or paste the pairing information from your computer.',
  ),
  photo: label(
    '无法读取照片。请重新拍照或粘贴配对信息。',
    'Cannot read the photo. Retake it or paste your pairing information.',
  ),
  missing: label(
    '照片中未识别到二维码。请将完整二维码对准画面中央，靠近一些再拍。',
    'No code found. Move closer and center the whole code in the photo.',
  ),
}
function Scanner({ found, failed }) {
  const video = useRef(null)
  const t = useTheme()
  const [phase, progress] = useState('starting')
  // Keep the original camera stream through orientation and theme changes.
  const handlers = useRef({ found, failed })
  useLayoutEffect(() => {
    handlers.current = { found, failed }
  })
  useLayoutEffect(
    () =>
      scanCamera(
        video.current,
        (value) => handlers.current.found(value),
        (reason) => handlers.current.failed(reason),
        progress,
      ),
    [],
  )
  return (
    <>
      <div className="viewfinder">
        <video
          className="camera"
          aria-label={label('扫描电脑二维码', 'Scan the computer’s QR code')}
          ref={video}
          autoPlay
          muted
          playsInline
        />
        <svg className="scan-frame" aria-hidden="true" viewBox="0 0 200 200" fill="none">
          <path
            d="M24 2H12Q2 2 2 12V24 M176 2H188Q198 2 198 12V24 M2 176V188Q2 198 12 198H24 M198 176V188Q198 198 188 198H176"
            stroke={t.onAccent}
            strokeWidth="3"
            strokeLinecap="round"
          />
        </svg>
      </div>
      <div id="scanStatus" role="status" style={{ color: phase === 'waiting' ? t.orange : t.sub }}>
        {tips[phase]}
      </div>
    </>
  )
}

export function Pairing({ mode, change, photoInput, photo, setPhoto, commands }) {
  const t = useTheme()
  const [error, warn] = useState('')
  const [link, edit] = useState('')
  const scan = label('扫码配对', 'Scan pairing code')
  const takePhoto = label('拍照识别', 'Scan a photo')
  const paste = commands.relay
    ? label('粘贴配对文本', 'Paste pairing text')
    : label('粘贴配对链接', 'Paste pairing link')
  const use = commands.relay ? label('核对中继地址', 'Check relay address') : label('核对链接', 'Check link')
  const cancel = label('取消', 'Cancel')
  function switchTo(next, problem = '') {
    edit('')
    warn(problem)
    change(next)
  }
  function inspect(value) {
    if (!commands.acceptLink(value)) {
      switchTo(
        'idle',
        commands.relay
          ? label(
              '请使用电脑「自建中继」生成的新配对码，并核对本页绑定的中继地址。',
              'Use a new self-hosted relay code and check the relay address configured for this page.',
            )
          : label(
              '请使用当前电脑地址下的新配对码。若电脑地址已变，请用系统相机扫码并重新添加到主屏幕。',
              'Use a new code for this address. If the address changed, scan with the system camera and add the page to your Home Screen again.',
            ),
      )
    }
  }
  function failed(reason) {
    switchTo('idle', issues[reason])
  }
  function capture() {
    // Release the live camera before opening the system picker in this gesture.
    flushSync(() => switchTo('idle'))
    photoInput.current.click()
  }
  useEffect(() => {
    if (!photo) return
    let cancelled = false
    function finish(value, issue) {
      if (cancelled || document.hidden) return
      setPhoto(null)
      if (value) inspect(value)
      else failed(issue)
    }
    scanPhoto(photo).then(
      (value) => finish(value, 'missing'),
      () => finish(null, 'photo'),
    )
    return () => {
      cancelled = true
    }
  }, [photo])
  if (photo)
    return (
      <Text style={[s.sub, { color: t.sub }]}>
        {label('正在本机识别照片…', 'Reading the photo on this device…')}
      </Text>
    )
  const photoButton = (
    <Tap
      nativeID="photo"
      label={takePhoto}
      onPress={capture}
      style={[s.action, { flexGrow: 1, backgroundColor: t.soft, minHeight: 44 }]}
    >
      <Text style={{ fontSize: 15, color: t.accent, fontWeight: '600' }}>{takePhoto}</Text>
    </Tap>
  )
  return (
    <View style={{ gap: 8 }}>
      {!!error && (
        <Text accessibilityRole="alert" style={[s.sub, { color: t.orange, marginBottom: 6 }]}>
          {error}
        </Text>
      )}
      {mode === 'idle' ? (
        <>
          <Tap
            nativeID="scan"
            label={scan}
            onPress={() => switchTo('scan')}
            style={[s.action, { backgroundColor: t.accent }]}
          >
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <path
                d="M3 8V5q0-2 2-2h3m8 0h3q2 0 2 2v3m0 8v3q0 2-2 2h-3m-8 0H5q-2 0-2-2v-3M3 12h18"
                stroke={t.onAccent}
                strokeWidth="2"
                strokeLinecap="round"
              />
            </svg>
            <Text style={{ color: t.onAccent, fontSize: 16, fontWeight: '600' }}>{scan}</Text>
          </Tap>
          <View style={[s.row, { gap: 8 }]}>
            {photoButton}
            <Tap
              nativeID="pastePair"
              label={paste}
              onPress={() => switchTo('paste')}
              style={[s.center, { minHeight: 44, flexGrow: 1 }]}
            >
              <Text style={{ fontSize: 15, color: t.accent, fontWeight: '500' }}>{paste}</Text>
            </Tap>
          </View>
        </>
      ) : (
        <>
          {mode === 'scan' ? (
            <>
              <Scanner found={inspect} failed={failed} />
              {photoButton}
            </>
          ) : (
            <>
              <Text style={[s.sub, { color: t.sub }]}>
                {commands.relay
                  ? label(
                      '在电脑上展开「查看一次性配对文本」，将整段文本复制到这里。请勿转发。',
                      'Reveal the one-time pairing text on your computer and paste it here. Keep it private.',
                    )
                  : label(
                      '在电脑上点「查看配对链接」并复制，或用系统相机复制二维码链接。在此粘贴，请勿转发。',
                      'Copy the pairing link on your computer or with your camera. Paste it here and keep it private.',
                    )}
              </Text>
              <input
                id="pairLink"
                aria-label={paste}
                placeholder={paste}
                type="text"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                autoCapitalize="none"
                value={link}
                maxLength={commands.relay ? 550 : 512}
                onChange={(e) => edit(e.target.value)}
                style={{ color: t.ink, backgroundColor: t.paper, borderColor: t.line }}
              />
              <Tap
                nativeID="useLink"
                label={use}
                disabled={!link.trim()}
                onPress={() => inspect(link)}
                style={[s.action, { backgroundColor: t.accent }]}
              >
                <Text style={{ color: t.onAccent, fontSize: 16, fontWeight: '600' }}>{use}</Text>
              </Tap>
            </>
          )}
          <Tap
            nativeID="cancelScan"
            label={cancel}
            onPress={() => switchTo('idle')}
            style={[s.center, { minHeight: 44 }]}
          >
            <Text style={{ color: t.sub, fontSize: 15 }}>{cancel}</Text>
          </Tap>
        </>
      )}
    </View>
  )
}
