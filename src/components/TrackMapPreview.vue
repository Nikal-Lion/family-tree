<script setup lang="ts">
import { ref, watch } from 'vue'
import { Alert, Button, Modal } from 'ant-design-vue'
import type { Map as LeafletMap } from 'leaflet'
import { trackMapPath } from '../services/trackService'
import type { Track } from '../types/member'

const props = defineProps<{ track?: Track }>()
const emit = defineEmits<{ close: [] }>()
const host = ref<HTMLDivElement | null>(null)
const attempt = ref(0)
const error = ref('')
const tileError = ref('')
const loading = ref(false)

watch([host, () => props.track?.points, attempt], async ([element, points], _, onCleanup) => {
  if (!element || !points) return
  let closed = false
  let map: LeafletMap | undefined
  let resize: ResizeObserver | undefined
  onCleanup(() => {
    closed = true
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
    </template>
  </Modal>
</template>

<style scoped>
.track-map { height: clamp(220px, 52dvh, 500px); margin-top: 12px; background: #f0f3f5; }
</style>
