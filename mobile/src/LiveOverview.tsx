import React, { useState } from 'react'
import { Text, View } from 'react-native'
import { Icon, type Glyph } from './art'
import { DshLoading, useDshRead, type DshActions, type DshSession } from './DshSessions'
import { Box, Rule, Segment, Tap, styles as s, useTheme } from './ui'
import type { LiveView, Thread } from './LiveScreen'
import { LiveUsage } from './LiveUsage'

export type { LiveStats } from './LiveUsage'
export type LiveWorkspace = { id: string; name: string }
export type LiveTask = {
  id: string
  title: string
  status: string
  cancellable?: boolean
  workspaceIds?: string[]
  workspaceStatuses?: Record<string, string>
  summary?: string
  updatedAt?: number
}

type Props = {
  tab: 'workspaces' | 'usage'
  view: LiveView
  compact: boolean
  zh: boolean
  workspace?: LiveWorkspace
  detail?: LiveWorkspace
  threads: Thread[]
  current: Thread
  onProject: (workspace: LiveWorkspace) => void
  onChoose: (workspace?: LiveWorkspace, thread?: Thread) => void
  onTask: (task: LiveTask) => void
  sessions?: DshActions['sessions']
  openSession: (session: DshSession) => void
}

const states = {
  active: ['进行中', 'Active', 'active'],
  running: ['执行中', 'Running', 'active'],
  creating: ['创建中', 'Starting', 'active'],
  queued: ['排队中', 'Queued', 'active'],
  stopping: ['停止中', 'Stopping', 'active'],
  waiting: ['等待输入', 'Waiting for input', 'attention'],
  blocked: ['受阻', 'Blocked', 'attention'],
  paused: ['已暂停', 'Paused', 'attention'],
  resume_required: ['需手动恢复', 'Resume manually', 'attention'],
  uncertain: ['结果待确认', 'Unconfirmed', 'attention'],
  complete: ['已完成', 'Complete', 'complete'],
  failed: ['失败', 'Failed', 'closed'],
  ended: ['已结束', 'Ended', 'closed'],
  stopped: ['已停止', 'Stopped', 'closed'],
  cancelled: ['已取消', 'Cancelled', 'closed'],
  unsent: ['未发送', 'Not sent', 'closed'],
} as const

function state({ status }: LiveTask) {
  return Object.hasOwn(states, status)
    ? states[status as keyof typeof states]
    : (['未知', 'Unknown', 'closed'] as const)
}

export function needsAttention(task: LiveTask) {
  return state(task)[2] === 'attention'
}

function rank(task: LiveTask) {
  return { attention: 0, active: 1, complete: 2, closed: 2 }[state(task)[2]]
}

function ordered(tasks: LiveTask[]) {
  return [...tasks].sort((a, b) => rank(a) - rank(b) || (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
}

function forWorkspace(view: LiveView, project: LiveWorkspace) {
  return view.tasks
    .filter((task) => task.workspaceIds?.includes(project.id))
    .map((task) => ({ ...task, status: task.workspaceStatuses?.[project.id] ?? task.status }))
}

function linkedProjects(view: LiveView, task: LiveTask) {
  return view.workspaces?.filter((project) => task.workspaceIds?.includes(project.id)) ?? []
}

export function Folder({ size = 40 }: { size?: number }) {
  const t = useTheme()
  return (
    <View
      style={[s.center, { width: size, height: size, borderRadius: size * 0.29, backgroundColor: t.soft }]}
    >
      <Icon name="folders" size={size * 0.58} width={1.7} color={t.ink} />
    </View>
  )
}

function Section({ title, caption }: { title: string; caption?: string }) {
  const t = useTheme()
  return (
    <View style={[s.between, { minHeight: 44, gap: 8, marginHorizontal: 2 }]}>
      <Text style={{ fontSize: 17, fontWeight: '600', color: t.ink, flexShrink: 1 }}>{title}</Text>
      {!!caption && <Text style={[s.sub, { color: t.sub }]}>{caption}</Text>}
    </View>
  )
}

function Rows({ children }: { children: React.ReactNode }) {
  return (
    <Box style={{ paddingHorizontal: 14, borderRadius: 20 }}>
      {React.Children.toArray(children).map((child, i) => (
        <React.Fragment key={React.isValidElement(child) ? child.key : i}>
          {i > 0 && <Rule />}
          {child}
        </React.Fragment>
      ))}
    </Box>
  )
}

function Empty({ title, hint, icon }: { title: string; hint?: string; icon: Glyph }) {
  const t = useTheme()
  return (
    <Box style={[s.center, { gap: 10, paddingHorizontal: 20, paddingVertical: 28 }]}>
      <Icon name={icon} color={t.accent} size={26} />
      <Text style={[s.label, { textAlign: 'center', color: t.ink }]}>{title}</Text>
      {!!hint && <Text style={[s.sub, { textAlign: 'center', color: t.sub }]}>{hint}</Text>}
    </Box>
  )
}

function time(at: number | undefined, zh: boolean) {
  if (!at || !Number.isFinite(new Date(at).getTime())) return ''
  return new Date(at).toLocaleString(zh ? 'zh-CN' : 'en-US', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  })
}

type Links = Pick<Props, 'view' | 'zh' | 'compact' | 'onTask'>
function TaskRows({ view, zh, compact, onTask, tasks, slim }: Links & { tasks: LiveTask[]; slim?: boolean }) {
  const t = useTheme()
  const tones: Record<ReturnType<typeof state>[2], [Glyph, string]> = {
    active: ['running', t.accent],
    attention: ['attention', t.orange],
    complete: ['done', t.positive],
    closed: ['x', t.sub],
  }
  return (
    <View style={{ paddingHorizontal: compact ? 11 : 15 }}>
      {tasks.map((task, i) => {
        const status = state(task)
        const [name, color] = tones[status[2]]
        const label = status[zh ? 0 : 1]
        const project =
          !slim &&
          linkedProjects(view, task)
            .map((p) => p.name)
            .join(' · ')
        const caption = slim ? '' : [project, time(task.updatedAt, zh)].filter(Boolean).join(' · ')
        return (
          <React.Fragment key={task.id}>
            {i > 0 && <Rule />}
            <Tap
              label={[task.title, caption, label].filter(Boolean).join(' · ')}
              onPress={() => onTask(task)}
              style={[
                s.row,
                { gap: compact ? 8 : 11, minHeight: slim ? 50 : 70, paddingVertical: slim ? 10 : 13 },
              ]}
            >
              <View style={!slim && { alignSelf: 'flex-start', paddingTop: 1 }}>
                <Icon name={name} color={color} size={slim ? 18 : 20} />
              </View>
              <View style={{ flex: 1, minWidth: 0, gap: 4 }}>
                <Text
                  numberOfLines={2}
                  style={{
                    fontSize: compact ? 14 : slim ? 14.5 : 15.5,
                    lineHeight: 21,
                    color: t.ink,
                    fontWeight: '500',
                  }}
                >
                  {task.title}
                </Text>
                {!slim && (
                  <View style={[s.row, { gap: 8 }]}>
                    <Text
                      numberOfLines={1}
                      style={{ flexShrink: 0, fontSize: 12, lineHeight: 17, fontWeight: '500', color }}
                    >
                      {label}
                    </Text>
                    {!!caption && (
                      <Text
                        numberOfLines={1}
                        style={{ color: t.sub, flexShrink: 1, fontSize: 12, lineHeight: 17 }}
                      >
                        {caption}
                      </Text>
                    )}
                  </View>
                )}
              </View>
              {slim ? (
                <Text style={{ color, maxWidth: '30%', fontSize: 12, fontWeight: '500', textAlign: 'right' }}>
                  {label}
                </Text>
              ) : (
                <Icon name="next" color={t.quiet} size={15} />
              )}
            </Tap>
          </React.Fragment>
        )
      })}
    </View>
  )
}

export function TaskFilter({
  view,
  zh,
  filter,
  select,
}: Pick<Props, 'view' | 'zh'> & { filter: number; select: (index: number) => void }) {
  const closed = view.tasks.some((task) => state(task)[2] === 'closed')
  const labels = zh
    ? ['全部', '待处理', '进行中', closed ? '已结束' : '已完成']
    : ['All', 'Review', 'Active', closed ? 'Ended' : 'Done']
  return <Segment labels={labels} value={labels[filter]} change={(k) => select(labels.indexOf(k))} />
}

export function TaskList(props: Links & { filter: number }) {
  const { view, zh, filter } = props
  const shown = ordered(view.tasks.filter((task) => filter === 0 || filter === rank(task) + 1))
  const empty = zh
    ? ['暂无任务', '暂无待处理任务', '暂无进行中的任务', '暂无已结束的任务']
    : ['No tasks yet', 'Nothing to review', 'No active tasks', 'No finished tasks']
  return (
    <View nativeID="list">
      {shown.length ? (
        <Box style={{ borderRadius: 18 }}>
          <TaskRows {...props} tasks={shown} />
        </Box>
      ) : (
        <Empty title={empty[filter]} icon="checkList" />
      )}
    </View>
  )
}

type DetailProps = Pick<Props, 'view' | 'zh' | 'onProject'> & {
  task: LiveTask
  busy: boolean
  cancel?: (task: LiveTask) => void
  onFollow: (task: LiveTask) => void
}
export function TaskDetail({ view, zh, task, busy, onProject, cancel, onFollow }: DetailProps) {
  const t = useTheme()
  const status = state(task)
  const projects = linkedProjects(view, task)
  const date = time(task.updatedAt, zh)
  const canWrite = view.role === 'control' && view.permissions?.sendCoBot !== false
  const canCancel =
    view.role === 'control' && view.permissions?.cancelTask !== false && task.cancellable && cancel
  const follow = zh ? '继续问 CoBot' : 'Ask CoBot about this'
  const multi = projects.length > 1
  const stop = multi
    ? zh
      ? '取消整个任务（所有工作区）'
      : 'Cancel task in all workspaces'
    : zh
      ? '取消任务'
      : 'Cancel task'
  return (
    <View style={{ gap: 14 }}>
      <View style={{ gap: 7 }}>
        <Text style={[s.sub, { color: needsAttention(task) ? t.orange : t.accent }]}>
          {multi && (zh ? '任务整体 · ' : 'Overall · ')}
          {status[zh ? 0 : 1]}
          {date ? ' · ' + date : ''}
        </Text>
        <Text selectable style={[s.title, { color: t.ink }]}>
          {task.title}
        </Text>
        {!!task.summary && task.summary !== task.title && (
          <Text selectable style={{ color: t.ink, fontSize: 15, lineHeight: 24 }}>
            {task.summary}
          </Text>
        )}
        {needsAttention(task) && (
          <Text style={[s.sub, { color: t.sub }]}>
            {zh
              ? '请在电脑上的任务中心核对待处理事项。'
              : 'Review pending actions in Task Center on your computer.'}
          </Text>
        )}
      </View>
      {!!projects.length && (
        <Rows>
          {projects.map((project) => {
            const local = task.workspaceStatuses?.[project.id]
            const row = local ? state({ ...task, status: local }) : undefined
            const tone = row?.[2] === 'attention' ? t.orange : row?.[2] === 'complete' ? t.positive : t.sub
            const label = row?.[zh ? 0 : 1] ?? (zh ? '所属工作区' : 'Workspace')
            return (
              <Tap
                key={project.id}
                label={project.name + ' · ' + label}
                onPress={() => onProject(project)}
                style={[s.row, { minHeight: 60, gap: 12, paddingVertical: 10 }]}
              >
                <Folder size={34} />
                <View style={{ flex: 1, gap: 3 }}>
                  <Text style={[s.label, { color: t.ink }]}>{project.name}</Text>
                  <Text style={[s.sub, { color: tone }]}>{label}</Text>
                </View>
                <Icon name="next" size={15} color={t.quiet} />
              </Tap>
            )
          })}
        </Rows>
      )}
      {canWrite && (
        <Tap
          label={follow}
          disabled={busy}
          onPress={() => onFollow(task)}
          style={[s.action, { borderRadius: 16, backgroundColor: t.accent }]}
        >
          <Icon name="chat" size={18} color={t.onAccent} />
          <Text style={[s.label, { color: t.onAccent, fontSize: 15 }]}>{follow}</Text>
        </Tap>
      )}
      {canCancel && (
        <Tap
          nativeID="cancelTask"
          label={stop}
          disabled={busy}
          onPress={() => cancel(task)}
          style={[s.action, { borderRadius: 16, backgroundColor: t.panel }]}
        >
          <Text style={{ color: t.dark ? '#FF9393' : '#B93738', fontSize: 15 }}>{stop}</Text>
        </Tap>
      )}
    </View>
  )
}

function Conversations({
  zh,
  threads,
  current,
  view,
  onChoose,
}: Pick<Props, 'zh' | 'threads' | 'current' | 'view' | 'onChoose'>) {
  const t = useTheme()
  if (!threads.length) return null
  return (
    <View>
      <Section title={zh ? '最近的 CoBot 对话' : 'Recent CoBot chats'} />
      <Rows>
        {threads.map((thread) => {
          const workspace = view.workspaces?.find((p) => p.id === thread.workspaceId)
          const active = current.workspaceId === thread.workspaceId && current.threadId === thread.threadId
          const activity = thread.hasDraft
            ? zh
              ? '有未发送的草稿'
              : 'Draft'
            : active
              ? zh
                ? '当前对话'
                : 'Current chat'
              : time(thread.at, zh)
          const caption = [workspace?.name, activity].filter(Boolean).join(' · ')
          return (
            <Tap
              key={(thread.workspaceId ?? '') + '/' + (thread.threadId ?? '')}
              label={thread.title}
              onPress={() => onChoose(workspace, thread)}
              style={[s.row, { gap: 11, minHeight: 67, paddingVertical: 10 }]}
            >
              <Icon name="chat" size={20} color={t.accent} />
              <View style={{ flex: 1, gap: 2 }}>
                <Text style={{ color: t.ink, fontSize: 15, fontWeight: '500' }} numberOfLines={2}>
                  {thread.title}
                </Text>
                {!!caption && (
                  <Text numberOfLines={1} style={[s.sub, { color: t.sub }]}>
                    {caption}
                  </Text>
                )}
              </View>
              <Icon name="next" size={15} color={t.quiet} />
            </Tap>
          )
        })}
      </Rows>
    </View>
  )
}

function SessionList({
  project,
  sessions,
  openSession,
  zh,
}: Pick<Props, 'openSession' | 'zh'> & {
  project: LiveWorkspace
  sessions: NonNullable<Props['sessions']>
}) {
  const t = useTheme()
  const { value, error, refresh } = useDshRead(() => sessions(project.id))
  const label = zh ? '刷新' : 'Refresh'
  return (
    <View nativeID="dshSessions">
      {!value ? (
        <DshLoading {...{ error, refresh, zh }} />
      ) : (
        <>
          <View style={[s.between, { minHeight: 44, paddingHorizontal: 3 }]}>
            <Text style={[s.sub, { color: t.sub }]}>
              {zh ? '电脑上的会话' : 'Desktop sessions'} · {value.sessions.length}
            </Text>
            <Tap label={label} onPress={refresh} style={[s.center, { minHeight: 44, minWidth: 44 }]}>
              <Text style={[s.sub, { color: t.ink, fontWeight: '500' }]}>{label}</Text>
            </Tap>
          </View>
          {value.sessions.length ? (
            <Rows>
              {value.sessions.map((session, i) => {
                const when = time(session.at, zh)
                const title = session.title || (zh ? '无标题会话' : 'Untitled session')
                const caption = [session.running && (zh ? '进行中' : 'Running'), when]
                  .filter(Boolean)
                  .join(' · ')
                return (
                  <Tap
                    key={session.id}
                    nativeID={'dshSession-' + i}
                    label={title}
                    onPress={() => openSession({ ...session, title })}
                    style={[s.row, { gap: 11, minHeight: 67, paddingVertical: 12 }]}
                  >
                    <Icon
                      name={session.running ? 'running' : 'chat'}
                      size={19}
                      color={session.running ? t.positive : t.sub}
                    />
                    <View style={{ flex: 1, gap: 3 }}>
                      <Text
                        numberOfLines={2}
                        style={{ fontSize: 15, lineHeight: 21, fontWeight: '500', color: t.ink }}
                      >
                        {title}
                      </Text>
                      {!!caption && (
                        <Text style={[s.sub, { color: session.running ? t.positive : t.sub }]}>
                          {caption}
                        </Text>
                      )}
                    </View>
                    <Icon name="next" color={t.quiet} size={15} />
                  </Tap>
                )
              })}
            </Rows>
          ) : (
            <Empty icon="chat" title={zh ? '暂无可访问的 DSH 会话' : 'No shared DSH sessions'} />
          )}
        </>
      )}
    </View>
  )
}

function Spaces(props: Props) {
  const { view, compact, zh, workspace, threads, detail, onChoose, onProject, sessions, openSession } = props
  const [panel, setPanel] = useState(0)
  const t = useTheme()
  const projects = view.workspaces
  const cobot = view.permissions?.cobot !== false
  if (!projects) {
    // Sharing the usage summary discloses only a count, never workspace names.
    return view.stats ? (
      <Box style={[s.center, { padding: 24, gap: 8 }]}>
        <Icon name="folders" color={t.accent} size={26} />
        <Text style={[s.sub, { color: t.sub }]}>
          {zh ? 'CoBot 已获授权的工作区' : 'Authorized workspaces'}
        </Text>
        <Text style={[s.number, { fontSize: 35, color: t.ink }]}>{view.stats.workspaces}</Text>
        <Text style={[s.sub, { color: t.sub, textAlign: 'center' }]}>
          {zh
            ? '当前只共享数量。要继续电脑上的对话，请在配对时开启工作区名称共享和「共享 DSH 会话」。'
            : 'Only the count is shared. To continue desktop chats, share workspace names and DSH sessions when pairing.'}
        </Text>
      </Box>
    ) : (
      <Empty
        icon="folders"
        title={zh ? '未共享' : 'Not shared'}
        hint={
          zh
            ? '请在电脑配对时开启工作区共享。要继续电脑上的对话，请同时勾选「共享 DSH 会话」。'
            : 'Enable workspace sharing when pairing. Select “Share DSH sessions” to continue desktop chats.'
        }
      />
    )
  }
  if (!projects.length)
    return <Empty title={zh ? '没有已授权的工作区' : 'No authorized workspaces'} icon="folders" />

  const chosen = projects.find((p) => p.id === (detail ?? workspace)?.id)
  const recent = threads.find((item) => item.workspaceId)?.workspaceId
  const project = chosen ?? projects.find((p) => p.id === recent) ?? projects[0]
  const conversations = threads.filter((thread) => thread.workspaceId === project.id)
  const linked = ordered(forWorkspace(view, project))
  const subtitle = (item: LiveWorkspace) => {
    const count = threads.filter((thread) => thread.workspaceId === item.id).length
    const tasks = forWorkspace(view, item)
    const pending = tasks.filter((task) => rank(task) < 2).length
    const activity = pending
      ? zh
        ? pending + ' 项未完成'
        : pending + ' open'
      : tasks.length
        ? zh
          ? '任务已结束'
          : 'No open tasks'
        : zh
          ? '暂无任务'
          : 'No tasks'
    return [
      activity,
      count ? (zh ? count + ' 个 CoBot 对话' : count + (count === 1 ? ' CoBot chat' : ' CoBot chats')) : '',
    ]
      .filter(Boolean)
      .join(' · ')
  }
  const same = workspace?.id === project.id
  const enter = same
    ? zh
      ? '继续与 CoBot 对话'
      : 'Continue with CoBot'
    : zh
      ? '和 CoBot 聊聊'
      : 'Chat with CoBot'
  const open = zh ? 'DSH 会话' : 'DSH sessions'
  const projectRow = (item: LiveWorkspace, featured: boolean) => (
    <Tap
      label={item.name}
      key={item.id}
      onPress={() => onProject(item)}
      style={[
        s.row,
        { minHeight: featured ? 48 : 68, gap: compact ? 8 : 12, paddingVertical: featured ? 0 : 10 },
      ]}
    >
      <Folder size={compact ? 34 : featured ? 46 : 38} />
      <View style={{ flex: 1, gap: 4 }}>
        <Text
          numberOfLines={2}
          style={[s.label, { fontSize: compact ? 14.5 : featured ? 18 : 15.5, color: t.ink }]}
        >
          {item.name}
        </Text>
        <Text style={[s.sub, { fontSize: compact ? 12 : 13, color: t.sub }]}>{subtitle(item)}</Text>
      </View>
      <Icon name="next" size={15} color={t.quiet} />
    </Tap>
  )
  const projectActions = (featured: boolean) => (
    <View style={[s.row, { gap: 9 }]}>
      {featured && sessions && (
        <Tap
          nativeID="openDshSessions"
          label={open}
          onPress={() => onProject(project)}
          style={[s.action, { flex: 1, minHeight: 44, borderRadius: 14, backgroundColor: t.accent }]}
        >
          {(!compact || zh) && <Icon name="laptop" size={18} color={t.onAccent} />}
          <Text style={{ color: t.onAccent, fontWeight: '600', fontSize: 14 }}>{open}</Text>
        </Tap>
      )}
      {cobot && (
        <Tap
          nativeID="openWorkspace"
          label={featured && sessions ? (zh ? 'CoBot 对话' : 'CoBot chat') : enter}
          onPress={() => onChoose(project)}
          style={[
            s.action,
            { flex: 1, minHeight: 44, borderRadius: 14, backgroundColor: featured ? t.soft : t.accent },
          ]}
        >
          {(!compact || zh || !featured || !sessions) && (
            <Icon name="chat" size={18} color={featured ? t.accent : t.onAccent} />
          )}
          <Text style={{ color: featured ? t.accent : t.onAccent, fontWeight: '600', fontSize: 14 }}>
            {featured && sessions ? (zh ? 'CoBot 对话' : 'CoBot chat') : enter}
          </Text>
        </Tap>
      )}
    </View>
  )

  if (detail) {
    if (!chosen) return <Empty title={zh ? '工作区已不可用' : 'Workspace unavailable'} icon="folders" />
    const labels = zh ? ['项目任务', 'CoBot 对话'] : ['Tasks', 'CoBot']
    if (!cobot) labels.pop()
    if (sessions) labels.unshift(open)
    const active = labels[panel] ?? labels[0]
    const showSessions = sessions && active === labels[0]
    const showCoBot = cobot && active === labels.at(-1)
    return (
      <View style={{ gap: 12 }}>
        <View style={[s.row, { gap: 13, paddingVertical: 7 }]}>
          <Folder size={compact ? 38 : 48} />
          <View style={{ flex: 1, gap: 4 }}>
            <Text selectable style={[s.title, { color: t.ink }]}>
              {project.name}
            </Text>
            <Text style={[s.sub, { color: t.sub }]}>{subtitle(project)}</Text>
          </View>
        </View>
        {labels.length > 1 && (
          <Segment labels={labels} value={active} change={(next) => setPanel(labels.indexOf(next))} />
        )}
        {showSessions ? (
          <SessionList key={project.id} {...{ project, sessions, openSession, zh }} />
        ) : showCoBot ? (
          <>
            {projectActions(false)}
            <Conversations {...props} threads={conversations} />
          </>
        ) : linked.length ? (
          <Box style={{ borderRadius: 20 }}>
            <TaskRows {...props} tasks={linked} slim />
          </Box>
        ) : (
          <Empty icon="checkList" title={zh ? '暂无关联任务' : 'No linked tasks'} />
        )}
        {!sessions && (
          <Text style={[s.sub, { color: t.sub, marginHorizontal: 3 }]}>
            {zh
              ? '要继续电脑上的会话，请在配对时勾选「共享 DSH 会话」。'
              : 'Select “Share DSH sessions” on your computer when pairing to continue those sessions.'}
          </Text>
        )}
      </View>
    )
  }
  return (
    <View style={{ gap: 11 }}>
      <View>
        <Section
          title={same ? (zh ? '当前工作区' : 'Current workspace') : zh ? '工作区速览' : 'Workspace'}
          caption={zh ? '已共享 ' + projects.length + ' 个' : projects.length + ' shared'}
        />
        <Box
          style={{
            borderRadius: 21,
            padding: compact ? 13 : 18,
            gap: 16,
          }}
        >
          {projectRow(project, true)}
          {(sessions || cobot) && projectActions(true)}
        </Box>
      </View>
      {projects.length > 1 && (
        <View>
          <Section title={zh ? '其他工作区' : 'Other workspaces'} />
          <Rows>{projects.filter((p) => p.id !== project.id).map((item) => projectRow(item, false))}</Rows>
        </View>
      )}
      {cobot && <Conversations {...props} threads={threads.slice(0, 3)} />}
    </View>
  )
}

export function LiveOverview(props: Props) {
  switch (props.tab) {
    case 'workspaces':
      return <Spaces {...props} />
    case 'usage':
      return <LiveUsage view={props.view} zh={props.zh} compact={props.compact} />
  }
}
