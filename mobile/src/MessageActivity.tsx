import React, { useState } from 'react'
import { Text, View } from 'react-native'
import { Icon } from './art'
import type { LiveTask } from './LiveOverview'
import type { ToolCalls } from './LiveScreen'
import { phase, taskLabel } from './task-state'
import { Tap, styles as s, useTheme } from './ui'

// Keep the desktop vocabulary without bundling the desktop locale catalogs.
const operations: Record<string, [string, string]> = {
  shell: ['运行命令', 'Running a command'],
  read: ['读取文件', 'Reading files'],
  edit: ['编辑文件', 'Editing files'],
  search: ['搜索资料', 'Searching'],
  team: ['团队协作', 'Coordinating agents'],
  test: ['运行测试', 'Running tests'],
  task_pause: ['暂停委派', 'Task pause'],
  task_results: ['核对任务成果', 'Check task results'],
  task_read: ['读取任务回执', 'Read task receipts'],
  task_await_user: ['等待你决定', 'Wait for your decision'],
  task_wait: ['等待项目结果', 'Wait for project results'],
  task_cleanup: ['整理任务资源', 'Clean up task resources'],
  task_save: ['保存待办', 'Saving a to-do'],
  web_search: ['搜索网页', 'Web search'],
  web_fetch: ['读取网页', 'Web fetch'],
  memory_search: ['检索记忆', 'Memory search'],
  conversation_search: ['搜索对话', 'Conversation search'],
  memory_read: ['读取记忆', 'Memory lookup'],
  memory_note: ['更新记忆便签', 'Memory note update'],
  memory_skill: ['查阅技能', 'Skill lookup'],
  cobot_crew: ['管理助手与群聊', 'Manage bots and groups'],
  cobot_workspace: ['查看工作区', 'Workspace lookup'],
  cobot_connector: ['访问已连接的应用', 'Connected app tool'],
  cobot_task: ['处理项目任务', 'Project task tool'],
  task_review: ['准备审阅变更', 'Prepare review'],
  task_accept: ['接手任务', 'Accept task'],
  task_ignore: ['忽略任务', 'Ignore task'],
  task_resolve: ['标记已解决', 'Mark resolved'],
  task_later: ['延后提醒', 'Defer reminder'],
  task_follow: ['持续跟进', 'Track task'],
  task_combine: ['关联任务', 'Combine tasks'],
  task_history: ['查找归档', 'Search archives'],
  task_restore: ['移回工作区', 'Restore task'],
  task_list: ['查看任务列表', 'Task list lookup'],
  task_start: ['创建任务', 'Task creation'],
  task_delegate: ['委派任务', 'Task delegation'],
  task_integrate: ['集成任务成果', 'Task integration'],
  task_status: ['查看任务状态', 'Task status check'],
  task_stop: ['停止委派', 'Stop request'],
  task_continue: ['继续委派', 'Follow-up assignment'],
  task_resume: ['恢复任务', 'Task resumption'],
  task_supplement: ['补充任务要求', 'Adding instructions to a task'],
  task_finish: ['结束任务', 'Task completion'],
  task_cancel: ['取消任务', 'Task cancellation'],
  task_plan: ['更新计划', 'Plan update'],
  cobot_schedule: ['管理定时任务', 'Schedule tool'],
  cobot_notify: ['处理通知', 'Notification tool'],
  other: ['调用工具', 'Tool'],
  file: ['读取文件', 'Read file'],
  directory: ['查看目录', 'List directory'],
}

const states = {
  complete: ['已完成', 'Completed'],
  running: ['进行中', 'Running'],
  failed: ['失败', 'Failed'],
  waiting: ['等待中', 'Waiting'],
  ended: ['已中断', 'Interrupted'],
}

type CallsProps = ToolCalls & {
  zh: boolean
  title?: string
  status?: string
  onExpand: () => void
}

export function Calls({ steps, stepCount, title, status, zh, onExpand }: CallsProps) {
  const t = useTheme()
  const [shown, setShown] = useState(0)
  if (!steps.length) return null
  const count = Math.max(stepCount ?? 0, steps.length)
  const label = zh ? count + ' 次工具调用' : count + (count === 1 ? ' tool call' : ' tool calls')
  const start = Math.max(0, steps.length - shown)
  const active = steps.some(step => step.status === 'running')
  const lang = zh ? 0 : 1
  return (
    <View>
      <Tap
        label={title ? title + ' · ' + label : label}
        expanded={!!shown}
        onPress={() => {
          if (!shown) onExpand()
          setShown(shown ? 0 : 8)
        }}
        style={[s.row, { minHeight: 42, gap: 6, alignSelf: 'flex-start', maxWidth: '100%' }]}
      >
        <Icon name={active ? 'running' : title ? 'branch' : 'plug'} color={t.sub} size={16} />
        {!!title && <Text numberOfLines={1} style={[s.sub, { color: t.sub, flexShrink: 1 }]}>{title}</Text>}
        <Text style={[s.sub, { color: t.sub, fontWeight: '500' }]}>{label}</Text>
        {active && <Text style={[s.sub, { color: t.positive }]}>{states.running[lang]}</Text>}
        {!active && status === 'failed' && <Text style={[s.sub, { color: t.orange }]}>{states.failed[lang]}</Text>}
        <Icon name={shown ? 'down' : 'right'} size={14} color={t.sub} />
      </Tap>
      {!!shown && (
        <View style={{ borderRadius: 13, backgroundColor: t.dim, paddingHorizontal: 12, paddingVertical: 6 }}>
          {count > steps.length && (
            <Text style={[s.sub, { color: t.sub, marginVertical: 6 }]}>
              {zh ? '仅保留最近 ' + steps.length + ' 次调用' : 'Only the last ' + steps.length + ' calls are available'}
            </Text>
          )}
          {start > 0 && (
            <Tap
              label={zh ? '显示更早的调用' : 'Show earlier calls'}
              onPress={() => { onExpand(); setShown(shown + 20) }}
              style={[s.center, { minHeight: 44 }]}
            >
              <Text style={[s.sub, { fontWeight: '600', color: t.ink }]}>
                {zh ? '显示更早的调用' : 'Show earlier calls'}
              </Text>
            </Tap>
          )}
          {steps.slice(start).map(({ name, status, detail }, i) => {
            const key = name === 'cobot_task' && detail ? 'task_' + detail : detail ?? name
            const title = (operations[key] ?? operations[name])?.[lang]
            const color = status === 'failed' || status === 'waiting' ? t.orange : status === 'running' ? t.positive : t.sub
            return (
              <View key={i} style={[s.row, { gap: 10, paddingVertical: 7, minHeight: 36 }]}>
                <Text style={[s.sub, { color: t.quiet, minWidth: 20, fontVariant: ['tabular-nums'] }]}>
                  {count - steps.length + start + i + 1}
                </Text>
                <View style={{ flex: 1, gap: 1 }}>
                  <Text selectable style={{ color: t.ink, fontSize: 14 }}>{title || name}</Text>
                  {!!title && name !== 'other' && name !== title && (
                    <Text selectable style={{ color: t.sub, fontSize: 12 }}>{name}</Text>
                  )}
                </View>
                <Text style={[s.sub, { color }]}>{states[status]?.[lang]}</Text>
              </View>
            )
          })}
        </View>
      )}
    </View>
  )
}

type TaskProps = {
  task: LiveTask
  zh: boolean
  onTask: (task: LiveTask) => void
  quote?: (task: LiveTask) => void
}

export function TaskActions({ task, zh, onTask, quote }: TaskProps) {
  const t = useTheme()
  const view = zh ? '查看任务' : 'View task'
  const reference = zh ? '引用任务' : 'Quote task'
  const action = { minHeight: 44, gap: 5 }
  return (
    <View style={{ marginTop: 2 }}>
      <Text numberOfLines={1} style={[s.sub, { color: t.sub }]}>{task.title}</Text>
      <View style={[s.row, { columnGap: 18, flexWrap: 'wrap' }]}>
        <Tap label={view} onPress={() => onTask(task)} style={[s.row, action]}>
          <Icon name="checkList" color={t.sub} size={17} />
          <Text style={{ fontSize: 14, fontWeight: '500', color: t.sub }}>{view}</Text>
          <Icon name="right" size={14} color={t.sub} />
          <Text style={[s.sub, { marginLeft: 3, color: phase(task) === 0 ? t.orange : t.sub }]}>
            {taskLabel(task, zh)}
          </Text>
        </Tap>
        {!!quote && (
          <Tap label={reference} onPress={() => quote(task)} style={[s.row, action]}>
            <Icon name="reply" color={t.ink} size={16} />
            <Text style={{ fontSize: 14, color: t.ink, fontWeight: '500' }}>{reference}</Text>
          </Tap>
        )}
      </View>
    </View>
  )
}
