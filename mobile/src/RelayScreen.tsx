import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import {
  ActivityIndicator,
  AppState,
  BackHandler,
  Image,
  Keyboard,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  Switch,
  Text,
  TextInput,
  View,
} from 'react-native'
import { Camera, CameraView } from 'expo-camera'
import { randomUUID } from 'expo-crypto'
import { Icon } from './art'
import { sessionActions } from './session-actions'
import { LiveScreen, type LiveContext, type LiveView } from './LiveScreen'
import { connectRelay, forgetDesktop, parseOffer, rememberedDesktop, type Contact, type RelayClient } from './relay'
import { disconnectRelay } from './relay-client'
import { Box, Primary, Tap, styles as s, useTheme } from './ui'

type Pairing = { raw: string | Contact; host: string; enroll?: boolean }
type Session = { client: RelayClient; host: string }

// A failed receipt lookup never proves that the original message was rejected.
const sendRejections = new Map([
  ['forbidden', '电脑未允许发送，请核对访问权限。'],
  ['conflict', '当前状态已变化，请核对对话后再发送。'],
  ['rate_limit', '发送过于频繁，请稍后再试。'],
  ['invalid_input', '请检查消息内容。'],
])

function Pair({ start }: { start: (offer: Pairing) => void }) {
  const t = useTheme()
  const [raw, edit] = useState('')
  const [offer, review] = useState<Pairing>()
  const [known, remember] = useState<Awaited<ReturnType<typeof rememberedDesktop>>>()
  const [enroll, requestTrust] = useState(false)
  const [error, warn] = useState('')
  const [camera, setCamera] = useState<'off' | 'asking' | 'scanning'>('off')
  const scanning = useRef(false)

  useEffect(() => {
    if (Platform.OS === 'web') return
    let active = true
    rememberedDesktop().then(value => { if (active) remember(value) }).catch(() => {})
    return () => { active = false }
  }, [])

  function inspect(value: string) {
    scanning.current = false
    setCamera('off')
    edit('')
    try {
      const raw = value.trim()
      const { url } = parseOffer(raw)
      const host = new URL(url).host
      if (!host) throw new Error()
      requestTrust(false)
      review({ raw, host })
      warn('')
    } catch {
      warn('无法识别配对信息。请使用电脑上最新的自建中继二维码或配对文本。')
    }
  }

  function cameraFailed() {
    scanning.current = false
    setCamera('off')
    warn('相机不可用。请允许相机权限，或粘贴配对文本。')
  }

  async function scan() {
    if (Platform.OS === 'web' || camera !== 'off') return
    setCamera('asking')
    warn('')
    try {
      const permission = await Camera.requestCameraPermissionsAsync()
      if (!permission.granted) return cameraFailed()
      scanning.current = true
      setCamera('scanning')
    } catch {
      cameraFailed()
    }
  }

  if (Platform.OS === 'web' && !globalThis.isSecureContext)
    return (
      <Box style={{ padding: 20, gap: 12 }}>
        <Text style={[s.label, { color: t.ink }]}>请通过安全连接打开网页</Text>
        <Text style={[s.sub, { color: t.sub }]}>仅在可信的 HTTPS 页面或本机开发环境中粘贴配对文本。</Text>
      </Box>
    )

  if (offer)
    return (
      <Box style={{ padding: 20, gap: 16 }}>
        <Icon name="shield" color={t.accent} size={35} />
        <Text style={[s.title, { color: t.ink }]}>核对中继地址</Text>
        <Text selectable style={{ fontSize: 17, color: t.accent, fontWeight: '600' }}>
          {offer.host}
        </Text>
        <Text style={{ color: t.sub, lineHeight: 22 }}>
          请与电脑上的地址逐字核对。确认后，手机会连接这个中继并向电脑申请访问。
        </Text>
        {Platform.OS !== 'web' && (
          <View style={{ gap: 6 }}>
            <View style={s.between}>
              <Text style={[s.label, { color: t.ink }]}>申请记住此设备</Text>
              <Switch accessibilityLabel="申请记住此设备" value={enroll} onValueChange={requestTrust} />
            </View>
            <Text style={[s.sub, { color: t.sub }]}>
              电脑同意后，30 天内可免扫码申请连接，每次仍需电脑批准。仅在个人设备上开启。
              {known ? '新连接会替换已保存的电脑。' : ''}
            </Text>
          </View>
        )}
        <Primary label="确认并申请连接" onPress={() => start({ ...offer, enroll })} />
        <Tap label="重新配对" onPress={() => review(undefined)} style={s.action}>
          <Text style={{ color: t.sub }}>重新配对</Text>
        </Tap>
      </Box>
    )

  return (
    <>
      <View style={[s.center, { gap: 9 }]}>
        <Image source={require('../assets/icon.png')} style={{ width: 64, height: 64, borderRadius: 14 }} />
        <Text style={[s.title, { color: t.ink }]}>连接自己的电脑</Text>
        <Text style={{ color: t.sub, lineHeight: 22, textAlign: 'center' }}>
          在电脑的「手机访问」中开启自建中继，{'\n'}仅使用自己生成的配对信息。
        </Text>
      </View>
      {camera === 'scanning' ? (
        <>
          <View style={{ borderRadius: 24, overflow: 'hidden', height: 250 }}>
            <CameraView
              style={{ flex: 1 }}
              facing="back"
              barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
              onMountError={cameraFailed}
              onBarcodeScanned={({ data }) => {
                if (scanning.current) inspect(data)
              }}
            />
          </View>
          <Tap
            label="关闭扫码"
            style={s.action}
            onPress={() => {
              scanning.current = false
              setCamera('off')
            }}
          >
            <Text style={{ color: t.accent }}>关闭扫码</Text>
          </Tap>
        </>
      ) : (
        <>
          {known && (
            <Box style={{ padding: 17, gap: 10 }}>
              <Text style={[s.label, { color: t.ink }]}>已记住的电脑</Text>
              <Text selectable style={[s.sub, { color: t.sub }]}>{new URL(known.url).host}</Text>
              <Text selectable style={[s.sub, { color: t.sub }]}>本机指纹 · {known.fingerprint}</Text>
              <Text style={[s.sub, { color: t.sub }]}>
                在电脑上选择本设备开启中继，再申请连接。有效至 {new Date(known.expiresAt).toLocaleDateString()}。
              </Text>
              <Primary label="免扫码申请连接" onPress={() => start({ raw: known, host: new URL(known.url).host })} />
              <Tap label="移除本机记录" style={s.action} onPress={() => {
                void forgetDesktop().then(() => remember(undefined)).catch(() => warn('移除失败，请重试。'))
              }}>
                <Text style={{ color: t.sub }}>移除本机记录</Text>
              </Tap>
            </Box>
          )}
          {/* Expo's web scanner can fetch its WASM decoder from an external CDN. */}
          {Platform.OS !== 'web' && (
            <Primary label={camera === 'asking' ? '正在申请相机权限…' : '扫描电脑二维码'} onPress={scan} />
          )}
          <Box style={{ padding: 17, gap: 12 }}>
            <Text style={[s.label, { color: t.ink }]}>
              {Platform.OS === 'web' ? '粘贴配对文本' : '或粘贴配对文本'}
            </Text>
            <TextInput
              value={raw}
              onChangeText={edit}
              placeholder="粘贴电脑生成的配对文本"
              placeholderTextColor={t.quiet}
              accessibilityLabel="配对文本"
              autoCapitalize="none"
              autoCorrect={false}
              autoComplete="off"
              spellCheck={false}
              secureTextEntry
              maxLength={8192}
              style={{ fontSize: 16, padding: 13, color: t.ink, backgroundColor: t.dim, borderRadius: 15 }}
            />
            <Tap
              disabled={!raw.trim() || camera !== 'off'}
              label="核对中继地址"
              style={[s.action, { backgroundColor: t.soft }]}
              onPress={() => inspect(raw)}
            >
              <Text style={{ color: t.accent, fontWeight: '600' }}>核对中继地址</Text>
            </Tap>
            <Text style={[s.sub, { color: t.sub }]}>配对文本仅供本次连接使用，请勿转发。</Text>
          </Box>
        </>
      )}
      {!!error && (
        <Text accessibilityRole="alert" style={{ color: t.orange, lineHeight: 21 }}>
          {error}
        </Text>
      )}
    </>
  )
}

// A legacy desktop may still require explicit user activity to renew its grant.
function useSnapshot(client: RelayClient, lost: () => void) {
  const [view, setView] = useState<LiveView>()
  const [phase, setPhase] = useState<'initial' | 'hidden' | 'recovering' | 'live'>('initial')
  const nextActivity = useRef(0)
  useEffect(() => {
    let foreground: boolean | undefined
    function update(active: boolean) {
      // iOS moves through inactive before background. Park the transport once.
      if (active === foreground) return
      if (!active) {
        Keyboard.dismiss()
        setPhase('hidden')
      } else if (foreground === false) setPhase('recovering')
      foreground = active
      client.setActive(active)
    }
    const stopWatching = client.onReconnect((recovering) => {
      if (!foreground || !recovering) return
      Keyboard.dismiss()
      setPhase('recovering')
    })
    try {
      update(AppState.currentState === 'active' || !AppState.currentState)
      const unsubscribe = client.subscribe((data) => {
        if (!foreground) return
        if (!Array.isArray(data?.messages) || !Array.isArray(data?.tasks)) return lost()
        // Only a fresh snapshot can reveal the screen, never a socket-open event.
        setView(data)
        setPhase('live')
      })
      const sub = AppState.addEventListener('change', (state) => update(state === 'active'))
      return () => {
        sub.remove()
        unsubscribe()
        stopWatching()
      }
    } catch {
      stopWatching()
      lost()
    }
  }, [client, lost])
  const activity = () => {
    if (phase !== 'live' || Date.now() < nextActivity.current) return
    nextActivity.current = Date.now() + 15000
    void client.request('activity', {}).catch(() => {})
  }
  return { view, phase, activity: view?.expiresAt == null ? undefined : activity }
}

type InsetProps = { top: number; bottom: number }
function Live({
  session,
  lost,
  top,
  bottom,
  logout,
}: InsetProps & {
  session: Session
  lost: () => void
  logout: () => void
}) {
  const t = useTheme()
  const { client, host } = session
  const dsh = useMemo(() => sessionActions(() => client.request.bind(client), randomUUID), [client])
  const { view, phase, activity } = useSnapshot(client, lost)
  const [clearDraft, clear] = useState(0)
  const [busy, setBusy] = useState(false)
  const [notice, notify] = useState('')
  const [pending, setPending] = useState<string>()
  const submitting = useRef(false)
  const ready = phase === 'live'
  const write = ready && client.role === 'control' && view?.role === 'control'
  useEffect(() => {
    if (view?.role === 'view') {
      clear((value) => value + 1)
      notify('')
    }
  }, [view?.role])

  // An ambiguous response can only trigger a receipt lookup, never an automatic resend.
  async function submit(draft = '', context?: LiveContext, saveTask?: boolean) {
    if (!write || submitting.current || (!pending && !draft.trim())) return
    submitting.current = true
    setBusy(true)
    notify('')
    let id = pending
    try {
      if (!id) {
        id = randomUUID()
        setPending(id)
      }
      const result = pending
        ? await client.request('result', { requestId: id })
        : await client.request('send', { requestId: id, text: draft.trim(), context, ...(saveTask && { saveTask }) })
      if (result.status === 'accepted' || result.status === 'rejected') {
        if (result.status === 'accepted') clear((value) => value + 1)
        setPending(undefined)
        notify(result.status === 'accepted' ? '电脑已受理' : '电脑未受理这条消息。')
      } else notify('发送结果待确认，请先查询结果。')
    } catch (error) {
      const code = (error as { code?: string } | null)?.code
      const rejected = !pending && code && sendRejections.get(code)
      if (rejected) {
        setPending(undefined)
        notify(rejected)
      } else if (pending && code === 'conflict') {
        // This device has no matching receipt. Leave the draft for manual review.
        setPending(undefined)
        notify('电脑没有这条消息的回执，请先核对对话再决定是否发送。')
      } else {
        notify(id ? '尚未确认消息是否送达，请核对对话后查询结果。' : '消息未发送，请检查设备环境。')
      }
    } finally {
      submitting.current = false
      setBusy(false)
    }
  }

  return (
    <>
      {/* Keep the selected tab, unsent drafts and pending receipt in this grant only. */}
      {view && (
        <View style={{ flex: 1, display: ready ? 'flex' : 'none' }} aria-hidden={!ready}>
          <LiveScreen
            view={view}
            host={host}
            top={top}
            bottom={bottom}
            zh
            activity={activity}
            busy={busy}
            notice={notice}
            lookup={!!pending && write}
            suspended={!ready}
            clearDraft={clearDraft}
            actions={{ ...dsh, logout, send: submit, newThreadId: randomUUID, lookup: () => submit() }}
          />
        </View>
      )}
      {!ready && phase !== 'hidden' && (
        <View style={[s.center, { flex: 1, gap: 14, backgroundColor: t.paper }]}>
          <ActivityIndicator color={t.accent} />
          <Text accessibilityLiveRegion="polite" style={[s.label, { color: t.ink }]}>
            {phase === 'recovering' ? '正在恢复连接…' : '正在同步…'}
          </Text>
          <Tap label="断开连接" onPress={logout} style={s.action}>
            <Text style={{ color: t.accent }}>断开连接</Text>
          </Tap>
        </View>
      )}
    </>
  )
}

export function RelayScreen({ top, bottom, onExit }: InsetProps & { onExit: () => void }) {
  const t = useTheme()
  const [session, setSession] = useState<Session | 'closing'>()
  const [code, setCode] = useState<string>()
  const [fingerprint, setFingerprint] = useState<string>()
  const [error, warn] = useState('')
  const controller = useRef<AbortController | null>(null)
  const connection = useRef<RelayClient | null>(null)

  const stop = useCallback(() => {
    const current = controller.current
    controller.current = null
    current?.abort()
    connection.current?.close()
    connection.current = null
  }, [])
  useEffect(() => stop, [stop])
  useEffect(() => {
    if (session || Platform.OS !== 'android') return
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      stop()
      onExit()
      return true
    })
    return () => sub.remove()
  }, [session, stop, onExit])
  const lost = useCallback(() => {
    const connected = !!connection.current
    stop()
    setSession(undefined)
    setCode(undefined)
    warn(
      connected
        ? '连接未能恢复，请检查电脑上的手机访问状态并重新配对。若刚发送过消息，请先核对对话。'
        : '连接未成功。请核对网络和电脑上的中继设置，再生成新的配对信息。',
    )
  }, [stop])

  async function start({ raw, host, enroll }: Pairing) {
    if (controller.current) return
    const current = new AbortController()
    controller.current = current
    warn('')
    setCode('')
    setFingerprint(undefined)
    const close = () => {
      if (controller.current === current && !current.signal.aborted) lost()
    }
    try {
      const client = await connectRelay(
        raw,
        (value, identity) => {
          if (!current.signal.aborted) {
            setCode(value)
            setFingerprint(identity)
          }
        },
        close,
        current.signal,
        enroll,
      )
      if (current.signal.aborted) return client.close()
      connection.current = client
      setCode(undefined)
      setSession({ client, host })
    } catch {
      close()
    }
  }

  async function exitSession() {
    if (!session) {
      stop()
      return onExit()
    }
    const current = controller.current
    if (!current || session === 'closing') return
    controller.current = null
    setSession('closing')
    const confirmed = await disconnectRelay(session.client)
    current.abort()
    if (connection.current !== session.client) return
    connection.current = null
    if (confirmed) return onExit()
    setSession(undefined)
    warn('手机上的会话已清除。无法确认授权已撤销，请在电脑上断开此设备。')
  }
  if (session === 'closing')
    return (
      <View style={[s.center, { flex: 1, gap: 14, backgroundColor: t.paper }]}>
        <ActivityIndicator color={t.accent} />
        <Text accessibilityLiveRegion="polite" style={[s.label, { color: t.ink }]}>
          正在断开连接…
        </Text>
      </View>
    )
  if (session)
    return (
      <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <Live session={session} lost={lost} top={top} bottom={bottom} logout={exitSession} />
      </KeyboardAvoidingView>
    )
  const exit = code !== undefined ? '取消申请' : '返回示例'
  return (
    <KeyboardAvoidingView
      style={{ flex: 1, paddingTop: top, paddingBottom: bottom, backgroundColor: t.paper }}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
    >
      <View style={[s.between, { paddingHorizontal: 18, minHeight: 62 }]}>
        <Text style={[s.title, { color: t.ink }]}>自建中继</Text>
        <Tap label={exit} onPress={exitSession} style={[s.center, { minHeight: 44 }]}>
          <Text style={{ color: t.accent, fontSize: 15 }}>{exit}</Text>
        </Tap>
      </View>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ padding: 18, gap: 19 }}>
        {!!error && (
          <Text accessibilityRole="alert" style={{ color: t.orange, lineHeight: 21 }}>
            {error}
          </Text>
        )}
        {code === undefined ? (
          <Pair start={start} />
        ) : (
          <Box style={[s.center, { gap: 18, padding: 22 }]}>
            <ActivityIndicator color={t.accent} />
            <Text style={[s.label, { color: t.ink }]}>{code ? '等待电脑批准' : '正在连接…'}</Text>
            {!!code && (
              <>
                <Text selectable style={[s.number, { color: t.accent, fontSize: 34, letterSpacing: 5 }]}>
                  {code}
                </Text>
                {!!fingerprint && <Text selectable style={[s.sub, { color: t.sub }]}>本机指纹 · {fingerprint}</Text>}
                <Text style={{ color: t.sub, lineHeight: 22, textAlign: 'center' }}>
                  在电脑的「手机访问」中输入这六位数字，核对权限后批准。请保持此页打开。
                </Text>
              </>
            )}
          </Box>
        )}
      </ScrollView>
    </KeyboardAvoidingView>
  )
}
