export interface MapCredentials {
  TIANDITU_TK?: string
  TIANDITU_SK?: string
}

function failure(status: number, error: string) {
  return Response.json({ error }, { status, headers: { 'Cache-Control': 'no-store' } })
}

export async function fetchMapTile(request: Request, env: MapCredentials): Promise<Response> {
  const { pathname, search } = new URL(request.url)
  const match = /^\/api\/map\/tiles\/(vec|cva)\/(\d{1,2})\/(\d{1,6})\/(\d{1,6})$/.exec(pathname)
  if (!match || search) return failure(400, '无效的瓦片请求')
  const [, layer, zoom, col, row] = match
  const z = Number(zoom)
  if (z < 1 || z > 18 || Number(col) >= 2 ** z || Number(row) >= 2 ** z) return failure(400, '瓦片超出地图范围')
  const tk = env.TIANDITU_TK?.trim()
  const sk = env.TIANDITU_SK?.trim()
  if (!tk || !sk) return failure(503, '服务器未配置天地图 tk 和 sk')

  const upstream = new URL(`https://t${(Number(col) + Number(row)) % 8}.tianditu.gov.cn/${layer}_w/wmts`)
  upstream.search = new URLSearchParams({
    SERVICE: 'WMTS', REQUEST: 'GetTile', VERSION: '1.0.0', LAYER: layer, STYLE: 'default',
    TILEMATRIXSET: 'w', FORMAT: 'tiles', TILEMATRIX: zoom, TILECOL: col, TILEROW: row, tk, sk,
  }).toString()
  const headers = new Headers()
  const referer = request.headers.get('Referer')
  if (referer && URL.canParse(referer)) {
    const origin = new URL(referer)
    if (origin.protocol === 'https:' || origin.protocol === 'http:') headers.set('Referer', `${origin.origin}/`)
  }
  const agent = request.headers.get('User-Agent')
  if (agent) headers.set('User-Agent', agent)
  try {
    const response = await fetch(upstream, { headers, redirect: 'error', signal: AbortSignal.timeout(8000) })
    const type = response.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase()
    if (!response.ok || !type || !['image/png', 'image/jpeg', 'image/webp'].includes(type)) {
      await response.body?.cancel()
      return failure(502, '天地图未返回底图，请检查服务授权、来源域名和配额')
    }
    return new Response(response.body, { headers: {
      'Content-Type': type, 'Cache-Control': 'private, max-age=3600', Vary: 'Authorization',
      'X-Content-Type-Options': 'nosniff',
    } })
  } catch {
    // Upstream errors can contain the credential-bearing URL. Never return or log it.
    return failure(502, '天地图连接失败或超时')
  }
}
