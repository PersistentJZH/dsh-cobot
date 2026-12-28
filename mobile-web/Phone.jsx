import { Pairing } from './Pairing'
import React, { useLayoutEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { flushSync } from 'react-dom'
import { ScrollView, Switch, Text, View, useColorScheme, useWindowDimensions } from 'react-native'
import { LiveScreen, RecoveryHeader } from '../mobile/src/LiveScreen'
import { Icon } from '../mobile/src/art'
import { Appearance, Box, Tap, Theme, palette, styles as s, useTheme } from '../mobile/src/ui'

const zh = navigator.language.startsWith('zh')

function Pair({ landing, logout, photoInput, photo, setPhoto, commands }) {
  const { title, hint, code, expires, connect } = landing
  const [mode, change] = useState('idle')
  const [enroll, requestTrust] = useState(false)
  const reading = landing.canPair && mode !== 'idle'
  const compact = useWindowDimensions().width < 364
  const t = useTheme()
  const hero = commands.relay ? (zh ? '自建中继' : 'Private relay') : zh ? '直连' : 'Direct'
  const scan = zh ? '扫描电脑配对码' : 'Scan the code'
  const paste = commands.relay
    ? zh
      ? '粘贴配对文本'
      : 'Paste pairing text'
    : zh
      ? '粘贴配对链接'
      : 'Paste a link'
  const request = commands.relay
    ? zh
      ? '确认并申请连接'
      : 'Confirm and request access'
    : zh
      ? '申请连接'
      : 'Request access'
  const cancel = zh ? '取消配对' : 'Cancel pairing'
  const exit = zh ? '断开连接' : 'Disconnect'
  const reconnect = landing.automatic
    ? (zh ? '重新连接' : 'Reconnect')
    : (zh ? '免扫码申请连接' : 'Connect without scanning')
  return (
    <ScrollView nativeID="pair" keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: 26 }}>
      <View style={{ paddingHorizontal: compact ? 15 : 20 }}>
        <View style={[s.row, { gap: 7, minHeight: 66 }]}>
          <img className="pair-icon" src="/icon.png" width="34" height="34" alt="" />
          <Text style={[s.title, { flex: 1, fontSize: 17, color: t.ink }]}>CoBot</Text>
          <Text style={[s.sub, { color: t.sub }]}>{hero}</Text>
        </View>
        {!reading && !code && (
          <View style={[s.center, { height: compact ? 116 : 152 }]}>
            <svg width="204" height="86" viewBox="0 0 204 86" fill="none" aria-hidden="true">
              <g stroke={t.ink} strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
                <rect x="14" y="16" width="78" height="49" rx="5" fill={t.panel} />
                <path d="M6 65h94l-3.5 5H9.5z" fill={t.dim} />
                <path d="M42 65h22" strokeWidth="4"/>
                <rect x="157" y="9" width="35" height="67" rx="8" fill={t.panel} />
                <path d="M170 15h9m-10 55h11"/>
              </g>
              <path stroke={t.quiet} strokeDasharray="2 4" d="M98 42h54"/>
              <circle cx="125" cy="42" r="10" fill={t.ink} />
              <path d="m121 42 3 3 5-6" stroke={t.onAccent} strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
              <image className="pair-icon" href="/icon.png" x="34" y="21" width="38" height="38" />
            </svg>
          </View>
        )}
        <Box style={{ padding: compact ? 16 : 21, gap: 15 }}>
          <Text nativeID="headline" style={[s.title, { color: t.ink, fontSize: reading ? 19 : 22 }]}>
            {reading ? (mode === 'scan' ? scan : paste) : title}
          </Text>
          {(landing.canPair || connect) && (
            <View style={[s.row, { gap: 7 }]}>
              <Icon name="laptop" color={t.accent} size={17} />
              <Text selectable style={[s.sub, { color: t.sub, flex: 1, fontVariant: ['tabular-nums'] }]}>
                {commands.relayHost || location.host}
              </Text>
            </View>
          )}
          {!!code && (
            <Text
              nativeID="code"
              selectable
              style={[s.number, { color: t.accent, textAlign: 'center', fontSize: 36, letterSpacing: 6 }]}
            >
              {code}
            </Text>
          )}
          {!reading && !!hint && <Text style={{ fontSize: 15, lineHeight: 24, color: t.sub }}>{hint}</Text>}
          {!reading && landing.fingerprint && (
            <Text selectable nativeID="deviceFingerprint" style={[s.sub, { color: t.sub }]}>
              {zh ? '本机指纹 · ' : 'Device fingerprint · '}{landing.fingerprint}
            </Text>
          )}
          {!!expires && <Text style={[s.sub, { textAlign: 'center', color: t.accent }]}>{expires}</Text>}
          {!reading && landing.knownUntil && (
            <View style={{ gap: 5 }}>
              <Text style={[s.sub, { color: t.sub }]}>
                {landing.automatic ? (zh ? '自动重连有效至 ' : 'Automatic reconnect until ') :
                  (zh ? '请在电脑上选择此设备开启中继。有效至 ' : 'Select this device on your computer. Valid through ')}
                {landing.knownUntil}
              </Text>
              <Tap nativeID="knownDevice" label={reconnect}
                onPress={commands.known} style={[s.action, { backgroundColor: t.soft }]}>
                <Text style={[s.label, { color: t.ink }]}>{reconnect}</Text>
              </Tap>
              <Tap nativeID="forgetDevice" label={zh ? '移除本机记录' : 'Forget on this phone'}
                onPress={commands.forget} style={[s.center, { minHeight: 44 }]}>
                <Text style={[s.sub, { color: t.sub }]}>{zh ? '移除本机记录' : 'Forget on this phone'}</Text>
              </Tap>
            </View>
          )}
          {landing.canPair && (
            <Pairing
              mode={mode}
              change={change}
              photoInput={photoInput}
              photo={photo}
              setPhoto={setPhoto}
              commands={commands}
            />
          )}
          {connect && landing.supportsTrust && (
            <View style={{ gap: 6 }}>
              <View style={s.between}>
                <Text style={[s.label, { color: t.ink }]}>{zh ? '申请记住此设备' : 'Remember this device'}</Text>
                <Switch nativeID="rememberDevice" accessibilityLabel={zh ? '申请记住此设备' : 'Remember this device'}
                  value={enroll} onValueChange={requestTrust} />
              </View>
              <Text style={[s.sub, { color: t.sub }]}>
                {zh ? '电脑批准后，30 天内打开网页自动重连。手机会加密保存会话和工作区名称，最长 24 小时，重连时可见。仅在个人手机上且信任此网站和服务器时开启。会替换已保存的电脑。' :
                  'With computer approval, reconnect automatically for 30 days. Encrypted chat and workspace names appear during reconnection for up to 24 hours. Only enable on your own phone if you trust this site and server. Replaces the saved computer.'}
              </Text>
            </View>
          )}
          {connect && (
            <Tap
              nativeID="connect"
              label={request}
              onPress={() => commands.connect(!!landing.supportsTrust && enroll)}
              style={[s.action, { backgroundColor: t.accent }]}
            >
              <Text style={{ color: t.onAccent, fontSize: 16, fontWeight: '600' }}>{request}</Text>
              <Icon name="arrow" color={t.onAccent} size={18} />
            </Tap>
          )}
          {landing.cancel && (
            <Tap
              nativeID="cancelConnect"
              label={cancel}
              onPress={commands.cancel}
              style={[s.center, { minHeight: 44 }]}
            >
              <Text style={{ color: t.sub, fontSize: 15 }}>{cancel}</Text>
            </Tap>
          )}
          {logout && (
            <Tap nativeID="logout" label={exit} onPress={commands.logout} style={s.action}>
              <Text style={{ color: t.accent }}>{exit}</Text>
            </Tap>
          )}
        </Box>
        {(connect || code || landing.canPair) && (
          <View style={[s.row, { paddingHorizontal: 7, paddingTop: 20, gap: 8 }]}>
            <Icon name="shield" size={17} color={t.sub} />
            <Text style={[s.sub, { flex: 1, color: t.sub }]}>
              {zh
                ? '电脑批准后才能访问。随时可在手机或电脑上断开连接。'
                : 'Your computer must approve access. You can disconnect from either device at any time.'}
            </Text>
          </View>
        )}
      </View>
    </ScrollView>
  )
}

function Phone({ state, commands }) {
  const recovery = state.landing?.recovery
  const system = useColorScheme()
  const [override, set] = useState()
  const photoInput = useRef(null)
  const [photo, setPhoto] = useState(null)
  const t = palette(override ?? system === 'dark')
  useLayoutEffect(() => {
    document.getElementById('root').style.backgroundColor = t.paper
    document.body.style.backgroundColor = t.paper
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', t.paper)
  }, [t])
  return (
    <Theme.Provider value={t}>
      {/* The native camera may background the app, which unmounts Pair.
          Keep the input attached and deliver its file when Pair resumes. */}
      <input
        id="pairPhoto"
        ref={photoInput}
        hidden
        type="file"
        accept="image/*"
        capture="environment"
        onChange={(event) => {
          setPhoto(event.target.files?.[0] ?? null)
          event.target.value = ''
        }}
      />
      <View style={{ flex: 1, backgroundColor: t.paper }}>
        {(state.view || state.parked) && (
          <Appearance.Provider value={{ override, set }}>
            <LiveScreen
              {...state}
              view={state.view || state.parked}
              suspended={!state.view}
              recovery={recovery}
              actions={commands}
              host={commands.relayHost || location.host}
              zh={zh}
              top={6}
              bottom={0}
            />
          </Appearance.Provider>
        )}
        {recovery && !state.parked && (
          <RecoveryHeader zh={zh} top={6} {...recovery} logout={commands.logout} />
        )}
        {recovery?.manual && (
          <Tap nativeID="cancelConnect" label={zh ? '手动配对' : 'Pair manually'}
            onPress={commands.cancel} style={[s.center, { minHeight: 48 }]}>
            <Text style={[s.sub, { color: t.sub }]}>{zh ? '手动配对' : 'Pair manually'}</Text>
          </Tap>
        )}
        {!state.view && state.landing && !recovery ? (
          <Pair
            key={state.landing.canPair ? 'pair' : 'review'}
            {...state}
            photoInput={photoInput}
            commands={commands}
            photo={photo}
            setPhoto={setPhoto}
          />
        ) : null}
      </View>
    </Theme.Provider>
  )
}

export function mountPhone(startSession, commands) {
  document.documentElement.lang = zh ? 'zh' : 'en'
  const element = document.getElementById('root')
  const root = createRoot(element)
  // iOS can pan a full-height standalone page rather than resizing its
  // layout viewport. Anchor the composer inside the visible rectangle.
  const screen = window.visualViewport
  function fit() {
    const typing = document.activeElement?.id === 'input'
    const reduced = typing && screen && Math.abs(screen.scale - 1) < 0.01 && window.innerHeight - screen.height > 80
    element.toggleAttribute('data-keyboard', !!reduced)
    element.style.height = reduced ? screen.height + 'px' : ''
    element.style.top = reduced ? screen.offsetTop + 'px' : ''
  }
  screen?.addEventListener('resize', fit)
  screen?.addEventListener('scroll', fit)
  document.addEventListener('focusin', fit)
  document.addEventListener('focusout', () => requestAnimationFrame(fit))
  // A mouse press on Send must not move the button before the click fires.
  element.addEventListener('mousedown', event => {
    if (document.activeElement?.id === 'input' && event.target.closest('#compose [role="button"]'))
      event.preventDefault()
  })
  // Remove private content synchronously before pagehide / bfcache snapshots.
  startSession((state) => {
    flushSync(() => root.render(<Phone state={state} commands={commands} />))
    if (!state.view) fit()
  })
}
