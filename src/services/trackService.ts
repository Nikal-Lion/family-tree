import type { GpxPoint, Track, TrackStats } from '../types/member'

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

export function parseGpx(raw: string): ParsedTrack {
  const parser = new DOMParser()
  const xml = parser.parseFromString(raw, 'application/xml')
  const parseError = xml.querySelector('parsererror')
  if (parseError) {
    throw new Error('GPX 解析失败：文件格式无效')
  }

  const trackPoints = Array.from(xml.getElementsByTagName('trkpt'))
  if (trackPoints.length < 2) {
    throw new Error('GPX 解析失败：轨迹点不足（至少 2 个）')
  }

  const points: GpxPoint[] = []
  for (const node of trackPoints) {
    const point = parseGpxCoordinates(node.getAttribute('lat'), node.getAttribute('lon'))
    if (point === null) continue

    const eleNode = node.getElementsByTagName('ele')[0]
    const timeNode = node.getElementsByTagName('time')[0]

    if (eleNode?.textContent) {
      const ele = Number(eleNode.textContent)
      if (Number.isFinite(ele)) {
        point.ele = ele
      }
    }
    if (timeNode?.textContent) {
      point.time = timeNode.textContent
    }

    points.push(point)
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
    startPoint: points[0],
    endPoint: points[points.length - 1],
    stats: {
      pointCount: points.length,
      distanceMeters: Math.round(distanceMeters),
      elevationGainMeters: elevationGainMeters > 0 ? Math.round(elevationGainMeters) : null,
    },
  }
}
