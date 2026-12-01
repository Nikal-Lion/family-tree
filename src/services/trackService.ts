import type { GpxPoint, Track, TrackStats, TrackWaypoint, WaypointMedia } from '../types/member'
import { normalizeTrackWaypoints } from './importExport'
import { gpxMediaReference, MAX_MEDIA_PER_WAYPOINT, MAX_TRACK_POINTS, MAX_WAYPOINTS } from './waypointMedia'

export function trackMemberIds(track: Pick<Track, 'memberId' | 'memberIds'>): number[] {
  return track.memberIds ?? (track.memberId === null ? [] : [track.memberId])
}

export function trackMapPath(points: readonly GpxPoint[]): [number, number][] {
  if (points.length < 2) throw new Error('至少需要两个轨迹点才能查看地图')
  let previousLng = points[0].lng
  return points.map(({ lat, lng }) => {
    if (!Number.isFinite(lat) || Math.abs(lat) > 90 || !Number.isFinite(lng) || Math.abs(lng) > 180) {
      throw new Error('轨迹含有无效经纬度，无法显示地图')
    }
    // Keep adjacent points in the same world copy when crossing the date line.
    previousLng = lng + 360 * Math.round((previousLng - lng) / 360)
    return [lat, previousLng]
  })
}

export function validateGpxFile(file: Pick<File, 'name' | 'size'>): void {
  if (!/\.gpx$/i.test(file.name)) throw new Error('请选择 .gpx 格式的轨迹文件')
  if (file.size > 10 * 1024 * 1024) throw new Error('GPX 文件过大（上限 10MB）')
  if (file.size === 0) throw new Error('GPX 文件为空')
}

export interface ParsedTrack {
  points: GpxPoint[]
  waypoints: TrackWaypoint[]
  startPoint: GpxPoint
  endPoint: GpxPoint
  stats: TrackStats
}

const EARTH_RADIUS_METERS = 6371000

function toRadians(value: number): number {
  return (value * Math.PI) / 180
}

function haversineDistanceMeters(a: GpxPoint, b: GpxPoint): number {
  const dLat = toRadians(b.lat - a.lat)
  const dLon = toRadians(b.lng - a.lng)
  const lat1 = toRadians(a.lat)
  const lat2 = toRadians(b.lat)

  const sinLat = Math.sin(dLat / 2)
  const sinLon = Math.sin(dLon / 2)
  const h = sinLat * sinLat + Math.cos(lat1) * Math.cos(lat2) * sinLon * sinLon
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.sqrt(h))
}

export function parseGpxCoordinates(latRaw: string | null, lngRaw: string | null): GpxPoint | null {
  const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/
  if (latRaw === null || lngRaw === null
    || !decimal.test(latRaw.trim()) || !decimal.test(lngRaw.trim())) {
    return null
  }
  const lat = Number(latRaw)
  const lng = Number(lngRaw)
  if (!Number.isFinite(lat) || !Number.isFinite(lng) || Math.abs(lat) > 90 || Math.abs(lng) > 180) {
    return null
  }
  return { lat, lng }
}

function childText(node: Element, name: string): string {
  return Array.from(node.children).find(child => child.localName === name && child.namespaceURI === node.namespaceURI)?.textContent?.trim() ?? ''
}

function gpxPoint(node: Element): GpxPoint | null {
  const point = parseGpxCoordinates(node.getAttribute('lat'), node.getAttribute('lon'))
  if (!point) return null
  const ele = childText(node, 'ele')
  if (ele && Number.isFinite(Number(ele))) point.ele = Number(ele)
  const time = childText(node, 'time')
  if (time) point.time = time
  return point
}

function waypointMedia(node: Element): WaypointMedia[] {
  const media: WaypointMedia[] = []
  const seen = new Set<string>()
  function collect(element: Element): void {
    const tag = element.localName.toLowerCase()
    if (!['link', 'photo', 'picture', 'image', 'video'].includes(tag)) return
    const mime = (element.getAttribute('type') || childText(element, 'type')).toLowerCase()
    const hint = tag === 'video' || mime.startsWith('video/') ? 'video'
      : tag !== 'link' || mime.startsWith('image/') ? 'photo' : undefined
    const ref = element.getAttribute('href') || element.getAttributeNS('http://www.w3.org/1999/xlink', 'href')
      || element.getAttribute('src') || element.getAttribute('url') || element.getAttribute('path')
      || element.getAttribute('file') || childText(element, 'url') || childText(element, 'path')
      || (!element.children.length && element.textContent)
    if (!ref) return
    const attachment = gpxMediaReference(ref, hint)
    if (!attachment) return
    const key = `${attachment.kind}:${attachment.url ?? attachment.name}`
    if (seen.has(key)) return
    seen.add(key)
    media.push(attachment)
    if (media.length > MAX_MEDIA_PER_WAYPOINT) throw new Error(`GPX 单个标点附件不能超过 ${MAX_MEDIA_PER_WAYPOINT} 个`)
  }
  for (const child of Array.from(node.children)) {
    if (child.localName === 'extensions') {
      for (const item of Array.from(child.getElementsByTagName('*'))) collect(item)
    } else {
      collect(child)
    }
  }
  return media
}

function gpxWaypoints(root: Element): TrackWaypoint[] {
  const nodes = Array.from(root.children).filter(node => node.localName === 'wpt' && node.namespaceURI === root.namespaceURI)
  if (nodes.length > MAX_WAYPOINTS) throw new Error(`GPX 标点不能超过 ${MAX_WAYPOINTS} 个`)
  return normalizeTrackWaypoints(nodes.map((node) => {
    const point = gpxPoint(node)
    if (!point) throw new Error('GPX 标点经纬度无效')
    const description = [...new Set([childText(node, 'desc'), childText(node, 'cmt')].filter(Boolean))].join('\n')
    return { ...point, name: childText(node, 'name'), description, media: waypointMedia(node) }
  }))
}

export function parseGpx(raw: string): ParsedTrack {
  const limit = 10 * 1024 * 1024
  if (raw.length > limit || (raw.length > limit / 3 && new TextEncoder().encode(raw).length > limit)) throw new Error('GPX 文件过大（上限 10MB）')
  if (/<!DOCTYPE/i.test(raw)) throw new Error('GPX 解析失败：不支持文档类型声明')
  const parser = new DOMParser()
  const xml = parser.parseFromString(raw, 'application/xml')
  const parseError = xml.querySelector('parsererror')
  const root = xml.documentElement
  if (parseError || root.localName !== 'gpx') {
    throw new Error('GPX 解析失败：文件格式无效')
  }

  const trackPoints = Array.from(root.getElementsByTagNameNS(root.namespaceURI, 'trkpt')).filter((point) => {
    const segment = point.parentElement
    return segment === root || (segment?.localName === 'trk' && segment.parentElement === root)
      || (segment?.localName === 'trkseg' && segment.parentElement?.localName === 'trk' && segment.parentElement.parentElement === root)
  })
  if (trackPoints.length > MAX_TRACK_POINTS) throw new Error(`GPX 轨迹点不能超过 ${MAX_TRACK_POINTS} 个`)
  if (trackPoints.length < 2) {
    throw new Error('GPX 解析失败：轨迹点不足（至少 2 个）')
  }

  const points: GpxPoint[] = []
  for (const node of trackPoints) {
    const point = gpxPoint(node)
    if (point) points.push(point)
  }

  if (points.length < 2) {
    throw new Error('GPX 解析失败：有效轨迹点不足（至少 2 个；请检查经纬度是否缺失、无效或越界）')
  }

  let distanceMeters = 0
  let elevationGainMeters = 0

  for (let i = 1; i < points.length; i += 1) {
    const prev = points[i - 1]
    const current = points[i]
    distanceMeters += haversineDistanceMeters(prev, current)

    if (typeof prev.ele === 'number' && typeof current.ele === 'number' && current.ele > prev.ele) {
      elevationGainMeters += current.ele - prev.ele
    }
  }

  return {
    points,
    waypoints: gpxWaypoints(root),
    startPoint: points[0],
    endPoint: points[points.length - 1],
    stats: {
      pointCount: points.length,
      distanceMeters: Math.round(distanceMeters),
      elevationGainMeters: elevationGainMeters > 0 ? Math.round(elevationGainMeters) : null,
    },
  }
}

export function prepareWaypointBackfill(track: Track, raw: string): TrackWaypoint[] {
  if (track.waypoints?.length) throw new Error('轨迹已有标点，为保护现有标点和附件，不能重复补录')
  const parsed = parseGpx(raw)
  if (parsed.points.length !== track.points.length || parsed.points.some((point, index) =>
    point.lat !== track.points[index].lat || point.lng !== track.points[index].lng)) {
    throw new Error('源 GPX 与现有轨迹的坐标或顺序不匹配，未补录标点')
  }
  if (!parsed.waypoints.length) throw new Error('源 GPX 不含标点，无需补录')
  return parsed.waypoints
}
