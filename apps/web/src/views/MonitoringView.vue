<script setup lang="ts">
import { onMounted, reactive, ref } from "vue";
import { ElMessage } from "element-plus";
import { request, withQuery } from "@/api";
import { t } from "@/i18n";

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
const healthLabels: Record<string, string> = {
  healthy: "健康",
  degraded: "降级",
  unavailable: "不可用",
  disabled: "已停用",
  unconfigured: "未配置",
  unknown: "未知"
};
function healthLabel(health: string) {
  return t(healthLabels[health] ?? health);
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
    ElMessage.error(error instanceof Error ? error.message : t("监控数据加载失败"));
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
        <p class="eyebrow">{{ t("运行证据") }}</p>
        <h2>{{ t("渠道健康与搜索质量") }}</h2>
      </div>
      <el-button @click="load">{{ t("刷新") }}</el-button>
    </div>
    <div class="metric-grid" v-if="quality">
      <article class="metric">
        <span class="metric-label">{{ t("搜索次数") }}</span><strong class="metric-value">{{
          quality.requests
        }}</strong>
      </article>
      <article class="metric">
        <span class="metric-label">{{ t("返回结果") }}</span><strong class="metric-value">{{
          quality.total_results
        }}</strong>
      </article>
      <article class="metric">
        <span class="metric-label">{{ t("有效 URL") }}</span><strong class="metric-value">{{
          quality.valid_urls
        }}</strong>
      </article>
      <article class="metric">
        <span class="metric-label">{{ t("重复结果") }}</span><strong class="metric-value">{{
          quality.duplicates
        }}</strong>
      </article>
    </div>
    <article class="panel">
      <div class="panel-head">
        <h3>{{ t("渠道实时状态") }}</h3>
        <span>{{ t("没有请求时健康状态可能保持未知") }}</span>
      </div>
      <el-table :data="statuses" size="small">
        <el-table-column prop="name" :label="t('渠道')" />
        <el-table-column :label="t('健康状态')" width="115"
          ><template #default="{ row }"
            ><el-tag :type="healthType(row.health)" size="small">{{
              healthLabel(row.health)
            }}</el-tag></template
          ></el-table-column
        >
        <el-table-column :label="t('启用')" width="90"
          ><template #default="{ row }">{{
            row.enabled ? t("是") : t("否")
          }}</template></el-table-column
        >
        <el-table-column :label="t('成功率')" width="130"
          ><template #default="{ row }">{{
            row.successRate === undefined ? t("未知") : `${(row.successRate * 100).toFixed(1)}%`
          }}</template></el-table-column
        >
        <el-table-column :label="t('平均延迟')" width="150"
          ><template #default="{ row }">{{
            row.averageLatencyMs === undefined ? t("未知") : `${row.averageLatencyMs.toFixed(0)} ms`
          }}</template></el-table-column
        >
        <el-table-column :label="t('额度')" width="100"
          ><template #default="{ row }">{{
            row.quotaAvailable === null ? t("未知") : row.quotaAvailable ? t("可用") : t("耗尽")
          }}</template></el-table-column
        >
      </el-table>
    </article>
    <article class="panel">
      <div class="panel-head">
        <h3>{{ t("渠道每日统计") }}</h3>
      </div>
      <el-table :data="stats" size="small">
        <el-table-column prop="provider_name" :label="t('渠道')" />
        <el-table-column prop="request_count" :label="t('请求数')" />
        <el-table-column prop="success_count" :label="t('成功')" />
        <el-table-column prop="failure_count" :label="t('失败')" />
        <el-table-column prop="empty_count" :label="t('空结果')" />
        <el-table-column :label="t('平均延迟')"
          ><template #default="{ row }"
            >{{ row.avg_latency_ms.toFixed(0) }} ms</template
          ></el-table-column
        >
        <el-table-column :label="t('P95 延迟')"
          ><template #default="{ row }"
            >{{ row.p95_latency_ms.toFixed(0) }} ms</template
          ></el-table-column
        >
      </el-table>
    </article>
  </section>
</template>
