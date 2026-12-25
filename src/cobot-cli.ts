import { isUtf8 } from 'node:buffer'
import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { basename, delimiter, isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import type { Change } from './cobot-writes.ts'
import { feishuHelp, feishuRead } from './cobot-feishu.ts'
import { redact } from './redact.ts'
import { check, field } from './cobot-ledger.ts'
import { digest } from './domain.ts'
import type { Host } from './host.ts'

type App = 'feishu' | 'github'
type Params = Record<string, unknown>
const run = promisify(execFile)

export const cliHelp = 'github: repos {query} searches repositories (e.g. "dsh plugin in:name,description,readme"), prs/issues {query} with search qualifiers (e.g. "is:open review-requested:@me", "assignee:@me repo:owner/name"). Other GitHub operations require repo "owner/name". ' +
  'pr/issue {number,offset?} details incl. comments, diff/reviews {number,page?} PR file patches or inline comments (1-based page). file {path,ref?,offset?} text at a commit or branch. Use offset=nextOffset for long results. ' +
  'runs {sha?} workflow runs, run {runId} jobs (numeric databaseId), logs {runId} failed steps or {jobId} single job tail, releases {}, release {tag?} details (default latest). Lists accept limit 1-30. For large patches request fewer files or read the file at headRefOid. ' + feishuHelp

// DSH registers a required, host-global CLI context only while the official
// plugin is active and its executable is ready. Never use model/session text,
// an arbitrary PATH fallback or a stale installation after a plugin unload.
function feishuExecutable(ctx: Host) {
  const prompt = ctx.systemPrompt as { refreshContext?(input: { contexts: [] }): {
    contexts: { name: string; text: string }[]
  } }
  const text = prompt.refreshContext?.({ contexts: [] }).contexts.find(c => c.name === 'feishu:cli')?.text
  const windows = process.platform === 'win32'
  const prefix = 'Feishu CLI: run `lark-cli` by its absolute path ' + (windows ? 'with the call operator, & ' : '')
  const suffix = '; the bare name may resolve to another installation or to none.'
  check(text && text.startsWith(prefix) && text.endsWith(suffix))
  const literal = text.slice(prefix.length, -suffix.length)
  const file = windows ? literal.slice(1, -1).replaceAll("''", "'") : JSON.parse(literal)
  check(isAbsolute(file) && basename(file) === (windows ? 'lark-cli.exe' : 'lark-cli'))
  return file as string
}

// Only fixed command forms enter this runner. The CLIs use their
// own signed-in accounts, never a token inherited from the host's environment.
async function invoke(ctx: Host, id: App, args: string[], signal: AbortSignal, raw = false) {
  signal.throwIfAborted()
  const env: NodeJS.ProcessEnv = { GH_HOST: 'github.com', GH_PROMPT_DISABLED: '1', GH_NO_UPDATE_NOTIFIER: '1', GH_PAGER: '' }
  for (const key of ['HOME', 'USERPROFILE', 'SystemRoot', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'GH_CONFIG_DIR',
    'DBUS_SESSION_BUS_ADDRESS', 'LANG', 'TMPDIR', 'TMP', 'TEMP', 'HTTPS_PROXY', 'NO_PROXY', 'SSL_CERT_FILE'])
    if (process.env[key]) env[key] = process.env[key]
  const dirs = (process.env.PATH ?? '').split(delimiter).filter(isAbsolute)
  if (process.platform === 'darwin') dirs.push('/opt/homebrew/bin', '/usr/local/bin')
  env.PATH = dirs.join(delimiter)
  try {
    const file = id === 'github' ? 'gh' : feishuExecutable(ctx)
    const { stdout } = await run(file, args, {
      cwd: homedir(), env, signal, windowsHide: true, timeout: 10_000, maxBuffer: (id === 'github' ? 2 : 1) * 1024 * 1024, killSignal: 'SIGKILL',
    })
    return raw ? stdout : JSON.parse(stdout)
  } catch (error) {
    // Native errors can contain command lines, account information and CLI output.
    signal.throwIfAborted()
    if ((error as NodeJS.ErrnoException)?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER')
      throw Error('connector_output_too_large')
    throw Error('connector_read_failed')
  }
}

export async function cliStatus(ctx: Host, id: App, signal: AbortSignal): Promise<{ connected: boolean; identity?: string }> {
  try {
    if (id === 'github') {
      const user = await invoke(ctx, id, ['api', 'user', '--jq', '.id'], signal)
      if (Number.isSafeInteger(user) && user > 0) return { connected: true, identity: digest('github.com/' + user) }
    } else if (id === 'feishu') {
      const { appId, identities } = await invoke(ctx, id, ['auth', 'status', '--verify', '--json'], signal)
      const user = identities?.user
      if (user?.available === true && user.verified === true)
        return { connected: true, identity: digest(JSON.stringify([field(appId), field(user.openId)])) }
    }
  } catch {
    signal.throwIfAborted()
  }
  return { connected: false }
}

function positive(value: unknown) {
  check(typeof value === 'number' && Number.isSafeInteger(value) && value > 0, 'invalid_input')
  return String(value)
}

function gitRef(value: unknown) {
  const ref = field(value)
  check(/^\w[\w./+-]*$/.test(ref) && !ref.includes('..') && !ref.includes('//'), 'invalid_input')
  return ref
}

const iso = (time: number) => new Date(time).toISOString().replace('.000Z', 'Z')

// gh quotes each positional argument. Preserve qualifiers with literal
// phrases, and leave updated: to the connector on incremental searches.
export function searchTerms(query: unknown, incremental: boolean) {
  const terms = field(query, 256).match(/(?:[^"\s]|"[^"]*")+/g)?.map(t => t.replaceAll('"', ''))
  check(terms?.length && terms.every(Boolean), 'invalid_input')
  return incremental ? terms.filter(term => !/^-?updated:/i.test(term)) : terms
}

export async function cliRead(ctx: Host, id: App, operation: string, params: Params, signal: AbortSignal,
  pageInfo?: { start: number; end: number; fetch?: number; pageToken?: string } | { pageToken: string }): Promise<unknown> {
  const window = pageInfo && 'start' in pageInfo ? pageInfo : undefined
  if (id === 'feishu') {
    const filters = window && operation === 'messages'
      ? { ...params, start: iso(window.start), end: iso(window.end) } : params
    return feishuRead(operation, filters, args => {
      if (pageInfo?.pageToken && (operation === 'messages' || operation === 'thread')) args.push('--page-token=' + pageInfo.pageToken)
      return invoke(ctx, id, args, signal)
    })
  }
  check(id === 'github', 'invalid_operation')
  const { limit = 15, query, number, sha, offset = 0, page = 1, runId, jobId, ref, tag } = params
  check(typeof limit === 'number' && Number.isInteger(limit) && limit >= 1 && limit <= 30, 'invalid_input')
  const validate = (...keys: string[]) => check(Object.keys(params).every(k => keys.includes(k)), 'invalid_input')
  const gh = (args: string[]) => invoke(ctx, id, args, signal)
  const columns = 'number,title,state,url,author,updatedAt'
  if (operation === 'repos') {
    validate('query', 'limit')
    return gh(['search', 'repos', '--limit', String(limit), '--sort', 'updated',
      '--json', 'fullName,description,url,language,stargazersCount,updatedAt', '--', ...searchTerms(query, false)])
  }
  if (operation === 'prs' || operation === 'issues') {
    validate('query', 'limit')
    const terms = searchTerms(query, !!window)
    if (window) {
      // GitHub's range includes both endpoints. Reserve the next tick's first second.
      terms.push('updated:' + iso(window.start) + '..' + iso(window.end - 1000))
    }
    return gh(['search', operation, '--limit', String(window?.fetch ?? limit), '--sort', 'updated',
      '--json', columns + ',repository,commentsCount', '--', ...terms])
  }
  check(['pr', 'issue', 'diff', 'reviews', 'file', 'runs', 'run', 'logs', 'releases', 'release'].includes(operation),
    'invalid_operation')
  const repo = field(params.repo, 160)
  check(/^[a-zA-Z0-9][a-zA-Z0-9-]*\/(?!\.{1,2}$)[\w.-]+$/.test(repo), 'invalid_input')
  const target = ['--repo', repo]
  if (operation === 'pr' || operation === 'issue') {
    validate('repo', 'number')
    const review = operation === 'pr' ? ',reviewDecision,statusCheckRollup,latestReviews,baseRefOid,headRefOid,changedFiles' : ''
    return gh([operation, 'view', positive(number), ...target, '--json', columns + ',body,comments,assignees' + review])
  }
  // Fixed GitHub REST paths only. Never allow caller-provided endpoints,
  // filters or -F fields (which can read local files or change the method).
  if (operation === 'diff' || operation === 'reviews') {
    validate('repo', 'number', 'page', 'limit')
    const [resource, fields] = operation === 'diff'
      ? ['files', 'filename,previous_filename,status,additions,deletions,patch,blob_url']
      : ['comments', 'id,in_reply_to_id,path,line,body,author:.user.login,updated_at,html_url']
    const url = 'repos/' + repo + '/pulls/' + positive(number) + '/' + resource + '?per_page=' + limit + '&page=' + positive(page)
    return gh(['api', url, '--method', 'GET', '--jq', '[.[] | {' + fields + '}]'])
  }
  if (operation === 'file') {
    validate('repo', 'path', 'ref', 'offset')
    const path = field(params.path, 1024)
    check(!/[\\:?#%\x00-\x1f\x7f]/.test(path) && path.split('/').every(p => p && p !== '.' && p !== '..' && p !== '.git') &&
      typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0, 'invalid_input')
    const url = 'repos/' + repo + '/contents/' + path.split('/').map(encodeURIComponent).join('/') +
      (ref === undefined ? '' : '?ref=' + encodeURIComponent(gitRef(ref)))
    const file = await gh(['api', url, '--method', 'GET'])
    check(file?.type === 'file' && file.encoding === 'base64' && typeof file.content === 'string', 'file_unavailable')
    const bytes = Buffer.from(file.content, 'base64')
    check(!bytes.includes(0) && isUtf8(bytes), 'binary_or_missing')
    // Redact before paging so an offset cannot reveal the tail of a masked value.
    const text = redact(bytes.toString())
    const end = offset + 12000
    return { path, sha: file.sha, url: file.html_url, offset, nextOffset: end < text.length ? end : undefined,
      text: text.slice(offset, end) }
  }
  const runFields = 'databaseId,workflowName,displayTitle,headSha,status,conclusion,updatedAt,url'
  if (operation === 'runs') {
    validate('repo', 'limit', 'sha')
    check(sha === undefined || (typeof sha === 'string' && /^[0-9a-f]{40}$/i.test(sha)), 'invalid_input')
    return gh(['run', 'list', ...target, '--limit', String(limit), '--json', runFields, ...(sha ? ['--commit', sha] : [])])
  }
  if (operation === 'run') {
    validate('repo', 'runId', 'summary')
    check(params.summary === undefined || typeof params.summary === 'boolean', 'invalid_input')
    return gh(['run', 'view', positive(runId), ...target, '--json', params.summary ? runFields : runFields + ',jobs'])
  }
  if (operation === 'logs') {
    validate('repo', 'runId', 'jobId')
    check((runId === undefined) !== (jobId === undefined), 'invalid_input')
    const args = runId === undefined ? ['--job', positive(jobId), '--log'] : [positive(runId), '--log-failed']
    const log = redact(await invoke(ctx, id, ['run', 'view', ...target, ...args], signal, true))
    return { runId, jobId, truncated: log.length > 12000, tail: log.slice(-12000) }
  }
  const releaseFields = 'tagName,name,publishedAt,isDraft,isPrerelease'
  if (operation === 'releases') {
    validate('repo', 'limit')
    return gh(['release', 'list', ...target, '--limit', String(limit), '--json', releaseFields + ',isLatest'])
  }
  validate('repo', 'tag')
  return gh(['release', 'view', ...target, '--json', releaseFields + ',body,url,targetCommitish',
    ...(tag === undefined ? [] : ['--', gitRef(tag)])])
}

// Only an approved, server-held change reaches this boundary. Never pass the
// text directly to --text (lark-cli expands @file and "-" as file inputs).
export async function cliWrite(ctx: Host, change: Change, id: string, signal: AbortSignal) {
  if (change.app === 'feishu') {
    const result = await invoke(ctx, 'feishu', ['im', '+messages-reply', '--as', 'user', '--format', 'json',
      '--message-id', change.messageId, '--idempotency-key', id, '--msg-type', 'text',
      '--content', JSON.stringify({ text: change.text })], signal)
    check(result?.ok !== false && (result?.code === undefined || result.code === 0) &&
      (result?.code === 0 || result?.ok === true || result?.data?.message_id),
      'connector_write_failed')
    return
  }
  const repo = change.repo
  if (change.action === 'close') {
    await invoke(ctx, 'github', ['issue', 'close', String(change.number), '--repo', repo], signal, true)
  } else if (change.action === 'release') {
    await invoke(ctx, 'github', ['release', 'create', change.tag, '--repo', repo, '--verify-tag', '--notes=' + change.text], signal, true)
  } else {
    // Bind the follow-up to the run returned by this POST. A concurrent run
    // on the same ref can never stand in for a missing dispatch receipt.
    const response = await invoke(ctx, 'github', ['api', 'repos/' + repo + '/actions/workflows/' + change.workflow + '/dispatches',
      '--method', 'POST', '--header', 'X-GitHub-Api-Version: 2026-03-10', '--raw-field', 'ref=' + change.ref], signal, true)
    try {
      const run = JSON.parse(response)?.workflow_run_id
      if (Number.isSafeInteger(run) && run > 0) return run as number
    } catch {
      // Older endpoints can acknowledge with 204. Do not retry the write.
    }
  }
}
