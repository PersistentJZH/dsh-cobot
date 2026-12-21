import type { Bond } from '../bond.ts'
import type { ProjectMemory } from '../service.ts'
import { check, type Binding, type Outcome, type Write } from './contracts.ts'
import { Projection } from './projection.ts'

export class MobileService {
  private readonly api: Bond['mobile']
  private readonly current: () => boolean
  private readonly projections = new WeakMap<object, Projection>()

  constructor(bond: Bond, memory: ProjectMemory) {
    this.api = bond.mobile
    this.current = () => memory.bond === bond && !memory.stop.signal.aborted
  }

  binding(): Binding | undefined {
    try {
      if (this.current()) return this.api.binding()
    } catch {
      // A missing policy, unreadable privacy ledger or unmounted agent
      // cannot establish continuity with a previously approved binding.
    }
  }

  async view(input: { cursor?: string; wait?: boolean }, guard: () => void, signal: AbortSignal, device: object) {
    signal.throwIfAborted()
    guard()
    const projection = this.projections.get(device) ?? new Projection()
    this.projections.set(device, projection)
    const previous = projection.previous(input.cursor)
    if (previous && input.wait) {
      await this.api.wait(previous.revision, previous.seq, signal)
      signal.throwIfAborted()
      guard()
    }
    return projection.update(input.cursor, this.api.frame(), () => this.api.snapshot())
  }

  async write(input: Write, guard: () => void, signal: AbortSignal, device: object): Promise<{ status: Outcome }> {
    const commit = () => {
      signal.throwIfAborted()
      guard()
    }
    commit()
    switch (input.action) {
      case 'send': {
        const { accepted } = await this.api.send(input.text, commit, signal)
        return { status: accepted === true ? 'accepted' : accepted === false ? 'rejected' : 'uncertain' }
      }
      case 'cancelReply': {
        const owner = this.projections.get(device)?.target(input.replyId)
        check(owner !== undefined, 409, 'conflict')
        return { status: this.api.cancelReply(owner, commit) }
      }
      case 'cancelTask': {
        const id = this.projections.get(device)?.task(input.taskId)
        check(id, 409, 'conflict')
        return { status: await this.api.cancelTask(id, commit) }
      }
    }
  }
}
