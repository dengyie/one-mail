<script setup>
defineProps({
  codes: { type: Array, default: () => [] },
  codesLoading: { type: Boolean, default: false },
  freshnessMinutes: { type: Number, default: 10 },
  freshnessOptions: { type: Array, default: () => [] },
  fmtTime: { type: Function, required: true },
})

const emit = defineEmits(['update:freshnessMinutes', 'copyCode'])
</script>

<template>
  <div
    v-if="codes.length || codesLoading"
    class="rounded-2xl border border-emerald-200/60 dark:border-emerald-800/40 bg-emerald-50/60 dark:bg-emerald-950/20 p-5 space-y-3"
  >
    <div class="flex items-center justify-between flex-wrap gap-2">
      <div class="flex items-center gap-2">
        <span class="w-2 h-2 rounded-full bg-emerald-500 animate-pulse"></span>
        <div class="text-sm font-semibold text-emerald-700 dark:text-emerald-400">
          近 {{ freshnessMinutes < 60 ? `${freshnessMinutes} 分钟` : (freshnessMinutes === 60 ? '1 小时' : '24 小时') }}验证码
        </div>
        <n-spin v-if="codesLoading" :size="14" />
      </div>
      <div class="flex items-center gap-1.5 text-xs">
        <button
          v-for="opt in freshnessOptions"
          :key="opt.value"
          type="button"
          class="px-2.5 py-1 rounded-lg transition-colors cursor-pointer"
          :class="freshnessMinutes === opt.value
            ? 'bg-emerald-600 text-white font-medium shadow-2xs'
            : 'text-emerald-700 dark:text-emerald-400 bg-white/70 dark:bg-zinc-900/60 hover:bg-emerald-100/70 border border-emerald-200/60 dark:border-emerald-800/40'"
          @click="emit('update:freshnessMinutes', opt.value)"
        >
          {{ opt.label }}
        </button>
      </div>
    </div>

    <div v-if="codes.length" class="grid gap-2 sm:grid-cols-2">
      <button
        v-for="(c, i) in codes"
        :key="i"
        type="button"
        class="text-left px-4 py-3 rounded-xl bg-white dark:bg-zinc-900/70 border border-emerald-200/70 dark:border-emerald-800/40 hover:border-emerald-400 dark:hover:border-emerald-500 transition-all cursor-pointer shadow-2xs hover:shadow-xs group"
        @click="emit('copyCode', c.code)"
      >
        <div class="flex items-center justify-between gap-3">
          <span class="text-xl font-mono font-bold tracking-widest text-emerald-600 dark:text-emerald-400 group-hover:scale-105 transition-transform origin-left">
            {{ c.code }}
          </span>
          <span class="text-[10px] text-zinc-400 font-mono shrink-0">{{ fmtTime(c.received_at) }}</span>
        </div>
        <div class="text-xs text-zinc-500 dark:text-zinc-400 truncate mt-1">{{ c.from_addr }} · {{ c.subject }}</div>
      </button>
    </div>
    <div v-else-if="!codesLoading" class="text-xs text-emerald-600/70 dark:text-emerald-400/70 py-1">
      该时间窗口内暂未收到包含验证码的邮件
    </div>
  </div>
</template>
