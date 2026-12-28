import type { LiveTask } from './LiveOverview'

// The room can still be preparing a report or waiting for the owner after
// every project has finished. Its phase takes precedence over project status.
export function phase(task: LiveTask) {
  if (task.archived) return 4
  if (task.phase) {
    if (['waiting', 'awaiting_user', 'report_failed'].includes(task.phase)) return 0
    return ['complete', 'delivered', 'cancelled', 'failed'].includes(task.phase) ? 3 : 1
  }
  if (task.status === 'cancelled') return 3
  if (
    task.stage === 'proposed' ||
    ['waiting', 'blocked', 'paused', 'resume_required', 'uncertain'].includes(task.status)
  )
    return 0
  if (['running', 'stopping', 'queued', 'creating'].includes(task.status)) return 1
  if (task.stage === 'following') return 2
  return task.status === 'active' && !['ignored', 'resolved'].includes(task.stage ?? '') ? 1 : 3
}

export const phaseNames = (zh: boolean) =>
  zh
    ? ['待我处理', '进行中', '跟进中', '已结束', '已归档']
    : ['Needs me', 'Running', 'Following', 'Ended', 'Archived']

export function taskLabel(task: LiveTask, zh: boolean) {
  const lane = phase(task)
  if (lane === 3) {
    switch (task.phase || task.status) {
      case 'failed': return zh ? '失败' : 'Failed'
      case 'cancelled': return zh ? '已取消' : 'Cancelled'
      case 'complete':
      case 'delivered':
      case 'completed': return zh ? '已完成' : 'Completed'
    }
  }
  return phaseNames(zh)[lane]
}

// Older desktops supported references only in direct bot conversations.
export function canQuote(task: LiveTask, workspaceId?: string) {
  if (task.archived) return false
  if (task.roomId) return task.canReference !== false
  return task.canReference === true && (!workspaceId || !!task.workspaceIds?.includes(workspaceId))
}
