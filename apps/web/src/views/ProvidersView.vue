<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { useRouter } from "vue-router";
import { request } from "@/api";
import { t } from "@/i18n";

interface Provider {
  instanceId: string;
  code: string;
  name: string;
  enabled: boolean;
  priority: number;
  weight: number;
  baseUrl?: string;
  timeoutMs: number;
  maxRetries: number;
  capabilities: string[];
  implementation_status: string;
  credential_mode: string;
  protocol: string;
  credential_count: number;
  available_credentials: number;
  adapter_available: boolean;
  max_results: number;
}
const router = useRouter();
const providers = ref<Provider[]>([]);
const loading = ref(false);
const testing = ref<string | null>(null);
const filter = ref("");
const editVisible = ref(false);
const editing = ref<Provider | null>(null);
const editForm = reactive({
  enabled: false,
  priority: 100,
  weight: 1,
  customEndpoint: "",
  timeout_ms: 10000,
  max_retries: 1
});
const customEndpoint = computed({
  get: () => editForm.customEndpoint,
  set: (value: string) => {
    editForm.customEndpoint = value;
  }
});

const implementationLabels: Record<string, string> = {
  planned: "待实现",
  implemented: "已实现",
  simulated: "模拟验证",
  live_verified: "真实验证",
  degraded: "服务降级",
  deprecated: "已弃用"
};
const credentialModeLabels: Record<string, string> = {
  required: "必需密钥",
  optional: "可选密钥",
  anonymous_only: "匿名访问"
};
const capabilityLabels: Record<string, string> = {
  web_search: "网页搜索",
  news_search: "新闻搜索",
  academic_search: "学术搜索",
  image_search: "图片搜索",
  shopping_search: "购物搜索",
  maps_search: "地图搜索",
  extract: "网页提取",
  crawl: "网页爬取",
  research: "深度研究"
};
function implementationLabel(status: string) {
  return t(implementationLabels[status] ?? status);
}
function credentialModeLabel(mode: string) {
  return t(credentialModeLabels[mode] ?? mode);
}
function capabilityLabel(capability: string) {
  return t(capabilityLabels[capability] ?? capability);
}

const statusFilter = ref("all");
const filtered = computed(() =>
  providers.value.filter((provider) => {
    const searchableCapabilities = provider.capabilities.map(capabilityLabel).join(" ");
    const text = `${provider.name} ${provider.code} ${searchableCapabilities}`.toLowerCase();
    return (
      text.includes(filter.value.toLowerCase()) &&
      (statusFilter.value === "all" ||
        (statusFilter.value === "enabled" ? provider.enabled : !provider.enabled))
    );
  })
);

async function load() {
  loading.value = true;
  try {
    providers.value = (
      await request<{ providers: Provider[] }>("/api/admin/v1/providers")
    ).providers;
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : t("渠道加载失败"));
  } finally {
    loading.value = false;
  }
}
function openCredentialCreate(provider: Provider) {
  void router.push({
    name: "credentials",
    query: { provider: provider.instanceId, addKey: "1" }
  });
}
function openEdit(provider: Provider) {
  editing.value = provider;
  Object.assign(editForm, {
    enabled: provider.enabled,
    priority: provider.priority,
    weight: provider.weight,
    customEndpoint: provider.baseUrl ?? "",
    timeout_ms: provider.timeoutMs,
    max_retries: provider.maxRetries
  });
  editVisible.value = true;
}
async function save() {
  if (!editing.value) return;
  try {
    await request(`/api/admin/v1/providers/${editing.value.instanceId}`, {
      method: "PATCH",
      body: JSON.stringify({
        enabled: editForm.enabled,
        priority: editForm.priority,
        weight: editForm.weight,
        base_url: editForm.customEndpoint.trim() || null,
        timeout_ms: editForm.timeout_ms,
        max_retries: editForm.max_retries
      })
    });
    editVisible.value = false;
    ElMessage.success(t("渠道设置已保存"));
    await load();
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : t("保存失败"));
  }
}
async function toggle(provider: Provider) {
  try {
    await request(`/api/admin/v1/providers/${provider.instanceId}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled: !provider.enabled })
    });
    await load();
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : t("更新失败"));
  }
}
async function testProvider(provider: Provider) {
  if (!provider.adapter_available) {
    ElMessage.warning(t("该渠道尚未实现适配器。"));
    return;
  }
  try {
    await ElMessageBox.confirm(t("此操作会调用真实搜索接口并可能消耗额度。"), t("测试渠道"), {
      type: "warning"
    });
  } catch {
    return;
  }
  testing.value = provider.code;
  try {
    const result = await request<{ result_count: number }>(
      `/api/admin/v1/providers/${provider.instanceId}/test`,
      { method: "POST" }
    );
    ElMessage.success(t("渠道测试返回 {count} 条结果", { count: result.result_count }));
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : t("渠道测试失败"));
  } finally {
    testing.value = null;
  }
}
function statusType(status: string) {
  return status === "live_verified"
    ? "success"
    : status === "simulated" || status === "implemented"
      ? "warning"
      : "info";
}
onMounted(load);
</script>

<template>
  <section class="page-section" v-loading="loading">
    <div class="toolbar">
      <div>
        <p class="eyebrow">{{ t("渠道目录") }}</p>
        <h2>{{ t("搜索渠道") }}</h2>
      </div>
      <div style="display: flex; gap: 10px; flex-wrap: wrap">
        <el-input
          v-model="filter"
          :placeholder="t('搜索渠道或能力')"
          clearable
          style="width: 260px"
        />
        <el-select v-model="statusFilter" style="width: 130px"
          ><el-option :label="t('全部状态')" value="all" /><el-option
            :label="t('已启用')"
            value="enabled" /><el-option :label="t('已停用')" value="disabled"
        /></el-select>
        <el-button @click="load">{{ t("刷新") }}</el-button>
      </div>
    </div>
    <article class="panel">
      <el-table
        :data="filtered"
        row-key="instanceId"
        size="small"
        :default-sort="{ prop: 'priority', order: 'ascending' }"
      >
        <el-table-column prop="name" :label="t('渠道')" min-width="150" sortable>
          <template #default="{ row }"
            ><strong>{{ row.name }}</strong
            ><br /><span class="mono">{{ row.code }}</span></template
          >
        </el-table-column>
        <el-table-column prop="enabled" :label="t('启用')" width="90" sortable
          ><template #default="{ row }"
            ><el-switch :model-value="row.enabled" @change="toggle(row)" /></template
        ></el-table-column>
        <el-table-column prop="implementation_status" :label="t('适配器')" width="120" sortable
          ><template #default="{ row }"
            ><el-tag size="small" :type="statusType(row.implementation_status)">{{
              implementationLabel(row.implementation_status)
            }}</el-tag></template
          ></el-table-column
        >
        <el-table-column prop="credential_mode" :label="t('认证方式')" width="105" sortable
          ><template #default="{ row }">{{
            credentialModeLabel(row.credential_mode)
          }}</template></el-table-column
        >
        <el-table-column prop="available_credentials" :label="t('可用 Key')" width="95" sortable
          ><template #default="{ row }"
            >{{ row.available_credentials }} / {{ row.credential_count }}</template
          ></el-table-column
        >
        <el-table-column prop="priority" :label="t('优先级')" width="80" sortable />
        <el-table-column prop="weight" :label="t('权重')" width="75" sortable />
        <el-table-column :label="t('能力')" min-width="230"
          ><template #default="{ row }"
            ><div style="display: flex; gap: 4px; flex-wrap: wrap">
              <el-tag v-for="cap in row.capabilities" :key="cap" size="small" effect="plain">{{
                capabilityLabel(cap)
              }}</el-tag>
            </div></template
          ></el-table-column
        >
        <el-table-column :label="t('操作')" width="245" fixed="right"
          ><template #default="{ row }"
            ><el-button link type="primary" @click="openEdit(row)">{{ t("配置") }}</el-button
            ><el-button
              v-if="row.credential_mode !== 'anonymous_only'"
              link
              type="primary"
              @click="openCredentialCreate(row)"
              >{{ t("添加 Key") }}</el-button
            ><el-button
              link
              :loading="testing === row.code"
              :disabled="!row.adapter_available"
              @click="testProvider(row)"
              >{{ t("测试") }}</el-button
            ></template
          ></el-table-column
        >
      </el-table>
    </article>
    <el-dialog
      v-model="editVisible"
      :title="t('配置 {name}', { name: editing?.name ?? '' })"
      width="min(620px, 94vw)"
    >
      <el-form label-position="top">
        <div class="form-grid">
          <el-form-item :label="t('启用')"><el-switch v-model="editForm.enabled" /></el-form-item>
          <el-form-item :label="t('优先级（数值越小越优先）')"
            ><el-input-number v-model="editForm.priority" :min="0" :max="10000"
          /></el-form-item>
          <el-form-item :label="t('权重')"
            ><el-input-number v-model="editForm.weight" :min="1" :max="1000"
          /></el-form-item>
          <el-form-item :label="t('超时时间（毫秒）')"
            ><el-input-number v-model="editForm.timeout_ms" :min="500" :max="120000" :step="500"
          /></el-form-item>
          <el-form-item :label="t('单个 Key 最大重试次数')"
            ><el-input-number v-model="editForm.max_retries" :min="0" :max="3"
          /></el-form-item>
          <el-form-item :label="t('自定义接口地址')" class="wide"
            ><el-input
              v-model="customEndpoint"
              placeholder="https://provider.example/full/endpoint"
          /></el-form-item>
        </div>
      </el-form>
      <template #footer
        ><el-button @click="editVisible = false">{{ t("取消") }}</el-button
        ><el-button type="primary" @click="save">{{ t("保存设置") }}</el-button></template
      >
    </el-dialog>
  </section>
</template>
