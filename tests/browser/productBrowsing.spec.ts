import { expect, test, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import { createEmptyFamilyData } from '../../src/services/importExport'
import { toFamilyBrowseData } from '../../src/services/familyBrowseData'
import type { UserRole } from '../../src/types/auth'
import { familyFixture } from '../fixtures/familyData'

const appBase = process.env.VITE_BASE_PATH?.replace(/\/$/, '') || ''

async function mockBrowsing(page: Page, role: UserRole = 'user', data = familyFixture()) {
  const mutations: string[] = []
  const user = {
    id: 1, mobile: '13800000000', name: '浏览测试账号',
    role, enabled: true, createdAt: '2026-01-01', updatedAt: '2026-01-01',
  }
  const firstMember = data.members[0]
  if (firstMember) firstMember.photoUrl = ''
  await page.addInitScript(() => {
    localStorage.setItem('family_browse_guide_seen_v1', '1')
    if (!sessionStorage.getItem('product-browsing-initialized')) {
      localStorage.setItem('family_auth_session_token', 'product-browsing-test')
      sessionStorage.setItem('product-browsing-initialized', 'true')
    }
  })
  await page.route('**/api/**', async (route) => {
    const request = route.request()
    if (request.method() !== 'GET') {
      mutations.push(`${request.method()} ${new URL(request.url()).pathname}`)
      return route.fulfill({ status: 403, json: { error: '只读浏览不可修改资料' } })
    }
    const path = new URL(request.url()).pathname.slice(appBase.length)
    if (path === '/api/auth/status') return route.fulfill({ json: { initialized: true } })
    if (path === '/api/auth/session') return route.fulfill({ json: { user } })
    if (path === '/api/browse-data') return route.fulfill({ json: { contractVersion: 1, data: toFamilyBrowseData(data), revision: 1 } })
    throw new Error(`Unexpected browsing request: ${path}`)
  })
  return mutations
}

for (const area of ['overview', 'manage'] as const) {
  test(`track map in ${area} draws the GPX locally and keeps navigation available`, async ({ page }) => {
    const data = familyFixture()
    data.tracks[0].waypoints = [{
      lat: 26.0005, lng: 119.0005, name: '途中标记', description: '入口旁的小路',
      media: [{ kind: 'photo', name: '入口.jpg' }, { kind: 'video', name: '例片.mp4', url: 'https://media.example.invalid/sample.mp4' }],
    }]
    let mediaRequests = 0
    await page.route('https://media.example.invalid/sample.mp4', async route => {
      mediaRequests++
      const { authorization, referer, range } = route.request().headers()
      expect(authorization).toBeUndefined()
      expect(referer).toBeUndefined()
      const bytes = readFileSync(new URL('../fixtures/waypoint-sample.mp4', import.meta.url))
      const span = range?.match(/^bytes=(\d+)-(\d*)$/)
      const start = Number(span?.[1] || 0)
      const end = Math.min(Number(span?.[2] || bytes.length - 1), bytes.length - 1)
      await route.fulfill({ status: span ? 206 : 200, contentType: 'video/mp4',
        headers: { 'Accept-Ranges': 'bytes', ...(span ? { 'Content-Range': `bytes ${start}-${end}/${bytes.length}` } : {}) },
        body: bytes.subarray(start, end + 1) })
    })
    const mutations = await mockBrowsing(page, area === 'overview' ? 'user' : 'maintainer', data)
    if (area === 'manage') {
      await page.route(url => url.pathname === `${appBase}/api/family-data`, route => {
        expect(route.request().method()).toBe('GET')
        return route.fulfill({ json: { data, revision: 1 } })
      })
    }
    let failing = true
    const layers = new Set<string>()
    await page.route('https://*.tianditu.gov.cn/**', () => { throw new Error('浏览器不应直接访问天地图') })
    await page.route('**/api/map/tiles/**', route => {
      const url = new URL(route.request().url())
      expect(route.request().method()).toBe('GET')
      expect(url.pathname.startsWith(`${appBase}/api/map/tiles/`)).toBe(true)
      expect(url.search).toBe('')
      expect(route.request().headers().authorization).toBe('Bearer product-browsing-test')
      layers.add(url.pathname.split('/').at(-4)!)
      if (failing) return route.fulfill({ status: 503, json: { error: '服务器未配置天地图 tk 和 sk' } })
      return route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"/>' })
    })
    await page.goto(`${appBase}/app/${area}`)
    if (area === 'overview') {
      await page.getByRole('tab', { name: '家族记事', exact: true }).click()
      await page.getByRole('tab', { name: /寻根足迹/ }).click()
    } else {
      await page.getByRole('tab', { name: '事件与轨迹' }).click()
    }
    const open = page.getByRole('button', { name: '查看地图', exact: true })
    await expect(open).toBeVisible()
    expect(layers.size).toBe(0)
    await open.click()
    const map = page.getByRole('region', { name: '扫墓轨迹地图' })
    await expect(map.getByText('起点', { exact: true })).toBeVisible()
    await expect(map.getByText('终点', { exact: true })).toBeVisible()
    await expect(map.locator('.leaflet-overlay-pane path[fill="none"]')).toHaveAttribute('d', /M.+L/)
    const retry = page.getByRole('button', { name: '重试底图' })
    await expect(page.getByText('服务器未配置天地图 tk 和 sk。轨迹仍可查看。')).toBeVisible()
    await expect.poll(() => [...layers].sort()).toEqual(['cva', 'vec'])
    failing = false
    await retry.click()
    await expect(map.locator('.leaflet-tile-loaded').first()).toBeVisible()
    await expect(retry).toHaveCount(0)
    await map.locator('.waypoint-pin').click()
    await expect(page.getByText('入口旁的小路', { exact: true })).toBeVisible()
    await expect(page.getByText('入口.jpg（待维护人员补传）')).toBeVisible()
    expect(mediaRequests).toBe(0)
    await page.getByRole('button', { name: /播放视频：例片.mp4/ }).click()
    const video = page.locator('video')
    await expect(video).toBeVisible()
    await expect.poll(() => video.evaluate((v: HTMLVideoElement) => v.duration)).toBeCloseTo(0.6)
    await map.press('Escape')
    await expect(map).toHaveCount(0)
    await expect(page.getByRole('button', { name: /导航到终点|终点导航/ })).toBeEnabled()
    await open.click()
    await expect(map.getByText('终点', { exact: true })).toBeVisible()
    expect(mutations).toEqual([])
  })
}

test('maintainers can backfill original GPX waypoints without uploading a second route', async ({ page }) => {
  const data = familyFixture()
  await mockBrowsing(page, 'maintainer', data)
  const assetId = '480688c7-a1f8-496b-bdae-2eb5c9545029'
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wf9rKsAAAAASUVORK5CYII=', 'base64')
  let uploaded = false
  await page.route('**/api/waypoint-media/uploads**', async route => {
    const request = route.request()
    expect(request.headers().authorization).toBe('Bearer product-browsing-test')
    if (request.method() === 'PUT') {
      expect(request.url()).toMatch(/\/0$/)
      expect(request.headers()['content-type']).toBe('application/octet-stream')
      uploaded = true
      return route.fulfill({ status: 204 })
    }
    if (request.url().endsWith('/complete')) {
      expect(uploaded).toBe(true)
      return route.fulfill({ status: 201, json: { assetId } })
    }
    expect(request.postDataJSON()).toEqual({ type: 'image/png', size: png.length })
    return route.fulfill({ status: 201, json: { uploadId: assetId, chunkSize: 2 * 1024 * 1024 } })
  })
  let revision = 1
  await page.route(url => url.pathname === `${appBase}/api/family-data`, async route => {
    if (route.request().method() === 'GET') return route.fulfill({ json: { data, revision } })
    expect(route.request().headers()['if-match']).toBe(`"${revision}"`)
    const saved = route.request().postDataJSON().data
    expect(saved.tracks).toHaveLength(1)
    expect(saved.tracks[0]).toMatchObject({ id: 12, memberId: 3, points: data.tracks[0].points, stats: data.tracks[0].stats })
    data.tracks = saved.tracks
    await route.fulfill({ json: { revision: ++revision } })
  })
  await page.goto(`${appBase}/app/manage`)
  await page.getByRole('tab', { name: '事件与轨迹' }).click()
  await page.getByRole('row').filter({ hasText: '寻墓' }).getByRole('button', { name: /编\s*辑/ }).click()
  const dialog = page.getByRole('dialog', { name: '编辑轨迹信息' })
  await dialog.getByLabel('选择 GPX 文件').setInputFiles({ name: 'original.gpx', mimeType: 'application/gpx+xml',
    buffer: Buffer.from('<gpx><wpt lat="26" lon="119"><name>示例标点</name><link href="DCIM/pic.png"/></wpt><trk><trkseg><trkpt lat="26" lon="119"/><trkpt lat="26.001" lon="119.001"/></trkseg></trk></gpx>') })
  await expect(dialog.getByText(/pic.png · 待补文件/)).toBeVisible()
  await dialog.getByLabel('按文件名批量匹配待补附件').setInputFiles({ name: 'pic.png', mimeType: 'image/png', buffer: png })
  await expect(dialog.getByText(/pic.png · 待上传/)).toBeVisible()
  await dialog.getByRole('button', { name: '保存到云端' }).click()
  await expect(dialog).not.toBeVisible()
  expect(data.tracks[0].waypoints?.[0]).toMatchObject({ name: '示例标点', media: [{ kind: 'photo', name: 'pic.png', assetId }] })
  await page.reload()
  await page.getByRole('tab', { name: '事件与轨迹' }).click()
  await page.getByRole('row').filter({ hasText: '寻墓' }).getByRole('button', { name: /编\s*辑/ }).click()
  await expect(dialog.getByText(/pic.png · 已上传/)).toBeVisible()
})

test('ordinary members start with finding family and never see maintenance actions', async ({ page }) => {
  const mutations = await mockBrowsing(page)
  await page.goto('/app/overview')
  await expect(page.getByRole('tab', { name: '找家人', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('tab', { name: '看族谱', exact: true })).toBeVisible()
  await expect(page.getByRole('tab', { name: '家族记事', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: '进入管理', exact: true })).toHaveCount(0)
  for (const name of ['新增', '编辑', '删除', '导入', '从备份恢复']) {
    await expect(page.getByRole('button', { name, exact: true })).toHaveCount(0)
  }
  expect(mutations).toEqual([])
})

test('ordinary members cannot enter management by typing its address', async ({ page }) => {
  const mutations = await mockBrowsing(page)
  await page.goto('/app/manage')
  await expect(page).toHaveURL(/\/app\/overview$/)
  await expect(page.getByRole('tab', { name: '找家人', exact: true })).toBeVisible()
  expect(mutations).toEqual([])
})

test('an empty family has a read-only empty state rather than an import prompt', async ({ page }) => {
  const mutations = await mockBrowsing(page, 'user', createEmptyFamilyData())
  await page.goto('/app/overview')
  await expect(page.getByRole('tab', { name: '找家人', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByText('暂无族谱资料', { exact: false })).toBeVisible()
  await expect(page.getByRole('button', { name: /新增|添加|导入|备份/ })).toHaveCount(0)
  expect(mutations).toEqual([])
})

test('a failed read shows a retry action rather than pretending the family is empty', async ({ page }) => {
  const mutations = await mockBrowsing(page)
  let failing = true
  await page.route((url) => url.pathname === '/api/browse-data', async (route) => {
    expect(route.request().method()).toBe('GET')
    if (failing) return route.fulfill({ status: 503, json: { error: '模拟加载失败' } })
    const data = familyFixture()
    data.members[0]!.photoUrl = ''
    return route.fulfill({ json: { contractVersion: 1, data: toFamilyBrowseData(data), revision: 1 } })
  })
  await page.goto('/app/overview')
  await expect(page.getByText('族谱加载失败', { exact: true })).toBeVisible()
  await expect(page.getByText('暂无族谱资料', { exact: false })).toHaveCount(0)
  failing = false
  await page.getByRole('button', { name: /^重\s*试$/ }).click()
  await expect(page.getByRole('tab', { name: '找家人', exact: true })).toBeVisible()
  await expect(page.getByRole('button', { name: /^朝\s*玉/ }).first()).toBeVisible()
  expect(mutations).toEqual([])
})

test('help can be opened and dismissed without logging out or modifying data', async ({ page }) => {
  const mutations = await mockBrowsing(page)
  await page.goto('/app/overview')
  await page.getByRole('button', { name: '账号菜单：浏览测试账号' }).click()
  await page.getByRole('menuitem', { name: '使用帮助' }).click()
  await expect(page.getByRole('heading', { name: '从找到一位家人开始' })).toBeVisible()
  await expect(page.getByText('浏览不会修改族谱。发现资料有误或需要补充时，请联系家族维护人员。')).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(page.getByRole('heading', { name: '从找到一位家人开始' })).not.toBeVisible()
  await expect(page).toHaveURL(/\/app\/overview$/)
  expect(mutations).toEqual([])
})

test('the account logout action still clears the session and leaves the workspace', async ({ page }) => {
  const mutations = await mockBrowsing(page)
  let loggedOut = false
  await page.route('**/api/auth/logout', async (route) => {
    expect(route.request().method()).toBe('POST')
    loggedOut = true
    await route.fulfill({ json: { ok: true } })
  })
  await page.goto('/app/overview')
  await page.getByRole('button', { name: '账号菜单：浏览测试账号' }).click()
  await page.getByRole('menuitem', { name: '退出登录' }).click()
  await expect(page).toHaveURL(/\/login$/)
  await expect(page.getByRole('heading', { name: '欢迎回来', exact: true })).toBeVisible()
  expect(loggedOut).toBe(true)
  expect(await page.evaluate(() => localStorage.getItem('family_auth_session_token'))).toBeNull()
  expect(mutations).toEqual([])
})

test('an alias search opens a clear archive and can locate its person in the tree', async ({ page }) => {
  const mutations = await mockBrowsing(page)
  await page.goto('/app/overview')
  const search = page.getByRole('textbox', { name: '搜索族人', exact: true })
  await search.fill('玉公')
  await page.getByRole('button', { name: /^朝\s*玉/ }).first().click()
  const archive = page.getByRole('dialog')
  await expect(archive.getByText('暂未记录生父', { exact: true })).toBeVisible()
  await expect(archive.getByRole('button', { name: '在族谱中查看', exact: true })).toBeVisible()
  await archive.getByRole('button', { name: '在族谱中查看', exact: true }).click()
  await expect(page.getByRole('tab', { name: '看族谱', exact: true })).toHaveAttribute('aria-selected', 'true')
  await expect(page.locator('.chart-toolbar')).toBeVisible()
  await page.getByRole('tab', { name: '找家人', exact: true }).click()
  await expect(search).toHaveValue('玉公')
  expect(mutations).toEqual([])
})

test('archives keep original evidence collapsed without losing genealogy details', async ({ page }) => {
  const mutations = await mockBrowsing(page)
  await page.goto('/app/overview')
  await page.getByRole('button', { name: /^朝\s*玉/ }).first().click()
  const archive = page.locator('.member-archive')
  const evidence = archive.locator('details')
  await expect(evidence).not.toHaveAttribute('open', '')
  await expect(archive.getByText('谱文原句', { exact: true })).not.toBeVisible()
  await expect(archive.getByText('原谱中的子女记载', { exact: true })).toBeVisible()
  await expect(archive.getByText('已关联档案的子女', { exact: true })).toBeVisible()
  await evidence.locator('summary').click()
  await expect(archive.getByText('谱文原句', { exact: true })).toBeVisible()
  await expect(evidence.getByText('甲子年', { exact: false })).toBeVisible()
  await expect(evidence.getByText('坐北朝南', { exact: false })).toBeVisible()
  await expect(evidence.getByText('配孔氏', { exact: true }).first()).toBeVisible()
  expect(mutations).toEqual([])
})

test('relative navigation can return to the previous archive without losing the search', async ({ page }) => {
  const mutations = await mockBrowsing(page)
  await page.goto('/app/overview')
  const search = page.getByRole('textbox', { name: '搜索族人', exact: true })
  await search.fill('玉公')
  await page.getByRole('button', { name: /^朝\s*玉/ }).first().click()
  const archive = page.getByRole('dialog')
  await expect(archive).toHaveAttribute('aria-label', '朝玉 · 人物档案')
  await archive.getByRole('button', { name: /^太\s*琼$/ }).first().click()
  await expect(archive).toHaveAttribute('aria-label', '太琼 · 人物档案')
  await archive.getByRole('button', { name: '返回上一位', exact: true }).click()
  await expect(archive).toHaveAttribute('aria-label', '朝玉 · 人物档案')
  await page.keyboard.press('Escape')
  await expect(archive).not.toBeVisible()
  await expect(search).toHaveValue('玉公')
  await page.getByRole('button', { name: /^朝\s*玉/ }).first().click()
  await expect(archive.getByRole('button', { name: '返回上一位', exact: true })).toHaveCount(0)
  expect(mutations).toEqual([])
})

test('recentering a person preserves the chosen depth and manually collapsed descendants', async ({ page }) => {
  const mutations = await mockBrowsing(page)
  await page.goto('/app/overview')
  const search = page.getByRole('textbox', { name: '搜索族人', exact: true })
  await search.fill('玉公')
  await page.getByRole('button', { name: /^朝\s*玉/ }).first().click()
  await page.getByRole('button', { name: '在族谱中查看', exact: true }).click()
  await page.getByLabel('展开层级').click()
  await page.locator('.ant-select-item-option[title="展开 2 层"]').click()
  await page.getByRole('button', { name: '收起后代', exact: true }).click()
  await expect(page.getByRole('button', { name: '展开后代', exact: true })).toBeEnabled()
  const count = page.locator('.chart-toolbar .chart-hint')
  const collapsedCount = await count.textContent()
  await page.getByRole('button', { name: '回到当前人物', exact: true }).click()
  await expect(count).toHaveText(collapsedCount!)
  await expect(page.getByRole('button', { name: '展开后代', exact: true })).toBeEnabled()
  await expect(page.locator('.chart-toolbar')).toContainText('展开 2 层')
  await expect(search).toHaveValue('玉公')
  expect(mutations).toEqual([])
})

test('desktop directory keeps its current page after viewing a person and switching tabs', async ({ page, isMobile }) => {
  test.skip(isMobile, 'The mobile directory uses load-more cards instead of pagination')
  const data = familyFixture()
  data.members.push(...Array.from({ length: 25 }, (_, index) => ({
    id: 100 + index, name: `补充族人${index}`, gender: '男' as const, parentId: 1,
  })))
  data.nextId = 125
  const mutations = await mockBrowsing(page, 'user', data)
  await page.goto('/app/overview')
  await page.locator('.ant-pagination-item-2').click()
  const firstName = page.locator('.ant-table-row').first().getByRole('button').first()
  const name = await firstName.innerText()
  await firstName.click()
  await expect(page.getByRole('dialog')).toBeVisible()
  await page.keyboard.press('Escape')
  await page.getByRole('tab', { name: '看族谱', exact: true }).click()
  await page.getByRole('tab', { name: '找家人', exact: true }).click()
  await expect(page.locator('.ant-pagination-item-active')).toHaveText('2')
  await expect(page.locator('.ant-table-row').first().getByRole('button').first()).toHaveText(name)
  expect(mutations).toEqual([])
})

test('360px browsing and archive stay inside the page viewport', async ({ page }) => {
  const mutations = await mockBrowsing(page)
  await page.setViewportSize({ width: 360, height: 780 })
  await page.goto('/app/overview')
  for (const name of ['找家人', '看族谱', '家族记事']) {
    const tab = page.getByRole('tab', { name, exact: true })
    await tab.click()
    await expect(tab).toHaveAttribute('aria-selected', 'true')
    const size = await tab.boundingBox()
    expect(size?.height).toBeGreaterThanOrEqual(44)
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360)
  }
  await page.getByRole('tab', { name: '找家人', exact: true }).click()
  await page.getByRole('button', { name: /^朝\s*玉/ }).first().click()
  await expect(page.getByRole('dialog')).toBeVisible()
  const action = page.getByRole('button', { name: '在族谱中查看', exact: true })
  expect((await action.boundingBox())?.height).toBeGreaterThanOrEqual(44)
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(360)
  expect(mutations).toEqual([])
})

for (const role of ['maintainer', 'sysadmin'] as const) {
  test(`${role} retains a management entry while browsing`, async ({ page }) => {
    await mockBrowsing(page, role)
    await page.goto('/app/overview')
    await expect(page.getByRole('button', { name: '进入管理', exact: true })).toBeVisible()
  })
}
