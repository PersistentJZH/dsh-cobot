import { check, MobileError, type Write } from './contracts.ts'
import { digest, type Device, type Receipt } from './devices.ts'
import { checkWrite } from './scopes.ts'
import type { MobileService } from './service.ts'

export type Service = Pick<MobileService, 'binding' | 'view' | 'readSession' | 'write'> & Partial<Pick<MobileService, 'choices'>>

// A transport-level success may still carry a negative or unknown receipt.
export function operationCode(action: string, result: object) {
  if (['send', 'sendSession', 'cancelTask', 'cancelReply'].includes(action) && 'status' in result &&
    (result.status === 'rejected' || result.status === 'uncertain' || result.status === 'pending')) return result.status
  return 'ok'
}

export function receipt(device: Device, requestId: string) {
  const record = device.receipts.get(requestId)
  check(record, 409, 'conflict')
  return { status: record.status }
}

export async function write(device: Device, op: Write, service: Service, guard: () => void, signal: AbortSignal, now: number) {
  checkWrite(device, op.action)
  // parse() has fixed the key order and normalized text. Never store the text itself.
  const hash = digest(JSON.stringify(op))
  const prior = device.receipts.get(op.requestId)
  if (prior) {
    check(prior.digest === hash, 409, 'conflict')
    if (prior.error) throw new MobileError(prior.error.status, prior.error.code)
    return { status: prior.status }
  }
  check(!device.writing && device.receipts.size < 512, 429, 'rate_limit')
  if (op.action === 'send' || op.action === 'sendSession') device.sends.take(now, 6, 60_000)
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
