<script setup lang="ts">
import { onMounted, reactive, ref } from "vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { request } from "@/api";

interface Token {
  id: string;
  name: string;
  token_prefix: string;
  scopes: string[];
  allowed_providers: string[];
  rpm_limit: number | null;
  daily_limit: number | null;
  monthly_limit: number | null;
  enabled: boolean;
  expires_at?: string;
  last_used_at?: string;
  created_at: string;
}
interface Provider {
  code: string;
  name: string;
}
const tokens = ref<Token[]>([]);
const providers = ref<Provider[]>([]);
const dialog = ref(false);
const plaintext = ref("");
const form = reactive({
  name: "",
  scopes: ["search:read", "fetch:read", "providers:read"],
  allowed_providers: [] as string[],
  rpm_limit: 120,
  daily_limit: 5000,
  monthly_limit: 50000,
  expires_at: ""
});
async function load() {
  try {
    [tokens.value, providers.value] = await Promise.all([
      request<{ tokens: Token[] }>("/api/admin/v1/tokens").then((response) => response.tokens),
      request<{ providers: Provider[] }>("/api/admin/v1/providers").then(
        (response) => response.providers
      )
    ]);
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "Unable to load tokens");
  }
}
function openCreate() {
  plaintext.value = "";
  Object.assign(form, {
    name: "",
    scopes: ["search:read", "fetch:read", "providers:read"],
    allowed_providers: [],
    rpm_limit: 120,
    daily_limit: 5000,
    monthly_limit: 50000,
    expires_at: ""
  });
  dialog.value = true;
}
async function createToken() {
  try {
    const response = await request<{ token: { plaintext: string } }>("/api/admin/v1/tokens", {
      method: "POST",
      body: JSON.stringify({ ...form, expires_at: form.expires_at || null })
    });
    plaintext.value = response.token.plaintext;
    await load();
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "Token creation failed");
  }
}
async function revoke(token: Token) {
  try {
    await ElMessageBox.confirm(
      `Revoke ${token.name}? Existing clients will immediately lose access.`,
      "Revoke token",
      { type: "warning" }
    );
  } catch {
    return;
  }
  try {
    await request(`/api/admin/v1/tokens/${token.id}`, { method: "DELETE" });
    await load();
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "Revoke failed");
  }
}
async function copy(value: string) {
  await navigator.clipboard.writeText(value);
  ElMessage.success("Copied");
}
onMounted(load);
</script>

<template>
  <section class="page-section">
    <div class="toolbar">
      <div>
        <p class="eyebrow">Agent access</p>
        <h2>API and MCP tokens</h2>
      </div>
      <el-button type="primary" @click="openCreate">Create token</el-button>
    </div>
    <article class="panel">
      <el-table :data="tokens" size="small">
        <el-table-column prop="name" label="Name" min-width="150"
          ><template #default="{ row }"
            ><strong>{{ row.name }}</strong
            ><br /><span class="mono">{{ row.token_prefix }}…</span></template
          ></el-table-column
        >
        <el-table-column label="Scopes" min-width="230"
          ><template #default="{ row }"
            ><div style="display: flex; gap: 4px; flex-wrap: wrap">
              <el-tag v-for="scope in row.scopes" :key="scope" size="small" effect="plain">{{
                scope
              }}</el-tag>
            </div></template
          ></el-table-column
        >
        <el-table-column label="Provider allowlist" min-width="150"
          ><template #default="{ row }">{{
            row.allowed_providers.length ? row.allowed_providers.join(", ") : "All providers"
          }}</template></el-table-column
        >
        <el-table-column label="Limits" min-width="160"
          ><template #default="{ row }"
            >{{ row.rpm_limit ?? "∞" }} RPM · {{ row.daily_limit ?? "∞" }} daily ·
            {{ row.monthly_limit ?? "∞" }} monthly</template
          ></el-table-column
        >
        <el-table-column label="Last used" width="175"
          ><template #default="{ row }">{{
            row.last_used_at ? new Date(row.last_used_at).toLocaleString() : "Never"
          }}</template></el-table-column
        >
        <el-table-column label="State" width="90"
          ><template #default="{ row }"
            ><el-tag :type="row.enabled ? 'success' : 'danger'">{{
              row.enabled ? "Active" : "Revoked"
            }}</el-tag></template
          ></el-table-column
        >
        <el-table-column label="Actions" width="90"
          ><template #default="{ row }"
            ><el-button v-if="row.enabled" link type="danger" @click="revoke(row)"
              >Revoke</el-button
            ></template
          ></el-table-column
        >
      </el-table>
    </article>
    <el-dialog v-model="dialog" title="Create Agent token" width="min(620px, 94vw)">
      <template v-if="!plaintext">
        <el-form label-position="top">
          <div class="form-grid">
            <el-form-item label="Name" class="wide"
              ><el-input v-model="form.name" placeholder="Codex laptop"
            /></el-form-item>
            <el-form-item label="Scopes" class="wide"
              ><el-select v-model="form.scopes" multiple
                ><el-option label="Search" value="search:read" /><el-option
                  label="Fetch"
                  value="fetch:read" /><el-option
                  label="Provider status"
                  value="providers:read" /></el-select
            ></el-form-item>
            <el-form-item label="Provider allowlist" class="wide"
              ><el-select
                v-model="form.allowed_providers"
                multiple
                filterable
                placeholder="Leave empty for all providers"
                ><el-option
                  v-for="provider in providers"
                  :key="provider.code"
                  :label="provider.name"
                  :value="provider.code" /></el-select
            ></el-form-item>
            <el-form-item label="RPM limit"
              ><el-input-number v-model="form.rpm_limit" :min="1"
            /></el-form-item>
            <el-form-item label="Daily limit"
              ><el-input-number v-model="form.daily_limit" :min="1"
            /></el-form-item>
            <el-form-item label="Monthly limit"
              ><el-input-number v-model="form.monthly_limit" :min="1"
            /></el-form-item>
            <el-form-item label="Expiry"
              ><el-date-picker
                v-model="form.expires_at"
                type="datetime"
                value-format="YYYY-MM-DDTHH:mm:ss.SSSZ"
            /></el-form-item>
          </div>
        </el-form>
      </template>
      <template v-else>
        <p>This token is shown once. Store it in the Agent secret store and never commit it.</p>
        <div class="secret-once mono">{{ plaintext }}</div>
        <el-button style="margin-top: 12px" @click="copy(plaintext)">Copy token</el-button>
      </template>
      <template #footer
        ><el-button @click="dialog = false">{{ plaintext ? "Close" : "Cancel" }}</el-button
        ><el-button v-if="!plaintext" type="primary" :disabled="!form.name" @click="createToken"
          >Create</el-button
        ></template
      >
    </el-dialog>
  </section>
</template>
