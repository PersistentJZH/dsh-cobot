import React, { useRef, useState } from 'react'
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native'
import { Avatar, Icon, type Glyph } from './art'
import { Folder, TaskDetail, TaskFilter, TaskList, type LiveTask, type LiveWorkspace } from './LiveOverview'
import type { LiveProps, Thread } from './LiveScreen'
import { topicKey, type useThreads } from './LiveThreads'
import { Box, KeyValue, Rule, Tap, styles as s, useTheme } from './ui'

export type Sheet =
  | 'device'
  | 'history'
  | 'projects'
  | 'more'
  | 'tasks'
  | { task: string; fromTasks?: boolean }
type Props = LiveProps & {
  sheet: Sheet
  topics: ReturnType<typeof useThreads>
  pad: number
  close: () => void
  show: (sheet: Sheet) => void
  onNew: () => void
  back: () => void
  onTask: (task: LiveTask) => void
  onChoose: (workspace?: LiveWorkspace, thread?: Thread) => void
  onProject: (workspace: LiveWorkspace) => void
  onFollow: (task: LiveTask) => void
}

function Item({
  label,
  sub,
  icon,
  nativeID,
  press,
  selected,
}: {
  label: string
  sub?: string
  icon: Glyph | React.ReactElement
  nativeID?: string
  press: () => void
  selected?: boolean
}) {
  const t = useTheme()
  return (
    <Tap
      nativeID={nativeID}
      label={label}
      onPress={press}
      style={[s.row, { gap: 12, paddingVertical: 10, minHeight: 56 }]}
    >
      {typeof icon === 'string' ? <Icon name={icon} color={t.accent} /> : icon}
      <View style={{ flex: 1, gap: 3 }}>
        <Text numberOfLines={2} style={{ color: t.ink, fontSize: 15, lineHeight: 21, fontWeight: '500' }}>
          {label}
        </Text>
        {!!sub && (
          <Text numberOfLines={1} style={[s.sub, { color: t.sub }]}>
            {sub}
          </Text>
        )}
      </View>
      <Icon
        name={selected ? 'check' : 'next'}
        size={selected ? 19 : 15}
        color={selected ? t.accent : t.quiet}
      />
    </Tap>
  )
}

function Device({ view, actions, host, zh, toggle, connectDemo, close }: Props) {
  const t = useTheme()
  const logout = zh ? '断开连接' : 'Disconnect'
  const control = view.role === 'control'
  return (
    <View style={{ gap: 14 }}>
      <View style={[s.center, { gap: 6, paddingBottom: 4 }]}>
        <Icon name="laptop" color={t.accent} size={43} />
        <Text selectable style={[s.label, { color: t.ink }]}>
          {host}
        </Text>
        <Text style={{ color: t.positive }}>
          {connectDemo
            ? '示例数据 · 未连接电脑'
            : actions.refresh
              ? 'HTTPS'
              : zh
                ? '自建中继 · WSS'
                : 'Self-hosted relay · WSS'}
        </Text>
      </View>
      <Box style={{ paddingHorizontal: 15 }}>
        <KeyValue
          label={zh ? '访问权限' : 'Access'}
          value={control ? (zh ? '控制' : 'Control') : zh ? '仅查看' : 'View only'}
        />
        <Rule />
        {view.permissions && (
          <>
            <KeyValue
              label={zh ? 'CoBot 对话' : 'CoBot chat'}
              value={
                !view.permissions.cobot
                  ? zh
                    ? '未共享'
                    : 'Not shared'
                  : control && view.permissions.sendCoBot
                    ? zh
                      ? '可发送'
                      : 'Can send'
                    : zh
                      ? '仅查看'
                      : 'View only'
              }
            />
            <Rule />
            {control && view.permissions.fullAccess && (
              <>
                <KeyValue
                  label={zh ? '完全访问会话' : 'Full-access sessions'}
                  value={zh ? '可发送' : 'Can send'}
                />
                <Rule />
              </>
            )}
          </>
        )}
        <KeyValue label={zh ? '有效至' : 'Expires'} value={new Date(view.expiresAt).toLocaleTimeString()} />
        <Rule />
        <KeyValue
          label={zh ? '工作区' : 'Workspaces'}
          value={view.workspaces ? String(view.workspaces.length) : zh ? '未共享' : 'Not shared'}
        />
        <Rule />
        <KeyValue
          label={zh ? 'DSH 会话' : 'DSH sessions'}
          value={
            !view.sessionsEnabled
              ? zh
                ? '未共享'
                : 'Not shared'
              : control && view.permissions?.sendSession !== false
                ? zh
                  ? '可续接'
                  : 'Can reply'
                : zh
                  ? '仅查看'
                  : 'View only'
          }
        />
        <Rule />
        <KeyValue
          label={zh ? 'Token 用量' : 'Token usage'}
          value={view.stats ? (zh ? '已共享' : 'Shared') : zh ? '未共享' : 'Not shared'}
        />
      </Box>
      <Box style={{ paddingHorizontal: 15 }}>
        {view.permissions?.cobot !== false && (
          <>
            <View style={[s.row, { gap: 11, paddingVertical: 12 }]}>
              <Avatar avatar={view.avatar} size={44} dark={t.dark} />
              <View style={{ flex: 1 }}>
                <Text numberOfLines={1} style={[s.label, { color: t.ink }]}>
                  {view.avatar?.name || 'CoBot'}
                </Text>
                <Text style={[s.sub, { color: t.sub }]}>
                  {connectDemo
                    ? '示例头像'
                    : zh
                      ? '头像与昵称跟随桌面端'
                      : 'Name and portrait follow the desktop'}
                </Text>
              </View>
            </View>
            <Rule />
          </>
        )}
        <Item label={zh ? '切换外观' : 'Toggle appearance'} icon={t.dark ? 'moon' : 'sun'} press={toggle} />
        {actions.refresh && (
          <>
            <Rule />
            <Item
              nativeID="refresh"
              label={zh ? '刷新' : 'Refresh'}
              icon="running"
              press={() => {
                actions.refresh?.()
                close()
              }}
            />
          </>
        )}
      </Box>
      {connectDemo ? (
        <Tap label="连接自建中继" onPress={connectDemo} style={[s.action, { backgroundColor: t.soft }]}>
          <Text style={{ color: t.accent }}>连接自建中继</Text>
        </Tap>
      ) : (
        <Tap
          nativeID="logout"
          label={logout}
          onPress={actions.logout}
          style={[s.action, { backgroundColor: t.amber }]}
        >
          <Text style={{ color: t.orange, fontWeight: '600' }}>{logout}</Text>
        </Tap>
      )}
    </View>
  )
}

function Content(props: Props & { filter: number }) {
  const {
    view,
    sheet,
    zh,
    actions,
    busy,
    lookup,
    onNew,
    onProject,
    onFollow,
    onChoose,
    topics,
    show,
    onTask,
    filter,
  } = props
  const t = useTheme()
  const { thread, threads, workspace } = topics
  const projects = view.workspaces ?? []
  const all = zh ? '全局对话' : 'All projects'
  const switchLabel = zh ? '切换工作区' : 'Switch workspace'
  const composeLabel = zh ? '新对话' : 'New conversation'
  if (sheet === 'device') return <Device {...props} />
  if (sheet === 'tasks') {
    return <TaskList {...{ view, zh, filter, onTask }} compact={props.pad < 16} />
  }
  if (sheet === 'projects') {
    return (
      <View style={{ gap: 12 }}>
        <Box style={{ paddingHorizontal: 15 }}>
          <Item
            nativeID="workspace-global"
            icon="chat"
            label={all}
            selected={!workspace}
            press={() => onChoose()}
          />
          {projects.map((p, i) => (
            <React.Fragment key={p.id}>
              <Rule />
              <Item
                nativeID={'workspace-' + i}
                icon={<Folder size={36} />}
                label={p.name}
                selected={p.id === workspace?.id}
                press={() => onChoose(p)}
              />
            </React.Fragment>
          ))}
        </Box>
        <Text style={[s.sub, { color: t.sub, textAlign: 'center' }]}>
          {!view.workspaces
            ? zh
              ? '请在电脑上开启工作区共享后重新配对。'
              : 'Enable workspace sharing on your computer and pair again.'
            : zh
              ? '按工作区保留对话和草稿，仍使用同一个 CoBot。'
              : 'Chats and drafts are grouped by project within the same CoBot session.'}
        </Text>
      </View>
    )
  }
  if (sheet === 'history' || sheet === 'more') {
    return (
      <View style={{ gap: 14 }}>
        {view.role === 'control' && view.permissions?.sendCoBot !== false && (
          <Tap
            label={composeLabel}
            onPress={onNew}
            nativeID="newThread"
            style={[s.action, { backgroundColor: t.accent, borderRadius: 16 }]}
          >
            <Icon name="pen" size={18} color={t.onAccent} />
            <Text style={{ color: t.onAccent, fontSize: 15, fontWeight: '600' }}>{composeLabel}</Text>
          </Tap>
        )}
        {sheet === 'history' ? (
          threads.length ? (
            <Box style={{ paddingHorizontal: 15 }}>
              {threads.map((item, i) => {
                const project = projects.find((p) => p.id === item.workspaceId)
                const suffix = item.hasDraft ? (zh ? ' · 草稿' : ' · Draft') : ''
                return (
                  <React.Fragment key={topicKey(item)}>
                    {i > 0 && <Rule />}
                    <Item
                      label={item.title}
                      sub={(project?.name ?? all) + suffix}
                      icon="chat"
                      selected={topicKey(item) === topicKey(thread)}
                      press={() => onChoose(project, item)}
                    />
                  </React.Fragment>
                )
              })}
            </Box>
          ) : (
            <Text style={[s.sub, { color: t.sub }]}>{zh ? '暂无近期对话' : 'No recent conversations'}</Text>
          )
        ) : (
          <Box style={{ paddingHorizontal: 15 }}>
            <Item label={switchLabel} icon="folders" press={() => show('projects')} />
            <Rule />
            {view.role === 'control' && view.permissions?.sendCoBot !== false && !busy && !lookup && (
              <>
                <Item
                  nativeID="dailyReport"
                  label={zh ? '生成日报' : 'Daily report'}
                  icon="sparkle"
                  press={() => {
                    const prompt = zh
                      ? '请根据今天的任务和对话，整理一份简短的开发日报。'
                      : 'Summarize today’s tasks and conversations in a short daily report.'
                    topics.choose(workspace, thread, prompt)
                    props.close()
                  }}
                />
                <Rule />
              </>
            )}
            <Item label={zh ? '任务中心' : 'Task Center'} icon="checkList" press={() => show('tasks')} />
            <Rule />
            <Item label={zh ? '连接详情' : 'Connection details'} icon="laptop" press={() => show('device')} />
          </Box>
        )}
        <Text style={[s.sub, { color: t.sub }]}>
          {zh
            ? '新对话在当前 CoBot 会话中分组，不会清空上下文。'
            : 'New chats group messages without resetting CoBot’s context.'}
        </Text>
      </View>
    )
  }
  const task = view.tasks.find((item) => item.id === sheet.task)
  return task ? (
    <TaskDetail
      {...{ task, view, zh, onProject, onFollow }}
      busy={busy || lookup}
      cancel={actions.cancelTask}
    />
  ) : (
    <Text style={[s.sub, { color: t.sub }]}>{zh ? '此任务已不可用' : 'Task no longer available'}</Text>
  )
}

export function LiveSheet(props: Props) {
  const t = useTheme()
  const { zh, sheet, view, close, back, pad, top, bottom } = props
  const key = typeof sheet === 'string' ? sheet : 'task'
  const nested = typeof sheet === 'object' && !!sheet.fromTasks
  const list = sheet === 'tasks'
  // The filter and position belong to this opening of Task Center. Returning
  // from a detail restores them, while closing the sheet resets the list.
  const [filter, select] = useState(0)
  const offset = useRef(0)
  const scroll = useRef<React.ComponentRef<typeof ScrollView>>(null)
  const title = zh
    ? {
        device: '连接详情',
        history: '最近对话',
        projects: '切换工作区',
        more: '更多操作',
        tasks: '任务中心',
        task: '任务详情',
      }[key]
    : {
        device: 'Connection',
        history: 'Recent conversations',
        projects: 'Switch workspace',
        more: 'More',
        tasks: 'Task Center',
        task: 'Task details',
      }[key]
  return (
    <View
      style={[StyleSheet.absoluteFill, { justifyContent: 'flex-end', paddingTop: top }]}
      accessibilityViewIsModal
      onAccessibilityEscape={back}
    >
      <Pressable
        accessible={false}
        style={[StyleSheet.absoluteFill, { backgroundColor: 'rgba(0,0,0,.32)' }]}
        onPress={close}
      />
      <View
        nativeID={list || nested ? 'taskCenter' : undefined}
        style={{
          paddingTop: 7,
          maxHeight: '94%',
          overflow: 'hidden',
          backgroundColor: t.paper,
          borderTopLeftRadius: 26,
          borderTopRightRadius: 26,
        }}
      >
        <View style={[s.row, { paddingHorizontal: pad - 6, minHeight: 58, gap: 8 }]}>
          {nested && (
            <Tap
              nativeID="back"
              label={zh ? '返回任务中心' : 'Back to Task Center'}
              onPress={back}
              style={[s.center, { width: 44, height: 44 }]}
            >
              <Icon name="back" color={t.accent} size={22} />
            </Tap>
          )}
          <View
            style={[
              s.row,
              {
                flex: 1,
                gap: 9,
                paddingLeft: nested ? 0 : 8,
                justifyContent: nested ? 'center' : 'flex-start',
              },
            ]}
          >
            <Text
              accessibilityRole="header"
              numberOfLines={1}
              style={[s.title, { color: t.ink, flexShrink: 1, fontSize: nested ? 17 : 20 }]}
            >
              {title}
            </Text>
            {list && <Text style={[s.number, { color: t.sub, fontSize: 14 }]}>{view.tasks.length}</Text>}
          </View>
          <Tap
            nativeID={nested ? 'closeTaskCenter' : 'back'}
            label={zh ? '关闭' : 'Close'}
            onPress={close}
            style={[s.center, { width: 44, height: 44 }]}
          >
            <View style={[s.center, { width: 30, height: 30, borderRadius: 15, backgroundColor: t.line }]}>
              <Icon name="x" size={16} color={t.sub} width={2.4} />
            </View>
          </Tap>
        </View>
        {list && (
          <View style={{ paddingHorizontal: pad, paddingBottom: 12 }}>
            <TaskFilter
              {...{ view, zh, filter }}
              select={(index) => {
                offset.current = 0
                select(index)
              }}
            />
          </View>
        )}
        <ScrollView
          key={list ? key + filter : key}
          ref={scroll}
          style={{ flexShrink: 1, flexGrow: 0 }}
          contentContainerStyle={{ paddingHorizontal: pad, paddingBottom: Math.max(bottom, 18) }}
          onContentSizeChange={
            list
              ? () => {
                  if (offset.current) scroll.current?.scrollTo({ y: offset.current, animated: false })
                }
              : undefined
          }
          onScroll={
            list
              ? (event) => {
                  offset.current = Math.max(0, event.nativeEvent.contentOffset.y)
                }
              : undefined
          }
          scrollEventThrottle={80}
        >
          <Content {...props} filter={filter} />
        </ScrollView>
      </View>
    </View>
  )
}
