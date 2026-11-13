<script setup lang="ts">
import { onMounted, ref } from "vue";
import { ElMessage } from "element-plus";
import { request } from "@/api";

interface SearchLog {
  id: string;
  request_id: string;
  query_text?: string;
  intent: string;
  strategy: string;
  status: string;
  result_count: number;
  deduplicated_count: number;
  latency_ms: number;
  cache_hit: boolean;
  error_type?: string;
  created_at: string;
}
interface AuditLog {
  id: string;
  actor_type: string;
  actor_id?: string;
  action: string;
  resource_type: string;
  resource_id?: string;
  metadata: Record<string, unknown>;
  ip_address?: string;
  created_at: string;
}
const logs = ref<SearchLog[]>([]);
const audit = ref<AuditLog[]>([]);
const tab = ref("search");
const selected = ref<SearchLog | null>(null);
async function load() {
  try {
    [logs.value, audit.value] = await Promise.all([
      request<{ logs: SearchLog[] }>("/api/admin/v1/search-logs?limit=200").then(
        (response) => response.logs
      ),
      request<{ logs: AuditLog[] }>("/api/admin/v1/audit-logs?limit=200").then(
        (response) => response.logs
      )
    ]);
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "Logs failed to load");
  }
}
onMounted(load);
</script>

<template>
  <section class="page-section">
    <div class="toolbar">
      <div>
        <p class="eyebrow">Traceability</p>
        <h2>Search history and audit trail</h2>
      </div>
      <el-button @click="load">Refresh</el-button>
    </div>
    <article class="panel">
      <el-tabs v-model="tab">
        <el-tab-pane label="Search history" name="search">
          <el-table :data="logs" size="small" @row-click="selected = $event">
            <el-table-column label="Time" width="175"
              ><template #default="{ row }">{{
                new Date(row.created_at).toLocaleString()
              }}</template></el-table-column
            >
            <el-table-column
              prop="query_text"
              label="Query"
              min-width="220"
              show-overflow-tooltip
            />
            <el-table-column prop="strategy" label="Strategy" width="95" />
            <el-table-column prop="status" label="Status" width="90" />
            <el-table-column prop="result_count" label="Results" width="80" />
            <el-table-column prop="deduplicated_count" label="Deduped" width="85" />
            <el-table-column prop="latency_ms" label="Latency" width="90" />
            <el-table-column label="Cache" width="70"
              ><template #default="{ row }">{{
                row.cache_hit ? "Hit" : "No"
              }}</template></el-table-column
            >
            <el-table-column prop="error_type" label="Error" width="130" />
          </el-table>
        </el-tab-pane>
        <el-tab-pane label="Audit log" name="audit">
          <el-table :data="audit" size="small">
            <el-table-column label="Time" width="175"
              ><template #default="{ row }">{{
                new Date(row.created_at).toLocaleString()
              }}</template></el-table-column
            >
            <el-table-column prop="action" label="Action" min-width="180" />
            <el-table-column prop="resource_type" label="Resource" width="150" />
            <el-table-column
              prop="resource_id"
              label="Resource ID"
              min-width="190"
              show-overflow-tooltip
            />
            <el-table-column prop="ip_address" label="IP" width="130" />
            <el-table-column label="Metadata"
              ><template #default="{ row }"
                ><span class="mono">{{ JSON.stringify(row.metadata) }}</span></template
              ></el-table-column
            >
          </el-table>
        </el-tab-pane>
      </el-tabs>
    </article>
    <el-drawer v-model="selected" title="Search request details" size="min(520px, 94vw)">
      <pre v-if="selected" class="mono">{{ JSON.stringify(selected, null, 2) }}</pre>
    </el-drawer>
  </section>
</template>
