<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import { request } from "@/api";
import AppIcon from "@/components/AppIcon.vue";
import StatusBadge from "@/components/StatusBadge.vue";

type TraceKind = "search" | "fetch" | "snapshot";
type BadgeTone = "ok" | "warn" | "danger" | "info" | "muted";

interface ReadTraceRow {
  seq: number;
  time: string;
  kind: TraceKind;
  requestId: string;
  searchId?: string;
  status: string;
  latencyMs: number;
  cacheHit?: boolean;
  errorCode?: string;
  source?: string;
}

const props = withDefaults(defineProps<{ autoRefreshMs?: number }>(), { autoRefreshMs: 15_000 });

const reads = ref<ReadTraceRow[]>([]);
const loading = ref(false);
const loaded = ref(false);
const errorMessage = ref("");
let timer: ReturnType<typeof setInterval> | null = null;

const kindLabels: Record<TraceKind, string> = {
  search: "检索",
  fetch: "抓取",
  snapshot: "快照"
};

const counts = computed(() => {
  const totals = { search: 0, fetch: 0, snapshot: 0 };
  for (const read of reads.value) totals[read.kind] += 1;
  return totals;
});

const averageLatency = computed(() => {
  if (!reads.value.length) return 0;
  const sum = reads.value.reduce((acc, read) => acc + read.latencyMs, 0);
  return Math.round(sum / reads.value.length);
});

const failureCount = computed(
  () => reads.value.filter((read) => Boolean(read.errorCode) || read.status !== "ok").length
);

function kindLabel(kind: TraceKind): string {
  return kindLabels[kind] ?? kind;
}

function statusTone(read: ReadTraceRow): BadgeTone {
  if (read.errorCode) return "danger";
  if (read.status !== "ok") return "warn";
  if (read.cacheHit) return "info";
  return "ok";
}

function formatTime(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleTimeString();
}

function formatLatency(ms: number): string {
  return ms >= 1_000 ? `${(ms / 1_000).toFixed(2)}s` : `${ms}ms`;
}

function sourceTitle(read: ReadTraceRow): string {
  const parts = [read.source, read.errorCode].filter(Boolean);
  return parts.length ? parts.join(" · ") : "无来源信息";
}

async function load(): Promise<void> {
  loading.value = true;
  try {
    const body = await request<{ reads?: ReadTraceRow[] }>("/api/admin/v1/logs/reads");
    reads.value = Array.isArray(body.reads) ? body.reads : [];
    errorMessage.value = "";
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : "读取追踪加载失败";
  } finally {
    loading.value = false;
    loaded.value = true;
  }
}

onMounted(() => {
  void load();
  if (props.autoRefreshMs > 0) {
    timer = setInterval(() => void load(), props.autoRefreshMs);
  }
});

onUnmounted(() => {
  if (timer) clearInterval(timer);
  timer = null;
});
</script>

<template>
  <section class="panel flex flex-col gap-3 p-4">
    <div class="flex flex-wrap items-start justify-between gap-3">
      <div class="flex min-w-0 flex-col gap-1">
        <div class="flex flex-wrap items-center gap-2">
          <h3 class="m-0 text-[14px] font-semibold">读取追踪</h3>
          <StatusBadge tone="muted" :label="`${reads.length} 条`" />
          <StatusBadge v-if="failureCount" tone="warn" :label="`${failureCount} 条失败`" />
        </div>
        <p class="m-0 text-[11.5px] leading-relaxed" style="color: var(--muted)">
          近 200 条检索 / 抓取 / 快照诊断，已脱敏，不含查询词、URL、密钥与完整检索 ID；请求 ID
          用于与请求日志对照。
        </p>
      </div>
      <button type="button" class="btn btn-sm" :disabled="loading" @click="load">
        <AppIcon name="refresh" :size="13" />
        {{ loading ? "刷新中" : "刷新" }}
      </button>
    </div>

    <div
      v-if="errorMessage"
      class="rounded-xl border px-4 py-3 text-[12.5px] leading-relaxed"
      style="background: var(--danger-bg); border-color: var(--danger); color: var(--danger-ink)"
    >
      <strong>加载失败：</strong>{{ errorMessage }}
    </div>

    <div v-if="reads.length" class="flex flex-wrap gap-2 text-[11.5px]">
      <span class="cap-chip">检索 {{ counts.search }}</span>
      <span class="cap-chip">抓取 {{ counts.fetch }}</span>
      <span class="cap-chip">快照 {{ counts.snapshot }}</span>
      <span class="cap-chip">平均 {{ formatLatency(averageLatency) }}</span>
    </div>

    <div v-if="reads.length" class="max-h-[360px] overflow-y-auto pr-1">
      <table class="w-full border-collapse text-[12px]">
        <thead>
          <tr class="text-left text-[10.5px] uppercase tracking-wide" style="color: var(--muted)">
            <th class="py-1.5 pr-2 font-medium">时间</th>
            <th class="py-1.5 pr-2 font-medium">类型</th>
            <th class="py-1.5 pr-2 font-medium">状态</th>
            <th class="py-1.5 pr-2 font-medium">耗时</th>
            <th class="py-1.5 pr-2 font-medium">请求 ID</th>
            <th class="py-1.5 pr-2 font-medium">关联检索</th>
            <th class="py-1.5 font-medium">来源 / 错误码</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="read in reads"
            :key="read.seq"
            class="border-t"
            style="border-color: var(--border)"
          >
            <td class="num py-1.5 pr-2 whitespace-nowrap" style="color: var(--muted)">
              {{ formatTime(read.time) }}
            </td>
            <td class="py-1.5 pr-2 whitespace-nowrap">{{ kindLabel(read.kind) }}</td>
            <td class="py-1.5 pr-2 whitespace-nowrap">
              <StatusBadge :tone="statusTone(read)" :label="read.status" />
            </td>
            <td class="num py-1.5 pr-2 whitespace-nowrap">{{ formatLatency(read.latencyMs) }}</td>
            <td class="mono py-1.5 pr-2 truncate" :title="read.requestId">
              {{ read.requestId }}
            </td>
            <td class="mono py-1.5 pr-2 truncate" :title="read.searchId ?? '无关联检索'">
              {{ read.searchId ?? "—" }}
            </td>
            <td class="mono py-1.5 truncate" :title="sourceTitle(read)">
              {{ read.source ?? "—" }}
              <span v-if="read.errorCode" style="color: var(--danger-ink)">
                {{ read.errorCode }}
              </span>
            </td>
          </tr>
        </tbody>
      </table>
    </div>

    <div
      v-else-if="loaded"
      class="rounded-lg border px-4 py-8 text-center text-[12.5px]"
      style="color: var(--muted); background: var(--surface-subtle)"
    >
      暂无检索或读取诊断；发起一次搜索或抓取后这里会出现脱敏记录。
    </div>
    <div v-else class="text-[12.5px]" style="color: var(--muted)">正在加载读取追踪…</div>
  </section>
</template>
