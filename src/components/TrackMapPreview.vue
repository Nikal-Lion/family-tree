<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Alert, Button, Modal } from 'ant-design-vue'
import type { Map as LeafletMap } from 'leaflet'
import { trackMapPath } from '../services/trackService'
import type { Track } from '../types/member'
import WaypointMediaPreview from './WaypointMediaPreview.vue'

const props = defineProps<{ track?: Track }>()
const emit = defineEmits<{ close: [] }>()
const host = ref<HTMLDivElement | null>(null)
const attempt = ref(0)
const error = ref('')
const tileError = ref('')
const loading = ref(false)
const selected = ref<number | null>(null)
const detail = computed(() => selected.value === null ? undefined : props.track?.waypoints?.[selected.value])
let panToWaypoint: ((index: number) => void) | undefined
watch(() => props.track, () => { selected.value = null })

watch([host, () => props.track?.points, () => props.track?.waypoints, attempt], async ([element, points, waypoints], _, onCleanup) => {
  if (!element || !points) return
  let closed = false
  let map: LeafletMap | undefined
  let resize: ResizeObserver | undefined
  onCleanup(() => {
    closed = true
    panToWaypoint = undefined
    resize?.disconnect()
    map?.remove()
  })
  error.value = ''
  tileError.value = ''
  loading.value = true
  try {
    const [L, { TrackMapLayer }] = await Promise.all([
      import('leaflet'), import('../services/trackMapLayers'), import('leaflet/dist/leaflet.css'),
    ])
    if (closed) return
    const path = trackMapPath(points)
    const view = L.map(element, { minZoom: 1, maxZoom: 18 })
    map = view
    const line = L.polyline(path, { color: '#1556a3', weight: 5, smoothFactor: 1.5 }).addTo(view)
    L.circleMarker(path[0], { radius: 8, color: '#17603a', fillOpacity: 1 }).addTo(view)
      .bindTooltip('起点', { permanent: true, direction: 'left' })
    L.circleMarker(path[path.length - 1], { radius: 5, color: '#a33324', fillOpacity: 1 }).addTo(view)
      .bindTooltip('终点', { permanent: true, direction: 'right' })
    const bounds = line.getBounds()
    const centerLng = bounds.getCenter().lng
    const locations = (waypoints ?? []).map((p, index) => {
      const location = L.latLng(p.lat, p.lng + 360 * Math.round((centerLng - p.lng) / 360))
      bounds.extend(location)
      const title = `${index + 1}. ${p.name || '未命名标点'}`
      const icon = L.divIcon({ className: 'waypoint-pin', html: String(index + 1), iconSize: [26, 26], iconAnchor: [13, 13] })
      const label = document.createElement('span')
      label.textContent = title
      L.marker(location, { title, alt: title, icon }).addTo(view).bindTooltip(label)
        .on('click', () => { selected.value = index })
      return location
    })
    panToWaypoint = i => { if (locations[i]) view.panTo(locations[i]) }
    view.fitBounds(bounds, { padding: [45, 28], maxZoom: 17 })
    resize = new ResizeObserver(() => view.invalidateSize())
    resize.observe(element)

    for (const layer of ['vec', 'cva'] as const) {
      new TrackMapLayer(layer).on('tileerror', event => {
        if (!closed) tileError.value = event.error instanceof Error ? event.error.message : '天地图底图加载失败'
      }).addTo(view)
    }
  } catch (cause) {
    if (!closed) error.value = cause instanceof Error ? `地图预览失败：${cause.message}` : '地图预览失败'
  } finally {
    if (!closed) loading.value = false
  }
}, { flush: 'post' })
</script>

<template>
  <Modal :open="!!track" :title="`${track?.name ?? ''} · 轨迹地图`" :footer="null"
    width="min(820px, calc(100vw - 24px))" @cancel="emit('close')">
    <template v-if="track">
      <p>{{ (track.stats.distanceMeters / 1000).toFixed(2) }} km · {{ track.stats.pointCount }} 个轨迹点</p>
      <Alert v-if="error" type="error" show-icon :message="error">
        <template #action><Button size="small" @click="attempt++">重试</Button></template>
      </Alert>
      <Alert v-else-if="tileError" type="warning" show-icon :message="`${tileError}。轨迹仍可查看。`">
        <template #action><Button size="small" @click="attempt++">重试底图</Button></template>
      </Alert>
      <p v-if="loading" role="status">正在加载轨迹地图…</p>
      <div v-show="!error" ref="host" class="track-map" role="region" aria-label="扫墓轨迹地图" />
      <template v-if="track.waypoints?.length">
        <label class="waypoint-picker">路线标点 · {{ track.waypoints.length }} 个
          <select v-model="selected" @change="selected !== null && panToWaypoint?.(selected)">
            <option :value="null">点击地图标点，或在这里选择</option>
            <option v-for="(p, i) in track.waypoints" :key="i" :value="i">{{ i + 1 }}. {{ p.name || '未命名标点' }}</option>
          </select>
        </label>
        <WaypointMediaPreview v-if="detail" :point="detail" />
      </template>
      <p v-else>这条轨迹未保存标点。维护人员可在「编辑」中用原始 GPX 补录。</p>
    </template>
  </Modal>
</template>

<style scoped>
.track-map { height: clamp(220px, 52dvh, 500px); margin-top: 12px; background: #f0f3f5; }
.track-map :deep(.waypoint-pin) { display: grid; place-items: center; border: 2px solid white; border-radius: 50%; background: #6a337e; color: white; font: bold 12px/1 sans-serif; box-shadow: 0 1px 5px #444; }
.waypoint-picker { display: grid; gap: 5px; margin-top: 12px; }
.waypoint-picker select { width: 100%; min-height: 36px; }
</style>
