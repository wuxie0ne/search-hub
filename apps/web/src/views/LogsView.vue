<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { ElMessage } from "element-plus";
import { request } from "@/api";
import AppIcon from "@/components/AppIcon.vue";
import StatusBadge from "@/components/StatusBadge.vue";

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
    ElMessage.error(err instanceof Error ? err.message : "Failed to load logs");
  } finally {
    loading.value = false;
  }
}

onMounted(load);
</script>

<template>
  <div class="card stack-md">
    <div class="card-header" style="margin-bottom: 0">
      <div class="row-inline">
        <el-input
          v-model="keyword"
          placeholder="搜索关键词或 Request ID..."
          clearable
          style="width: 240px"
        />
        <el-select v-model="statusFilter" style="width: 130px">
          <el-option label="全部状态" value="all" />
          <el-option label="成功 (success)" value="success" />
          <el-option label="部分 (partial)" value="partial" />
          <el-option label="空结果 (empty)" value="empty" />
          <el-option label="失败 (error)" value="error" />
        </el-select>
      </div>
      <el-button size="small" @click="load">
        <AppIcon name="refresh" :size="14" style="margin-right: 5px" />
        刷新
      </el-button>
    </div>

    <el-table v-loading="loading" :data="filtered" @row-click="(row: LogItem) => (selected = row)" style="cursor: pointer">
      <el-table-column label="时间" width="170" class-name="num">
        <template #default="{ row }">{{ new Date(row.createdAt).toLocaleString() }}</template>
      </el-table-column>
      <el-table-column prop="query" label="查询" min-width="200" show-overflow-tooltip />
      <el-table-column label="状态" width="100">
        <template #default="{ row }">
          <StatusBadge :tone="statusTone(row.status)" :label="row.status" />
        </template>
      </el-table-column>
      <el-table-column prop="strategy" label="策略" width="90" />
      <el-table-column label="渠道" min-width="130">
        <template #default="{ row }">{{ row.providersUsed.join(", ") || "-" }}</template>
      </el-table-column>
      <el-table-column prop="resultCount" label="结果" width="75" class-name="num" />
      <el-table-column label="上游尝试" width="85" class-name="num">
        <template #default="{ row }">{{ row.attempts.length }}</template>
      </el-table-column>
      <el-table-column label="来源" width="85">
        <template #default="{ row }">{{ row.cacheHit ? "缓存" : "实时" }}</template>
      </el-table-column>
      <el-table-column label="耗时" width="90" class-name="num">
        <template #default="{ row }">{{ row.latencyMs }}ms</template>
      </el-table-column>
    </el-table>
  </div>

  <el-drawer :model-value="Boolean(selected)" title="请求执行详情" size="520px" @close="selected = null">
    <div v-if="selected" class="stack-md">
      <div class="card stack-sm">
        <div class="muted mono" style="font-size: 12px">{{ selected.requestId }}</div>
        <div style="font-weight: 600; font-size: 15px">{{ selected.query ?? "(未记录查询文本)" }}</div>
        <div class="row-inline">
          <StatusBadge :tone="statusTone(selected.status)" :label="selected.status" />
          <span class="cap-chip">{{ selected.strategy }}</span>
          <span class="cap-chip">{{ selected.intent }}</span>
          <span class="muted num" style="font-size: 12.5px">{{ selected.latencyMs }}ms</span>
        </div>
        <div v-if="selected.errorCode" style="color: var(--danger); font-size: 12.5px">
          错误码：{{ selected.errorCode }}
        </div>
      </div>

      <div class="stack-sm">
        <strong style="font-size: 13.5px">渠道尝试链路 (Attempts)</strong>
        <el-table :data="selected.attempts" size="small" border>
          <el-table-column prop="provider" label="渠道" width="100" />
          <el-table-column prop="status" label="状态" width="90" />
          <el-table-column prop="latencyMs" label="耗时(ms)" width="85" class-name="num" />
          <el-table-column prop="resultCount" label="结果" width="65" class-name="num" />
          <el-table-column label="报错">
            <template #default="{ row }">
              {{ row.errorCode ? `${row.errorCode}: ${row.errorMessage ?? ""}` : "-" }}
            </template>
          </el-table-column>
        </el-table>
      </div>
    </div>
  </el-drawer>
</template>
