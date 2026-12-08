<template>
  <div
    :data-tone="tone"
    :class="[
      compact
        ? 'rounded-xl border border-slate-200/80 bg-white/70 px-3 py-2 dark:border-slate-700/60 dark:bg-slate-900/40'
        : 'rounded-xl border border-zinc-200 bg-white p-4 dark:border-zinc-800 dark:bg-zinc-900',
      $attrs.class,
    ]"
  >
    <div class="flex items-baseline justify-between gap-2">
      <p class="text-xs font-semibold text-zinc-800 dark:text-zinc-100 truncate">{{ label }}</p>
      <p :class="['text-xs font-bold tabular-nums shrink-0', styles.text]">{{ percentDisplay }}%</p>
    </div>
    <div class="mt-1.5 h-2 overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
      <div
        :class="['h-full rounded-full transition-[width] duration-500', styles.bar]"
        :style="{ width: `${ratio * 100}%` }"
      ></div>
    </div>
    <div class="mt-1 flex items-center justify-between text-[11px] font-mono tabular-nums text-zinc-500 dark:text-zinc-400">
      <span>{{ formattedUsed }} / {{ formattedLimit }}{{ unit ? ` ${unit}` : '' }}</span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'

export type UsageMeterTone = 'ok' | 'warning' | 'danger'

const props = withDefaults(
  defineProps<{
    label: string
    used: number
    limit: number
    unit?: string
    warningAt?: number
    dangerAt?: number
    percentOverride?: number | null
    compact?: boolean
    fractionDigits?: number
  }>(),
  {
    unit: '',
    warningAt: 0.7,
    dangerAt: 0.85,
    percentOverride: null,
    compact: false,
    fractionDigits: 1,
  },
)

const TONE: Record<UsageMeterTone, { bar: string; text: string }> = {
  ok: { bar: 'bg-indigo-500', text: 'text-indigo-600 dark:text-indigo-400' },
  warning: { bar: 'bg-amber-500', text: 'text-amber-600 dark:text-amber-400' },
  danger: { bar: 'bg-rose-500', text: 'text-rose-600 dark:text-rose-400' },
}

const ratio = computed(() => {
  if (props.limit <= 0) return 1
  return Math.min(1, Math.max(0, props.used / props.limit))
})

const tone = computed<UsageMeterTone>(() => {
  if (props.limit <= 0) return 'danger'
  const value = props.used / props.limit
  if (value >= props.dangerAt) return 'danger'
  if (value >= props.warningAt) return 'warning'
  return 'ok'
})

const styles = computed(() => TONE[tone.value])
const percentDisplay = computed(() =>
  typeof props.percentOverride === 'number' && Number.isFinite(props.percentOverride)
    ? props.percentOverride
    : Math.round(ratio.value * 100),
)
const formatMetric = (n: number) =>
  Number.isFinite(n) ? n.toFixed(props.fractionDigits) : '0'
const formattedUsed = computed(() => formatMetric(props.used))
const formattedLimit = computed(() => formatMetric(props.limit))
</script>
