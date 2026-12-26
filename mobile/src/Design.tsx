import React, { useRef, useState } from 'react'
import { KeyboardAvoidingView, Platform } from 'react-native'
import { randomUUID } from 'expo-crypto'
import { LiveScreen, type LiveContext, type LiveMessage, type LiveRoom, type LiveView } from './LiveScreen'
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
    avatar: { name: '小助手' },
    permissions: {
      cobot: true,
      crew: true,
      sendCoBot: true,
      sendSession: true,
      cancelReply: false,
      cancelTask: true,
      fullAccess: false,
    },
    sessionsEnabled: true,
    rooms: [
      {
        id: 'product',
        type: 'group',
        name: '产品研发群',
        members: ['research', 'web', 'test', 'design'],
        at: now - 5 * 60000,
        preview: '小研：已复现断网重连后笔记重复的问题。',
        workspaceIds: ['preview-1'],
      },
      {
        id: 'research',
        type: 'direct',
        name: '小研',
        role: '研究分析',
        avatar: 1,
        at: now - 13 * 60000,
        preview: tasks[4].detail,
        workspaceIds: ['preview-1'],
      },
      {
        id: 'web',
        type: 'direct',
        name: '小栈',
        role: '前端开发',
        avatar: 2,
        at: now - 26 * 60000,
        preview: tasks[2].detail,
        workspaceIds: ['preview-2'],
      },
      {
        id: 'studio',
        type: 'group',
        name: '设计协作群',
        members: ['design', 'web', 'test', 'research'],
        at: now - 49 * 60000,
        preview: '小白：已更新深色模式下的按钮和输入框。',
        workspaceIds: ['preview-2'],
      },
      {
        id: 'test',
        type: 'direct',
        name: '小羽',
        role: '测试工程',
        avatar: 3,
        at: now - 86400000,
        preview: '测试清单已经整理好，共 24 个用例。',
        workspaceIds: ['preview-0'],
      },
      {
        id: 'design',
        type: 'direct',
        name: '小白',
        role: '交互设计',
        avatar: 5,
        at: now - 86460000,
        preview: '图标已统一为 24 像素。',
        workspaceIds: ['preview-2'],
      },
    ],
    draft: '',
    running: false,
    expiresAt: null,
    workspaces: projects,
    stats: { workspaces: projects.length, days },
    tasks: [
      ...tasks.map((task, i) => ({
        roomId: [undefined, 'product', 'web', undefined, 'research'][i],
        updatedAt: now - (i + 1) * 120000,
        id: String(task.id),
        title: task.title,
        status: state[task.state],
        summary: task.detail,
        workspaceIds: [projects[task.workspace].id],
        cancellable: false,
      })),
      {
        id: 'follow',
        title: '跟进新版发布计划',
        stage: 'following',
        status: 'active',
        summary: '今天 16:00 检查测试结果，再汇总发布前的待办。',
        workspaceIds: ['preview-0'],
      },
      {
        id: 'test',
        title: '手机访问回归测试',
        status: 'running',
        summary: '已通过 18 项，正在验证断线重连。',
        cancellable: true,
        workspaceIds: ['preview-0'],
      },
      {
        id: 'archived',
        title: '统一图标规范',
        roomId: 'design',
        archived: true,
        status: 'complete',
        workspaceIds: ['preview-2'],
      },
    ],
  }
}

export function Design({ dark, top, bottom }: { dark: boolean; width: number; top: number; bottom: number }) {
  const [relay, connect] = useState(false)
  const [view, update] = useState(sample)
  const [clearDraft, clear] = useState(0)
  const transcripts = useRef(new Map<string, LiveMessage[]>())
  function read(id: string) {
    const existing = transcripts.current.get(id)
    if (existing) return existing
    const room = view.rooms?.find((r) => r.id === id)
    const task = view.tasks.find((t) => t.roomId === id)
    const rows: LiveMessage[] = room
      ? [
          ...(task ? [{ role: 'user' as const, text: task.title, taskId: task.id }] : []),
          ...(room.preview
            ? [
                {
                  role: 'assistant' as const,
                  text: room.preview.replace(/^.+?：/, ''),
                  senderId: room.members?.[0] ?? id,
                  at: room.at,
                },
              ]
            : []),
        ]
      : [{ role: 'assistant', text: '已整理回归测试清单。' }]
    transcripts.current.set(id, rows)
    return rows
  }
  function create(room: LiveRoom) {
    update((old) => ({ ...old, rooms: [{ ...room, at: Date.now() }, ...(old.rooms ?? [])] }))
    return { status: 'accepted' as const, roomId: room.id }
  }
  function send(text: string, context?: LiveContext, saveTask?: boolean) {
    const assigned = text.startsWith('请创建并执行任务 ')
    if (saveTask || assigned) {
      const id = randomUUID()
      update((old) => ({
        ...old,
        tasks: [
          {
            id,
            title: text.replace(/^请创建并执行任务 /, ''),
            status: saveTask ? 'waiting' : 'running',
            stage: saveTask ? 'proposed' : undefined,
            cancellable: !saveTask,
            updatedAt: Date.now(),
            workspaceIds: context?.workspaceId ? [context.workspaceId] : [],
          },
          ...old.tasks,
        ],
      }))
      if (saveTask) {
        clear((n) => n + 1)
        return
      }
    }
    const scope = view.tasks.filter(
      (task) => !context?.workspaceId || task.workspaceIds?.includes(context.workspaceId),
    )
    const task = scope.find((item) => text.includes(item.title))
    const answer = assigned
      ? '已接收任务，正在整理执行步骤。'
      : task?.status === 'cancelled'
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
        <RelayScreen top={top} bottom={bottom} onExit={() => connect(false)} />
      ) : (
        <KeyboardAvoidingView style={{ flex: 1 }} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
          <LiveScreen
            view={view}
            host="MacBook Pro"
            top={top}
            bottom={bottom}
            zh
            busy={false}
            notice=""
            lookup={false}
            clearDraft={clearDraft}
            connectDemo={() => connect(true)}
            actions={{
              send,
              room: async (id) => ({ messages: [...read(id)], running: false }),
              createBot: async (bot) => create({ ...bot, id: randomUUID(), type: 'direct' }),
              createGroup: async (group) => create({ ...group, id: randomUUID(), type: 'group' }),
              sendRoom: async (id, text, taskId) => {
                const room = view.rooms?.find((r) => r.id === id)
                const at = Date.now()
                const senderId =
                  room?.members?.find((i) =>
                    text.includes('@' + view.rooms?.find((b) => b.id === i)?.name),
                  ) ??
                  room?.members?.[0] ??
                  id
                const assigned = text.includes('请创建并执行任务 ')
                const link = assigned ? randomUUID() : taskId
                const preview = assigned
                  ? '已接收任务，正在整理执行步骤。'
                  : (view.tasks.find((t) => t.id === taskId)?.summary ?? '收到。这条消息保存在本地示例中。')
                read(id).push(
                  { role: 'user', text, at, taskId: link },
                  { role: 'assistant', senderId, text: preview, at },
                )
                update((old) => ({
                  ...old,
                  rooms: old.rooms?.map((r) => (r.id === id ? { ...r, preview, at } : r)),
                  tasks:
                    assigned && link
                      ? [
                          {
                            id: link,
                            title: text.split('请创建并执行任务 ').at(-1)!,
                            status: 'running',
                            roomId: id,
                            updatedAt: at,
                            workspaceIds: room?.workspaceIds,
                          },
                          ...old.tasks,
                        ]
                      : old.tasks,
                }))
                return 'accepted'
              },
              sessions: async (workspaceId) => ({
                sessions: [{ id: 'dsh-' + workspaceId, title: '回归测试清单', running: false }],
              }),
              session: async (_, id) => ({
                title: '回归测试清单',
                messages: [...read(id)],
                running: false,
                writable: true,
              }),
              sendSession: async (_, id, text) => {
                read(id).push(
                  { role: 'user', text },
                  { role: 'assistant', text: '已在此示例会话中记录你的要求。' },
                )
                return 'accepted'
              },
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
