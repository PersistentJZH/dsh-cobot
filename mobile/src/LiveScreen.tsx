import React, { useCallback, useEffect, useMemo, useState } from 'react'
import {
  ActivityIndicator,
  Animated,
  BackHandler,
  Keyboard,
  Platform,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from 'react-native'
import { Motion, Scene, useReveal } from './motion'
import { Icon, Portrait, type Glyph } from './art'
import { DshChat, useDsh, type DshSession } from './DshSessions'
import { LiveChat, RoomChat } from './LiveChat'
import type { InboxCache } from './inbox-cache'
import {
  Brand,
  CachedInbox,
  Inbox,
  Search,
  Workspaces,
  Overview,
  type LiveWorkspace,
  type LiveStats,
  type LiveTask,
} from './LiveOverview'
import { Header, LiveSheet, Row, Section, Tool } from './LiveSheet'
import { LiveProfile, Device } from './LiveProfile'
import { LiveTasks } from './LiveTasks'
import { canQuote, phase } from './task-state'
import { LiveCreate, type Form } from './LiveCreate'
import { topicKey, useThreads, useRooms } from './LiveThreads'
import { Tap, styles as s, useTheme } from './ui'
import type { DshActions } from './DshSessions'

export type LiveContext = { workspaceId?: string; threadId: string }
export type ToolCalls = {
  steps: { name: string; status: 'running' | 'complete' | 'failed' | 'waiting' | 'ended'; detail?: string }[]
  stepCount?: number
}
export type LiveMessage = Partial<LiveContext> & {
  role: 'user' | 'assistant'
  text: string
  at?: number
  senderId?: string
  taskId?: string
  referenceTaskId?: string
  projectSteps?: (ToolCalls & { title?: string; status?: string })[]
} & Partial<ToolCalls>
export type Thread = Partial<LiveContext> & { title: string; at?: number; hasDraft?: boolean }
export type LiveView = {
  role: 'view' | 'control'
  permissions?: {
    cobot: boolean
    crew?: boolean
    extendedSessions?: boolean
    sendCoBot: boolean
    sendSession: boolean
    cancelReply: boolean
    cancelTask: boolean
    fullAccess: boolean
  }
  messages: LiveMessage[]
  tasks: LiveTask[]
  rooms?: LiveRoom[]
  draft: string
  running: boolean
  expiresAt: number | null
  replyId?: string
  stats?: LiveStats
  avatar?: { name: string; uri?: string }
  workspaces?: LiveWorkspace[]
  sessionsEnabled?: boolean
  activeWorkspaceId?: string
  activeThreadId?: string
}

export type LiveRoom = {
  id: string
  type: 'direct' | 'group'
  name: string
  avatar?: number
  members?: string[]
  role?: string
  pinned?: boolean
  workspaceIds?: string[]
  preview?: string
  previewRole?: LiveMessage['role']
  at?: number
  running?: boolean
}
export type Outcome = 'accepted' | 'rejected' | 'uncertain'
type Actions = DshActions & {
  logout: () => void
  send: (text: string, context?: LiveContext, saveTask?: boolean, taskId?: string) => void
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
  recovery?: { note?: string; cache?: InboxCache }
  actions: Actions
  activity?: () => void
  connectDemo?: () => void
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

const tabs = ['chat', 'tasks', 'workspaces', 'mine'] as const
type Tab = (typeof tabs)[number]
type Page = Tab | Form | 'talk' | 'detail' | 'project' | 'search' | 'overview' | 'usage' | 'dsh'
type Path = { page: Page; id?: string; workspaceId?: string; origin?: string }
type Sheet = 'device' | 'history' | 'projects' | 'create' | 'choose' | 'filter' | 'more' | 'mention'
const glyphs: Record<Tab, Glyph> = { chat: 'chat', tasks: 'tasks', workspaces: 'folders', mine: 'me' }

function TabIcon({ selected, children }: { selected: boolean; children: React.ReactNode }) {
  const progress = useReveal(selected)
  return (
    <Animated.View
      style={{
        transform: [
          { scale: progress.interpolate({ inputRange: [0, 0.7, 1], outputRange: [1, 1.075, 1.025] }) },
        ],
      }}
    >
      {children}
    </Animated.View>
  )
}

function TabBar({
  page,
  zh,
  bottom,
  pending,
  chatUnread,
  workspacesUnread,
  go,
}: {
  page: Page
  zh: boolean
  bottom: number
  pending: number
  chatUnread?: boolean
  workspacesUnread?: boolean
  go: (tab: Tab) => void
}) {
  const t = useTheme()
  const names = zh ? ['会话', '任务', '工作区', '我的'] : ['Chats', 'Tasks', 'Workspaces', 'Me']
  return (
    <View
      nativeID="tabBar"
      accessibilityRole="tablist"
      style={[
        s.row,
        {
          paddingBottom: Platform.OS === 'web' ? 0 : Math.max(7, bottom),
          borderTopWidth: StyleSheet.hairlineWidth,
          borderColor: t.line,
        },
      ]}
    >
      {tabs.map((tab, i) => {
        const selected = page === tab
        const color = selected ? t.ink : t.quiet
        const dot = (tab === 'chat' && chatUnread) || (tab === 'workspaces' && workspacesUnread)
        return (
          <Tap
            key={tab}
            nativeID={tab}
            label={names[i] + (dot ? (zh ? '，有未读消息' : ', unread messages') : tab === 'tasks' && pending ? ' ' + pending : '')}
            selected={selected}
            onPress={() => go(tab)}
            style={[s.center, { flex: 1, minHeight: 58, gap: 4 }]}
          >
            <TabIcon selected={selected}>
              <Icon name={glyphs[tab]} color={color} fill={selected ? t.ink : undefined} size={23} />
              {dot && (
                <View
                  nativeID={tab + 'Unread'}
                  style={{
                    position: 'absolute', top: -3, right: -5, width: 11, height: 11, borderRadius: 6,
                    backgroundColor: t.unread, borderWidth: 1.5, borderColor: t.paper,
                  }}
                />
              )}
              {tab === 'tasks' && pending > 0 && (
                <View
                  nativeID="pendingCount"
                  style={[
                    s.center,
                    {
                      position: 'absolute',
                      right: -10,
                      top: -5,
                      minWidth: 18,
                      height: 18,
                      borderRadius: 10,
                      backgroundColor: t.accent,
                      paddingHorizontal: 4,
                      borderWidth: 1.5,
                      borderColor: t.paper,
                    },
                  ]}
                >
                  <Text style={{ fontWeight: '600', fontSize: 10, color: t.onAccent }}>{pending}</Text>
                </View>
              )}
            </TabIcon>
            <Text
              numberOfLines={1}
              adjustsFontSizeToFit
              style={{ fontSize: 11, fontWeight: selected ? '600' : '500', color }}
            >
              {names[i]}
            </Text>
          </Tap>
        )
      })}
    </View>
  )
}

// Cold starts use this shell without mounting LiveScreen. Unread markers,
// drafts and actionable targets must start from a verified desktop snapshot.
export function RecoveryHeader({
  top, zh, note, logout, cache, page = cache?.workspaces.length && !cache.rooms.length ? 'workspaces' : 'chat',
  back, inbox, tab, dense,
}: Pick<LiveProps, 'top' | 'zh'> & {
  note?: string
  cache?: InboxCache
  logout: () => void
  page?: Page
  tab?: number
  dense?: boolean
  back?: () => void
  inbox?: (spinner: React.ReactNode) => React.ReactNode
}) {
  const t = useTheme()
  const [slow, setSlow] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => setSlow(true), 3500)
    return () => clearTimeout(timer)
  }, [])
  const label = zh ? '正在恢复连接' : 'Reconnecting'
  const title = page === 'dsh' ? 'DSH'
    : page === 'project' || page === 'workspaces' ? (zh ? '工作区' : 'Workspaces')
    : page === 'detail' || page === 'tasks' ? (zh ? '任务' : 'Tasks')
    : page === 'mine' ? (zh ? '我的' : 'Me') : 'CoBot'
  const spinner = (
    <View nativeID="reconnecting" accessibilityRole="progressbar" accessibilityLabel={label}>
      <ActivityIndicator size="small" color={t.sub} />
    </View>
  )
  return (
    <View style={{ flex: 1, paddingTop: top }}>
      {inbox ? inbox(spinner) : <Header
        zh={zh}
        back={back}
        title={page === 'chat' ? <Brand>{spinner}</Brand> : (
          <View style={[s.row, { gap: 9 }]}>
            <Text style={[back ? s.label : s.title, { color: t.ink }]}>{title}</Text>
            {spinner}
          </View>
        )}
      />}
      {(slow || !!note) && (
        <View style={[s.row, { paddingHorizontal: 19, gap: 10 }]}>
          <Text accessibilityLiveRegion="polite" style={[s.sub, { color: t.sub, flex: 1 }]}>
            {note || (zh ? '连接较慢，正在重试…' : 'Connection is slow. Retrying…')}
          </Text>
          <Tap nativeID="logout" label={zh ? '断开连接' : 'Disconnect'} onPress={logout} style={s.action}>
            <Text style={{ color: t.ink, fontSize: 14 }}>{zh ? '断开连接' : 'Disconnect'}</Text>
          </Tap>
        </View>
      )}
      {cache && (page === 'chat' || page === 'workspaces') && (
        <CachedInbox {...{ cache, zh, tab, dense }} workspaces={page === 'workspaces'} />
      )}
    </View>
  )
}

function replyTimes(view: LiveView) {
  const stamps = new Map<string, number>()
  for (const m of view.messages) {
    if (m.role === 'assistant' && m.at) stamps.set(topicKey(m), m.at)
  }
  for (const room of view.rooms ?? []) {
    if (room.at && (room.previewRole === 'assistant' || (!room.previewRole && room.preview)))
      stamps.set(room.id, room.at)
  }
  return stamps
}

export function LiveScreen(props: LiveProps) {
  const { view, zh, actions, connectDemo, activity, suspended, top, bottom } = props
  const t = useTheme()
  const { width, height } = useWindowDimensions()
  const scoped = view.permissions?.cobot === false
  const writable = !scoped && view.role === 'control' && view.permissions?.sendCoBot !== false
  const [stack, setStack] = useState<Path[]>([{ page: scoped ? 'workspaces' : 'chat' }])
  const [sheet, setSheet] = useState<Sheet>()
  const [dense, setDense] = useState(false)
  const [editing, setEditing] = useState(false)
  const [loadingChat, setLoadingChat] = useState(false)
  const [focusInput, focus] = useState(0)
  const [tab, setTab] = useState(0)
  const [query, setQuery] = useState('')
  const [filter, onFilter] = useState(-1)
  const [scopeId, setScope] = useState<string>()
  const [sortUnread, sort] = useState(false)
  const [pinned, pin] = useState(new Map<string, boolean>())
  // The first approved snapshot is history. Only remember timestamps and
  // opaque change markers, scoped to this mounted phone grant.
  const replies = useMemo(() => replyTimes(view), [view.messages, view.rooms])
  const [seen, mark] = useState(() => replies)
  const [workspaceSeen, markWorkspace] = useState(
    () => new Map(view.workspaces?.map(w => [w.id, w.activity])),
  )
  const readWorkspace = useCallback((id: string, activity: string) => {
    markWorkspace(old => old.get(id) === activity ? old : new Map(old).set(id, activity))
  }, [])
  const unreadProjects = new Set(view.workspaces?.filter(w =>
    view.sessionsEnabled && w.activity && w.activity !== workspaceSeen.get(w.id)).map(w => w.id))
  const path = stack.at(-1)!
  const { page, id, workspaceId } = path
  const topics = useThreads(props)
  const rooms = useRooms(props)
  const project = view.workspaces?.find((p) => p.id === workspaceId)
  const scope = view.workspaces?.find((p) => p.id === scopeId)
  const dsh = useDsh(props, project)
  const session = dsh.current
  // Keep typing and streamed tokens independent of the size of the task board.
  const { byRoom, pending } = useMemo(() => {
    const byRoom = new Map<string, { waiting?: LiveTask; spaces: Set<string> }>()
    let pending = 0
    for (const task of view.tasks) {
      const key = task.roomId ?? 'cobot'
      let entry = byRoom.get(key)
      if (!entry) byRoom.set(key, (entry = { spaces: new Set() }))
      if (phase(task) === 0) {
        entry.waiting ??= task
        pending++
      }
      for (const id of task.workspaceIds ?? []) entry.spaces.add(id)
    }
    return { byRoom, pending }
  }, [view.tasks])
  const unread = (key: string) => (replies.get(key) ?? 0) > (seen.get(key) ?? 0)
  const latest = view.messages.filter(m => m.role === 'assistant' && unread(topicKey(m))).at(-1)
  const main = latest ?? topics.feed.at(-1) ?? view.messages.at(-1)
  const primary: LiveRoom = {
    id: 'cobot',
    type: 'direct',
    name: view.avatar?.name || 'CoBot',
    role: zh ? '主助手' : 'Main assistant',
    pinned: true,
    at: view.messages.at(-1)?.at,
    workspaceIds: topics.threads.flatMap((t) => (t.workspaceId ? [t.workspaceId] : [])),
    preview: topics.drafting ? view.draft || (zh ? '正在回复…' : 'Replying…') : main?.text,
  }
  const list = [primary, ...rooms.rooms]
    .map((r) => {
      const { waiting, spaces } = byRoom.get(r.id) ?? {}
      const draft = r.id === 'cobot' ? topics.draft : rooms.drafts.get(r.id)?.text
      return {
        ...r,
        waiting: !!waiting,
        workspaceIds: [...new Set([...(r.workspaceIds ?? []), ...(spaces ?? [])])],
        pinned: pinned.get(r.id) ?? r.pinned,
        unread: r.id === 'cobot' ? !!latest : unread(r.id),
        preview: draft ? (zh ? '［草稿］' : '[Draft] ') + draft : waiting?.summary || r.preview,
      }
    })
    .sort(
      (a, b) =>
        Number(!!b.pinned) - Number(!!a.pinned) ||
        (sortUnread ? Number(b.unread) - Number(a.unread) : 0) ||
        (b.at ?? 0) - (a.at ?? 0),
    )
  const bots = list.filter((r) => r.type === 'direct')
  const room = list.find((r) => r.id === id)
  const detail = view.tasks.find((task) => task.id === id)
  const inBoard = page === 'tasks' || page === 'detail'
  const hasNav = !scoped && stack.length === 1
  const creating = page === 'newTask' || page === 'newGroup' || page === 'newBot'
  const close = () => setSheet(undefined)
  function show(layer?: Sheet) {
    setEditing(false)
    Keyboard.dismiss()
    setSheet(layer)
  }
  function go(page: Page, id?: string, workspaceId?: string) {
    show()
    setStack((old) => [...old, { page, id, workspaceId }])
  }
  function home(page: Tab) {
    show()
    setQuery('')
    onFilter(-1)
    setStack([{ page }])
  }
  function back() {
    if (sheet) {
      close()
      return
    }
    if (page === 'dsh') dsh.select(undefined)
    if (page === 'search') setQuery('')
    show()
    setStack((old) => (old.length > 1 ? old.slice(0, -1) : old))
  }
  function open(id: string, origin?: string) {
    show()
    setStack((old) => {
      const index = old.findIndex((p) => p.page === 'talk' && p.id === id)
      const previous = index < 0 ? old : old.slice(0, index)
      return [...previous, { page: 'talk', id, origin }]
    })
  }
  function board() {
    onFilter(-1)
    go('tasks')
  }
  const onTask = (task: LiveTask) => go('detail', task.id)
  const onProject = (workspace: LiveWorkspace) => go('project', undefined, workspace.id)
  function onFollow(task: LiveTask, prompt?: string) {
    if (!writable) return
    const text =
      prompt ??
      (zh ? '请说说「' + task.title + '」的最新进展。' : 'What’s the latest on “' + task.title + '”?')
    if (task.roomId) {
      if (!rooms.writable) return
      rooms.reply(task, prompt)
    } else {
      const linked = view.workspaces?.filter((p) => task.workspaceIds?.includes(p.id)) ?? []
      topics.choose(
        linked.find((p) => p.id === topics.workspace?.id) ?? (linked.length === 1 ? linked[0] : undefined),
        undefined,
        canQuote(task) ? prompt : text,
        canQuote(task) ? task : undefined,
      )
    }
    open(task.roomId ?? 'cobot')
  }
  const start = (p?: LiveWorkspace) => {
    if (writable) topics.create(p?.id)
    else topics.choose(p)
    open('cobot')
  }
  const choose = (thread: Partial<LiveContext>) => {
    topics.choose(
      view.workspaces?.find((p) => p.id === thread.workspaceId),
      thread,
    )
    open('cobot')
  }
  const showDevice = () => show('device')
  const onCreate = writable
    ? () =>
        go(
          'newTask',
          room?.id,
          project?.id ??
            (room?.id === 'cobot'
              ? topics.workspace?.id
              : room
                ? rooms.rooms.find((r) => r.id === room.id)?.workspaceIds?.[0]
                : scope?.id),
        )
    : undefined
  const shared = {
    view,
    zh,
    dense,
    list,
    open: (id: string) => {
      if (id === 'cobot' && latest) choose(latest)
      else open(id)
    },
    onTask,
    onProject,
    back,
    search: () => go('search'),
    create: onCreate,
  }
  const chat = { zh, editing, setEditing, showDevice, activity, compact: width < 364, short: height < 525 }
  const chatSettings = {
    ...chat,
    focusInput,
    showMore: () => show('more'),
    onTask,
    directory: view,
    busy: props.busy,
  }
  const globalName = zh ? '全局对话' : 'All projects'
  const label = topics.workspace?.name ?? globalName
  const title = zh
    ? {
        projects: '切换工作区',
        create: '新建',
        mention: '点名成员',
        history: '最近话题',
        choose: '选择助手',
        filter: '会话筛选',
        more: '更多功能',
        device: '设备连接',
      }
    : {
        projects: 'Switch workspace',
        create: 'Create',
        mention: 'Mention member',
        history: 'Recent topics',
        choose: 'Choose assistant',
        filter: 'Filter chats',
        more: 'More actions',
        device: 'Connection',
      }
  const reading = page === 'talk' && !suspended && !sheet && room
    ? room.id === 'cobot' ? topicKey(topics.thread) : room.id
    : undefined
  const stamp = reading && replies.get(reading)
  useEffect(() => {
    if (reading && stamp) mark(old => (old.get(reading) ?? 0) >= stamp ? old : new Map(old).set(reading, stamp))
  }, [reading, stamp])
  useEffect(() => {
    if (suspended || (!sheet && stack.length === 1)) return
    const leave = () => {
      back()
      return true
    }
    const escape = (e: KeyboardEvent) => {
      if (e.key === 'Escape') leave()
    }
    const sub =
      Platform.OS === 'android' ? BackHandler.addEventListener('hardwareBackPress', leave) : undefined
    if (typeof document !== 'undefined') document.addEventListener('keydown', escape)
    return () => {
      sub?.remove()
      if (typeof document !== 'undefined') document.removeEventListener('keydown', escape)
    }
  }, [sheet, stack, suspended])

  function inbox(reconnecting?: React.ReactNode) {
    return (
      <Inbox
        {...shared}
        {...{ tab, setTab, scope, reconnecting }}
        filter={() => show('filter')}
        clear={() => setScope(undefined)}
        create={writable ? () => show('create') : undefined}
      />
    )
  }
  if (suspended) {
    if (!props.recovery) return null
    return (
      <View style={{ flex: 1, backgroundColor: t.paper }}>
        <RecoveryHeader
          {...{ page, zh, top, tab, dense }}
          logout={actions.logout}
          note={props.recovery.note}
          cache={page === 'chat' && scopeId ? undefined : props.recovery.cache}
          inbox={page === 'chat' ? inbox : undefined}
          back={stack.length > 1 ? back : undefined}
        />
        {hasNav && <TabBar {...{ page, zh, bottom }} pending={0} go={home} />}
      </View>
    )
  }
  function openSession(workspace: LiveWorkspace, row: DshSession) {
    dsh.select({ ...row, workspaceId: workspace.id })
    go('dsh', row.id, workspace.id)
  }
  const sessions = dsh.enabled ? actions.sessions : undefined
  const tree = page === 'workspaces' || (page === 'dsh' && stack.at(-2)?.page === 'workspaces')
  function content() {
    if (page === 'chat') return inbox()
    if (page === 'search') return <Search {...shared} {...{ query, setQuery }} />
    if (page === 'mine' || page === 'usage')
      return (
        <LiveProfile
          {...props}
          {...{ dense, setDense, showDevice }}
          usage={page === 'usage'}
          showUsage={(next) => (next ? go('usage') : back())}
          onFilter={(n) => {
            home('tasks')
            onFilter(n)
          }}
        />
      )
    if (inBoard && (page === 'tasks' || detail))
      return (
        <LiveTasks
          {...props}
          {...{ filter, detail, onTask, onProject, onFollow, onCreate, onFilter, back }}
          nested={stack.length > 1}
          onSource={(task) => {
            if (scoped) return
            if (!task.roomId && task.workspaceIds?.length === 1) {
              const workspace = view.workspaces?.find((w) => w.id === task.workspaceIds?.[0])
              if (workspace) topics.choose(workspace)
            }
            open(task.roomId ?? 'cobot', task.id)
          }}
        />
      )
    if (page === 'project' && project)
      return (
        <Workspaces
          key={project?.id ?? 'index'}
          {...shared}
          {...{ start }}
          workspace={project}
          open={(id) => {
            if (project && id === 'cobot') topics.choose(project)
            open(id)
          }}
          sessions={sessions}
          unread={unreadProjects}
          onRead={readWorkspace}
          device={showDevice}
          openSession={openSession}
        />
      )
    if (page === 'dsh' && project && session)
      return (
        <>
          <Header
            {...{ back, zh }}
            backId="dshBack"
            title={
              <View style={[s.row, { gap: 8 }]}>
                <Text style={[s.label, { flexShrink: 1, color: t.ink }]} numberOfLines={1}>{session.title || 'DSH'}</Text>
                {loadingChat && <ActivityIndicator size="small" color={t.sub} />}
              </View>
            }
            tools={<Tool icon="laptop" label={title.device} press={showDevice} />}
          />
          <DshChat
            key={session.id}
            onLoading={setLoadingChat}
            {...chat}
            {...{ view, actions, dsh }}
            target={session}
            workspace={project}
          />
        </>
      )
    if (page === 'overview' && room)
      return (
        <Overview
          {...shared}
          {...{ room, board, choose }}
          threads={topics.threads}
          device={showDevice}
          pin={() => pin((old) => new Map(old).set(room.id, !room.pinned))}
        />
      )
    if (page === 'talk' && room) {
      const main = room.id === 'cobot'
      const origin = view.tasks.find((t) => t.id === path.origin && (t.roomId ?? 'cobot') === room.id)
      const overview = () => go('overview', room.id)
      const name = room.members
        ? zh
          ? room.members.length + ' 位成员'
          : room.members.length + ' members'
        : room.role
      const tools = (
        <>
          {main && (
            <Tool icon="tasks" nativeID="tasks" press={board} label={zh ? '任务中心' : 'Task center'} />
          )}
          <Tool icon="panel" nativeID="overview" press={overview} label={zh ? '会话概览' : 'Chat overview'} />
        </>
      )
      return (
        <>
          <Header
            {...{ zh, back, tools }}
            title={
              <View style={[s.row, { gap: 8 }]}>
                <Tap
                  label={title.device}
                  nativeID="device"
                  onPress={showDevice}
                  style={[s.center, { minHeight: 44 }]}
                >
                  <Portrait {...{ view }} roomId={room.id} size={34} />
                </Tap>
                <Tap
                  nativeID={main ? 'switchWorkspace' : undefined}
                  label={main ? label : room.name}
                  onPress={main ? () => show('projects') : overview}
                  style={{ flex: 1, minHeight: 44, justifyContent: 'center' }}
                >
                    <View style={[s.row, { gap: 7 }]}>
                      <Text numberOfLines={1} style={[s.label, { color: t.ink, flexShrink: 1 }]}>
                        {room.name}
                      </Text>
                      {!main && loadingChat && <ActivityIndicator size="small" color={t.sub} />}
                    </View>
                  <View style={[s.row, { gap: 3 }]}>
                    <Text numberOfLines={1} style={{ fontSize: 12, color: t.sub, flexShrink: 1 }}>
                      {main ? label : name || 'Bot'}
                    </Text>
                    {main && <Icon name="down" color={t.sub} size={13} />}
                  </View>
                </Tap>
              </View>
            }
          />
          {origin && (
            <View style={[s.row, { backgroundColor: t.dim, paddingLeft: 17, paddingRight: 5, gap: 7 }]}>
              <Tap
                nativeID="sourceTask"
                label={origin.title}
                onPress={() => onTask(origin)}
                style={[s.row, { flex: 1, minHeight: 47, gap: 7 }]}
              >
                <Icon name="tasks" size={16} color={t.ink} />
                <Text numberOfLines={1} style={[s.sub, { color: t.ink, flex: 1 }]}>
                  {origin.title}
                </Text>
              </Tap>
              {writable && !origin.archived && (main || (rooms.writable && origin.canReference !== false)) && (
                <Tap
                  label={zh ? '回复' : 'Reply'}
                  onPress={() => {
                    if (main) onFollow(origin)
                    else {
                      rooms.reply(origin)
                      open(room.id)
                    }
                    focus((n) => n + 1)
                  }}
                  style={[s.center, { minHeight: 44, minWidth: 44 }]}
                >
                  <Text style={[s.sub, { fontWeight: '600', color: t.ink }]}>{zh ? '回复' : 'Reply'}</Text>
                </Tap>
              )}
              <Tool label={zh ? '关闭' : 'Close'} icon="x" press={() => open(room.id)} />
            </View>
          )}
          {main ? (
            <LiveChat
              key={topicKey(topics.thread)}
              {...chatSettings}
              {...{ view, actions, topics }}
              referenceId={topics.referenceId}
              replyTo={writable ? topics.quote : undefined}
              removeRef={() => topics.quote()}
              lookup={props.lookup}
            />
          ) : (
            <RoomChat
              key={room.id}
              onLoading={setLoadingChat}
              {...chatSettings}
              {...{ room, rooms }}
              live={props}
              mention={room.members ? () => show('mention') : undefined}
            />
          )}
        </>
      )
    }
    if (writable && creating) {
      return (
        <LiveCreate
          {...props}
          form={page}
          initialWorkspace={workspaceId}
          source={room}
          {...{ bots, back }}
          complete={(id) => {
            home('chat')
            setTab(0)
            setScope(undefined)
            if (id) open(id)
          }}
          assign={async (text, id, save, workspace) => {
            if (id === 'cobot') topics.assign(text, workspace, save || undefined)
            else {
              const result = await rooms.send(id, text, undefined, true)
              if (!result || result === 'rejected') return false
            }
            back()
            if (save) board()
            else open(id)
            return true
          }}
        />
      )
    }
    return <Header {...{ back, zh }} title={zh ? '内容暂不可用' : 'Unavailable'} />
  }
  function panel() {
    switch (sheet) {
      case 'device':
        return <Device {...props} close={close} />
      case 'create':
        return (
          <>
            <Row
              label={zh ? '新对话' : 'New chat'}
              icon="pen"
              nativeID="newChat"
              press={() => show('choose')}
            />
            {onCreate && (
              <Row label={zh ? '新建任务' : 'New task'} icon="tasks" nativeID="newTask" press={onCreate} />
            )}
            {rooms.writable && actions.createBot && (
              <Row
                label={zh ? '新建 Bot' : 'New bot'}
                icon="bot"
                nativeID="newBot"
                press={() => go('newBot')}
              />
            )}
            {rooms.writable && actions.createGroup && bots.length >= 2 && (
              <Row
                label={zh ? '发起群聊' : 'New group'}
                icon="group"
                nativeID="newGroup"
                press={() => go('newGroup')}
              />
            )}
          </>
        )
      case 'filter':
        return (
          <>
            <Section>{zh ? '排序' : 'Sort'}</Section>
            <Row
              label={zh ? '最近更新' : 'Recent'}
              selected={!sortUnread}
              press={() => {
                sort(false)
                close()
              }}
            />
            <Row
              label={zh ? '未读优先' : 'Unread first'}
              selected={sortUnread}
              press={() => {
                sort(true)
                close()
              }}
            />
            {!!view.workspaces?.length && (
              <>
                <Section>{zh ? '工作区' : 'Workspace'}</Section>
                <Row
                  label={zh ? '全部工作区' : 'All workspaces'}
                  selected={!scope}
                  press={() => {
                    setScope(undefined)
                    close()
                  }}
                />
                {view.workspaces.map((w) => (
                  <Row
                    key={w.id}
                    label={w.name}
                    selected={scope === w}
                    press={() => {
                      setScope(w.id)
                      close()
                    }}
                  />
                ))}
              </>
            )}
            <Row
              label={zh ? '全部标为已读' : 'Mark all read'}
              icon="done"
              press={() => {
                mark(replies)
                close()
              }}
            />
          </>
        )
      case 'history':
        return (
          <>
            {writable && (
              <Row
                nativeID="newThread"
                label={zh ? '新话题' : 'New topic'}
                icon="pen"
                press={() => start(topics.workspace)}
              />
            )}
            {topics.threads.map((thread) => (
              <Row
                key={topicKey(thread)}
                label={thread.title}
                icon="chat"
                selected={topicKey(thread) === topicKey(topics.thread)}
                press={() => choose(thread)}
              />
            ))}
            <Text style={[s.sub, { color: t.sub }]}>
              {zh ? '话题共用当前 CoBot 会话的上下文。' : 'Topics share the current CoBot context.'}
            </Text>
          </>
        )
      case 'projects':
        return (
          <>
            <Row
              nativeID="workspace-global"
              label={globalName}
              selected={!topics.workspace}
              press={() => {
                topics.choose()
                close()
              }}
            />
            {view.workspaces?.map((w, i) => (
              <Row
                key={w.id}
                nativeID={'workspace-' + i}
                label={w.name}
                icon="folders"
                selected={topics.workspace === w}
                press={() => {
                  topics.choose(w)
                  close()
                }}
              />
            ))}
            <Row nativeID="threads" icon="chat" label={title.history} press={() => show('history')} />
          </>
        )
      case 'choose':
      case 'mention':
        return bots
          .filter((b) => sheet === 'choose' || room?.members?.includes(b.id))
          .map((bot) => (
            <Row
              key={bot.id}
              label={bot.name}
              sub={bot.role}
              icon={<Portrait view={view} roomId={bot.id} size={34} />}
              press={() => {
                if (sheet === 'choose') {
                  if (bot.id === 'cobot') start(scope)
                  else open(bot.id)
                } else if (room) {
                  rooms.update(room.id, (d) => ({
                    ...d,
                    text: d.text.replace(/@$/, '') + '@' + bot.name + ' ',
                  }))
                  close()
                  focus((n) => n + 1)
                }
              }}
            />
          ))
      case 'more':
        return (
          <>
            {onCreate && <Row icon="tasks" label={zh ? '新建任务' : 'New task'} press={onCreate} />}
            <Row
              icon="sparkle"
              nativeID="dailyReport"
              label={zh ? '生成日报草稿' : 'Draft daily report'}
              press={() => {
                const prompt = zh
                  ? '请整理今天的工作日报，列出已完成的任务、待处理的问题和下一步安排。'
                  : 'Summarize today’s progress, outstanding questions and next steps.'
                const append = (text: string) => [text, prompt].filter(Boolean).join('\n').slice(0, 4000)
                if (room && room.id !== 'cobot')
                  rooms.update(room.id, (d) => ({ ...d, text: append(d.text) }))
                else topics.edit(append(topics.draft))
                close()
                focus((n) => n + 1)
              }}
            />
            {room?.id === 'cobot' && (
              <Row icon="chat" nativeID="threads" label={title.history} press={() => show('history')} />
            )}
            {room?.members && <Row icon="group" label={title.mention} press={() => show('mention')} />}
            <Row icon="laptop" label={title.device} press={showDevice} />
          </>
        )
    }
  }
  return (
    <Motion>
      <View
        nativeID="session"
        style={{ flex: 1, backgroundColor: t.paper, paddingTop: top }}
        onTouchStart={activity}
      >
        {connectDemo && (
          <Tap
            label="连接自建中继"
            onPress={connectDemo}
            style={[s.between, { paddingHorizontal: 18, minHeight: 44 }]}
          >
            <Text style={[s.sub, { color: t.sub }]}>示例数据</Text>
            <Text style={{ fontSize: 14, color: t.ink, fontWeight: '600' }}>连接自建中继 ›</Text>
          </Tap>
        )}
        <View
          style={{
            flex: 1,
            paddingBottom:
              !hasNav && !editing && (page === 'dsh' || page === 'talk' || page === 'project') ? bottom : 0,
          }}
          aria-hidden={!!sheet}
          pointerEvents={sheet ? 'none' : 'auto'}
        >
          <Scene
            route={[page, id, workspaceId].join('/')}
            depth={stack.length}
            swipeBack={stack.length > 1 && !sheet && !creating ? back : undefined}
          >
            {/* Preserve expanded folders and scroll while a session is open.
                A suspended device still unmounts the entire tree above. */}
            {tree && (
              <View style={{ flex: 1, display: page === 'workspaces' ? 'flex' : 'none' }}>
                <Workspaces
                  {...shared}
                  {...{ start, sessions, openSession }}
                  device={showDevice}
                  initialWorkspaceId={project?.id}
                  unread={unreadProjects}
                  onRead={page === 'workspaces' ? readWorkspace : undefined}
                />
              </View>
            )}
            {page !== 'workspaces' && content()}
          </Scene>
          {(!!props.notice || props.lookup) && <Feedback {...props} />}
          {hasNav && (
            <TabBar {...{ page, zh, bottom, pending }} go={home}
              chatUnread={list.some(r => r.unread)} workspacesUnread={unreadProjects.size > 0} />
          )}
        </View>
        {sheet && (
          <LiveSheet key={sheet} title={title[sheet]} {...{ close, zh, top, bottom }}>
            {panel()}
          </LiveSheet>
        )}
      </View>
    </Motion>
  )
}
