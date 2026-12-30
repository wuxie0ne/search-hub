<script setup lang="ts">
import { computed } from "vue";
import { duration, time, type Collection } from "@/lib/proxy-schedule";
const props = defineProps<{ pool: Collection }>();
const isPublic = computed(() => props.pool.mode === "public");
</script>

<template>
  <div class="border-t px-5 py-3 text-xs num leading-5" style="color: var(--ink-secondary)">
    <div class="flex flex-wrap items-center gap-x-5 gap-y-1">
      <strong>每 {{ duration(pool.intervalSeconds) }}采集</strong>
      <span>本次采集 {{ time(pool.lastAttemptAt) }}</span>
      <span>下次采集 {{ time(pool.nextRefreshAt) }}</span>
      <span v-if="pool.refreshFailed">上次成功 {{ time(pool.lastSuccessAt) }}</span>
      <span v-if="isPublic && pool.checkTotal" aria-live="polite">
        已检测 {{ pool.checked }} / {{ pool.checkTotal }}
        <strong class="ml-2" style="color: var(--accent-hover)">通过 {{ pool.passed }} 个</strong>
      </span>
      <span v-else-if="isPublic && pool.refreshing">正在获取公开列表…</span>
    </div>
    <div
      v-if="isPublic"
      class="mt-2 grid grid-cols-2 gap-2 lg:grid-cols-4"
      aria-label="公开来源检测结果"
    >
      <div
        v-for="src in pool.sources"
        :key="src.name"
        class="rounded-lg px-3 py-2"
        style="background: var(--surface-subtle)"
      >
        <div class="font-semibold" style="color: var(--ink)">{{ src.name }}</div>
        <div v-if="src.count === null" style="color: var(--muted)">
          {{ pool.refreshing ? "正在获取…" : "待首次采集" }}
        </div>
        <div v-else-if="!src.count" style="color: var(--warn-ink)">来源不可用</div>
        <div v-else class="flex flex-wrap gap-x-3" style="color: var(--muted)">
          <span>{{ src.count }} 个候选</span>
          <span
            v-if="src.checked"
            :style="{ color: src.passed ? 'var(--accent-hover)' : undefined }"
            title="通过数 / 本来源已检测数，同一节点仅归入首次提供它的来源"
            >通过 {{ src.passed }} / {{ src.checked }}</span
          >
          <span v-else-if="src.checked === 0">{{ pool.refreshing ? "待检测" : "未抽取" }}</span>
        </div>
      </div>
    </div>
    <div
      v-if="pool.refreshing && pool.checkTotal"
      class="mt-2 h-1 overflow-hidden rounded-full"
      style="background: var(--border)"
    >
      <div
        role="progressbar"
        aria-label="公开代理检测进度"
        :aria-valuenow="pool.checked"
        :aria-valuemax="pool.checkTotal"
        class="h-full transition-all"
        :style="{
          width: (pool.checked / pool.checkTotal) * 100 + '%',
          background: 'var(--accent)'
        }"
      ></div>
    </div>
  </div>
</template>
