import { check, MobileError, type Operation } from './contracts.ts'
import { permissions } from './scopes.ts'
import type { Devices } from './devices.ts'
import { receipt, write, type Service } from './operations.ts'

type Reply = (data: object, cookies?: string[], status?: number) => void
const pending = '__Host-CoBotPending'
const session = '__Host-CoBotSession'
const cookie = (name: string, value = '') =>
  name + '=' + value + '; Path=/; Secure; HttpOnly; SameSite=Strict' + (value ? '' : '; Max-Age=0')

function credential(header: string, name: string) {
  const values = header.split(';').map(s => s.trim()).filter(s => s.startsWith(name + '='))
  check(values.length === 1, 401, 'unauthorized')
  return values[0].slice(name.length + 1)
}

export async function dispatch(
  service: Service, devices: Devices, op: Operation, cookies: string, csrf: string,
  signal: AbortSignal, checkEntry: () => void, reply: Reply, now: () => number,
  identify?: (deviceId: string) => void,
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
    identify?.(pair.device.id)
    const allowed = permissions(pair.device)
    const capabilities = ['view', 'result', 'logout']
    if (pair.device.shareSessions) {
      capabilities.push('sessions', 'session')
      if (allowed.sendSession) capabilities.push('sendSession')
    }
    if (allowed.sendCoBot) capabilities.push('send')
    if (allowed.crew) {
      capabilities.push('room')
      if (allowed.sendCoBot) capabilities.push('sendRoom', 'createBot', 'createGroup')
    }
    if (allowed.cancelReply) capabilities.push('cancelReply')
    if (allowed.cancelTask) capabilities.push('cancelTask')
    return reply({ role, expiresAt, idleMinutes, csrf: pair.csrf, capabilities },
      [cookie(pending), cookie(session, pair.session)])
  }

  const device = devices.authenticate(credential(cookies, session), csrf)
  identify?.(device.id)
  if (op.action !== 'logout') device.requests.take(now(), 12, 1000)
  const writing = 'requestId' in op && op.action !== 'result'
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
      return reply(receipt(device, op.requestId))
    }
    case 'room':
    case 'sessions':
    case 'session': {
      const data = await service.readSession(op, guard, active, device)
      guard()
      return reply(data)
    }
    case 'view': {
      device.views.take(now(), 4, 1000)
      check(!device.viewing, 429, 'rate_limit')
      if (op.active) device.lastActive = now()
      device.viewing = true
      try {
        const data = await service.view(op, guard, active, device)
        guard()
        // Bridge gaps between foreground polls without extending the device's idle grant.
        device.pollUntil = now() + 5000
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
