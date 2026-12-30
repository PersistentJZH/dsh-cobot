import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createReplyText } from '../client/chat.js'
import { createCrew } from '../client/crew.js'
import { createTaskCenter } from '../client/task-center.js'
import { createComposerMenus } from '../client/composer.js'
import { createCrewForms } from '../client/crew-forms.js'
import { crewTargets } from '../src/cobot-crew-chat.ts'
import { createMentions } from '../client/mentions.js'
import { hasFileMention } from '../src/cobot-mentions.ts'

// Render the panel with live event handlers and a local RPC recorder. The
// browser supplies form entries; pass those directly to the form's onSave.
function panel(page = 'chat', room = 'team') {
  const data = {
    enabled: true, running: false, readOnly: false,
    bots: [{ id: 'cobot', name: 'CoBot' },
      { id: 'qa', name: '小测', avatar: 2, workspaceIds: ['app'] },
      { id: 'edit', name: '小编', avatar: 3, workspaceIds: [] }],
    groups: [{ id: 'team', name: '开发组', members: ['cobot', 'qa'] }],
    workspaces: [{ id: 'app', title: 'App' }], note: { text: 'original', version: 'v1' },
    messages: [{ id: 1, room, sender: 'qa', text: 'draft' }],
  }
  const ui = { data, calls: [], open: page === 'chat' && room === 'cobot' ? { workspaces: true, connectors: true } : {} }
  ui.main = { cobotEnabled: true, readOnly: false, workspaces: [{ id: 'app', title: 'App', path: '/app', granted: true }] }
  const { summarize } = createTaskCenter({ React: {}, t: key => key,
    settled: status => ['complete', 'ended', 'failed', 'stopped'].includes(status) })
  // Conditional profile lists must not shift hook slots in an open editor.
  let component, indices
  const hooks = {}
  function slot() {
    indices[component] = (indices[component] || 0) + 1
    return component + ':' + indices[component]
  }
  const { Panel, Overview, Connectors, AssistantPermissions, RoomAction, BotSelection } = createCrew({
    createReplyText, date: value => 'time-' + value,
    ctx: { get: service => service === 'contextMenus' && { notify: text => { ui.notification = text } } },
    createComposerMenus, createMentions, hasFileMention, explain: error => 'error.' + error.code,
    React: {
      createContext: () => ({ Provider: ({ children }) => children }),
      useContext: () => ({ open: ui.open, visible: true, toggle: key => { ui.open[key] = !ui.open[key] } }),
      useState(initial) {
        const i = slot()
        if (!(i in hooks)) hooks[i] = typeof initial === 'function' ? initial() : initial
        return [hooks[i], value => { hooks[i] = typeof value === 'function' ? value(hooks[i]) : value }]
      },
      useRef: current => hooks[slot()] ??= { current },
      memo: fn => fn, useId: () => 'mentions', useEffect() {},
      useLayoutEffect(effect, deps) {
        if (component === 'History:') ui.history.push(effect)
        if (component === 'Chat:' && ui.layouts) return ui.layouts.push(effect)
        if (component === 'Chat:' && ui.takeTask && deps?.[0] === ui.takeTask) effect()
      },
    },
    createCrewForms, crewTargets, avatars: { Still: () => '' }, Problem: () => '', Markdown: ({ text }) => text,
    t: (key, args) => key === 'language' ? 'zh' : key === 'crew.selectedSkills' ? key + '-' + args.count :
      key + (args?.name || args?.tool || ''),
    useView(method, args, interval, merge) {
      if (method === 'settings') {
        ui.settingsRead = [method, args, interval]
        return { data: ui.main }
      }
      if (args?.action === 'toolDetail') {
        ui.detailRequest = args
        return ui.detailView || {}
      }
      if (args?.action === 'list') ui.directoryRead = [method, args, interval]
      if (args?.action === 'removePreview') {
        ui.previewRead = args
        return !method || ui.loading ? {} : { data: { items: args.rooms.map(room => ({
          room, version: 'v1-' + room, messages: 5, tasks: 1, sessions: 2, native: 1, worktrees: 1, schedules: 0,
          ...ui.preview?.[room],
        })) } }
      }
      if (args?.action === 'cleanupList') {
        ui.cleanupRead = [method, args, interval]
        return { data: { items: ui.cleanups || [] } }
      }
      if (args?.action === 'chat' && merge) ui.merge = merge
      if (args?.action === 'chat' && !merge && args.limit === 1) ui.rowRead = args
      if (method && args?.action === 'chat' && args.before) {
        ui.before = args.before
        return ui.pages?.[args.before] || {}
      }
      if (typeof method === 'function') {
        ui.lookup = () => method(args, new AbortController().signal)
        return { data: { files: ui.files || [], hasWorkspaces: true } }
      }
      if (method === 'models') return { data: ui.models || [] }
      if (method === 'modelEfforts') {
        ui.effortRoute = args
        return { data: ui.efforts }
      }
      if (args.action === 'connectors') {
        ui.connectorRead = [method, args]
        ui.read = [method, args]
        return { data: ui.apps }
      }
      if (args.action === 'skills') {
        ui.read = [method, args]
        return { data: ui.catalog }
      }
      return method ? { data } : {}
    },
    useAction: () => ({ busy: ui.busy, run: async (fn, args) => {
      if (typeof fn === 'function') await fn()
      else if (fn === 'configure') ui.calls.push([fn, args])
      else { assert.equal(fn, 'cobot'); ui.calls.push(args) }
      return true
    } }),
    async call(method, args) {
      assert.equal(method, 'cobot')
      assert.equal(args.op, 'crew')
      ui.calls.push(args)
      if (args.action === 'withdraw' && ui.withdrawError) throw ui.withdrawError
      if (ui.failed || (ui.failRoom && ui.failRoom === args.room)) throw Error('delivery_uncertain')
      if (args.action === 'remove' || args.action === 'cleanupRetry')
        return ui.result || { status: 'done', cleaned: 1, retained: 0, failed: 0 }
      return { id: 'new' }
    },
    openCrew: (...args) => { ui.opened = args },
    openHub: (...args) => { ui.hub = args },
    openCoBot: text => { ui.cobotDraft = text },
    h(type, props, ...children) {
      if (children[0] === 'room-tasks') ui.taskVisit = props.key
      if (props?.className === 'mb-crew-call') ui.toggleCall = open => props.onToggle({ currentTarget: { open } })
      if (props?.onSave) ui.save = props.onSave
      if (typeof type === 'function') {
        if (type.name === 'Overview' && props?.hidden) return ''
        const parent = component
        component = type.name + ':' + (props?.kind || '')
        const result = type({ ...props, children })
        component = parent
        return result
      }
      if (props?.['data-memory']) ui.controls[props['data-memory'].replace(/^crew-/, '')] = props
      if (props?.['data-memory'] === 'crew-select-bot') ui.picks[props.value] = props
      if (props?.['data-memory'] === 'room-connector') ui.grants[props['data-app']] = props
      if (props?.['data-memory'] === 'bot-permissions') ui.botRows[props['data-bot']] = props
      if (props?.className === 'mb-bot-permissions') props.ref.current = {
        querySelector: () => {
          const id = ['workspaces', 'skills'].find(key => ui.controls['save-' + key])
          return id && { closest: () => ({ dataset: { id } }) }
        },
      }
      if (props?.['data-memory'] === 'workspace-grant') ui.mainGrants.push(props)
      if (type === 'input' || type === 'textarea') ui.fields[props.name || 'composer'] = props
      if (type === 'input' && props.name === 'workspaceIds') ui.spaces[props.value] = props
      if (type === 'input' && props.name === 'skillIds') ui.skills[props.value] = props
      if (props?.className === 'mb-thread' && ui.thread) {
        props.ref.current = ui.thread
        ui.scroll = () => props.onScroll({ currentTarget: ui.thread })
      }
      if (props?.className === 'mb-log' && ui.log) props.ref.current = ui.log
      if (type === 'textarea' && !props.name && ui.field) props.ref.current = ui.field
      if (props?.className === 'mb-crew-row') ui.rowIds.push(props['data-message-id'])
      if (type === 'article' && props['data-question']) ui.highlighted.push(props['data-message-id'])
      if (props?.className === 'mb-crew-reference') ui.referenceId = props['data-task-id']
      if (type === 'select') ui.fields[props.name || 'select'] = props
      if (props?.className === 'mb-composer') ui.submit = props.onSubmit
      if (props?.className === 'mb-crew-task') ui.card = props
      if (props?.role === 'option') ui.options.push(props)
      if (props?.role === 'menuitemradio') ui.choices.push(props)
      const text = children.flat(Infinity).filter(Boolean).join(' ')
      if (type === 'details' && ['mb-crew-repeat', 'mb-crew-project'].includes(props.className))
        ui.disclosures.push({ summary: children[0], contents: children[1], open: !!props.open })
      if (type === 'button' && text === 'cancel') ui.cancel = props.onClick
      if (type === 'button' && text === 'crew.older') ui.older = props
      if (props?.className === 'mb-crew-capability') ui.capabilities.push(props['data-id'])
      if (props?.role === 'tablist' && props['aria-label'] === 'crew.botInfo') ui.settingsTabs = props
      if (props?.role === 'tabpanel') {
        ui.tabPanels.push(props)
        if (props.hidden) return ''
      }
      if (props?.['data-memory'] === 'crew-progress') ui.progress = text
      if (props?.className === 'mb-crew-info') ui.profile = text
      if (type === 'aside' && props?.['aria-label'] === 'crew.overview' && !props.hidden) ui.overview = text
      return text
    },
  })
  function Automations(props) { ui.automation = props }
  Automations.Inline = ({ owner, Section }) => Section({ id: 'automations', title: 'auto.title',
    icon: 'clock', summary: 'schedule-' + owner })
  ui.render = () => {
    component = 'root'
    indices = {}
    ui.options = []
    ui.disclosures = []
    ui.choices = []
    ui.fields = {}
    ui.spaces = {}
    ui.skills = {}
    ui.history = []
    ui.rowIds = []
    ui.highlighted = []
    ui.referenceId = undefined
    ui.controls = {}
    ui.progress = undefined
    ui.capabilities = []
    ui.tabPanels = []
    ui.settingsTabs = undefined
    ui.grants = {}
    ui.mainGrants = []
    ui.botRows = {}
    ui.picks = {}
    ui.save = undefined
    ui.cancel = undefined
    ui.profile = undefined
    ui.overview = undefined
    ui.automation = undefined
    if (page === 'permissions') return AssistantPermissions({ settings: ui.main,
      onPermissions: () => { ui.selected = 'main' }, onSettings: tab => { ui.selected = tab },
      onSkills: () => { ui.selected = 'skills' } })
    if (page === 'row-settings' || page === 'row-remove') return RoomAction({ target: { kind: page, id: room },
      close() { ui.closed = true }, removed(id) { ui.removed = id } })
    if (page === 'batch') {
      const bots = data.bots.filter(bot => bot.id !== 'cobot').map(bot => ({
        room: bot.id, bots: [bot], inGroup: data.groups.some(group => group.members.includes(bot.id)), ...bot.status,
      }))
      return BotSelection({ bots, renderRooms: pick => bots.map(entry => pick(entry.room, entry.bots[0].name)),
        close() { ui.closed = true }, created(id) { ui.created = id }, removing(active) { ui.removing = active },
        removed(id) { (ui.deleted ??= []).push(id) } })
    }
    if (page === 'overview') return Overview({ room: { id: room, name: '小鱼', role: '主助手' }, data,
      Automations, open: ui.open, toggle: key => { ui.open[key] = !ui.open[key] },
      overview: { all: 'all-tasks', tree: () => 'task-overview' },
      settings: () => { ui.selected = 'assistant' }, close: () => { ui.closed = true } })
    if (room === 'cobot') return Connectors({ room, name: 'CoBot', close() { ui.closed = true },
      settings: ui.hubSettings, onSettings: ui.onSettings, onSkills: ui.onSkills })
    const text = Panel({ page, room, Automations, takeTask: ui.takeTask, useRoomTasks(options) {
      ui.tasks = options
      const tasks = (data.tasks || []).filter(task => !task.room || task.room === room)
      const model = summarize(tasks.map(task => ({ ...task, room })), new Map(), data.readOnly)
      return { model, reviewLinks: ui.reviewLinks, panel: options.target && 'room-tasks', empty: !data.tasks?.length,
        overview: options.visible ? { all: 'all-tasks', tree: () => 'task-overview' } : undefined }
    } })
    // Leaving settings unmounts its editors. Switching tabs only hides them.
    for (const name of ['Details:', 'Editor:bot', 'BotNote:']) {
      if (indices[name]) continue
      for (const key in hooks) if (key.startsWith(name + ':')) delete hooks[key]
    }
    return text
  }
  ui.click = name => { ui.controls[name].onClick(); return ui.render() }
  ui.toggleAll = () => { ui.controls['select-all'].onChange(); return ui.render() }
  ui.settings = () => {
    const info = ui.click('info')
    return data.groups.some(g => g.id === room) ? info : ui.click('settings')
  }
  ui.fill = (name, value) => {
    const target = { value, selectionStart: value.length, selectionEnd: value.length }
    ui.fields[name].onChange({ target, currentTarget: target })
    return ui.render()
  }
  ui.render()
  return ui
}

test('sidebar settings and deletion use the requested Bot, without opening its chat', async () => {
  const settings = panel('row-settings', 'edit')
  assert.deepEqual(settings.rowRead, { op: 'crew', action: 'chat', room: 'edit', limit: 1 })
  assert.equal(settings.fields.name.value, '小编')
  settings.fill('name', '编辑')
  await settings.save(new Map([['role', '审稿'], ['instructions', '验证正文']]))
  assert.deepEqual(settings.calls, [{ op: 'crew', action: 'saveBot', bot: {
    id: 'edit', name: '编辑', avatar: 3, role: '审稿', instructions: '验证正文',
  } }])
  assert.equal(settings.closed, true)
  assert.equal(settings.opened, undefined)

  const cancelled = panel('row-remove', 'edit')
  assert.match(cancelled.render(), /crew.removeHint小编/)
  assert.equal(cancelled.controls.confirm.disabled, false)
  cancelled.cancel()
  assert.equal(cancelled.closed, true)
  assert.deepEqual(cancelled.calls, [])

  const deleted = panel('row-remove', 'edit')
  await deleted.save()
  assert.deepEqual(deleted.calls, [{ op: 'crew', action: 'remove', room: 'edit', version: 'v1-edit', projects: false }])
  assert.equal(deleted.removed, 'edit')
  assert.equal(deleted.opened, undefined)
  assert.match(deleted.notification, /crew.cleanupCounts/)
})

test('deletion previews guard consent across loading, a changed version and a new task', async () => {
  const ui = panel('row-remove', 'edit')
  assert.deepEqual(ui.previewRead, { op: 'crew', action: 'removePreview', rooms: ['edit'] })
  assert.match(ui.render(), /crew.resources.messages 5.*crew.resources.native 1.*crew.keepProjects/)
  assert.equal(ui.fields.projects.checked, false)
  ui.loading = true
  ui.render()
  assert.equal(ui.controls.confirm.disabled, true)
  await ui.save()
  assert.deepEqual(ui.calls, [])
  ui.loading = false
  ui.render()
  ui.fields.projects.onChange({ target: { checked: true } })
  assert.match(ui.render(), /crew.deleteProjectsHint/)
  ui.preview = { edit: { version: 'updated' } }
  ui.render()
  assert.equal(ui.fields.projects.checked, false)
  ui.preview.edit.blocked = 'task_in_progress'
  assert.match(ui.render(), /error.task_in_progress/)
  assert.equal(ui.controls.confirm.disabled, true)
  delete ui.preview.edit.blocked
  ui.render()
  ui.fields.projects.onChange({ target: { checked: true } })
  ui.render()
  ui.result = { status: 'pending', cleaned: 1, retained: 1, failed: 2 }
  await ui.save()
  assert.deepEqual(ui.calls, [{ op: 'crew', action: 'remove', room: 'edit', version: 'updated', projects: true }])
  assert.match(ui.notification, /crew.cleanup.pending/)
})

test('cleanup list only scans on demand and requires review before reclaiming historical resources', async () => {
  const ui = panel('list')
  assert.equal(ui.cleanupRead, undefined)
  assert.match(ui.click('cleanup'), /crew.cleanupEmpty/)
  assert.deepEqual(ui.cleanupRead, ['cobot', { op: 'crew', action: 'cleanupList' }, 5000])
  ui.cleanups = [{ room: 'historical', created: 0, status: 'legacy', sessions: 3, tasks: 1, version: 'legacy' }]
  assert.match(ui.render(), /crew.cleanup.legacy/)
  assert.deepEqual(ui.calls, [])
  ui.click('review-cleanup')
  assert.equal(ui.fields.projects, undefined)
  await ui.save()
  assert.deepEqual(ui.calls, [{ op: 'crew', action: 'cleanupRetry', room: 'historical', version: 'legacy', projects: false }])
  assert.match(ui.render(), /crew.cleanupCounts/)
})

test('pending cleanup keeps its original consent and disables stale retries', async () => {
  const ui = panel('list')
  const record = { room: 'pending', created: 16000, status: 'pending', sessions: 3, tasks: 1, version: 'pending', projects: true }
  ui.cleanups = [{ ...record, active: true }]
  assert.match(ui.click('cleanup'), /crew.cleanup.running/)
  assert.equal(ui.controls['review-cleanup'], undefined)
  ui.cleanups = [record]
  assert.match(ui.render(), /time-16000/)
  assert.match(ui.click('review-cleanup'), /crew.cleanupRetryHint/)
  assert.equal(ui.fields.projects, undefined)
  ui.cleanups = [{ ...record, version: 'completed', status: 'done' }]
  assert.match(ui.render(), /error.conflict/)
  assert.equal(ui.controls.confirm.disabled, true)
  await ui.save()
  assert.deepEqual(ui.calls, [])
  ui.cleanups = [record]
  ui.render()
  await ui.save()
  assert.deepEqual(ui.calls, [{ op: 'crew', action: 'cleanupRetry', room: 'pending', version: 'pending', projects: true }])
})

test('retained sessions need fresh, explicit consent and a server grant for deeper cleanup', async () => {
  const ui = panel('list')
  ui.cleanups = [{ room: 'retained', status: 'retained', projects: true, canDeep: true, sessions: 3, version: 'new' }]
  ui.click('cleanup')
  ui.click('review-cleanup')
  assert.equal(ui.fields.projects.checked, false)
  ui.fields.projects.onChange({ target: { checked: true } })
  ui.render()
  await ui.save()
  assert.deepEqual(ui.calls, [{ op: 'crew', action: 'cleanupRetry', room: 'retained', version: 'new', projects: true }])
})

test('the sidebar confirmation respects a fresh read-only, group, reply or task restriction', () => {
  const grouped = panel('row-remove', 'qa')
  assert.match(grouped.render(), /crew.inGroup/)
  assert.equal(grouped.controls.confirm.disabled, true)
  const ui = panel('row-remove', 'edit')
  for (const [key, value, reason] of [
    ['readOnly', true, 'error.read_only'], ['running', true, 'crew.replying'],
    ['tasks', [{ phase: 'awaiting_user' }], 'error.task_in_progress'],
  ]) {
    ui.data[key] = value
    assert.ok(ui.render().includes(reason))
    assert.equal(ui.controls.confirm.disabled, true)
    delete ui.data[key]
  }
  assert.deepEqual(ui.calls, [])
})

test('multi-select keeps bot identities through reordering and prefills only the selected group members', async () => {
  const ui = panel('batch')
  assert.equal(ui.controls['select-remove'].disabled, true)
  assert.equal(ui.picks.qa['aria-label'], '小测')
  assert.equal(ui.controls['select-all'].checked, false)
  ui.picks.qa.onChange({ target: { checked: true } })
  ui.data.bots.reverse()
  ui.render()
  assert.equal(ui.picks.qa.checked, true)
  assert.equal(ui.picks.edit.checked, false)
  assert.equal(ui.controls['select-group'].disabled, true)
  ui.toggleAll()
  assert.equal(ui.controls['select-all'].checked, true)
  assert.equal(ui.controls['select-group'].disabled, false)
  ui.data.bots.push({ id: 'other', name: 'Other' })
  ui.render()
  assert.equal(ui.picks.other.checked, false)
  ui.click('select-group')
  ui.fill('name', 'Review team')
  assert.deepEqual(ui.calls, [])
  await ui.save(new Map([['goal', 'Check changes']]))
  assert.deepEqual(ui.calls, [{ op: 'crew', action: 'saveGroup',
    group: { name: 'Review team', members: ['edit', 'qa'], goal: 'Check changes' } }])
  assert.equal(ui.created, 'new')
})

test('the group limit never silently truncates selection or limits batch deletion', () => {
  const ui = panel('batch')
  for (let i = 0; i < 5; i++) ui.data.bots.push({ id: String(i), name: 'Bot ' + i })
  ui.render()
  assert.match(ui.toggleAll(), /crew.chooseMembers/)
  assert.equal(ui.controls['select-group'].disabled, true)
  assert.equal(ui.controls['select-remove'].disabled, false)
  ui.picks.qa.onChange({ target: { checked: false } })
  ui.render()
  assert.equal(ui.controls['select-group'].disabled, false)
  ui.click('select-group')
  ui.fill('name', 'Team')
  ui.data.bots.pop()
  assert.match(ui.render(), /error.conflict/)
  assert.equal(ui.controls.confirm.disabled, true)
  assert.deepEqual(ui.calls, [])
})

test('batch confirmation never expands its targets or deletes protected bots after a refresh', async () => {
  const ui = panel('batch')
  ui.data.bots.push({ id: 'pending', name: 'Pending', status: { attentionCount: 1 } },
    { id: 'busy', name: 'Busy', status: { taskState: 'running' } }, { id: 'free', name: 'Free' })
  ui.render()
  ui.toggleAll()
  const prompt = ui.click('select-remove')
  assert.match(prompt, /crew.inGroup/)
  assert.match(prompt, /error.task_in_progress/)
  ui.cancel()
  ui.render()
  assert.ok(Object.values(ui.picks).every(pick => pick.checked))
  assert.deepEqual(ui.calls, [])
  ui.click('select-remove')
  ui.data.groups = []
  ui.data.bots.find(bot => bot.id === 'edit').status = { running: true }
  ui.data.bots.push({ id: 'new', name: 'New' })
  assert.match(ui.render(), /crew.replying/)
  await ui.save()
  assert.deepEqual(ui.calls, [{ op: 'crew', action: 'remove', room: 'free', version: 'v1-free', projects: false }])
  assert.deepEqual(ui.deleted, ['free'])
  assert.equal(ui.closed, true)
})

test('batch preview excludes blocked bots, aggregates counts and binds the opt-in to every selected version', async () => {
  const ui = panel('batch')
  ui.data.groups = []
  ui.data.bots.push({ id: 'locked', name: 'Locked' })
  ui.preview = { locked: { blocked: 'in_group' } }
  ui.render()
  ui.toggleAll()
  assert.match(ui.click('select-remove'), /crew.resources.messages 10.*crew.resources.sessions 4.*crew.inGroup/)
  assert.equal(ui.fields.projects.checked, false)
  ui.fields.projects.onChange({ target: { checked: true } })
  ui.preview.edit = { version: 'updated' }
  ui.render()
  assert.equal(ui.fields.projects.checked, false)
  ui.fields.projects.onChange({ target: { checked: true } })
  ui.render()
  await ui.save()
  assert.deepEqual(ui.calls, [
    { op: 'crew', action: 'remove', room: 'qa', version: 'v1-qa', projects: true },
    { op: 'crew', action: 'remove', room: 'edit', version: 'updated', projects: true },
  ])
  assert.match(ui.notification, /crew.cleanupCounts/)
})

test('batch deletion stops at a failure and unchecks only confirmed deletions', async () => {
  const ui = panel('batch')
  ui.data.groups = []
  ui.data.bots.push({ id: 'later', name: 'Later' })
  ui.render()
  ui.toggleAll()
  ui.click('select-remove')
  ui.failRoom = 'edit'
  await assert.rejects(ui.save(), /delivery_uncertain/)
  assert.match(ui.render(), /crew.removeStopped小编/)
  assert.equal(ui.removing, true, 'keep an interruption warning if the sidebar loses its connection')
  assert.equal(ui.save, undefined)
  assert.equal(ui.closed, undefined)
  assert.deepEqual(ui.calls.map(call => call.room), ['qa', 'edit'])
  assert.deepEqual(ui.deleted, ['qa'])
  assert.equal(ui.picks.qa.checked, false)
  assert.equal(ui.picks.edit.checked, true)
  assert.equal(ui.picks.later.checked, true)
})

test('the add menu offers images and room-appropriate references without changing the draft', () => {
  for (const room of ['qa', 'team']) {
    const ui = panel('chat', room)
    const reference = room === 'team' ? 'crew.mentionAll' : 'mentionFiles'
    // The recorder constructs menu items eagerly. Check what the menu actually renders.
    assert.doesNotMatch(ui.fill('composer', 'unfinished'), /crew\.addImage|crew\.mentionAll|mentionFiles/)
    assert.equal(ui.controls.add['aria-expanded'], false)
    const open = ui.click('add')
    assert.ok(open.includes('crew.addImage') && open.includes(reference))
    assert.equal(ui.controls.addImage.role, 'menuitem')
    assert.equal(ui.controls.at.role, 'menuitem')
    assert.equal(ui.controls.add['aria-expanded'], true)
    ui.click('add')
    assert.equal(ui.fields.composer.value, 'unfinished')
    assert.deepEqual(ui.calls, [])
  }
})

test('A private composer names its effective model and changes just that bot’s choice', () => {
  const ui = panel('chat', 'qa')
  ui.data.defaultModel = { provider: 'local', model: 'default-chat' }
  const choice = { provider: 'other', model: 'specialist' }
  ui.models = [{ ...choice, name: 'Specialist' }]
  assert.match(ui.render(), /default-chat/)
  assert.match(ui.controls.model.title, /hostDefault.*local.*default-chat/)
  assert.match(ui.click('model'), /hostDefault.*default-chat.*Specialist/)
  assert.equal(ui.choices[0]['aria-checked'], true)
  ui.choices[1].onClick()
  assert.deepEqual(ui.calls.at(-1), { op: 'crew', action: 'saveBot', bot: { id: 'qa', model: choice } })
  ui.data.bots[1].model = choice
  ui.models = []
  ui.render()
  assert.match(ui.controls.model.title, /other.*specialist/)
  assert.equal(ui.choices[1]['aria-checked'], true)
  ui.choices[0].onClick()
  assert.deepEqual(ui.calls.at(-1), { op: 'crew', action: 'saveBot', bot: { id: 'qa', model: null } })
  ui.data.running = true
  ui.render()
  assert.equal(ui.controls.model.disabled, true)
  assert.equal(panel('chat', 'team').controls.model, undefined)
})

test('the model menu includes the active model’s efforts and allows independent reset', () => {
  const ui = panel('chat', 'qa')
  const model = { provider: 'local', model: 'reasoner' }
  ui.data.defaultModel = { ...model, reasoningEffort: 'deep' }
  ui.efforts = { defaultEffort: 'fast', efforts: [{ id: 'fast', name: 'Quick' }, { id: 'deep', name: 'Thorough' }] }
  ui.render()
  assert.deepEqual(ui.effortRoute, model)
  assert.equal(ui.controls.effort, undefined)
  assert.match(ui.controls.model.title, /reasoner.*reasoningEffort.*Thorough/)
  const open = ui.click('model')
  assert.match(open, /effortPinHint/)
  assert.match(open, /Quick/)
  const effort = id => ui.choices.find(option => option['data-effort'] === id)
  assert.equal(effort('')['aria-checked'], true)
  effort('fast').onClick()
  const selected = { ...model, reasoningEffort: 'fast' }
  assert.deepEqual(ui.calls.at(-1).bot, { id: 'qa', model: selected })
  ui.data.bots[1].model = selected
  assert.doesNotMatch(ui.render(), /effortPinHint/)
  assert.match(ui.controls.model.title, /reasoner.*Quick/)
  assert.equal(effort('fast')['aria-checked'], true)
  effort('').onClick()
  assert.deepEqual(ui.calls.at(-1).bot, { id: 'qa', model })
  // A provider can stop advertising efforts while the bot is still pinned.
  ui.efforts = { efforts: [] }
  ui.render()
  assert.ok(effort(''))
  ui.data.bots[1].model = model
  assert.doesNotMatch(ui.render(), /reasoningEffort/)
  assert.doesNotMatch(ui.controls.model.title, /reasoningEffort/)
  assert.equal(effort(''), undefined)
})

test('desktop pet alerts can be muted from bot settings while a reply is running', async () => {
  const ui = panel('chat', 'qa')
  ui.data.running = true
  ui.settings()
  assert.equal(ui.controls.petAlerts.checked, true)
  assert.equal(ui.controls.petAlerts.disabled, false)
  await ui.controls.petAlerts.onChange({ target: { checked: false } })
  assert.deepEqual(ui.calls.at(-1), { op: 'crew', action: 'petAlerts', room: 'qa', enabled: false })
  ui.data.bots[1].petMuted = true
  ui.data.readOnly = true
  ui.render()
  assert.equal(ui.controls.petAlerts.checked, false)
  assert.equal(ui.controls.petAlerts.disabled, true)
  const group = panel('chat', 'team')
  group.settings()
  assert.equal(group.controls.petAlerts, undefined)
})

test('room memory switches only change their own room and show a global pause', async () => {
  for (const room of ['qa', 'team']) {
    const ui = panel('chat', room)
    ui.data.autoMemory = { enabled: true, paused: true }
    ui.settings()
    if (room === 'qa') ui.click('note')
    assert.match(ui.render(), /crew.autoMemoryPaused/)
    assert.equal(ui.controls.autoMemory.checked, true)
    ui.data.autoMemory.paused = false
    ui.render()
    assert.equal(ui.controls.autoMemory.disabled, false)
    await ui.controls.autoMemory.onChange({ target: { checked: false } })
    assert.deepEqual(ui.calls.at(-1), { op: 'crew', action: 'autoMemory', room, enabled: false })
    ui.data.autoMemory = { enabled: false }
    ui.data.readOnly = true
    ui.render()
    assert.equal(ui.controls.autoMemory.disabled, true)
    assert.equal(ui.controls.autoMemory.checked, false)
  }
})

test('both Bot settings views explain personal memory and keep only room controls in the memory tab', () => {
  for (const [page, room] of [['chat', 'qa'], ['row-settings', 'edit']]) {
    const ui = panel(page, room)
    ui.data.autoMemory = { enabled: false }
    if (page === 'chat') ui.settings()
    assert.match(ui.click('note'), /crew\.botPrivacy/)
    assert.equal(ui.controls.personalMemory, undefined)
    assert.equal(ui.controls.autoMemory.checked, false)
    assert.equal(ui.fields.note.value, ui.data.note.text)
    assert.deepEqual(ui.calls, [])
  }
})

test('A private overview keeps four inline capabilities and both settings entries open the profile tab', () => {
  const ui = panel('chat', 'qa')
  ui.data.note.text = '# Release\n- Check prices'
  ui.data.workspaces.push({ id: 'other', title: 'Other workspace' })
  ui.fill('composer', 'unsent')
  assert.equal(ui.controls.info.title, 'crew.overview')
  assert.equal(ui.tasks.visible, false)
  ui.click('info')
  assert.equal(ui.tasks.privateRoom, true)
  assert.equal(ui.tasks.visible, true)
  assert.match(ui.overview, /小测.*all-tasks.*crew\.capabilities.*crew\.workspaces.*connectors\.title.*skills\.title.*auto\.title.*schedule-qa.*task-overview/)
  assert.doesNotMatch(ui.overview, /Release|Check prices|crew\.botNote|crew\.sessionMemory/)
  assert.equal(ui.controls.note, undefined)
  assert.equal(ui.fields.name, undefined)
  assert.equal(ui.controls.settings.title, 'crew.botInfo')
  assert.equal(ui.controls['edit-workspaces'], undefined)
  assert.equal(ui.controls.remove, undefined)
  const capabilities = ['workspaces', 'connectors', 'skills', 'automations']
  assert.deepEqual(ui.capabilities, capabilities)
  for (const action of capabilities) {
    assert.equal(ui.controls[action]['aria-expanded'], false)
    ui.click(action)
    assert.equal(ui.controls[action]['aria-expanded'], true)
    assert.equal(ui.automation, undefined)
    assert.ok(ui.overview)
  }
  for (const entry of ['settings', 'identity']) {
    ui.click(entry)
    assert.equal(ui.overview, undefined)
    assert.equal(ui.tasks.visible, false)
    assert.match(ui.profile, /crew\.botInfo.*crew\.profileTab.*crew\.botNote/)
    assert.doesNotMatch(ui.profile, /crew\.noteScope/)
    assert.equal(ui.controls['profile-tab'].role, 'tab')
    assert.equal(ui.controls['profile-tab']['aria-selected'], true)
    assert.equal(ui.controls.note.role, 'tab')
    assert.equal(ui.controls.note['aria-selected'], false)
    assert.deepEqual(ui.tabPanels.map(p => p.hidden), [false, true])
    for (const [i, tab] of [ui.controls['profile-tab'], ui.controls.note].entries()) {
      assert.equal(tab['aria-controls'], ui.tabPanels[i].id)
      assert.equal(ui.tabPanels[i]['aria-labelledby'], tab.id)
    }
    assert.equal(ui.fields.name.value, '小测')
    assert.equal(ui.controls.skills, undefined)
    ui.click('overview-back')
    assert.equal(ui.profile, undefined)
    assert.equal(ui.fields.name, undefined)
    assert.match(ui.overview, /task-overview/)
    for (const action of capabilities) assert.equal(ui.controls[action]['aria-expanded'], true)
  }
  assert.equal(ui.fields.composer.value, 'unsent')
  ui.click('close')
  assert.equal(ui.controls.info['aria-expanded'], false)
  assert.equal(ui.tasks.visible, false)
  assert.deepEqual(ui.calls, [])
})

test('Jumping to the same tree twice refocuses it and an ordinary message does not switch trees', async () => {
  const ui = panel('chat', 'qa')
  ui.data.messages = [{ id: 2, room: 'qa', sender: 'user', text: 'review', taskId: 'earlier' }]
  ui.data.tasks = [{ id: 'latest', projects: [] }, { id: 'earlier', phase: 'executing', projects: [{ status: 'running' }] }]
  ui.fill('composer', 'follow up')
  ui.card.onClick()
  ui.render()
  assert.match(ui.overview, /task-overview/)
  assert.match(ui.overview, /crew\.workspaces.*App/)
  assert.equal(ui.tasks.locateTask?.id, 'earlier')
  const firstJump = ui.tasks.locateTask
  ui.card.onClick()
  ui.render()
  assert.deepEqual(ui.tasks.locateTask, { id: 'earlier' })
  assert.notEqual(ui.tasks.locateTask, firstJump)
  assert.equal(ui.tasks.target, undefined)
  assert.equal(typeof ui.tasks.reference, 'function')
  ui.tasks.showTasks(true)
  assert.match(ui.render(), /room-tasks/)
  assert.equal(ui.overview, undefined)
  ui.tasks.back()
  ui.render()
  assert.equal(ui.tasks.visible, true)
  assert.equal(ui.tasks.locateTask?.id, 'earlier')
  assert.equal(ui.fields.composer.value, 'follow up')
  assert.equal(ui.controls.send.disabled, false)
  await ui.submit({ preventDefault() {} })
  assert.deepEqual(ui.calls, [{ op: 'crew', action: 'send', room: 'qa', text: 'follow up' }])
  ui.render()
  assert.equal(ui.tasks.locateTask?.id, 'earlier')
  assert.equal(ui.fields.composer.value, '')
})

test('delivery links open historical details and leave the next message unbound', async () => {
  for (const phase of ['delivered', 'complete', 'failed']) {
    const ui = privateRun()
    const task = ui.data.tasks[0]
    Object.assign(task, { phase, canReference: true })
    task.projects[0].status = phase === 'failed' ? 'failed' : 'complete'
    ui.click('info')
    ui.fill('composer', 'Next request')
    assert.ok(ui.controls.reference)
    ui.card.onClick()
    assert.match(ui.render(), /room-tasks/)
    assert.equal(ui.tasks.target, task.id)
    assert.equal(ui.tasks.locateTask?.id, undefined)
    ui.tasks.back()
    ui.render()
    assert.match(ui.overview, /crew\.workspaces.*App/)
    assert.equal(ui.fields.composer.value, 'Next request')
    await ui.submit({ preventDefault() {} })
    assert.deepEqual(ui.calls, [{ op: 'crew', action: 'send', room: 'qa', text: 'Next request' }])
  }
})

test('Only groups keep separate tasks and memory buttons and dialog-based settings', () => {
  for (const [room, name] of [['qa', '小测'], ['team', '开发组']]) {
    const ui = panel('chat', room)
    if (room === 'qa') {
      assert.equal(ui.controls.tasks, undefined)
      assert.equal(ui.controls.note, undefined)
      ui.click('info')
      assert.equal(ui.controls.note, undefined)
      assert.ok(ui.controls.settings && ui.controls.automations)
      ui.tasks.showTasks(true)
      ui.render()
      ui.tasks.close()
      ui.render()
      assert.equal(ui.controls.info['aria-expanded'], false)
      continue
    }
    assert.ok(ui.controls.tasks && ui.controls.note)
    assert.equal(ui.controls.automations, undefined)
    assert.equal(ui.controls.connectors, undefined)
    ui.fill('composer', 'unsent')
    ui.settings()
    assert.match(ui.profile, /auto\.title/)
    assert.match(ui.profile, /connectors\.title/)
    assert.equal(ui.controls.tools, undefined)
    for (const action of ['automations', 'connectors', 'note', 'edit-tags']) {
      assert.equal(ui.controls[action]['aria-haspopup'], 'dialog')
    }
    ui.click('automations')
    assert.equal(ui.automation.owner, room)
    assert.equal(ui.automation.name, name)
    assert.equal(ui.automation.group, room === 'team')
    ui.automation.close()
    ui.render()
    assert.equal(ui.automation, undefined)
    assert.equal(ui.controls.info['aria-expanded'], true)
    ui.click('close')
    assert.equal(ui.controls.automations, undefined)
    assert.equal(ui.controls.connectors, undefined)
    assert.equal(ui.fields.composer.value, 'unsent')
    assert.deepEqual(ui.calls, [])
  }
})

test('Bot settings keep both drafts across tabs and retain unsaved memory through the overview', async () => {
  const ui = panel('chat', 'qa')
  ui.data.note.text = '# Release\n- Check prices'
  ui.fill('composer', 'unfinished')
  ui.settings()
  ui.fill('name', 'Reviewer')
  ui.click('note')
  assert.deepEqual(ui.tabPanels.map(p => p.hidden), [true, false])
  assert.equal(ui.controls.note['aria-selected'], true)
  assert.equal(ui.controls['profile-tab']['aria-selected'], false)
  assert.match(ui.profile, /crew\.noteScope/)
  assert.equal(ui.fields.note['aria-label'], 'crew.noteText')
  assert.equal(ui.fields.note.value, ui.data.note.text)
  ui.fill('note', 'Recheck prices')
  ui.click('profile-tab')
  assert.deepEqual(ui.tabPanels.map(p => p.hidden), [false, true])
  assert.equal(ui.fields.name.value, 'Reviewer')
  ui.click('note')
  assert.equal(ui.fields.note.value, 'Recheck prices')
  ui.click('overview-back')
  assert.equal(ui.fields.name, undefined)
  assert.equal(ui.controls.note, undefined)
  assert.deepEqual(ui.calls, [])
  ui.click('identity')
  assert.equal(ui.controls['profile-tab']['aria-selected'], true)
  assert.equal(ui.fields.name.value, '小测')
  assert.match(ui.profile, /crew\.unsaved/)
  ui.click('note')
  assert.equal(ui.fields.note.value, 'Recheck prices')
  await ui.controls['save-note'].onClick()
  assert.deepEqual(ui.calls, [{ op: 'crew', action: 'saveNote', room: 'qa', version: 'v1', text: 'Recheck prices' }])
  assert.equal(ui.fields.composer.value, 'unfinished')
})

test('Bot settings keyboard navigation moves focus and selection together', () => {
  const ui = panel('chat', 'qa')
  ui.settings()
  const tabs = ['profile-tab', 'note']
  for (const [key, expected] of [['ArrowRight', 'note'], ['Home', 'profile-tab'], ['End', 'note'], ['ArrowLeft', 'profile-tab']]) {
    let focused
    const children = tabs.map(name => ({ focus() { focused = name } }))
    ui.settingsTabs.onKeyDown({ key, currentTarget: { children }, preventDefault() {} })
    ui.render()
    assert.equal(focused, expected)
    for (const name of tabs) {
      assert.equal(ui.controls[name]['aria-selected'], name === expected)
      assert.equal(ui.controls[name].tabIndex, name === expected ? 0 : -1)
    }
  }
  assert.deepEqual(ui.calls, [])
})

test('Bot memory keeps its original version through polls and shows the latest value on cancel', async () => {
  const ui = panel('chat', 'qa')
  ui.data.autoMemory = { enabled: true }
  ui.fill('composer', 'unfinished')
  ui.settings()
  assert.match(ui.click('note'), /crew.noteScope/)
  assert.equal(ui.fields.note.value, 'original')
  assert.equal(ui.controls['save-note'], undefined)
  assert.match(ui.fill('note', 'my edit'), /crew\.unsaved/)
  assert.equal(ui.controls['save-note'].disabled, false)
  ui.click('profile-tab')
  ui.data.note = { text: 'edited elsewhere', version: 'v2' }
  assert.match(ui.click('note'), /crew.noteChanged/)
  assert.equal(ui.fields.note.value, 'my edit')
  assert.equal(ui.controls['save-note'].disabled, true)
  await ui.controls['save-note'].onClick()
  assert.deepEqual(ui.calls, [])
  assert.doesNotMatch(ui.click('cancel-note'), /crew\.unsaved/)
  assert.equal(ui.fields.note.value, 'edited elsewhere')
  assert.equal(ui.controls['save-note'], undefined)
  ui.fill('note', 'next edit')
  await ui.controls['save-note'].onClick()
  assert.deepEqual(ui.calls, [{ op: 'crew', action: 'saveNote', room: 'qa', text: 'next edit', version: 'v2' }])
  ui.data.note = { text: 'next edit', version: 'v3' }
  ui.render()
  assert.equal(ui.controls['cancel-note'], undefined)
  assert.equal(ui.fields.composer.value, 'unfinished')
})

test('Bot memory blocks oversized, read-only and mid-reply saves without discarding the draft', async () => {
  const ui = panel('chat', 'qa')
  ui.settings()
  ui.click('note')
  assert.match(ui.fill('note', 'x'.repeat(8001)), /8001 \/ 8000/)
  assert.equal(ui.controls['save-note'].disabled, true)
  await ui.controls['save-note'].onClick()
  ui.data.running = true
  ui.fill('note', 'x'.repeat(8000))
  assert.equal(ui.controls['save-note'].disabled, true)
  ui.data.running = false
  ui.data.readOnly = true
  ui.render()
  assert.equal(ui.fields.note.readOnly, true)
  assert.equal(ui.controls['save-note'].disabled, true)
  await ui.controls['save-note'].onClick()
  assert.deepEqual(ui.calls, [])
  ui.data.readOnly = false
  ui.render()
  assert.equal(ui.fields.note.value.length, 8000)
  assert.equal(ui.controls['save-note'].disabled, false)
  ui.fill('note', 'original')
  assert.equal(ui.controls['save-note'], undefined)
})

test('Private skill choices distinguish scopes and save together after the bot finishes replying', async () => {
  const group = panel()
  group.click('info')
  assert.equal(group.tasks.privateRoom, false)
  assert.equal(group.controls.settings, undefined)
  assert.equal(group.overview, undefined)
  assert.equal(group.controls.skills, undefined)
  const ui = panel('chat', 'qa')
  ui.fill('composer', 'draft')
  assert.equal(ui.read, undefined)
  ui.catalog = { items: [
    { id: 'a', name: 'review', description: 'Personal checks', selected: true },
    { id: 'b', name: 'review', description: 'Project checks', workspaceTitle: 'App', selected: false },
  ] }
  ui.click('info')
  assert.match(ui.click('skills'), /crew.selectedSkills-1.*skills.personal.*App/)
  assert.deepEqual(Object.keys(ui.skills), ['a', 'b'])
  assert.deepEqual(ui.read, ['cobot', { op: 'crew', action: 'skills', room: 'qa' }])
  assert.equal(ui.controls['save-skills'], undefined)
  assert.ok(ui.skills.a.checked && !ui.skills.b.checked)
  ui.skills.a.onChange({ target: { checked: false } })
  assert.match(ui.render(), /crew.selectedSkills-0.*crew.unsaved/)
  assert.equal(ui.controls['save-skills'].disabled, false)
  ui.click('cancel-skills')
  assert.ok(ui.skills.a.checked && !ui.skills.b.checked)
  assert.equal(ui.controls['save-skills'], undefined)
  ui.skills.a.onChange({ target: { checked: false } })
  ui.render()
  ui.skills.b.onChange({ target: { checked: true } })
  ui.data.running = true
  assert.match(ui.render(), /crew.accessBusy/)
  assert.equal(ui.controls['save-skills'].disabled, true)
  await ui.controls['save-skills'].onClick()
  assert.deepEqual(ui.calls, [])
  ui.data.running = false
  ui.render()
  assert.equal(ui.controls['manage-skills'].disabled, true)
  await ui.controls['save-skills'].onClick()
  assert.deepEqual(ui.calls, [{ op: 'crew', action: 'setSkills', room: 'qa', changes: { add: ['b'], remove: ['a'] } }])
  ui.catalog.items[0].selected = false
  ui.catalog.items[1].selected = true
  ui.render()
  assert.equal(ui.fields.composer.value, 'draft')
  assert.equal(ui.controls['save-skills'], undefined)
  assert.ok(!ui.skills.a.checked && ui.skills.b.checked)
})

test('Skill choices honor empty and read-only states and link to the skills page', () => {
  const ui = panel('chat', 'qa')
  ui.click('info')
  ui.catalog = { items: [] }
  assert.match(ui.click('skills'), /crew.skillsEmpty/)
  assert.equal(ui.controls['save-skills'], undefined)
  ui.catalog.items.push({ id: 'a', name: 'review', description: 'checks', selected: true })
  ui.catalog.readOnly = true
  ui.render()
  assert.equal(ui.skills.a.disabled, true)
  assert.equal(ui.controls['save-skills'], undefined)
  assert.equal(ui.controls['manage-skills'], undefined)
  ui.catalog.readOnly = false
  ui.render()
  ui.click('manage-skills')
  assert.deepEqual(ui.hub, ['skills'])
  assert.deepEqual(ui.calls, [])
})

test('Primary and child permissions assign built-in skills by ID without granting a workspace', async () => {
  for (const room of ['cobot', 'edit']) {
    const main = room === 'cobot'
    const ui = main ? panel('chat', room) : panel('permissions')
    ui.main.workspaces[0].granted = false
    ui.hubSettings = ui.main
    ui.onSkills = () => { ui.selected = 'skills' }
    ui.catalog = { items: [
      { id: 'pack', name: 'cobot-avatar-creator', bundled: true, selected: false, description: 'raw' },
      { id: 'server', name: 'cobot-relay-deploy', bundled: true, selected: false, description: 'raw' },
    ] }
    if (!main) ui.botRows[room].onClick()
    ui.render()
    assert.deepEqual(ui.capabilities, ['workspaces', 'connectors', 'skills'])
    assert.deepEqual(ui.read, ['cobot', { op: 'crew', action: 'skills', room }])
    const picker = ui.click('skills')
    assert.match(picker, /crew.selectedSkills-0.*skills.cobot-avatar-creator.*skills.bundled.*skills.cobot-relay-deploy/)
    assert.deepEqual(Object.keys(ui.skills), ['pack', 'server'])
    assert.doesNotMatch(picker, /raw|skills.personal/)
    ui.skills.pack.onChange({ target: { checked: true } })
    assert.match(ui.render(), /crew.selectedSkills-1.*crew.unsaved/)
    assert.match(ui.click('connector-close'), /prefs.finishAccess/)
    assert.match(ui.click('connector-settings'), /prefs.finishAccess/)
    assert.equal(ui.closed, undefined)
    assert.equal(ui.selected, undefined)
    assert.deepEqual(ui.calls, [])
    await ui.controls['save-skills'].onClick()
    assert.deepEqual(ui.calls, [{ op: 'crew', action: 'setSkills', room, changes: { add: ['pack'], remove: [] } }])
    ui.catalog.items[0].selected = true
    ui.render()
    assert.ok(ui.skills.pack.checked)
    assert.equal((main ? ui.mainGrants[0] : ui.spaces.app).checked, false)
    ui.click('manage-skills')
    assert.equal(ui.selected, 'skills')
    assert.equal(ui.hub, undefined)
  }
})

test('Connector access is scoped to the assistant, bot or group and denied when unavailable', async () => {
  for (const [room, scope] of [['cobot', 'main'], ['qa', 'bot'], ['team', 'group']]) {
    const ui = panel('chat', room)
    ui.apps = { items: [
      { id: 'github', name: 'GitHub', enabled: true, allowed: room === 'cobot' },
      { id: 'feishu', name: 'Feishu', enabled: false, allowed: false },
    ] }
    if (room !== 'cobot') {
      ui.fill('composer', 'draft')
      ui.data.readOnly = true
      ui.click('info')
      ui.click('connectors')
      assert.equal(ui.controls['connector-settings'], undefined)
      assert.equal(ui.grants.github.disabled, true)
      if (room === 'team') {
        ui.click('connector-close')
        assert.deepEqual(ui.grants, {})
      } else {
        assert.equal(ui.controls['connector-close'], undefined)
        assert.equal(ui.controls.connectors['aria-expanded'], true)
      }
      assert.equal(ui.controls.info['aria-expanded'], true)
      ui.data.readOnly = false
      ui.render()
      if (room === 'team') ui.click('connectors')
    }
    assert.match(ui.render(), scope === 'bot' ? /crew.connectorAccess/ : new RegExp('connectors.' + scope + 'Hint'))
    assert.deepEqual(ui.connectorRead, ['cobot', { op: 'crew', action: 'connectors', room }])
    assert.equal(ui.grants.github.checked, room === 'cobot')
    assert.equal(ui.grants.github.disabled, false)
    assert.equal(ui.grants.feishu.disabled, true)
    await ui.grants.feishu.onChange({ target: { checked: true } })
    assert.deepEqual(ui.calls, [])
    const event = { target: { checked: room !== 'cobot' } }
    await ui.grants.github.onChange(event)
    assert.deepEqual(ui.calls, [{ op: 'crew', action: 'setConnector', room, app: 'github', enabled: room !== 'cobot' }])
    ui.busy = true
    ui.render()
    assert.ok(ui.grants.github.disabled)
    ui.busy = false
    ui.apps.readOnly = true
    ui.render()
    assert.equal(ui.controls['connector-settings'], undefined)
    for (const grant of Object.values(ui.grants)) {
      assert.ok(grant.disabled)
      await grant.onChange(event)
    }
    assert.equal(ui.calls.length, 1)
    ui.apps.readOnly = false
    ui.render()
    ui.click('connector-settings')
    assert.deepEqual(ui.hub, ['assistant', { tab: 'apps', room }])
    if (room === 'team') assert.deepEqual(ui.grants, {})
    if (room !== 'cobot') assert.equal(ui.fields.composer.value, 'draft')
  }
})

test('New Bot and group editors submit identities and enter the room returned by CoBot', async () => {
  const bot = panel('list')
  bot.click('newbot')
  assert.equal(bot.opened, undefined)
  assert.ok(bot.controls.confirm.disabled)
  bot.fill('name', '  Ava  ')
  assert.ok(!bot.controls.confirm.disabled)
  assert.equal(bot.spaces.app.checked, false)
  await bot.save(new Map([['role', 'writer'], ['instructions', 'Cite sources']]))
  assert.deepEqual(bot.calls, [{ op: 'crew', action: 'saveBot',
    bot: { name: 'Ava', avatar: 1, role: 'writer', workspaceIds: [], instructions: 'Cite sources' } }])
  assert.deepEqual(bot.opened, ['chat', 'new'])
  const group = panel('chat', 'qa')
  group.settings()
  group.click('newgroup')
  assert.equal(group.opened, undefined)
  assert.deepEqual(group.spaces, {})
  group.fill('name', 'Testers')
  assert.equal(group.fields.select, undefined)
  assert.equal(group.fields.mode, undefined)
  assert.ok(!group.controls.confirm.disabled)
  await group.save(new Map([['goal', 'Verify releases']]))
  assert.deepEqual(group.calls, [{ op: 'crew', action: 'saveGroup',
    group: { name: 'Testers', members: ['cobot', 'qa'], goal: 'Verify releases' } }])
  assert.deepEqual(group.opened, ['chat', 'new'])
})

test('Adding the first bot keeps the pending group draft and selects the new member', async () => {
  const ui = panel('list')
  ui.data.bots.splice(1)
  ui.data.groups = []
  ui.render()
  ui.click('newgroup')
  ui.fill('name', 'Group draft')
  ui.fill('tag', 'QA,')
  ui.click('add-member')
  ui.fill('name', 'Reviewer')
  await ui.save(new Map())
  assert.equal(ui.opened, undefined)
  ui.data.bots.push({ id: 'new', name: 'Reviewer', avatar: 1 })
  ui.render()
  assert.equal(ui.fields.name.value, 'Group draft')
  assert.equal(ui.controls.confirm.disabled, false)
  await ui.save(new Map())
  assert.deepEqual(ui.calls[1].group.members, ['cobot', 'new'])
  assert.deepEqual(ui.calls[1].group.tags, ['QA'])
})

test('Only new bot profiles submit workspace grants and inline changes save just the current selection', async () => {
  const create = panel('list')
  create.click('newbot')
  create.data.workspaces.push({ id: 'other', title: 'App', path: '/other' })
  assert.match(create.fill('name', 'QA'), /\/other/)
  create.spaces.other.onChange({ target: { checked: true } })
  create.render()
  create.spaces.app.onChange({ target: { checked: true } })
  create.render()
  assert.equal(create.spaces.app.checked, true)
  assert.equal(create.spaces.other.checked, true)
  create.data.workspaces.splice(0, 1, { id: 'added', title: 'New' })
  create.render()
  assert.equal(create.spaces.app, undefined)
  assert.equal(create.spaces.added.checked, false)
  await create.save(new Map())
  assert.deepEqual(create.calls[0].bot.workspaceIds, ['other'])

  const edit = panel('chat', 'qa')
  edit.settings()
  edit.data.bots[1].workspaceIds = []
  edit.fill('name', 'New name')
  await edit.save(new Map())
  assert.equal(edit.calls[0].bot.name, 'New name')
  assert.equal('workspaceIds' in edit.calls[0].bot, false)
  assert.equal('access' in edit.calls[0].bot, false)

  const grant = panel('chat', 'edit')
  grant.click('info')
  grant.click('workspaces')
  grant.spaces.app.onChange({ target: { checked: true } })
  assert.match(grant.render(), /crew.unsaved/)
  grant.click('workspaces')
  assert.equal(grant.controls.workspaces['aria-expanded'], false)
  grant.click('workspaces')
  assert.equal(grant.spaces.app.checked, true)
  grant.data.workspaces.push({ id: 'added', title: 'Added' })
  grant.data.bots[2].workspaceIds.push('added')
  grant.render()
  await grant.controls['save-workspaces'].onClick()
  assert.deepEqual(grant.calls, [{ op: 'crew', action: 'workspaces', room: 'edit', changes: { add: ['app'], remove: [] } }])
})

test('Read-only users can inspect authorized workspaces and see live revocations', () => {
  const ui = panel('chat', 'qa')
  const bot = ui.data.bots[1]
  for (const id of ['Bravo', 'Charlie', 'Delta']) {
    ui.data.workspaces.push({ id, title: id })
    bot.workspaceIds.push(id)
  }
  ui.data.readOnly = true
  ui.click('info')
  assert.match(ui.click('workspaces'), /App.*Bravo.*Charlie.*Delta/)
  assert.ok(Object.values(ui.spaces).every(w => w.disabled && w.checked))
  ui.spaces.app.onChange({ target: { checked: false } })
  bot.workspaceIds.pop()
  ui.render()
  assert.equal(ui.spaces.app.checked, true)
  assert.equal(ui.spaces.Delta.checked, false)
  assert.equal(ui.controls['save-workspaces'], undefined)
  assert.deepEqual(ui.calls, [])
})

test('A running bot can lose all workspace access without changing its profile, grants on other bots or draft', async () => {
  const ui = panel('chat', 'qa')
  ui.fill('composer', 'draft')
  ui.data.running = true
  ui.data.bots[1].workspaceIds.push('missing')
  ui.click('info')
  assert.match(ui.click('workspaces'), /App/)
  assert.doesNotMatch(ui.render(), /missing/)
  assert.equal(ui.controls['save-workspaces'], undefined)
  ui.spaces.app.onChange({ target: { checked: false } })
  assert.match(ui.render(), /crew.revokeHint/)
  assert.equal(ui.controls['save-workspaces'].disabled, false)
  ui.click('cancel-workspaces')
  assert.equal(ui.spaces.app.checked, true)
  assert.equal(ui.controls['save-workspaces'], undefined)
  ui.spaces.app.onChange({ target: { checked: false } })
  ui.data.readOnly = true
  ui.render()
  assert.equal(ui.controls['save-workspaces'].disabled, true)
  await ui.controls['save-workspaces'].onClick()
  assert.deepEqual(ui.calls, [])
  assert.equal(ui.spaces.app.disabled, true)
  ui.data.readOnly = false
  ui.render()
  await ui.controls['save-workspaces'].onClick()
  assert.deepEqual(ui.calls, [{ op: 'crew', action: 'workspaces', room: 'qa', changes: { add: [], remove: ['app'] } }])
  ui.data.bots[1].workspaceIds = []
  assert.match(ui.render(), /crew.noAccess/)
  assert.equal(ui.fields.composer.value, 'draft')
  ui.data.readOnly = true
  ui.render()
  assert.equal(ui.controls['save-workspaces'], undefined)
})

test('The main overview keeps direct grants, main connector permissions, skills and its own inline automations', async () => {
  const ui = panel('overview', 'cobot')
  ui.apps = { items: [{ id: 'github', enabled: true, allowed: true }] }
  assert.match(ui.render(), /小鱼.*主助手.*all-tasks.*crew.capabilities.*connectors.mainHint.*schedule-cobot.*task-overview/)
  assert.deepEqual(ui.capabilities, ['workspaces', 'connectors', 'skills', 'automations'])
  assert.deepEqual(ui.read, ['cobot', { op: 'crew', action: 'skills', room: 'cobot' }])
  assert.equal(ui.controls['chat-settings'].title, 'assistantSettings')
  assert.equal(ui.controls.identity.title, 'assistantSettings')
  assert.deepEqual(ui.settingsRead, ['settings', {}, 0])
  for (const key of ui.capabilities) {
    ui.click(key)
    assert.equal(ui.controls[key]['aria-expanded'], true)
  }
  assert.equal(ui.controls['save-workspaces'], undefined)
  assert.deepEqual(ui.connectorRead, ['cobot', { op: 'crew', action: 'connectors', room: 'cobot' }])
  await ui.mainGrants[0].onChange({ target: { checked: false } })
  await ui.grants.github.onChange({ target: { checked: false } })
  assert.deepEqual(ui.calls, [
    ['configure', { setting: 'workspace', workspaceId: 'app', path: '/app', value: false }],
    { op: 'crew', action: 'setConnector', room: 'cobot', app: 'github', enabled: false },
  ])
  ui.click('connector-settings')
  assert.deepEqual(ui.hub, ['assistant', { tab: 'apps', room: 'cobot' }])
  ui.data.readOnly = true
  ui.render()
  assert.equal(ui.mainGrants[0].disabled, true)
  assert.equal(ui.grants.github.disabled, true)
  assert.equal(ui.controls['connector-settings'], undefined)
  ui.click('chat-settings')
  assert.equal(ui.selected, 'assistant')
  ui.click('close')
  assert.equal(ui.closed, true)
})

test('The main assistant owns its workspace switches, including duplicate names and read-only states', async () => {
  const ui = panel('chat', 'cobot')
  ui.main.workspaces.push({ id: 'second', title: 'App', path: '/second', granted: false },
    { id: 'missing', title: 'Unavailable', granted: true })
  assert.match(ui.render(), /crew.capabilities.*crew.workspaces.*App.*\/app.*App.*\/second.*connectors.title/)
  assert.deepEqual(ui.settingsRead, ['settings', {}, 15000])
  assert.deepEqual(ui.mainGrants.map(row => [row.checked, row.disabled]), [[true, false], [false, false], [false, true]])
  assert.match(ui.mainGrants[1]['aria-label'], /App.*\/second/)
  await ui.mainGrants[2].onChange({ target: { checked: false } })
  await ui.mainGrants[0].onChange({ target: { checked: false } })
  await ui.mainGrants[1].onChange({ target: { checked: true } })
  assert.deepEqual(ui.calls, [
    ['configure', { setting: 'workspace', workspaceId: 'app', path: '/app', value: false }],
    ['configure', { setting: 'workspace', workspaceId: 'second', path: '/second', value: true }],
  ])
  assert.deepEqual(ui.data.bots[1].workspaceIds, ['app'])
  for (const [owner, key] of [[ui.main, 'readOnly'], [ui.main, 'cobotEnabled'], [ui, 'busy']]) {
    owner[key] = !owner[key]
    ui.render()
    for (const row of ui.mainGrants) {
      assert.equal(row.disabled, true)
      await row.onChange({ target: { checked: !row.checked } })
    }
    owner[key] = !owner[key]
  }
  assert.equal(ui.calls.length, 2)
  ui.main.workspaces = []
  assert.match(ui.render(), /noWorkspaces/)
  assert.equal(ui.mainGrants.length, 0)
})

test('The hub reuses its settings and can manage connected accounts in place', () => {
  const ui = panel('chat', 'cobot')
  ui.settingsRead = undefined
  ui.hubSettings = { ...ui.main, workspaces: [{ id: 'hub', path: '/hub', granted: false }] }
  ui.onSettings = tab => { ui.selected = tab }
  assert.match(ui.render(), /\/hub/)
  assert.equal(ui.settingsRead, undefined)
  ui.click('connector-settings')
  assert.equal(ui.selected, 'apps')
  assert.equal(ui.hub, undefined)
})

test('No available workspaces never directs a bot to main assistant grants, and groups have no blanket grants', () => {
  const group = panel()
  group.click('info')
  assert.equal(group.controls.workspaces, undefined)
  assert.equal(group.settingsRead, undefined)
  const ui = panel('chat', 'qa')
  ui.data.workspaces = []
  assert.match(ui.click('info'), /crew.noAccess/)
  assert.match(ui.click('workspaces'), /crew.accessEmpty/)
  assert.equal(ui.controls['save-workspaces'], undefined)
  assert.equal(ui.settingsRead, undefined)
  assert.doesNotMatch(ui.overview, /assistantSettings/)
})

test('Bot tags support existing labels, comma-separated input and IME up to the third tag', async () => {
  const ui = panel('list')
  ui.click('newbot')
  ui.data.bots[1].tags = ['QA']
  ui.data.groups[0].tags = ['qa', '评审']
  ui.fill('name', 'Reviewer')
  ui.fill('tag', 'ｑａ')
  assert.equal(ui.controls['tag-add']['data-tag'], 'QA')
  ui.click('tag-add')
  ui.click('tag-add')
  assert.equal(ui.controls['tag-add'], undefined)
  ui.fields.tag.onCompositionStart()
  ui.fill('tag', '中文，')
  ui.fields.tag.onKeyDown({ key: 'Enter' })
  assert.equal(ui.fields.tag.value, '中文，')
  ui.fields.tag.onCompositionEnd({ target: { value: '中文，' } })
  assert.match(ui.render(), /3 \/ 3/)
  assert.equal(ui.fields.tag.value, '')
  assert.equal(ui.fields.tag.disabled, true)
  assert.equal(ui.controls.confirm.disabled, false)
  await ui.save(new Map())
  assert.deepEqual(ui.calls[0].bot.tags, ['QA', '评审', '中文'])
})

test('A fourth bot tag in pasted text blocks saving but remains editable after the first three chips', async () => {
  const ui = panel('list')
  ui.click('newbot')
  ui.fill('name', 'Reviewer')
  ui.fill('tag', '＃ #ＱＡ,qa, Product　 Team，调研, 发布')
  assert.equal(ui.fields.tag.value, ' 发布')
  assert.equal(ui.fields.tag.disabled, false)
  assert.equal(ui.controls.confirm.disabled, true)
  assert.match(ui.render(), /crew.tagLimit/)
  let prevented = false
  ui.fields.tag.onKeyDown({ key: 'Enter', preventDefault() { prevented = true }, stopPropagation() {} })
  ui.render()
  assert.equal(prevented, true)
  assert.equal(ui.fields.tag.value, ' 发布')
  assert.deepEqual(ui.calls, [])
  ui.click('tag-remove')
  assert.equal(ui.controls.confirm.disabled, false)
  await ui.save(new Map())
  assert.deepEqual(ui.calls[0].bot.tags, ['QA', 'Product Team', '发布'])
})

test('The tag dialog hides suggestions at the bot limit and allows more than three tags for groups', async () => {
  for (const room of ['qa', 'team']) {
    const ui = panel('chat', room)
    const item = room === 'qa' ? ui.data.bots[1] : ui.data.groups[0]
    item.tags = ['QA', 'Review', 'Test']
    ui.data.bots[2].tags = ['Docs']
    ui.data.running = true
    ui.settings()
    ui.click('edit-tags')
    assert.equal(ui.controls.confirm.disabled, true)
    if (room === 'qa') {
      assert.equal(ui.fields.tag.disabled, true)
      assert.equal(ui.controls['tag-add'], undefined)
      ui.click('tag-remove')
    }
    assert.equal(ui.fields.tag.disabled, false)
    ui.click('tag-add')
    assert.equal(ui.controls.confirm.disabled, false)
    await ui.save()
    assert.deepEqual(ui.calls[0].tags, room === 'qa' ? ['QA', 'Review', 'Docs'] : ['QA', 'Review', 'Test', 'Docs'])
  }
})

test('A legacy bot keeps all tags on profile edits until the owner changes the list', async () => {
  const ui = panel('chat', 'qa')
  ui.data.bots[1].tags = ['QA', 'Review', 'Test', 'Docs', 'Research']
  ui.settings()
  assert.match(ui.render(), /crew.tagLegacy/)
  ui.fill('name', 'Reviewer')
  assert.equal(ui.controls.confirm.disabled, false)
  await ui.save(new Map())
  assert.equal('tags' in ui.calls[0].bot, false)
  ui.render()
  ui.click('settings')
  assert.match(ui.click('tag-remove'), /crew.tagLimit/)
  assert.equal(ui.controls.confirm.disabled, true)
  ui.click('tag-remove')
  assert.equal(ui.controls.confirm.disabled, false)
  await ui.save(new Map())
  assert.deepEqual(ui.calls[1].bot.tags, ['QA', 'Review', 'Test'])
})

test('Group tags enforce the count and Unicode length limits without truncating the draft', async () => {
  const ui = panel('chat', 'qa')
  ui.settings()
  ui.click('newgroup')
  ui.fill('name', 'Team')
  const tags = Array.from({ length: 23 }, (_, i) => 'tag' + i)
  const last = '🍊'.repeat(32)
  ui.fill('tag', [...tags, last + 'x'].join(','))
  assert.equal(ui.controls.confirm.disabled, true)
  assert.equal(ui.fields.tag.value, last + 'x')
  assert.match(ui.render(), /crew.tagLimit/)
  ui.fill('tag', last + ',extra')
  assert.equal(ui.controls.confirm.disabled, true)
  assert.equal(ui.fields.tag.value, 'extra')
  ui.fill('tag', '')
  assert.equal(ui.controls.confirm.disabled, false)
  await ui.save(new Map())
  assert.deepEqual(ui.calls[0].group.tags, [...tags, last])
})

test('Editing a profile sends tag changes and preserves untouched tags across polls', async () => {
  for (const room of ['qa', 'team']) {
    const ui = panel('chat', room)
    const item = room === 'qa' ? ui.data.bots[1] : ui.data.groups[0]
    item.tags = ['Release']
    ui.settings()
    if (room === 'team') ui.click('edit')
    if (room === 'qa') ui.click('tag-remove')
    else item.tags = ['New']
    ui.fill('name', 'Reviewer')
    await ui.save(new Map())
    if (room === 'qa') assert.deepEqual(ui.calls[0].bot.tags, [])
    else assert.equal('tags' in ui.calls[0].group, false)
  }
})

test('Editing just the tags leaves chat drafts and bot or group settings alone', async () => {
  for (const room of ['qa', 'team']) {
    const ui = panel('chat', room)
    const item = room === 'qa' ? ui.data.bots[1] : ui.data.groups[0]
    item.tags = ['Release']
    ui.fill('composer', 'unsent')
    ui.data.running = true
    ui.settings()
    assert.ok(!ui.controls['edit-tags'].disabled)
    ui.click('edit-tags')
    assert.equal(ui.controls.confirm.disabled, true)
    ui.click('tag-remove')
    if (room === 'qa') ui.fill('tag', '交付')
    ui.data.readOnly = true
    ui.render()
    assert.equal(ui.controls.confirm.disabled, true)
    ui.data.readOnly = false
    ui.render()
    assert.equal(ui.controls.confirm.disabled, false)
    await ui.save()
    assert.deepEqual(ui.calls, [{ op: 'crew', action: 'tags', room, tags: room === 'qa' ? ['交付'] : [] }])
    ui.render()
    assert.equal(ui.fields.composer.value, 'unsent')
    assert.equal(ui.fields.tag, undefined)
  }
})

test('Post only overrides mentions for one group message, then resets', async () => {
  const ui = panel()
  assert.match(ui.fill('composer', '@全员 谢谢，先不用回复。'), /crew.recipients/)
  assert.equal(ui.fields.announceOnly.checked, false)
  ui.fields.announceOnly.onChange({ target: { checked: true } })
  const view = ui.render()
  assert.match(view, /crew.announcement/)
  assert.doesNotMatch(view, /crew.recipients/)
  await ui.submit({ preventDefault() {} })
  assert.deepEqual(ui.calls.pop(), {
    op: 'crew', action: 'send', room: 'team', text: '@全员 谢谢，先不用回复。', announceOnly: true,
  })
  ui.render()
  assert.equal(ui.fields.announceOnly.checked, false)
  ui.fill('composer', '如何表达“先不用回复”？')
  await ui.submit({ preventDefault() {} })
  assert.equal(ui.calls.pop().announceOnly, undefined)
  const dm = panel('chat', 'qa')
  dm.render()
  assert.equal(dm.fields.announceOnly, undefined)
})

test('Group messages need no mention and the picker respects IME composition', async () => {
  const ui = panel()
  assert.match(ui.fill('composer', '检查改动'), /crew.groupVisible/)
  assert.equal(ui.controls.send.disabled, false)
  await ui.submit({ preventDefault() {} })
  assert.deepEqual(ui.calls.pop(), { op: 'crew', action: 'send', room: 'team', text: '检查改动' })
  ui.fill('composer', '检查改动 @小')
  assert.equal(ui.options.length, 1)
  ui.fields.composer.onKeyDown({ key: 'Enter', nativeEvent: { isComposing: true } })
  assert.match(ui.render(), /crew.groupVisible/)
  ui.fields.composer.onKeyDown({ key: 'Enter', nativeEvent: {}, preventDefault() {}, stopPropagation() {} })
  assert.match(ui.render(), /crew.recipient小测/)
  assert.equal(ui.controls.send.disabled, false)
  await ui.submit({ preventDefault() {} })
  assert.deepEqual(ui.calls, [{ op: 'crew', action: 'send', room: 'team', text: '检查改动 @小测' }])
  ui.render()
  assert.equal(ui.fields.composer.value, '')
  ui.data.running = true
  ui.render()
  assert.ok(ui.controls.send.disabled)
  ui.fill('composer', '@全员 补充建议')
  assert.equal(ui.controls.send.disabled, false)
  await ui.submit({ preventDefault() {} })
  assert.deepEqual(ui.calls.at(-1), { op: 'crew', action: 'send', room: 'team', text: '@全员 补充建议' })
  ui.data.queued = [{ id: 8, text: '@全员 补充建议' }]
  assert.match(ui.render(), /@全员 补充建议.*crew.queued.*crew.withdraw/)
  assert.equal(ui.fields.composer.value, '')
  await ui.controls.withdraw.onClick()
  assert.deepEqual(ui.calls.at(-1), { op: 'crew', action: 'withdraw', room: 'team', id: 8 })
  await ui.controls.stop.onClick()
  assert.deepEqual(ui.calls.at(-1), { op: 'crew', action: 'cancel', room: 'team' })
  ui.data.readOnly = true
  ui.render()
  assert.equal(ui.controls.withdraw, undefined)
  assert.equal(ui.controls.send, undefined)
})

test('Saving a single message identifies it separately from a manual rewrite', async () => {
  const ui = panel()
  ui.click('remember')
  await ui.save()
  assert.deepEqual(ui.calls, [{ op: 'crew', action: 'saveNote', room: 'team', version: 'v1', message: 1, text: 'original\n\ndraft' }])
})

test('Saving a message to memory keeps the original version across background updates', async () => {
  const ui = panel()
  ui.click('remember')
  assert.equal(ui.fields.note.value, 'original\n\ndraft')
  ui.data.note = { text: 'other edit', version: 'v2' }
  ui.fill('note', 'my edit')
  await ui.save()
  assert.deepEqual(ui.calls, [{ op: 'crew', action: 'saveNote', room: 'team', version: 'v1', text: 'my edit' }])
  ui.data.readOnly = true
  ui.render()
  for (const action of ['remember', 'relay', 'removeMessage', 'send', 'dispatch']) assert.equal(ui.controls[action], undefined)
})

test('Forwarding to a group needs no mention and the main assistant gets an unsent draft', async () => {
  const ui = panel('chat', 'qa')
  ui.click('relay')
  assert.equal(ui.fields.copy.value, 'crew.fromSender小测\ndraft')
  ui.fill('select', 'team')
  ui.fill('copy', 'review')
  assert.equal(ui.controls.confirm.disabled, false)
  await ui.save()
  assert.deepEqual(ui.calls, [{ op: 'crew', action: 'send', room: 'team', text: 'review', forwarded: true }])
  assert.deepEqual(ui.opened, ['chat', 'team'])

  const other = panel()
  other.click('relay')
  assert.equal(other.fields.copy.value, 'crew.from小测\ndraft')
  other.fill('select', 'cobot')
  other.fill('copy', 'my summary')
  await other.save()
  assert.equal(other.cobotDraft, 'my summary')
  assert.deepEqual(other.calls, [])
})

test('Direct messages and groups have no manual dispatch action', () => {
  for (const room of ['qa', 'team', 'edit']) {
    const ui = panel('chat', room)
    ui.fill('composer', room === 'team' ? '@小测 Check the workspace' : 'Check the workspace')
    assert.equal(ui.controls.dispatch, undefined)
    assert.equal(ui.fields.brief, undefined)
    assert.equal(ui.controls.send.disabled, false)
  }
})

test('the room list shows pending decisions ahead of message previews', () => {
  const ui = panel('list')
  ui.data.recent = [{ room: 'qa', text: 'Previous answer', attentionCount: 2 }]
  assert.match(ui.render(), /小测.*center.attentionCount/)
  assert.doesNotMatch(ui.render(), /Previous answer/)
  Object.assign(ui.data.recent[0], { taskState: 'blocked', reviewReason: 'wrongBranch', attentionCount: 1 })
  assert.match(ui.render(), /小测.*crew.task.blocked.*worktree.state.wrongBranch/)
  delete ui.data.recent[0].taskState
  ui.data.recent[0].attentionCount = 0
  assert.match(ui.render(), /小测.*Previous answer/)
})

test('File references search within this room and coexist with member mentions, preserving order on retry', async () => {
  const file = { workspace: 'app', title: 'App', path: 'src/api.ts', token: '@App/src/api.ts' }
  for (const room of ['qa', 'team']) {
    const ui = panel('chat', room)
    const prefix = room === 'team' ? '@小测 ' : ''
    ui.files = [file]
    ui.fill('composer', prefix + '检查 @')
    assert.equal(ui.options.length, room === 'team' ? 4 : 1)
    await ui.lookup()
    assert.deepEqual(ui.calls.pop(), { op: 'crew', action: 'files', room, query: '' })
    ui.options.at(-1).onClick()
    ui.render()
    assert.ok(ui.controls['chat-reference'])
    assert.equal(ui.fields.composer.value, prefix + '检查 ')
    ui.fill('composer', prefix + '检查 这份文件')
    ui.failed = true
    await assert.rejects(ui.submit({ preventDefault() {} }), /delivery_uncertain/)
    ui.render()
    assert.ok(ui.controls['chat-reference'])
    ui.failed = false
    await ui.submit({ preventDefault() {} })
    assert.deepEqual(ui.calls.at(-1), { op: 'crew', action: 'send', room,
      text: prefix + '检查 @App/src/api.ts 这份文件', files: [file] })
    ui.render()
    assert.equal(ui.controls['chat-reference'], undefined)
    assert.equal(ui.fields.composer.value, '')
  }
})

test('Pasting an image previews and removes it, allows image-only sends and keeps ordinary paste native', async t => {
  const src = 'data:image/png;base64,aW1hZ2U='
  const image = { type: 'image/png', size: 5 }
  const previous = { FileReader: globalThis.FileReader, Image: globalThis.Image }
  t.after(() => Object.assign(globalThis, previous))
  globalThis.FileReader = class { readAsDataURL() { this.result = src; this.onload() } }
  globalThis.Image = class { set src(value) { assert.equal(value, src); this.onload() } }
  const ui = panel('chat', 'qa')
  ui.fields.composer.ref.current = { focus() {} }
  const paste = async files => {
    let prevented = false
    await ui.fields.composer.onPaste({ clipboardData: { files }, preventDefault() { prevented = true } })
    assert.equal(prevented, files.length > 0)
    return ui.render()
  }
  await paste([])
  assert.equal(ui.controls.send.disabled, true)
  assert.match(await paste(Array(5).fill(image)), /error.image_limit/)
  assert.match(await paste([{ ...image, size: 9 * 1024 * 1024 }]), /error.image_limit/)
  assert.match(await paste([{ ...image, type: 'image/svg+xml' }]), /error.image_invalid/)
  assert.equal(ui.controls.image, undefined)
  await paste([image])
  assert.ok(ui.controls.image)
  ui.click('removeImage')
  assert.equal(ui.controls.image, undefined)
  assert.equal(ui.controls.send.disabled, true)
  await paste([image])
  assert.equal(ui.controls.send.disabled, false)
  await ui.submit({ preventDefault() {} })
  assert.deepEqual(ui.calls, [{ op: 'crew', action: 'send', text: '', images: [src], room: 'qa' }])
  ui.render()
  assert.equal(ui.controls.image, undefined)
})

test('A recoverable model error can retry exactly the failed message without submitting a new draft', async () => {
  const ui = panel('chat', 'qa')
  ui.data.error = 'model_tool_limit'
  assert.match(ui.fill('composer', 'future question'), /error.model_tool_limit/)
  assert.equal(ui.controls.retry, undefined)
  ui.data.retryId = 3
  ui.render()
  await ui.controls.retry.onClick()
  assert.deepEqual(ui.calls, [{ op: 'crew', action: 'retry', room: 'qa', id: 3 }])
  ui.render()
  assert.equal(ui.fields.composer.value, 'future question')
})

test('opening a bot follows late Markdown layout until the reader scrolls up, and reopening returns to latest', t => {
  const ui = panel('chat', 'qa')
  const original = globalThis.ResizeObserver
  t.after(() => { globalThis.ResizeObserver = original })
  const observers = new Map()
  globalThis.ResizeObserver = class {
    constructor(callback) { this.callback = callback }
    observe(node) { observers.set(node, this.callback) }
    disconnect() { for (const [node, fn] of observers) if (fn === this.callback) observers.delete(node) }
  }
  let top = 120
  ui.thread = {
    clientHeight: 400, scrollHeight: 2000,
    get scrollTop() { return top },
    set scrollTop(value) { top = Math.min(value, this.scrollHeight - this.clientHeight) },
  }
  ui.log = {}
  ui.layouts = []
  ui.render()
  const cleanups = ui.layouts.map(effect => effect()).filter(Boolean)
  ui.layouts = undefined
  assert.equal(top, 1600)

  ui.thread.scrollHeight += 240
  ui.scroll() // The browser delivers the opening scroll after Markdown grew.
  observers.get(ui.log)()
  assert.equal(top, 1840)
  assert.doesNotMatch(ui.render(), /chatLatest/)

  ui.thread.scrollTop = 440
  ui.scroll()
  ui.thread.scrollHeight += 240
  observers.get(ui.log)()
  assert.equal(top, 440)
  assert.match(ui.render(), /chatLatest/)

  ui.takeTask = () => undefined
  ui.render()
  assert.equal(top, 2080)
  for (const cleanup of cleanups) cleanup()
  assert.equal(observers.size, 0)
})

test('room updates reveal only new reply text and replace a draft without duplicating chat history', t => {
  const original = globalThis.matchMedia
  t.after(() => { globalThis.matchMedia = original })
  globalThis.matchMedia = () => ({ matches: true })
  const ui = panel()
  const page = { ...ui.data, running: true, cursor: { key: 1, revision: 0 } }
  assert.equal(ui.merge(undefined, page), page)
  const patch = (revision, text) => ({ enabled: true, cursor: { key: 1, revision }, patch: { sender: 'qa', text } })
  const prefix = ui.merge(page, patch(1, '已查'))
  const more = ui.merge(prefix, patch(2, '已查完四个项目'))
  assert.equal(more.messages, page.messages)
  assert.equal(more.draft.reveal.from, 2)
  const revised = ui.merge(more, patch(3, '替换后的内容'))
  assert.equal(revised.draft.text, '替换后的内容')
  assert.equal(revised.draft.reveal.from, 0)
  const final = { ...page, running: false, messages: [...page.messages, { id: 2, sender: 'qa', text: more.draft.text }] }
  const saved = ui.merge(more, final)
  assert.equal(saved.messages.length, 2)
  assert.equal(saved.messages[0].reveal, undefined)
  assert.equal(saved.messages[1].reveal, more.draft.reveal)
  assert.equal(saved.draft, undefined)
  assert.equal(ui.merge(page, final).messages[1].reveal.from, 0)
  globalThis.matchMedia = () => ({ matches: false })
  assert.equal(ui.merge(page, final).messages[1].reveal, undefined)
})

test('group routing and waiting for a member never add a chat row or annotate an existing reply', () => {
  const ui = panel()
  ui.data.messages = [{ id: 2, room: 'team', sender: 'user', text: '你们好' }]
  ui.data.running = true
  const speaker = { sender: 'qa', requestId: 2 }
  for (const progress of [undefined, speaker]) {
    ui.data.progress = progress
    assert.doesNotMatch(ui.render(), /chatProgress/)
    assert.deepEqual(ui.rowIds, [2])
    assert.ok(ui.controls.stop)
  }
  ui.data.progress = { ...speaker, preparing: true }
  assert.doesNotMatch(ui.render(), /chatProgress/)
  ui.data.progress = { ...speaker, name: 'web_search' }
  assert.doesNotMatch(ui.render(), /chatProgress/)
  assert.deepEqual(ui.rowIds, [2])
  ui.data.progress = speaker
  ui.data.draft = { sender: 'qa', text: '你好！' }
  assert.match(ui.render(), /你们好.*小测.*你好！/)
  ui.data.messages.push({ ...ui.data.draft, id: 3, room: 'team' })
  delete ui.data.draft
  for (const progress of [speaker, { sender: 'cobot', requestId: 2 }, undefined]) {
    ui.data.progress = progress
    assert.doesNotMatch(ui.render(), /chatProgress/)
    assert.deepEqual(ui.rowIds, [2, 3])
  }
})

test('old group tool records never appear between the owner and member messages', () => {
  const ui = panel()
  ui.data.messages = [
    { id: 2, room: 'team', sender: 'user', text: 'What is my name?', steps: [
      { sender: 'qa', name: 'conversation_search', state: 'done', afterId: 2 },
      { sender: 'cobot', name: 'conversation_search', state: 'running', afterId: 2 },
    ] },
    { id: 3, room: 'team', sender: 'qa', text: 'Could you tell me?' },
  ]
  const text = ui.render()
  assert.match(text, /What is my name.*Could you tell me/)
  assert.doesNotMatch(text, /conversation_search|chatProgress/)
  assert.deepEqual(ui.rowIds, [2, 3])
})

test('a waiting reply shows the speaker and real tool activity without interrupting streamed text', () => {
  const ui = panel('chat', 'qa')
  ui.data.messages = [{ id: 2, room: 'qa', sender: 'user', text: 'review' }]
  ui.data.running = true
  assert.match(ui.render(), /review.*小测.*running/)
  ui.data.progress = { sender: 'qa', requestId: 2, preparing: true }
  assert.match(ui.render(), /chatProgress.preparing/)
  ui.data.draft = { sender: 'qa', text: 'I’ll check the guide.' }
  assert.doesNotMatch(ui.render(), /chatProgress/)
  ui.data.progress = { sender: 'qa', requestId: 2, name: 'cobot_workspace' }
  assert.match(ui.render(), /小测.*I’ll check the guide.*chatProgress.tool.cobot_workspace/)
  ui.data.progress = { sender: 'qa', requestId: 2, name: 'cobot_task', action: 'delegate' }
  assert.match(ui.render(), /I’ll check the guide.*chatProgress.task.delegate/)
  ui.data.progress = { sender: 'qa', requestId: 2 }
  assert.doesNotMatch(ui.render(), /chatProgress/)
})

test('a single live link follows the bot reply without exposing the dispatch tree in chat', () => {
  const ui = panel()
  ui.data.messages = [{ id: 2, room: 'team', sender: 'user', text: 'review', taskId: 'task' }]
  ui.data.tasks = [{ id: 'task', projects: [{ sessionId: 'session', workspaceTitle: 'App',
    title: 'Check prices', status: 'running', worktree: { branch: 'feature/test' } }] }]
  ui.data.running = true
  ui.data.progress = { sender: 'qa', requestId: 2 }
  const waiting = ui.render()
  assert.equal(ui.controls.progress, undefined, 'group chats keep their existing task link')
  assert.match(waiting, /review.*小测.*chatProgress.next.*crew.viewTask.*running/)
  assert.equal(waiting.match(/crew.viewTask/g).length, 1)
  assert.doesNotMatch(waiting, /feature\/test|crew.replying|crew.dispatching|Check prices/)
  ui.data.draft = { sender: 'qa', text: 'Working on it' }
  assert.match(ui.render(), /Working on it.*crew.viewTask/)
  assert.doesNotMatch(ui.render(), /chatProgress|crew.dispatching|Check prices/)
  // An unrelated follow-up or a different turn cannot take the old task link.
  for (const requestId of [undefined, 1]) {
    ui.data.progress = { sender: 'qa', requestId }
    assert.match(ui.render(), /review.*crew.viewTask.*Working on it/)
  }
  ui.data.progress = { sender: 'qa', requestId: 2 }
  delete ui.data.draft
  assert.equal(ui.controls.stop.title, 'crew.stopReply')
  ui.data.messages.push({ id: 3, room: 'team', sender: 'qa', text: 'I’ll check the guide.' })
  const committed = ui.render()
  assert.match(committed, /I’ll check the guide.*chatProgress.next.*crew.viewTask/)
  assert.equal(committed.match(/小测/g).length, 1)
  ui.data.draft = { sender: 'qa', text: 'I split' }
  assert.match(ui.render(), /I’ll check the guide.*I split.*crew.viewTask/)
  delete ui.data.draft
  ui.data.running = false
  assert.match(ui.render(), /review.*crew.viewTask/)
  assert.doesNotMatch(ui.render(), /chatProgress/)
  ui.data.tasks[0].replyId = 4
  ui.data.messages.push({ id: 4, room: 'team', sender: 'qa', text: 'I split the review.' })
  const chat = ui.render()
  assert.match(chat, /I split the review.*crew.viewTask.*running/)
  assert.equal(chat.match(/crew.viewTask/g).length, 1)
  ui.data.tasks[0].projects[0].status = 'complete'
  ui.data.tasks[0].phase = 'integrating'
  assert.match(ui.render(), /crew.phase.integrating/)
  ui.data.tasks[0].phase = 'delivered'
  assert.match(ui.render(), /crew.viewTask.*complete/)
  ui.data.messages.pop()
  assert.match(ui.render(), /review.*crew.viewTask/)
  ui.card.onClick()
  assert.match(ui.render(), /room-tasks/)
  assert.equal(ui.tasks.room, 'team')
  assert.equal(ui.tasks.target, 'task')
  ui.tasks.close()
  ui.data.tasks = []
  assert.match(ui.render(), /center.unavailable/)
  assert.ok(ui.card.disabled)
})

test('Creating a room task returns to chat and preserves the conversation draft', async () => {
  assert.equal(panel('list').controls.tasks, undefined)
  for (const room of ['qa', 'team']) {
    const ui = panel('chat', room)
    ui.fill('composer', 'private draft')
    if (room === 'qa') { ui.click('info'); ui.tasks.showTasks(true); ui.render() }
    else ui.click('tasks')
    assert.equal(ui.tasks.room, room)
    assert.equal(ui.tasks.target, true)
    const frame = globalThis.requestAnimationFrame
    globalThis.requestAnimationFrame = () => 0
    try { ui.tasks.dispatch() } finally { globalThis.requestAnimationFrame = frame }
    ui.render()
    assert.equal(ui.calls.length, 0)
    assert.equal(ui.fields.brief, undefined)
    assert.equal(ui.tasks.target, undefined)
    assert.equal(ui.fields.composer.value, 'private draft')
  }
})

function privateRun() {
  const ui = panel('chat', 'qa')
  ui.data.messages = [
    { room: 'qa', id: 1, sender: 'user', text: 'First request', taskId: 'one',
      steps: [{ name: 'cobot_task', action: 'delegate', state: 'done' }] },
    { room: 'qa', id: 2, sender: 'qa', text: 'On it', replyTo: 1 },
  ]
  ui.data.tasks = [{ id: 'one', requestId: 1, replyId: 2, phase: 'executing', canCancel: true,
    projects: [{ sessionId: 'first', workspaceTitle: 'Cart', title: 'Check pricing', status: 'running',
      activity: 'read', steps: [{ kind: 'shell', state: 'done' }, { kind: 'read', state: 'running' }] }] }]
  ui.render()
  return ui
}

test('only a delivered task folds its failed steps under the messages that own them', () => {
  const ui = privateRun()
  const task = ui.data.tasks[0]
  const failed = { name: 'cobot_task', action: 'list', state: 'failed', afterId: 2 }
  ui.data.messages[0].steps.push(failed)
  ui.data.messages.push({ room: 'qa', id: 3, sender: 'user', text: 'Other request', steps: [{ name: 'web_search', state: 'failed' }] },
    { room: 'qa', id: 4, sender: 'qa', replyTo: 3, text: 'Other reply' },
    { room: 'qa', id: 5, sender: 'qa', replyTo: 1, text: 'Delivered' })
  task.replyId = 5
  task.projects[0].steps = [{ kind: 'shell', state: 'failed' }, { kind: 'test', state: 'done', retry: true }]
  ui.render()
  assert.equal(ui.disclosures.length, 1)
  assert.match(ui.disclosures[0].summary, /crew.callsFailed/)
  task.projects[0].status = 'complete'
  task.phase = 'delivered'
  const done = ui.render()
  assert.match(done, /On it.*chatProgress.one.*Other request.*web_search.*failed.*Delivered.*chatProgress.calls/)
  assert.equal(ui.disclosures.length, 2)
  for (const group of ui.disclosures) {
    assert.equal(group.open, false)
    assert.doesNotMatch(group.summary, /failed|callsFailed/)
    assert.match(group.contents, /failed/)
  }
  assert.match(ui.disclosures[0].contents, /chatProgress.task.list/)
  assert.match(ui.disclosures[1].contents, /crew.activity.shell.*crew.retry.*crew.activity.test/)
})

test('private chat folds adjacent calls between public messages and keeps failures, retries and live status', () => {
  const ui = panel('chat', 'qa')
  const file = { name: 'cobot_workspace', state: 'done', afterId: 2 }
  const calls = [
    { name: 'cobot_task', action: 'list', state: 'done', afterId: 1 },
    file, file, { ...file, state: 'failed' }, { ...file, retry: true },
    { ...file, afterId: 3 }, { ...file, state: 'running', afterId: 3 },
  ]
  ui.data.messages = [
    { room: 'qa', id: 1, sender: 'user', text: 'Review', steps: calls },
    { room: 'qa', id: 2, sender: 'qa', replyTo: 1, text: 'Reading' },
    { room: 'qa', id: 3, sender: 'qa', replyTo: 1, text: 'Checking' },
  ]
  ui.data.running = true
  ui.data.progress = { sender: 'qa', requestId: 1, name: 'cobot_workspace' }
  const live = ui.render()
  assert.match(live, /Review.*chatProgress.task.list.*Reading.*× 4.*retried.*callsFailed.*failed.*cobot_workspace.*Checking.*× 2.*running/)
  assert.equal(live.match(/×/g).length, 2)
  assert.equal(live.match(/running/g).length, 2)
  assert.doesNotMatch(live, /crew.steps|chatProgress.using|chatProgress.thinking/)
  ui.data.running = false
  calls.at(-1).state = 'done'
  ui.data.messages.push({ room: 'qa', id: 4, sender: 'qa', replyTo: 1, text: 'Final answer' })
  const done = ui.render()
  assert.match(done, /Reading.*× 4.*failed.*Checking.*× 2.*Final answer/)
  assert.equal(done.match(/chatProgress.task.list/g).length, 1)
  ui.data.messages[1].replyTo = 42
  assert.doesNotMatch(ui.render(), /Reading.*failed.*Checking/, 'an unrelated reply cannot take a call')
})

test('private call rows open the selected result on demand and distinguish workspace reads and searches', () => {
  const ui = panel('chat', 'qa')
  const task = { name: 'cobot_task', action: 'list', state: 'done' }
  const file = { name: 'cobot_workspace', state: 'done' }
  ui.data.messages = [
    { room: 'qa', id: 1, sender: 'user', text: 'Find files', steps: [
      { ...task, detail: { scope: 'models', query: 'fixture' } },
      { ...task, detail: { scope: 'workspaces', query: 'Shop' } },
      { ...file, detail: { kind: 'directory', path: 'src' } },
      { ...file, detail: { kind: 'file', path: 'src/a.ts', workspace: 'Shop', room: 'qa', message: 1, id: 'one' } },
    ] },
    { room: 'qa', id: 2, sender: 'qa', replyTo: 1, text: 'Found it' },
  ]
  assert.match(ui.render(), /listModels.*fixture.*listWorkspaces.*Shop.*listDirectory.*src.*activity.read.*src\/a.ts · Shop/)
  assert.equal(ui.detailRequest, undefined)
  ui.detailView = { data: { output: 'first line' } }
  ui.toggleCall(true)
  assert.match(ui.render(), /toolOutput.*first line/)
  assert.deepEqual(ui.detailRequest, { op: 'crew', action: 'toolDetail', room: 'qa', message: 1, id: 'one' })
  ui.toggleCall(false)
  assert.doesNotMatch(ui.render(), /first line/)
})

test('mixed project tools keep their identifiers and fetch only the opened call in that session', () => {
  const ui = privateRun()
  ui.data.tasks[0].projects[0].steps = [
    { kind: 'shell', tool: 'bash', seq: 2, state: 'done' },
    { kind: 'other', tool: 'lookup_custom', seq: 8, state: 'done' },
  ]
  assert.match(ui.render(), /activity.shell · lookup_custom.*activity.shell.*bash.*lookup_custom/)
  assert.equal(ui.detailRequest, undefined)
  ui.detailView = { data: { parameters: '{"q":"test"}', output: 'first result' } }
  ui.toggleCall(true)
  assert.match(ui.render(), /toolParameters.*test.*toolOutput.*first result/)
  assert.deepEqual(ui.detailRequest, { op: 'crew', action: 'toolDetail', room: 'qa', sessionId: 'first', id: '8' })
})

test('an interrupted call stays visible without a reply and a missing update cannot merge calls', () => {
  const ui = panel('chat', 'qa')
  const step = { name: 'web_search', state: 'ended', afterId: 1 }
  ui.data.messages = [{ room: 'qa', id: 1, sender: 'user', text: 'Search', steps: [step] }]
  assert.match(ui.render(), /Search.*chatProgress.tool.web_search.*ended/)
  ui.data.messages[0].steps = [{ ...step, state: 'done' }, { ...step, state: 'done', afterId: 2 }]
  ui.data.messages.push({ room: 'qa', id: 3, sender: 'qa', replyTo: 1, text: 'Found' })
  const result = ui.render()
  assert.match(result, /web_search.*web_search.*Found/)
  assert.doesNotMatch(result, /×/)
})

test('a newer reference alone does not hide the original reply when paging back', () => {
  const ui = privateRun()
  const [task] = ui.data.tasks
  task.phase = 'delivered'
  task.projects[0].status = 'complete'
  ui.pages = { 17: { data: { tasks: [task], messages: ui.data.messages } } }
  ui.data.messages = [
    { room: 'qa', sender: 'user', id: 17, text: 'Update?', replyTo: 1, referenceTaskId: task.id },
    { room: 'qa', sender: 'qa', id: 18, text: 'Reported', replyTo: 17 },
  ]
  ui.data.more = true
  ui.render()
  ui.older.onClick()
  const history = ui.render()
  assert.match(history, /On it.*chatProgress.task.delegate.*crew.viewTask.*Update\?/)
  assert.equal(history.match(/crew.viewTask/g).length, 1)
})

test('a session reference preserves the draft, checks availability and binds just this message', async t => {
  const frame = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = () => 0
  t.after(() => { globalThis.requestAnimationFrame = frame })
  const ui = privateRun()
  const task = ui.data.tasks[0]
  Object.assign(task, { phase: 'delivered', canReference: true, title: 'Two changes' })
  const project = { sessionId: 'second', title: 'Print ticket', status: 'complete' }
  task.projects.push(project)
  ui.fill('composer', 'Narrow the margins')
  ui.tasks.reference(task, { project })
  assert.match(ui.render(), /crew.referenceSession Print ticket/)
  task.projects.pop()
  assert.match(ui.render(), /crew.referenceUnavailable/)
  assert.equal(ui.controls.send.disabled, true)
  task.projects.push(project)
  ui.render()
  await ui.submit({ preventDefault() {} })
  assert.deepEqual(ui.calls, [{ op: 'crew', action: 'send', room: 'qa', text: 'Narrow the margins',
    taskId: task.id, referenceSessionId: project.sessionId }])
  ui.render()
  assert.equal(ui.controls.unreference, undefined)
})

test('only an explicit private task reference binds the draft, even when queued or switching trees', async t => {
  const frame = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = () => 0
  t.after(() => { globalThis.requestAnimationFrame = frame })
  const ui = privateRun()
  const task = ui.data.tasks[0]
  Object.assign(task, { canReference: true, title: 'Check prices' })
  ui.fill('composer', 'Verify receipts')
  assert.ok(ui.controls.reference)
  assert.equal(ui.controls.progress, undefined, 'the newest task already shows its own progress')
  assert.equal(ui.fields.composer.placeholder, 'crew.followUpWrite')
  assert.doesNotMatch(ui.render(), /center.supplement/)
  ui.click('reference')
  assert.match(ui.render(), /crew.reference Check prices.*crew.referenceHint/)
  ui.click('unreference')
  assert.equal(ui.fields.composer.value, 'Verify receipts')
  assert.equal(ui.controls.unreference, undefined)
  ui.tasks.reference(task)
  ui.render()
  const next = { id: 'two', projects: [], canReference: true, title: 'Another task', phase: 'delivered' }
  ui.data.tasks.unshift(next)
  ui.tasks.showTasks(true)
  ui.render()
  ui.tasks.reference(next)
  assert.match(ui.render(), /crew.reference Another task/)
  assert.equal(ui.tasks.target, undefined)
  next.canReference = false
  assert.match(ui.render(), /crew.referenceUnavailable/)
  assert.equal(ui.controls.send.disabled, true)
  ui.tasks.reference(task)
  ui.render()
  const file = { workspace: 'app', title: 'App', path: 'src/api.ts', token: '@App/src/api.ts' }
  ui.files = [file]
  ui.fill('composer', 'Verify receipts @')
  ui.options.at(-1).onClick()
  assert.match(ui.render(), /crew.referenceFilesHint/)
  ui.data.running = true
  ui.render()
  assert.equal(ui.controls.send.disabled, false)
  await ui.submit({ preventDefault() {} })
  assert.deepEqual(ui.calls, [{ op: 'crew', action: 'send', room: 'qa', taskId: 'one',
    text: 'Verify receipts @App/src/api.ts', files: [file] }])
  ui.render()
  assert.equal(ui.fields.composer.value, '')
  assert.equal(ui.controls.unreference, undefined)
})

function awaitingReply(t) {
  const frame = globalThis.requestAnimationFrame
  globalThis.requestAnimationFrame = fn => fn()
  t.after(() => { globalThis.requestAnimationFrame = frame })
  const ui = privateRun()
  const task = ui.data.tasks[0]
  Object.assign(task, { phase: 'awaiting_user', canReference: true, question: 'Which account should I use?' })
  ui.data.messages[1].text = task.question
  ui.thread = { querySelector: selector => ({ scrollIntoView: options => { ui.scrolled = { selector, options } } }) }
  ui.field = { focus: options => { ui.focused = options } }
  ui.commit = () => {
    for (const layout of ui.history) layout()
    return ui.render()
  }
  ui.fill('composer', 'Use the second')
  return ui
}

test('replying from the conversation focuses the draft and highlights only the actual question', t => {
  const ui = awaitingReply(t)
  ui.click('reference')
  const text = ui.commit()
  assert.match(text, /crew.answering.*crew.replyTask Check pricing/)
  assert.equal(text.match(/Which account should I use\?/g).length, 1)
  assert.equal(ui.controls.reference.disabled, true)
  assert.deepEqual(ui.highlighted, [2])
  assert.deepEqual(ui.scrolled, { selector: '[data-message-id="2"]', options: { block: 'center' } })
  assert.deepEqual(ui.focused, { preventScroll: true })
  assert.equal(ui.fields.composer.value, 'Use the second')
  ui.click('unreference')
  assert.deepEqual(ui.highlighted, [])
  assert.equal(ui.referenceId, undefined)
  assert.equal(ui.controls.reference.disabled, false)
})

test('an owner review follow-up anchors the chat links and the reply on the new question', t => {
  const ui = awaitingReply(t)
  const [task] = ui.data.tasks
  Object.assign(task, { replyId: 4, question: 'Review the local files?' })
  ui.reviewLinks = item => 'Review link for ' + item.id
  ui.data.messages.push({ id: 3, room: 'qa', sender: 'user', text: 'Apply', referenceTaskId: 'one' },
    { id: 4, room: 'qa', sender: 'qa', text: task.question, replyTo: 3, referenceTaskId: 'one' })
  const text = ui.render()
  assert.match(text, /Review the local files\? Review link for one.*crew.answer/)
  assert.equal(text.match(/Review link/g).length, 1)
  ui.click('reference')
  ui.commit()
  assert.deepEqual(ui.highlighted, [4])
  assert.equal(ui.referenceId, 'one')
})

test('replying from the tree loads older pages, returns to chat and sends only to the selected task', async t => {
  const ui = awaitingReply(t)
  const [task] = ui.data.tasks
  const original = ui.data.messages
  const later = id => ({ room: 'qa', sender: 'qa', text: task.question, id, replyTo: 1 })
  ui.data.messages = [later(202)]
  ui.data.more = true
  ui.pages = {
    202: { data: { messages: [later(102)], tasks: [task], more: true } },
    102: { data: { messages: original, tasks: [task] } },
  }
  ui.click('info')
  ui.tasks.reference(task, { locate: true })
  assert.match(ui.render(), /center.locating/)
  assert.equal(ui.controls.info['aria-expanded'], false)
  assert.equal(ui.controls.send.disabled, true)
  ui.commit()
  assert.equal(ui.before, 202)
  ui.commit()
  assert.equal(ui.before, 102)
  ui.commit()
  assert.equal(ui.referenceId, 'one')
  assert.deepEqual(ui.highlighted, [2])
  assert.equal(ui.fields.composer.value, 'Use the second')
  assert.deepEqual(ui.focused, { preventScroll: true })
  assert.deepEqual(ui.calls, [])
  await ui.submit({ preventDefault() {} })
  assert.deepEqual(ui.calls, [{ op: 'crew', action: 'send', room: 'qa', text: 'Use the second', taskId: 'one' }])
  ui.render()
  assert.deepEqual(ui.highlighted, [])
})

test('reply navigation never substitutes a different question, sender, room or original owner request', t => {
  const ui = awaitingReply(t)
  const [task] = ui.data.tasks
  const [owner, answer] = ui.data.messages
  for (const invalid of [{ sender: 'edit' }, { room: 'team' }, { replyTo: 3 }, { id: 4 }]) {
    ui.data.messages = [owner, { ...answer, ...invalid }]
    ui.render()
    ui.tasks.reference(task, { locate: true })
    assert.match(ui.render(), /center.unavailable/)
    assert.deepEqual(ui.highlighted, [])
    assert.equal(ui.referenceId, undefined)
  }
  assert.equal(ui.scrolled, undefined)
  assert.equal(ui.fields.composer.value, 'Use the second')
  assert.deepEqual(ui.calls, [])
})

test('pending reply navigation and an active reply both respect revocation', t => {
  const ui = awaitingReply(t)
  const [task] = ui.data.tasks
  ui.tasks.reference(task, { locate: true })
  task.canReference = false
  ui.render()
  assert.match(ui.commit(), /center.unavailable/)
  assert.equal(ui.referenceId, undefined)
  assert.equal(ui.scrolled, undefined)
  task.canReference = true
  ui.render()
  ui.click('reference')
  ui.commit()
  assert.equal(ui.referenceId, 'one')
  task.phase = 'delivered'
  assert.match(ui.render(), /crew.referenceUnavailable/)
  assert.equal(ui.controls.send.disabled, true)
  assert.equal(ui.referenceId, undefined)
  assert.deepEqual(ui.highlighted, [])
  assert.equal(ui.fields.composer.value, 'Use the second')
})

test('a deleted question cannot be located, but the task itself can still be referenced', t => {
  const ui = awaitingReply(t)
  const [task] = ui.data.tasks
  delete task.question
  ui.data.messages.pop()
  ui.render()
  ui.tasks.reference(task, { locate: true })
  assert.match(ui.render(), /center.unavailable/)
  assert.equal(ui.referenceId, undefined)
  ui.click('reference')
  assert.equal(ui.referenceId, task.id)
  assert.deepEqual(ui.highlighted, [])
  assert.equal(ui.scrolled, undefined)
  assert.equal(ui.fields.composer.value, 'Use the second')
})

test('failed history loads and clearing chat during navigation release the draft without linking', t => {
  const ui = awaitingReply(t)
  const [task] = ui.data.tasks
  ui.data.messages = [{ id: 100, room: 'qa', sender: 'qa', text: 'Later' }]
  ui.data.more = true
  ui.pages = { 100: { error: { code: 'not_found' } } }
  ui.render()
  ui.tasks.reference(task, { locate: true })
  ui.render()
  ui.commit()
  assert.match(ui.commit(), /center.unavailable/)
  assert.equal(ui.referenceId, undefined)
  assert.equal(ui.controls.send.disabled, false)
  ui.pages = {}
  ui.tasks.reference(task, { locate: true })
  assert.match(ui.render(), /center.locating/)
  ui.data.messages = []
  ui.render()
  assert.match(ui.commit(), /center.unavailable/)
  assert.equal(ui.referenceId, undefined)
  assert.equal(ui.controls.send.disabled, false)
  assert.equal(ui.fields.composer.value, 'Use the second')
  assert.equal(ui.scrolled, undefined)
})

test('owner overview lands on the exact originating room message, including after archival', () => {
  for (const room of ['qa', 'team']) {
    const ui = panel('chat', room)
    ui.data.messages = [{ room, id: 1, sender: 'user', text: 'Brief', taskId: 'one' }]
    ui.thread = { querySelector: selector => ({ addEventListener() {}, focus() {}, scrollIntoView() { ui.scrolled = selector } }) }
    ui.fill('composer', 'Keep typing')
    const upcoming = [{ id: 'one', origin: '1' }]
    ui.takeTask = () => upcoming.shift()
    ui.render()
    assert.match(ui.render(), /center.locating/)
    for (const effect of ui.history) effect()
    assert.equal(ui.scrolled, '[data-message-id="1"]')
    assert.doesNotMatch(ui.render(), /center.locating|room-tasks/)
    assert.equal(ui.fields.composer.value, 'Keep typing')
    assert.deepEqual(ui.calls, [])
  }
})

test('desktop task clicks retarget an open private or group chat without replacing its draft', () => {
  for (const room of ['qa', 'team']) {
    const ui = panel('chat', room)
    ui.fill('composer', 'Keep typing')
    for (const id of ['first', 'first', 'second']) {
      const previous = ui.taskVisit
      const upcoming = [id]
      ui.takeTask = () => upcoming.shift()
      ui.render()
      assert.match(ui.render(), /room-tasks/)
      assert.notEqual(ui.taskVisit, previous)
      assert.equal(ui.tasks.room, room)
      assert.equal(ui.tasks.target, id)
      assert.equal(ui.fields.composer.value, 'Keep typing')
    }
    ui.tasks.close()
    assert.doesNotMatch(ui.render(), /room-tasks/)
    assert.deepEqual(ui.calls, [])
  }
})

test('queued and sent messages open their exact task without another execution card or a stale title', () => {
  const ui = privateRun()
  const task = ui.data.tasks[0]
  task.title = '请新建任务「Pricing」，检查折扣'
  ui.data.tasks.unshift({ id: 'two', title: '请新建任务「Pricing」，检查运费', phase: 'executing',
    projects: [{ sessionId: 'second', status: 'running' }] })
  const entry = { id: 3, text: 'Use plan B', referenceTaskId: task.id }
  ui.data.queued = [entry]
  const queued = ui.fill('composer', 'Another message')
  assert.match(queued, /2 · Pricing Use plan B.*crew.queued/)
  assert.equal(ui.controls['linked-task'].title, task.title)
  ui.click('linked-task')
  assert.equal(ui.tasks.locateTask?.id, 'one')
  assert.equal(ui.fields.composer.value, 'Another message')
  delete ui.data.queued
  ui.data.messages.push({ ...entry, room: 'qa', sender: 'user', replyTo: 1 })
  task.phase = 'delivered'
  const sent = ui.render()
  assert.match(sent, /Pricing Use plan B/)
  assert.doesNotMatch(sent, /2 · Pricing/)
  assert.equal(sent.match(/crew.viewTask/g).length, 1)
  ui.click('linked-task')
  assert.equal(ui.tasks.target, 'one')
  assert.equal(ui.fields.composer.value, 'Another message')
  task.room = 'other'
  assert.doesNotMatch(ui.render(), /Pricing/)
  assert.equal(ui.controls['linked-task'], undefined)
  assert.deepEqual(ui.calls, [])
})

test('a blocked merge overrides a previous reply prompt and clears when work resumes', () => {
  const ui = privateRun()
  const task = ui.data.tasks[0]
  Object.assign(task, { phase: 'awaiting_user', canReference: true, question: 'Which plan?', reviewReason: 'dirtySource' })
  const blocked = ui.render()
  assert.match(blocked, /worktree.dirtySource.*crew.task.blocked.*crew.reference/)
  assert.doesNotMatch(blocked, /crew.answer|crew.phase.awaiting_user/)
  assert.match(ui.progress, /crew.task.blocked/)
  Object.assign(task, { phase: 'executing', resuming: true })
  const resumed = ui.render()
  assert.match(resumed, /crew.task.resuming/)
  assert.doesNotMatch(resumed, /worktree.dirtySource|crew.task.blocked|crew.answer/)
})

test('private cards distinguish a user decision, report failure, and unverified completion', async t => {
  const ui = awaitingReply(t)
  const task = ui.data.tasks[0]
  task.projects = [{ sessionId: 'first', title: 'Check pricing', status: 'complete' }]
  const prompt = ui.render()
  assert.match(prompt, /Which account should I use\?.*crew.answer/)
  assert.doesNotMatch(prompt, /crew.phase.awaiting_user/)
  assert.equal(ui.controls.progress['data-waiting'], true)
  assert.equal(ui.controls.removeMessage.disabled, true)
  assert.match(ui.settings(), /error.task_in_progress/)
  assert.equal(ui.controls.remove.disabled, true)
  ui.click('close')
  task.phase = 'report_failed'
  assert.match(ui.render(), /crew.phase.report_failed.*crew.reference.*crew.reportFailedHint/)
  assert.equal(ui.controls['retry-report'], undefined)
  ui.click('reference')
  assert.equal(ui.referenceId, task.id)
  ui.fill('composer', '再汇总一下')
  await ui.submit({ preventDefault() {} })
  assert.deepEqual(ui.calls, [{ op: 'crew', action: 'send', room: 'qa', taskId: task.id, text: '再汇总一下' }])
  ui.data.readOnly = true
  assert.doesNotMatch(ui.render(), /crew.reportFailedHint/)
  assert.equal(ui.controls.reference, undefined)
  ui.data.readOnly = false
  task.phase = 'failed'
  task.projects[0].status = 'ended'
  assert.match(ui.render(), /crew.viewTask.*center.unverified/)
  assert.ok(ui.controls.reference)
  assert.equal(ui.controls.progress, undefined)
  assert.equal(ui.controls.removeMessage.disabled, false)
})

test('a group shows one task link, explains independent replies, and retries only missing responses', async () => {
  const ui = panel()
  ui.data.messages = [{ room: 'team', sender: 'user', id: 1, text: '@小测 review', taskId: 'one' }]
  const task = { id: 'one', requestId: 1, phase: 'integrating',
    projects: [{ sessionId: 'first', status: 'complete' }] }
  ui.data.tasks = [task]
  const view = ui.fill('composer', '@all review')
  assert.match(view, /crew.viewTask.*crew.phase.integrating.*crew.recipients/)
  assert.doesNotMatch(view, /crew.steps|crew.viewProgress/)
  assert.equal(ui.controls.reference, undefined)
  assert.equal(ui.controls.removeMessage.disabled, true)
  assert.match(ui.settings(), /error.task_in_progress/)
  assert.equal(ui.controls.remove.disabled, true)
  task.phase = 'delivered'
  assert.doesNotMatch(ui.render(), /error.task_in_progress/)
  assert.equal(ui.controls.remove.disabled, false)
  ui.data.error = 'model_tool_limit'
  ui.data.retryId = 3
  assert.match(ui.render(), /crew.retryGroup/)
  await ui.controls.retry.onClick()
  assert.deepEqual(ui.calls, [{ op: 'crew', action: 'retry', room: 'team', id: 3 }])
  assert.equal(ui.fields.composer.value, '@all review')
})

test('the footer follows tasks across a side question, counts trees, and keeps the draft when opening the overview', () => {
  const ui = privateRun()
  const original = ui.data.tasks[0]
  original.projects.push({ sessionId: 'another', title: 'Check receipts', status: 'running' })
  ui.data.running = false
  ui.data.messages.push({ room: 'qa', id: 3, sender: 'user', text: 'FAQ?' },
    { room: 'qa', id: 4, sender: 'qa', text: 'Frequently asked questions', replyTo: 3 })
  assert.match(ui.render(), /Frequently asked questions.*crew.taskRunning.*crew.viewProgress/)
  const other = { id: 'two', phase: 'executing', projects: [{ sessionId: 'board', status: 'running' }] }
  ui.data.tasks.unshift(other)
  ui.data.queued = [{ id: 1, text: 'Wait for me' }]
  ui.data.running = true
  ui.fill('composer', 'Keep typing')
  assert.match(ui.progress, /crew.tasksRunning.*crew.viewProgress/)
  assert.equal(ui.controls.send.disabled, false)
  assert.equal(ui.controls.progress.type, 'button')
  ui.click('progress')
  assert.equal(ui.tasks.visible, true)
  assert.equal(ui.tasks.locateTask?.id, other.id)
  assert.equal(ui.tasks.target, undefined)
  assert.equal(ui.fields.composer.value, 'Keep typing')
  assert.deepEqual(ui.calls, [])
  original.phase = 'waiting'
  original.projects[0].status = 'blocked'
  ui.render()
  assert.match(ui.progress, /center.activeCount.*center.attentionCount/)
  assert.match(ui.controls.info.title, /center.activeCount.*center.attentionCount/)
  assert.equal(ui.controls.progress['data-waiting'], true)
  ui.click('progress')
  assert.equal(ui.tasks.locateTask?.id, original.id)
  other.phase = 'delivered'
  ui.render()
  assert.match(ui.progress, /center.attentionCount/)
  assert.doesNotMatch(ui.progress, /center.activeCount/)
  original.phase = 'cancelled'
  ui.render()
  assert.equal(ui.controls.progress, undefined, 'queued chat and live replies do not create tasks')
})

test('the status stays through integration and the final report, then disappears even with stale project rows', () => {
  const ui = privateRun()
  const task = ui.data.tasks[0]
  task.projects[0].status = 'complete'
  for (const phase of ['dispatching', 'integrating', 'summarizing', 'stopping']) {
    task.phase = phase
    ui.render()
    assert.ok(ui.progress.includes('crew.phase.' + phase))
  }
  task.projects[0].status = 'running'
  for (const phase of ['delivered', 'complete', 'cancelled', 'failed']) {
    task.phase = phase
    ui.render()
    assert.equal(ui.controls.progress, undefined)
  }
  task.phase = 'executing'
  task.room = 'other'
  ui.render()
  assert.equal(ui.controls.progress, undefined)
})

test('an assignment stays in its turn across other questions, reports and completion', () => {
  const ui = privateRun()
  const task = ui.data.tasks[0]
  ui.data.messages.push({ room: 'qa', id: 3, sender: 'user', text: 'Another question' },
    { room: 'qa', id: 4, sender: 'qa', text: 'Another answer', replyTo: 3 })
  assert.match(ui.render(), /On it.*chatProgress.task.delegate.*crew.activity.shell.*crew.activity.read.*running.*crew.viewTask.*Another question/)
  assert.equal(ui.controls.send.disabled, true)
  ui.fill('composer', 'New question')
  assert.equal(ui.controls.send.disabled, false)
  task.phase = 'integrating'
  assert.match(ui.render(), /crew.phase.integrating.*Another question/)
  task.phase = 'summarizing'
  delete task.canCancel
  ui.data.running = true
  ui.data.reportingTaskId = task.id
  ui.data.progress = { sender: 'qa', requestId: 1 }
  assert.match(ui.render(), /On it.*crew.phase.summarizing.*Another question/)
  assert.doesNotMatch(ui.render(), /chatProgress.thinking/)
  assert.equal(ui.controls.stop.title, 'crew.stopReply')
  ui.data.draft = { sender: 'qa', text: 'Final result' }
  assert.match(ui.render(), /Another answer.*Final result.*crew.phase.summarizing/)
  ui.data.messages.push({ ...ui.data.draft, id: 5, room: 'qa', replyTo: 1 })
  ui.data.running = false
  task.replyId = 5
  task.phase = task.projects[0].status = 'complete'
  const done = ui.render()
  assert.doesNotMatch(done, /crew.phase/)
  assert.equal(ui.controls['linked-task'], undefined)
  assert.match(done, /Final result.*chatProgress.task.delegate.*crew.activity.shell.*crew.viewTask.*complete/)
  assert.equal(done.match(/crew.viewTask/g).length, 1)
  assert.equal(ui.fields.composer.value, 'New question')
  ui.data.messages = ui.data.messages.slice(2)
  assert.match(ui.render(), /Final result.*crew.viewTask.*complete/)
})

test('cancelling a task requires explicit confirmation and does not cancel a different reply', async () => {
  const ui = privateRun()
  ui.data.running = true
  ui.data.progress = { sender: 'qa', requestId: 3 }
  ui.data.messages.push({ room: 'qa', id: 3, sender: 'user', text: 'Another question' })
  ui.render()
  assert.equal(ui.controls.stop.title, 'stop')
  assert.equal(ui.controls.supplement, undefined)
  assert.match(ui.click('cancel-task'), /center.confirmCancel/)
  ui.click('keep-task')
  assert.deepEqual(ui.calls, [])
  ui.click('cancel-task')
  await ui.controls['confirm-task'].onClick()
  assert.deepEqual(ui.calls, [{ op: 'cancelTask', room: 'qa', taskId: 'one' }])
  ui.data.readOnly = true
  ui.render()
  assert.equal(ui.controls['cancel-task'], undefined)
  ui.data.readOnly = false
  ui.data.tasks[0].phase = 'stopping'
  delete ui.data.tasks[0].canCancel
  assert.match(ui.render(), /crew.phase.stopping/)
  assert.equal(ui.controls['cancel-task'], undefined)
})

test('a private bot can receive a normal message and withdraw it while the reply is still streaming', async () => {
  const ui = privateRun()
  assert.equal(ui.controls.supplement, undefined)
  ui.data.running = true
  ui.data.draft = { sender: 'qa', text: 'Still reviewing' }
  ui.fill('composer', 'Include test results')
  assert.ok(ui.controls.stop)
  assert.equal(ui.controls.send.disabled, false)
  await ui.submit({ preventDefault() {} })
  assert.deepEqual(ui.calls, [{ op: 'crew', action: 'send', room: 'qa', text: 'Include test results' }])
  ui.data.queued = [{ id: 1, text: 'Include test results', imageCount: 1 }]
  assert.match(ui.render(), /Still reviewing.*crew.queuedImages.*Include test results.*crew.queued.*crew.withdraw/)
  assert.equal(ui.fields.composer.value, '')
  ui.fill('composer', 'A different question')
  await ui.controls.withdraw.onClick()
  assert.deepEqual(ui.calls.at(-1), { op: 'crew', action: 'withdraw', room: 'qa', id: 1 })
  ui.data.queued[0].failed = 1
  assert.match(ui.render(), /crew.queueFailed/)
  delete ui.data.queued
  assert.doesNotMatch(ui.render(), /crew.withdraw/)
  assert.equal(ui.fields.composer.value, 'A different question')
  ui.data.readOnly = true
  ui.render()
  assert.equal(ui.controls.send, undefined)
})

test('a late withdrawal remains visible after the private message leaves the queue', async () => {
  const ui = privateRun()
  ui.data.queued = [{ id: 2, text: 'Already delivered' }]
  ui.fill('composer', 'Next draft')
  const button = ui.controls.withdraw
  assert.equal(button.type, 'button')
  ui.withdrawError = { code: 'withdraw_unavailable' }
  delete ui.data.queued
  ui.render()
  await button.onClick()
  assert.match(ui.render(), /error.withdraw_unavailable/)
  assert.deepEqual(ui.calls, [{ op: 'crew', action: 'withdraw', room: 'qa', id: 2 }])
  assert.equal(ui.fields.composer.value, 'Next draft')
  ui.click('dismiss-withdrawal')
  assert.doesNotMatch(ui.render(), /error.withdraw_unavailable/)
})

test('the newest page keeps a single active execution when the original request is offscreen', () => {
  const ui = privateRun()
  ui.data.tasks[0].steps = ui.data.messages[0].steps
  ui.data.messages = [{ room: 'qa', id: 31, sender: 'user', text: 'Later question',
    steps: [{ name: 'web_search', state: 'failed' }] }, { room: 'qa', id: 32, sender: 'qa', text: 'Later answer', replyTo: 31 }]
  const view = ui.render()
  assert.equal(view.match(/crew.viewTask/g).length, 1)
  assert.match(view, /chatProgress.task.delegate.*crew.activity.shell.*crew.viewTask.*Later question.*Later answer.*chatProgress.tool.web_search.*failed/)
  ui.data.tasks[0].room = 'elsewhere'
  assert.doesNotMatch(ui.render(), /chatProgress.task.delegate|crew.activity.shell|crew.viewTask/)
})

test('intervention and cancellation leave the task link available without offering new instructions', () => {
  const ui = privateRun()
  const task = ui.data.tasks[0]
  task.phase = 'waiting'
  task.projects[0] = { ...task.projects[0], status: 'blocked', activity: undefined, steps: undefined }
  assert.match(ui.render(), /crew.phase.waiting.*blocked.*crew.viewTask/)
  assert.equal(ui.controls.supplement, undefined)
  task.phase = 'cancelled'
  delete task.canCancel
  const text = ui.render()
  assert.match(text, /crew.viewTask.*cancelled/)
  assert.doesNotMatch(text, /crew.phase/)
  assert.equal(ui.controls['linked-task'], undefined)
  assert.equal(ui.controls['cancel-task'], undefined)
  ui.card.onClick()
  ui.render()
  assert.equal(ui.tasks.target, task.id)
})

test('Assistant settings use the live directory, keep bots independent and protect unsaved changes', async () => {
  const ui = panel('permissions')
  ui.main.workspaces[0].granted = false
  ui.apps = { items: [{ id: 'github', allowed: false, enabled: true }] }
  ui.catalog = { items: [] }
  const overview = ui.render()
  assert.match(overview, /crew.primary.*小测.*小编/)
  assert.doesNotMatch(overview, /开发组/)
  assert.deepEqual(ui.directoryRead, ['cobot', { op: 'crew', action: 'list' }, 5000])
  assert.deepEqual(Object.keys(ui.botRows), ['qa', 'edit'])
  ui.click('main-permissions')
  assert.equal(ui.selected, 'main')
  ui.botRows.qa.onClick()
  ui.render()
  assert.equal(ui.spaces.app.checked, true)
  assert.deepEqual(ui.capabilities, ['workspaces', 'connectors', 'skills'])
  assert.equal(ui.connectorRead[1].room, 'qa')
  ui.spaces.app.onChange({ target: { checked: false } })
  ui.render()
  assert.match(ui.click('connector-close'), /prefs.finishAccess/)
  assert.match(ui.click('connector-settings'), /prefs.finishAccess/)
  assert.equal(ui.selected, 'main')
  assert.ok(ui.controls['save-workspaces'])
  await ui.controls['save-workspaces'].onClick()
  ui.render()
  assert.deepEqual(ui.calls, [{ op: 'crew', action: 'workspaces', room: 'qa', changes: { add: [], remove: ['app'] } }])
  assert.equal(ui.main.workspaces[0].granted, false)
  ui.click('connector-settings')
  assert.equal(ui.selected, 'apps')
  assert.equal(ui.hub, undefined)
  ui.botRows.edit.onClick()
  ui.render()
  assert.equal(ui.spaces.app.checked, false)
  assert.equal(ui.connectorRead[1].room, 'edit')
  ui.click('manage-skills')
  assert.equal(ui.selected, 'skills')
  ui.main.readOnly = true
  ui.botRows.edit.onClick()
  ui.render()
  assert.equal(ui.spaces.app.disabled, true)
  assert.equal(ui.grants.github.disabled, true)
  ui.data.bots.pop()
  ui.render()
  assert.equal(ui.controls['connector-close'], undefined)
  assert.deepEqual(Object.keys(ui.botRows), ['qa'])
})
