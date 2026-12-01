<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { Alert, Button } from 'ant-design-vue'
import { selectedMedia, type DraftWaypoint } from '../services/waypointDraft'
import { MAX_MEDIA_PER_TRACK, MAX_MEDIA_PER_WAYPOINT } from '../services/waypointMedia'

const points = defineModel<DraftWaypoint[]>({ required: true })
defineProps<{ disabled: boolean }>()
const selected = ref(0)
const point = computed(() => points.value[selected.value])
const error = ref('')
watch(() => points.value.length, n => { if (selected.value >= n) selected.value = 0 })

function choose(event: Event, matchNames: boolean) {
  const input = event.target as HTMLInputElement
  const files = Array.from(input.files ?? [])
  input.value = ''
  error.value = ''
  if (!files.length) return
  try {
    const next = points.value.map(p => ({ ...p, media: [...p.media] }))
    for (const file of files) {
      const item = selectedMedia(file)
      const sameName = (name: string) => name.normalize('NFC') === item.name.normalize('NFC')
      if (matchNames) {
        const matches = next.flatMap(p => p.media.flatMap((m, i) =>
          !m.file && !m.url && !m.assetId && m.kind === item.kind && sameName(m.name) ? [{ p, i }] : []))
        if (matches.length !== 1) throw new Error(`「${file.name}」没有唯一匹配的待补文件，请选中对应标点后单独添加。`)
        matches[0].p.media[matches[0].i] = item
      } else {
        const p = next[selected.value]
        const existing = p.media.findIndex(m => m.kind === item.kind && sameName(m.name))
        if (existing < 0) p.media.push(item)
        else p.media[existing] = item
      }
    }
    if (next.some(p => p.media.length > MAX_MEDIA_PER_WAYPOINT) || next.reduce((n, p) => n + p.media.length, 0) > MAX_MEDIA_PER_TRACK) {
      throw new Error(`每个标点最多 ${MAX_MEDIA_PER_WAYPOINT} 个附件，整条轨迹最多 ${MAX_MEDIA_PER_TRACK} 个。`)
    }
    points.value = next
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : '无法添加附件'
  }
}

function remove(index: number) {
  points.value = points.value.map((p, i) => i === selected.value ? { ...p, media: p.media.filter((_, n) => n !== index) } : p)
}
</script>
<template>
  <fieldset v-if="point" class="waypoint-editor" :disabled="disabled">
    <legend>标点与附件 · {{ points.length }} 个标点</legend>
    <label>选择标点
      <select v-model="selected">
        <option v-for="(p, i) in points" :key="i" :value="i">{{ i + 1 }}. {{ p.name || '未命名标点' }}</option>
      </select>
    </label>
    <p v-if="point.description">{{ point.description }}</p>
    <ul v-if="point.media.length">
      <li v-for="(m, i) in point.media" :key="i">
        {{ m.name }} · {{ m.file ? '待上传' : m.assetId ? '已上传' : m.url ? '外部链接' : '待补文件' }}
        <Button size="small" type="link" danger :disabled="disabled" @click="remove(i)">移除关联</Button>
      </li>
    </ul>
    <label>给此标点添加或替换附件
      <input type="file" multiple accept=".jpg,.jpeg,.png,.webp,.mp4,.mov,.webm" @change="choose($event, false)" />
    </label>
    <label v-if="points.some(p => p.media.some(m => !m.file && !m.assetId && !m.url))">按文件名批量匹配待补附件
      <input type="file" multiple accept=".jpg,.jpeg,.png,.webp,.mp4,.mov,.webm" @change="choose($event, true)" />
    </label>
    <small>每个附件最多 50 MiB。轨迹包请先解压；保存时分片上传，保留原始文件用于备份。</small>
    <Alert v-if="error" type="error" show-icon :message="error" />
  </fieldset>
</template>
<style scoped>
.waypoint-editor { display: grid; gap: 10px; padding: 12px; margin: 0 0 16px; border: 1px solid #d0d5dd; border-radius: 6px; min-width: 0; }
.waypoint-editor legend { width: auto; font-size: 1rem; }
.waypoint-editor label { display: grid; gap: 4px; }
.waypoint-editor select, .waypoint-editor input { width: 100%; min-width: 0; }
.waypoint-editor p, .waypoint-editor li { overflow-wrap: anywhere; }
</style>
