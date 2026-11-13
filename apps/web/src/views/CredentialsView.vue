<script setup lang="ts">
import { onMounted, reactive, ref } from "vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { useRoute, useRouter } from "vue-router";
import { request } from "@/api";
import { t } from "@/i18n";

interface Provider {
  instanceId: string;
  name: string;
  code: string;
  credential_mode: string;
  adapter_available: boolean;
}
interface Credential {
  id: string;
  provider_instance_id: string;
  alias: string;
  credential_type: string;
  masked_secret: string;
  status: string;
  weight: number;
  rpm_limit: number | null;
  max_concurrency: number;
  daily_quota: number | null;
  monthly_quota: number | null;
  quota_unit: string;
  total_requests: number;
  total_success: number;
  total_failures: number;
  last_used_at?: string;
  last_error?: string;
  cooldown_until?: string;
  quota_reset_at?: string;
  rpm_used: number;
  daily_used: number;
  monthly_used: number;
  inflight: number;
}
const route = useRoute();
const router = useRouter();
const providers = ref<Provider[]>([]);
const credentials = ref<Credential[]>([]);
const selectedProvider = ref("");
const loading = ref(false);
const dialog = ref(false);
const editingId = ref<string | null>(null);
const testingId = ref<string | null>(null);

const statusLabels: Record<string, string> = {
  active: "可用",
  testing: "测试中",
  cooldown: "冷却中",
  exhausted: "额度耗尽",
  invalid: "密钥无效",
  disabled: "已停用"
};
const quotaUnitLabels: Record<string, string> = {
  requests: "请求",
  credits: "额度点",
  tokens: "Token",
  usd: "美元"
};
function statusLabel(status: string) {
  return t(statusLabels[status] ?? status);
}
function quotaUnitLabel(unit: string) {
  return t(quotaUnitLabels[unit] ?? unit);
}

const form = reactive({
  alias: "",
  credential_type: "api_key",
  secret: "",
  weight: 1,
  rpm_limit: 60,
  max_concurrency: 1,
  daily_quota: 1000,
  monthly_quota: 10000,
  quota_unit: "requests",
  quota_timezone: "UTC"
});

async function loadProviders() {
  providers.value = (await request<{ providers: Provider[] }>("/api/admin/v1/providers")).providers;
  const requestedProvider =
    typeof route.query.provider === "string" ? route.query.provider : undefined;
  if (
    requestedProvider &&
    providers.value.some((provider) => provider.instanceId === requestedProvider)
  )
    selectedProvider.value = requestedProvider;
  else if (!selectedProvider.value && providers.value[0])
    selectedProvider.value = providers.value[0].instanceId;
  await loadCredentials();
  if (route.query.addKey === "1" && selectedProvider.value) {
    openCreate();
    await router.replace({ name: "credentials", query: { provider: selectedProvider.value } });
  }
}
async function loadCredentials() {
  if (!selectedProvider.value) return;
  loading.value = true;
  try {
    credentials.value = (
      await request<{ credentials: Credential[] }>(
        `/api/admin/v1/providers/${selectedProvider.value}/credentials`
      )
    ).credentials;
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : t("Key 加载失败"));
  } finally {
    loading.value = false;
  }
}
function openCreate() {
  editingId.value = null;
  Object.assign(form, {
    alias: "",
    credential_type: "api_key",
    secret: "",
    weight: 1,
    rpm_limit: 60,
    max_concurrency: 1,
    daily_quota: 1000,
    monthly_quota: 10000,
    quota_unit: "requests",
    quota_timezone: "UTC"
  });
  dialog.value = true;
}
function openEdit(credential: Credential) {
  editingId.value = credential.id;
  Object.assign(form, {
    alias: credential.alias,
    credential_type: credential.credential_type,
    secret: "",
    weight: credential.weight,
    rpm_limit: credential.rpm_limit,
    max_concurrency: credential.max_concurrency,
    daily_quota: credential.daily_quota,
    monthly_quota: credential.monthly_quota,
    quota_unit: credential.quota_unit,
    quota_timezone: "UTC"
  });
  dialog.value = true;
}
async function save() {
  try {
    if (editingId.value) {
      await request(`/api/admin/v1/credentials/${editingId.value}`, {
        method: "PATCH",
        body: JSON.stringify({ ...form, ...(form.secret ? {} : { secret: undefined }) })
      });
    } else {
      if (!form.secret) throw new Error(t("请输入 API Key"));
      await request(`/api/admin/v1/providers/${selectedProvider.value}/credentials`, {
        method: "POST",
        body: JSON.stringify(form)
      });
    }
    dialog.value = false;
    ElMessage.success(t("Key 已保存"));
    await loadCredentials();
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : t("保存失败"));
  }
}
async function remove(credential: Credential) {
  try {
    await ElMessageBox.confirm(
      t("确定永久删除 {name}？", { name: credential.alias }),
      t("删除 Key"),
      {
        type: "warning"
      }
    );
  } catch {
    return;
  }
  try {
    await request(`/api/admin/v1/credentials/${credential.id}`, { method: "DELETE" });
    await loadCredentials();
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : t("删除失败"));
  }
}
async function reset(credential: Credential) {
  try {
    await request(`/api/admin/v1/credentials/${credential.id}/reset`, { method: "POST" });
    ElMessage.success(t("Key 已恢复"));
    await loadCredentials();
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : t("恢复失败"));
  }
}
async function test(credential: Credential) {
  try {
    await ElMessageBox.confirm(t("此操作会调用真实渠道接口并可能消耗额度。"), t("测试 Key"), {
      type: "warning"
    });
  } catch {
    return;
  }
  testingId.value = credential.id;
  try {
    const result = await request<{ result_count: number }>(
      `/api/admin/v1/credentials/${credential.id}/test`,
      { method: "POST" }
    );
    ElMessage.success(t("搜索测试返回 {count} 条结果", { count: result.result_count }));
    await loadCredentials();
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : t("Key 测试失败"));
  } finally {
    testingId.value = null;
  }
}
function statusType(status: string) {
  return status === "active" ? "success" : status === "cooldown" ? "warning" : "danger";
}
onMounted(loadProviders);
</script>

<template>
  <section class="page-section" v-loading="loading">
    <div class="toolbar">
      <div>
        <p class="eyebrow">{{ t("Key 池") }}</p>
        <h2>{{ t("渠道 API Key") }}</h2>
      </div>
      <div style="display: flex; gap: 10px; flex-wrap: wrap">
        <el-select
          v-model="selectedProvider"
          filterable
          style="width: 240px"
          @change="loadCredentials"
          ><el-option
            v-for="provider in providers"
            :key="provider.instanceId"
            :label="provider.name"
            :value="provider.instanceId"
        /></el-select>
        <el-button type="primary" @click="openCreate">{{ t("添加 Key") }}</el-button>
      </div>
    </div>
    <article class="panel">
      <el-table :data="credentials" row-key="id" size="small">
        <el-table-column prop="alias" :label="t('别名')" min-width="140"
          ><template #default="{ row }"
            ><strong>{{ row.alias }}</strong
            ><br /><span class="mono">{{ row.credential_type }}</span></template
          ></el-table-column
        >
        <el-table-column prop="masked_secret" :label="t('密钥')" width="130"
          ><template #default="{ row }"
            ><span class="mono">{{ row.masked_secret }}</span></template
          ></el-table-column
        >
        <el-table-column :label="t('状态')" width="105"
          ><template #default="{ row }"
            ><el-tag :type="statusType(row.status)" size="small">{{
              statusLabel(row.status)
            }}</el-tag></template
          ></el-table-column
        >
        <el-table-column :label="t('RPM / 并发')" width="125"
          ><template #default="{ row }"
            >{{ row.rpm_limit ?? "∞" }} / {{ row.max_concurrency }}</template
          ></el-table-column
        >
        <el-table-column :label="t('实时用量')" width="120"
          ><template #default="{ row }"
            >{{ row.rpm_used }} RPM<br />{{
              t("{count} 个进行中", { count: row.inflight })
            }}</template
          ></el-table-column
        >
        <el-table-column :label="t('累计用量')" width="140"
          ><template #default="{ row }"
            >{{ t("{count} 次请求", { count: row.total_requests }) }}<br /><span
              style="color: var(--muted)"
              >{{ t("{count} 次失败", { count: row.total_failures }) }}</span
            ></template
          ></el-table-column
        >
        <el-table-column :label="t('额度')" min-width="175"
          ><template #default="{ row }"
            >{{
              t("{used} / {quota} / 日", {
                used: row.daily_used,
                quota: row.daily_quota ?? t("未知")
              })
            }}<br />{{
              t("{used} / {quota} / 月", {
                used: row.monthly_used,
                quota: row.monthly_quota ?? t("未知")
              })
            }}<br /><span class="mono">{{ quotaUnitLabel(row.quota_unit) }}</span></template
          ></el-table-column
        >
        <el-table-column :label="t('最近错误')" min-width="180" show-overflow-tooltip
          ><template #default="{ row }"
            ><span class="danger">{{ row.last_error ?? "—" }}</span></template
          ></el-table-column
        >
        <el-table-column :label="t('操作')" width="230" fixed="right"
          ><template #default="{ row }"
            ><el-button link type="primary" @click="openEdit(row)">{{ t("编辑") }}</el-button
            ><el-button link :loading="testingId === row.id" @click="test(row)">{{
              t("测试")
            }}</el-button
            ><el-button link @click="reset(row)">{{ t("恢复") }}</el-button
            ><el-button link type="danger" @click="remove(row)">{{
              t("删除")
            }}</el-button></template
          ></el-table-column
        >
      </el-table>
    </article>
    <el-dialog
      v-model="dialog"
      :title="editingId ? t('编辑 Key') : t('添加 Key')"
      width="min(650px, 94vw)"
    >
      <el-form label-position="top">
        <div class="form-grid">
          <el-form-item :label="t('别名')"><el-input v-model="form.alias" /></el-form-item>
          <el-form-item :label="t('凭据类型')"
            ><el-input v-model="form.credential_type"
          /></el-form-item>
          <el-form-item label="API Key" class="wide"
            ><el-input
              v-model="form.secret"
              type="password"
              show-password
              :placeholder="editingId ? t('留空则保留现有 Key') : t('渠道 API Key')"
          /></el-form-item>
          <el-form-item :label="t('权重')"
            ><el-input-number v-model="form.weight" :min="1" :max="1000"
          /></el-form-item>
          <el-form-item :label="t('RPM 上限')"
            ><el-input-number v-model="form.rpm_limit" :min="1"
          /></el-form-item>
          <el-form-item :label="t('最大并发数')"
            ><el-input-number v-model="form.max_concurrency" :min="1"
          /></el-form-item>
          <el-form-item :label="t('每日额度')"
            ><el-input-number v-model="form.daily_quota" :min="0"
          /></el-form-item>
          <el-form-item :label="t('每月额度')"
            ><el-input-number v-model="form.monthly_quota" :min="0"
          /></el-form-item>
          <el-form-item :label="t('额度单位')"><el-input v-model="form.quota_unit" /></el-form-item>
          <el-form-item :label="t('额度时区')"
            ><el-input v-model="form.quota_timezone"
          /></el-form-item>
        </div>
      </el-form>
      <template #footer
        ><el-button @click="dialog = false">{{ t("取消") }}</el-button
        ><el-button type="primary" @click="save">{{ t("保存 Key") }}</el-button></template
      >
    </el-dialog>
  </section>
</template>
