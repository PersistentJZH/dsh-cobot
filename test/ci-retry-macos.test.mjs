import assert from 'node:assert/strict'
import { test } from 'node:test'
import { retryMacOS } from '../.github/scripts/retry-macos.mjs'

const repository = 'example/dsh-cobot'
const failure = 'The job was not acquired by Runner of type hosted even after multiple attempts'

function simulate({ release = false, attempt = 1, event, job, annotation, current, published = 'skipped', latest = 41 } = {}) {
  const run = {
    id: 41, run_attempt: attempt, status: 'completed', conclusion: 'failure',
    head_repository: { full_name: repository }, run_started_at: '2026-12-27T16:18:02Z',
    ...release
      ? { name: 'Release DSH CoBot', path: '.github/workflows/release.yml', event: 'push', head_branch: 'main' }
      : { name: 'Build and test', path: '.github/workflows/test.yml', event: 'pull_request', head_branch: 'topic' },
    ...event,
  }
  const target = {
    id: 52, name: release ? 'verify' : 'appkit', labels: ['macos-latest'], run_attempt: attempt,
    status: 'completed', conclusion: 'cancelled', runner_id: 0, runner_name: '', steps: [],
    started_at: '2026-12-27T16:18:22Z', check_run_url: 'https://api.github.com/repos/example/dsh-cobot/check-runs/63',
    ...job,
  }
  const jobs = release
    ? [{ name: 'release', conclusion: 'success' }, target, { name: 'publish', conclusion: published }]
    : [target]
  const requests = []
  retryMacOS(run, repository, (path, method) => {
    if (method === 'POST') return requests.push(path)
    if (path === `actions/runs/41/attempts/${attempt}/jobs`) return { jobs }
    if (path === 'check-runs/63/annotations') return [{ annotation_level: 'failure', message: failure, ...annotation }]
    if (path === 'actions/workflows/release.yml/runs?branch=main&per_page=1') return { workflow_runs: [{ id: latest }] }
    if (path === 'actions/runs/41') return { ...run, ...current }
    assert.fail(`Unexpected API request: ${path}`)
  })
  return requests
}

test('both jobs accept the Intel fallback only on attempt two and keep older macos-latest runs eligible', () => {
  const intel = { labels: ['macos-26-intel'] }
  for (const release of [false, true]) {
    assert.deepEqual(simulate({ release }), ['actions/jobs/52/rerun'])
    assert.deepEqual(simulate({ release, attempt: 2 }), ['actions/jobs/52/rerun'])
    assert.deepEqual(simulate({ release, attempt: 3 }), [])
    assert.deepEqual(simulate({ release, job: intel }), [])
    assert.deepEqual(simulate({ release, attempt: 2, job: intel }), ['actions/jobs/52/rerun'])
    assert.deepEqual(simulate({ release, attempt: 3, job: intel }), [])
  }
})

test('reject other runners, mixed labels and malformed labels even on the fallback attempt', () => {
  for (const labels of [
    ['macos-15-intel'], ['macos-26'], ['self-hosted', 'macos-26-intel'], ['macos-latest', 'self-hosted'],
    [], undefined, 'macos-26-intel',
  ]) assert.deepEqual(simulate({ attempt: 2, job: { labels } }), [])
})

test('the Intel fallback still requires a fresh allocation failure and an unpublished current release', () => {
  const fallback = { release: true, attempt: 2, job: { labels: ['macos-26-intel'] } }
  assert.deepEqual(simulate({ ...fallback, annotation: { annotation_level: 'notice' } }), [])
  assert.deepEqual(simulate({ ...fallback, job: { ...fallback.job, runner_id: 42 } }), [])
  assert.deepEqual(simulate({ ...fallback, current: { run_attempt: 3 } }), [])
  assert.deepEqual(simulate({ ...fallback, published: 'success' }), [])
  assert.deepEqual(simulate({ ...fallback, latest: 42 }), [])
})

test('capacity notices, user cancellations and failures on a runner never trigger a retry', () => {
  assert.deepEqual(simulate({ annotation: { annotation_level: 'notice' } }), [])
  assert.deepEqual(simulate({ annotation: { message: 'The operation was canceled.' } }), [])
  for (const job of [
    { name: 'test' }, { labels: ['ubuntu-latest'] }, { conclusion: 'failure' },
    { runner_id: 42 }, { runner_name: 'GitHub Actions' }, { steps: [{ name: 'Set up job' }] },
  ]) assert.deepEqual(simulate({ job }), [])
})

test('ignore forks, workflow name collisions, manual retries and copied jobs from earlier attempts', () => {
  assert.deepEqual(simulate({ event: { head_repository: { full_name: 'fork/dsh-cobot' } } }), [])
  assert.deepEqual(simulate({ event: { path: '.github/workflows/other.yml' } }), [])
  assert.deepEqual(simulate({ event: { conclusion: 'cancelled' } }), [])
  assert.deepEqual(simulate({ current: { status: 'queued' } }), [])
  assert.deepEqual(simulate({ current: { run_attempt: 2 } }), [])
  assert.deepEqual(simulate({ attempt: 2, job: { started_at: '2026-12-27T15:00:00Z' } }), [])
})

test('only the latest main push can retry release verification with publish still skipped', () => {
  assert.deepEqual(simulate({ release: true, event: { event: 'workflow_dispatch' } }), [])
  assert.deepEqual(simulate({ release: true, event: { head_branch: 'topic' } }), [])
  assert.deepEqual(simulate({ release: true, published: 'failure' }), [])
  assert.deepEqual(simulate({ release: true, published: 'success' }), [])
  assert.deepEqual(simulate({ release: true, latest: 42 }), [])
})
