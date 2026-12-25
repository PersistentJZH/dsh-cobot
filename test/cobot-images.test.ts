import { strict as assert } from 'node:assert'
import { test } from 'node:test'
import { crewReply } from '../src/cobot-crew-chat.ts'
import { CrewStore } from '../src/cobot-crew-store.ts'
import { admitImages, readImages, type ImageBlock } from '../src/cobot-images.ts'
import type { Host, Message } from '../src/host.ts'
import { hostModel, type Request } from '../src/model.ts'
import { State } from '../src/state.ts'
import { tempDirectory } from './temp-directory.ts'

const signal = new AbortController().signal
const route = { provider: 'local', model: 'vision' }
const url = 'data:image/png;base64,YWJj'
const image: ImageBlock = { type: 'image', attachment: {
  attachmentId: 'stored', mediaType: 'image/webp', bytes: 2, width: 1, height: 1,
} }
const host = (services: Record<string, unknown>) => ({ get: name => services[name] }) as Host

test('only encoded uploads reach DSH image admission and every recipient must support images', async () => {
  let writes = 0
  const ctx = host({
    llm: { resolveModelInfo: (_: string, model: string) => ({ inputModalities: model === 'vision' ? ['image'] : ['text'] }) },
    attachments: {
      async admitPromptContent(parts: unknown[]) {
        assert.deepEqual(parts, [{ type: 'image', mediaType: 'image/png', data: 'YWJj' }])
        writes++
        return [image]
      },
      async readImage(ref: unknown) {
        assert.deepEqual(ref, image.attachment)
        return { data: Buffer.from('ok') }
      },
    },
  })
  for (const invalid of [url, [image], ['data:text/html;base64,YWJj'], ['file:///tmp/example.png']])
    await assert.rejects(admitImages(ctx, invalid, signal), /image_invalid/)
  await assert.rejects(admitImages(ctx, Array(5).fill(url), signal), /image_limit/)
  await assert.rejects(admitImages(ctx, [url + 'AAAA'.repeat(3000000)], signal), /image_limit/)
  await assert.rejects(admitImages(host({}), [url], signal), /image_unavailable/)
  await assert.rejects(admitImages(ctx, [url], signal, [route, { ...route, model: 'text' }]), /model_image_unsupported/)
  assert.equal(writes, 0)
  assert.deepEqual(await admitImages(ctx, [url], signal, [route]), [image])
  assert.equal(writes, 1)
  assert.deepEqual(await readImages(ctx, [image], signal), ['data:image/webp;base64,b2s='])
})

test('DSH receives a separate image block and a text-only route never dispatches a partial message', async () => {
  let modalities = ['image', 'text']
  const sent: Message[][] = []
  const model = hostModel(host({ llm: {
    prepareCall: () => ({ inputModalities: modalities,
      async *stream({ messages }: { messages: Message[] }) {
        sent.push(messages)
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }),
  } }), {
    createUserMessage: data => ({ ...data }),
    createAssistantMessage: () => assert.fail('unexpected tool call'),
    createDeveloperMessage: () => assert.fail('unexpected instruction'),
    createToolResultMessage: () => assert.fail('unexpected tool result'),
    BlockAssembler: class { push() {} blocks() { return [{ type: 'text', text: 'reply' }] } },
  })
  const request: Request = { route, kind: 'chat', input: { owner: 'read' }, images: [image], signal, system: '', check() {} }
  await model(request)
  assert.deepEqual(sent[0][0].content, [{ type: 'text', text: '{"owner":"read"}' }, image])
  modalities = ['text']
  await assert.rejects(model(request), /model_image_unsupported/)
  assert.equal(sent.length, 1)
})

test('image-only posts keep per-message handles behind room checks and deletion removes them', t => {
  const state = new State(tempDirectory('cobot-images-'))
  t.after(() => state.close())
  const store = new CrewStore(state)
  const a = store.saveBot({ name: 'Lin' }).id
  const b = store.saveBot({ name: 'Dev' }).id
  assert.throws(() => store.append(a, 'user', ''), /invalid_input/)
  const post = store.append(a, 'user', '', undefined, undefined, [image])
  assert.equal(post.imageCount, 1)
  assert.deepEqual(store.messages(a, 20), [post])
  assert.ok(!JSON.stringify(store.recent()).includes('attachmentId'))
  assert.deepEqual(store.images(a, post.id), [image])
  assert.throws(() => store.images(b, post.id), /image_unavailable/)
  store.removeMessage(a, post.id)
  assert.throws(() => store.images(a, post.id), /image_unavailable/)
  assert.equal(state.db.prepare('SELECT 1 FROM cobot_crew_images').get(), undefined)
})

test('only directly addressed members receive the current image, never a consultation or future history', async t => {
  const state = new State(tempDirectory('cobot-group-images-'))
  t.after(() => state.close())
  const store = new CrewStore(state)
  const a = store.saveBot({ name: 'Lin' })
  const b = store.saveBot({ name: 'Dev' })
  const group = store.saveGroup({ name: 'Launch', members: [a.id, b.id] })
  const calls: Request[] = []
  async function send(text: string, images?: ImageBlock[]) {
    const request = store.append(group.id, 'user', text, undefined, undefined, images)
    return crewReply(store, {
      room: group.id, members: [a, b].map(b => ({ ...b, model: route })), group, targets: [], signal,
      check() {}, draft() {}, taskStatus: () => undefined,
      async model(request) {
        if (!(request.input as any).self) {
          assert.equal(request.images, undefined)
          assert.equal((request.input as any).imageCount, images?.length)
          return { text: '{"speakers":["Lin"]}' }
        }
        calls.push(request)
        if (calls.length === 1) await request.tools!.ask_member.run({ name: b.name, question: 'Check the date' })
        return { text: 'Done' }
      },
    }, { ...request, images })
  }
  await send('Check this image', [image])
  await send('Thanks')
  assert.deepEqual(calls.map(c => c.images), [[image], undefined, undefined])
  assert.ok(!JSON.stringify(calls.map(c => c.input)).includes('attachmentId'))
})
