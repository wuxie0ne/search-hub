<script setup lang="ts">
import { onMounted, reactive, ref } from "vue";
import { ElMessage } from "element-plus";
import { request, withQuery } from "@/api";

interface ProviderStatus {
  id: string;
  name: string;
  enabled: boolean;
  health: string;
  capabilities: string[];
  successRate?: number;
  averageLatencyMs?: number;
  quotaAvailable: boolean | null;
}
interface Quality {
  requests: number;
  total_results: number;
  valid_urls: number;
  duplicates: number;
}
interface ProviderStat {
  provider_code: string;
  provider_name: string;
  request_count: number;
  success_count: number;
  failure_count: number;
  empty_count: number;
  avg_latency_ms: number;
  p95_latency_ms: number;
}
const statuses = ref<ProviderStatus[]>([]);
const stats = ref<ProviderStat[]>([]);
const quality = ref<Quality | null>(null);
const range = reactive({
  start: new Date(Date.now() - 86_400_000).toISOString(),
  end: new Date().toISOString()
});
async function load() {
  try {
    const [statusResponse, statResponse, qualityResponse] = await Promise.all([
      request<{ providers: ProviderStatus[] }>("/api/admin/v1/providers-status"),
      request<{ providers: ProviderStat[] }>("/api/admin/v1/stats/providers"),
      request<{ quality: Quality }>(withQuery("/api/admin/v1/stats/quality", range))
    ]);
    statuses.value = statusResponse.providers;
    stats.value = statResponse.providers;
    quality.value = qualityResponse.quality;
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "Monitoring failed to load");
  }
}
function healthType(health: string) {
  return health === "healthy"
    ? "success"
    : health === "degraded"
      ? "warning"
      : health === "disabled"
        ? "info"
        : "danger";
}
onMounted(load);
</script>

<template>
  <section class="page-section">
    <div class="toolbar">
      <div>
        <p class="eyebrow">Operational evidence</p>
        <h2>Provider health and quality</h2>
      </div>
      <el-button @click="load">Refresh</el-button>
    </div>
    <div class="metric-grid" v-if="quality">
      <article class="metric">
        <span class="metric-label">Searches</span
        ><strong class="metric-value">{{ quality.requests }}</strong>
      </article>
      <article class="metric">
        <span class="metric-label">Returned results</span
        ><strong class="metric-value">{{ quality.total_results }}</strong>
      </article>
      <article class="metric">
        <span class="metric-label">Valid URLs</span
        ><strong class="metric-value">{{ quality.valid_urls }}</strong>
      </article>
      <article class="metric">
        <span class="metric-label">Duplicates</span
        ><strong class="metric-value">{{ quality.duplicates }}</strong>
      </article>
    </div>
    <article class="panel">
      <div class="panel-head">
        <h3>Live provider status</h3>
        <span>No request means health can remain unknown</span>
      </div>
      <el-table :data="statuses" size="small">
        <el-table-column prop="name" label="Provider" />
        <el-table-column label="Health" width="115"
          ><template #default="{ row }"
            ><el-tag :type="healthType(row.health)" size="small">{{ row.health }}</el-tag></template
          ></el-table-column
        >
        <el-table-column label="Enabled" width="90"
          ><template #default="{ row }">{{ row.enabled ? "Yes" : "No" }}</template></el-table-column
        >
        <el-table-column label="Success rate" width="130"
          ><template #default="{ row }">{{
            row.successRate === undefined ? "Unknown" : `${(row.successRate * 100).toFixed(1)}%`
          }}</template></el-table-column
        >
        <el-table-column label="Average latency" width="150"
          ><template #default="{ row }">{{
            row.averageLatencyMs === undefined ? "Unknown" : `${row.averageLatencyMs.toFixed(0)} ms`
          }}</template></el-table-column
        >
        <el-table-column label="Quota" width="100"
          ><template #default="{ row }">{{
            row.quotaAvailable === null ? "Unknown" : row.quotaAvailable ? "Available" : "Exhausted"
          }}</template></el-table-column
        >
      </el-table>
    </article>
    <article class="panel">
      <div class="panel-head"><h3>Daily provider statistics</h3></div>
      <el-table :data="stats" size="small">
        <el-table-column prop="provider_name" label="Provider" />
        <el-table-column prop="request_count" label="Requests" />
        <el-table-column prop="success_count" label="Success" />
        <el-table-column prop="failure_count" label="Failures" />
        <el-table-column prop="empty_count" label="Empty" />
        <el-table-column label="Average latency"
          ><template #default="{ row }"
            >{{ row.avg_latency_ms.toFixed(0) }} ms</template
          ></el-table-column
        >
        <el-table-column label="P95"
          ><template #default="{ row }"
            >{{ row.p95_latency_ms.toFixed(0) }} ms</template
          ></el-table-column
        >
      </el-table>
    </article>
  </section>
</template>
