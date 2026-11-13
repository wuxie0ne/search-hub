<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { ElMessage } from "element-plus";

import { request, withQuery } from "@/api";

interface Overview {
  requests: number;
  success_rate: number;
  nonempty_rate: number;
  avg_latency_ms: number;
  p95_latency_ms: number;
  providers: { total: number; enabled: number };
  credentials: { total: number; active: number; cooldown: number; exhausted: number };
}
interface ProviderStat {
  provider_code: string;
  provider_name: string;
  request_count: number;
  success_count: number;
  avg_latency_ms: number;
  updated_at: string;
}
interface SearchLog {
  id: string;
  query_text?: string;
  status: string;
  error_type?: string;
  created_at: string;
}

const range = ref("24h");
const loading = ref(false);
const overview = ref<Overview | null>(null);
const providers = ref<ProviderStat[]>([]);
const failures = ref<SearchLog[]>([]);
const ranges = [
  ["1h", "Last hour"],
  ["24h", "24 hours"],
  ["7d", "7 days"],
  ["30d", "30 days"]
] as const;
const selectedProviders = computed(() =>
  [...providers.value].sort((a, b) => b.request_count - a.request_count).slice(0, 8)
);
const maxRequests = computed(() =>
  Math.max(1, ...selectedProviders.value.map((provider) => provider.request_count))
);

function dates() {
  const end = new Date();
  const hours =
    range.value === "1h" ? 1 : range.value === "24h" ? 24 : range.value === "7d" ? 168 : 720;
  return {
    start: new Date(end.getTime() - hours * 3_600_000).toISOString(),
    end: end.toISOString()
  };
}
async function load() {
  loading.value = true;
  try {
    const time = dates();
    const [summary, providerResponse, logResponse] = await Promise.all([
      request<Overview>(withQuery("/api/admin/v1/stats/overview", time)),
      request<{ providers: ProviderStat[] }>(withQuery("/api/admin/v1/stats/providers", time)),
      request<{ logs: SearchLog[] }>("/api/admin/v1/search-logs?limit=100")
    ]);
    overview.value = summary;
    providers.value = providerResponse.providers;
    failures.value = logResponse.logs.filter((log) => log.status !== "success").slice(0, 6);
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "Dashboard failed to load");
  } finally {
    loading.value = false;
  }
}
onMounted(load);
</script>

<template>
  <section class="page-section" v-loading="loading">
    <div class="toolbar">
      <div>
        <p class="eyebrow">Traffic and reliability</p>
        <h2>System overview</h2>
      </div>
      <el-segmented
        v-model="range"
        :options="ranges.map(([value, label]) => ({ value, label }))"
        @change="load"
      />
    </div>
    <div class="metric-grid" v-if="overview">
      <article class="metric">
        <span class="metric-label">Requests</span
        ><strong class="metric-value">{{ overview.requests.toLocaleString() }}</strong>
        <div class="metric-note">selected time range</div>
      </article>
      <article class="metric">
        <span class="metric-label">API success</span
        ><strong class="metric-value">{{ (overview.success_rate * 100).toFixed(1) }}%</strong>
        <div class="metric-note">{{ (overview.nonempty_rate * 100).toFixed(1) }}% non-empty</div>
      </article>
      <article class="metric">
        <span class="metric-label">Average latency</span
        ><strong class="metric-value">{{ overview.avg_latency_ms.toFixed(0) }} ms</strong>
        <div class="metric-note">P95 {{ overview.p95_latency_ms.toFixed(0) }} ms</div>
      </article>
      <article class="metric">
        <span class="metric-label">Enabled providers</span
        ><strong class="metric-value"
          >{{ overview.providers.enabled }} / {{ overview.providers.total }}</strong
        >
        <div class="metric-note">{{ overview.credentials.active }} active credentials</div>
      </article>
    </div>
    <div class="split-grid">
      <article class="panel">
        <div class="panel-head">
          <h3>Provider volume</h3>
          <span class="mono">requests</span>
        </div>
        <div v-if="selectedProviders.length" class="bar-list">
          <div class="bar-row" v-for="provider in selectedProviders" :key="provider.provider_code">
            <span>{{ provider.provider_name }}</span>
            <div class="bar-track">
              <div
                class="bar-fill"
                :style="{ width: `${(provider.request_count / maxRequests) * 100}%` }"
              ></div>
            </div>
            <span>{{ provider.request_count }}</span>
          </div>
        </div>
        <div v-else class="empty">No provider requests in this range.</div>
      </article>
      <article class="panel">
        <div class="panel-head">
          <h3>Credential pool</h3>
          <router-link to="/credentials">Manage</router-link>
        </div>
        <el-descriptions :column="1" border v-if="overview">
          <el-descriptions-item label="Total credentials">{{
            overview.credentials.total
          }}</el-descriptions-item>
          <el-descriptions-item label="Active">{{
            overview.credentials.active
          }}</el-descriptions-item>
          <el-descriptions-item label="Cooling down"
            ><span class="danger">{{ overview.credentials.cooldown }}</span></el-descriptions-item
          >
          <el-descriptions-item label="Quota exhausted"
            ><span class="danger">{{ overview.credentials.exhausted }}</span></el-descriptions-item
          >
        </el-descriptions>
      </article>
    </div>
    <article class="panel">
      <div class="panel-head">
        <h3>Recent failures</h3>
        <router-link to="/logs">View history</router-link>
      </div>
      <el-table v-if="failures.length" :data="failures" size="small">
        <el-table-column prop="created_at" label="Time" width="190"
          ><template #default="{ row }">{{
            new Date(row.created_at).toLocaleString()
          }}</template></el-table-column
        >
        <el-table-column prop="query_text" label="Query" min-width="220" show-overflow-tooltip />
        <el-table-column prop="status" label="Status" width="100" />
        <el-table-column prop="error_type" label="Error" width="150" />
      </el-table>
      <div v-else class="empty">No recent failures.</div>
    </article>
  </section>
</template>
