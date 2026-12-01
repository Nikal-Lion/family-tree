import { createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { mkdir, open, opendir, rename, rm, stat, statfs } from 'node:fs/promises'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { boundedBody, MediaError, type WaypointMediaStore } from '../api/waypointMedia'
import { MEDIA_CHUNK_SIZE, MEDIA_TYPES, type MediaType } from '../src/services/waypointMediaContract'
import { WAYPOINT_ASSET_ID } from '../src/services/waypointMedia'

const IDLE_TIMEOUT = 30 * 60_000
const TICKET_LIFETIME = 10 * 60_000
const FREE_SPACE_RESERVE = 128 * 1024 * 1024
const HIGH_WATER_MARK = 64 * 1024
const mediaTypes = Object.keys(MEDIA_TYPES) as MediaType[]
interface Asset { path: string; type: MediaType; size: number }
interface Upload extends Asset { owner: number; offset: number; touched: number; busy: boolean }

function matchesSignature(bytes: Uint8Array, type: MediaType, total: number): boolean {
  const b = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const text = (start: number, end: number) => b.toString('latin1', start, end)
  switch (type) {
    case 'image/jpeg': return b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff
    case 'image/png': return b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) && text(12, 16) === 'IHDR'
    case 'image/webp': return text(0, 4) === 'RIFF' && text(8, 12) === 'WEBP' && /^VP8[ LX]$/.test(text(12, 16))
    case 'video/webm':
      return b.length >= 12 && b.readUInt32BE(0) === 0x1a45dfa3
        && b.subarray(4, 4096).includes(Buffer.from([0x42, 0x82, 0x84, 0x77, 0x65, 0x62, 0x6d]))
    case 'video/quicktime':
    case 'video/mp4': {
      if (b.length < 16 || text(4, 8) !== 'ftyp' || b.readUInt32BE(0) < 16 || b.readUInt32BE(0) > total) return false
      return type === 'video/quicktime' ? text(8, 12) === 'qt  ' : /^(?:isom|iso[2-9m]|mp4[12]|avc1|M4V |MSNV|dash|F4V )$/.test(text(8, 12))
    }
  }
}

function requestedRange(raw: string, size: number): [number, number] | null {
  const match = /^bytes=(\d*)-(\d*)$/.exec(raw)
  if (!match || (!match[1] && !match[2])) return null
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1
  return Number.isSafeInteger(start) && start <= end && start < size ? [start, end] : null
}

export class DiskWaypointMedia implements WaypointMediaStore {
  private assets = new Map<string, Asset>()
  private uploads = new Map<string, Upload>()
  private secret = randomBytes(32)
  private committedBytes = 0
  private streams = 0
  private timer?: ReturnType<typeof setInterval>

  private constructor(private directory: string, private quota: number) {}

  static async open(directory: string, quota = 2 * 1024 ** 3): Promise<DiskWaypointMedia> {
    const store = new DiskWaypointMedia(directory, quota)
    await mkdir(directory, { recursive: true, mode: 0o700 })
    for await (const entry of await opendir(directory)) {
      if (!entry.isFile()) continue
      const path = join(directory, entry.name)
      const [id, ext, extra] = entry.name.split('.')
      if (extra !== undefined || !WAYPOINT_ASSET_ID.test(id)) continue
      // Upload IDs are process-local. Only atomically renamed, finalized assets survive restart.
      if (ext === 'part') { await rm(path); continue }
      const type = mediaTypes.find(t => MEDIA_TYPES[t] === ext)
      if (type) {
        const { size } = await stat(path)
        store.assets.set(id, { size, type, path })
        store.committedBytes += size
      }
    }
    store.timer = setInterval(() => { void store.sweep() }, 60_000).unref()
    return store
  }

  close(): void { clearInterval(this.timer) }

  private async sweep(): Promise<void> {
    for (const [id, upload] of this.uploads) {
      if (!upload.busy && upload.touched <= Date.now() - IDLE_TIMEOUT) {
        try { await this.abandon(upload.owner, id) } catch { /* Retry cleanup on the next sweep. */ }
      }
    }
  }

  async start(owner: number, size: number, type: MediaType): Promise<string> {
    const disk = await statfs(this.directory)
    const active = [...this.uploads.values()]
    if (active.length >= 6 || active.filter(u => u.owner === owner).length >= 2) throw new MediaError(429, '进行中的上传过多')
    const reserved = active.reduce((sum, u) => sum + u.size, 0)
    if (this.assets.size + active.length >= 8192 || this.committedBytes + reserved + size > this.quota
      || disk.bavail * disk.bsize - reserved - size < FREE_SPACE_RESERVE) throw new MediaError(507, '媒体存储配额不足')
    const id = randomUUID()
    const path = join(this.directory, `${id}.part`)
    const upload = { owner, size, type, path, offset: 0, touched: Date.now(), busy: true }
    // Reserve without an await between the capacity check and insertion.
    this.uploads.set(id, upload)
    try { await (await open(path, 'wx', 0o600)).close() }
    catch (error) { this.uploads.delete(id); throw error }
    upload.busy = false
    return id
  }

  private lock(owner: number, id: string): Upload {
    const upload = this.uploads.get(id)
    if (!upload || upload.owner !== owner) throw new MediaError(404, '上传不存在或已过期')
    if (upload.busy) throw new MediaError(409, '该上传正在处理其他请求')
    upload.busy = true
    return upload
  }

  async append(owner: number, id: string, offset: number, request: Request): Promise<void> {
    const upload = this.lock(owner, id)
    try {
      if (offset !== upload.offset || offset >= upload.size) throw new MediaError(409, '分片偏移量不正确')
      const expected = Math.min(MEDIA_CHUNK_SIZE, upload.size - offset)
      const bytes = await boundedBody(request, expected)
      if (bytes.length !== expected) throw new MediaError(400, '分片长度不正确')
      if (!offset && !matchesSignature(bytes, upload.type, upload.size)) throw new MediaError(415, '媒体文件签名与类型不符')
      const handle = await open(upload.path, 'r+')
      try {
        let written = 0
        while (written < bytes.length) {
          const { bytesWritten } = await handle.write(bytes, written, bytes.length - written, offset + written)
          if (!bytesWritten) throw new Error('Empty disk write')
          written += bytesWritten
        }
      } finally { await handle.close() }
      upload.offset += expected
      upload.touched = Date.now()
    } finally { upload.busy = false }
  }

  async complete(owner: number, id: string): Promise<string> {
    const upload = this.lock(owner, id)
    try {
      if (upload.offset !== upload.size) throw new MediaError(409, '媒体分片尚未全部上传')
      const assetId = randomUUID()
      const path = join(this.directory, `${assetId}.${MEDIA_TYPES[upload.type]}`)
      const handle = await open(upload.path, 'r+')
      try { await handle.sync() } finally { await handle.close() }
      await rename(upload.path, path)
      this.assets.set(assetId, { size: upload.size, type: upload.type, path })
      this.committedBytes += upload.size
      this.uploads.delete(id)
      const directory = await open(this.directory, 'r')
      try { await directory.sync() } finally { await directory.close() }
      return assetId
    } finally { upload.busy = false }
  }

  async abandon(owner: number, id: string): Promise<void> {
    const upload = this.lock(owner, id)
    try {
      await rm(upload.path, { force: true })
      this.uploads.delete(id)
    } finally { upload.busy = false }
  }

  private mac(assetId: string, claims: string): string {
    return createHmac('sha256', this.secret).update(`${assetId}:${claims}`).digest('base64url')
  }

  ticket(assetId: string, sessionId: number): string {
    if (!this.assets.has(assetId)) throw new MediaError(404, '媒体不存在')
    const claims = `${sessionId}.${Date.now() + TICKET_LIFETIME}`
    return `${claims}.${this.mac(assetId, claims)}`
  }

  ticketSession(assetId: string, ticket: string): number | null {
    const match = /^(\d{1,16})\.(\d{13})\.([a-zA-Z0-9_-]{43})$/.exec(ticket)
    if (!match || Number(match[2]) <= Date.now()) return null
    return timingSafeEqual(Buffer.from(match[3]), Buffer.from(this.mac(assetId, `${match[1]}.${match[2]}`))) ? Number(match[1]) : null
  }

  read(assetId: string, request: Request): Response {
    const asset = this.assets.get(assetId)
    if (!asset) throw new MediaError(404, '媒体不存在')
    const headers = new Headers({
      'Content-Type': asset.type, 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store', 'Referrer-Policy': 'no-referrer', 'X-Accel-Buffering': 'no',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    })
    const raw = request.headers.get('Range')
    const range = raw === null ? [0, asset.size - 1] : requestedRange(raw, asset.size)
    if (!range) {
      headers.set('Content-Range', `bytes */${asset.size}`)
      return new Response(null, { status: 416, headers })
    }
    const [start, end] = range
    if (raw !== null) headers.set('Content-Range', `bytes ${start}-${end}/${asset.size}`)
    headers.set('Content-Length', String(end - start + 1))
    const init = { headers, status: raw === null ? 200 : 206 }
    if (request.method === 'HEAD') return new Response(null, init)
    if (this.streams >= 24) throw new MediaError(503, '媒体读取繁忙，请重试')
    const file = createReadStream(asset.path, { start, end, highWaterMark: HIGH_WATER_MARK })
    this.streams++
    file.once('close', () => { this.streams-- })
    return new Response(Readable.toWeb(file, {
      strategy: { highWaterMark: HIGH_WATER_MARK, size: chunk => chunk.byteLength },
    }) as ReadableStream<Uint8Array<ArrayBuffer>>, init)
  }
}
