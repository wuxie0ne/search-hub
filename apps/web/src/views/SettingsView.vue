<script setup lang="ts">
import { onMounted, reactive, ref } from "vue";
import { ElMessage } from "element-plus";
import { request } from "@/api";

const form = reactive({
  autoMaxProviders: 2,
  parallelMaxProviders: 3,
  searchTimeoutMs: 30000
});
const loading = ref(false);
const saving = ref(false);

async function load() {
  loading.value = true;
  try {
    const res = await request<{ routing: typeof form }>("/api/admin/v1/settings");
    Object.assign(form, res.routing);
  } finally {
    loading.value = false;
  }
}

async function save() {
  saving.value = true;
  try {
    await request("/api/admin/v1/settings/routing", {
      method: "PUT",
      body: JSON.stringify(form)
    });
    ElMessage.success("路由配置已保存并立即生效");
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "保存失败");
  } finally {
    saving.value = false;
  }
}

onMounted(load);
</script>

<template>
  <section v-loading="loading" class="card stack-md" style="max-width: 580px">
    <div>
      <h2 class="card-title">路由策略默认参数</h2>
      <p class="card-desc">调整后将即时更新内存中的 SearchRouter 策略，无需重启服务。</p>
    </div>

    <el-form label-position="top">
      <el-form-item label="Auto 策略最大使用渠道数">
        <el-input-number v-model="form.autoMaxProviders" :min="1" :max="5" />
      </el-form-item>
      <el-form-item label="Parallel 策略最大并发渠道数">
        <el-input-number v-model="form.parallelMaxProviders" :min="1" :max="5" />
      </el-form-item>
      <el-form-item label="单次搜索总超时 (ms)">
        <el-input-number v-model="form.searchTimeoutMs" :min="1000" :max="120000" :step="1000" />
      </el-form-item>
      <el-button type="primary" :loading="saving" @click="save">保存配置</el-button>
    </el-form>
  </section>
</template>
