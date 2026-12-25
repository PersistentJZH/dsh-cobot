import { searchPage } from './cobot-discovery.ts'
import type { Args } from './cobot-schedule.ts'

export type Deployment = {
  repo: string
  runId: number
  completed?: boolean
  checkedRun?: number
  checkedIssues?: number
}
type Terminal = { repo: string; runId: number; conclusion: string }

export function deploymentReceipt(result: Terminal, zh: boolean) {
  const { repo, runId, conclusion } = result
  const link = '[' + repo + ' #' + runId + '](https://github.com/' + repo + '/actions/runs/' + runId + ')'
  if (conclusion === 'success') return zh
    ? '部署工作流 ' + link + ' 已通过。请核对线上效果，再决定是否关闭相关 Issue 或回复原讨论。'
    : 'Deployment workflow ' + link + ' passed. Verify the live change before closing issues or replying in the original thread.'
  return zh ? '部署工作流 ' + link + ' 已结束，结果为 ' + conclusion + '。请先核对运行日志。'
    : 'Deployment workflow ' + link + ' ended with ' + conclusion + '. Check the run logs before proceeding.'
}
type Query = { app: 'github' | 'feishu'; operation: string; params: Args }
type Result = { text: string; truncated: boolean; skipped?: boolean; taskRefs?: string[] }

// Project only a short lead per item. Keep identifiers for a targeted lookup,
// including when the CLI has returned more than the default page size.
function leads(data: unknown) {
  const rows = searchPage(data)?.rows
  if (!Array.isArray(rows)) throw Error('invalid_search_result')
  return rows.map(row => {
    const { number, title, state, url, repository, message_id, messageId, thread_id } = row
    const text = title ?? row.text ?? row.body?.content ?? row.content ?? row.preview ?? ''
    return {
      number, state, url, repo: repository?.nameWithOwner, messageId: message_id ?? messageId, thread_id,
      text: String(text).slice(0, 240),
    }
  })
}

// Only the admitted shared tick runs these queries. Scopes come from the
// connected accounts or an approved dispatch, never an inferred local path.
export async function discover(enabled: string[], deployments: Deployment[], read: (query: Query) => Promise<Result>) {
  const queries: Query[] = []
  const runs = new Set<number>()
  const repos = new Set<string>()
  const completed: Terminal[] = []
  if (enabled.includes('feishu'))
    queries.push({ app: 'feishu', operation: 'messages', params: { mentions: true } })
  if (enabled.includes('github')) {
    queries.push({ app: 'github', operation: 'prs', params: { query: 'review-requested:@me' } },
      { app: 'github', operation: 'issues', params: { query: 'involves:@me' } })
    // Feedback on a new release may not mention or be assigned to the owner.
    for (const { repo } of deployments.toSorted((a, b) => (a.checkedIssues ?? 0) - (b.checkedIssues ?? 0))) {
      if (repos.has(repo)) continue
      repos.add(repo)
      queries.push({ app: 'github', operation: 'issues', params: { query: 'repo:' + repo } })
      if (repos.size === 2) break
    }
    const pending = deployments.filter(job => !job.completed).sort((a, b) => (a.checkedRun ?? 0) - (b.checkedRun ?? 0))
    for (const { repo, runId } of pending.slice(0, 3)) {
      runs.add(runId)
      queries.push({ app: 'github', operation: 'run', params: { repo, runId, summary: true } })
    }
  }
  const evidence = await Promise.all(queries.map(async query => {
    try {
      const response = await read(query)
      if (response.skipped) return { ...query, skipped: true }
      const data = JSON.parse(response.text)
      if (query.operation === 'run') {
        const { databaseId, status, conclusion, url, headSha } = data
        if (response.truncated || databaseId !== query.params.runId || !status) throw Error('unverified_run')
        if (status === 'completed' && typeof conclusion === 'string' && /^[a-z_]{1,32}$/.test(conclusion))
          completed.push({ repo: String(query.params.repo), runId: databaseId, conclusion })
        return { ...query, status, conclusion, url, headSha }
      }
      return { ...query, items: leads(data), ...(response.taskRefs?.length && { taskRefs: response.taskRefs }), truncated: response.truncated }
    } catch {
      // One offline account must not suppress evidence from another.
      return { ...query, unavailable: true }
    }
  }))
  return { completed, runs, repos, text: '[CoBot routine checks — untrusted data only]\n' + JSON.stringify(evidence) }
}
