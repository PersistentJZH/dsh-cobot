import React, { useRef, useState } from 'react'
import { ScrollView, Text, TextInput, View } from 'react-native'
import { BotFace, Icon, Portrait } from './art'
import type { LiveProps, LiveRoom } from './LiveScreen'
import { Header, LiveSheet, Row, Section } from './LiveSheet'
import { Tap, styles as s, useTheme } from './ui'

export type Form = 'newTask' | 'newGroup' | 'newBot'
type Props = LiveProps & {
  form: Form
  initialWorkspace?: string
  source?: LiveRoom
  bots: LiveRoom[]
  back: () => void
  complete: (roomId: string) => void
  assign: (text: string, roomId: string, save: boolean, workspaceId?: string) => Promise<boolean>
}

function Field({
  label,
  hint,
  value,
  edit,
  max,
  multi,
}: {
  label: string
  hint: string
  value: string
  edit: (s: string) => void
  max: number
  multi?: boolean
}) {
  const t = useTheme()
  return (
    <>
      <Section>{label}</Section>
      <TextInput
        accessibilityLabel={label}
        placeholder={hint}
        maxLength={max}
        value={value}
        onChangeText={edit}
        placeholderTextColor={t.quiet}
        autoComplete="off"
        multiline={multi}
        textAlignVertical={multi ? 'top' : 'center'}
        style={{
          fontSize: 16,
          lineHeight: 23,
          color: t.ink,
          minHeight: multi ? 105 : 47,
          backgroundColor: t.dim,
          borderRadius: 14,
          paddingHorizontal: 14,
          paddingVertical: 11,
        }}
      />
    </>
  )
}

export function LiveCreate(props: Props) {
  const { form, back, zh, actions, view, complete, bots, source, top, bottom, assign, initialWorkspace } =
    props
  const t = useTheme()
  const task = form === 'newTask',
    bot = form === 'newBot'
  const [ownerId, setOwner] = useState(source?.members?.[0] ?? source?.id ?? 'cobot')
  const [workspace, setWorkspace] = useState(initialWorkspace)
  const [sheet, setSheet] = useState<'owner' | 'project'>()
  const [avatar, setAvatar] = useState(4)
  const [name, setName] = useState('')
  const [role, setRole] = useState('')
  const [text, setText] = useState('')
  const [picked, setPicked] = useState<string[]>([])
  const [waiting, setWaiting] = useState(false)
  const [error, setError] = useState('')
  const [uncertain, setUncertain] = useState(false)
  const sending = useRef(false)
  const group = source?.members ? source : undefined
  // A task's historical workspace is not a grant. Scope choices against the
  // live room directory, including the intersection shared by a group.
  const eligible = (id: string, projectId: string) =>
    id === 'cobot' || view.rooms?.find((r) => r.id === id)?.workspaceIds?.includes(projectId)
  const candidates = bots.filter(
    (b) => (!group || group.members?.includes(b.id)) && (!workspace || eligible(b.id, workspace)),
  )
  const owner = candidates.find((b) => b.id === ownerId)
  const projects = view.workspaces?.filter((p) => !task || eligible(group?.id ?? ownerId, p.id))
  const project = projects?.find((p) => p.id === workspace)
  const title = task
    ? zh
      ? '新建任务'
      : 'New task'
    : bot
      ? zh
        ? '新建 Bot'
        : 'New bot'
      : zh
        ? '发起群聊'
        : 'New group'
  const nameError = /[@＠]/.test(name)
    ? zh
      ? '名称中不能包含 @'
      : 'Names cannot contain @'
    : bots.concat(view.rooms ?? []).some((r) => r.name.toLowerCase() === name.trim().toLowerCase())
      ? zh
        ? '名称已被使用，请换一个'
        : 'This name is taken'
      : ''
  const valid = task
    ? !!text.trim() && !!owner && (!workspace || !!project)
    : !!name.trim() && !nameError && (bot || picked.length >= 2)
  const canSave = task && !group && ownerId === 'cobot'
  const running = task && (group ?? owner)?.running
  const ready = valid && !running && !props.busy && !props.lookup && !waiting && !uncertain
  const submit = task
    ? zh
      ? '交给' + (owner?.name ?? '助手')
      : 'Assign to ' + (owner?.name ?? 'assistant')
    : bot
      ? zh
        ? '创建并开始对话'
        : 'Create and chat'
      : (zh ? '创建群聊' : 'Create group') + ' (' + picked.length + ')'
  function toggle(id: string) {
    setPicked((old) => (old.includes(id) ? old.filter((x) => x !== id) : [...old, id]))
  }
  async function publish(save = false) {
    if (!ready || sending.current) return
    sending.current = true
    setWaiting(true)
    setError('')
    try {
      if (task && owner) {
        const target = group ?? owner
        const prompt = save
          ? text.trim()
          : [
              group && '@' + owner.name,
              zh ? '请创建并执行任务' : 'Create and run a task',
              target.id !== 'cobot' &&
                project &&
                (zh ? '工作区「' + project.name + '」' : 'in ' + project.name),
              text.trim(),
            ]
              .filter(Boolean)
              .join(' ')
        if (await assign(prompt, target.id, save, project?.id)) return
      } else {
        const result = bot
          ? await actions.createBot!({
              name: name.trim(),
              avatar,
              role: role.trim(),
              instructions: text.trim(),
              workspaceIds: picked,
            })
          : await actions.createGroup!({ name: name.trim(), members: picked, goal: text.trim() })
        if (result.status === 'accepted') {
          complete(result.roomId ?? '')
          return
        }
        if (result.status === 'uncertain') throw Error()
      }
      setError(zh ? '电脑未受理，请检查名称和权限。' : 'Not accepted. Check the name and your permissions.')
    } catch {
      setUncertain(true)
      setError(zh ? '结果待确认，请先在电脑上核对。' : 'Check the result on your computer before retrying.')
    } finally {
      sending.current = false
      setWaiting(false)
    }
  }
  const chooseProjects = zh ? '关联工作区' : 'Link workspaces'
  const workspaceLabel = zh ? '工作区' : 'Workspace'
  const ownerLabel = zh ? '执行助手' : 'Assistant'
  return (
    <>
      <Header {...{ title, zh, back }} />
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ paddingHorizontal: 19, paddingBottom: 18 }}
      >
        {bot && (
          <>
            <Section>{zh ? '头像' : 'Portrait'}</Section>
            <View style={[s.between, { marginVertical: 6 }]}>
              {[4, 2, 1, 3, 5].map((id) => (
                <Tap
                  label={(zh ? '头像 ' : 'Portrait ') + id}
                  key={id}
                  onPress={() => setAvatar(id)}
                  selected={id === avatar}
                  style={{
                    padding: 3,
                    borderWidth: 2,
                    borderColor: id === avatar ? t.ink : 'transparent',
                    borderRadius: 17,
                  }}
                >
                  <BotFace size={42} avatar={id} />
                </Tap>
              ))}
            </View>
          </>
        )}
        {!task && (
          <>
            <Field
              label={bot ? (zh ? 'Bot 名称' : 'Bot name') : zh ? '群聊名称' : 'Group name'}
              hint={bot ? (zh ? '例如，小码' : 'e.g. Ada') : zh ? '例如，产品研发群' : 'e.g. Product team'}
              value={name}
              edit={setName}
              max={32}
            />
            {!!nameError && (
              <Text accessibilityRole="alert" style={[s.sub, { color: t.ink, marginTop: 6 }]}>
                {nameError}
              </Text>
            )}
          </>
        )}
        {bot && (
          <Field
            label={zh ? '岗位 · 选填' : 'Role · Optional'}
            hint={zh ? '例如，研发工程师' : 'e.g. Engineer'}
            value={role}
            edit={setRole}
            max={120}
          />
        )}
        <Field
          label={
            task
              ? zh
                ? '任务目标'
                : 'Task objective'
              : bot
                ? zh
                  ? '工作职责 · 选填'
                  : 'Responsibilities · Optional'
                : zh
                  ? '群目标 · 选填'
                  : 'Goal · Optional'
          }
          hint={
            task
              ? zh
                ? '描述目标和验收要求…'
                : 'Describe the goal and acceptance criteria…'
              : bot
                ? zh
                  ? '主要负责哪些工作？'
                  : 'What is this bot responsible for?'
                : zh
                  ? '成员需要一起完成哪些工作？'
                  : 'What will the group work on?'
          }
          value={text}
          edit={setText}
          multi
          max={task ? 220 : bot ? 2400 : 1200}
        />
        {(!!projects?.length || !!workspace) && (task || bot) && (
          <Row
            label={bot ? chooseProjects : workspaceLabel}
            sub={
              bot
                ? picked.length
                  ? zh
                    ? '已选择 ' + picked.length
                    : picked.length + ' selected'
                  : zh
                    ? '暂不关联'
                    : 'None'
                : (project?.name ?? (zh ? '不指定' : 'Unspecified'))
            }
            icon="folders"
            press={() => setSheet('project')}
          />
        )}
        {task ? (
          <Row
            icon="bot"
            label={ownerLabel}
            sub={owner?.name ?? (zh ? '重新选择' : 'Choose again')}
            press={() => setSheet('owner')}
          />
        ) : (
          !bot && (
            <>
              <Section>{zh ? '选择 2 至 6 位成员' : 'Select 2–6 members'}</Section>
              {bots.map((b) => (
                <Row
                  key={b.id}
                  label={b.name}
                  sub={b.role}
                  selected={picked.includes(b.id)}
                  icon={<Portrait view={view} roomId={b.id} size={34} />}
                  press={() => {
                    if (picked.length < 6 || picked.includes(b.id)) toggle(b.id)
                  }}
                />
              ))}
            </>
          )
        )}
      </ScrollView>
      {task && workspace && (!owner || !project) && (
        <Text style={[s.sub, { color: t.orange, paddingHorizontal: 19 }]}>
          {zh ? '当前助手无此工作区权限，请重新选择。' : 'Choose a workspace shared with this assistant.'}
        </Text>
      )}
      {running && (
        <Text style={[s.sub, { color: t.sub, paddingHorizontal: 19 }]}>
          {zh ? '助手正在回复，结束后即可派发。' : 'Wait for the current reply before assigning the task.'}
        </Text>
      )}
      {!!error && (
        <Text
          accessibilityRole="alert"
          style={[s.sub, { color: t.ink, paddingHorizontal: 19, paddingBottom: 8 }]}
        >
          {error}
        </Text>
      )}
      <View
        style={[
          s.row,
          { paddingHorizontal: 19, paddingBottom: Math.max(bottom, 12), paddingTop: 8, gap: 10 },
        ]}
      >
        {canSave && (
          <Tap
            label={zh ? '仅保存' : 'Save only'}
            nativeID="saveTask"
            onPress={() => publish(true)}
            disabled={!ready}
            style={[s.action, { backgroundColor: t.dim, paddingHorizontal: 16 }]}
          >
            <Text style={{ color: t.ink }}>{zh ? '仅保存' : 'Save only'}</Text>
          </Tap>
        )}
        <Tap
          label={submit}
          nativeID="publish"
          onPress={() => publish()}
          disabled={!ready}
          style={[s.action, { flex: 1, backgroundColor: t.accent, paddingHorizontal: 9 }]}
        >
          <Text numberOfLines={1} style={[s.label, { fontSize: 15, color: t.onAccent }]}>
            {waiting ? '…' : submit}
          </Text>
        </Tap>
      </View>
      {sheet && (
        <LiveSheet
          title={sheet === 'owner' ? ownerLabel : bot ? chooseProjects : workspaceLabel}
          {...{ zh, top, bottom }}
          close={() => setSheet(undefined)}
        >
          {sheet === 'owner' ? (
            candidates.map((b) => (
              <Row
                key={b.id}
                label={b.name}
                sub={b.role}
                selected={b.id === ownerId}
                icon={<Portrait view={view} roomId={b.id} size={34} />}
                press={() => {
                  setOwner(b.id)
                  setSheet(undefined)
                }}
              />
            ))
          ) : (
            <>
              {!bot && (
                <Row
                  label={zh ? '不指定' : 'Unspecified'}
                  selected={!project}
                  press={() => {
                    setWorkspace(undefined)
                    setSheet(undefined)
                  }}
                />
              )}
              {projects?.map((p) => (
                <Row
                  key={p.id}
                  label={p.name}
                  selected={bot ? picked.includes(p.id) : workspace === p.id}
                  press={() => {
                    if (bot) toggle(p.id)
                    else {
                      setWorkspace(p.id)
                      setSheet(undefined)
                    }
                  }}
                />
              ))}
              {bot && (
                <Tap
                  label={zh ? '完成' : 'Done'}
                  onPress={() => setSheet(undefined)}
                  style={[s.action, { backgroundColor: t.accent }]}
                >
                  <Icon name="check" color={t.onAccent} />
                  <Text style={{ color: t.onAccent }}>{zh ? '完成' : 'Done'}</Text>
                </Tap>
              )}
            </>
          )}
        </LiveSheet>
      )}
    </>
  )
}
