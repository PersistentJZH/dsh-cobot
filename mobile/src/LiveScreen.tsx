import React, { useEffect, useState } from 'react'
import { BackHandler, Keyboard, Platform, ScrollView, Text, useWindowDimensions, View } from 'react-native'
import { Icon, type Glyph } from './art'
import { DshChat, useDsh, type DshActions, type DshSession } from './DshSessions'
import { LiveChat } from './LiveChat'
import {
  LiveOverview,
  needsAttention,
  type LiveWorkspace,
  type LiveStats,
  type LiveTask,
} from './LiveOverview'
import { LiveSheet, type Sheet } from './LiveSheet'
import { topicKey, useThreads } from './LiveThreads'
import { Tap, styles as s, useTheme } from './ui'

export type LiveContext = { workspaceId?: string; threadId: string }
export type LiveMessage = Partial<LiveContext> & { role: 'user' | 'assistant'; text: string; at?: number }
export type Thread = Partial<LiveContext> & { title: string; at?: number; hasDraft?: boolean }
export type LiveView = {
  role: 'view' | 'control'
  permissions?: {
    cobot: boolean
    sendCoBot: boolean
    sendSession: boolean
    cancelReply: boolean
    cancelTask: boolean
    fullAccess: boolean
  }
  messages: LiveMessage[]
  tasks: LiveTask[]
  draft: string
  running: boolean
  expiresAt: number
  replyId?: string
  stats?: LiveStats
  avatar?: { name: string; uri?: string }
  workspaces?: LiveWorkspace[]
  sessionsEnabled?: boolean
  activeWorkspaceId?: string
  activeThreadId?: string
}

type Actions = DshActions & {
  logout: () => void
  send: (text: string, context?: LiveContext) => void
  newThreadId?: () => string
  lookup: () => void
  refresh?: () => void
  cancelReply?: () => void
  cancelTask?: (task: LiveTask) => void
}

export type LiveProps = {
  view: LiveView
  host: string
  top: number
  bottom: number
  zh: boolean
  busy: boolean
  notice: string
  lookup: boolean
  clearDraft: number
  suspended?: boolean
  actions: Actions
  toggle: () => void
  activity?: () => void
  connectDemo?: () => void
}

const tabs = ['chat', 'workspaces', 'usage'] as const
type Tab = (typeof tabs)[number]
const glyphs: Record<Tab, Glyph> = { chat: 'chat', workspaces: 'folders', usage: 'stats' }
const zhNames = { chat: '小助手', workspaces: '工作区', usage: '用量' }
const enNames = { chat: 'Assistant', workspaces: 'Workspaces', usage: 'Usage' }

function TabBar({
  page,
  go,
  zh,
  bottom,
  short,
}: {
  page: Tab
  go: (page: Tab) => void
  zh: boolean
  bottom: number
  short: boolean
}) {
  const t = useTheme()
  const names = zh ? zhNames : enNames
  return (
    <View
      nativeID="tabBar"
      accessibilityRole="tablist"
      style={[
        s.row,
        {
          marginHorizontal: short ? 10 : 14,
          marginBottom: Platform.OS === 'web' ? undefined : Math.max(7, bottom),
          padding: 3,
          borderRadius: 28,
          backgroundColor: t.tab,
          boxShadow: t.dark ? '0 3px 15px rgba(0,0,0,.24)' : '0 3px 16px rgba(0,0,0,.085)',
        },
      ]}
    >
      {tabs.map((tab) => {
        const selected = page === tab
        const color = selected ? t.onAccent : t.sub
        return (
          <Tap
            nativeID={tab}
            key={tab}
            label={names[tab]}
            selected={selected}
            onPress={() => go(tab)}
            style={[
              s.center,
              {
                flex: 1,
                minHeight: 44,
                gap: short ? 6 : 1,
                borderRadius: 23,
                backgroundColor: selected ? t.accent : 'transparent',
              },
              short && s.row,
            ]}
          >
            <Icon name={glyphs[tab]} color={color} width={selected ? 2.15 : 1.8} size={20} />
            <Text
              numberOfLines={1}
              adjustsFontSizeToFit
              style={{
                color,
                fontSize: zh ? 11 : 10.5,
                lineHeight: 14,
                fontWeight: selected ? '600' : '500',
              }}
            >
              {names[tab]}
            </Text>
          </Tap>
        )
      })}
    </View>
  )
}

function Header({
  page,
  change,
  zh,
  top,
  short,
  workspace,
  detail,
  session,
  back,
  name,
  demo,
  pending,
}: {
  page: Tab
  change: (sheet: Sheet) => void
  zh: boolean
  top: number
  short: boolean
  workspace?: LiveWorkspace
  detail?: LiveWorkspace
  session?: DshSession
  back: () => void
  name: string
  demo: boolean
  pending: number
}) {
  const t = useTheme()
  const chat = page === 'chat'
  const names = zh ? zhNames : enNames
  const project = workspace?.name ?? (zh ? '全局对话' : 'All projects')
  const target = { width: 44, height: 44 }
  const taskLabel = zh ? '任务中心' : 'Task Center'
  return (
    <View
      style={[
        s.between,
        {
          paddingHorizontal: chat || session ? 8 : 13,
          paddingTop: demo ? 2 : top,
          paddingBottom: short ? 2 : chat || session ? 6 : 10,
        },
      ]}
    >
      {session && detail ? (
        <View style={[s.row, { flex: 1, minWidth: 0, gap: 4 }]}>
          <Tap
            nativeID="dshBack"
            label={zh ? '返回 DSH 会话列表' : 'Back to DSH sessions'}
            onPress={back}
            style={[s.center, target]}
          >
            <Icon name="back" size={22} color={t.ink} />
          </Tap>
          <View style={{ flex: 1, minWidth: 0, gap: 2 }}>
            <Text accessibilityRole="header" numberOfLines={1} style={[s.label, { color: t.ink }]}>
              {session.title}
            </Text>
            <Text numberOfLines={1} style={{ fontSize: 12, lineHeight: 16, color: t.sub }}>
              DSH · {detail.name}
            </Text>
          </View>
        </View>
      ) : chat ? (
        <>
          <View style={{ width: 88 }}>
            <Tap
              nativeID="threads"
              label={zh ? '最近对话' : 'Recent conversations'}
              onPress={() => change('history')}
              style={[s.center, target]}
            >
              <Icon name="menu" size={23} color={t.ink} />
            </Tap>
          </View>
          <Tap
            nativeID="switchWorkspace"
            label={(zh ? '切换工作区，当前' : 'Switch workspace, current ') + project}
            onPress={() => change('projects')}
            style={[s.center, { flex: 1, minWidth: 0, minHeight: 44, gap: 1 }]}
          >
            <Text
              numberOfLines={1}
              style={{
                color: t.ink,
                maxWidth: '100%',
                fontSize: 17,
                lineHeight: 23,
                fontWeight: '600',
                letterSpacing: -0.25,
              }}
            >
              {name === 'CoBot' ? (zh ? 'CoBot 小助手' : 'CoBot') : name}
            </Text>
            <View style={[s.row, { gap: 3, maxWidth: '100%' }]}>
              <Text numberOfLines={1} style={{ fontSize: 12, lineHeight: 16, color: t.sub, flexShrink: 1 }}>
                {project}
              </Text>
              <Icon name="down" color={t.sub} size={13} />
            </View>
          </Tap>
        </>
      ) : detail ? (
        <Tap
          nativeID="projectBack"
          label={zh ? '返回工作区' : 'Back to workspaces'}
          onPress={back}
          style={[s.row, { minHeight: 44, gap: 4 }]}
        >
          <Icon name="back" color={t.accent} size={20} />
          <Text style={{ color: t.accent, fontSize: 16 }}>{names.workspaces}</Text>
        </Tap>
      ) : (
        <Text
          accessibilityRole="header"
          style={{
            color: t.ink,
            flex: 1,
            paddingLeft: 5,
            fontSize: 26,
            fontWeight: '700',
            letterSpacing: -0.65,
          }}
        >
          {page === 'usage' ? (zh ? 'Token 用量' : 'Token usage') : names[page]}
        </Text>
      )}
      <View style={s.row}>
        <Tap
          nativeID="device"
          label={zh ? '连接详情' : 'Connection details'}
          onPress={() => change('device')}
          style={[s.center, target]}
        >
          <Icon name="laptop" color={t.ink} size={22} width={1.8} />
          <View
            style={{
              position: 'absolute',
              bottom: 11,
              right: 8,
              width: 10,
              height: 10,
              borderRadius: 5,
              borderColor: t.panel,
              borderWidth: 1.5,
              backgroundColor: demo ? t.quiet : t.positive,
            }}
          />
        </Tap>
        <Tap
          nativeID="tasks"
          label={
            taskLabel + (pending ? (zh ? '，' + pending + ' 项待处理' : ', ' + pending + ' pending') : '')
          }
          onPress={() => change('tasks')}
          style={[s.center, target]}
        >
          <Icon name="checkList" size={23} width={1.8} color={t.ink} />
          {pending > 0 && (
            <View
              nativeID="pendingCount"
              style={[
                s.center,
                {
                  position: 'absolute',
                  top: 2,
                  right: 1,
                  minWidth: 18,
                  height: 18,
                  borderRadius: 9,
                  paddingHorizontal: 3,
                  backgroundColor: '#D53030',
                  borderWidth: 1.5,
                  borderColor: t.panel,
                },
              ]}
            >
              <Text style={{ color: '#FFF', fontSize: 10, lineHeight: 13, fontWeight: '700' }}>
                {pending}
              </Text>
            </View>
          )}
        </Tap>
      </View>
    </View>
  )
}

function Feedback({ busy, lookup, actions, notice, zh, top, connectDemo }: LiveProps) {
  const t = useTheme()
  const [dismissed, dismiss] = useState(false)
  const accepted = ['已受理', '电脑已受理', 'Accepted'].includes(notice)
  useEffect(() => {
    dismiss(false)
    if (!accepted || lookup) return
    const timer = setTimeout(() => dismiss(true), 2200)
    return () => clearTimeout(timer)
  }, [notice, accepted, lookup])
  if (accepted && !lookup) {
    if (dismissed) return null
    return (
      <View
        pointerEvents="none"
        style={[
          s.row,
          {
            position: 'absolute',
            top: top + (connectDemo ? 101 : 56),
            alignSelf: 'center',
            gap: 5,
            zIndex: 2,
            backgroundColor: t.panel,
            borderRadius: 20,
            paddingHorizontal: 13,
            paddingVertical: 7,
            boxShadow: '0 2px 14px rgba(0,0,0,.10)',
          },
        ]}
      >
        <Icon name="check" color={t.positive} size={15} width={2.4} />
        <Text accessibilityLiveRegion="polite" style={{ color: t.ink, fontSize: 13 }}>
          {notice}
        </Text>
      </View>
    )
  }
  const check = zh ? '查询操作结果' : 'Check result'
  return (
    <View style={{ paddingHorizontal: 16, paddingBottom: 8, gap: 6 }}>
      {!!notice && (
        <Text accessibilityLiveRegion="polite" style={[s.sub, { color: lookup ? t.orange : t.sub }]}>
          {notice}
        </Text>
      )}
      {lookup && (
        <Tap
          nativeID="lookup"
          label={check}
          onPress={actions.lookup}
          disabled={busy}
          style={[s.action, { backgroundColor: t.soft }]}
        >
          <Text style={{ color: t.accent }}>{check}</Text>
        </Tap>
      )}
    </View>
  )
}

export function LiveScreen(props: LiveProps) {
  const { view, zh, notice, lookup, activity, connectDemo, top, bottom } = props
  const t = useTheme()
  const { width, height } = useWindowDimensions()
  const compact = width < 364
  const short = height < 525
  const [tab, setPage] = useState<Tab>('chat')
  const scoped = view.permissions?.cobot === false
  const page = scoped ? 'workspaces' : tab
  const [projectId, setProject] = useState<string>()
  const [sheet, setSheet] = useState<Sheet>()
  const [editing, setEditing] = useState(false)
  const topics = useThreads(props)
  const { workspace, thread, threads, choose } = topics
  const detail = view.workspaces?.find((p) => p.id === projectId)
  const dsh = useDsh(props, detail)
  const session = dsh.current
  const pending = view.tasks.filter(needsAttention).length
  const pad = compact ? 13 : 18
  const close = () => setSheet(undefined)
  function back() {
    if (!session) return setProject(undefined)
    Keyboard.dismiss()
    setEditing(false)
    dsh.select(undefined)
  }
  function backFromSheet() {
    if (typeof sheet === 'object' && sheet.fromTasks) setSheet('tasks')
    else close()
  }
  function show(layer: Sheet) {
    setEditing(false)
    Keyboard.dismiss()
    setSheet(layer)
  }
  function go(next: Tab) {
    setEditing(false)
    close()
    dsh.select(undefined)
    setProject(undefined)
    setPage(next)
  }
  function onProject(project: LiveWorkspace) {
    go('workspaces')
    setProject(project.id)
  }
  function onChoose(project?: LiveWorkspace, target?: Thread) {
    choose(project, target)
    go('chat')
  }
  function onFollow(task: LiveTask) {
    const linked = view.workspaces?.filter((p) => task.workspaceIds?.includes(p.id)) ?? []
    const project =
      linked.find((p) => p.id === workspace?.id) ?? (linked.length === 1 ? linked[0] : undefined)
    choose(
      project,
      undefined,
      zh ? '请说说「' + task.title + '」的最新进展。' : 'What’s the latest on “' + task.title + '”?',
    )
    go('chat')
  }
  const onTask = (task: LiveTask) => show({ task: task.id, fromTasks: sheet === 'tasks' })
  const onNew = () => {
    topics.create()
    go('chat')
  }

  useEffect(() => {
    if (props.suspended || (!sheet && !detail)) return
    const leave = () => {
      if (sheet) backFromSheet()
      else back()
      return true
    }
    const handler =
      Platform.OS === 'android' ? BackHandler.addEventListener('hardwareBackPress', leave) : undefined
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') leave()
    }
    if (typeof document !== 'undefined') document.addEventListener('keydown', escape)
    return () => {
      handler?.remove()
      if (typeof document !== 'undefined') document.removeEventListener('keydown', escape)
    }
  }, [sheet, detail, session, props.suspended])

  useEffect(() => {
    if (props.suspended || (!session && lookup) || view.role !== 'control') setEditing(false)
  }, [props.suspended, session, lookup, view.role])

  // Keep the tab, selected topic and drafts in memory while removing every
  // private element from the web page and app-switcher snapshot.
  if (props.suspended) return null
  return (
    <View nativeID="session" style={{ flex: 1, backgroundColor: t.paper }} onTouchStart={activity}>
      <View
        style={{ flex: 1, paddingBottom: scoped && !editing ? bottom : 0 }}
        aria-hidden={!!sheet}
        pointerEvents={sheet ? 'none' : 'auto'}
      >
        {connectDemo && (
          <Tap
            label="连接自建中继"
            onPress={connectDemo}
            style={[s.between, { minHeight: 44, paddingHorizontal: pad, marginTop: top }]}
          >
            <Text style={{ fontSize: 13, color: t.sub }}>示例数据</Text>
            <View style={[s.row, { gap: 5 }]}>
              <Text style={{ fontSize: 14, color: t.accent, fontWeight: '600' }}>连接自建中继</Text>
              <Icon name="next" color={t.accent} size={15} />
            </View>
          </Tap>
        )}
        <Header
          {...{ page, top, zh, workspace, short, detail, back, pending, session }}
          name={view.avatar?.name || 'CoBot'}
          demo={!!connectDemo}
          change={show}
        />
        {scoped && !detail && (
          <Text style={{ color: t.sub, fontSize: 13, paddingHorizontal: pad, paddingBottom: 10 }}>
            {zh ? '仅显示电脑为此设备选择的内容' : 'Only items shared with this device are shown'}
          </Text>
        )}
        {session && detail ? (
          <DshChat
            key={session.id}
            {...{
              dsh,
              workspace: detail,
              target: session,
              compact,
              short,
              editing,
              setEditing,
              zh,
              activity,
              view,
            }}
            actions={props.actions}
            showDevice={() => show('device')}
          />
        ) : page === 'chat' ? (
          <LiveChat
            key={topicKey(thread)}
            {...props}
            {...{ compact, short, topics, setEditing, editing }}
            showDevice={() => show('device')}
            showMore={() => show('more')}
          />
        ) : (
          <ScrollView
            key={page + (detail?.id ?? '')}
            style={{ flex: 1 }}
            showsVerticalScrollIndicator={false}
            contentContainerStyle={{ paddingHorizontal: pad, paddingBottom: 14 }}
          >
            <LiveOverview
              tab={page}
              current={thread}
              sessions={dsh.enabled ? props.actions.sessions : undefined}
              openSession={(row) => detail && dsh.select({ ...row, workspaceId: detail.id })}
              {...{ view, zh, compact, workspace, detail, threads, onProject, onChoose, onTask }}
            />
          </ScrollView>
        )}
        {!session && (!!notice || lookup) && <Feedback {...props} />}
        {!editing && !scoped && <TabBar {...{ page, go, zh, bottom, short }} />}
      </View>
      {sheet && (
        <LiveSheet
          {...props}
          {...{
            sheet,
            topics,
            close,
            back: backFromSheet,
            show,
            onTask,
            onNew,
            onChoose,
            onProject,
            onFollow,
            pad,
          }}
        />
      )}
    </View>
  )
}
