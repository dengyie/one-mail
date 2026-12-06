<script setup>
import MailIcon from '../ui/MailIcon.vue'

defineProps({
  scopeLabel: { type: String, default: '' },
  emailCount: { type: Number, default: 0 },
})

const searchQuery = defineModel('searchQuery', { type: String, default: '' })
const statusFilter = defineModel('statusFilter', { type: String, default: 'all' })
</script>

<template>
  <div class="flex items-center justify-between flex-wrap gap-2.5 px-1">
    <div class="flex items-center gap-2 flex-wrap">
      <n-input v-model:value="searchQuery" placeholder="搜索主题、发件人或内容..." clearable size="small" class="w-60">
        <template #prefix><span class="text-zinc-400 text-xs"><MailIcon name="search" :size="16" /></span></template>
      </n-input>
      <div class="flex items-center rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/60 p-0.5 text-xs">
        <button
          type="button"
          class="px-2.5 py-1 rounded-md transition-colors cursor-pointer"
          :class="statusFilter === 'all' ? 'bg-zinc-100 dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 font-medium' : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-200'"
          @click="statusFilter = 'all'"
        >全部</button>
        <button
          type="button"
          class="px-2.5 py-1 rounded-md transition-colors cursor-pointer"
          :class="statusFilter === 'unread' ? 'bg-zinc-100 dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 font-medium' : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-200'"
          @click="statusFilter = 'unread'"
        >未读</button>
        <button
          type="button"
          class="px-2.5 py-1 rounded-md transition-colors cursor-pointer"
          :class="statusFilter === 'starred' ? 'bg-zinc-100 dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100 font-medium' : 'text-zinc-500 hover:text-zinc-900 dark:hover:text-zinc-200'"
          @click="statusFilter = 'starred'"
        ><MailIcon name="star" :size="13" /> 星标</button>
      </div>
    </div>

    <div class="flex items-center gap-2 text-xs text-zinc-500 dark:text-zinc-400 font-mono">
      <span>{{ scopeLabel }}</span>
      <span class="text-zinc-300 dark:text-zinc-600">·</span>
      <span>{{ emailCount }} 封</span>
    </div>
  </div>
</template>
