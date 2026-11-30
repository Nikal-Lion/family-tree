import { afterEach, describe, expect, it, vi } from 'vitest'
import { fetchMapTile } from '../../api/tianditu'

const credentials = { TIANDITU_TK: 'test-tk', TIANDITU_SK: 'test-sk' }
const request = (path: string) => new Request(`https://test.invalid/api/map/tiles/${path}`, { headers: {
  Referer: 'https://test.invalid/family/app/overview?private=yes', Authorization: 'Bearer session',
  Cookie: 'private=yes', 'User-Agent': 'test-browser',
} })

afterEach(() => vi.unstubAllGlobals())

describe('authenticated Tianditu tile transport', () => {
  it('only requests the selected WMTS tile and keeps credentials and private headers out of the client response', async () => {
    const fetch = vi.fn(async (_url: URL, _init: RequestInit) =>
      new Response(new Uint8Array([0x89, 0x50]), { headers: { 'Content-Type': 'image/png', 'Set-Cookie': 'upstream=name' } }))
    vi.stubGlobal('fetch', fetch)
    const result = await fetchMapTile(request('cva/3/7/0'), credentials)
    const [url, init] = fetch.mock.calls[0]!
    expect(url.origin + url.pathname).toBe('https://t7.tianditu.gov.cn/cva_w/wmts')
    expect(Object.fromEntries(url.searchParams)).toMatchObject({
      LAYER: 'cva', TILEMATRIXSET: 'w', TILEMATRIX: '3', TILECOL: '7', TILEROW: '0', tk: 'test-tk', sk: 'test-sk',
    })
    expect(Object.fromEntries(new Headers(init.headers))).toEqual({ referer: 'https://test.invalid/', 'user-agent': 'test-browser' })
    expect(init.redirect).toBe('error')
    expect(result.headers.get('Set-Cookie')).toBeNull()
    expect(result.headers.get('Cache-Control')).toContain('private')
    expect(new Uint8Array(await result.arrayBuffer())).toEqual(new Uint8Array([0x89, 0x50]))
  })

  it('rejects invalid layers, coordinates, extra parameters and missing configuration before any network call', async () => {
    const fetch = vi.fn()
    vi.stubGlobal('fetch', fetch)
    for (const path of ['other/3/7/0', 'vec/3/8/0', 'vec/19/0/0', 'vec/3/0/0?url=x']) {
      expect((await fetchMapTile(request(path), credentials)).status).toBe(400)
    }
    expect((await fetchMapTile(request('vec/1/0/0'), { TIANDITU_TK: 'test' })).status).toBe(503)
    expect(fetch).not.toHaveBeenCalled()
  })

  it('never sends upstream diagnostics or key-bearing error URLs to the browser', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(Response.json({ msg: 'test-sk' }, { status: 403 }))
      .mockResolvedValueOnce(new Response('test-sk', { headers: { 'Content-Type': 'text/html' } }))
      .mockRejectedValueOnce(new Error('timeout at https://test.invalid/?sk=test-sk')))
    for (let i = 0; i < 3; i++) {
      const result = await fetchMapTile(request('vec/1/0/0'), credentials)
      expect(result.status).toBe(502)
      expect(await result.text()).not.toContain('test-sk')
    }
  })
})
