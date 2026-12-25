export interface AvatarVariant {
  idle: string
  states: Record<string, string>
  actions: Record<string, string>
}
export interface Avatar {
  id: string
  name: { zh: string; en: string }
  author: string
  license: string
  preview: string
  portrait: AvatarVariant
  pet: AvatarVariant
  animated: boolean
}
export const states: readonly string[]
export const actions: readonly string[]
export const MAX_ZIP: number
export function parseAvatar(files: Map<string, Buffer>): Avatar
export function readAvatar(dir: string): Avatar
export function readAvatarFiles(dir: string, options?: { bundled?: boolean }): Map<string, Buffer>
export function readLocalFile(path: string, limit: number): Buffer
export function checkAnimation(bytes: Buffer): void
export function unzipAvatar(buffer: Buffer): Map<string, Buffer>
export function zipAvatar(files: Map<string, Buffer>): Buffer
