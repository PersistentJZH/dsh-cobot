import React, { useLayoutEffect, useRef, useState } from 'react'
import { Keyboard, Platform, ScrollView, Text, TextInput, useWindowDimensions, View } from 'react-native'
import { Avatar, Icon } from './art'
import type { LiveProps } from './LiveScreen'
import type { useThreads } from './LiveThreads'
import { Tap, styles as s, useTheme } from './ui'

type ChatProps = Pick<LiveProps, 'zh' | 'busy' | 'activity'> & {
  view: Pick<LiveProps['view'], 'role' | 'avatar' | 'draft' | 'replyId' | 'permissions'>
  topics: Pick<
    ReturnType<typeof useThreads>,
    'feed' | 'drafting' | 'workspace' | 'thread' | 'draft' | 'edit' | 'send'
  >
  actions?: Pick<LiveProps['actions'], 'cancelReply'>
  lookup?: boolean
  dsh?: boolean
  feedback?: React.ReactNode
  compact: boolean
  short: boolean
  showDevice: () => void
  showMore?: () => void
  editing: boolean
  setEditing: (active: boolean) => void
}

function time(at: number, zh: boolean, day = false) {
  const d = new Date(at)
  if (!Number.isFinite(d.getTime())) return ''
  const short = d.toLocaleTimeString(zh ? 'zh-CN' : 'en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  })
  if (!day) return short
  const date =
    d.toDateString() === new Date().toDateString()
      ? zh
        ? '今天'
        : 'Today'
      : d.toLocaleDateString(zh ? 'zh-CN' : 'en-US', { month: 'short', day: 'numeric' })
  return date + ' ' + short
}

function Conversation({ topics, zh, view, compact, showDevice, editing, dsh }: ChatProps) {
  const t = useTheme()
  const scroll = useRef<React.ComponentRef<typeof ScrollView>>(null)
  const follow = useRef(true)
  const { feed, drafting, workspace, thread } = topics
  const name = dsh ? 'DSH' : view.avatar?.name || 'CoBot'
  const first = feed[0]?.at
  const last = feed.at(-1)
  function portrait(size: number) {
    if (!dsh) return <Avatar size={size} avatar={view.avatar} dark={t.dark} />
    return (
      <View
        style={[s.center, { width: size, height: size, borderRadius: size / 3, backgroundColor: t.soft }]}
      >
        <Icon name="laptop" size={size * 0.64} color={t.ink} />
      </View>
    )
  }
  function speaker(at?: number) {
    return (
      <Tap
        label={
          dsh
            ? zh
              ? 'DSH 连接详情'
              : 'DSH connection'
            : zh
              ? name + '，跟随桌面头像'
              : name + ', desktop portrait'
        }
        onPress={showDevice}
        style={[s.row, { minHeight: 38, gap: 8, alignSelf: 'flex-start', maxWidth: '100%' }]}
      >
        {portrait(30)}
        <Text numberOfLines={1} style={{ color: t.ink, fontSize: 14, fontWeight: '600', flexShrink: 1 }}>
          {name}
        </Text>
        {!!at && <Text style={{ color: t.quiet, fontSize: 12 }}>{time(at, zh)}</Text>}
      </Tap>
    )
  }
  const body = { color: t.ink, fontSize: compact ? 15 : 16, lineHeight: compact ? 25 : 26 }
  return (
    <ScrollView
      ref={scroll}
      style={{ flex: 1 }}
      contentContainerStyle={{
        paddingHorizontal: compact ? 14 : 18,
        paddingTop: 9,
        paddingBottom: 16,
        gap: 15,
      }}
      keyboardShouldPersistTaps="handled"
      // RN Web also fires on-drag for programmatic scrolling while the
      // viewport resizes. That immediately dismisses the newly opened IME.
      keyboardDismissMode={Platform.OS === 'web' ? 'none' : 'on-drag'}
      onTouchStart={Platform.OS === 'web' && editing ? () => Keyboard.dismiss() : undefined}
      showsVerticalScrollIndicator={false}
      onLayout={() => {
        if (follow.current) scroll.current?.scrollToEnd({ animated: false })
      }}
      onContentSizeChange={() => {
        if (follow.current) scroll.current?.scrollToEnd({ animated: false })
      }}
      onScroll={({ nativeEvent: e }) => {
        follow.current = e.contentSize.height - e.contentOffset.y - e.layoutMeasurement.height < 70
      }}
      scrollEventThrottle={100}
    >
      {!!feed.length && (
        <Text style={{ fontSize: 12, lineHeight: 18, color: t.sub, textAlign: 'center' }}>
          {first ? time(first, zh, true) : zh ? '电脑上的近期对话' : 'Recent messages on your computer'}
        </Text>
      )}
      <View nativeID="history" style={{ gap: 18 }}>
        {feed.map(({ role, text, at }, i) =>
          role === 'user' ? (
            <View
              key={i}
              style={{
                alignSelf: 'flex-end',
                maxWidth: compact ? '90%' : '84%',
                paddingHorizontal: 14,
                paddingVertical: 9,
                borderRadius: 19,
                borderBottomRightRadius: 7,
                backgroundColor: t.accent,
              }}
            >
              <Text selectable style={{ color: t.onAccent, fontSize: compact ? 15 : 16, lineHeight: 23 }}>
                {text}
              </Text>
            </View>
          ) : (
            <View key={i} style={{ gap: 3 }}>
              {speaker(at)}
              <Text nativeID={last === feed[i] ? 'lastReply' : undefined} selectable style={body}>
                {text}
              </Text>
            </View>
          ),
        )}
      </View>
      {!feed.length && !drafting && (
        <View style={[s.center, { gap: 9, marginVertical: 20 }]}>
          <Tap label={zh ? '连接详情' : 'Connection'} onPress={showDevice}>
            {portrait(dsh ? 50 : 72)}
          </Tap>
          <Text style={[s.title, { color: t.ink, textAlign: 'center' }]}>
            {dsh || view.role === 'view' || view.permissions?.sendCoBot === false
              ? zh
                ? '还没有消息'
                : 'No messages yet'
              : zh
                ? '想一起做点什么？'
                : 'What can I help with?'}
          </Text>
          <Text style={{ color: t.sub, textAlign: 'center', fontSize: 14 }}>
            {workspace?.name ?? thread.title}
          </Text>
        </View>
      )}
      {drafting && (
        <View style={{ gap: 3 }}>
          {speaker()}
          <Text nativeID="draft" selectable style={body}>
            {view.draft || name + (zh ? ' 正在处理…' : ' is working…')}
          </Text>
        </View>
      )}
    </ScrollView>
  )
}

const oneLine = 44
const lineHeight = 22

function Composer({
  view,
  zh,
  actions,
  busy,
  topics,
  compact,
  short,
  activity,
  showMore,
  dsh,
  editing,
  setEditing,
}: ChatProps) {
  const t = useTheme()
  const { draft, edit, send, drafting } = topics
  const input = useRef<React.ComponentRef<typeof TextInput>>(null)
  const [measured, resize] = useState(oneLine)
  const { width } = useWindowDimensions()
  const max = oneLine + lineHeight * (short ? 2 : 4)
  const height = draft ? Math.max(oneLine, Math.min(measured, max)) : oneLine
  const name = view.avatar?.name || 'CoBot'
  const placeholder = dsh
    ? zh
      ? '回复这条 DSH 会话'
      : 'Reply in DSH'
    : zh
      ? '发消息给 ' + name
      : 'Message ' + name
  const canSend = !!draft.trim()
  const stop =
    !canSend && drafting && view.replyId && view.permissions?.cancelReply !== false && actions?.cancelReply
  const bg = t.panel

  // A textarea's scrollHeight never falls below its current height. Measure
  // at zero height so deleting lines and switching drafts can shrink it too.
  useLayoutEffect(() => {
    if (Platform.OS !== 'web' || !input.current) return
    const el = input.current as unknown as HTMLTextAreaElement
    const previous = el.style.height
    const scroll = el.scrollTop
    el.style.height = '0px'
    const content = el.scrollHeight
    el.style.height = previous
    el.scrollTop = scroll
    resize(content)
  }, [draft, width])

  return (
    <View
      style={[
        s.row,
        {
          alignItems: 'flex-end',
          paddingLeft: dsh ? (compact ? 10 : 14) : compact ? 6 : 9,
          paddingRight: compact ? 10 : 14,
          paddingTop: 5,
          paddingBottom: editing || short ? 6 : 10,
          gap: 6,
        },
      ]}
    >
      {showMore && (
        <Tap
          nativeID="more"
          label={zh ? '更多操作' : 'More actions'}
          onPress={showMore}
          style={[s.center, { width: 44, height: 46 }]}
        >
          <View style={[s.center, { width: 36, height: 36, borderRadius: 18, backgroundColor: t.soft }]}>
            <Icon name="plus" size={22} width={2} color={t.ink} />
          </View>
        </Tap>
      )}
      <View
        style={[
          s.row,
          {
            flex: 1,
            minWidth: 0,
            alignItems: 'flex-end',
            borderRadius: 23,
            backgroundColor: bg,
            borderWidth: 1,
            borderColor: editing ? t.quiet : t.line,
            paddingLeft: 15,
            boxShadow: '0 2px 8px rgba(0,0,0,.04)',
          },
        ]}
      >
        <TextInput
          ref={input}
          nativeID="input"
          multiline
          numberOfLines={Platform.OS === 'web' ? 1 : undefined}
          maxLength={4000}
          autoComplete="off"
          autoCorrect={false}
          spellCheck={false}
          underlineColorAndroid="transparent"
          selectionColor={t.accent}
          placeholder={placeholder}
          accessibilityLabel={placeholder}
          placeholderTextColor={t.quiet}
          value={draft}
          onFocus={() => setEditing(true)}
          onBlur={() => setEditing(false)}
          onContentSizeChange={
            Platform.OS === 'web'
              ? undefined
              : ({ nativeEvent }) => resize(Math.ceil(nativeEvent.contentSize.height))
          }
          onChangeText={(value) => {
            edit(value)
            activity?.()
          }}
          style={{
            flex: 1,
            minWidth: 0,
            height,
            fontSize: 16,
            lineHeight,
            textAlignVertical: 'top',
            paddingVertical: (oneLine - lineHeight) / 2,
            paddingHorizontal: 0,
            color: t.ink,
          }}
        />
        <Tap
          nativeID={stop ? 'stop' : 'send'}
          label={stop ? (zh ? '停止回复' : 'Stop reply') : zh ? '发送' : 'Send'}
          onPress={stop || send}
          disabled={busy || (!stop && !canSend)}
          style={[s.center, { width: 44, height: 44 }]}
        >
          <View
            style={[
              s.center,
              {
                width: 32,
                height: 32,
                borderRadius: 16,
                backgroundColor: stop || canSend ? t.accent : t.sub,
              },
            ]}
          >
            {stop ? (
              <View style={{ width: 12, height: 12, borderRadius: 3, backgroundColor: t.onAccent }} />
            ) : (
              <Icon name="up" color={t.onAccent} size={19} width={2.5} />
            )}
          </View>
        </Tap>
      </View>
    </View>
  )
}

export function LiveChat(props: ChatProps) {
  const { view, zh, lookup, actions, topics } = props
  const stopOnly =
    view.role === 'control' &&
    view.permissions?.cancelReply &&
    actions?.cancelReply &&
    topics.drafting &&
    view.replyId &&
    !props.busy
  const t = useTheme()
  return (
    <>
      <Conversation {...props} />
      {view.role === 'view' || view.permissions?.sendCoBot === false ? (
        <View style={[s.center, s.row, { gap: 6, paddingHorizontal: 14, paddingVertical: 12 }]}>
          <Icon name="eye" color={t.sub} size={15} />
          <Text style={{ color: t.sub, fontSize: 13, flexShrink: 1 }}>
            {zh ? '仅查看 · 请在电脑端授权发送消息' : 'View only · Enable messages on the computer'}
          </Text>
          {stopOnly && (
            <Tap
              label={zh ? '停止回复' : 'Stop reply'}
              onPress={() => actions?.cancelReply?.()}
              style={s.action}
            >
              <Text style={{ color: t.accent }}>{zh ? '停止回复' : 'Stop reply'}</Text>
            </Tap>
          )}
        </View>
      ) : (
        !lookup && (
          <View nativeID="compose">
            {props.feedback}
            <Composer {...props} />
          </View>
        )
      )}
    </>
  )
}
