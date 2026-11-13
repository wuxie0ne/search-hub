<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { useRoute, useRouter } from "vue-router";
import { request } from "@/api";
import { copyText } from "@/clipboard";
import { dateLocale, t } from "@/i18n";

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
  provider_name?: string;
  provider_code?: string;
  provider_enabled?: boolean;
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
  quota_timezone: string;
  total_requests: number;
  total_success: number;
  total_failures: number;
  last_used_at?: string;
  last_success_at?: string;
  last_error?: string;
  cooldown_until?: string;
  quota_reset_at?: string;
  rpm_used: number;
  daily_used: number;
  monthly_used: number;
  inflight: number;
}
const providers = ref<Provider[]>([]);
const credentials = ref<Credential[]>([]);
const selectedProvider = ref("all");
const filter = ref("");
const statusFilter = ref("all");
const loading = ref(false);
const dialog = ref(false);
const editingId = ref<string | null>(null);
const testingId = ref<string | null>(null);
const secretLoadingId = ref<string | null>(null);
const secretDialog = ref(false);
const revealedCredential = ref<Credential | null>(null);
const revealedSecret = ref("");
const advancedPanels = ref<string[]>([]);
const route = useRoute();
const router = useRouter();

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
  provider_instance_id: "",
  alias: "",
  credential_type: "api_key",
  secret: "",
  weight: 1,
  rpm_limit: null as number | null,
  max_concurrency: 1,
  daily_quota: null as number | null,
  monthly_quota: null as number | null,
  quota_unit: "requests",
  quota_timezone: "UTC"
});

const filteredCredentials = computed(() => {
  const needle = filter.value.trim().toLowerCase();
  return credentials.value.filter((credential) => {
    const statusMatches = statusFilter.value === "all" || credential.status === statusFilter.value;
    if (!statusMatches) return false;
    if (!needle) return true;
    const searchable = [
      credential.provider_name,
      credential.provider_code,
      credential.alias,
      credential.credential_type,
      statusLabel(credential.status)
    ]
      .filter(Boolean)
      .join(" ")
      .toLowerCase();
    return searchable.includes(needle);
  });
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
  await loadCredentials();
  if (route.query.addKey === "1" && selectedProvider.value !== "all") {
    openCreate();
    await router.replace({ name: "credentials", query: { provider: selectedProvider.value } });
  }
}
async function loadCredentials() {
  loading.value = true;
  try {
    const endpoint =
      selectedProvider.value === "all"
        ? "/api/admin/v1/credentials"
        : `/api/admin/v1/providers/${selectedProvider.value}/credentials`;
    const rows = (await request<{ credentials: Credential[] }>(endpoint)).credentials;
    const selected = providers.value.find(
      (provider) => provider.instanceId === selectedProvider.value
    );
    credentials.value = selected
      ? rows.map((credential) => ({
          ...credential,
          provider_name: selected.name,
          provider_code: selected.code
        }))
      : rows;
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : t("Key 加载失败"));
  } finally {
    loading.value = false;
  }
}
function openCreate() {
  editingId.value = null;
  advancedPanels.value = [];
  Object.assign(form, {
    provider_instance_id: selectedProvider.value === "all" ? "" : selectedProvider.value,
    alias: "",
    credential_type: "api_key",
    secret: "",
    weight: 1,
    rpm_limit: null,
    max_concurrency: 1,
    daily_quota: null,
    monthly_quota: null,
    quota_unit: "requests",
    quota_timezone: "UTC"
  });
  dialog.value = true;
}
function openEdit(credential: Credential) {
  editingId.value = credential.id;
  advancedPanels.value = ["advanced"];
  Object.assign(form, {
    provider_instance_id: credential.provider_instance_id,
    alias: credential.alias,
    credential_type: credential.credential_type,
    secret: "",
    weight: credential.weight,
    rpm_limit: credential.rpm_limit,
    max_concurrency: credential.max_concurrency,
    daily_quota: credential.daily_quota,
    monthly_quota: credential.monthly_quota,
    quota_unit: credential.quota_unit,
    quota_timezone: credential.quota_timezone
  });
  dialog.value = true;
}
function optionalValues() {
  return {
    alias: form.alias.trim() || undefined,
    credential_type: form.credential_type.trim() || "api_key",
    weight: form.weight || 1,
    rpm_limit: form.rpm_limit || null,
    max_concurrency: form.max_concurrency || 1,
    daily_quota: form.daily_quota,
    monthly_quota: form.monthly_quota,
    quota_unit: form.quota_unit.trim() || "requests",
    quota_timezone: form.quota_timezone.trim() || "UTC"
  };
}
async function save() {
  try {
    const providerId = form.provider_instance_id || selectedProvider.value;
    if (!providerId || providerId === "all") throw new Error(t("请选择渠道"));
    if (!editingId.value && !form.secret) throw new Error(t("请输入 API Key"));
    if (editingId.value) {
      await request(`/api/admin/v1/credentials/${editingId.value}`, {
        method: "PATCH",
        body: JSON.stringify({
          ...optionalValues(),
          ...(form.secret ? { secret: form.secret } : {})
        })
      });
    } else {
      await request(`/api/admin/v1/providers/${providerId}/credentials`, {
        method: "POST",
        body: JSON.stringify({ ...optionalValues(), secret: form.secret })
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
async function credentialSecret(credential: Credential): Promise<string> {
  return (await request<{ secret: string }>(`/api/admin/v1/credentials/${credential.id}/secret`))
    .secret;
}
async function revealSecret(credential: Credential) {
  secretLoadingId.value = credential.id;
  try {
    revealedSecret.value = await credentialSecret(credential);
    revealedCredential.value = credential;
    secretDialog.value = true;
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : t("密钥查看失败"));
  } finally {
    secretLoadingId.value = null;
  }
}
async function copySecret(credential: Credential) {
  secretLoadingId.value = credential.id;
  try {
    await copyText(await credentialSecret(credential));
    ElMessage.success(t("密钥已复制"));
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : t("复制失败"));
  } finally {
    secretLoadingId.value = null;
  }
}
async function copyRevealedSecret() {
  try {
    await copyText(revealedSecret.value);
    ElMessage.success(t("密钥已复制"));
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : t("复制失败"));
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
        <h2>{{ selectedProvider === "all" ? t("全部 API Key") : t("渠道 API Key") }}</h2>
      </div>
      <div style="display: flex; gap: 10px; flex-wrap: wrap">
        <el-select
          v-model="selectedProvider"
          filterable
          style="width: 180px"
          @change="loadCredentials"
        >
          <el-option :label="t('全部渠道')" value="all" />
          <el-option
            v-for="provider in providers"
            :key="provider.instanceId"
            :label="provider.name"
            :value="provider.instanceId"
          />
        </el-select>
        <el-input
          v-model="filter"
          :placeholder="t('搜索 Key、渠道或类型')"
          clearable
          style="width: 220px"
        />
        <el-select v-model="statusFilter" style="width: 130px">
          <el-option :label="t('全部状态')" value="all" />
          <el-option
            v-for="status in Object.keys(statusLabels)"
            :key="status"
            :label="statusLabel(status)"
            :value="status"
          />
        </el-select>
        <el-button type="primary" @click="openCreate">{{ t("添加 Key") }}</el-button>
      </div>
    </div>
    <article class="panel">
      <el-table
        :data="filteredCredentials"
        row-key="id"
        size="small"
        :default-sort="{ prop: 'provider_name', order: 'ascending' }"
      >
        <el-table-column prop="provider_name" :label="t('渠道')" min-width="130" sortable>
          <template #default="{ row }"
            ><strong>{{ row.provider_name ?? "—" }}</strong
            ><br /><span class="mono">{{ row.provider_code ?? "—" }}</span></template
          >
        </el-table-column>
        <el-table-column prop="alias" :label="t('别名')" min-width="140" sortable>
          <template #default="{ row }"
            ><strong>{{ row.alias }}</strong
            ><br /><span class="mono">{{ row.credential_type }}</span></template
          >
        </el-table-column>
        <el-table-column :label="t('密钥')" width="180">
          <template #default="{ row }">
            <span class="mono">{{ row.masked_secret }}</span><br />
            <el-button link type="primary" @click="revealSecret(row)">{{ t("查看") }}</el-button>
            <el-button link :loading="secretLoadingId === row.id" @click="copySecret(row)">{{
              t("复制")
            }}</el-button>
          </template>
        </el-table-column>
        <el-table-column prop="status" :label="t('状态')" width="105" sortable>
          <template #default="{ row }"
            ><el-tag :type="statusType(row.status)" size="small">{{
              statusLabel(row.status)
            }}</el-tag></template
          >
        </el-table-column>
        <el-table-column prop="rpm_limit" :label="t('RPM / 并发')" width="125" sortable>
          <template #default="{ row }"
            >{{ row.rpm_limit ?? "∞" }} / {{ row.max_concurrency }}</template
          >
        </el-table-column>
        <el-table-column prop="inflight" :label="t('实时用量')" width="120" sortable>
          <template #default="{ row }"
            >{{ row.rpm_used }} RPM<br />{{
              t("{count} 个进行中", { count: row.inflight })
            }}</template
          >
        </el-table-column>
        <el-table-column prop="total_requests" :label="t('累计用量')" width="140" sortable>
          <template #default="{ row }"
            >{{ t("{count} 次请求", { count: row.total_requests }) }}<br /><span
              style="color: var(--muted)"
              >{{ t("{count} 次失败", { count: row.total_failures }) }}</span
            ></template
          >
        </el-table-column>
        <el-table-column prop="daily_used" :label="t('额度')" min-width="175" sortable>
          <template #default="{ row }"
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
          >
        </el-table-column>
        <el-table-column prop="last_used_at" :label="t('最后使用')" width="175" sortable>
          <template #default="{ row }">{{
            row.last_used_at ? new Date(row.last_used_at).toLocaleString(dateLocale) : "—"
          }}</template>
        </el-table-column>
        <el-table-column prop="last_error" :label="t('最近错误')" min-width="180" sortable>
          <template #default="{ row }"
            ><span class="danger">{{ row.last_error ?? "—" }}</span></template
          >
        </el-table-column>
        <el-table-column :label="t('操作')" width="230" fixed="right">
          <template #default="{ row }"
            ><el-button link type="primary" @click="openEdit(row)">{{ t("编辑") }}</el-button
            ><el-button link :loading="testingId === row.id" @click="test(row)">{{
              t("测试")
            }}</el-button
            ><el-button link @click="reset(row)">{{ t("恢复") }}</el-button
            ><el-button link type="danger" @click="remove(row)">{{
              t("删除")
            }}</el-button></template
          >
        </el-table-column>
      </el-table>
    </article>
    <el-dialog
      v-model="dialog"
      :title="editingId ? t('编辑 Key') : t('添加 Key')"
      width="min(650px, 94vw)"
    >
      <el-form label-position="top">
        <div class="form-grid">
          <el-form-item :label="t('渠道')" required>
            <el-select
              v-model="form.provider_instance_id"
              filterable
              :disabled="Boolean(editingId)"
              style="width: 100%"
            >
              <el-option
                v-for="provider in providers"
                :key="provider.instanceId"
                :label="provider.name"
                :value="provider.instanceId"
              />
            </el-select>
          </el-form-item>
          <el-form-item :label="t('别名（可选）')">
            <el-input v-model="form.alias" :placeholder="t('留空自动生成')" />
          </el-form-item>
          <el-form-item :label="t('API Key')" class="wide" required>
            <el-input
              v-model="form.secret"
              type="password"
              show-password
              :placeholder="editingId ? t('留空则保留现有 Key') : t('填写 API Key')"
            />
          </el-form-item>
        </div>
        <el-collapse v-model="advancedPanels">
          <el-collapse-item :title="t('高级设置（可选）')" name="advanced">
            <div class="form-grid">
              <el-form-item :label="t('凭据类型（可选）')"
                ><el-input v-model="form.credential_type"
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
              <el-form-item :label="t('额度单位')"
                ><el-input v-model="form.quota_unit"
              /></el-form-item>
              <el-form-item :label="t('额度时区')"
                ><el-input v-model="form.quota_timezone"
              /></el-form-item>
            </div>
          </el-collapse-item>
        </el-collapse>
      </el-form>
      <template #footer
        ><el-button @click="dialog = false">{{ t("取消") }}</el-button
        ><el-button type="primary" @click="save">{{ t("保存 Key") }}</el-button></template
      >
    </el-dialog>
    <el-dialog v-model="secretDialog" :title="t('查看密钥')" width="min(680px, 94vw)">
      <p>{{ revealedCredential?.provider_name }} · {{ revealedCredential?.alias }}</p>
      <div class="secret-reveal mono">{{ revealedSecret }}</div>
      <template #footer>
        <el-button @click="secretDialog = false">{{ t("关闭") }}</el-button>
        <el-button type="primary" @click="copyRevealedSecret">{{ t("复制密钥") }}</el-button>
      </template>
    </el-dialog>
  </section>
</template>
