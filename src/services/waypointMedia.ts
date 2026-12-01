import type { WaypointMedia } from '../types/member'

export const MAX_TRACK_POINTS = 100_000
export const MAX_WAYPOINTS = 500
export const MAX_MEDIA_PER_WAYPOINT = 16
export const MAX_MEDIA_PER_TRACK = 512
export const WAYPOINT_ASSET_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

export function validMediaName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 255 && value === value.trim()
    && value !== '.' && value !== '..' && !/[\/\\<>:"|?*\u0000-\u001f\u007f]/.test(value)
}

export function httpsMediaUrl(value: unknown): URL | null {
  if (typeof value !== 'string' || value.length > 2048 || !/^https:\/\/[^/\\]/i.test(value)
    || /[\\<>"\s\u0000-\u001f\u007f]/.test(value)) return null
  try {
    const url = new URL(value)
    return url.hostname && !url.username && !url.password ? url : null
  } catch {
    return null
  }
}

function mediaKind(name: string): WaypointMedia['kind'] | undefined {
  if (/\.(?:jpe?g|png|gif|webp|heic|heif|avif)$/i.test(name)) return 'photo'
  if (/\.(?:mp4|mov|m4v|webm|3gp)$/i.test(name)) return 'video'
  return undefined
}

export function gpxMediaReference(raw: string, hint?: WaypointMedia['kind']): WaypointMedia | null {
  const ref = raw.trim()
  if (!ref || ref.length > 2048 || /[<>"\u0000-\u001f\u007f]/.test(ref)) return null
  const url = httpsMediaUrl(ref)
  let path: string
  if (url) {
    path = url.pathname
  } else {
    // Never resolve device paths against this origin. Only their basename is retained for matching.
    if (/^[\/\\]{2}/.test(ref)) return null
    if (/^(?:file:\/\/(?:localhost)?\/|content:\/\/[^/]+\/)/i.test(ref)) {
      try {
        // Android document providers often encode the entire relative path in the document ID.
        path = decodeURIComponent(new URL(ref).pathname)
      } catch { return null }
    } else {
      if (/^[a-z][a-z\d+.-]*:/i.test(ref) && !/^[a-z]:[\/\\]/i.test(ref)) return null
      path = ref
    }
  }
  let name = path.split(/[\\/]/).at(-1) || ''
  try { name = decodeURIComponent(name) } catch { /* A local filename can contain literal %. */ }
  if (!validMediaName(name)) return null
  const inferred = mediaKind(name)
  // An explicit GPX tag/MIME can describe a media CDN URL without a filename suffix.
  const kind = inferred ?? (url && !name.includes('.') ? hint : undefined)
  if (!kind || (inferred && hint && inferred !== hint)) return null
  return { kind, name, ...(url ? { url: url.href } : {}) }
}
