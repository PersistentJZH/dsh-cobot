import React, { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ActivityIndicator, Text, View } from 'react-native'
import { LiveChat } from './LiveChat'
import type { LiveWorkspace } from './LiveOverview'
import type { LiveProps } from './LiveScreen'
import type { sessionActions } from './session-actions'
import { Tap, styles as s, useTheme } from './ui'

type Api = ReturnType<typeof sessionActions>
export type DshActions = Partial<Api>
type SessionList = Awaited<ReturnType<Api['sessions']>>
export type DshSession = SessionList['sessions'][number]
type Outcome = Awaited<ReturnType<Api['sendSession']>>

type Target = DshSession & { workspaceId: string }
type Draft = { text: string; status?: Outcome | 'sending' }
const key = (target: Target) => target.workspaceId + ':' + target.id

function readOnly(row: DshSession) {
  return !!(row.readOnly || row.archived || row.source === 'cobot')
}

export function sessionLabels(row: DshSession, zh: boolean) {
  return [
    row.source === 'cobot' && (zh ? 'CoBot 派发' : 'From CoBot'),
    row.worktree && (zh ? '工作树' : 'Worktree'),
    row.archived && (zh ? '已归档' : 'Archived'),
    readOnly(row) && (zh ? '只读' : 'Read only'),
  ].filter(Boolean).join(' · ')
}

// Empty pages can arise from grants and privacy checks. Pace those automatic
// reads and stop when the folder closes or the user refreshes it.
export function useSessionList(workspaceId: string, sessions: Api['sessions']) {
  const [request, start] = useState<{ previous?: SessionList }>({})
  const [result, finish] = useState<SessionList | null>()
  useEffect(() => {
    let active = true
    const { previous } = request
    const rows = new Map(previous?.sessions.map(row => [row.id, row]))
    const cursors = new Set<string>()
    async function load(cursor?: string) {
      try {
        if (cursor) cursors.add(cursor)
        const page = await sessions(workspaceId, cursor)
        if (!active) return
        for (const row of page.sessions) rows.set(row.id, row)
        if (page.next && cursors.has(page.next)) throw Error('Repeated session cursor')
        if (page.next && !page.sessions.some(row => !row.archived)) {
          timer = setTimeout(() => void load(page.next), 400)
          return
        }
        finish({ sessions: [...rows.values()], next: page.next })
      } catch {
        if (active) finish(null)
      }
    }
    let timer: ReturnType<typeof setTimeout>
    void load(previous?.next)
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [workspaceId, sessions, request])
  function requestPage(previous?: SessionList) {
    finish(undefined)
    start({ previous })
  }
  return {
    value: result === undefined ? request.previous : result,
    error: result === null,
    loading: result === undefined,
    refresh: () => requestPage(),
    more: () => { if (result?.next) requestPage(result) },
  }
}

// Only drafts and the selection survive a foreground transition, never a
// transcript. Every response (including late receipts) belongs to one target.
export function useDsh({ view, actions, suspended }: LiveProps, workspace?: LiveWorkspace) {
  const [target, select] = useState<Target>()
  const [drafts, setDrafts] = useState(new Map<string, Draft>())
  const sending = useRef(false)
  const enabled = !!(view.sessionsEnabled && actions.sessions && actions.session)
  const allowed = target?.source !== 'cobot' || view.permissions?.extendedSessions === true
  const current = enabled && allowed && workspace && target?.workspaceId === workspace.id ? target : undefined
  const draft = current ? drafts.get(key(current)) : undefined
  const busy = [...drafts.values()].some((item) => item.status === 'sending')
  useLayoutEffect(() => {
    // A parked web snapshot intentionally has no project list.
    if (suspended) return
    if (target && !current) select(undefined)
    if ((!enabled || view.role !== 'control' || view.permissions?.sendSession === false) && drafts.size)
      setDrafts(new Map())
  }, [current, target, suspended, enabled, view.role, view.permissions?.sendSession, drafts.size])

  function change(target: Target, update: (prior?: Draft) => Draft | undefined) {
    const id = key(target)
    setDrafts((old) => {
      const next = new Map(old)
      const result = update(old.get(id))
      if (result) next.set(id, result)
      else next.delete(id)
      return next
    })
  }
  useEffect(() => {
    if (!current || draft?.status !== 'accepted') return
    const timer = setTimeout(
      () =>
        change(current, (prior) => (prior !== draft ? prior : prior.text ? { text: prior.text } : undefined)),
      2200,
    )
    return () => clearTimeout(timer)
  }, [current, draft])
  function edit(text: string) {
    if (current)
      change(current, (prior) => {
        if (prior?.status === 'sending' || prior?.status === 'uncertain') return { ...prior, text }
        return text ? { text } : undefined
      })
  }
  async function send() {
    const text = draft?.text
    if (
      !current ||
      readOnly(current) ||
      !text?.trim() ||
      !actions.sendSession ||
      suspended ||
      view.role !== 'control' ||
      view.permissions?.sendSession === false ||
      sending.current ||
      draft?.status === 'uncertain'
    )
      return
    sending.current = true
    change(current, () => ({ text, status: 'sending' }))
    let status: Outcome
    try {
      status = await actions.sendSession(current.workspaceId, current.id, text.trim())
    } catch {
      status = 'uncertain'
    } finally {
      sending.current = false
    }
    change(current, (prior) => {
      if (prior?.status !== 'sending') return prior
      return { text: status === 'accepted' && prior.text === text ? '' : prior.text, status }
    })
  }
  const reviewed = () => current && change(current, () => (draft?.text ? { text: draft.text } : undefined))
  return { enabled, current, select, draft, edit, send, reviewed, busy }
}

// Callers key the component by workspace and session, so an old read can
// never populate a different chat. Polls run serially and never count as taps.
export function useDshRead<T>(read: () => Promise<T>, poll = false, onLoading?: (value: boolean) => void) {
  const latest = useRef(read)
  useLayoutEffect(() => {
    latest.current = read
  })
  const [value, setValue] = useState<T>()
  const [error, fail] = useState(false)
  const [index, setIndex] = useState(0)
  const loading = !value && !error
  useLayoutEffect(() => {
    if (!loading || !onLoading) return
    onLoading(true)
    return () => onLoading(false)
  }, [loading, onLoading])
  useEffect(() => {
    let active = true
    let timer: ReturnType<typeof setTimeout>
    async function load() {
      try {
        const result = await latest.current()
        if (!active) return
        setValue(result)
        fail(false)
        if (poll) timer = setTimeout(load, 3000)
      } catch {
        if (!active) return
        setValue(undefined)
        fail(true)
      }
    }
    void load()
    return () => {
      active = false
      clearTimeout(timer)
    }
  }, [index, poll])
  return {
    value,
    error,
    refresh: () => {
      fail(false)
      setIndex((i) => i + 1)
    },
  }
}

export function DshLoading({ zh, error, refresh }: { zh: boolean; error: boolean; refresh: () => void }) {
  const t = useTheme()
  return (
    <View style={[s.center, { flex: 1, padding: 22, gap: 8 }]}>
      {!error && <ActivityIndicator color={t.ink} />}
      <Text accessibilityLiveRegion="polite" style={[s.sub, { textAlign: 'center', color: t.sub }]}>
        {error
          ? zh
            ? '暂时无法读取会话，请检查电脑连接和访问权限。'
            : 'Check your connection and session access.'
          : zh
            ? '正在同步 DSH 会话…'
            : 'Syncing DSH sessions…'}
      </Text>
      {error && (
        <Tap label={zh ? '重试' : 'Retry'} onPress={refresh} style={[s.action, { paddingHorizontal: 18 }]}>
          <Text style={{ fontWeight: '600', color: t.ink }}>{zh ? '重试' : 'Retry'}</Text>
        </Tap>
      )}
    </View>
  )
}

export function DshChat({
  dsh,
  onLoading,
  target,
  workspace,
  actions,
  zh,
  view,
  setEditing,
  ...chat
}: Pick<
  React.ComponentProps<typeof LiveChat>,
  'compact' | 'short' | 'editing' | 'setEditing' | 'activity' | 'showDevice'
> &
  Pick<LiveProps, 'actions' | 'zh' | 'view'> & {
    dsh: ReturnType<typeof useDsh>
    onLoading: (value: boolean) => void
    target: Target
    workspace: LiveWorkspace
  }) {
  const t = useTheme()
  const status = dsh.draft?.status
  const { value, error, refresh } = useDshRead(() => actions.session!(workspace.id, target.id), true, onLoading)
  const writable = !!(
    value?.writable &&
    !readOnly(target) &&
    view.role === 'control' &&
    view.permissions?.sendSession !== false &&
    actions.sendSession
  )
  useEffect(() => {
    if (!writable) setEditing(false)
  }, [writable, setEditing])
  async function send() {
    if (!writable) return
    await dsh.send()
    refresh()
  }
  if (!value) return error ? <DshLoading {...{ error, refresh, zh }} /> : null
  const notice =
    status &&
    {
      sending: zh ? '发送中…' : 'Sending…',
      accepted: zh ? '已发送到原会话' : 'Sent to this session',
      rejected: zh ? '电脑未受理，请核对权限后重试。' : 'Not accepted. Check access before retrying.',
      uncertain: zh
        ? '送达情况不明，请核对会话后再发送。'
        : 'Delivery unknown. Check this chat before sending again.',
    }[status]
  const check = zh ? '已核对' : 'Checked'
  return (
    <View nativeID="dshSession" style={{ flex: 1 }}>
      <LiveChat
        {...chat}
        {...{ setEditing, zh }}
        dsh
        readOnlyLabel={readOnly(target) ? sessionLabels(target, zh) : undefined}
        busy={dsh.busy || status === 'uncertain'}
        view={{ role: writable ? 'control' : 'view', draft: value.running ? (value.draft ?? '') : '' }}
        topics={{
          workspace,
          thread: target,
          feed: value.messages,
          drafting: value.running,
          draft: dsh.draft?.text ?? '',
          edit: dsh.edit,
          send,
        }}
        feedback={
          notice &&
          writable && (
            <View style={[s.row, { gap: 8, paddingHorizontal: 18 }]}>
              <Text accessibilityLiveRegion="polite" style={[s.sub, { flex: 1, color: t.sub }]}>
                {notice}
              </Text>
              {status === 'uncertain' && (
                <Tap label={check} onPress={dsh.reviewed} style={[s.center, { minHeight: 44 }]}>
                  <Text style={{ color: t.ink, fontWeight: '600' }}>{check}</Text>
                </Tap>
              )}
            </View>
          )
        }
      />
    </View>
  )
}
