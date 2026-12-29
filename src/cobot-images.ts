import { check } from './cobot-ledger.ts'
import type { Host, Message } from './host.ts'
import type { ModelRoute } from './model.ts'
import { modelErrorCode } from './model-errors.ts'

export type ImageBlock = {
  type: 'image'
  attachment: { attachmentId: string; mediaType: string; bytes: number; width: number; height: number }
}
export type ImageUpload = { type: 'image'; mediaType: string; data: string }

export function messageImages(message: Message) {
  return message.content?.filter((part): part is ImageBlock => part.type === 'image' && 'attachment' in part) ?? []
}

export async function supportsImages(ctx: Host, { provider, model }: ModelRoute, signal: AbortSignal) {
  signal.throwIfAborted()
  try {
    const info = await ctx.get('llm')?.resolveModelInfo?.(provider, model, signal)
    return !info?.inputModalities || info.inputModalities.includes('image')
  } catch (error) { throw Error(modelErrorCode(error)) }
}

// Wire callers may only supply uploads. The session controller admits these
// itself, while crew messages must be admitted before going into the store.
export function imageUploads(images: unknown): ImageUpload[] {
  if (images === undefined) return []
  check(Array.isArray(images), 'image_invalid')
  check(images.length <= 4, 'image_limit')
  let bytes = 0
  return images.map(url => {
    check(typeof url === 'string', 'image_invalid')
    const match = /^data:(image\/(?:png|jpeg|webp|gif));base64,/.exec(url)
    check(match && url.length > match[0].length, 'image_invalid')
    const data = url.slice(match[0].length)
    bytes += Buffer.byteLength(data, 'base64')
    check(bytes <= 8 * 1024 * 1024, 'image_limit')
    return { type: 'image', mediaType: match[1], data }
  })
}

export function imageErrorCode(reason: unknown) {
  switch (reason) {
    case 'MODEL_DOES_NOT_SUPPORT_IMAGES': return 'model_image_unsupported'
    case 'IMAGE_TOO_LARGE': case 'IMAGES_TOO_LARGE': case 'IMAGE_TOO_MANY_PIXELS':
    case 'IMAGE_DIMENSION_TOO_LARGE': case 'TOO_MANY_IMAGES': return 'image_limit'
    case 'INVALID_IMAGE_BASE64': case 'UNSUPPORTED_IMAGE_TYPE': case 'INVALID_IMAGE':
    case 'IMAGE_TYPE_MISMATCH': return 'image_invalid'
    default: return 'image_unavailable'
  }
}

export async function admitImages(ctx: Host, images: unknown, signal: AbortSignal,
  routes: ModelRoute[] = []): Promise<ImageBlock[]> {
  const parts = imageUploads(images)
  if (!parts.length) return []
  const attachments = ctx.get('attachments')
  check(attachments?.admitPromptContent, 'image_unavailable')
  for (const route of routes) check(await supportsImages(ctx, route, signal), 'model_image_unsupported')
  signal.throwIfAborted()
  try {
    const blocks = await attachments.admitPromptContent(parts)
    signal.throwIfAborted()
    return blocks
  } catch (error: any) {
    signal.throwIfAborted()
    throw Error(imageErrorCode(error?.code))
  }
}

// Resolve only references belonging to the requested message, on demand.
export async function readImages(ctx: Host, images: ImageBlock[], signal: AbortSignal): Promise<string[]> {
  const attachments = ctx.get('attachments')
  try {
    return await Promise.all(images.map(async ({ attachment }) => {
      const { data } = await attachments.readImage(attachment, signal)
      return 'data:' + attachment.mediaType + ';base64,' + Buffer.from(data).toString('base64')
    }))
  } catch {
    signal.throwIfAborted()
    throw Error('image_unavailable')
  }
}
