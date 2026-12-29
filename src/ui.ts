import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { promisify } from 'node:util'
import { listModels } from './cobot-execution.ts'
import type { CoBot } from './cobot.ts'
import { avatars } from './avatars.ts'
import { bundledSkillNames } from './bundled-skills.ts'
import { discoverSkills } from './skill-import.ts'
import { pickSkillDirectory } from './local-skills.ts'
import { desktopPet } from './desktop-pet.ts'
import { PetAssistant } from './pet-assistant.ts'
import { petOptions } from './pet-options.ts'
import type { Host } from './host.ts'
import { workspaceRegistry } from './host.ts'
import { library, libraryCounts, searchLibrary } from './library.ts'
import { traceView } from './usage-trace.ts'
import { receipts } from './receipts.ts'
import type { ProjectMemory, SettingsUpdate } from './service.ts'

type Input = Record<string, unknown>
type Usage = { view(args: Input): unknown }
type Workspace = { id: string; path: string; title: string }
type Peer = { principal: { kind: string } }
interface UIHost extends Host {
  connection: {
    admit(request: Request): { peer?: Peer }
    fetch: {
      register(route: {
        path: string
        methods: string[]
        requestBody: 'buffered'
        fetch(request: Request): Promise<Response>
      }): unknown
    }
  }
  deviceHub: { lookup(peer: Peer): { kind: string } | undefined }
}

function check(condition: unknown, code = 'invalid_input'): asserts condition {
  if (!condition) throw Object.assign(new Error(code), { code })
}

function field(value: unknown): string {
  check(typeof value === 'string' && value.length > 0 && value.length <= 512)
  return value
}

function limit(value: unknown, max: number): number {
  check(typeof value === 'number' && Number.isSafeInteger(value) && value >= 1 && value <= max)
  return value
}

async function modelChoice(host: Host, target: 'memory' | 'cobot', input: Input, signal: AbortSignal) {
  check(input.reasoningEffort === undefined || (target === 'cobot' && input.model !== undefined))
  const route =
    input.provider === undefined && input.model === undefined
      ? undefined
      : { provider: field(input.provider), model: field(input.model),
        ...(input.reasoningEffort !== undefined && { reasoningEffort: field(input.reasoningEffort) }) }
  const allow = input.allowCrossProvider
  check(allow === undefined || typeof allow === 'boolean')
  check(!allow || (route && target === 'memory'))
  if (route) {
    const llm = host.get('llm')
    check(await llm.isModelInCatalog(route.provider, route.model), 'model_unavailable')
    try { await llm.resolveCallConfig({ ...route }, signal) }
    catch (error: any) {
      check(error?.code !== 'UNSUPPORTED_REASONING_EFFORT', 'unsupported_reasoning_effort')
      throw error
    }
  }
  return target === 'memory' ? { memory: route, allowCrossProvider: !!allow } : { cobot: route }
}

export function uiDispatcher(host: Host, memory: ProjectMemory, cobot: CoBot, usage?: Usage) {
  const avatar = avatars(memory.state)
  const allowed = (kind: string, id?: string) => host.get('remoteAccess')?.allows({ kind, id }) !== false
  const readOnly = (session?: object) =>
    host.get('sandboxPolicy')?.resolve(session ? { session } : {}).mode === 'read-only'
  // The desktop shell provides its receiver after the plugins have mounted.
  let pet: ReturnType<typeof desktopPet> | undefined
  host.effect?.(() => () => pet?.dispose())
  const workspace = (input: Input): Workspace => {
    const id = field(input.workspaceId)
    const current = workspaceRegistry(host)?.get(id)
    check(current?.path && allowed('workspace', id) && current.path === input.path, 'project_unavailable')
    return current
  }

  function workspaces() {
    const rows: Workspace[] = workspaceRegistry(host)?.list() ?? []
    return rows.filter((w) => allowed('workspace', w.id))
  }

  function settings(sessionId?: unknown) {
    const { workspaces: ids, ...values } = memory.settings()
    const granted = new Set(ids)
    const rows = workspaces().map(({ id, title, path }) => ({ id, title, path, granted: granted.has(id) }))
    // A retained session can disappear during navigation. Choose a default
    // only among visible workspaces, without creating new project bindings.
    const agent = typeof sessionId === 'string' && allowed('session', sessionId) && host.agents.get(sessionId)
    const cwd = agent && agent.session.header.origin !== 'subagent' && host.workingDirectory.get(agent.session)
    const currentWorkspace = rows.find((row) => row.path === cwd)?.id
    return {
      ...values, readOnly: readOnly(), directory: memory.state.directory, workspaces: rows, currentWorkspace,
      sessionProject: !!cwd && !currentWorkspace, bundledSkills: bundledSkillNames,
    }
  }

  async function configure(input: Input, signal: AbortSignal) {
    let changes: SettingsUpdate
    switch (input.setting) {
      case 'enabled':
      case 'skillsEnabled':
      case 'mcpEnabled':
      case 'cobotEnabled':
        check(typeof input.value === 'boolean')
        changes = { [input.setting]: input.value }
        break
      case 'limits':
        changes = {
          dailyBudget: limit(input.dailyBudget, 1000),
          taskBudget: limit(input.taskBudget, 256),
        }
        break
      case 'workspace': {
        check(typeof input.value === 'boolean')
        const { id } = workspace(input)
        changes = { workspace: { id, granted: input.value } }
        break
      }
      case 'mcpAccess': {
        check(typeof input.value === 'boolean')
        const id = input.workspaceId === undefined ? undefined : field(input.workspaceId)
        if (id && input.value) workspace(input)
        if (!id) check(input.path === undefined)
        memory.mcp.access(id, input.value)
        return
      }
      case 'memory':
      case 'cobot':
        changes = await modelChoice(host, input.setting, input, signal)
        break
      default:
        throw Object.assign(new Error('invalid_input'), { code: 'invalid_input' })
    }
    check(!signal.aborted && allowed('global') && !readOnly(), 'unavailable')
    if (changes.cobotEnabled && (input.language === 'zh' || input.language === 'en'))
      memory.state.set('cobotLanguage', input.language)
    await memory.update(changes)
    if (input.setting === 'cobotEnabled' && !input.value) pet?.suspend()
  }

  // The client can only name a host workspace or a live session. Never accept
  // a directory or a scope id from the request as authority to access files.
  function target(method: string, input: Input) {
    let cwd: string | undefined
    let locked = readOnly()
    if (input.sessionId !== undefined) {
      check(input.workspaceId === undefined)
      const id = field(input.sessionId)
      const agent = host.agents.get(id)
      check(agent && allowed('session', id) && agent.session.header.origin !== 'subagent', 'unavailable')
      locked ||= readOnly(agent.session)
      cwd = host.workingDirectory.get(agent.session)
      if (method === 'skills') {
        check(cwd, 'project_unavailable')
        const registered = workspaceRegistry(host)?.list().find((w: Workspace) => w.path === cwd)
        if (registered) check(allowed('workspace', registered.id), 'project_unavailable')
      }
      return { cwd, locked, agent }
    } else if (input.workspaceId !== undefined) {
      cwd = workspace(input).path
    } else check(input.scope === 'global')
    return { cwd, locked }
  }

  function scope(method: string, input: Input, desktop: boolean) {
    const { cwd, locked, agent } = target(method, input)
    if (agent && method === 'library' && input.op === 'context') {
      const sections = memory.contextSections(agent)
      const current = memory.scope(agent)
      const project = sections.some((s) => s.scope === 'project') ? current : undefined
      const blocked = current ? [...new Set(['global', current])].filter(id => memory.files.pending(id)).map(id => ({
        scope: id === 'global' ? 'global' : 'project',
        missing: memory.pipeline.jobs.status(id).some(j => j.kind === 'clean' && j.code === 'request_unavailable'),
      })) : []
      return { sections, blocked, project, workspaceId: project && workspaces().find((w) => w.path === cwd)?.id }
    }
    if (method === 'skills') return memory.state.write(() => {
      const { skills } = memory
      const project = cwd === undefined ? { id: 'global' } : memory.projects.inspect(cwd)
      check(project && 'id' in project, 'project_unavailable')
      let id = project.id
      const enabled = memory.active(id ?? 'global')
      if (input.op !== 'list') {
        check(!locked, 'read_only')
        check(enabled && input.scope === id, 'project_unavailable')
        // Only bind a new project on an explicit save to the same checkout.
        if (id === null) {
          check(cwd === (input.cwd ?? input.path) && (input.op === 'create' || input.op === 'install'), 'project_unavailable')
          skills.validate(input)
        }
        if (cwd !== undefined) {
          const resolved = memory.project(cwd)?.id
          check(resolved && (!id || id === resolved), 'project_unavailable')
          id = resolved
        }
        check(id, 'project_unavailable')
        skills.change(id, input)
      }
      const detail = desktop && input.op === 'list' && typeof input.detail === 'string' ? { name: input.detail, cwd } : undefined
      return { scope: id, ...(id === null && { cwd }), enabled, readOnly: locked, available: !!skills.changed,
        items: id && enabled ? skills.list(id, false, detail) : [] }
    })
    // Inspect without binding, even when another checkout has the same remote.
    // A null scope means the user saw a brand-new project in the list.
    let id: string | undefined
    const fresh = (method === 'project' || method === 'bind') && input.scope === null
    if (cwd === undefined) {
      check(!fresh, 'project_unavailable')
      id = 'global'
    } else if (method === 'scope' && input.op === 'details') {
      const preview = memory.projects.inspect(cwd)
      check(preview, 'project_unavailable')
      if ('id' in preview) {
        if (preview.id === null)
          return { cwd, scope: null, enabled: true, readOnly: locked, unbound: preview.remote ? [] : memory.projects.unbound() }
        id = preview.id
      }
    } else {
      if (fresh) {
        check(!locked, 'read_only')
        const preview = memory.projects.inspect(cwd)
        check(preview && 'id' in preview && preview.id === null && cwd === input.cwd, 'project_unavailable')
        if (method === 'project') check(typeof input.enabled === 'boolean')
        else check(!preview.remote && memory.projects.unbound().includes(field(input.projectId)), 'project_unavailable')
      }
      id = memory.project(cwd)?.id
    }
    if (method === 'library') {
      check(id && (cwd !== undefined || input.scope === 'global'), 'project_unavailable')
      return library(memory, input, { scope: id, cwd, readOnly: locked }, workspaces)
    }
    const choices = cwd && !id ? memory.projects.choices(cwd) : []
    const unbound = cwd && id ? memory.projects.unbound(cwd) : []
    if (method !== 'scope') {
      check(!locked, 'read_only')
      check(input.cwd === cwd && (fresh || input.scope === id), 'project_unavailable')
      if (method === 'bind') {
        const chosen = field(input.projectId)
        check(cwd && (id ? unbound : choices).includes(chosen), 'project_unavailable')
        if (id) memory.projects.reconnect(cwd, chosen)
        else memory.projects.bind(cwd, chosen)
        memory.state.set('indexed', false)
        memory.pipeline.retry(chosen)
        return
      }
      check(id, 'project_unavailable')
      if (method === 'project') {
        check(cwd && typeof input.enabled === 'boolean')
        memory.enable(id, input.enabled)
      } else if (method === 'retry') {
        memory.pipeline.retry(id)
      } else if (method === 'restore') {
        const snapshot = field(input.snapshot)
        check(memory.snapshots(id).includes(snapshot), 'unavailable')
        memory.restore(id, snapshot)
      } else check(false)
      return
    }
    return {
      cwd,
      scope: id,
      choices,
      unbound,
      readOnly: locked,
      enabled: !!id && memory.enabled(id),
      snapshots: id ? memory.snapshots(id) : [],
      pending: !!id && memory.files.pending(id),
      errors: id ? memory.pipeline.jobs.status(id) : [],
      skipped: id ? memory.files.view(id, true).skipped.slice(0, 8) : [],
    }
  }

  // A native chooser is the authority for directories outside discovery roots.
  // Desktop can use an Electron-only picker without a host native backend.
  function folderPicker() {
    const picker = host.get('directoryPicker')?.capability?.()
    if (picker?.kind === 'native') return (signal: AbortSignal): Promise<string | null> => picker.pick(signal)
    if (process.platform === 'darwin' && host.get('desktopFrameReceiver') != null)
      return async (signal: AbortSignal) => {
        const script = 'try\nreturn POSIX path of (choose folder with prompt "CoBot · SKILL.md")\non error number -128\nreturn ""\nend try'
        const { stdout } = await promisify(execFile)('/usr/bin/osascript', ['-e', script], { signal })
        return stdout.replace(/\n$/, '') || null
      }
  }
  let pendingFolder: { cwd?: string; scope: unknown; folder: string; id: string; token: string; expires: number } | undefined
  // Scan on demand only. The renderer sends selected identities, never source
  // paths. Resolve the host grants and the selected files again before saving.
  async function localSkills(input: Input, signal: AbortSignal) {
    function destination() {
      check(!signal.aborted && allowed('global'), 'unavailable')
      const { cwd, locked } = target('skills', input)
      check(!locked && memory.writable(), 'read_only')
      const project = cwd === undefined ? { id: 'global' } : memory.projects.inspect(cwd)
      check(project && 'id' in project && project.id === input.scope && memory.active(project.id ?? 'global') &&
        (project.id !== null || cwd === input.cwd), 'project_unavailable')
      return cwd
    }
    const cwd = destination()
    if (input.op === 'pickFolder') {
      const pick = folderPicker()
      check(pick, 'unavailable')
      const folder = await pick(signal)
      if (!folder) return null
      check(cwd === destination(), 'project_unavailable')
      const row = await pickSkillDirectory(folder).catch(() => null)
      check(cwd === destination(), 'project_unavailable')
      if (!row?.link || row.issue) return { issue: row?.issue ?? 'missingFile' }
      const token = randomUUID()
      pendingFolder = { cwd, scope: input.scope, folder, id: row.id, token, expires: Date.now() + 15 * 60_000 }
      return { token, name: row.name, path: row.path, description: row.description, body: row.body }
    }
    let scan
    let ids = input.ids
    if (input.op === 'linkFolder') {
      const pending = pendingFolder
      check(pending && pending.token === input.token && pending.expires > Date.now() &&
        pending.cwd === cwd && pending.scope === input.scope, 'conflict')
      const row = await pickSkillDirectory(pending.folder).catch(() => null)
      check(pendingFolder === pending && row?.link && !row.issue && row.id === pending.id, 'conflict')
      scan = { items: [row], truncated: false }
      ids = [row.id]
    } else scan = await discoverSkills(host, cwd, signal)
    check(cwd === destination(), 'project_unavailable')
    if (input.op === 'scanLocal') {
      if (input.preview !== undefined) {
        const item = scan.items.find(row => row.id === input.preview)
        check(item && !item.issue, 'conflict')
        return { body: item.body }
      }
      return { truncated: scan.truncated, items: scan.items.map(({ id, name, description, source, path, aliases, resources, link, issue }) =>
        ({ id, name, description, source, path, aliases, resources, linked: !!link, issue })) }
    }
    check(Array.isArray(ids) && ids.length && ids.length <= 400 && new Set(ids).size === ids.length)
    const rows = new Map(scan.items.map(row => [row.id, row]))
    const names = new Set<string>()
    const selected = ids.map(id => {
      const row = rows.get(id)
      check(row && !row.issue && !names.has(row.name), 'conflict')
      names.add(row.name)
      return row
    })
    const imports = selected.map(({ link, name, description, body }) => {
      const skill = { op: 'install', name, description, body }
      memory.skills.validate(skill)
      return { link, skill }
    })
    // Bind a fresh checkout only after the entire selection has been checked.
    // A failure on one file must not roll back the ledger for files already saved.
    const id = cwd === undefined ? 'global' : memory.project(cwd)?.id
    check(id && (input.scope === null || id === input.scope) && memory.active(id), 'project_unavailable')
    const failed: string[] = []
    for (const { link, skill } of imports) {
      try {
        if (link) memory.skills.link(id, link, skill)
        else memory.skills.change(id, skill)
      } catch { failed.push(skill.name) }
    }
    if (input.op === 'linkFolder' && !failed.length) pendingFolder = undefined
    return { added: selected.length - failed.length, failed }
  }

  return async (method: string, input: Input, signal: AbortSignal, desktop = false) => {
    check(input && typeof input === 'object' && !Array.isArray(input))
    check(!signal.aborted && allowed('global'), 'unavailable')
    let result: unknown
    if (method === 'mobile') {
      check(memory.mobile && host.get('desktopFrameReceiver') != null, 'unavailable')
      result = await memory.mobile.manage(input)
    } else if (method === 'pet') {
      if (['darwin', 'win32', 'linux'].includes(process.platform) && host.get('desktopFrameReceiver') !== undefined)
        pet ??= desktopPet(memory.state, cobot.petStatus, avatar, () => allowed('global') && !readOnly(),
          undefined, new PetAssistant(cobot), () => memory.settings().cobotEnabled, cobot.petPreview)
      result = pet ? await pet.call(input, signal) : { available: false }
    } else if (method === 'avatars') {
      result = avatar(input, readOnly())
      if (['select', 'motion', 'remove', 'import'].includes(String(input.op))) pet?.artwork()
    } else if (method === 'cobot') {
      if (!(input.op === 'skillSuggestion' && input.action === 'review') &&
        !(input.op === 'automations' && (input.action === 'list' || input.action === 'history')) &&
        !(input.op === 'crew' && typeof input.action === 'string' &&
          ['list', 'chat', 'memories', 'memory', 'connectors', 'skills', 'images', 'toolDetail', 'dispatchPolicy',
            'removePreview', 'cleanupList'].includes(input.action)) &&
        (typeof input.op !== 'string' || !['status', 'view', 'images', 'taskOverview', 'taskHistory', 'assignments', 'assignment'].includes(input.op)))
        check(!readOnly(), 'read_only')
      const view = await cobot.call(input, signal)
      // The client retains the last full view's name and model across text patches.
      const { cobotEnabled, cobot: selected } = memory.settings()
      const chat = input.op === 'view' && !view.patch
      const route = chat && cobotEnabled ? memory.route('cobot') : undefined
      result = {
        ...(view && typeof view === 'object' ? view : {}),
        ...((chat || input.op === 'status') && { nickname: petOptions(memory.state).nickname.trim() }),
        ...(route && { cobotModel: { ...route, isDefault: !selected } }),
        enabled: cobotEnabled,
        readOnly: readOnly(),
      }
    } else if (method === 'activity') {
      if (input.op === 'set') {
        check(typeof input.enabled === 'boolean')
        check(!readOnly(), 'read_only')
        // Keep the observer independent of memory settings and CoBot reconciliation.
        memory.activity.setEnabled(input.enabled)
        result = { enabled: input.enabled }
      } else if (input.op === 'target') {
        const target = memory.activity.target(limit(input.id, Number.MAX_SAFE_INTEGER))
        check(target, 'unavailable')
        result = target
      } else {
        check(input.op === 'view')
        const { days, source, offset, status, query } = input
        check(days === undefined || days === 1 || days === 7 || days === 30)
        check(source === undefined || source === 'all' || source === 'memory' || source === 'cobot')
        check(offset === undefined || (typeof offset === 'number' && Number.isSafeInteger(offset) && offset >= 0))
        check(status === undefined || status === 'all' || status === 'attention' || status === 'complete' ||
          status === 'partial' || status === 'failed')
        check(query === undefined || typeof query === 'string')
        const id = input.id === undefined ? undefined : limit(input.id, Number.MAX_SAFE_INTEGER)
        result = memory.activity.view({ days, source, offset, status, query, id })
      }
    } else if (method === 'mcp') {
      result = memory.mcp.view(workspaces(), readOnly())
    } else if (method === 'skills' && ['scanLocal', 'installLocal', 'pickFolder', 'linkFolder'].includes(String(input.op))) {
      check(desktop, 'unavailable')
      result = await localSkills(input, signal)
    } else if (method === 'skills' && (input.op === 'counts' || input.op === 'catalog')) {
      const scopes: { scope: string; workspace?: Workspace }[] = []
      const seen = new Set<string>()
      const add = (scope: string, workspace?: Workspace) => {
        if (seen.has(scope) || !memory.active(scope)) return
        seen.add(scope)
        scopes.push({ scope, workspace })
      }
      if (memory.active('global') && (input.op === 'catalog' || memory.settings().skillsEnabled)) {
        add('global')
        for (const w of workspaces()) {
          const scope = memory.projects.boundId(w.path)
          if (scope) add(scope, w)
        }
      }
      if (input.op === 'catalog') {
        result = { rows: scopes.flatMap(({ scope, workspace }) => {
          const items = memory.skills.list(scope).map(({ id, name, mode, version, origin, active, draft, linked, unavailable }) => ({
            id, name, mode, version, origin,
            ...(linked && { linked }), ...(unavailable && { unavailable }),
            ...(active && { active: { description: active.description } }),
            ...(draft && { draft: { description: draft.description, ...(draft.external && { external: true }) } }),
          }))
          return items.length ? [{ scope, ...(workspace && { workspaceId: workspace.id, workspacePath: workspace.path }), items }] : []
        }) }
      } else {
        const rows = scopes.flatMap(({ scope, workspace }) => {
          const count = memory.skills.list(scope).filter(item => item.draft).length
          return count ? [{ scope, workspaceId: workspace?.id, count }] : []
        })
        result = { total: rows.reduce((sum, row) => sum + row.count, 0), rows }
      }
    } else if (method === 'usage') {
      check(usage, 'unavailable')
      check(input.days === undefined || input.days === 1 || input.days === 7 || input.days === 30)
      if (input.op === 'target') {
        check(memory.permits(), 'unavailable')
        const room = traceView(memory).target(field(input.room))
        check(room, 'unavailable')
        result = { room }
      } else result = await usage.view({ days: input.days ?? 7, ...(input.compact === true && { compact: true }) })
    } else if (method === 'receipts') {
      const id = field(input.sessionId)
      const agent = host.agents.get(id)
      check(agent && agent.id === id && memory.permissions(agent), 'unavailable')
      const sequences = input.sequences
      check(
        Array.isArray(sequences) &&
          sequences.length <= 128 &&
          sequences.every((seq) => Number.isSafeInteger(seq) && seq >= 0)
      )
      result = await receipts(memory, agent, sequences, signal)
      check(memory.permissions(agent), 'unavailable')
    } else if (method === 'models') {
      result = await listModels(host)
    } else if (method === 'modelEfforts') {
      // Only look up the active model. Keep provider-specific settings on the host.
      const provider = field(input.provider), model = field(input.model)
      const info = await host.get('llm')?.resolveModelInfo?.(provider, model, signal)
      const efforts: { id: string; name?: string }[] = info?.reasoning?.efforts ?? []
      result = { efforts: efforts.map(({ id, name }) => ({ id, name: name || id })),
        defaultEffort: info?.reasoning?.defaultEffort }
    } else if (method === 'library' && input.op === 'search') {
      const query = field(input.query).trim()
      check(query && query.length <= 256)
      result = searchLibrary(memory, workspaces(), query)
    } else if (method === 'scope' && input.op === 'projects') {
      const preview = new Set(Array.isArray(input.preview) ? input.preview.slice(0, 4) : [])
      result = workspaces().map(({ id, path }) => {
        const project = memory.projects.inspect(path)
        if (!project || !('id' in project)) return { id, path, ambiguous: !!project }
        const row = { id, path, scope: project.id, enabled: project.id === null || memory.enabled(project.id) }
        if (!preview.has(id) || !project.id || memory.projects.boundId(path) !== project.id) return row
        return { ...row, counts: libraryCounts(memory, project.id) }
      })
    } else if (method === 'settings' || method === 'configure') {
      if (method === 'configure') {
        check(!readOnly(), 'read_only')
        await configure(input, signal)
      }
      result = { ...settings(input.sessionId), ...(desktop && { localSkillScan: true, localSkillFolder: !!folderPicker() }) }
    } else result = scope(method, input, desktop)
    check(!signal.aborted && allowed('global'), 'unavailable')
    return result
  }
}

export function registerUI(ctx: Host, memory: ProjectMemory, cobot: CoBot, usage?: Usage) {
  ctx.inject(['connection', 'connection.authentication', 'deviceHub'], (host: UIHost) => {
    const dispatch = uiDispatcher(host, memory, cobot, usage)
    const endpoint = 'cobot/'
    for (const method of [
      'pet',
      'mobile',
      'avatars',
      'cobot',
      'settings',
      'configure',
      'models',
      'modelEfforts',
      'scope',
      'library',
      'receipts',
      'skills',
      'mcp',
      'activity',
      'usage',
      'project',
      'bind',
      'restore',
      'retry',
    ]) {
      host.connection.fetch.register({
        path: '/api/' + endpoint + method,
        methods: ['POST'],
        requestBody: 'buffered',
        async fetch(request) {
          const { peer } = host.connection.admit(request)
          const device = peer && host.deviceHub.lookup(peer)
          // The native Desktop renderer has a private owner credential without a device row.
          const interactive = device
            ? ['browser', 'desktop', 'phone'].includes(device.kind)
            : host.get('desktopFrameReceiver') !== undefined
          if (!interactive || peer?.principal.kind !== 'owner') return new Response(null, { status: 403 })
          // Only the private desktop renderer can manage windows or grant
          // mobile access. A paired owner (including Desktop) has a device row.
          if ((method === 'pet' || method === 'mobile') && device) return new Response(null, { status: 403 })
          if (request.headers.get('content-type')?.split(';')[0] !== 'application/json')
            return new Response(null, { status: 415 })
          const envelope = await request.json().catch(() => null)
          if (
            envelope?.type !== 'client-request' ||
            envelope.method !== endpoint + method ||
            typeof envelope.rpcId !== 'string'
          )
            return new Response(null, { status: 400 })
          let result
          try {
            const value = await dispatch(method, envelope.payload, request.signal, !device)
            result = { ok: true, value }
          } catch (error) {
            const cause =
              error && typeof error === 'object' && 'code' in error
                ? String(error.code)
                : error instanceof Error
                  ? error.message
                  : ''
            const code = /^[a-z_]+$/.test(cause) ? cause : 'unavailable'
            result = { ok: false, error: { code, message: code, details: {} } }
          }
          return Response.json(
            { type: 'server-response', rpcId: envelope.rpcId, result },
            { headers: { 'cache-control': 'no-store' } }
          )
        },
      })
    }
  })
}
