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
    ElMessage.error(error instanceof Error ? error.message : "Settings failed to load");
  } finally {
    loading.value = false;
  }
}
async function save() {
  try {
    await request("/api/admin/v1/settings", { method: "PATCH", body: JSON.stringify(settings) });
    ElMessage.success("Settings saved");
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "Save failed");
  }
}
onMounted(load);
</script>

<template>
  <section class="page-section" v-loading="loading">
    <div class="toolbar">
      <div>
        <p class="eyebrow">Runtime policy</p>
        <h2>Gateway settings</h2>
      </div>
      <el-button type="primary" @click="save">Save settings</el-button>
    </div>
    <div class="split-grid">
      <article class="panel">
        <div class="panel-head"><h3>Routing</h3></div>
        <el-form label-position="top"
          ><div class="form-grid">
            <el-form-item label="Auto max providers"
              ><el-input-number v-model="settings.routing.autoMaxProviders" :min="1" :max="4"
            /></el-form-item>
            <el-form-item label="Parallel max providers"
              ><el-input-number v-model="settings.routing.parallelMaxProviders" :min="1" :max="4"
            /></el-form-item>
            <el-form-item label="Overall timeout (ms)"
              ><el-input-number
                v-model="settings.routing.searchTimeoutMs"
                :min="1000"
                :max="120000"
                :step="1000"
            /></el-form-item></div
        ></el-form>
      </article>
      <article class="panel">
        <div class="panel-head"><h3>Key pool</h3></div>
        <el-form label-position="top">
          <el-form-item label="Default strategy"
            ><el-select v-model="settings.keyPool.defaultStrategy"
              ><el-option label="Quota aware" value="quota_aware" /><el-option
                label="Weighted round robin"
                value="weighted_round_robin" /></el-select
          ></el-form-item>
          <el-form-item label="Fallback without quota"
            ><el-input v-model="settings.keyPool.rpmFallback"
          /></el-form-item>
        </el-form>
      </article>
      <article class="panel">
        <div class="panel-head">
          <h3>Cache</h3>
          <el-switch v-model="settings.cache.enabled" />
        </div>
        <el-form label-position="top"
          ><div class="form-grid">
            <el-form-item label="Search TTL (seconds)"
              ><el-input-number v-model="settings.cache.searchTtlSeconds" :min="0"
            /></el-form-item>
            <el-form-item label="Empty result TTL"
              ><el-input-number v-model="settings.cache.emptyTtlSeconds" :min="0"
            /></el-form-item>
            <el-form-item label="Fetch TTL"
              ><el-input-number v-model="settings.cache.fetchTtlSeconds" :min="0"
            /></el-form-item></div
        ></el-form>
      </article>
      <article class="panel">
        <div class="panel-head">
          <h3>Logging</h3>
          <el-switch v-model="settings.logging.recordQueryText" active-text="Store query text" />
        </div>
        <el-form label-position="top"
          ><div class="form-grid">
            <el-form-item label="Detail retention (days)"
              ><el-input-number v-model="settings.logging.retainDetailsDays" :min="1"
            /></el-form-item>
            <el-form-item label="Aggregate retention (days)"
              ><el-input-number v-model="settings.logging.retainAggregatesDays" :min="1"
            /></el-form-item></div
        ></el-form>
      </article>
    </div>
  </section>
</template>
