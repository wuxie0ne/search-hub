<script setup lang="ts">
import { computed, onMounted, ref, watch, onUnmounted } from "vue";
import { request } from "@/api";
import QualityStats from "@/components/QualityStats.vue";
import ReadTrace from "@/components/ReadTrace.vue";
import AppIcon from "@/components/AppIcon.vue";
import StatusBadge from "@/components/StatusBadge.vue";
import UiDrawer from "@/components/ui/UiDrawer.vue";
import { toast } from "@/composables/useFeedback";

interface AttemptRecord {
  startMs?: number;
  calls?: number;
  phase?: string;
  cancelReason?: string;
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
  dedupHit: boolean;
  calls: number;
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

const page = ref(1);
const pageSize = 50;
const hasMore = ref(false);
const exact = ref(false);
const phases: Record<string, string> = {
  primary: "首批",
  earlyFallback: "提前补位",
  fallback: "备用",
  refinement: "补搜",
  relaxed: "放宽条件",
  quality: "质量补充"
};
const reasons: Record<string, string> = {
  enoughResults: "已达标，取消等待",
  followUpDeadline: "补搜预算用尽",
  aborted: "请求已中止"
};
const timeline = computed(() =>
  [...(selected.value?.attempts ?? [])].sort((a, b) => (a.startMs ?? 0) - (b.startMs ?? 0))
);
let pending: AbortController | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;

function statusTone(status: LogItem["status"]) {
  if (status === "success") return "ok" as const;
  if (status === "partial" || status === "empty") return "warn" as const;
  return "danger" as const;
}

async function load(target = 1) {
  clearTimeout(timer);
  pending?.abort();
  const controller = new AbortController();
  pending = controller;
  loading.value = true;
  const params = new URLSearchParams({
    limit: String(pageSize),
    offset: String((target - 1) * pageSize)
  });
  if (keyword.value.trim()) params.set(exact.value ? "requestId" : "q", keyword.value.trim());
  if (statusFilter.value !== "all") params.set("status", statusFilter.value);
  try {
    const res = await request<{ logs: LogItem[]; hasMore: boolean }>(
      `/api/admin/v1/logs?${params}`,
      { signal: controller.signal }
    );
    if (controller.signal.aborted) return;
    logs.value = res.logs;
    hasMore.value = res.hasMore;
    page.value = target;
  } catch (err) {
    if (!controller.signal.aborted)
      toast.error(err instanceof Error ? err.message : "加载日志失败");
  } finally {
    if (!controller.signal.aborted) loading.value = false;
  }
}
watch([keyword, statusFilter, exact], () => {
  pending?.abort();
  loading.value = true;
  clearTimeout(timer);
  timer = setTimeout(() => load(), 250);
});
onMounted(() => load());
onUnmounted(() => {
  clearTimeout(timer);
  pending?.abort();
});
</script>

<template>
  <div class="panel flex flex-col gap-4 p-5">
    <div class="flex flex-wrap items-center justify-between gap-3">
      <div class="flex flex-wrap items-center gap-2.5">
        <input
          v-model="keyword"
          class="field field-sm w-[240px]"
          aria-label="搜索日志"
          :placeholder="exact ? '完整 Request ID' : '搜索关键词或 Request ID...'"
          @keydown.enter="load()"
        />
        <label class="flex items-center gap-1 text-xs"
          ><input type="checkbox" v-model="exact" />精确匹配 ID</label
        >
        <select aria-label="状态" v-model="statusFilter" class="field field-sm w-[150px]">
          <option value="all">全部状态</option>
          <option value="success">成功 (success)</option>
          <option value="partial">部分 (partial)</option>
          <option value="empty">空结果 (empty)</option>
          <option value="error">失败 (error)</option>
        </select>
      </div>
      <button type="button" class="btn btn-sm" :disabled="loading" @click="load()">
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
        v-else-if="logs.length === 0"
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
            <th>渠道调用</th>
            <th>来源</th>
            <th>耗时</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="row in logs"
            :key="row.id"
            class="cursor-pointer"
            tabindex="0"
            @keydown.enter="selected = row"
            @click="selected = row"
          >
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
            <td class="num">{{ row.calls }}</td>
            <td class="text-[12.5px]" style="color: var(--muted)">
              {{ row.dedupHit ? "并发合并" : row.cacheHit ? "缓存" : "实时" }}
            </td>
            <td class="num">{{ row.latencyMs }}ms</td>
          </tr>
        </tbody>
      </table>
    </div>
    <div class="flex items-center justify-end gap-3 text-xs">
      <button class="btn btn-sm" :disabled="loading || page === 1" @click="load(page - 1)">
        上一页
      </button>
      <span aria-live="polite">第 {{ page }} 页</span>
      <button class="btn btn-sm" :disabled="loading || !hasMore" @click="load(page + 1)">
        下一页
      </button>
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
        <strong class="text-[13.5px]">执行时间线 · {{ selected.calls }} 次渠道调用</strong>
        <ol class="m-0 list-none p-0">
          <li
            v-for="(att, idx) in timeline"
            :key="idx"
            class="flex gap-3 border-b py-3 text-[12.5px]"
          >
            <span class="mono w-20 shrink-0 text-right" style="color: var(--muted)">{{
              att.startMs == null ? "—" : "+" + att.startMs + " ms"
            }}</span>
            <div class="min-w-0 flex-1">
              <div class="flex flex-wrap items-center gap-2">
                <strong>{{ att.provider }}</strong>
                <span v-if="att.phase" class="cap-chip">{{ phases[att.phase] }}</span>
                <span class="ml-auto num">{{ att.latencyMs }} ms</span>
              </div>
              <div class="mt-1 break-words" style="color: var(--muted)">
                {{ att.cancelReason ? reasons[att.cancelReason] : att.status }}
                <template v-if="att.calls != null"> · {{ att.calls }} 次调用</template>
                · {{ att.resultCount }} 条结果
              </div>
              <div
                v-if="att.errorCode && !att.cancelReason"
                class="mt-1 break-words"
                style="color: var(--danger-ink)"
              >
                {{ att.errorCode }} {{ att.errorMessage }}
              </div>
            </div>
          </li>
        </ol>
        <p v-if="!timeline.length" class="text-xs" style="color: var(--muted)">
          {{
            selected.dedupHit
              ? "已合并到并发请求"
              : selected.cacheHit
                ? "已命中缓存"
                : "无渠道尝试记录"
          }}
        </p>
      </div>
    </div>
  </UiDrawer>
  <QualityStats class="mt-4" />
  <ReadTrace class="mt-4" />
</template>
