import React, { useLayoutEffect, useRef, useState } from 'react'
import { Keyboard, Platform, ScrollView, Text, TextInput, useWindowDimensions, View } from 'react-native'
import { Avatar, Icon, Portrait } from './art'
import type { LiveProps, LiveRoom, LiveView } from './LiveScreen'
import type { LiveTask } from './LiveOverview'
import { DshLoading, useDshRead } from './DshSessions'
import type { useRooms } from './LiveThreads'
import { Tool } from './LiveSheet'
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
  focusInput?: number
  room?: LiveRoom
  directory?: LiveView
  onTask?: (t: LiveTask) => void
  mention?: () => void
  reference?: LiveTask
  removeRef?: () => void
  replyTo?: (task: LiveTask) => void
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

function Conversation({
  topics,
  zh,
  view,
  compact,
  showDevice,
  editing,
  dsh,
  room,
  directory,
  onTask,
  replyTo,
}: ChatProps) {
  const t = useTheme()
  const scroll = useRef<React.ComponentRef<typeof ScrollView>>(null)
  const follow = useRef(true)
  const { feed, drafting, workspace, thread } = topics
  const name = dsh ? 'DSH' : room?.name || view.avatar?.name || 'CoBot'
  const first = feed[0]?.at
  const last = feed.at(-1)
  function portrait(size: number, senderId?: string) {
    if (room && directory) return <Portrait size={size} view={directory} roomId={senderId ?? room.id} />
    if (!dsh) return <Avatar size={size} avatar={view.avatar} dark={t.dark} />
    return (
      <View
        style={[s.center, { width: size, height: size, borderRadius: size / 3, backgroundColor: t.soft }]}
      >
        <Icon name="laptop" size={size * 0.64} color={t.ink} />
      </View>
    )
  }
  function speaker(at?: number, senderId?: string) {
    const author =
      senderId === 'cobot'
        ? directory?.avatar?.name || 'CoBot'
        : (directory?.rooms?.find((r) => r.id === senderId)?.name ?? name)
    return (
      <Tap
        label={
          dsh
            ? zh
              ? 'DSH 连接详情'
              : 'DSH connection'
            : zh
              ? author + '，查看连接详情'
              : author + ', connection details'
        }
        onPress={showDevice}
        style={[s.row, { minHeight: 38, gap: 8, alignSelf: 'flex-start', maxWidth: '100%' }]}
      >
        {portrait(30, senderId)}
        <Text numberOfLines={1} style={{ color: t.ink, fontSize: 14, fontWeight: '600', flexShrink: 1 }}>
          {author}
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
        {feed.map(({ role, text, at, senderId, taskId }, i) => {
          const task = taskId && directory?.tasks.find((t) => t.id === taskId && t.roomId === room?.id)
          return (
            <View key={i} style={{ gap: 5 }}>
              {role === 'user' ? (
                <View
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
                <>
                  {speaker(at, senderId)}
                  <Text nativeID={last === feed[i] ? 'lastReply' : undefined} selectable style={body}>
                    {text}
                  </Text>
                </>
              )}
              {task && onTask && (
                <View
                  style={{
                    backgroundColor: t.dim,
                    borderRadius: 15,
                    paddingHorizontal: 14,
                    paddingTop: 13,
                    marginTop: 7,
                  }}
                >
                  <Tap label={task.title} onPress={() => onTask(task)} style={{ gap: 5 }}>
                    <Text style={[s.label, { color: t.ink }]}>{task.title}</Text>
                    {!!task.summary && (
                      <Text numberOfLines={3} style={[s.sub, { color: t.sub }]}>
                        {task.summary}
                      </Text>
                    )}
                  </Tap>
                  <View style={[s.row, { gap: 18 }]}>
                    <Tap
                      label={zh ? '查看任务' : 'View task'}
                      onPress={() => onTask(task)}
                      style={[s.center, { minHeight: 44 }]}
                    >
                      <Text style={[s.sub, { color: t.ink, fontWeight: '600' }]}>
                        {zh ? '查看任务' : 'View task'}
                      </Text>
                    </Tap>
                    {replyTo && !task.archived && (
                      <Tap
                        label={zh ? '回复此任务' : 'Reply to task'}
                        onPress={() => replyTo(task)}
                        style={[s.center, { minHeight: 44 }]}
                      >
                        <Text style={[s.sub, { color: t.ink, fontWeight: '600' }]}>
                          {zh ? '回复此任务' : 'Reply to task'}
                        </Text>
                      </Tap>
                    )}
                  </View>
                </View>
              )}
            </View>
          )
        })}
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
  room,
  mention,
  reference,
  removeRef,
  onTask,
  focusInput,
  dsh,
  editing,
  setEditing,
}: ChatProps) {
  const t = useTheme()
  const { draft, edit, send, drafting } = topics
  const input = useRef<React.ComponentRef<typeof TextInput>>(null)
  const lastFocus = useRef(focusInput)
  useLayoutEffect(() => {
    if (lastFocus.current === focusInput) return
    lastFocus.current = focusInput
    input.current?.focus()
  }, [focusInput])
  const [measured, resize] = useState(oneLine)
  const { width } = useWindowDimensions()
  const max = oneLine + lineHeight * (short ? 2 : 4)
  const height = draft ? Math.max(oneLine, Math.min(measured, max)) : oneLine
  const name = room?.name || view.avatar?.name || 'CoBot'
  const placeholder = reference
    ? zh
      ? '回复此任务…'
      : 'Reply to task…'
    : mention
      ? zh
        ? '发消息，输入 @ 点名成员…'
        : 'Type @ to mention a member…'
      : dsh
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
      style={{
        paddingHorizontal: compact ? 11 : 16,
        paddingTop: 5,
        paddingBottom: short || editing ? 5 : 10,
      }}
    >
      <View
        style={{
          borderRadius: 23,
          backgroundColor: bg,
          borderWidth: 1,
          borderColor: editing ? t.quiet : t.line,
          paddingHorizontal: 6,
          paddingBottom: 4,
          boxShadow: '0 2px 12px rgba(0,0,0,.055)',
        }}
      >
        {reference && onTask && removeRef && (
          <View style={[s.row, { paddingLeft: 10 }]}>
            <Tap
              label={reference.title}
              onPress={() => onTask(reference)}
              style={[s.row, { flex: 1, gap: 6, minHeight: 44 }]}
            >
              <Icon name="tasks" size={16} color={t.sub} />
              <Text numberOfLines={1} style={[s.sub, { color: t.sub, flex: 1 }]}>
                {reference.title}
              </Text>
            </Tap>
            <Tool icon="x" press={removeRef} label={zh ? '取消任务引用' : 'Remove reference'} />
          </View>
        )}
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
            Platform.OS === 'web' ? undefined : (e) => resize(Math.ceil(e.nativeEvent.contentSize.height))
          }
          onChangeText={(value) => {
            edit(value)
            activity?.()
          }}
          style={{
            height,
            fontSize: 16,
            lineHeight,
            textAlignVertical: 'top',
            paddingVertical: (oneLine - lineHeight) / 2,
            paddingHorizontal: 10,
            color: t.ink,
          }}
        />
        <View style={s.row}>
          {showMore && (
            <Tool nativeID="more" icon="plus" label={zh ? '更多功能' : 'More actions'} press={showMore} />
          )}
          {mention && (
            <Tap
              nativeID="mention"
              label={zh ? '点名成员' : 'Mention member'}
              onPress={mention}
              style={[s.center, { height: 44, width: 44 }]}
            >
              <Text style={{ fontSize: 20, color: t.ink }}>@</Text>
            </Tap>
          )}
          <Text style={[s.sub, { flex: 1, color: t.quiet, marginHorizontal: 8 }]} numberOfLines={1}>
            {dsh ? 'DSH' : topics.workspace?.name || (zh ? '使用电脑端模型' : 'Desktop model')}
          </Text>
          <Tap
            nativeID={stop ? 'stop' : 'send'}
            label={stop ? (zh ? '停止回复' : 'Stop reply') : zh ? '发送' : 'Send'}
            onPress={stop || send}
            disabled={busy || (!stop && !canSend)}
            style={[s.center, { width: 44, height: 44 }]}
          >
            <View style={[s.center, { width: 33, height: 33, borderRadius: 17, backgroundColor: t.accent }]}>
              {stop ? (
                <View style={{ width: 12, height: 12, borderRadius: 3, backgroundColor: t.onAccent }} />
              ) : (
                <Icon name="up" color={t.onAccent} size={19} width={2.5} />
              )}
            </View>
          </Tap>
        </View>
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

// A room is read only while it is open and keyed by its device-local handle.
export function RoomChat({
  room,
  directory,
  rooms,
  live,
  ...props
}: Omit<ChatProps, 'view' | 'topics'> & {
  room: LiveRoom
  directory: LiveView
  rooms: ReturnType<typeof useRooms>
  live: LiveProps
}) {
  const { zh } = props
  const t = useTheme()
  const { value, error, refresh } = useDshRead(() => live.actions.room!(room.id), true)
  const draft = rooms.drafts.get(room.id)
  const status = draft?.status
  if (!value) return <DshLoading {...{ zh, error, refresh }} />
  const hint =
    status &&
    {
      rejected: zh ? '电脑未受理，请核对权限。' : 'Not accepted. Check permissions.',
      uncertain: zh ? '送达情况不明，请先核对对话。' : 'Delivery unknown. Check the chat first.',
      sending: zh ? '发送中…' : 'Sending…',
      accepted: '',
    }[status]
  const reference = draft?.taskId
    ? directory.tasks.find((t) => t.id === draft.taskId && t.roomId === room.id && !t.archived)
    : undefined
  const invalid = !!draft?.taskId && !reference
  const running = value.running || !!room.running
  return (
    <LiveChat
      {...props}
      {...{ room, directory, reference }}
      view={{ role: rooms.writable ? 'control' : 'view', draft: value.draft ?? '' }}
      busy={props.busy || running || status === 'sending' || status === 'uncertain' || invalid}
      replyTo={rooms.writable ? (task) => rooms.reply(task) : undefined}
      removeRef={() => rooms.update(room.id, (d) => ({ ...d, taskId: undefined }))}
      topics={{
        workspace: undefined,
        thread: { title: room.name },
        feed: value.messages,
        drafting: running,
        draft: draft?.text ?? '',
        edit: (text) => rooms.update(room.id, (d) => ({ ...d, text })),
        send: async () => {
          if (running) return
          await rooms.send(room.id, draft?.text ?? '', reference?.id)
          refresh()
        },
      }}
      feedback={
        invalid ? (
          <View style={[s.row, { paddingHorizontal: 18, minHeight: 42 }]}>
            <Text style={[s.sub, { color: t.sub, flex: 1 }]}>
              {zh ? '引用的任务已不可用' : 'Referenced task unavailable'}
            </Text>
            <Tool
              icon="x"
              label={zh ? '取消引用' : 'Remove reference'}
              press={() => rooms.update(room.id, (d) => ({ ...d, taskId: undefined }))}
            />
          </View>
        ) : hint ? (
          <View style={[s.row, { paddingHorizontal: 18, minHeight: 42 }]}>
            <Text style={[s.sub, { color: t.sub, flex: 1 }]}>{hint}</Text>
            {status === 'uncertain' && (
              <Tap
                label={zh ? '已核对' : 'Checked'}
                onPress={() => rooms.update(room.id, (d) => ({ ...d, status: undefined }))}
                style={s.action}
              >
                <Text style={{ color: t.ink }}>{zh ? '已核对' : 'Checked'}</Text>
              </Tap>
            )}
          </View>
        ) : undefined
      }
    />
  )
}
