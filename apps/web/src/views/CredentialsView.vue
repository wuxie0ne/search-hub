<script setup lang="ts">
import { onMounted, reactive, ref } from "vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { request } from "@/api";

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
const providers = ref<Provider[]>([]);
const credentials = ref<Credential[]>([]);
const selectedProvider = ref("");
const loading = ref(false);
const dialog = ref(false);
const editingId = ref<string | null>(null);
const testingId = ref<string | null>(null);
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
  if (!selectedProvider.value && providers.value[0])
    selectedProvider.value = providers.value[0].instanceId;
  await loadCredentials();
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
    ElMessage.error(error instanceof Error ? error.message : "Unable to load credentials");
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
      if (!form.secret) throw new Error("API key is required");
      await request(`/api/admin/v1/providers/${selectedProvider.value}/credentials`, {
        method: "POST",
        body: JSON.stringify(form)
      });
    }
    dialog.value = false;
    ElMessage.success("Credential saved");
    await loadCredentials();
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "Save failed");
  }
}
async function remove(credential: Credential) {
  try {
    await ElMessageBox.confirm(`Permanently delete ${credential.alias}?`, "Delete credential", {
      type: "warning"
    });
  } catch {
    return;
  }
  try {
    await request(`/api/admin/v1/credentials/${credential.id}`, { method: "DELETE" });
    await loadCredentials();
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "Delete failed");
  }
}
async function reset(credential: Credential) {
  try {
    await request(`/api/admin/v1/credentials/${credential.id}/reset`, { method: "POST" });
    ElMessage.success("Credential restored");
    await loadCredentials();
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "Reset failed");
  }
}
async function test(credential: Credential) {
  try {
    await ElMessageBox.confirm(
      "This uses the real provider API and may consume quota.",
      "Test credential",
      { type: "warning" }
    );
  } catch {
    return;
  }
  testingId.value = credential.id;
  try {
    const result = await request<{ result_count: number }>(
      `/api/admin/v1/credentials/${credential.id}/test`,
      { method: "POST" }
    );
    ElMessage.success(`Search test returned ${result.result_count} results`);
    await loadCredentials();
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "Credential test failed");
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
        <p class="eyebrow">Key pool</p>
        <h2>Provider credentials</h2>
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
        <el-button type="primary" @click="openCreate">Add credential</el-button>
      </div>
    </div>
    <article class="panel">
      <el-table :data="credentials" row-key="id" size="small">
        <el-table-column prop="alias" label="Alias" min-width="140"
          ><template #default="{ row }"
            ><strong>{{ row.alias }}</strong
            ><br /><span class="mono">{{ row.credential_type }}</span></template
          ></el-table-column
        >
        <el-table-column prop="masked_secret" label="Secret" width="130"
          ><template #default="{ row }"
            ><span class="mono">{{ row.masked_secret }}</span></template
          ></el-table-column
        >
        <el-table-column label="Status" width="105"
          ><template #default="{ row }"
            ><el-tag :type="statusType(row.status)" size="small">{{ row.status }}</el-tag></template
          ></el-table-column
        >
        <el-table-column label="RPM / concurrent" width="125"
          ><template #default="{ row }"
            >{{ row.rpm_limit ?? "∞" }} / {{ row.max_concurrency }}</template
          ></el-table-column
        >
        <el-table-column label="Live use" width="120"
          ><template #default="{ row }"
            >{{ row.rpm_used }} RPM<br />{{ row.inflight }} in flight</template
          ></el-table-column
        >
        <el-table-column label="Usage" width="140"
          ><template #default="{ row }"
            >{{ row.total_requests }} requests<br /><span style="color: var(--muted)"
              >{{ row.total_failures }} failures</span
            ></template
          ></el-table-column
        >
        <el-table-column label="Quota" min-width="175"
          ><template #default="{ row }"
            >{{ row.daily_used }} / {{ row.daily_quota ?? "Unknown" }} daily<br />{{
              row.monthly_used
            }}
            / {{ row.monthly_quota ?? "Unknown" }} monthly<br /><span class="mono">{{
              row.quota_unit
            }}</span></template
          ></el-table-column
        >
        <el-table-column label="Last error" min-width="180" show-overflow-tooltip
          ><template #default="{ row }"
            ><span class="danger">{{ row.last_error ?? "—" }}</span></template
          ></el-table-column
        >
        <el-table-column label="Actions" width="230" fixed="right"
          ><template #default="{ row }"
            ><el-button link type="primary" @click="openEdit(row)">Edit</el-button
            ><el-button link :loading="testingId === row.id" @click="test(row)">Test</el-button
            ><el-button link @click="reset(row)">Restore</el-button
            ><el-button link type="danger" @click="remove(row)">Delete</el-button></template
          ></el-table-column
        >
      </el-table>
    </article>
    <el-dialog
      v-model="dialog"
      :title="editingId ? 'Edit credential' : 'Add credential'"
      width="min(650px, 94vw)"
    >
      <el-form label-position="top">
        <div class="form-grid">
          <el-form-item label="Alias"><el-input v-model="form.alias" /></el-form-item>
          <el-form-item label="Credential type"
            ><el-input v-model="form.credential_type"
          /></el-form-item>
          <el-form-item label="API key" class="wide"
            ><el-input
              v-model="form.secret"
              type="password"
              show-password
              :placeholder="
                editingId ? 'Leave blank to keep the existing key' : 'Provider API key'
              "
          /></el-form-item>
          <el-form-item label="Weight"
            ><el-input-number v-model="form.weight" :min="1" :max="1000"
          /></el-form-item>
          <el-form-item label="RPM limit"
            ><el-input-number v-model="form.rpm_limit" :min="1"
          /></el-form-item>
          <el-form-item label="Max concurrency"
            ><el-input-number v-model="form.max_concurrency" :min="1"
          /></el-form-item>
          <el-form-item label="Daily quota"
            ><el-input-number v-model="form.daily_quota" :min="0"
          /></el-form-item>
          <el-form-item label="Monthly quota"
            ><el-input-number v-model="form.monthly_quota" :min="0"
          /></el-form-item>
          <el-form-item label="Quota unit"><el-input v-model="form.quota_unit" /></el-form-item>
          <el-form-item label="Quota timezone"
            ><el-input v-model="form.quota_timezone"
          /></el-form-item>
        </div>
      </el-form>
      <template #footer
        ><el-button @click="dialog = false">Cancel</el-button
        ><el-button type="primary" @click="save">Save credential</el-button></template
      >
    </el-dialog>
  </section>
</template>
