import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// When GitHub cannot allocate a hosted runner, the run fails but the job is cancelled.
// A capacity warning alone can also appear on jobs that ran normally.
const allocationFailure = 'The job was not acquired by Runner of type hosted even after multiple attempts'

function eligibleRunner(labels, attempt) {
  if (!Array.isArray(labels) || labels.length !== 1) return false
  // Older workflow revisions still request macos-latest on their second attempt.
  return labels[0] === 'macos-latest' || (attempt === 2 && labels[0] === 'macos-26-intel')
}

export function retryMacOS(run, repository, api) {
  if (run.status !== 'completed' || run.conclusion !== 'failure' || ![1, 2].includes(run.run_attempt) ||
      run.head_repository?.full_name !== repository) return 'Ineligible run or retry limit reached.'

  const release = run.path === '.github/workflows/release.yml' && run.name === 'Release DSH CoBot'
  const build = run.path === '.github/workflows/test.yml' && run.name === 'Build and test'
  if (!build && !(release && run.event === 'push' && run.head_branch === 'main')) return 'Unexpected workflow.'

  const path = `actions/runs/${run.id}`
  const { jobs } = api(`${path}/attempts/${run.run_attempt}/jobs`)
  const targets = jobs.filter(job => job.name === (release ? 'verify' : 'appkit'))
  const [job] = targets
  if (targets.length !== 1 || job.status !== 'completed' || job.conclusion !== 'cancelled' ||
      job.runner_id || job.runner_name || job.steps?.length !== 0 || !eligibleRunner(job.labels, run.run_attempt) ||
      job.run_attempt !== run.run_attempt || job.started_at < run.run_started_at)
    return 'No unassigned macOS job in this attempt.'

  const check = job.check_run_url?.match(/\/check-runs\/(\d+)$/)
  if (!check || !api(`check-runs/${check[1]}/annotations`).some(annotation =>
    annotation.annotation_level === 'failure' && annotation.message === allocationFailure))
    return 'No hosted runner allocation failure.'

  if (release) {
    // Retrying verify also schedules publish. Never replay a publish or supersede a newer release run.
    if (!jobs.some(j => j.name === 'release' && j.conclusion === 'success') ||
        !jobs.some(j => j.name === 'publish' && j.conclusion === 'skipped')) return 'Release already handled.'
    const latest = api('actions/workflows/release.yml/runs?branch=main&per_page=1').workflow_runs[0]
    if (latest?.id !== run.id) return 'A newer release workflow has started.'
  }

  // A manual rerun can race this completion event. Only POST once, for this exact job.
  const current = api(path)
  if (current.run_attempt !== run.run_attempt || current.status !== 'completed' || current.conclusion !== 'failure')
    return 'Run already changed.'
  api(`actions/jobs/${job.id}/rerun`, 'POST')
  return `Requested retry of ${job.name} in run ${run.id} after attempt ${run.run_attempt}.`
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { GITHUB_EVENT_PATH, GITHUB_REPOSITORY } = process.env
  const { workflow_run } = JSON.parse(readFileSync(GITHUB_EVENT_PATH, 'utf8'))
  const api = (path, method = 'GET') => {
    const result = execFileSync('gh', ['api', '--method', method, `repos/${GITHUB_REPOSITORY}/${path}`], { encoding: 'utf8' })
    if (method === 'GET') return JSON.parse(result)
  }
  console.log(retryMacOS(workflow_run, GITHUB_REPOSITORY, api))
}
