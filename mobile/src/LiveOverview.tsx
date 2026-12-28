import React, { useEffect, useState } from 'react'
import { ScrollView, StyleSheet, Text, TextInput, View } from 'react-native'
import { Scene } from './motion'
import { reserveTouch } from './swipe-back'
import { Avatar, BotFace, Icon, InkDot, Portrait, type Glyph } from './art'
import type { InboxCache } from './inbox-cache'
import { DshLoading, sessionLabels, useSessionList, type DshActions, type DshSession } from './DshSessions'
import type { LiveRoom, LiveView, Thread } from './LiveScreen'
import { Header, Row, Section, Tabs, Tool } from './LiveSheet'
import { phase, phaseNames } from './task-state'
import { Tap, styles as s, useTheme } from './ui'

export type { LiveStats } from './LiveUsage'
export type LiveWorkspace = { id: string; name: string; activity?: string }
export type LiveTask = {
  id: string
  title: string
  status: string
  cancellable?: boolean
  workspaceIds?: string[]
  workspaceStatuses?: Record<string, string>
  summary?: string
  updatedAt?: number
  roomId?: string
  phase?: string
  stage?: string
  archived?: boolean
  canReference?: boolean
}

export type Conversation = LiveRoom & { unread?: boolean; waiting?: boolean }
type Shared = {
  view: LiveView
  zh: boolean
  dense: boolean
  list: Conversation[]
  open: (id: string) => void
  onTask: (t: LiveTask) => void
  onProject: (p: LiveWorkspace) => void
  back: () => void
  search: () => void
  create?: () => void
}
function time(at: number | undefined, zh: boolean) {
  if (!at) return ''
  const date = new Date(at)
  if (!Number.isFinite(date.getTime())) return ''
  return date.toLocaleString(
    zh ? 'zh-CN' : 'en-US',
    date.toDateString() === new Date().toDateString()
      ? { hour: '2-digit', minute: '2-digit', hour12: false }
      : { month: 'numeric', day: 'numeric' },
  )
}

export function Empty({ title, icon = 'chat', hint }: { title: string; icon?: Glyph; hint?: string }) {
  const t = useTheme()
  return (
    <View style={[s.center, { padding: 26, gap: 9 }]}>
      <Icon name={icon} size={27} color={t.quiet} />
      <Text style={{ fontSize: 15, color: t.ink, textAlign: 'center' }}>{title}</Text>
      {!!hint && <Text style={[s.sub, { textAlign: 'center', color: t.sub }]}>{hint}</Text>}
    </View>
  )
}

function ChatRows({ view, zh, list, open, dense }: Pick<Shared, 'view' | 'zh' | 'list' | 'open' | 'dense'>) {
  const t = useTheme()
  return (
    <>
      {list.map((room) => {
        const { id, name, preview, at, waiting } = room
        const stamp = time(at, zh)
        return (
          <Tap
            key={id}
            nativeID={id === 'cobot' ? 'primaryChat' : 'room-' + view.rooms?.findIndex((r) => r.id === id)}
            label={name}
            onPress={() => open(id)}
            style={[s.row, { gap: 13 }]}
          >
            <Portrait view={view} roomId={id} size={dense ? 39 : 46} />
            <View
              style={{
                flex: 1,
                justifyContent: 'center',
                gap: dense ? 3 : 6,
                minHeight: dense ? 62 : 74,
                borderBottomWidth: StyleSheet.hairlineWidth,
                borderColor: t.line,
              }}
            >
              <View style={[s.row, { gap: 6 }]}>
                <Text numberOfLines={1} style={[s.label, { color: t.ink, flexShrink: 1 }]}>
                  {name}
                </Text>
                {room.pinned && <Icon name="pin" size={13} color={t.ink} fill={t.ink} />}
                {room.members && <Icon name="group" size={15} color={t.sub} />}
                {waiting && (
                  <Text
                    style={{
                      color: t.ink,
                      backgroundColor: t.soft,
                      fontSize: 11,
                      borderRadius: 5,
                      paddingHorizontal: 5,
                      lineHeight: 18,
                    }}
                  >
                    {zh ? '等你回复' : 'Waiting'}
                  </Text>
                )}
                <View style={{ flex: 1 }} />
                {!!stamp && <Text style={{ fontSize: 12, color: t.quiet }}>{stamp}</Text>}
              </View>
              <View style={[s.row, { gap: 8 }]}>
                <Text numberOfLines={1} style={{ fontSize: 13.5, lineHeight: 20, flex: 1, color: t.sub }}>
                  {preview?.replace(/\s+/g, ' ') || room.role || (zh ? '开始新对话' : 'Start a chat')}
                </Text>
                {room.unread && (
                  <View
                    accessibilityLabel={zh ? '未读' : 'Unread'}
                    style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: t.unread }}
                  />
                )}
              </View>
            </View>
          </Tap>
        )
      })}
    </>
  )
}

export function Brand({ children }: { children?: React.ReactNode }) {
  const t = useTheme()
  return (
    <View style={[s.row, { gap: 8 }]}>
      <InkDot size={34} color={t.ink} background={t.paper} />
      <Text accessibilityRole="header" style={{ fontWeight: '700', fontSize: 26, letterSpacing: -1, color: t.ink }}>
        CoBot
      </Text>
      {children}
    </View>
  )
}

// The recovery screen has no live handles. Render a separate directory, never
// ChatRows, so cached names cannot become conversation or workspace targets.
export function CachedInbox({ cache, workspaces, zh, tab = 0, dense }: {
  cache: InboxCache
  workspaces: boolean
  zh: boolean
  tab?: number
  dense?: boolean
}) {
  const t = useTheme()
  const [expired, expire] = useState<number>()
  const { expiresAt } = cache
  useEffect(() => {
    const timer = setTimeout(() => expire(expiresAt), Math.max(0, expiresAt - Date.now()))
    return () => clearTimeout(timer)
  }, [expiresAt])
  if (expired === expiresAt || !(expiresAt > Date.now())) return null
  const rows = cache.rooms.filter(room =>
    tab === 0 || (tab === 2 && room.type === 'group') || (tab === 3 && room.type !== 'group'))
  if (!(workspaces ? cache.workspaces.length : rows.length)) return null
  const size = dense ? 39 : 46
  const labels = zh
    ? { main: '主助手', direct: 'Bot', group: '群聊' }
    : { main: 'Main assistant', direct: 'Bot', group: 'Group' }
  return (
    <ScrollView nativeID="cachedInbox" style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: 19 }}>
      <Text style={[s.sub, { color: t.sub, paddingVertical: 10 }]}>
        {zh ? '上次同步 ' : 'Last synced '}{time(cache.savedAt, zh)}{zh ? ' · 正在更新…' : ' · Updating…'}
      </Text>
      {workspaces ? cache.workspaces.map((name, i) => (
        <View key={i} style={[s.row, { minHeight: 60, gap: 10, borderBottomColor: t.line, borderBottomWidth: StyleSheet.hairlineWidth }]}>
          <Icon name="folders" size={21} color={t.sub} />
          <Text numberOfLines={2} style={[s.label, { flex: 1, color: t.ink }]}>{name}</Text>
        </View>
      )) : rows.map((room, i) => (
        <View key={i} style={[s.row, { gap: 13 }]}>
          {room.type === 'main' ? <Avatar size={size} dark={t.dark} />
            : room.type === 'direct' ? <BotFace size={size} avatar={room.avatar} />
            : <View style={[s.center, { width: size, height: size, borderRadius: size * 0.32, backgroundColor: t.dim }]}>
                <Icon name="group" size={size * 0.56} color={t.sub} />
              </View>}
          <View style={{ flex: 1, minHeight: dense ? 62 : 74, justifyContent: 'center', gap: dense ? 3 : 6,
            borderBottomWidth: StyleSheet.hairlineWidth, borderColor: t.line }}>
            <View style={[s.row, { gap: 6 }]}>
              <Text numberOfLines={1} style={[s.label, { flexShrink: 1, color: t.ink }]}>{room.name}</Text>
              {room.pinned && <Icon name="pin" size={13} color={t.sub} fill={t.sub} />}
              <View style={{ flex: 1 }} />
              {!!room.at && <Text style={{ color: t.quiet, fontSize: 12 }}>{time(room.at, zh)}</Text>}
            </View>
            <Text style={[s.sub, { color: t.sub }]}>{labels[room.type]}</Text>
          </View>
        </View>
      ))}
    </ScrollView>
  )
}

export function Inbox(
  props: Shared & {
    tab: number
    setTab: (n: number) => void
    filter: () => void
    scope?: LiveWorkspace
    clear: () => void
    reconnecting?: React.ReactNode
  },
) {
  const { zh, create, search, tab, setTab, scope, filter, clear, reconnecting } = props
  const t = useTheme()
  const rows = props.list.filter(
    (r) =>
      (!scope || r.workspaceIds?.includes(scope.id)) &&
      [true, r.unread, r.type === 'group', r.type === 'direct'][tab],
  )
  return (
    <>
      <Header
        zh={zh}
        title={<Brand>{reconnecting}</Brand>}
        tools={!reconnecting && (
          <View style={s.row}>
            <Tool nativeID="search" icon="search" label={zh ? '搜索' : 'Search'} press={search} />
            {create && (
              <Tool nativeID="create" icon="plus" solid label={zh ? '新建' : 'Create'} press={create} />
            )}
          </View>
        )}
      />
      <Tabs
        labels={(zh ? ['全部', '未读', '群聊', 'Bot'] : ['All', 'Unread', 'Groups', 'Bots']).slice(
          0,
          props.view.permissions?.crew ? 4 : 2,
        )}
        value={tab}
        change={setTab}
        tools={!reconnecting && (
          <Tool icon="filter" label={zh ? '会话筛选' : 'Filter chats'} nativeID="filter" press={filter} />
        )}
      />
      {!reconnecting && <Scene route={tab}>
        <ScrollView contentContainerStyle={{ paddingHorizontal: 19 }}>
          {scope && (
            <Tap
              label={scope.name}
              onPress={clear}
              style={[s.row, { alignSelf: 'flex-start', minHeight: 44, gap: 6 }]}
            >
              <Text numberOfLines={1} style={[s.sub, { color: t.ink, flexShrink: 1 }]}>
                {scope.name}
              </Text>
              <Icon name="x" size={14} color={t.sub} />
            </Tap>
          )}
          {rows.length ? (
            <ChatRows {...props} list={rows} />
          ) : (
            <Empty
              title={
                tab === 1 ? (zh ? '没有未读消息' : 'No unread chats') : zh ? '暂无相关会话' : 'No matches'
              }
            />
          )}
        </ScrollView>
      </Scene>}
    </>
  )
}

function TaskRows({ items, zh, onTask }: { items: LiveTask[]; zh: boolean; onTask: Shared['onTask'] }) {
  const labels = phaseNames(zh)
  const icons: Glyph[] = ['attention', 'running', 'clock', 'done', 'folders']
  return (
    <>
      {items.map((item) => (
        <Row
          key={item.id}
          press={() => onTask(item)}
          icon={icons[phase(item)]}
          label={item.title}
          sub={labels[phase(item)]}
        />
      ))}
    </>
  )
}

export function Search(props: Shared & { query: string; setQuery: (text: string) => void }) {
  const { view, zh, back, onProject, query, setQuery } = props
  const t = useTheme()
  const q = query.trim().toLowerCase()
  const hit = (...values: (string | undefined)[]) => values.some((v) => v?.toLowerCase().includes(q))
  const chats = q
    ? props.list.filter(
        (r) => hit(r.name, r.preview, r.role) || (r.id === 'cobot' && view.messages.some((m) => hit(m.text))),
      )
    : []
  const tasks = q
    ? view.tasks.filter((t) =>
        hit(
          t.title,
          t.summary,
          props.list.find((r) => r.id === (t.roomId || 'cobot'))?.name,
          ...(view.workspaces ?? []).filter((p) => t.workspaceIds?.includes(p.id)).map((p) => p.name),
        ),
      )
    : []
  const projects = view.workspaces?.filter((p) => hit(p.name)) ?? []
  const cancel = zh ? '取消' : 'Cancel'
  return (
    <>
      <View style={[s.row, { paddingLeft: 17, paddingRight: 11, minHeight: 60, gap: 8 }]}>
        <View
          style={[
            s.row,
            { backgroundColor: t.dim, paddingHorizontal: 12, borderRadius: 14, flex: 1, gap: 7 },
          ]}
        >
          <Icon name="search" color={t.quiet} size={19} />
          <TextInput
            nativeID="query"
            autoFocus
            autoCorrect={false}
            value={query}
            onChangeText={setQuery}
            placeholder={zh ? '搜索会话、任务或工作区' : 'Search chats, tasks and projects'}
            accessibilityLabel={zh ? '搜索关键词' : 'Search'}
            placeholderTextColor={t.quiet}
            onTouchStart={reserveTouch}
            style={{ flex: 1, minHeight: 42, fontSize: 16, color: t.ink }}
          />
        </View>
        <Tap label={cancel} onPress={back} style={[s.center, { minHeight: 44, minWidth: 44 }]}>
          <Text style={{ color: t.ink }}>{cancel}</Text>
        </Tap>
      </View>
      <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingHorizontal: 19 }}>
        {!!chats.length && (
          <>
            <Section>{zh ? '会话' : 'Chats'}</Section>
            <ChatRows {...props} list={chats} />
          </>
        )}
        {!!tasks.length && (
          <>
            <Section>{zh ? '任务' : 'Tasks'}</Section>
            <TaskRows {...props} items={tasks} />
          </>
        )}
        {!!projects.length && (
          <Section>{q ? (zh ? '工作区' : 'Workspaces') : zh ? '快速查找' : 'Quick access'}</Section>
        )}
        {projects.map((p) => (
          <Row key={p.id} icon="folders" label={p.name} press={() => onProject(p)} />
        ))}
        {!!q && !chats.length && !tasks.length && !projects.length && (
          <Empty icon="search" title={zh ? '没有找到相关内容' : 'No results'} />
        )}
      </ScrollView>
    </>
  )
}

type OpenSession = (workspace: LiveWorkspace, session: DshSession) => void

function Sessions({
  workspace,
  sessions,
  openSession,
  extended,
  zh,
  index,
  onRead,
}: {
  workspace: LiveWorkspace
  sessions: NonNullable<DshActions['sessions']>
  openSession: OpenSession
  extended: boolean
  zh: boolean
  index?: number
  onRead?: (id: string, activity: string) => void
}) {
  const t = useTheme()
  const { value, error, loading, refresh, more: nextPage } = useSessionList(workspace.id, sessions)
  const inline = index !== undefined
  const [limit, setLimit] = useState(6)
  const [showArchived, setShowArchived] = useState(false)
  const all = (value?.sessions ?? []).filter(row => extended || row.source !== 'cobot')
  const archived = all.filter(row => row.archived).length
  const list = showArchived ? all : all.filter(row => !row.archived)
  useEffect(() => {
    if (value && workspace.activity) onRead?.(workspace.id, workspace.activity)
  }, [value, workspace.id, workspace.activity, onRead])
  const rows = inline ? list.slice(0, limit) : list
  const more = zh ? '显示更多会话' : 'Show more sessions'
  const archive = showArchived ? (zh ? '隐藏已归档' : 'Hide archived') : (zh ? '显示已归档' : 'Show archived')
  return (
    <View
      nativeID={index ? 'dshSessions-' + index : 'dshSessions'}
      style={inline && { marginLeft: 9, marginBottom: 10, paddingLeft: 16, borderLeftWidth: 1, borderColor: t.line }}
    >
      {!value ? (
        <DshLoading {...{ error, refresh, zh }} />
      ) : (
        <>
          {(!inline || archived > 0) && (
            <View style={[s.row, { gap: 8 }]}>
              <View style={{ flex: 1 }}>
                {!inline && (
                  <Section>
                    {zh ? '电脑上的会话' : 'Desktop sessions'} · {list.length}{value.next ? '+' : ''}
                  </Section>
                )}
              </View>
              {archived > 0 && (
                <Tap label={archive} expanded={showArchived}
                  onPress={() => {
                    setShowArchived(!showArchived)
                    if (!showArchived) setLimit(Math.max(limit, all.length))
                  }}
                  style={[s.row, { minHeight: 44, gap: 5 }]}
                >
                  <Icon name="filter" size={15} color={t.sub} />
                  <Text style={[s.sub, { color: t.sub }]}>{archive} · {archived}</Text>
                </Tap>
              )}
              {!inline && <Tool label={zh ? '刷新' : 'Refresh'} icon="running" press={refresh} />}
            </View>
          )}
          {rows.map((row, i) => {
            const name = row.title || (zh ? '无标题会话' : 'Untitled session')
            const stamp = row.running ? (zh ? '进行中' : 'Running') : time(row.at, zh)
            const labels = sessionLabels(row, zh)
            return (
              <Tap
                key={row.id}
                nativeID={'dshSession-' + (index ? index + '-' : '') + i}
                label={labels ? name + ' · ' + labels : name}
                onPress={() => openSession(workspace, row)}
                style={[s.row, { minHeight: inline ? 46 : 54, gap: 9, paddingVertical: 7 }]}
              >
                <Icon name={row.running ? 'running' : 'chat'} size={17} color={row.running ? t.positive : t.quiet} />
                <View style={{ flex: 1, gap: 3 }}>
                  <Text numberOfLines={2} style={{ fontSize: 15, lineHeight: 21, color: t.ink }}>{name}</Text>
                  {!!labels && <Text style={{ fontSize: 12, lineHeight: 17, color: t.sub }}>{labels}</Text>}
                </View>
                {!!stamp && <Text style={{ fontSize: 12, color: row.running ? t.positive : t.quiet }}>{stamp}</Text>}
              </Tap>
            )
          })}
          {loading ? (
            <DshLoading {...{ error, refresh, zh }} />
          ) : (list.length > rows.length || !!value.next) && (
            <Tap label={more} onPress={() => {
              if (rows.length === list.length) nextPage()
              setLimit(limit + 16)
            }} style={[s.row, { minHeight: 44, gap: 6 }]}>
              <Icon name="down" size={15} color={t.sub} />
              <Text style={[s.sub, { color: t.sub }]}>
                {more}{value.next ? '' : ' · ' + (list.length - rows.length)}
              </Text>
            </Tap>
          )}
          {!all.length && !value.next && (
            <Text style={[s.sub, { color: t.sub, paddingVertical: 12 }]}>
              {extended
                ? (zh ? '暂无共享的 DSH 会话' : 'No shared DSH sessions')
                : zh
                  ? '暂无共享的普通 DSH 会话。重新配对时，可在电脑上勾选「同时共享 CoBot 派发的会话（只读）」。'
                  : 'No regular DSH sessions shared. Pair again and select “Share CoBot-assigned sessions (read-only)” on your computer.'}
            </Text>
          )}
        </>
      )}
    </View>
  )
}

export function Workspaces(
  props: Shared & {
    workspace?: LiveWorkspace
    sessions?: DshActions['sessions']
    openSession: OpenSession
    initialWorkspaceId?: string
    unread: ReadonlySet<string>
    onRead?: (id: string, activity: string) => void
    start: (w: LiveWorkspace) => void
    device: () => void
  },
) {
  const { view, zh, workspace, sessions, openSession, onProject, start, search, device, create, back } = props
  const t = useTheme()
  const [tab, setTab] = useState(0)
  const [expanded, setExpanded] = useState(() => new Set(props.initialWorkspaceId ? [props.initialWorkspaceId] : []))
  function toggle(id: string) {
    setExpanded((previous) => {
      const next = new Set(previous)
      if (next.has(id)) next.delete(id)
      else next.add(id)
      return next
    })
  }
  const scoped = view.permissions?.cobot === false
  const extended = view.permissions?.extendedSessions === true
  const projects = view.workspaces
  const add = create && (
    <Tool nativeID="newTask" label={zh ? '新建任务' : 'New task'} press={create} solid icon="plus" />
  )
  const tasksFor = (w: LiveWorkspace) =>
    view.tasks
      .filter((task) => task.workspaceIds?.includes(w.id))
      .map((task) => ({ ...task, status: task.workspaceStatuses?.[w.id] ?? task.status }))
  if (workspace) {
    const labels = zh ? ['项目任务', 'CoBot 对话'] : ['Tasks', 'CoBot']
    if (scoped) labels.pop()
    if (sessions) labels.unshift(zh ? 'DSH 会话' : 'DSH sessions')
    const chats = props.list.filter((r) => r.workspaceIds?.includes(workspace.id))
    const related = tasksFor(workspace)
    return (
      <>
        <Header {...{ back, zh }} title={workspace.name} tools={add} />
        {labels.length > 1 && <Tabs labels={labels} value={tab} change={setTab} />}
        <ScrollView contentContainerStyle={{ paddingHorizontal: 19 }}>
          {sessions && tab === 0 ? (
            <Sessions key={[workspace.activity, extended].join(':')} {...{ workspace, sessions, openSession, extended, zh }}
              onRead={props.onRead} />
          ) : !scoped && tab === labels.length - 1 ? (
            <>
              {create && (
                <Row
                  icon="pen"
                  label={zh ? '新建项目对话' : 'New project chat'}
                  press={() => start(workspace)}
                />
              )}
              <ChatRows {...props} list={chats} />
            </>
          ) : related.length ? (
            <TaskRows {...props} items={related} />
          ) : (
            <Empty title={zh ? '暂无关联任务' : 'No linked tasks'} icon="tasks" />
          )}
        </ScrollView>
      </>
    )
  }
  return (
    <>
      <Header
        zh={zh}
        title={zh ? '工作区' : 'Workspaces'}
        tools={
          <>
            {scoped ? (
              <Tool nativeID="device" label={zh ? '设备连接' : 'Connection'} icon="laptop" press={device} />
            ) : (
              <Tool icon="search" label={zh ? '搜索' : 'Search'} press={search} />
            )}
            {add}
          </>
        }
      />
      <ScrollView contentContainerStyle={{ paddingHorizontal: 19 }}>
        {scoped && (
          <Text style={[s.sub, { color: t.sub }]}>
            {zh ? '仅显示电脑为此设备选择的内容' : 'Only items shared with this device are shown'}
          </Text>
        )}
        {!projects ? (
          view.stats ? (
            <View style={[s.center, { padding: 24, gap: 9 }]}>
              <Text style={[s.sub, { color: t.sub }]}>
                {zh ? 'CoBot 已获授权的工作区' : 'Authorized workspaces'}
              </Text>
              <Text style={[s.number, { fontSize: 35, color: t.ink }]}>{view.stats.workspaces}</Text>
              <Text style={[s.sub, { color: t.sub }]}>
                {zh
                  ? '当前只共享数量。请在电脑上开启工作区共享。'
                  : 'Only counts are shared. Enable workspace sharing on your computer.'}
              </Text>
            </View>
          ) : (
            <Empty
              icon="folders"
              title={zh ? '未共享' : 'Not shared'}
              hint={zh ? '请在电脑配对时开启工作区共享。' : 'Enable workspace sharing when pairing.'}
            />
          )
        ) : !projects.length ? (
          <Empty title={zh ? '没有已授权的工作区' : 'No authorized workspaces'} icon="folders" />
        ) : (
          <>
            <Section>{zh ? '已共享 ' + projects.length + ' 个' : projects.length + ' shared'}</Section>
            {!sessions && (
              <Text style={[s.sub, { color: t.sub, marginBottom: 10 }]}>
                {zh ? '电脑未共享 DSH 会话，点工作区可查看项目详情。' : 'DSH sessions are not shared. Tap a workspace for project details.'}
              </Text>
            )}
            {projects.map((p, i) => {
              const related = tasksFor(p).filter((task) => phase(task) < 3)
              const pending = related.filter((task) => phase(task) === 0).length
              const opened = !!sessions && expanded.has(p.id)
              const detail = zh ? p.name + ' 的项目详情' : 'Project details for ' + p.name
              return (
                <View key={p.id} style={{ borderBottomColor: t.line, borderBottomWidth: StyleSheet.hairlineWidth }}>
                  <View style={s.row}>
                    <Tap
                      nativeID={'workspace-' + i}
                      label={p.name}
                      expanded={sessions ? opened : undefined}
                      onPress={() => sessions ? toggle(p.id) : onProject(p)}
                      style={[s.row, { flex: 1, minHeight: 60, gap: 10, paddingVertical: 8 }]}
                    >
                      {!!sessions && <Icon name={opened ? 'down' : 'right'} size={17} color={t.sub} />}
                      <Icon name="folders" size={21} color={t.ink} />
                      <Text numberOfLines={2} style={[s.label, { flex: 1, color: t.ink }]}>{p.name}</Text>
                      {props.unread.has(p.id) && (
                        <View accessibilityLabel={zh ? '未读' : 'Unread'}
                          style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: t.unread, marginRight: 10 }} />
                      )}
                      {!sessions && <Icon name="next" size={16} color={t.quiet} />}
                    </Tap>
                    {!!sessions && (
                      <Tap
                        nativeID={'workspace-detail-' + i}
                        label={detail}
                        onPress={() => onProject(p)}
                        style={[s.row, { minHeight: 44, minWidth: 46, justifyContent: 'flex-end', gap: 3 }]}
                      >
                        <Text style={[s.sub, { color: pending ? t.orange : t.sub }]}>
                          {pending ? (zh ? pending + ' 待处理' : pending + ' pending') :
                            related.length ? (zh ? related.length + ' 进行中' : related.length + ' active') :
                            zh ? '详情' : 'Details'}
                        </Text>
                        <Icon name="right" size={14} color={t.quiet} />
                      </Tap>
                    )}
                  </View>
                  {sessions && opened && (
                    <Sessions key={[p.activity, extended].join(':')} workspace={p} index={i}
                      {...{ sessions, openSession, extended, zh }} onRead={props.onRead} />
                  )}
                </View>
              )
            })}
          </>
        )}
      </ScrollView>
    </>
  )
}

export function Overview(
  props: Shared & {
    room: Conversation
    pin: () => void
    device: () => void
    board: () => void
    threads: Thread[]
    choose: (t: Thread) => void
  },
) {
  const { view, zh, room, pin, device, board, threads, choose, list, back, open, onProject } = props
  const t = useTheme()
  const [all, setAll] = useState(false)
  const tasks = view.tasks.filter((task) => (task.roomId ?? 'cobot') === room.id)
  const active = tasks.filter((task) => phase(task) < 2)
  const pinText = room.pinned ? (zh ? '取消置顶' : 'Unpin') : zh ? '置顶' : 'Pin'
  return (
    <>
      <Header title={zh ? '会话概览' : 'Overview'} {...{ back, zh }} />
      <ScrollView contentContainerStyle={{ paddingHorizontal: 19, paddingBottom: 19 }}>
        <View style={[s.row, { gap: 13, paddingVertical: 18 }]}>
          <Portrait view={view} roomId={room.id} size={52} />
          <View style={{ flex: 1, gap: 4 }}>
            <Text numberOfLines={1} style={[s.label, { color: t.ink }]}>
              {room.name}
            </Text>
            {!!room.role && <Text style={[s.sub, { color: t.sub }]}>{room.role}</Text>}
          </View>
          <Tap
            label={pinText}
            onPress={pin}
            style={[
              s.row,
              s.center,
              { gap: 4, borderRadius: 14, minHeight: 44, paddingHorizontal: 12, backgroundColor: t.dim },
            ]}
          >
            <Icon name="pin" color={t.ink} size={16} fill={room.pinned ? t.ink : undefined} />
            <Text style={{ color: t.ink }}>{pinText}</Text>
          </Tap>
        </View>
        {!!room.members && (
          <>
            <Section>{zh ? '群成员' : 'Members'}</Section>
            {list
              .filter((b) => room.members?.includes(b.id))
              .map((b) => (
                <Row
                  key={b.id}
                  label={b.name}
                  sub={b.role}
                  press={() => open(b.id)}
                  icon={<Portrait view={view} roomId={b.id} size={34} />}
                />
              ))}
          </>
        )}
        {view.workspaces
          ?.filter((w) => room.workspaceIds?.includes(w.id))
          .map((w) => (
            <Row
              key={w.id}
              label={zh ? '工作区' : 'Workspace'}
              sub={w.name}
              icon="folders"
              press={() => onProject(w)}
            />
          ))}
        <Row
          label={zh ? '权限与能力' : 'Permissions'}
          icon="shield"
          sub={zh ? '本次授权' : 'This connection'}
          press={device}
        />
        {room.id === 'cobot' ? (
          <>
            <Row label={zh ? '任务中心' : 'Task center'} icon="tasks" press={board} />
            <Section>{zh ? '最近话题' : 'Recent topics'}</Section>
            {threads.map((th) => (
              <Row
                key={th.threadId ?? ''}
                label={th.title}
                sub={th.hasDraft ? (zh ? '草稿' : 'Draft') : time(th.at, zh)}
                icon="chat"
                press={() => choose(th)}
              />
            ))}
          </>
        ) : (
          <>
            <Row
              icon="tasks"
              label={zh ? '全部任务' : 'All tasks'}
              sub={String(tasks.length)}
              press={() => setAll(!all)}
            />
            {all && <TaskRows {...props} items={tasks} />}
          </>
        )}
        <Section>{zh ? '调度树' : 'Dispatches'}</Section>
        {active.length ? (
          <TaskRows {...props} items={active} />
        ) : (
          <Text style={[s.sub, { color: t.sub }]}>{zh ? '暂无正在调度的会话' : 'No active dispatches'}</Text>
        )}
      </ScrollView>
    </>
  )
}
