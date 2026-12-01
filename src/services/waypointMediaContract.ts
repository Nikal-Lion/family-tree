export const MEDIA_FILE_LIMIT = 50 * 1024 * 1024
export const MEDIA_CHUNK_SIZE = 2 * 1024 * 1024
export const MEDIA_TYPES = {
  'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
} as const
export type MediaType = keyof typeof MEDIA_TYPES

export function isMediaType(value: unknown): value is MediaType {
  return typeof value === 'string' && Object.hasOwn(MEDIA_TYPES, value)
}
