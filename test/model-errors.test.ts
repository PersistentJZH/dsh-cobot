import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import type { Host } from '../src/host.ts'
import { hostModel, type Request, type Sdk } from '../src/model.ts'
import { modelErrorCode, modelErrorCodes } from '../src/model-errors.ts'

const request: Request = {
  kind: 'extract', route: { provider: 'provider-a', model: 'small' }, input: {}, system: '',
  signal: new AbortController().signal, check() {},
}
const sdk: Sdk = {
  createUserMessage: input => ({ ...input }),
  createAssistantMessage: input => ({ ...input }),
  createDeveloperMessage: input => ({ ...input }),
  createToolResultMessage: input => ({ ...input }),
  BlockAssembler: class {
    push() {}
    blocks() { return [{ type: 'text', text: '{"summary":"partial"}' }] }
  },
}
const model = (llm: object, adapter = sdk) => hostModel({ get: () => llm } as unknown as Host, adapter)
const stream = (kind: string, failure?: unknown) => ({
  async *stream() { yield { type: 'finish', reason: { kind, failure } } },
})

test('terminal failures reject partial output for every memory operation without exposing provider details', async () => {
  const adapter = stream('error', { code: 'ADAPTER_ERROR', message: 'Provider is not configured: private-account' })
  for (const kind of ['extract', 'organize', 'clean'] as const) {
    await assert.rejects(model(adapter)({ ...request, kind }), (error: Error) => {
      assert.equal(error.message, 'model_not_configured')
      assert.doesNotMatch(error.stack!, /private-account|ADAPTER_ERROR/)
      assert.equal(error.cause, undefined)
      return true
    })
  }
  for (const kind of ['max-tokens', 'length'])
    await assert.rejects(model(stream(kind))(request), { message: 'model_output_limit' })
  for (const kind of ['tool-calls', 'aborted', 'unrecognized'])
    await assert.rejects(model(stream(kind))(request), { message: 'incomplete_response' })
  await assert.rejects(model({ async *stream() {} })(request), { message: 'incomplete_response' })
  await assert.rejects(model(stream('failure', { code: 'RATE_LIMIT' }))(request), { message: 'model_rate_limit' })
  assert.deepEqual(await model(stream('stop'))(request), { summary: 'partial' })
})

test('model dispatch, iterator and preparation errors have a bounded public vocabulary', async () => {
  await assert.rejects(model({
    prepareCall() { throw Object.assign(Error('private'), { failure: { code: 'AUTH', status: 403 } }) },
  })(request), { message: 'model_forbidden' })
  await assert.rejects(model({
    async prepareCall() { return { stream() { throw Object.assign(Error('private'), { code: 'NO_ADAPTER' }) } } },
  })(request), { message: 'model_not_configured' })
  await assert.rejects(model({
    async *stream() { throw Object.assign(Error('model_cancelled'), { code: 'PRIVATE_SECRET' }) },
  })(request), { message: 'model_error' })
  for (const [cause, expected] of [
    [{ code: 'MISSING_CREDENTIAL' }, 'model_not_configured'],
    [{ code: 'UNKNOWN_MODEL' }, 'model_unavailable'],
    [{ code: 'INVALID_CREDENTIAL' }, 'model_auth'],
    [{ status: 401 }, 'model_auth'],
    [{ code: 'ACCOUNT_QUOTA', status: 429 }, 'model_quota'],
    [{ code: 'PI_AI_ERROR', message: 'You have no credits remaining. Add credits to continue using the API at private' }, 'model_quota'],
    [{ status: 429, message: 'You have no credits remaining.' }, 'model_quota'],
    [{ code: 'PI_AI_ERROR', message: 'Check your remaining credits.' }, 'model_error'],
    [{ status: 429 }, 'model_rate_limit'],
    [{ code: 'TRANSPORT' }, 'model_network'],
    [{ code: 'TIMEOUT' }, 'model_timeout'],
    [{ status: 503 }, 'model_server'],
    [{ code: 'CONTEXT_WINDOW_EXCEEDED', status: 400 }, 'model_input_limit'],
    [{ code: 'CONTENT_REFUSED' }, 'model_rejected'],
    [{ code: 'STREAM_CLOSED' }, 'incomplete_response'],
    [{ code: 'PRIVATE', message: 'upstream sent a token' }, 'model_error'],
    [{ get message() { throw Error('private') } }, 'model_error'],
  ] as const) {
    assert.equal(modelErrorCode(cause), expected)
    assert.ok(modelErrorCodes.has(expected))
  }
})

test('caller cancellation, model switching, access checks and local tools retain their own errors', async () => {
  await assert.rejects(model(stream('stop'))({ ...request, signal: AbortSignal.abort() }), { message: 'model_cancelled' })
  const controller = new AbortController()
  await assert.rejects(model({ async *stream() { controller.abort(); throw Error('private') } })({
    ...request, signal: controller.signal,
  }), { message: 'model_cancelled' })
  await assert.rejects(model({ prepareCall: () => ({ config: { ...request.route, model: 'b' } }) })(request),
    { message: 'model_changed' })
  await assert.rejects(model(stream('stop'))({ ...request, check() { throw Error('access_changed') } }),
    { message: 'access_changed' })
  const adapter = { ...sdk, BlockAssembler: class {
    push() {}
    blocks() { return [{ type: 'tool-call', name: 'check', arguments: '{}' }] }
  } }
  await assert.rejects(model(stream('tool-calls'), adapter)({
    ...request, tools: { check: { description: '', fields: [], run() { throw Error('source_changed') } } },
  }), { message: 'source_changed' })
})
