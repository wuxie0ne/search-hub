<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { request } from "@/api";
import AppIcon from "@/components/AppIcon.vue";
import StatusBadge from "@/components/StatusBadge.vue";

interface QualityCount {
  code: string;
  count: number;
}

interface QualitySummary {
  generatedAt: string;
  cache: { entries: number; expired: number; evictions: number; misses: number } | null;
  coalesced: number;
  capacity: number;
  sampled: number;
  searches: {
    total: number;
    success: number;
    partial: number;
    empty: number;
    failure: number;
    cacheHits: number;
    cacheHitRate: number;
    repeated: number;
    similar: number;
    attempts: number;
    retries: number;
    refinements: number;
    attemptFailures: number;
    avgResults: number;
    deduplicated: number;
    avgLatencyMs: number;
    p95LatencyMs: number;
  };
  reads: {
    total: number;
    failed: number;
    cacheHits: number;
    empty: number;
    problemNotes: number;
    avgLength: number;
    problemCodes: QualityCount[];
  };
  snapshots: { total: number; miss: number; provider: number; fetch: number };
  attemptCodes: QualityCount[];
}

const props = withDefaults(defineProps<{ defaultOpen?: boolean }>(), { defaultOpen: false });

const open = ref(props.defaultOpen);
const loading = ref(false);
const loaded = ref(false);
const errorMessage = ref("");
const summary = ref<QualitySummary | null>(null);

const searches = computed(() => summary.value?.searches);
const reads = computed(() => summary.value?.reads);
const snapshots = computed(() => summary.value?.snapshots);
const problemCodes = computed(() => reads.value?.problemCodes ?? []);
const attemptCodes = computed(() => summary.value?.attemptCodes ?? []);
const generatedAt = computed(() => {
  const value = summary.value?.generatedAt;
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleTimeString();
});

function formatMs(ms: number): string {
  return ms >= 1_000 ? `${(ms / 1_000).toFixed(2)}s` : `${ms}ms`;
}

function rate(part: number, total: number): string {
  return total ? `${Math.round((part / total) * 100)}%` : "0%";
}

async function load(): Promise<void> {
  loading.value = true;
  try {
    summary.value = await request<QualitySummary>("/api/admin/v1/logs/quality");
    errorMessage.value = "";
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : "质量诊断加载失败";
  } finally {
    loading.value = false;
    loaded.value = true;
  }
}

function toggle(): void {
  open.value = !open.value;
  if (open.value && !loaded.value) void load();
}

onMounted(() => {
  void load();
});
</script>

<template>
  <section class="panel flex flex-col gap-2 p-4">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <button
        type="button"
        class="flex min-w-0 items-center gap-2 bg-transparent text-left"
        :aria-expanded="open"
        @click="toggle"
      >
        <span class="text-[11px]" style="color: var(--muted)">{{ open ? "▾" : "▸" }}</span>
        <h3 class="m-0 text-[14px] font-semibold">质量诊断</h3>
        <StatusBadge v-if="searches" tone="muted" :label="`采样 ${summary?.sampled ?? 0}`" />
        <span v-if="searches" class="text-[11.5px]" style="color: var(--muted)">
          检索 {{ searches.total }} · 空 {{ searches.empty }} · 失败 {{ searches.failure }} · p95
          {{ formatMs(searches.p95LatencyMs) }}
        </span>
      </button>
      <button type="button" class="btn btn-sm" :disabled="loading" @click="load">
        <AppIcon name="refresh" :size="13" />
        {{ loading ? "刷新中" : "刷新" }}
      </button>
    </div>

    <p class="m-0 text-[11px] leading-relaxed" style="color: var(--muted)">
      内存滚动最近 {{ summary?.capacity ?? 200 }} 条；查询与范围仅保留键控哈希，不含原文、URL
      或主机名。
    </p>

    <div
      v-if="errorMessage"
      class="rounded-lg border px-3 py-2 text-[12px]"
      style="background: var(--danger-bg); border-color: var(--danger); color: var(--danger-ink)"
    >
      加载失败：{{ errorMessage }}
    </div>

    <div v-show="open" class="flex flex-col gap-3">
      <div v-if="searches" class="grid grid-cols-2 gap-2 text-[11.5px] sm:grid-cols-4">
        <div class="cap-chip">检索 {{ searches.total }}</div>
        <div class="cap-chip">成功 {{ searches.success }}</div>
        <div class="cap-chip">部分 {{ searches.partial }}</div>
        <div class="cap-chip">空结果 {{ searches.empty }}</div>
        <div class="cap-chip">失败 {{ searches.failure }}</div>
        <div class="cap-chip">重试 {{ searches.retries }}</div>
        <div class="cap-chip">精化 {{ searches.refinements }}</div>
        <div class="cap-chip">尝试失败 {{ searches.attemptFailures }}</div>
        <div class="cap-chip">缓存 {{ rate(searches.cacheHits, searches.total) }}</div>
        <div class="cap-chip">重复 {{ searches.repeated }}</div>
        <div class="cap-chip">相似 {{ searches.similar }}</div>
        <div class="cap-chip">p95 {{ formatMs(searches.p95LatencyMs) }}</div>
      </div>

      <div v-if="summary" class="text-xs" style="color: var(--muted)">
        当前进程 · 并发合并 {{ summary.coalesced }} 次 ·
        <template v-if="summary.cache"
          >缓存 {{ summary.cache.entries }} 项 · 未命中 {{ summary.cache.misses }} 次 · 过期
          {{ summary.cache.expired }} 项 · 淘汰 {{ summary.cache.evictions }} 项</template
        >
        <template v-else>搜索缓存未启用</template>
      </div>

      <div v-if="reads" class="flex flex-col gap-1.5 text-[11.5px]">
        <div class="flex flex-wrap gap-2">
          <span class="cap-chip">读取 {{ reads.total }}</span>
          <span class="cap-chip">失败 {{ reads.failed }}</span>
          <span class="cap-chip">空正文 {{ reads.empty }}</span>
          <span class="cap-chip">缓存 {{ rate(reads.cacheHits, reads.total) }}</span>
          <span class="cap-chip">问题 {{ reads.problemNotes }}</span>
          <span class="cap-chip">平均 {{ reads.avgLength }} 字</span>
        </div>
        <div class="flex flex-wrap items-center gap-1.5">
          <span class="text-[11px]" style="color: var(--muted)">读取问题码</span>
          <StatusBadge
            v-for="item in problemCodes"
            :key="item.code"
            tone="warn"
            :label="`${item.code} ×${item.count}`"
          />
          <span v-if="!problemCodes.length" class="text-[11px]" style="color: var(--muted)"
            >无</span
          >
        </div>
        <div class="flex flex-wrap items-center gap-1.5">
          <span class="text-[11px]" style="color: var(--muted)">尝试错误码</span>
          <StatusBadge
            v-for="item in attemptCodes"
            :key="item.code"
            tone="danger"
            :label="`${item.code} ×${item.count}`"
          />
          <span v-if="!attemptCodes.length" class="text-[11px]" style="color: var(--muted)"
            >无</span
          >
        </div>
      </div>

      <div v-if="snapshots" class="flex flex-wrap gap-2 text-[11.5px]">
        <span class="cap-chip">快照 {{ snapshots.total }}</span>
        <span class="cap-chip">未命中 {{ snapshots.miss }}</span>
        <span class="cap-chip">服务商 {{ snapshots.provider }}</span>
        <span class="cap-chip">抓取 {{ snapshots.fetch }}</span>
        <span class="cap-chip">更新 {{ generatedAt }}</span>
      </div>

      <div v-if="!loaded" class="text-[12px]" style="color: var(--muted)">正在加载质量诊断…</div>
      <div
        v-else-if="!summary || !summary.searches.total"
        class="rounded-lg border px-3 py-4 text-center text-[12px]"
        style="color: var(--muted); background: var(--surface-subtle)"
      >
        暂无采样；产生检索、抓取或快照流量后这里会出现脱敏质量指标。
      </div>
    </div>
  </section>
</template>
