<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { request } from "@/api";
import AppIcon from "@/components/AppIcon.vue";
import StatusBadge from "@/components/StatusBadge.vue";

interface ProviderItem {
  id: string;
  name: string;
  description: string;
  credentialMode: "required" | "optional";
  capabilities: string[];
  website: string;
  defaultEndpoint: string;
  enabled: boolean;
  priority: number;
  weight: number;
  baseUrl: string | null;
  timeoutMs: number;
  circuitState: string;
  credentialCount: number;
  activeCredentialCount: number;
}

interface CredentialItem {
  id: string;
  providerCode: string;
  alias: string;
  status: "active" | "cooldown" | "exhausted" | "invalid" | "disabled";
  weight: number;
  rpmLimit: number | null;
  maxConcurrency: number;
  totalRequests: number;
  totalFailures: number;
  lastError: string | null;
  inflight: number;
  rpmUsed: number;
}

const providers = ref<ProviderItem[]>([]);
const loading = ref(false);

const settingsOpen = ref(false);
const editingProvider = ref<ProviderItem | null>(null);
const providerForm = ref({ priority: 100, weight: 1, timeoutMs: 10000, baseUrl: "" });

const drawerOpen = ref(false);
const activeProvider = ref<ProviderItem | null>(null);
const settingsTitle = computed(() => `${editingProvider.value?.name ?? ""} · 参数设置`);
const baseUrlLabel = computed(
  () => `自定义 Endpoint（留空使用默认：${editingProvider.value?.defaultEndpoint ?? ""}）`
);
const drawerTitle = computed(() => `${activeProvider.value?.name ?? ""} · Key 池管理`);
const credentials = ref<CredentialItem[]>([]);
const credLoading = ref(false);
const testingId = ref<string | null>(null);
const testingAnonymousCode = ref<string | null>(null);
const showAdvanced = ref(false);

const keyForm = ref({
  alias: "",
  secret: "",
  weight: 1,
  rpmLimit: null as number | null,
  maxConcurrency: 2
});

function statusTone(status: string) {
  if (status === "active") return "ok" as const;
  if (status === "cooldown") return "warn" as const;
  if (status === "invalid" || status === "exhausted") return "danger" as const;
  return "muted" as const;
}

async function loadProviders() {
  loading.value = true;
  try {
    const res = await request<{ providers: ProviderItem[] }>("/api/admin/v1/providers");
    providers.value = res.providers;
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "加载渠道失败");
  } finally {
    loading.value = false;
  }
}

async function toggleEnabled(row: ProviderItem, enabled: boolean) {
  try {
    await request(`/api/admin/v1/providers/${row.id}`, {
      method: "PATCH",
      body: JSON.stringify({ enabled })
    });
    ElMessage.success(`${row.name} 已${enabled ? "启用" : "停用"}`);
    await loadProviders();
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "更新失败");
    await loadProviders();
  }
}

function openSettings(row: ProviderItem) {
  editingProvider.value = row;
  providerForm.value.priority = row.priority;
  providerForm.value.weight = row.weight;
  providerForm.value.timeoutMs = row.timeoutMs;
  providerForm.value.baseUrl = row.baseUrl ?? "";
  settingsOpen.value = true;
}

async function saveProviderSettings() {
  if (!editingProvider.value) return;
  try {
    await request(`/api/admin/v1/providers/${editingProvider.value.id}`, {
      method: "PATCH",
      body: JSON.stringify({
        priority: providerForm.value.priority,
        weight: providerForm.value.weight,
        timeoutMs: providerForm.value.timeoutMs,
        baseUrl: providerForm.value.baseUrl.trim() || null
      })
    });
    settingsOpen.value = false;
    ElMessage.success("渠道参数已保存");
    await loadProviders();
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "保存失败");
  }
}

async function openKeys(row: ProviderItem) {
  activeProvider.value = row;
  drawerOpen.value = true;
  await loadCredentials(row.id);
}

async function loadCredentials(code: string) {
  credLoading.value = true;
  try {
    const res = await request<{ credentials: CredentialItem[] }>(
      `/api/admin/v1/credentials?provider=${encodeURIComponent(code)}`
    );
    credentials.value = res.credentials;
  } finally {
    credLoading.value = false;
  }
}

async function addCredential() {
  if (!activeProvider.value || !keyForm.value.secret.trim()) return;
  try {
    await request(`/api/admin/v1/providers/${activeProvider.value.id}/credentials`, {
      method: "POST",
      body: JSON.stringify({
        ...(keyForm.value.alias.trim() ? { alias: keyForm.value.alias.trim() } : {}),
        secret: keyForm.value.secret.trim(),
        weight: keyForm.value.weight,
        rpmLimit: keyForm.value.rpmLimit,
        maxConcurrency: keyForm.value.maxConcurrency
      })
    });
    keyForm.value.alias = "";
    keyForm.value.secret = "";
    ElMessage.success("API Key 已添加");
    await Promise.all([loadCredentials(activeProvider.value.id), loadProviders()]);
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "添加失败");
  }
}

async function testAnonymous(code: string, name: string) {
  testingAnonymousCode.value = code;
  try {
    const res = await request<{ ok: boolean; latencyMs: number; resultCount: number }>(
      `/api/admin/v1/providers/${code}/test`,
      { method: "POST" }
    );
    ElMessage.success(`${name} 匿名测活成功：${res.latencyMs}ms，返回 ${res.resultCount} 条结果`);
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "匿名测活失败");
  } finally {
    testingAnonymousCode.value = null;
  }
}

async function testCredential(cred: CredentialItem) {
  testingId.value = cred.id;
  try {
    const res = await request<{ ok: boolean; latencyMs: number; resultCount: number }>(
      `/api/admin/v1/credentials/${cred.id}/test`,
      { method: "POST" }
    );
    ElMessage.success(`测活成功：${res.latencyMs}ms，返回 ${res.resultCount} 条结果`);
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "测活失败");
  } finally {
    testingId.value = null;
    if (activeProvider.value) {
      await Promise.all([loadCredentials(activeProvider.value.id), loadProviders()]);
    }
  }
}

async function toggleCredentialStatus(cred: CredentialItem) {
  const status = cred.status === "active" ? "disabled" : "active";
  await request(`/api/admin/v1/credentials/${cred.id}`, {
    method: "PATCH",
    body: JSON.stringify({ status })
  });
  if (activeProvider.value) {
    await Promise.all([loadCredentials(activeProvider.value.id), loadProviders()]);
  }
}

async function deleteCredential(cred: CredentialItem) {
  await ElMessageBox.confirm(`确认删除凭据 "${cred.alias}"？`, "删除确认", { type: "warning" });
  await request(`/api/admin/v1/credentials/${cred.id}`, { method: "DELETE" });
  ElMessage.success("凭据已删除");
  if (activeProvider.value) {
    await Promise.all([loadCredentials(activeProvider.value.id), loadProviders()]);
  }
}

onMounted(loadProviders);
</script>

<template>
  <div>
    <div v-loading="loading" class="card stack-md">
    <div class="card-header" style="margin-bottom: 0">
      <div>
        <h2 class="card-title">已集成搜索渠道（{{ providers.length }}）</h2>
        <p class="card-desc">配置渠道开关、路由优先级，并在 Key 池中添加与测活 API 密钥。</p>
      </div>
      <el-button size="small" @click="loadProviders">
        <AppIcon name="refresh" :size="14" style="margin-right: 5px" />
        刷新
      </el-button>
    </div>

    <div class="stack-sm">
      <div v-for="p in providers" :key="p.id" class="provider-row">
        <div class="stack-sm" style="gap: 6px; min-width: 0">
          <div class="row-inline" style="gap: 8px">
            <strong style="font-size: 14.5px">{{ p.name }}</strong>
            <StatusBadge
              v-if="p.credentialMode === 'optional'"
              tone="info"
              label="支持免 Key 匿名"
            />
            <StatusBadge
              :tone="p.circuitState === 'closed' ? 'ok' : 'danger'"
              :label="p.circuitState === 'closed' ? '正常' : '熔断'"
            />
            <span class="muted num" style="font-size: 12px">
              优先级 {{ p.priority }} · 超时 {{ p.timeoutMs }}ms
            </span>
          </div>
          <div class="muted" style="font-size: 12.5px">{{ p.description }}</div>
          <div class="row-inline" style="gap: 6px">
            <span v-for="cap in p.capabilities" :key="cap" class="cap-chip">{{ cap }}</span>
          </div>
        </div>

        <div class="row-inline" style="gap: 12px; flex-shrink: 0">
          <div style="text-align: right; font-size: 12.5px" class="num">
            <template v-if="p.credentialMode === 'optional' && p.credentialCount === 0">
              <div style="font-weight: 600; color: var(--info)">免 Key 匿名</div>
              <div class="muted" style="font-size: 11px">可直接启用</div>
            </template>
            <template v-else>
              <div style="font-weight: 600">{{ p.activeCredentialCount }} / {{ p.credentialCount }}</div>
              <div class="muted" style="font-size: 11px">可用 Key</div>
            </template>
          </div>
          <el-switch :model-value="p.enabled" @change="(v: boolean) => toggleEnabled(p, v)" />
          <el-button
            v-if="p.credentialMode === 'optional'"
            size="small"
            :loading="testingAnonymousCode === p.id"
            @click="testAnonymous(p.id, p.name)"
          >
            匿名测活
          </el-button>
          <el-button size="small" @click="openSettings(p)">
            <AppIcon name="sliders" :size="14" style="margin-right: 4px" />
            参数
          </el-button>
          <el-button size="small" type="primary" plain @click="openKeys(p)">
            <AppIcon name="key" :size="14" style="margin-right: 4px" />
            Key 池
          </el-button>
        </div>
      </div>
    </div>
  </div>

  <el-dialog v-model="settingsOpen" :title="settingsTitle" width="440px">
    <el-form label-position="top">
      <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px">
        <el-form-item label="路由优先级（越小越优先）">
          <el-input-number v-model="providerForm.priority" :min="0" :max="1000" style="width: 100%" />
        </el-form-item>
        <el-form-item label="单次超时 (ms)">
          <el-input-number v-model="providerForm.timeoutMs" :min="500" :max="60000" :step="500" style="width: 100%" />
        </el-form-item>
      </div>
      <el-form-item :label="baseUrlLabel">
        <el-input v-model="providerForm.baseUrl" placeholder="https://..." />
      </el-form-item>
    </el-form>
    <template #footer>
      <el-button @click="settingsOpen = false">取消</el-button>
      <el-button type="primary" @click="saveProviderSettings">保存</el-button>
    </template>
  </el-dialog>

  <el-drawer v-model="drawerOpen" :title="drawerTitle" size="640px">
    <div class="stack-md">
      <el-alert
        v-if="activeProvider?.credentialMode === 'optional'"
        type="info"
        :closable="false"
        show-icon
        title="该渠道支持免 Key 匿名搜索"
        description="即使不添加任何 API Key，启用渠道后也可直接匿名调用；配置 Key 后将优先使用您的 Key 以获得更高配额与稳定性。"
      />
      <form class="card stack-sm" @submit.prevent="addCredential">
        <div class="row-inline" style="justify-content: space-between">
          <strong style="font-size: 13.5px">添加 API Key</strong>
          <el-button link size="small" @click="showAdvanced = !showAdvanced">
            {{ showAdvanced ? "收起高级参数" : "高级参数（权重/并发/RPM）" }}
          </el-button>
        </div>
        <div style="display: grid; grid-template-columns: 160px 1fr auto; gap: 8px">
          <el-input v-model="keyForm.alias" placeholder="别名（可选）" />
          <el-input v-model="keyForm.secret" type="password" show-password placeholder="粘贴 API Key *" />
          <el-button native-type="submit" type="primary">添加</el-button>
        </div>
        <div v-if="showAdvanced" style="display: grid; grid-template-columns: repeat(3, 1fr); gap: 8px">
          <el-input-number v-model="keyForm.weight" :min="1" :max="100" placeholder="权重" />
          <el-input-number v-model="keyForm.maxConcurrency" :min="1" :max="100" placeholder="最大并发" />
          <el-input-number v-model="keyForm.rpmLimit" :min="1" placeholder="RPM 限制" />
        </div>
      </form>

      <el-table v-loading="credLoading" :data="credentials" size="small">
        <el-table-column prop="alias" label="别名" min-width="110" />
        <el-table-column label="状态" width="95">
          <template #default="{ row }">
            <StatusBadge :tone="statusTone(row.status)" :label="row.status" />
          </template>
        </el-table-column>
        <el-table-column label="请求 / 失败" width="95" class-name="num">
          <template #default="{ row }">{{ row.totalRequests }} / {{ row.totalFailures }}</template>
        </el-table-column>
        <el-table-column prop="lastError" label="最近报错" min-width="120" show-overflow-tooltip />
        <el-table-column label="操作" width="185" align="right">
          <template #default="{ row }">
            <el-button size="small" :loading="testingId === row.id" @click="testCredential(row)">
              测活
            </el-button>
            <el-button size="small" @click="toggleCredentialStatus(row)">
              {{ row.status === "active" ? "停用" : "启用" }}
            </el-button>
            <el-button size="small" type="danger" text @click="deleteCredential(row)">删除</el-button>
          </template>
        </el-table-column>
      </el-table>
    </div>
  </el-drawer>
  </div>
</template>
