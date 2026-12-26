import React, { useState } from 'react'
import { ScrollView, StyleSheet, Text, TextInput, useWindowDimensions, View } from 'react-native'
import { Fold, Scene } from './motion'
import { Icon, Portrait } from './art'
import { Header, LiveSheet, Row, Section, Tool } from './LiveSheet'
import type { LiveProps, LiveView } from './LiveScreen'
import type { LiveTask, LiveWorkspace } from './LiveOverview'
import { phase, phaseNames } from './task-state'
import { Rule, Tap, styles as s, useTheme } from './ui'

type TaskProps = LiveProps & {
  nested?: boolean
  filter: number
  detail?: LiveTask
  onTask: (task: LiveTask) => void
  onSource: (task: LiveTask) => void
  onFollow: (task: LiveTask, prompt?: string) => void
  onProject: (workspace: LiveWorkspace) => void
  onCreate?: () => void
  back: () => void
  onFilter: (filter: number) => void
}

function source(view: LiveView, id: string | undefined, zh: boolean) {
  if (!id || id === 'cobot') return view.avatar?.name || (zh ? 'CoBot 小助手' : 'CoBot')
  return view.rooms?.find((r) => r.id === id)?.name ?? (zh ? '来源会话' : 'Source chat')
}
const projects = (view: LiveView, task: LiveTask) =>
  view.workspaces?.filter((p) => task.workspaceIds?.includes(p.id)) ?? []
const bucket = (task: LiveTask) => Math.max(0, phase(task) - 2)
function time(at: number | undefined, zh: boolean) {
  if (!at) return ''
  const d = new Date(at)
  return d.toDateString() === new Date().toDateString()
    ? d.toLocaleTimeString(zh ? 'zh-CN' : 'en-GB', { hour: '2-digit', minute: '2-digit' })
    : d.getMonth() + 1 + '/' + d.getDate()
}

function Count({ count, active, waiting }: { count: number; active?: boolean; waiting?: boolean }) {
  const t = useTheme()
  return (
    <View
      style={[
        s.center,
        {
          minWidth: 19,
          height: 19,
          paddingHorizontal: 5,
          borderRadius: 6,
          backgroundColor: active ? t.accent : waiting ? t.amber : t.dim,
        },
      ]}
    >
      <Text style={[s.number, { color: active ? t.onAccent : waiting ? t.orange : t.sub, fontSize: 12 }]}>
        {count}
      </Text>
    </View>
  )
}

function Source({
  task,
  view,
  zh,
  onSource,
  nativeID,
}: { task: LiveTask; nativeID?: string } & Pick<TaskProps, 'view' | 'zh' | 'onSource'>) {
  const t = useTheme()
  const name = source(view, task.roomId, zh)
  return (
    <Tap
      nativeID={nativeID}
      label={(zh ? '查看来源会话，' : 'Open chat, ') + name}
      onPress={() => onSource(task)}
      style={[s.row, { minHeight: 44, gap: 6, flexShrink: 1, maxWidth: '70%' }]}
    >
      <Portrait view={view} roomId={task.roomId} size={23} />
      <Text numberOfLines={1} style={{ color: t.ink, fontSize: 13, fontWeight: '500', flexShrink: 1 }}>
        {name}
      </Text>
      <Icon name="jump" size={13} color={t.sub} />
    </Tap>
  )
}

function Detail({
  detail: task,
  view,
  zh,
  actions,
  onSource,
  onProject,
  onFollow,
  bottom,
  back,
  busy,
  lookup,
}: TaskProps & { detail: LiveTask }) {
  const t = useTheme()
  const scoped = view.permissions?.cobot === false
  const lane = phase(task)
  const spaces = projects(view, task)
  const go = zh ? '前往来源会话' : 'Open source chat'
  const follow = lane === 0 ? (zh ? '回复' : 'Reply') : zh ? '跟进任务' : 'Follow up'
  const cancel = zh ? '取消任务' : 'Cancel task'
  const canFollow =
    !task.roomId && view.role === 'control' && view.permissions?.sendCoBot !== false && !task.archived
  const canCancel =
    !task.roomId && view.role === 'control' && task.cancellable && actions.cancelTask && !task.archived
  const ended = lane === 3 && (task.phase || task.status)
  const status =
    ended === 'failed'
      ? zh
        ? '失败'
        : 'Failed'
      : ended === 'cancelled'
        ? zh
          ? '已取消'
          : 'Cancelled'
        : phaseNames(zh)[lane]
  return (
    <View style={{ flex: 1 }}>
      <Header title={zh ? '任务详情' : 'Task details'} zh={zh} back={back} backId="taskBack" />
      <ScrollView contentContainerStyle={{ paddingHorizontal: 19, paddingVertical: 18, gap: 12 }}>
        <View style={s.between}>
          <Text style={{ fontWeight: '600', fontSize: 14, color: lane === 0 ? t.orange : t.ink }}>
            {status}
          </Text>
          <Text style={[s.sub, { color: t.quiet }]}>
            {task.updatedAt ? new Date(task.updatedAt).toLocaleString() : ''}
          </Text>
        </View>
        <Text selectable style={[s.title, { color: t.ink }]}>
          {task.title}
        </Text>
        {!!task.summary && task.summary !== task.title && (
          <Text selectable style={{ fontSize: 15, lineHeight: 24, color: t.sub }}>
            {task.summary}
          </Text>
        )}
        {!scoped && (
          <View style={[s.between, { gap: 10 }]}>
            <Text style={{ color: t.sub }}>{zh ? '来源' : 'Source'}</Text>
            <Source task={task} view={view} zh={zh} onSource={onSource} nativeID="taskSource" />
          </View>
        )}
        {!!spaces.length && (
          <View>
            <Rule />
            <Section>{zh ? '关联工作区' : 'Linked workspaces'}</Section>
            {spaces.map((p) => (
              <Row key={p.id} icon="folders" label={p.name} press={() => onProject(p)} />
            ))}
          </View>
        )}
        {task.roomId && (
          <Text style={[s.sub, { color: t.sub }]}>
            {zh
              ? '此处仅汇总任务。请前往来源会话回复或跟进。'
              : 'Open the source chat to reply or follow up.'}
          </Text>
        )}
      </ScrollView>
      {!scoped && (
        <View
          style={[
            s.row,
            {
              gap: 10,
              paddingHorizontal: 18,
              paddingBottom: Math.max(16, bottom),
              paddingTop: 12,
              borderTopWidth: StyleSheet.hairlineWidth,
              borderColor: t.line,
            },
          ]}
        >
          {canCancel && (
            <Tap
              nativeID="cancelTask"
              label={cancel}
              disabled={busy || lookup}
              onPress={() => actions.cancelTask?.(task)}
              style={[s.action, { flex: 1, backgroundColor: t.dim }]}
            >
              <Text style={{ color: t.ink, fontWeight: '500' }}>{cancel}</Text>
            </Tap>
          )}
          <Tap
            nativeID={canFollow ? 'followTask' : 'openOrigin'}
            onPress={() => (canFollow ? onFollow(task) : onSource(task))}
            label={canFollow ? follow : go}
            style={[s.action, { flex: 1, backgroundColor: t.accent }]}
          >
            <Text style={{ color: t.onAccent, fontWeight: '600' }}>{canFollow ? follow : go}</Text>
          </Tap>
        </View>
      )}
    </View>
  )
}

export function LiveTasks(props: TaskProps) {
  const { view, zh, filter, onFilter, onTask, onSource, onCreate, detail, bottom, top } = props
  const t = useTheme()
  const narrow = useWindowDimensions().width < 365
  const [tab, setTab] = useState(0)
  const [collapsed, setCollapsed] = useState<number[]>([])
  const [search, setSearch] = useState<string>()
  const [sourceId, selectSource] = useState<string>()
  const [picking, pick] = useState(false)
  if (detail) return <Detail {...props} detail={detail} />
  const query = search?.trim().toLowerCase()
  const all = zh ? '全部来源' : 'All sources'
  const lanes = phaseNames(zh)
  const labels = zh ? ['当前任务', '已结束', '已归档'] : ['Current', 'Ended', 'Archived']
  const counts = new Map<string, number>()
  const index = new Map<string, number>()
  for (const [i, task] of view.tasks.entries()) {
    index.set(task.id, i)
    const key = task.roomId ?? 'cobot'
    counts.set(key, (counts.get(key) ?? 0) + 1)
  }
  const selected = sourceId && counts.has(sourceId) ? sourceId : undefined
  const list = view.tasks.filter((task) => {
    if (selected && selected !== (task.roomId ?? 'cobot')) return false
    return (
      !query ||
      [
        task.title,
        task.summary,
        source(view, task.roomId, zh),
        ...projects(view, task).map((p) => p.name),
      ].some((v) => v?.toLowerCase().includes(query))
    )
  })
  const result = list
    .filter((task) => bucket(task) === tab && (filter < 0 || phase(task) === filter))
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  const title = selected ? source(view, selected, zh) : all
  const searchLabel = zh ? '搜索任务、来源或工作区' : 'Search tasks, sources or projects'
  function choose(id?: string) {
    selectSource(id)
    pick(false)
  }
  function row(task: LiveTask, i: number) {
    const spaces = projects(view, task)
      .map((p) => p.name)
      .join(' · ')
    const summary = task.summary !== task.title ? task.summary : undefined
    const key = index.get(task.id)
    return (
      <View key={task.id} style={{ paddingBottom: 3 }}>
        {i > 0 && <Rule />}
        <Tap
          nativeID={'task-' + key}
          label={task.title}
          onPress={() => onTask(task)}
          style={{ paddingTop: i > 0 || tab ? 13 : 2, gap: 5, minHeight: 40, justifyContent: 'center' }}
        >
          <View style={[s.between, { gap: 10 }]}>
            <Text numberOfLines={2} style={[s.label, { color: t.ink, flex: 1 }]}>
              {task.title}
            </Text>
            <Text style={{ color: t.quiet, fontSize: 12 }}>{time(task.updatedAt, zh)}</Text>
          </View>
          {!!summary && (
            <Text numberOfLines={2} style={{ fontSize: 14, lineHeight: 20, color: t.sub }}>
              {summary}
            </Text>
          )}
        </Tap>
        <View style={[s.between, { gap: 10 }]}>
          <Source task={task} view={view} zh={zh} onSource={onSource} nativeID={'source-' + key} />
          {!!spaces && (
            <View style={[s.row, { gap: 4, flexShrink: 1 }]}>
              <Icon name="folders" color={t.quiet} size={13} />
              <Text numberOfLines={1} style={{ color: t.sub, fontSize: 12, flexShrink: 1 }}>
                {spaces}
              </Text>
            </View>
          )}
        </View>
      </View>
    )
  }
  return (
    <View style={{ flex: 1 }}>
      <Header
        back={props.nested ? props.back : undefined}
        zh={zh}
        title={
          <View style={[s.row, { gap: 7 }]}>
            <Text
              accessibilityRole="header"
              style={{ fontSize: narrow ? 21 : 23, color: t.ink, fontWeight: '700' }}
            >
              {zh ? '任务中心' : 'Tasks'}
            </Text>
            <Tap
              nativeID="taskSources"
              label={title}
              onPress={() => pick(true)}
              style={[s.row, { minHeight: 44, gap: 3, flexShrink: 1 }]}
            >
              <Text numberOfLines={1} style={{ color: t.sub, fontSize: 13, flexShrink: 1 }}>
                {title}
              </Text>
              <Icon name="down" color={t.sub} size={14} />
            </Tap>
          </View>
        }
        tools={
          <>
            <Tool
              nativeID="taskSearch"
              icon={search === undefined ? 'search' : 'x'}
              label={search === undefined ? searchLabel : zh ? '关闭搜索' : 'Close search'}
              press={() => setSearch(search === undefined ? '' : undefined)}
            />
            {onCreate && view.role === 'control' && view.permissions?.sendCoBot !== false && (
              <Tool
                nativeID="newTask"
                icon="plus"
                label={zh ? '新建任务' : 'New task'}
                solid
                press={onCreate}
              />
            )}
          </>
        }
      />
      {search !== undefined && (
        <TextInput
          autoFocus
          value={search}
          onChangeText={setSearch}
          accessibilityLabel={searchLabel}
          placeholder={searchLabel}
          placeholderTextColor={t.quiet}
          style={{
            marginHorizontal: 18,
            marginBottom: 5,
            paddingHorizontal: 13,
            height: 44,
            borderRadius: 13,
            color: t.ink,
            fontSize: 15,
            backgroundColor: t.dim,
          }}
        />
      )}
      <View
        accessibilityRole="tablist"
        style={[
          s.row,
          {
            marginHorizontal: 18,
            gap: narrow ? 12 : 23,
            borderBottomWidth: StyleSheet.hairlineWidth,
            borderColor: t.line,
          },
        ]}
      >
        {labels.map((label, i) => {
          const active = tab === i
          const count = list.filter((task) => bucket(task) === i).length
          return (
            <Tap
              key={i}
              nativeID={'taskTab-' + i}
              label={label + ' ' + count}
              selected={active}
              onPress={() => {
                setTab(i)
                onFilter(-1)
              }}
              style={[s.row, { minHeight: 46, gap: 5, flexShrink: 1 }]}
            >
              <Text
                numberOfLines={1}
                adjustsFontSizeToFit
                style={{
                  color: active ? t.ink : t.sub,
                  fontWeight: active ? '600' : '500',
                  fontSize: 14,
                  flexShrink: 1,
                }}
              >
                {label}
              </Text>
              <Count active={active} count={count} />
              {active && (
                <View
                  style={{
                    position: 'absolute',
                    left: 0,
                    right: 0,
                    bottom: 0,
                    height: 2.5,
                    borderRadius: 2,
                    backgroundColor: t.ink,
                  }}
                />
              )}
            </Tap>
          )
        })}
      </View>
      <Scene route={tab}>
        <ScrollView
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingHorizontal: 18, paddingBottom: 24, paddingTop: 4 }}
        >
          {filter >= 0 && (
            <Tap
              label={zh ? '清除筛选' : 'Clear filter'}
              onPress={() => onFilter(-1)}
              style={[
                s.row,
                {
                  alignSelf: 'flex-start',
                  minHeight: 40,
                  marginTop: 6,
                  gap: 5,
                  paddingHorizontal: 11,
                  borderRadius: 12,
                  backgroundColor: t.dim,
                },
              ]}
            >
              <Text style={{ fontSize: 13, color: t.ink }}>{lanes[filter]}</Text>
              <Icon name="x" size={14} color={t.ink} />
            </Tap>
          )}
          {!result.length ? (
            <View style={[s.center, { paddingVertical: 68, gap: 11 }]}>
              <Icon name="checkList" color={t.quiet} size={28} />
              <Text style={{ color: t.sub }}>
                {query || selected
                  ? zh
                    ? '没有匹配的任务'
                    : 'No matching tasks'
                  : zh
                    ? '暂无任务'
                    : 'No tasks'}
              </Text>
            </View>
          ) : tab ? (
            result.map(row)
          ) : (
            [0, 1, 2].map((lane) => {
              const items = result.filter((task) => phase(task) === lane)
              if (!items.length) return null
              const closed = collapsed.includes(lane)
              return (
                <View key={lane}>
                  <Tap
                    label={lanes[lane] + ' ' + items.length}
                    nativeID={'lane-' + lane}
                    onPress={() =>
                      setCollapsed(closed ? collapsed.filter((v) => v !== lane) : [...collapsed, lane])
                    }
                    style={[s.row, { minHeight: 48, gap: 7 }]}
                  >
                    <Icon
                      name={lane === 0 ? 'attention' : lane === 1 ? 'running' : 'waiting'}
                      size={17}
                      color={lane === 0 ? t.orange : t.ink}
                    />
                    <Text style={{ fontSize: 14, color: t.ink, fontWeight: '600' }}>{lanes[lane]}</Text>
                    <Count count={items.length} waiting={lane === 0} />
                    <View style={{ flex: 1 }} />
                    <Icon name={closed ? 'next' : 'down'} size={15} color={t.sub} />
                  </Tap>
                  <Fold open={!closed}>{items.map(row)}</Fold>
                  <Rule />
                </View>
              )
            })
          )}
        </ScrollView>
      </Scene>
      {picking && (
        <LiveSheet
          title={zh ? '筛选来源' : 'Filter by source'}
          zh={zh}
          top={top}
          bottom={bottom}
          close={() => pick(false)}
        >
          <Row
            icon="layers"
            label={all}
            sub={String(view.tasks.length)}
            selected={!selected}
            press={() => choose()}
          />
          {[...counts].map(([id, count]) => (
            <Row
              key={id}
              icon={<Portrait view={view} roomId={id} size={26} />}
              label={source(view, id, zh)}
              sub={String(count)}
              selected={selected === id}
              press={() => choose(id)}
            />
          ))}
        </LiveSheet>
      )}
    </View>
  )
}
