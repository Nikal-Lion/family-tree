import type { LoginUser, LoginUserRole } from '../types/auth'
import type { FamilyBrowseData, FamilyData } from '../types/member'
import { normalizeFamilyData } from './importExport'
import { FAMILY_BROWSE_CONTRACT_VERSION, normalizeFamilyBrowseData } from './familyBrowseData'
import { WAYPOINT_ASSET_ID } from './waypointMedia'
import { MEDIA_CHUNK_SIZE, MEDIA_FILE_LIMIT, MEDIA_TYPES, isMediaType } from './waypointMediaContract'

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL?.trim()

let sessionToken: string | null = null
let familyRevision: number | null = null
let sessionGeneration = 0

export interface D1SelfCheckResult {
  ok: boolean
  status: 'ok' | 'warning' | 'error'
  checkedAt: string
  tokenConfigured: boolean
  httpStatus: number | null
  message: string
  memberCount: number
  trackCount: number
  eventCount: number
  schemaVersion: number | null
}

interface ApiErrorPayload {
  error?: string
  code?: string
}

export class ApiError extends Error {
  constructor(message: string, public readonly status: number, public readonly code?: string) {
    super(message)
    this.name = 'ApiError'
  }
}

function resolveApiUrl(pathname: string): string {
  const base = API_BASE_URL || new URL(import.meta.env.BASE_URL, location.origin).toString()
  return new URL(pathname.replace(/^\//, ''), base.endsWith('/') ? base : `${base}/`).toString()
}

export async function loadMapTile(layer: 'vec' | 'cva', z: number, x: number, y: number, signal: AbortSignal): Promise<Blob> {
  const response = await fetch(resolveApiUrl(`/api/map/tiles/${layer}/${z}/${x}/${y}`), {
    headers: buildHeaders(), referrerPolicy: 'strict-origin', signal,
  })
  if (!response.ok) throw await parseApiError(response)
  return response.blob()
}

export async function uploadWaypointMedia(file: File, signal?: AbortSignal): Promise<string> {
  if (!file.size || file.size > MEDIA_FILE_LIMIT) throw new Error('媒体不能为空且不能超过 50 MiB')
  const suffix = file.name.split('.').pop()?.toLowerCase().replace(/^jpeg$/, 'jpg')
  const type = file.type || Object.entries(MEDIA_TYPES).find(([, ext]) => ext === suffix)?.[0]
  if (!isMediaType(type)) throw new Error('不支持的媒体类型')
  const generation = sessionGeneration
  const headers = buildHeaders()
  const binaryHeaders = new Headers(headers)
  binaryHeaders.set('Content-Type', 'application/octet-stream')
  const endpoint = resolveApiUrl('/api/waypoint-media/uploads')
  const checkSession = () => {
    signal?.throwIfAborted()
    if (generation !== sessionGeneration) throw new Error('登录会话已变更，请重试')
  }
  checkSession()
  const init = await parseJsonResponse<{ uploadId: string; chunkSize: number }>(await fetch(endpoint, {
    method: 'POST', headers, signal, body: JSON.stringify({ size: file.size, type }),
  }))
  if (typeof init.uploadId !== 'string' || !WAYPOINT_ASSET_ID.test(init.uploadId)) throw new Error('服务端上传编号无效')
  const upload = `${endpoint}/${init.uploadId}`
  try {
    if (init.chunkSize !== MEDIA_CHUNK_SIZE) throw new Error('服务端媒体分片大小不兼容')
    for (let offset = 0; offset < file.size; offset += init.chunkSize) {
      checkSession()
      const response = await fetch(`${upload}/${offset}`, {
        method: 'PUT', headers: binaryHeaders, signal, body: file.slice(offset, offset + init.chunkSize),
      })
      if (!response.ok) throw await parseApiError(response)
    }
    checkSession()
    const result = await parseJsonResponse<{ assetId: string }>(await fetch(`${upload}/complete`, { method: 'POST', headers, signal }))
    checkSession()
    if (typeof result.assetId !== 'string' || !WAYPOINT_ASSET_ID.test(result.assetId)) throw new Error('服务端媒体编号无效')
    return result.assetId
  } catch (error) {
    // Cancel with the initiating credentials, not the next signed-in user's credentials or the aborted signal.
    void fetch(upload, { method: 'DELETE', headers, signal: AbortSignal.timeout(4000) }).catch(() => {})
    throw error
  }
}

export async function getWaypointMediaSource(assetId: string, signal: AbortSignal): Promise<string> {
  if (!WAYPOINT_ASSET_ID.test(assetId)) throw new Error('媒体编号无效')
  const generation = sessionGeneration
  const url = new URL(resolveApiUrl(`/api/waypoint-media/assets/${assetId}`))
  const { ticket } = await parseJsonResponse<{ ticket: string }>(await fetch(`${url}/access`, {
    method: 'POST', headers: buildHeaders(), cache: 'no-store', signal,
  }))
  signal.throwIfAborted()
  if (generation !== sessionGeneration) throw new Error('登录会话已变更，请重试')
  if (typeof ticket !== 'string' || !/^\d{1,16}\.\d{13}\.[\w-]{43}$/.test(ticket)) throw new Error('媒体授权无效')
  url.searchParams.set('ticket', ticket)
  return url.href
}

function buildHeaders(options?: { includeAuth?: boolean; extra?: HeadersInit }): Headers {
  const headers = new Headers(options?.extra)
  headers.set('Content-Type', 'application/json')

  if (options?.includeAuth === false) {
    return headers
  }

  if (sessionToken) {
    headers.set('Authorization', `Bearer ${sessionToken}`)
  }

  return headers
}

async function parseApiError(response: Response): Promise<ApiError> {
  const fallback = `请求失败（${response.status}）`
  const text = await response.text()
  if (!text) {
    return new ApiError(fallback, response.status)
  }

  try {
    const payload = JSON.parse(text) as ApiErrorPayload
    if (payload.error && payload.error.trim()) {
      return new ApiError(payload.error, response.status, payload.code)
    }
  } catch {
    // Keep plain text fallback.
  }

  return new ApiError(text || fallback, response.status)
}

async function parseError(response: Response): Promise<string> {
  return (await parseApiError(response)).message
}

async function parseJsonResponse<T>(response: Response): Promise<T> {
  if (!response.ok) {
    throw await parseApiError(response)
  }
  return (await response.json()) as T
}

function buildFamilyDataUrl(): string {
  const url = new URL(resolveApiUrl('/api/family-data'))
  url.searchParams.set('_ts', Date.now().toString())
  return url.toString()
}

export function setSessionToken(token: string | null): void {
  const nextToken = token?.trim() || null
  if (sessionToken !== nextToken) {
    familyRevision = null
    sessionGeneration += 1
  }
  sessionToken = nextToken
}

export function getD1ApiDiagnosticsConfig(): { tokenConfigured: boolean } {
  return {
    tokenConfigured: Boolean(sessionToken),
  }
}

export async function runD1SelfCheck(): Promise<D1SelfCheckResult> {
  const checkedAt = new Date().toISOString()

  try {
    const response = await fetch(buildFamilyDataUrl(), {
      method: 'GET',
      headers: buildHeaders(),
      cache: 'no-store',
    })

    if (!response.ok) {
      return {
        ok: false,
        status: 'error',
        checkedAt,
        tokenConfigured: Boolean(sessionToken),
        httpStatus: response.status,
        message: await parseError(response),
        memberCount: 0,
        trackCount: 0,
        eventCount: 0,
        schemaVersion: null,
      }
    }

    const payload = (await response.json()) as { data: FamilyData | null }
    const data = payload.data

    return {
      ok: true,
      status: data ? 'ok' : 'warning',
      checkedAt,
      tokenConfigured: Boolean(sessionToken),
      httpStatus: response.status,
      message: data ? '已连接到 SQLite 服务，且成功读取到族谱数据。' : 'SQLite 数据库当前为空。',
      memberCount: data?.members.length ?? 0,
      trackCount: data?.tracks.length ?? 0,
      eventCount: data?.events.length ?? 0,
      schemaVersion: data?.schemaVersion ?? null,
    }
  } catch (error) {
    return {
      ok: false,
      status: 'error',
      checkedAt,
      tokenConfigured: Boolean(sessionToken),
      httpStatus: null,
      message: error instanceof Error ? error.message : '无法连接到本地服务。',
      memberCount: 0,
      trackCount: 0,
      eventCount: 0,
      schemaVersion: null,
    }
  }
}

export async function loadFamilyDataFromD1(): Promise<FamilyData | null> {
  const tokenAtStart = sessionToken
  const response = await fetch(buildFamilyDataUrl(), {
    method: 'GET',
    headers: buildHeaders(),
    cache: 'no-store',
  })

  const payload = await parseJsonResponse<{ data: unknown; revision: number }>(response)
  if (!Number.isSafeInteger(payload.revision) || payload.revision < 0) throw new Error('服务端数据版本不兼容，请更新服务端')
  const data = payload.data === null ? null : normalizeFamilyData(payload.data)
  if (sessionToken !== tokenAtStart) throw new Error('登录会话已变更，请重新加载数据')
  familyRevision = payload.revision
  return data
}

export async function loadFamilyBrowseDataFromD1(): Promise<FamilyBrowseData | null> {
  const generationAtStart = sessionGeneration
  const url = new URL(resolveApiUrl('/api/browse-data'))
  url.searchParams.set('_ts', Date.now().toString())
  const response = await fetch(url.toString(), {
    method: 'GET',
    headers: buildHeaders(),
    cache: 'no-store',
  })
  const payload = await parseJsonResponse<{ contractVersion: number; data: unknown; revision: number }>(response)
  if (payload.contractVersion !== FAMILY_BROWSE_CONTRACT_VERSION
    || !Number.isSafeInteger(payload.revision) || payload.revision < 0) {
    throw new Error('服务端浏览数据版本不兼容，请更新服务端')
  }
  const data = payload.data === null ? null : normalizeFamilyBrowseData(payload.data)
  if (sessionGeneration !== generationAtStart) throw new Error('登录会话已变更，请重新加载数据')
  return data
}

export async function saveFamilyDataToD1(data: FamilyData): Promise<void> {
  if (familyRevision === null) throw new Error('请先加载云端数据，再进行保存')
  const tokenAtStart = sessionToken
  const response = await fetch(resolveApiUrl('/api/family-data'), {
    method: 'PUT',
    headers: buildHeaders({ extra: { 'If-Match': `"${familyRevision}"`, 'X-Track-Waypoints': '1' } }),
    body: JSON.stringify({ data }),
  })

  const payload = await parseJsonResponse<{ revision: number }>(response)
  if (sessionToken !== tokenAtStart) throw new Error('登录会话已变更，请重新加载数据')
  if (!Number.isSafeInteger(payload.revision) || payload.revision < 0) throw new Error('保存响应缺少有效数据版本，请重新加载确认云端状态')
  familyRevision = payload.revision
}

interface LoginResponsePayload {
  ok: boolean
  token: string
  expiresAt: string
  user: LoginUser
}

interface LoginUserListPayload {
  users: LoginUser[]
}

interface LoginUserPayload {
  ok: boolean
  user: LoginUser
}

export async function fetchAuthStatus(): Promise<{ initialized: boolean }> {
  const response = await fetch(resolveApiUrl('/api/auth/status'), {
    headers: buildHeaders({ includeAuth: false }),
  })
  return parseJsonResponse<{ initialized: boolean }>(response)
}

export async function loginWithMobile(mobile: string, password: string): Promise<{ user: LoginUser; token: string; expiresAt: string }> {
  const response = await fetch(resolveApiUrl('/api/auth/login'), {
    method: 'POST',
    headers: buildHeaders({ includeAuth: false }),
    body: JSON.stringify({ mobile, password }),
  })

  const payload = await parseJsonResponse<LoginResponsePayload>(response)
  return { user: payload.user, token: payload.token, expiresAt: payload.expiresAt }
}

export async function loginAsSysadmin(
  mobile: string,
  password: string,
): Promise<{ user: LoginUser; token: string; expiresAt: string }> {
  return loginWithMobile(mobile, password)
}

export async function bootstrapSysadmin(
  mobile: string,
  password: string,
): Promise<{ user: LoginUser; token: string; expiresAt: string }> {
  const response = await fetch(resolveApiUrl('/api/auth/bootstrap-sysadmin'), {
    method: 'POST',
    headers: buildHeaders({ includeAuth: false }),
    body: JSON.stringify({ mobile, password }),
  })

  const payload = await parseJsonResponse<LoginResponsePayload>(response)
  return { user: payload.user, token: payload.token, expiresAt: payload.expiresAt }
}

export async function fetchCurrentSession(): Promise<LoginUser> {
  const response = await fetch(resolveApiUrl('/api/auth/session'), {
    method: 'GET',
    headers: buildHeaders(),
  })

  const payload = await parseJsonResponse<{ ok: boolean; user: LoginUser }>(response)
  return payload.user
}

export async function logoutCurrentSession(): Promise<void> {
  await fetch(resolveApiUrl('/api/auth/logout'), {
    method: 'POST',
    headers: buildHeaders(),
  })
}

export async function listLoginUsers(): Promise<LoginUser[]> {
  const response = await fetch(resolveApiUrl('/api/login-users'), {
    method: 'GET',
    headers: buildHeaders(),
  })

  const payload = await parseJsonResponse<LoginUserListPayload>(response)
  return payload.users
}

export async function createLoginUser(input: {
  mobile: string
  name?: string
  role: LoginUserRole
  password: string
}): Promise<LoginUser> {
  const response = await fetch(resolveApiUrl('/api/login-users'), {
    method: 'POST',
    headers: buildHeaders(),
    body: JSON.stringify(input),
  })

  const payload = await parseJsonResponse<LoginUserPayload>(response)
  return payload.user
}

export async function updateLoginUser(
  id: number,
  input: Partial<{ mobile: string; name: string; role: LoginUserRole; enabled: boolean }>,
): Promise<LoginUser> {
  const response = await fetch(resolveApiUrl(`/api/login-users/${id}`), {
    method: 'PUT',
    headers: buildHeaders(),
    body: JSON.stringify(input),
  })

  const payload = await parseJsonResponse<LoginUserPayload>(response)
  return payload.user
}

export async function deleteLoginUser(id: number): Promise<void> {
  const response = await fetch(resolveApiUrl(`/api/login-users/${id}`), {
    method: 'DELETE',
    headers: buildHeaders(),
  })

  if (!response.ok) {
    throw await parseApiError(response)
  }
}

export async function changePassword(currentPassword: string, newPassword: string): Promise<void> {
  const response = await fetch(resolveApiUrl('/api/auth/change-password'), {
    method: 'POST',
    headers: buildHeaders(),
    body: JSON.stringify({ currentPassword, newPassword }),
  })
  await parseJsonResponse<{ ok: boolean }>(response)
}

export async function resetLoginUserPassword(id: number, password: string): Promise<void> {
  const response = await fetch(resolveApiUrl(`/api/login-users/${id}/reset-password`), {
    method: 'POST',
    headers: buildHeaders(),
    body: JSON.stringify({ password }),
  })
  await parseJsonResponse<{ ok: boolean }>(response)
}
