import type { SqliteDatabase } from './index'
import { MEDIA_CHUNK_SIZE, MEDIA_FILE_LIMIT, isMediaType, type MediaType } from '../src/services/waypointMediaContract'
import { WAYPOINT_ASSET_ID } from '../src/services/waypointMedia'

export class MediaError extends Error {
  constructor(public readonly status: number, message: string) { super(message) }
}

export interface WaypointMediaStore {
  start(owner: number, size: number, type: MediaType): Promise<string>
  append(owner: number, id: string, offset: number, request: Request): Promise<void>
  complete(owner: number, id: string): Promise<string>
  abandon(owner: number, id: string): Promise<void>
  ticket(assetId: string, sessionId: number): string
  ticketSession(assetId: string, ticket: string): number | null
  read(assetId: string, request: Request): Response
}

function json(data: unknown, status: number): Response {
  return Response.json(data, { status, headers: { 'Cache-Control': 'private, no-store' } })
}

export async function boundedBody(request: Request, limit: number): Promise<Uint8Array<ArrayBuffer>> {
  if (Number(request.headers.get('Content-Length')) > limit) throw new MediaError(413, '请求体超过上限')
  const reader = request.body?.getReader()
  if (!reader) throw new MediaError(400, '缺少请求体')
  const bytes = new Uint8Array(limit)
  let length = 0
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      if (length + value.byteLength > limit) {
        void reader.cancel().catch(() => {})
        throw new MediaError(413, '请求体超过上限')
      }
      bytes.set(value, length)
      length += value.byteLength
    }
  } finally { reader.releaseLock() }
  return bytes.subarray(0, length)
}

export async function handleWaypointMedia(
  request: Request, store: WaypointMediaStore | undefined, db: SqliteDatabase,
  user: { id: number; sessionId: number | null; canWrite: boolean } | null,
): Promise<Response> {
  const url = new URL(request.url)
  const [, , , collection, id, action, ...extra] = url.pathname.split('/')
  const directRead = collection === 'assets' && !action && (request.method === 'GET' || request.method === 'HEAD')
  try {
    if (!user && !(directRead && url.searchParams.has('ticket'))) {
      return json({ error: '未登录', code: 'AUTH_REQUIRED' }, 401)
    }
    if (extra.length || (id && !WAYPOINT_ASSET_ID.test(id))) throw new MediaError(404, '未找到媒体接口')
    if (!store) throw new MediaError(503, '媒体存储尚未启用')
    if (collection === 'assets' && id) {
      if (directRead) {
        if (!user) {
          const session = store.ticketSession(id, url.searchParams.get('ticket') ?? '')
          if (session === null) throw new MediaError(401, '媒体授权已失效，请重新打开')
          // A playback grant is asset-specific, read-only, and stops working on logout/reset.
          const result = await db.prepare(`SELECT 1 FROM auth_sessions s
            JOIN login_users u ON u.id = s.user_id AND u.enabled = 1
            JOIN auth_session_credentials p ON p.session_id = s.id
            JOIN login_credentials c ON c.user_id = u.id AND c.version = p.credential_version
            WHERE s.id = ? AND s.revoked_at IS NULL AND s.expires_at > ? AND c.must_change_password = 0`)
            .bind(session, new Date().toISOString()).all()
          if (!result.results?.length) throw new MediaError(401, '登录会话已失效')
        }
        return store.read(id, request)
      }
      if (action === 'access' && request.method === 'POST' && user?.sessionId != null) {
        return json({ ticket: store.ticket(id, user.sessionId) }, 200)
      }
    }
    if (collection === 'uploads' && user) {
      if (!user.canWrite) return json({ error: '需要维护员权限', code: 'FORBIDDEN' }, 403)
      if (!id && request.method === 'POST') {
        const bytes = await boundedBody(request, 1024)
        let payload
        try { payload = JSON.parse(new TextDecoder().decode(bytes)) } catch { throw new MediaError(400, '上传参数无效') }
        if (!payload || !Number.isSafeInteger(payload.size) || payload.size <= 0) throw new MediaError(400, '媒体大小无效')
        if (payload.size > MEDIA_FILE_LIMIT) throw new MediaError(413, '媒体不能超过 50 MiB')
        if (!isMediaType(payload.type)) throw new MediaError(415, '不支持的媒体类型')
        const uploadId = await store.start(user.id, payload.size, payload.type)
        return json({ uploadId, chunkSize: MEDIA_CHUNK_SIZE }, 201)
      }
      if (id && request.method === 'PUT' && action && /^(0|[1-9]\d{0,8})$/.test(action)) {
        await store.append(user.id, id, Number(action), request)
        return new Response(null, { status: 204 })
      }
      if (id && request.method === 'POST' && action === 'complete') {
        return json({ assetId: await store.complete(user.id, id) }, 201)
      }
      if (id && request.method === 'DELETE' && !action) {
        await store.abandon(user.id, id)
        return new Response(null, { status: 204 })
      }
    }
    throw new MediaError(404, '未找到媒体接口')
  } catch (error) {
    if (error instanceof MediaError) return json({ error: error.message }, error.status)
    if ((error as NodeJS.ErrnoException)?.code === 'ENOSPC') return json({ error: '媒体存储空间不足' }, 507)
    return json({ error: '媒体传输失败，请重试' }, 500)
  }
}
