import { expect, test } from '@playwright/test'
import type { Track } from '../../src/types/member'
import { familyFixture, trackWaypointFixture } from '../fixtures/familyData'

const gpx = `<g:gpx xmlns:g="http://www.topografix.com/GPX/1/1" xmlns:app="urn:outdoor">
  <g:wpt lat="83" lon="-99"><g:name>&lt;em&gt;祖山&lt;/em&gt;</g:name>
    <g:desc>祖坟</g:desc><g:cmt>向西</g:cmt><g:ele>901</g:ele><g:time>2026-04-04T06:00:00Z</g:time>
    <g:link href="https://photos.example.invalid/cloud/IMG.jpg?v=2"/>
    <g:link href="videos/祭扫.mov"/><g:link href="javascript:bad.jpg"/>
    <g:extensions><app:photo href="file:///storage/0/IMG_001.jpg"/><app:photo>/sdcard/dcim/IMG_001.jpg</app:photo>
      <app:video src="content://mobile/document/primary%3ADCIM%2Fclip.mp4"/><app:photo>data:image/png;base64,abc</app:photo>
      <app:video src="https://videos.example.invalid/id123"/><app:link href="//remote.example.invalid/discard.jpg"/>
      <g:trkpt lat="70" lon="172"/>
    </g:extensions>
  </g:wpt>
  <g:trk><g:trkseg><g:trkpt lat="0" lon="0"/><g:trkpt lat="0" lon="0.001"/><g:trkpt lat="0" lon="0.002"/></g:trkseg></g:trk>
</g:gpx>`

test('native GPX parsing and backfill keep media separate from track geometry', async ({ page }) => {
  const base = process.env.VITE_BASE_PATH?.replace(/\/$/, '') || ''
  await page.goto(`${base}/@vite/client`)
  const result = await page.evaluate(async ({ gpx, moduleUrl }) => {
    const { parseGpx, prepareWaypointBackfill } = await import(moduleUrl) as typeof import('../../src/services/trackService')
    const parsed = parseGpx(gpx)
    const { waypoints, ...geometry } = parsed
    const track: Track = { ...geometry, name: '旧轨迹', id: 2, memberId: null, createdAt: '', updatedAt: '' }
    const errors = [
      () => prepareWaypointBackfill(track, gpx.replace('lon="0.001"', 'lon="1"')),
      () => prepareWaypointBackfill({ ...track, waypoints }, gpx),
      () => parseGpx('<!DOCTYPE gpx><gpx/>'),
      () => parseGpx(gpx.replace('<g:wpt lat="83"', '<g:wpt lat="100"')),
    ].map(fn => { try { fn(); return '' } catch (error) { return String(error) } })
    return { geometry, backfill: prepareWaypointBackfill(track, gpx), waypoints, errors }
  }, { gpx, moduleUrl: `${base}/src/services/trackService.ts` })
  expect(result.geometry).toMatchObject({
    startPoint: { lat: 0, lng: 0 }, endPoint: { lat: 0, lng: 0.002 }, stats: { distanceMeters: 222, pointCount: 3, elevationGainMeters: null },
  })
  expect(result.backfill).toEqual(result.waypoints)
  expect(result.waypoints).toEqual([{
    lat: 83, lng: -99, ele: 901, time: '2026-04-04T06:00:00Z', name: '<em>祖山</em>', description: '祖坟\n向西',
    media: [
      { kind: 'photo', name: 'IMG.jpg', url: 'https://photos.example.invalid/cloud/IMG.jpg?v=2' },
      { kind: 'video', name: '祭扫.mov' }, { kind: 'photo', name: 'IMG_001.jpg' }, { kind: 'video', name: 'clip.mp4' },
      { kind: 'video', name: 'id123', url: 'https://videos.example.invalid/id123' },
    ],
  }])
  expect(result.errors).toEqual([expect.stringContaining('不匹配'), expect.stringContaining('已有标点'), expect.stringContaining('文档类型'), expect.stringContaining('标点经纬度无效')])
})

test('local SQLite retains waypoints, upgrades legacy data and refuses a corrupt replacement', async ({ page }) => {
  const base = process.env.VITE_BASE_PATH?.replace(/\/$/, '') || ''
  await page.goto(`${base}/@vite/client`)
  const data = familyFixture()
  data.tracks[0]!.waypoints = [trackWaypointFixture()]
  const result = await page.evaluate(async ({ data, moduleUrl }) => {
    const storage = await import(moduleUrl) as typeof import('../../src/services/sqliteService')
    await storage.saveFamilyDataToSqlite(data)
    const marked = (await storage.loadFamilyDataFromSqlite())!.tracks[0]
    const db = new (await storage.getSqlRuntime()).Database(await storage.exportSqliteBinary())
    try {
      db.run("UPDATE tracks SET waypoints_json = 'null'")
      let rejected = false
      try { await storage.importSqliteBinary(db.export()) } catch { rejected = true }
      const afterFailure = (await storage.loadFamilyDataFromSqlite())!.tracks[0].waypoints
      db.run('ALTER TABLE tracks DROP COLUMN waypoints_json')
      const legacy = (await storage.importSqliteBinary(db.export())).tracks[0]
      return { marked, rejected, afterFailure, legacy }
    } finally { db.close() }
  }, { data, moduleUrl: `${base}/src/services/sqliteService.ts` })
  expect(result.marked.waypoints).toEqual(data.tracks[0]?.waypoints)
  expect(result.rejected).toBe(true)
  expect(result.afterFailure).toEqual(result.marked.waypoints)
  expect(result.legacy.points).toEqual(result.marked.points)
  expect(result.legacy).not.toHaveProperty('waypoints')
})
