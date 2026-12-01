<script setup lang="ts">
import { ref, watch } from 'vue'
import { getWaypointMediaSource } from '../services/d1ApiService'
import type { TrackWaypoint, WaypointMedia } from '../types/member'

const props = defineProps<{ point: TrackWaypoint }>()
const selected = ref<WaypointMedia | null>(null)
const src = ref('')
const error = ref('')
const loading = ref(false)
watch(() => props.point, () => { selected.value = null })
watch(selected, async (media, _, onCleanup) => {
  const controller = new AbortController()
  let objectUrl = ''
  onCleanup(() => { controller.abort(); if (objectUrl.startsWith('blob:')) URL.revokeObjectURL(objectUrl) })
  src.value = ''
  error.value = ''
  loading.value = !!media
  if (!media) return
  try {
    let url: string
    if (media.assetId) url = await getWaypointMediaSource(media.assetId, controller.signal)
    else if (media.url && new URL(media.url).protocol === 'https:') url = media.url
    else throw new Error('此附件没有可预览的地址')
    if (controller.signal.aborted) {
      if (url.startsWith('blob:')) URL.revokeObjectURL(url)
      return
    }
    objectUrl = url
    src.value = url
  } catch (e) {
    if (!controller.signal.aborted) error.value = e instanceof Error ? e.message : '附件读取失败'
  } finally {
    if (!controller.signal.aborted) loading.value = false
  }
})
</script>
<template>
  <section class="waypoint-detail" aria-live="polite">
    <h4>{{ point.name || '未命名标点' }}</h4>
    <p v-if="point.description">{{ point.description }}</p>
    <p v-if="point.time">{{ point.time }}</p>
    <ul v-if="point.media.length">
      <li v-for="(item, i) in point.media" :key="i">
        <button v-if="item.url || item.assetId" type="button" @click="selected = item">
          {{ item.kind === 'video' ? '播放视频' : '查看照片' }}：{{ item.name }}{{ item.url ? '（外部链接）' : '' }}
        </button>
        <span v-else>{{ item.name }}（待维护人员补传）</span>
      </li>
    </ul>
    <p v-else>此标点没有照片或视频。</p>
    <p v-if="loading">正在读取附件…</p>
    <p v-if="error" role="alert">{{ error }}</p>
    <template v-if="src && selected">
      <img v-if="selected.kind === 'photo'" :src="src" :alt="selected.name" referrerpolicy="no-referrer" @error="error = '照片加载失败，请检查链接或重新上传。'" />
      <video v-else :key="src" :src="src" :aria-label="selected.name" controls playsinline preload="metadata" @error="error = '视频加载失败，可能是链接无效或浏览器不支持该编码。'" />
    </template>
    <button v-if="selected" type="button" @click="selected = null">关闭附件</button>
  </section>
</template>
<style scoped>
.waypoint-detail { overflow-wrap: anywhere; padding-top: 8px; }
.waypoint-detail p { white-space: pre-wrap; }
.waypoint-detail img, .waypoint-detail video { display: block; max-width: 100%; max-height: 48vh; margin: 8px 0; }
.waypoint-detail button { color: #1556a3; min-height: 36px; text-align: left; }
</style>
