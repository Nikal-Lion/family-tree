import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, pbkdf2Sync, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdir, readFile, readdir, rm } from 'node:fs/promises'
import { request as httpRequest } from 'node:http'
import { join, resolve } from 'node:path'
import { build } from 'esbuild'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { initializeDatabase } from '../../api/index'
import { MEDIA_CHUNK_SIZE, MEDIA_FILE_LIMIT } from '../../src/services/waypointMediaContract'
import { createSqliteDatabase } from '../../server/sqliteDatabase'
import { DiskWaypointMedia } from '../../server/waypointMediaStore'
import { WAYPOINT_ASSET_ID } from '../../src/services/waypointMedia'
import { getWaypointMediaSource, setSessionToken, uploadWaypointMedia } from '../../src/services/d1ApiService'

const root = resolve(`.test-waypoint-${randomUUID()}`)
const dbPath = join(root, 'family.sqlite')
const mediaDir = join(root, 'waypoint-media')
const password = 'waypoint-test-only-password'
let server: ChildProcess | undefined
let origin: string
let maintainer: string
let reader: string
let other: string
let forced: string

async function launch() {
  const child = spawn(process.execPath, ['--max-old-space-size=96', join(root, 'server.mjs')], {
    env: { ...process.env, HOST: '127.0.0.1', PORT: '0', DB_PATH: dbPath }, stdio: ['ignore', 'pipe', 'pipe'],
  })
  server = child
  const port = await new Promise<string>((ready, reject) => {
    child.once('error', reject)
    child.once('exit', code => reject(new Error(`Media server exited: ${code}`)))
    child.stdout.on('data', data => {
      const match = /listening on 127\.0\.0\.1:(\d+)/.exec(String(data))
      if (match) ready(match[1])
    })
  })
  origin = `http://127.0.0.1:${port}`
  vi.stubGlobal('location', { origin })
}

async function stop() {
  if (!server || server.exitCode !== null || server.signalCode !== null) return
  const stopped = once(server, 'exit')
  server.kill('SIGTERM')
  await stopped
}

async function login(id: number) {
  const response = await fetch(`${origin}/api/auth/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ mobile: `1390000000${id}`, password }),
  })
  expect(response.status).toBe(200)
  return (await response.json()).token as string
}

const request = (path: string, method: string, token?: string, body?: BodyInit, extra: Record<string, string> = {}) =>
  fetch(`${origin}/api/waypoint-media/${path}`, { method, body, headers: { ...extra, ...(token ? { Authorization: `Bearer ${token}` } : {}) } })
const start = (size: number, type: string, token = maintainer) =>
  request('uploads', 'POST', token, JSON.stringify({ size, type }))
const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 2, 0xff, 0xd9])

beforeAll(async () => {
  await mkdir(root, { mode: 0o700 })
  await build({ entryPoints: ['server/index.ts'], outfile: join(root, 'server.mjs'), bundle: true, packages: 'external', platform: 'node', format: 'esm' })
  const db = createSqliteDatabase(dbPath)
  try {
    await initializeDatabase(db)
    const salt = '0123456789abcdef0123456789abcdef'
    const hash = `pbkdf2_sha256$100000$${salt}$${pbkdf2Sync(password, Buffer.from(salt, 'hex'), 100000, 32, 'sha256').toString('hex')}`
    for (const [index, role] of ['maintainer', 'user', 'maintainer', 'sysadmin'].entries()) {
      const id = index + 1
      await db.prepare(`INSERT INTO login_users (id, mobile, role, enabled, created_at, updated_at) VALUES (?, ?, ?, 1, '', '')`)
        .bind(id, `1390000000${id}`, role).all()
      await db.prepare('INSERT INTO login_credentials VALUES (?, ?, ?, 1)').bind(id, hash, id === 4 ? 1 : 0).all()
    }
  } finally { db.close() }
  await launch()
  ;[maintainer, reader, other, forced] = await Promise.all([1, 2, 3, 4].map(login))
}, 20_000)

afterAll(async () => {
  await stop()
  vi.unstubAllGlobals()
  setSessionToken(null)
  await rm(root, { recursive: true, force: true })
})

async function digest(stream: ReadableStream<Uint8Array>) {
  const hash = createHash('sha256')
  const reader = stream.getReader()
  for (;;) {
    const chunk = await reader.read()
    if (chunk.done) return hash.digest('hex')
    hash.update(chunk.value)
  }
}

describe('authenticated waypoint media over the production HTTP adapter', () => {
  it('uploads a playable MP4 padded to exactly 50 MiB in <10 MiB requests, streams identical bytes, and survives restart', async () => {
    const sample = await readFile('tests/fixtures/waypoint-sample.mp4')
    // A standard MP4 free-space box keeps the H.264 sample playable at the exact boundary.
    const header = Buffer.alloc(8)
    header.writeUInt32BE(MEDIA_FILE_LIMIT - sample.length)
    header.write('free', 4)
    const parts: BlobPart[] = [new Uint8Array(sample), new Uint8Array(header)]
    for (let offset = sample.length + 8; offset < MEDIA_FILE_LIMIT; offset += MEDIA_CHUNK_SIZE) {
      parts.push(new Uint8Array(Math.min(MEDIA_CHUNK_SIZE, MEDIA_FILE_LIMIT - offset)).fill(Math.floor(offset / MEDIA_CHUNK_SIZE)))
    }
    const file = new File(parts, '标点.mp4', { type: 'video/mp4' })
    const hash = await digest(file.stream())
    const transport = vi.spyOn(globalThis, 'fetch')
    let id: string
    try {
      setSessionToken(maintainer)
      id = await uploadWaypointMedia(file)
      expect(id).toMatch(WAYPOINT_ASSET_ID)
      const chunks = transport.mock.calls.filter(([, init]) => init?.method === 'PUT')
      expect(chunks.length).toBeGreaterThan(1)
      expect(chunks.every(([, init]) => (init?.body as Blob).size <= MEDIA_CHUNK_SIZE && (init?.body as Blob).size < 10 * 1024 ** 2)).toBe(true)
    } finally { transport.mockRestore() }
    const abandoned = await (await start(20, 'image/jpeg')).json()
    await stop()
    await launch()
    expect(await readdir(mediaDir)).not.toContain(`${abandoned.uploadId}.part`)
    setSessionToken(reader)
    const source = await getWaypointMediaSource(id!, new AbortController().signal)
    expect(source).not.toContain(reader)
    const response = await fetch(source)
    expect(response.status).toBe(200)
    expect(response.headers.get('Content-Type')).toBe('video/mp4')
    expect(Number(response.headers.get('Content-Length'))).toBe(MEDIA_FILE_LIMIT)
    expect(await digest(response.body!)).toBe(hash)
    const offset = MEDIA_CHUNK_SIZE - 3
    const range = await fetch(source, { headers: { Range: `bytes=${offset}-${offset + 7}` } })
    expect(range.status).toBe(206)
    expect(range.headers.get('Content-Range')).toBe(`bytes ${offset}-${offset + 7}/${file.size}`)
    expect(new Uint8Array(await range.arrayBuffer())).toEqual(new Uint8Array(await file.slice(offset, offset + 8).arrayBuffer()))
    const suffix = await fetch(source, { method: 'HEAD', headers: { Range: 'bytes=-8' } })
    expect(suffix.status).toBe(206)
    expect(suffix.headers.get('Content-Length')).toBe('8')
    expect((await suffix.arrayBuffer()).byteLength).toBe(0)
    const invalid = await fetch(source, { headers: { Range: `bytes=${file.size}-` } })
    expect(invalid.status).toBe(416)
    expect(invalid.headers.get('Content-Range')).toBe(`bytes */${file.size}`)
    const download = await fetch(source)
    await download.body!.cancel()
    expect((await fetch(source, { method: 'HEAD' })).status).toBe(200)
  }, 30_000)

  it('enforces login, password change, read/write roles and upload ownership throughout, with read-only revocable grants', async () => {
    expect((await request('uploads', 'POST')).status).toBe(401)
    expect((await start(jpeg.length, 'image/jpeg', reader)).status).toBe(403)
    expect((await start(jpeg.length, 'image/jpeg', forced)).status).toBe(403)
    const init = await (await start(jpeg.length, 'image/jpeg')).json()
    expect(init).not.toHaveProperty('assetId')
    for (const [method, suffix, body] of [['PUT', '/0', jpeg], ['POST', '/complete', undefined], ['DELETE', '', undefined]] as const) {
      const route = `uploads/${init.uploadId}${suffix}`
      expect((await request(route, method, undefined, body)).status).toBe(401)
      expect((await request(route, method, reader, body)).status).toBe(403)
      expect((await request(route, method, forced, body)).status).toBe(403)
      expect((await request(route, method, other, body)).status).toBe(404)
    }
    expect((await request(`assets/${init.uploadId}`, 'GET', reader)).status).toBe(404)
    expect((await request(`uploads/${init.uploadId}/0`, 'PUT', maintainer, jpeg)).status).toBe(204)
    const { assetId } = await (await request(`uploads/${init.uploadId}/complete`, 'POST', maintainer)).json()
    expect(assetId).not.toBe(init.uploadId)
    const asset = `assets/${assetId}`
    expect((await request(asset, 'GET')).status).toBe(401)
    expect((await request(`${asset}/access`, 'POST')).status).toBe(401)
    expect((await request(asset, 'GET', forced)).status).toBe(403)
    expect((await request(`${asset}/access`, 'POST', forced)).status).toBe(403)
    const viewer = await login(2)
    const { ticket } = await (await request(`${asset}/access`, 'POST', viewer)).json()
    expect(ticket).not.toContain(viewer)
    expect((await request(`${asset}?ticket=${ticket}`, 'HEAD')).status).toBe(200)
    expect((await request(`assets/${randomUUID()}?ticket=${ticket}`, 'HEAD')).status).toBe(401)
    expect((await request(`uploads?ticket=${ticket}`, 'POST')).status).toBe(401)
    await fetch(`${origin}/api/auth/logout`, { method: 'POST', headers: { Authorization: `Bearer ${viewer}` } })
    expect((await request(`${asset}?ticket=${ticket}`, 'HEAD')).status).toBe(401)
  })

  it('rejects invalid size, type, signature, duplicate/out-of-order/short/oversized chunks and unfinished completion; abort releases reservations', async () => {
    expect((await start(MEDIA_FILE_LIMIT + 1, 'video/mp4')).status).toBe(413)
    expect((await start(0, 'video/mp4')).status).toBe(400)
    expect((await start(20, 'image/svg+xml')).status).toBe(415)
    const { uploadId } = await (await start(jpeg.length, 'image/jpeg')).json()
    const route = `uploads/${uploadId}`
    expect((await request(`${route}/complete`, 'POST', maintainer)).status).toBe(409)
    expect((await request(`${route}/1`, 'PUT', maintainer, jpeg)).status).toBe(409)
    expect((await request(`${route}/0`, 'PUT', maintainer, jpeg.slice(0, 5))).status).toBe(400)
    expect((await request(`${route}/0`, 'PUT', maintainer, new Uint8Array(jpeg.length + 1))).status).toBe(413)
    const streamedStatus = await new Promise<number | undefined>((resolveStatus, reject) => {
      const upload = httpRequest(`${origin}/api/waypoint-media/${route}/0`, {
        method: 'PUT', headers: { Authorization: `Bearer ${maintainer}`, 'Transfer-Encoding': 'chunked' },
      }, response => { response.resume(); resolveStatus(response.statusCode) })
      upload.on('error', reject)
      upload.end(new Uint8Array(jpeg.length + 1))
    })
    expect(streamedStatus).toBe(413)
    expect((await request(`${route}/0`, 'PUT', maintainer, new Uint8Array(jpeg.length))).status).toBe(415)
    expect((await request(`${route}/0`, 'PUT', maintainer, jpeg)).status).toBe(204)
    expect((await request(`${route}/0`, 'PUT', maintainer, jpeg)).status).toBe(409)
    expect((await request(route, 'DELETE', maintainer)).status).toBe(204)
    expect((await request(`${route}/complete`, 'POST', maintainer)).status).toBe(404)
    expect(await readdir(mediaDir)).not.toContain(`${uploadId}.part`)
  })

  it('discards an interrupted request without advancing the offset, and accepts a retry of the original chunk', async () => {
    const { uploadId } = await (await start(MEDIA_CHUNK_SIZE, 'image/jpeg')).json()
    const route = `uploads/${uploadId}`
    const interrupted = httpRequest(`${origin}/api/waypoint-media/${route}/0`, {
      method: 'PUT', headers: { Authorization: `Bearer ${maintainer}`, 'Content-Length': MEDIA_CHUNK_SIZE },
    })
    interrupted.on('error', () => {})
    await new Promise<void>((ready, reject) => interrupted.write(jpeg, error => error ? reject(error) : ready()))
    interrupted.destroy()
    const completeChunk = new Uint8Array(MEDIA_CHUNK_SIZE)
    completeChunk.set(jpeg)
    await vi.waitFor(async () => expect((await request(`${route}/0`, 'PUT', maintainer, completeChunk)).status).toBe(204))
    expect((await request(route, 'DELETE', maintainer)).status).toBe(204)
    expect(await readdir(mediaDir)).not.toContain(`${uploadId}.part`)
  })

  it.each([
    ['image/jpeg', 'ffd8ffe000024a464946'],
    ['image/png', '89504e470d0a1a0a0000000d49484452'],
    ['image/webp', '5249464610000000574542505650384c'],
    ['video/mp4', '00000010667479706d70343200000000'],
    ['video/quicktime', '00000010667479707174202000000000'],
    ['video/webm', '1a45dfa38f4282847765626d'],
  ])('checks the %s container signature and serves only the verified MIME', async (type, hex) => {
    const bytes = Uint8Array.from(Buffer.from(hex, 'hex'))
    const { uploadId } = await (await start(bytes.length, type)).json()
    const route = `uploads/${uploadId}`
    expect((await request(`${route}/0`, 'PUT', maintainer, bytes)).status).toBe(204)
    const { assetId } = await (await request(`${route}/complete`, 'POST', maintainer)).json()
    const result = await request(`assets/${assetId}`, 'HEAD', reader)
    expect(result.headers.get('Content-Type')).toBe(type)
    expect(result.headers.get('X-Content-Type-Options')).toBe('nosniff')
  })

  it('counts promised bytes against the quota, reclaims abandoned slots on idle timeout, and expires signed grants', async () => {
    const directory = join(root, 'small-quota')
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] })
    const store = await DiskWaypointMedia.open(directory, 10)
    try {
      const id = await store.start(1, jpeg.length, 'image/jpeg')
      await expect(store.start(2, 3, 'image/png')).rejects.toMatchObject({ status: 507 })
      await vi.advanceTimersByTimeAsync(31 * 60_000)
      await vi.waitFor(async () => expect(await readdir(directory)).toEqual([]))
      await expect(store.complete(1, id)).rejects.toMatchObject({ status: 404 })
      const next = await store.start(1, jpeg.length, 'image/jpeg')
      await store.append(1, next, 0, new Request('http://test.invalid', { method: 'POST', body: jpeg }))
      const asset = await store.complete(1, next)
      const grant = store.ticket(asset, 10)
      expect(store.ticketSession(asset, grant)).toBe(10)
      vi.setSystemTime(Date.now() + 10 * 60_000)
      expect(store.ticketSession(asset, grant)).toBeNull()
      await expect(store.start(2, 3, 'image/png')).rejects.toMatchObject({ status: 507 })
    } finally { store.close(); vi.useRealTimers() }
  })
})
