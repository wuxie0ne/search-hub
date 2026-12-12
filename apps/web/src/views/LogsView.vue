<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { request } from "@/api";
import QualityStats from "@/components/QualityStats.vue";
import ReadTrace from "@/components/ReadTrace.vue";
import AppIcon from "@/components/AppIcon.vue";
import StatusBadge from "@/components/StatusBadge.vue";
import UiDrawer from "@/components/ui/UiDrawer.vue";
import { toast } from "@/composables/useFeedback";

interface AttemptRecord {
  provider: string;
  status: string;
  latencyMs: number;
  resultCount: number;
  errorCode?: string;
  errorMessage?: string;
}

interface LogItem {
  id: string;
  requestId: string;
  apiTokenId: string | null;
  query: string | null;
  strategy: string;
  intent: string;
  status: "success" | "partial" | "empty" | "error";
  providersUsed: string[];
  resultCount: number;
  cacheHit: boolean;
  latencyMs: number;
  attempts: AttemptRecord[];
  errorCode: string | null;
  createdAt: string;
}

const logs = ref<LogItem[]>([]);
const loading = ref(false);
const statusFilter = ref("all");
const keyword = ref("");
const selected = ref<LogItem | null>(null);

const filtered = computed(() => {
  const q = keyword.value.trim().toLowerCase();
  return logs.value.filter((item) => {
    if (statusFilter.value !== "all" && item.status !== statusFilter.value) return false;
    if (!q) return true;
    return (item.query ?? "").toLowerCase().includes(q) || item.requestId.toLowerCase().includes(q);
  });
});

function statusTone(status: LogItem["status"]) {
  if (status === "success") return "ok" as const;
  if (status === "partial" || status === "empty") return "warn" as const;
  return "danger" as const;
}

async function load() {
  loading.value = true;
  try {
    const res = await request<{ logs: LogItem[] }>("/api/admin/v1/logs?limit=150");
    logs.value = res.logs;
  } catch (err) {
    toast.error(err instanceof Error ? err.message : "Failed to load logs");
  } finally {
    loading.value = false;
  }
}

onMounted(load);
</script>

<template>
  <div class="panel flex flex-col gap-4 p-5">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="flex flex-wrap items-center gap-2.5">
        <input
          v-model="keyword"
          class="field field-sm w-[240px]"
          placeholder="搜索关键词或 Request ID..."
        />
        <select v-model="statusFilter" class="field field-sm w-[150px]">
          <option value="all">全部状态</option>
          <option value="success">成功 (success)</option>
          <option value="partial">部分 (partial)</option>
          <option value="empty">空结果 (empty)</option>
          <option value="error">失败 (error)</option>
        </select>
      </div>
      <button type="button" class="btn btn-sm" :disabled="loading" @click="load">
        <AppIcon name="refresh" :size="14" />
        {{ loading ? "刷新中..." : "刷新" }}
      </button>
    </div>

    <div class="overflow-x-auto rounded-xl border">
      <div
        v-if="loading && logs.length === 0"
        class="p-8 text-center text-[13px]"
        style="color: var(--muted)"
      >
        正在加载日志...
      </div>
      <div
        v-else-if="filtered.length === 0"
        class="p-8 text-center text-[13px]"
        style="color: var(--muted)"
      >
        暂无匹配的请求记录
      </div>
      <table v-else class="data-table">
        <thead>
          <tr>
            <th>时间</th>
            <th>查询</th>
            <th>状态</th>
            <th>策略</th>
            <th>渠道</th>
            <th>结果</th>
            <th>上游尝试</th>
            <th>来源</th>
            <th>耗时</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in filtered" :key="row.id" class="cursor-pointer" @click="selected = row">
            <td class="num whitespace-nowrap text-[12.5px]" style="color: var(--muted)">
              {{ new Date(row.createdAt).toLocaleString() }}
            </td>
            <td class="max-w-[260px] truncate font-medium" :title="row.query ?? ''">
              {{ row.query ?? "(未记录)" }}
            </td>
            <td>
              <StatusBadge :tone="statusTone(row.status)" :label="row.status" />
            </td>
            <td>
              <span class="cap-chip">{{ row.strategy }}</span>
            </td>
            <td class="text-[12.5px]">{{ row.providersUsed.join(", ") || "-" }}</td>
            <td class="num">{{ row.resultCount }}</td>
            <td class="num">{{ row.attempts.length }}</td>
            <td class="text-[12.5px]" style="color: var(--muted)">
              {{ row.cacheHit ? "缓存" : "实时" }}
            </td>
            <td class="num">{{ row.latencyMs }}ms</td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>

  <UiDrawer :open="Boolean(selected)" title="请求执行详情" width="540px" @close="selected = null">
    <div v-if="selected" class="flex flex-col gap-4">
      <div class="panel flex flex-col gap-2 p-4">
        <div class="mono text-[12px]" style="color: var(--muted)">{{ selected.requestId }}</div>
        <div class="text-[15px] font-semibold">{{ selected.query ?? "(未记录查询文本)" }}</div>
        <div class="flex flex-wrap items-center gap-2">
          <StatusBadge :tone="statusTone(selected.status)" :label="selected.status" />
          <span class="cap-chip">{{ selected.strategy }}</span>
          <span class="cap-chip">{{ selected.intent }}</span>
          <span class="num text-[12.5px]" style="color: var(--muted)"
            >{{ selected.latencyMs }}ms</span
          >
        </div>
        <div v-if="selected.errorCode" class="text-[12.5px]" style="color: var(--danger)">
          错误码：{{ selected.errorCode }}
        </div>
      </div>

      <div class="flex flex-col gap-2">
        <strong class="text-[13.5px]">渠道尝试链路 (Attempts)</strong>
        <div class="overflow-x-auto rounded-xl border">
          <table class="data-table">
            <thead>
              <tr>
                <th>渠道</th>
                <th>状态</th>
                <th>耗时</th>
                <th>结果</th>
                <th>报错</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="(att, idx) in selected.attempts" :key="att.provider + idx">
                <td class="font-medium">{{ att.provider }}</td>
                <td>{{ att.status }}</td>
                <td class="num">{{ att.latencyMs }}ms</td>
                <td class="num">{{ att.resultCount }}</td>
                <td class="text-[12px]" style="color: var(--danger)">
                  {{ att.errorCode ? `${att.errorCode}: ${att.errorMessage ?? ""}` : "-" }}
                </td>
              </tr>
              <tr v-if="selected.attempts.length === 0">
                <td colspan="5" class="text-center text-[12.5px]" style="color: var(--muted)">
                  无上游尝试记录（命中缓存或参数拦截）
                </td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  </UiDrawer>
  <QualityStats class="mt-4" />
  <ReadTrace class="mt-4" />
</template>
