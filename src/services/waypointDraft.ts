import type { TrackWaypoint, WaypointMedia } from '../types/member'
import { MEDIA_FILE_LIMIT } from './waypointMediaContract'
import { validMediaName } from './waypointMedia'

export type DraftMedia = WaypointMedia & { file?: File }
export type DraftWaypoint = Omit<TrackWaypoint, 'media'> & { media: DraftMedia[] }

export function selectedMedia(file: File): DraftMedia {
  if (!file.size || file.size > MEDIA_FILE_LIMIT) throw new Error('照片或视频不能为空，单个文件上限为 50 MiB')
  if (!validMediaName(file.name)) throw new Error('附件文件名无效，请重命名后重试')
  const kind = /\.(jpe?g|png|webp)$/i.test(file.name) ? 'photo'
    : /\.(mp4|mov|webm)$/i.test(file.name) ? 'video' : null
  if (!kind) throw new Error('请选择 JPG、PNG、WebP 照片或 MP4、MOV、WebM 视频')
  return { kind, name: file.name, file }
}

export async function uploadDraftMedia(points: DraftWaypoint[], send: (file: File) => Promise<string>, report: (name: string) => void): Promise<TrackWaypoint[]> {
  const ids = new Map<File, string>()
  for (const point of points) {
    for (const item of point.media) {
      if (!item.file) continue
      report(item.name)
      const file = item.file
      const id = ids.get(file) ?? await send(file)
      ids.set(file, id)
      item.assetId = id
      delete item.file
    }
  }
  return points.map(point => ({ ...point, media: point.media.map(item => ({ ...item })) }))
}
