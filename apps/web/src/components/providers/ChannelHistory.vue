<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { request } from "@/api";
import AppIcon from "@/components/AppIcon.vue";

interface Bucket {
  attempts: number;
  success: number;
}
interface HistoryRow extends Bucket {
  provider: string;
  empty: number;
  failure: number;
  limited: number;
  timeout: number;
  successRate: number | null;
  availability: number | null;
  avgLatencyMs: number | null;
  p95LatencyMs: number | null;
  lastAttemptAt: string | null;
  lastSuccessAt: string | null;
  trend: Bucket[];
}
interface Report {
  generatedAt: string;
  since: string;
  retentionDays: number;
  providers: HistoryRow[];
}
const props = defineProps<{ providers: { id: string; name: string }[] }>();
const windows = [
  { id: "1h", name: "近 1 小时" },
  { id: "24h", name: "近 24 小时" },
  { id: "7d", name: "近 7 天" }
];
const period = ref("24h");
const report = ref<Report | null>(null);
const loading = ref(false);
const error = ref(false);
const rows = computed(() =>
  (report.value?.providers ?? [])
    .map((row) => ({
      ...row,
      name: props.providers.find((p) => p.id === row.provider)?.name ?? row.provider
    }))
    .sort((a, b) => b.attempts - a.attempts)
);
const total = computed(() => rows.value.reduce((n, row) => n + row.attempts, 0));
function percent(value: number | null) {
  return value === null ? "—" : `${Number((value * 100).toFixed(1))}%`;
}
function time(iso: string | null) {
  return iso
    ? new Date(iso).toLocaleString("zh-CN", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false
      })
    : "—";
}
function interval(index: number) {
  if (!report.value) return "";
  const start = Date.parse(report.value.since);
  const width = (Date.parse(report.value.generatedAt) - start) / 12;
  return time(new Date(start + index * width).toISOString());
}
async function load(id: string) {
  loading.value = true;
  error.value = false;
  try {
    const data = await request<Report>("/api/admin/v1/providers/history?window=" + id);
    report.value = data;
    period.value = id;
  } catch {
    error.value = true;
  } finally {
    loading.value = false;
  }
}
onMounted(() => load(period.value));
</script>

<template>
  <section class="panel overflow-hidden" :aria-busy="loading">
    <div class="flex flex-wrap items-center justify-between gap-3 p-5">
      <div>
        <h2 class="m-0 text-[15.5px] font-semibold">渠道历史状态</h2>
        <div v-if="report" class="mt-1 text-xs num" style="color: var(--muted)">
          {{ time(report.since) }} – {{ time(report.generatedAt) }} · {{ total }} 次尝试 · 日志保留
          {{ report.retentionDays }} 天
        </div>
      </div>
      <div class="flex flex-wrap items-center gap-1.5">
        <button
          v-for="item in windows"
          :key="item.id"
          class="btn btn-sm"
          :class="period === item.id ? 'btn-primary' : 'btn-ghost'"
          :aria-pressed="period === item.id"
          :disabled="loading"
          @click="load(item.id)"
        >
          {{ item.name }}
        </button>
        <button
          class="btn btn-sm"
          title="刷新历史状态"
          aria-label="刷新历史状态"
          :disabled="loading"
          @click="load(period)"
        >
          <AppIcon name="refresh" :size="14" />
        </button>
      </div>
    </div>
    <p v-if="error" role="alert" class="m-0 px-5 pb-4 text-sm" style="color: var(--danger-ink)">
      加载失败，请刷新重试。{{ report ? "当前保留上次数据。" : "" }}
    </p>
    <div v-if="!report && loading" class="p-5 text-sm">正在汇总历史查询…</div>
    <div
      v-else-if="report && !total"
      class="border-t px-5 py-12 text-center text-sm"
      style="color: var(--muted)"
    >
      这段时间没有可统计的渠道尝试。可切换时间范围或在搜索工作台发起查询。
    </div>
    <div v-else-if="report" class="overflow-x-auto">
      <table class="data-table provider-stats num whitespace-nowrap">
        <thead>
          <tr>
            <th>渠道</th>
            <th>尝试</th>
            <th>可用率</th>
            <th>有结果率</th>
            <th>有结果 / 空</th>
            <th>失败 / 超时</th>
            <th>限流</th>
            <th>平均 / P95 (ms)</th>
            <th>最近有结果</th>
            <th>有结果率趋势</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in rows" :key="row.provider" :class="{ unsampled: !row.attempts }">
            <td data-label="渠道" class="font-semibold">{{ row.name }}</td>
            <td data-label="尝试">{{ row.attempts }}</td>
            <template v-if="row.attempts">
              <td
                data-label="可用率"
                class="font-medium"
                :style="{ color: row.failure + row.timeout ? 'var(--warn-ink)' : 'var(--ok-ink)' }"
              >
                {{ percent(row.availability) }}
              </td>
              <td data-label="有结果率">{{ percent(row.successRate) }}</td>
              <td data-label="有结果 / 空">{{ row.success }} / {{ row.empty }}</td>
              <td
                data-label="失败 / 超时"
                :style="{ color: row.failure + row.timeout ? 'var(--danger-ink)' : '' }"
              >
                {{ row.failure }} / {{ row.timeout }}
              </td>
              <td data-label="限流">{{ row.limited }}</td>
              <td data-label="平均 / P95 (ms)">{{ row.avgLatencyMs }} / {{ row.p95LatencyMs }}</td>
              <td data-label="最近有结果" :title="'最近尝试 ' + time(row.lastAttemptAt)">
                {{ time(row.lastSuccessAt) }}
              </td>
            </template>
            <td data-label="" v-else colspan="7" style="color: var(--muted)">暂无样本</td>
            <td data-label="有结果率趋势">
              <div class="flex items-center gap-0.5">
                <span
                  v-for="(bucket, i) in row.trend"
                  :key="i"
                  class="h-5 w-1.5 rounded-sm"
                  :title="
                    interval(i) +
                    ' 起 · ' +
                    (bucket.attempts
                      ? bucket.success + ' / ' + bucket.attempts + ' 次有结果'
                      : '无样本')
                  "
                  :style="{
                    background: !bucket.attempts
                      ? 'var(--border)'
                      : bucket.success === 0
                        ? 'var(--danger)'
                        : bucket.success === bucket.attempts
                          ? 'var(--accent)'
                          : 'var(--warn)'
                  }"
                ></span>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
    <div class="border-t px-5 py-3 text-xs leading-6" style="color: var(--muted)">
      可用率包含空结果，限流计入失败。按历史查询中的渠道尝试统计，排除缓存命中和跳过的调用。
      <div class="flex flex-wrap items-center gap-x-3">
        <span>趋势按时间从左至右等分为 12 段</span>
        <span
          v-for="item in [
            ['accent', '全部有结果'],
            ['warn', '部分有结果'],
            ['danger', '均无结果'],
            ['border', '无样本']
          ]"
          :key="item[0]"
          class="inline-flex items-center gap-1"
        >
          <i class="h-2 w-2 rounded-sm" :style="{ background: 'var(--' + item[0] + ')' }"></i
          >{{ item[1] }}
        </span>
      </div>
    </div>
  </section>
</template>
