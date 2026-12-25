/** Isolated design fixtures. Nothing in this preview reads or writes a DSH profile. */
export const workspaces = [
  { name: 'CoBot', mark: 'cobot', memory: true, summary: '个人助手与跨项目记忆' },
  { name: 'Pocket Notes', mark: 'leaves', memory: true, summary: '移动笔记与多端同步' },
  { name: 'Studio Web', mark: 'prism', memory: false, summary: '作品集与设计系统' },
] as const

export type TaskState = '待确认' | '进行中' | '已完成' | '已取消'
export type Task = {
  id: number
  workspace: number
  title: string
  state: TaskState
  time: string
  detail: string
  steps: string[]
}

export const tasks: Task[] = [
  {
    id: 1,
    workspace: 0,
    title: '核对版本更新说明',
    state: '待确认',
    time: '2 分钟前',
    detail: '已整理 6 条更新记录。发布前，需要你在电脑上确认手机访问功能的说明。',
    steps: ['对比上个版本的改动', '整理中文版更新说明', '在电脑上确认发布内容'],
  },
  {
    id: 2,
    workspace: 1,
    title: '检查多端同步问题',
    state: '进行中',
    time: '8 分钟前',
    detail: '已复现从飞行模式恢复后笔记重复的问题，正在核对离线修改的合并顺序。',
    steps: ['复现断网重连场景', '核对离线修改顺序', '补充同步回归测试'],
  },
  {
    id: 3,
    workspace: 2,
    title: '优化首页加载速度',
    state: '进行中',
    time: '16 分钟前',
    detail: '首屏大图占用了大部分加载时间。正在生成不同尺寸的图片，随后会重新测量首屏时间。',
    steps: ['记录首屏加载时间', '生成响应式图片', '对比优化前后的结果'],
  },
  {
    id: 4,
    workspace: 0,
    title: '整理本周项目记忆',
    state: '已完成',
    time: '昨天',
    detail: '合并了 3 条重复的项目约定，保留了每条约定的来源。',
    steps: ['检查重复约定', '合并相同内容', '确认来源可追溯'],
  },
  {
    id: 5,
    workspace: 1,
    title: '整理离线编辑反馈',
    state: '已完成',
    time: '昨天',
    detail: '共整理 8 条反馈，其中 3 条与断网后重连有关。',
    steps: ['汇总用户反馈', '按问题分类', '输出反馈简报'],
  },
]

export const periods = ['今天', '近 7 天', '近 30 天'] as const
export type Period = (typeof periods)[number]

// Daily observations are in hundreds of tokens. Delegated project work is separate.
const days = [
  174, 201, 340, 221, 283, 166, 248, 301, 389, 310, 433, 226, 292, 178, 204, 255, 392, 407, 215, 329, 174,
  344, 202, 219, 373, 256, 428, 322, 405, 486,
]
const today = [31, 4, 0, 0, 0, 0, 9, 42, 164, 236]
const sampleDate = Date.UTC(2026, 11, 23)
export const number = (v: number) => String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
export const projectUsage = [24300, 14580, 9720]

export function usage(period: Period) {
  const now = period === '今天'
  const week = period === '近 7 天'
  const points = (now ? today : days.slice(week ? -7 : -30)).map((v) => v * 100)
  const total = points.reduce((a, b) => a + b, 0)
  const labels = points.map((_, i) => {
    if (now) return i + ' 时'
    const daysAgo = points.length - i - 1
    const date = new Date(sampleDate - daysAgo * 86400000)
    return date.getUTCMonth() + 1 + '/' + date.getUTCDate()
  })
  const memory = now ? 12400 : week ? 65200 : 214800
  const todayTotal = projectUsage.reduce((a, b) => a + b, 0)
  const byProject = projectUsage.map((v) => Math.round((v * total) / todayTotal))
  return {
    labels,
    points,
    total,
    byProject,
    memory,
    assistant: total - memory,
    delegated: now ? 18000 : week ? 99600 : 373900,
    cache: now ? 82 : week ? 79 : 76,
  }
}
