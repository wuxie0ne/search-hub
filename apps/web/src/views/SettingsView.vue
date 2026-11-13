<script setup lang="ts">
import { onMounted, reactive, ref } from "vue";
import { ElMessage } from "element-plus";
import { request } from "@/api";

const loading = ref(false);
const settings = reactive({
  routing: { autoMaxProviders: 2, parallelMaxProviders: 2, searchTimeoutMs: 30000 },
  keyPool: { defaultStrategy: "quota_aware", rpmFallback: "weighted_round_robin" },
  cache: { enabled: true, searchTtlSeconds: 300, emptyTtlSeconds: 30, fetchTtlSeconds: 3600 },
  mcp: { enabled: true, maxQueries: 5, maxUrls: 5 },
  logging: { retainDetailsDays: 7, retainAggregatesDays: 90, recordQueryText: true }
});
async function load() {
  loading.value = true;
  try {
    const response = await request<{ settings: Record<string, unknown> }>("/api/admin/v1/settings");
    for (const [key, value] of Object.entries(response.settings))
      if (value && typeof value === "object")
        Object.assign((settings as Record<string, Record<string, unknown>>)[key] ?? {}, value);
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "设置加载失败");
  } finally {
    loading.value = false;
  }
}
async function save() {
  try {
    await request("/api/admin/v1/settings", { method: "PATCH", body: JSON.stringify(settings) });
    ElMessage.success("设置已保存");
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "保存失败");
  }
}
onMounted(load);
</script>

<template>
  <section class="page-section" v-loading="loading">
    <div class="toolbar">
      <div>
        <p class="eyebrow">运行策略</p>
        <h2>网关设置</h2>
      </div>
      <el-button type="primary" @click="save">保存设置</el-button>
    </div>
    <div class="split-grid">
      <article class="panel">
        <div class="panel-head"><h3>路由策略</h3></div>
        <el-form label-position="top"
          ><div class="form-grid">
            <el-form-item label="自动模式最大渠道数"
              ><el-input-number v-model="settings.routing.autoMaxProviders" :min="1" :max="4"
            /></el-form-item>
            <el-form-item label="并行模式最大渠道数"
              ><el-input-number v-model="settings.routing.parallelMaxProviders" :min="1" :max="4"
            /></el-form-item>
            <el-form-item label="总超时时间（毫秒）"
              ><el-input-number
                v-model="settings.routing.searchTimeoutMs"
                :min="1000"
                :max="120000"
                :step="1000"
            /></el-form-item></div
        ></el-form>
      </article>
      <article class="panel">
        <div class="panel-head"><h3>Key 池</h3></div>
        <el-form label-position="top">
          <el-form-item label="默认轮换策略"
            ><el-select v-model="settings.keyPool.defaultStrategy"
              ><el-option label="额度优先" value="quota_aware" /><el-option
                label="加权轮询"
                value="weighted_round_robin" /></el-select
          ></el-form-item>
          <el-form-item label="无额度信息时的回退策略"
            ><el-input v-model="settings.keyPool.rpmFallback"
          /></el-form-item>
        </el-form>
      </article>
      <article class="panel">
        <div class="panel-head">
          <h3>缓存</h3>
          <el-switch v-model="settings.cache.enabled" />
        </div>
        <el-form label-position="top"
          ><div class="form-grid">
            <el-form-item label="搜索缓存 TTL（秒）"
              ><el-input-number v-model="settings.cache.searchTtlSeconds" :min="0"
            /></el-form-item>
            <el-form-item label="空结果缓存 TTL（秒）"
              ><el-input-number v-model="settings.cache.emptyTtlSeconds" :min="0"
            /></el-form-item>
            <el-form-item label="网页读取缓存 TTL（秒）"
              ><el-input-number v-model="settings.cache.fetchTtlSeconds" :min="0"
            /></el-form-item></div
        ></el-form>
      </article>
      <article class="panel">
        <div class="panel-head">
          <h3>日志</h3>
          <el-switch v-model="settings.logging.recordQueryText" active-text="记录查询原文" />
        </div>
        <el-form label-position="top"
          ><div class="form-grid">
            <el-form-item label="明细保留天数"
              ><el-input-number v-model="settings.logging.retainDetailsDays" :min="1"
            /></el-form-item>
            <el-form-item label="聚合数据保留天数"
              ><el-input-number v-model="settings.logging.retainAggregatesDays" :min="1"
            /></el-form-item></div
        ></el-form>
      </article>
    </div>
  </section>
</template>
