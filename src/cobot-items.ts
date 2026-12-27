import { digest } from './domain.ts'
import { searchPage } from './cobot-discovery.ts'
import { check, field, isLive, type Ledger, type Stage, type Task } from './cobot-ledger.ts'
import type { Args } from './cobot-schedule.ts'
import type { HostEvent, Session } from './host.ts'
import { redact } from './redact.ts'
import type { State } from './state.ts'

type Source = { app: 'github' | 'feishu'; label: string; url?: string; ref: string; key: string; revision: string }
type Fact = Source & { origin: string; closed: boolean }
export type Finding = {
  title: string; summary: string; sources: Source[]; taskId?: string; stage: 'proposed' | 'following' | 'resolved'
}
type Attachment = { items?: Finding[]; savedTask?: { title: string; summary: string }; workspaces: string[] }
type Item = { taskId: string; updated: number; stage: Stage; snoozeUntil: number | null }
const day = 86400_000
const pending = (s?: Stage) => s === 'proposed' || s === 'following'

// References come from the returned connector rows, never from URLs in the
// model's arguments or a message body. Bind identities to this grant and turn.
export function evidenceDesk() {
  const seen = new Map<string, Fact>()
  let session: Session | undefined
  let turn: number | undefined
  function capture(root: Session, seq: number, origin: string, args: Args, text: string) {
    if (session !== root || turn !== seq) {
      seen.clear()
      session = root
      turn = seq
    }
    const refs: string[] = []
    const operation = String(args.operation)
    if (!['prs', 'issues', 'pr', 'issue', 'messages', 'thread', 'message', 'run', 'runs'].includes(operation)) return refs
    let data
    try { data = JSON.parse(text) } catch { return refs }
    const rows = searchPage(data)?.rows ?? [data?.data ?? data]
    for (const row of rows) {
      if (!row || typeof row !== 'object' || seen.size >= 256) continue
      let source: Pick<Source, 'app' | 'ref' | 'label' | 'url'>
      let closed = false
      if (['messages', 'thread', 'message'].includes(operation)) {
        const id = row.message_id ?? row.messageId
        if (typeof id !== 'string' || !/^om_[\w-]{1,128}$/u.test(id)) continue
        const url = typeof row.url === 'string' && URL.parse(row.url)
        const safe = url && url.protocol === 'https:' && !url.username && !url.password && !url.port &&
          /(^|\.)(feishu\.cn|larksuite\.com)$/u.test(url.hostname)
        source = { app: 'feishu', ref: 'feishu:' + id, label: id, ...(safe && { url: url.href }) }
      } else {
        const repo = row.repository?.nameWithOwner ?? (args.params as Args)?.repo
        const run = operation.startsWith('run')
        const number = run ? row.databaseId : row.number
        if (typeof repo !== 'string' || !/^[\w-]+\/[\w.-]+$/u.test(repo) || /\/\.{1,2}$/.test(repo) ||
          !Number.isSafeInteger(number) || number <= 0) continue
        const kind = run ? 'actions/runs' : operation.startsWith('pr') ? 'pull' : 'issues'
        const url = 'https://github.com/' + repo + '/' + kind + '/' + number
        if (row.url && String(row.url).toLowerCase() !== url.toLowerCase()) continue
        const label = repo + (run ? ' run ' : ' #') + number
        source = { app: 'github', ref: 'github:' + repo.toLowerCase() + (run ? '/run/' : '#') + number, label, url }
        closed = !run && ['CLOSED', 'MERGED'].includes(String(row.state).toUpperCase())
      }
      const key = digest(JSON.stringify([origin, source.ref]))
      const revision = digest(JSON.stringify([row.updatedAt ?? row.update_time ?? row.create_time,
        row.state, row.status, row.conclusion, row.title, row.text ?? row.content ?? row.body?.content]))
      refs.push(source.ref)
      seen.set(source.ref, { ...source, key, revision, origin, closed })
    }
    return refs
  }
  return {
    capture,
    lookup(root: Session, seq: number, ref: string) {
      if (root === session && turn === seq) return seen.get(ref)
    },
    clear() { seen.clear(); session = undefined; turn = undefined },
  }
}

// Only source digests and journal coordinates live in SQLite. The actual
// title and summary share the notification's erasure and permission boundary.
export function taskItems(state: State, ledger: Ledger, allowed: (origin: string) => boolean,
  hidden: (session: Session, event: HostEvent) => boolean) {
  const { db } = state
  const desk = evidenceDesk()
  const entry = db.prepare('SELECT * FROM cobot_items WHERE taskId=?')
  const bySource = db.prepare('SELECT taskId,revision FROM cobot_item_sources WHERE source=?')
  const links = db.prepare('SELECT source,seq,slot FROM cobot_item_sources WHERE taskId=? ORDER BY seq,slot')
  const find = (id: string) => entry.get(id) as Item | undefined
  function read(session: Session, id: string) {
    const item = find(id)
    const base = item && ledger.taskOrigin(id, session)
    if (!base || !item) return
    const origins = new Set<string>()
    const evidence: Pick<Source, 'app' | 'label' | 'url' | 'ref'>[] = []
    const notices = new Set<number>()
    let latest: Pick<Finding, 'title' | 'summary'> | undefined
    const readNotice = (seq: number) => {
      const event = session.eventAt ? session.eventAt(seq) : session.snapshotEvents()[seq]
      if (event?.type !== 'plugin:cobot/notification' || event.seq !== seq || hidden(session, event)) return
      const notice = event.data as Attachment
      if (!notice.workspaces.every(allowed)) return
      notice.workspaces.forEach(origin => origins.add(origin))
      notices.add(seq)
      return notice
    }
    for (const { source, seq, slot } of links.all(id)) {
      const note = readNotice(Number(seq))?.items?.[Number(slot)]
      const fact = note?.sources.find(s => s.key === source)
      if (!fact) return
      const { app, label, url, ref } = fact
      evidence.push({ app, label, url, ref })
      latest = note
    }
    // Keep the initial anchor even when all of its sources were updated.
    const first = base.receipts[0]
    if (first !== undefined && !notices.has(first) && !base.owner) {
      const prior = readNotice(first)
      if (!prior) return
      // An attached issue may supply evidence, but must never replace
      // the user's own description of the work.
      latest = prior.savedTask ?? latest
      if (!prior.savedTask && !evidence.length) notices.delete(first)
    }
    if (!latest && !base.owner && !base.receipts.length) return
    return {
      stage: item.stage, updated: item.updated, ...(item.snoozeUntil && { snoozeUntil: item.snoozeUntil }),
      ...(latest && { title: latest.title, summary: latest.summary, evidence }),
      notices: [...notices].sort((a, b) => a - b), origins: [...origins],
    }
  }

  function prepare(session: Session, turn: number, scopes: string[], input: unknown) {
    check(Array.isArray(input) && input.length > 0 && input.length <= 8, 'invalid_input')
    const used = new Set<string>()
    const result: Finding[] = []
    for (const row of input) {
      check(row && Array.isArray(row.refs) && row.refs.length && row.refs.length <= 8, 'invalid_input')
      const tasks = new Set<string>()
      const sources: Source[] = []
      let changed = false, closed = true
      for (const ref of row.refs) {
        const fact = desk.lookup(session, turn, field(ref))
        check(fact && scopes.includes(fact.origin) && allowed(fact.origin), 'source_unverified')
        const { origin, closed: resolved, ...source } = fact
        check(!used.has(source.key), 'duplicate_source')
        used.add(source.key)
        const known = bySource.get(source.key)
        if (known) tasks.add(String(known.taskId))
        if (known?.revision !== source.revision) changed = true
        closed &&= resolved
        sources.push(source)
      }
      if (row.taskId !== undefined) tasks.add(field(row.taskId))
      check(tasks.size <= 1, 'task_conflict')
      const taskId = [...tasks][0]
      const target = taskId && read(session, taskId)
      if (taskId) {
        check(target && target.origins.every(allowed), 'task_unavailable')
        if (!pending(target.stage) || (target.snoozeUntil ?? 0) > Date.now() || !changed) continue
        if (closed && target.evidence?.some(s => !sources.some(fact => fact.ref === s.ref))) continue
      } else if (closed) continue
      const title = redact(field(row.title, 96)).replace(/\s+/gu, ' ')
      const summary = redact(field(row.summary, 600))
      result.push({ title, summary, sources, ...(taskId && { taskId }),
        stage: closed ? 'resolved' : row.following === true ? 'following' : 'proposed' })
    }
    return result
  }
  function record(session: Session, event: HostEvent) {
    const { items, workspaces } = event.data as Attachment
    if (!items?.length || !workspaces.every(allowed) || hidden(session, event)) return
    state.write(() => {
      for (const [slot, item] of items.entries()) {
        const existing = new Set(item.sources.flatMap(s => {
          const row = bySource.get(s.key)
          return row ? [String(row.taskId)] : []
        }))
        if (item.taskId) existing.add(item.taskId)
        if (existing.size > 1) continue
        let id = [...existing][0]
        if (id) {
          const current = read(session, id)
          if (!current || !pending(current.stage) || current.notices.includes(event.seq) ||
            current.notices.some(seq => seq > event.seq) || (current.snoozeUntil ?? 0) > Date.now()) continue
        } else {
          id = ledger.start('cobot', event.seq, 'finding/' + digest(JSON.stringify([session.id,
            session.header.createdAt, event.seq, slot, item.sources[0].key])), 0, { session }).id
          ledger.closeTask(id, 'ended')
          ledger.taskReceipt(id, session, event.seq)
        }
        set(id, item.stage)
        for (const source of item.sources) db.prepare(`INSERT OR REPLACE INTO cobot_item_sources
          (source,taskId,seq,slot,revision) VALUES(?,?,?,?,?)`).run(source.key, id, event.seq, slot, source.revision)
      }
    })
  }
  function set(id: string, stage: Stage, until?: number) {
    const now = Date.now()
    db.prepare(`INSERT INTO cobot_items VALUES(?,?,?,?,?) ON CONFLICT(taskId) DO UPDATE SET
      stage=excluded.stage,snoozeUntil=excluded.snoozeUntil,updated=excluded.updated,closed=excluded.closed`)
      .run(id, stage, until ?? null, now, stage === 'ignored' || stage === 'resolved' ? now : null)
  }
  // A manually saved item has no connector references. Its only copy lives
  // on the same erasable journal surface as incoming suggestions.
  function save(session: Session, event: HostEvent, key: string) {
    return state.write(() => {
      const note = event.data as Attachment
      check(note.savedTask && note.workspaces.every(allowed) && !hidden(session, event), 'task_unavailable')
      const task = ledger.start('cobot', event.seq, key, 0, { session })
      if (!ledger.stage(task.id)) {
        ledger.closeTask(task.id, 'ended')
        ledger.taskReceipt(task.id, session, event.seq)
        set(task.id, 'proposed')
      }
      return { id: task.id, stage: ledger.stage(task.id) }
    })
  }
  function undoDispatch(id: string, key: string, prior?: { task: Task; item: Item }) {
    state.write(() => {
      if (ledger.task(id).status !== 'active') return
      const request = digest(key)
      if (db.prepare("SELECT 1 FROM cobot_dispatch WHERE taskId=? AND request=? AND status<>'unsent'").get(id, request)) return
      // No host delivery occurred. Keep a saved to-do retryable and avoid
      // creating an empty task each time the host rejects a new session.
      db.prepare("DELETE FROM cobot_dispatch WHERE taskId=? AND request=? AND status='unsent'").run(id, request)
      if (prior) {
        if (ledger.stage(id) !== 'approved' || ledger.projects(id).some(isLive)) return
        const { task, item } = prior
        db.prepare("UPDATE cobot_tasks SET status='ended', source=?, seq=?, remaining=? WHERE id=?")
          .run(task.source, task.seq, task.remaining, id)
        db.prepare('UPDATE cobot_items SET stage=?, updated=?, snoozeUntil=? WHERE taskId=?')
          .run(item.stage, item.updated, item.snoozeUntil, id)
      } else if (!ledger.projects(id).length) {
        db.prepare('DELETE FROM cobot_tasks WHERE id=?').run(id)
        state.set('cobotTaskOrigin:' + id, undefined)
      }
    })
  }
  function acceptDispatch(session: Session, id: string, seq: number, budget: number) {
    return state.write(() => {
      const task = ledger.task(id)
      const item = find(id)
      check(item && pending(item.stage) && !ledger.stopPoint(id), 'task_unavailable')
      decide(session, id, 'accept', { seq }, budget)
      return { task, item }
    })
  }
  function decide(session: Session, id: string, decision: string, owner?: Pick<HostEvent, 'seq'>, budget = 0,
    seconds = 86400, targetId?: string) {
    return state.write(() => {
      const current = read(session, id)
      const task = ledger.task(id)
      const rows = ledger.projects(id)
      check(ledger.taskOrigin(id, session) && !ledger.retention(id)?.archived &&
        task.status !== 'cancelled' && (!ledger.stage(id) || current), 'task_unavailable')
      check(!rows.some(isLive), 'still_running')
      if (decision === 'accept') {
        check(owner && current && pending(current.stage) && task.status === 'ended', 'direct_request_required')
        if (task.source === 'user') {
          // Coming back after a snooze must not refill a task's budget or
          // lose the original owner turn used by continueWork.
          db.prepare("UPDATE cobot_tasks SET status='active' WHERE id=?").run(id)
        } else {
          check(!rows.length, 'task_unavailable')
          db.prepare("UPDATE cobot_tasks SET source='user',seq=?,remaining=?,status='active' WHERE id=?")
            .run(owner.seq, budget, id)
        }
        set(id, 'approved')
      } else if (decision === 'forward') {
        // The receiving Bot owns its conversation and project receipts.
        // Keep the original brief without claiming the work is complete.
        check(current && pending(current.stage) && task.status === 'ended', 'task_unavailable')
        set(id, 'approved')
      } else if (decision === 'combine') {
        check(owner && current?.evidence?.length && pending(current.stage) && !rows.length && targetId && targetId !== id &&
          ledger.taskOrigin(targetId, session) && !ledger.retention(targetId)?.archived, 'task_unavailable')
        const target = ledger.task(targetId)
        const prior = read(session, targetId)
        check(target.status !== 'cancelled' && (!ledger.stage(targetId) || prior &&
          (pending(prior.stage) || prior.stage === 'approved')), 'task_unavailable')
        if (!prior) set(targetId, 'approved')
        db.prepare('UPDATE cobot_item_sources SET taskId=? WHERE taskId=?').run(targetId, id)
        db.prepare('DELETE FROM cobot_items WHERE taskId=?').run(id)
        db.prepare('DELETE FROM cobot_tasks WHERE id=?').run(id)
        state.set('cobotTaskOrigin:' + id, undefined)
        return { id: targetId, combined: true }
      } else {
        check(['ignore', 'resolve', 'later', 'follow'].includes(decision), 'invalid_input')
        const delivered = decision === 'resolve' && (!current || current.stage === 'approved') &&
          rows.length && rows.every(row => row.status === 'complete')
        check(pending(current?.stage) || delivered || (owner && (decision === 'follow' || decision === 'later' ||
          (current?.stage === 'approved' && decision === 'resolve'))), 'task_unavailable')
        if (decision === 'later') check(Number.isSafeInteger(seconds) && seconds >= 60 && seconds <= 365 * 86400, 'invalid_input')
        ledger.closeTask(id, 'ended')
        set(id, decision === 'ignore' ? 'ignored' : decision === 'resolve' ? 'resolved' : 'following',
          decision === 'later' ? Date.now() + seconds * 1000 : undefined)
      }
      return { id, stage: ledger.stage(id) }
    })
  }

  function sweep() {
    const now = Date.now()
    db.prepare(`UPDATE cobot_retention SET archived=? WHERE archived IS NULL AND taskId IN
      (SELECT taskId FROM cobot_items WHERE closed<=? AND NOT EXISTS
        (SELECT 1 FROM cobot_dispatch d WHERE d.taskId=cobot_items.taskId))`).run(now, now - 7 * day)
    return db.prepare('SELECT taskId,snoozeUntil FROM cobot_items WHERE snoozeUntil<=? ORDER BY snoozeUntil LIMIT 20')
      .all(now) as { taskId: string; snoozeUntil: number }[]
  }
  function wake(id: string, until: number) {
    db.prepare("UPDATE cobot_items SET stage='proposed',snoozeUntil=NULL WHERE taskId=? AND snoozeUntil=?").run(id, until)
  }
  function restore(id: string) {
    state.write(() => {
      check(!ledger.projects(id).length && ledger.retention(id)?.archived, 'task_unavailable')
      ledger.archive(id, false)
      db.prepare('UPDATE cobot_items SET closed=NULL WHERE taskId=?').run(id)
    })
    return { restored: true }
  }
  return { desk, prepare, record, read, save, acceptDispatch, undoDispatch, decide, sweep, wake, restore }
}
