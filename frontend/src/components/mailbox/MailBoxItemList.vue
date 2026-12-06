<script setup>
import AiExtractInfo from '../AiExtractInfo.vue'
import { utcToLocalDate } from '../../utils'
import { useGlobalState } from '../../store'

defineProps({
  data: { type: Array, default: () => [] },
  multiActionMode: { type: Boolean, default: false },
  showEMailTo: { type: Boolean, default: true },
  compactMeta: { type: Boolean, default: false },
  previewLineClamp: { type: Number, default: 0 },
  itemClass: { type: Function, default: () => '' },
})

const emit = defineEmits(['clickRow'])
const { useUTCDate } = useGlobalState()
</script>

<template>
  <n-list hoverable clickable>
    <n-list-item
      v-for="row in data"
      :key="row.id"
      :class="itemClass(row)"
      @click="() => emit('clickRow', row)"
    >
      <template v-if="multiActionMode" #prefix>
        <n-checkbox v-model:checked="row.checked" @click.stop />
      </template>
      <n-thing :class="compactMeta ? 'mail-list-thing' : undefined" :title="compactMeta ? undefined : row.subject">
        <template v-if="compactMeta" #header>
          <n-ellipsis class="mail-list-title">{{ row.subject }}</n-ellipsis>
        </template>
        <template #description>
          <div :class="compactMeta ? 'mail-list-meta' : undefined">
            <n-tag type="info">ID: {{ row.id }}</n-tag>
            <n-tag type="info">{{ utcToLocalDate(row.created_at, useUTCDate) }}</n-tag>
            <n-tag type="info">
              <n-ellipsis :class="compactMeta ? 'mail-list-meta-text' : undefined" :style="compactMeta ? undefined : 'max-width: 240px;'">
                {{ showEMailTo ? 'FROM: ' + row.source : row.source }}
              </n-ellipsis>
            </n-tag>
            <n-tag v-if="showEMailTo" type="info">
              <n-ellipsis :class="compactMeta ? 'mail-list-meta-text' : undefined" :style="compactMeta ? undefined : 'max-width: 240px;'">
                TO: {{ row.address }}
              </n-ellipsis>
            </n-tag>
            <AiExtractInfo :metadata="row.metadata" compact />
          </div>
        </template>
        <n-ellipsis
          v-if="compactMeta && row.text && previewLineClamp > 0"
          :line-clamp="previewLineClamp"
          class="mail-list-preview"
          :tooltip="false"
        >
          {{ row.text }}
        </n-ellipsis>
      </n-thing>
    </n-list-item>
  </n-list>
</template>

<style scoped>
.overlay {
  width: 100%;
  height: 100%;
  z-index: 1000;
}

.overlay-dark-backgroud {
  background-color: rgba(255, 255, 255, 0.1);
}

.overlay-light-backgroud {
  background-color: rgba(0, 0, 0, 0.1);
}

.mail-list-scroll {
  overflow-y: auto;
  overflow-x: hidden;
  min-height: 60vh;
  max-height: 100vh;
}

.mail-list-thing,
.mail-list-title,
.mail-list-preview {
  min-width: 0;
  max-width: 100%;
}

.mail-list-thing,
.mail-list-preview {
  width: 100%;
}

.mail-list-thing :deep(.n-thing-main),
.mail-list-thing :deep(.n-thing-header),
.mail-list-thing :deep(.n-thing-header__title),
.mail-list-thing :deep(.n-thing-main__description),
.mail-list-thing :deep(.n-thing-main__content) {
  min-width: 0;
}

.mail-list-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
  min-width: 0;
  max-width: 100%;
}

.mail-list-meta :deep(.n-tag) {
  max-width: 100%;
}

.mail-list-meta-text {
  max-width: min(240px, 100%);
}

.mail-list-preview {
  display: -webkit-box;
  overflow-wrap: anywhere;
  opacity: 0.7;
}

:deep(.n-list-item__main) {
  min-width: 0;
}
</style>
