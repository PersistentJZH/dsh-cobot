import React, { useEffect, useState } from 'react'
import { BackHandler, KeyboardAvoidingView, Platform } from 'react-native'
import { randomUUID } from 'expo-crypto'
import { LiveScreen, type LiveContext, type LiveMessage, type LiveView } from './LiveScreen'
import { RelayScreen } from './RelayScreen'
import { number, tasks, usage, workspaces } from './sample'
import { Theme, palette } from './ui'

// The Expo preview and connected clients use one UI. Keep demo messages,
// permissions and task changes here, outside both production web builds.
function sample(): LiveView {
  const now = Date.now()
  const day = new Date(now)
  const projects = workspaces.map(({ name }, i) => ({ id: 'preview-' + i, name }))
  const state = { 待确认: 'waiting', 进行中: 'running', 已完成: 'complete', 已取消: 'cancelled' }
  const messages: LiveMessage[] = []
  for (const i of [2, 1, 0]) {
    const context = { workspaceId: projects[i].id, threadId: randomUUID() }
    const at = now - (i + 1) * 120_000
    messages.push(
      { ...context, role: 'user', text: '今天的开发进度怎么样了？', at },
      { ...context, role: 'assistant', text: tasks[i].detail, at: at + 60_000 },
    )
  }
  const days = usage('近 7 天').points.map((value, i) => {
    const date = new Date(Date.UTC(day.getFullYear(), day.getMonth(), day.getDate() + i - 6))
    const input = Math.round(value * 0.78)
    return { date: date.toISOString().slice(0, 10), input, output: value - input, reports: 5 + i }
  })
  return {
    role: 'control',
    messages,
    draft: '',
    running: false,
    expiresAt: now + 3_600_000,
    workspaces: projects,
    stats: { workspaces: projects.length, days },
    tasks: tasks.map((task) => ({
      id: String(task.id),
      title: task.title,
      status: state[task.state],
      summary: task.detail,
      workspaceIds: [projects[task.workspace].id],
      cancellable: task.state === '进行中',
    })),
  }
}

export function Design({
  dark,
  toggle,
  top,
  bottom,
}: {
  dark: boolean
  toggle: () => void
  width: number
  top: number
  bottom: number
}) {
  const [relay, connect] = useState(false)
  const [view, update] = useState(sample)
  const [clearDraft, clear] = useState(0)
  useEffect(() => {
    if (!relay || Platform.OS !== 'android') return
    const sub = BackHandler.addEventListener('hardwareBackPress', () => {
      connect(false)
      return true
    })
    return () => sub.remove()
  }, [relay])

  function send(text: string, context?: LiveContext) {
    const scope = view.tasks.filter(
      (task) => !context?.workspaceId || task.workspaceIds?.includes(context.workspaceId),
    )
    const task = scope.find((item) => text.includes(item.title))
    const answer =
      task?.status === 'cancelled'
        ? '这项任务已取消。'
        : (task?.summary ??
          (/用量|消耗|token/i.test(text)
            ? '今天的示例用量是 ' + number(usage('今天').total) + ' Token。'
            : /日报|进展|任务|确认|进度/.test(text)
              ? scope.map((item) => item.summary).join(' ')
              : '这是本地设计预览，消息没有发给电脑。你可以问我今天的任务进展或 Token 用量。'))
    const at = Date.now()
    update((old) => ({
      ...old,
      messages: [
        ...old.messages,
        { ...context, role: 'user', text: text.trim(), at },
        { ...context, role: 'assistant', text: answer, at },
      ],
    }))
    clear((n) => n + 1)
  }

  return (
    <Theme.Provider value={palette(dark)}>
      {relay ? (
        <RelayScreen top={top} bottom={bottom} onExit={() => connect(false)} toggle={toggle} />
      ) : (
        <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <LiveScreen
            view={view}
            host="MacBook Pro"
            top={top}
            bottom={bottom}
            zh
            toggle={toggle}
            busy={false}
            notice=""
            lookup={false}
            clearDraft={clearDraft}
            connectDemo={() => connect(true)}
            actions={{
              send,
              newThreadId: randomUUID,
              lookup: () => {},
              logout: () => {},
              cancelTask: ({ id }) =>
                update((old) => ({
                  ...old,
                  tasks: old.tasks.map((task) =>
                    task.id !== id
                      ? task
                      : {
                          ...task,
                          status: 'cancelled',
                          cancellable: false,
                          summary: '这项示例任务已取消。',
                        },
                  ),
                })),
            }}
          />
        </KeyboardAvoidingView>
      )}
    </Theme.Provider>
  )
}
