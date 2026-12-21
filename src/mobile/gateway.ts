import { check, MobileError, type Operation, type Write } from './contracts.ts'
import { digest, type Device, type Devices, type Receipt } from './devices.ts'
import type { MobileService } from './service.ts'

export type Service = Pick<MobileService, 'binding' | 'view' | 'write'>
type Reply = (data: object, cookies?: string[], status?: number) => void
const pending = '__Host-BondPending'
const session = '__Host-BondSession'
const cookie = (name: string, value = '') =>
  name + '=' + value + '; Path=/; Secure; HttpOnly; SameSite=Strict' + (value ? '' : '; Max-Age=0')

function credential(header: string, name: string) {
  const values = header.split(';').map(s => s.trim()).filter(s => s.startsWith(name + '='))
  check(values.length === 1, 401, 'unauthorized')
  return values[0].slice(name.length + 1)
}

async function write(device: Device, op: Write, service: Service, guard: () => void, signal: AbortSignal, now: number) {
  // parse() has fixed the key order and normalized text. Never store the text itself.
  const hash = digest(JSON.stringify(op))
  const prior = device.receipts.get(op.requestId)
  if (prior) {
    check(prior.digest === hash, 409, 'conflict')
    if (prior.error) throw new MobileError(prior.error.status, prior.error.code)
    return { status: prior.status }
  }
  check(!device.writing && device.receipts.size < 512, 429, 'rate_limit')
  if (op.action === 'send') device.sends.take(now, 6, 60_000)
  device.lastActive = now
  device.writing = true
  const record: Receipt = { digest: hash, status: 'pending' }
  device.receipts.set(op.requestId, record)
  try {
    record.status = (await service.write(op, guard, signal, device)).status
  } catch (error) {
    // Only a definite rejection can be reported as such. A transport error
    // may have happened after DSH accepted the operation.
    if (error instanceof MobileError && error.status < 500) {
      record.status = 'rejected'
      record.error = { status: error.status, code: error.code }
      throw error
    }
    record.status = 'uncertain'
  } finally {
    device.writing = false
  }
  return { status: record.status }
}

export async function dispatch(
  service: Service, devices: Devices, op: Operation, cookies: string, csrf: string,
  signal: AbortSignal, checkEntry: () => void, reply: Reply, now: () => number,
) {
  const binding = () => service.binding()
  checkEntry()
  if (op.action === 'pair/start') {
    const pair = devices.start(op.invite, binding)
    return reply(pair.body, [cookie(pending, pair.cookie) + '; Max-Age=60'])
  }
  if (op.action === 'pair/finish') {
    const pair = devices.finish(credential(cookies, pending), op.claim, binding)
    if (!pair) return reply({ retryAfter: 2 }, [], 202)
    const { role, expiresAt, idleMinutes } = pair.device
    const capabilities = ['view', 'result', 'logout']
    if (role === 'control') capabilities.push('send', 'cancelReply', 'cancelTask')
    return reply({ role, expiresAt, idleMinutes, csrf: pair.csrf, capabilities },
      [cookie(pending), cookie(session, pair.session)])
  }

  const device = devices.authenticate(credential(cookies, session), csrf)
  const writing = op.action === 'send' || op.action === 'cancelReply' || op.action === 'cancelTask'
  const guard = () => {
    checkEntry()
    devices.guard(device, binding(), writing)
  }
  guard()
  const active = AbortSignal.any([signal, device.stop.signal])
  const { action } = op
  switch (action) {
    case 'logout':
      devices.revoke(device.id)
      return reply({}, [cookie(session)])
    case 'result': {
      const record = device.receipts.get(op.requestId)
      check(record, 409, 'conflict')
      return reply({ status: record.status })
    }
    case 'view': {
      device.views.take(now(), 4, 1000)
      check(!device.viewing, 429, 'rate_limit')
      if (op.active) device.lastActive = now()
      device.viewing = true
      try {
        const data = await service.view(op, guard, active, device)
        guard()
        return reply({ ...data, role: device.role, expiresAt: device.expiresAt })
      } catch (error) {
        // A revoked long poll can also wake with an AbortError from DSH.
        if (device.stop.signal.aborted) throw new MobileError(401, 'unauthorized')
        throw error
      } finally {
        device.viewing = false
      }
    }
    default: {
      const data = await write(device, op, service, guard, active, now())
      guard()
      return reply(data)
    }
  }
}
