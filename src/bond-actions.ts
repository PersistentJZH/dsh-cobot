// Keep owner actions distinct from both human speech and assistant replies.
// Titles, project paths and external content stay out of the action record.
export type TaskAction = {
  taskId: string
  action: 'cancel' | 'stop' | 'pause' | 'resume' | 'ignore' | 'resolve' | 'later' | 'follow' |
    'cleanup' | 'restore' | 'merge' | 'discard' | 'cleanTree' | 'integrate' | 'dispatch'
  source: 'panel' | 'pet' | 'chat'
  sessionId?: string
  status: string
  completed?: number
  archived?: boolean
  wasFollowing?: boolean
  worktrees?: number
  branches?: number
}

export function actionText(change: TaskAction, zh: boolean) {
  const { action, status, completed, archived, worktrees, branches } = change
  switch (action) {
    case 'cancel': {
      const keep = completed ? (zh ? ` 已保留 ${completed} 项已完成的结果。` :
        ` Kept ${completed} completed ${completed === 1 ? 'result' : 'results'}.`) : ''
      return (status === 'stopping'
        ? zh ? '已请求取消，正在等待执行中的任务停止。' : 'Cancellation requested. Waiting for running assignments to stop.'
        : zh ? '已取消任务。' : 'Task cancelled.') + keep
    }
    case 'stop': return status === 'stopping'
      ? zh ? '正在停止这项工作。' : 'Stopping this assignment.'
      : zh ? '已停止这项工作，已有改动会保留。' : 'Assignment stopped. Existing changes are retained.'
    case 'pause': return zh ? '已暂停后续轮次，当前轮次可以正常结束。' : 'Further rounds paused. The current round can finish.'
    case 'resume': return zh ? '已恢复执行。' : 'Assignment resumed.'
    case 'ignore': return change.wasFollowing === false ? (zh ? '已忽略。' : 'Ignored this item.')
      : zh ? '已停止跟进。' : 'Stopped tracking this item.'
    case 'resolve': return zh ? '已标记为已处理。' : 'Marked as resolved.'
    case 'later': return zh ? '已推迟到明天提醒。' : 'Snoozed until tomorrow.'
    case 'follow': return zh ? '已加入跟进。' : 'Added to follow-up.'
    case 'restore': return zh ? '已从归档恢复，未重新执行。' : 'Restored from the archive without restarting work.'
    case 'dispatch': return zh ? '已交给指定工作区执行。' : 'Assigned to the selected workspace.'
    case 'integrate': return zh ? '已委派集成测试，原分支保持不变。' : 'Integration test assigned. The original branch is unchanged.'
    case 'merge': return zh ? '已按你的确认合入本地分支，没有推送到远端。' : 'Merged into the local branch as confirmed. Nothing was pushed.'
    case 'discard': return zh ? '已按你的确认放弃这项变更，原分支保持不变。' : 'Discarded this change as confirmed. The original branch is unchanged.'
    case 'cleanTree': return zh ? '已回收临时工作树。' : 'Temporary worktree removed.'
    case 'cleanup': {
      const summary = archived
        ? zh ? '委派会话已归档，原对话和任务记录已保留。' : 'The assignments are archived. Their conversations and task history are retained.'
        : zh ? '仍有资源需要核对，已保留任务。' : 'The task was retained because some resources need review.'
      return summary + (worktrees ? (zh ? ` 已回收 ${worktrees} 个工作树和 ${branches} 个临时分支。` :
        ` Removed ${worktrees} worktrees and ${branches} temporary branches.`) : '')
    }
  }
}
