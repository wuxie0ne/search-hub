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
const statusLabels: Record<string, string> = {
  success: "成功",
  partial: "部分成功",
  failure: "失败"
};
const strategyLabels: Record<string, string> = {
  auto: "自动",
  fallback: "顺序回退",
  parallel: "并行",
  single: "指定渠道"
};
function statusLabel(status: string) {
  return statusLabels[status] ?? status;
}
function strategyLabel(strategy: string) {
  return strategyLabels[strategy] ?? strategy;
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
    ElMessage.error(error instanceof Error ? error.message : "日志加载失败");
  }
}
onMounted(load);
</script>

<template>
  <section class="page-section">
    <div class="toolbar">
      <div>
        <p class="eyebrow">可追溯性</p>
        <h2>搜索历史与审计日志</h2>
      </div>
      <el-button @click="load">刷新</el-button>
    </div>
    <article class="panel">
      <el-tabs v-model="tab">
        <el-tab-pane label="搜索历史" name="search">
          <el-table :data="logs" size="small" @row-click="selected = $event">
            <el-table-column label="时间" width="175"
              ><template #default="{ row }">{{
                new Date(row.created_at).toLocaleString("zh-CN")
              }}</template></el-table-column
            >
            <el-table-column
              prop="query_text"
              label="查询词"
              min-width="220"
              show-overflow-tooltip
            />
            <el-table-column label="策略" width="95"
              ><template #default="{ row }">{{
                strategyLabel(row.strategy)
              }}</template></el-table-column
            >
            <el-table-column label="状态" width="90"
              ><template #default="{ row }">{{
                statusLabel(row.status)
              }}</template></el-table-column
            >
            <el-table-column prop="result_count" label="结果数" width="80" />
            <el-table-column prop="deduplicated_count" label="去重数" width="85" />
            <el-table-column prop="latency_ms" label="延迟" width="90" />
            <el-table-column label="缓存" width="70"
              ><template #default="{ row }">{{
                row.cache_hit ? "命中" : "未命中"
              }}</template></el-table-column
            >
            <el-table-column prop="error_type" label="错误" width="130" />
          </el-table>
        </el-tab-pane>
        <el-tab-pane label="审计日志" name="audit">
          <el-table :data="audit" size="small">
            <el-table-column label="时间" width="175"
              ><template #default="{ row }">{{
                new Date(row.created_at).toLocaleString("zh-CN")
              }}</template></el-table-column
            >
            <el-table-column prop="action" label="操作" min-width="180" />
            <el-table-column prop="resource_type" label="资源类型" width="150" />
            <el-table-column
              prop="resource_id"
              label="资源 ID"
              min-width="190"
              show-overflow-tooltip
            />
            <el-table-column prop="ip_address" label="IP" width="130" />
            <el-table-column label="元数据"
              ><template #default="{ row }"
                ><span class="mono">{{ JSON.stringify(row.metadata) }}</span></template
              ></el-table-column
            >
          </el-table>
        </el-tab-pane>
      </el-tabs>
    </article>
    <el-drawer v-model="selected" title="搜索请求详情" size="min(520px, 94vw)">
      <pre v-if="selected" class="mono">{{ JSON.stringify(selected, null, 2) }}</pre>
    </el-drawer>
  </section>
</template>
