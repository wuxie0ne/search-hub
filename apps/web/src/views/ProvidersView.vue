<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import ProviderState from "@/components/providers/ProviderState.vue";
import { request } from "@/api";
import ChannelHistory from "@/components/providers/ChannelHistory.vue";
import ProxyPool from "@/components/providers/ProxyPool.vue";
import AppIcon from "@/components/AppIcon.vue";
import StatusBadge from "@/components/StatusBadge.vue";
import UiDrawer from "@/components/ui/UiDrawer.vue";
import UiModal from "@/components/ui/UiModal.vue";
import UiSwitch from "@/components/ui/UiSwitch.vue";
import { askConfirm, toast } from "@/composables/useFeedback";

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
  anonymousPausedUntil: number | null;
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
  dailyUsed: number;
  monthlyUsed: number;
  dailyQuota: number | null;
  monthlyQuota: number | null;
  effectiveStatus: CredentialItem["status"];
  healthStatus: Exclude<CredentialItem["status"], "disabled">;
  operatorStatus: "enabled" | "disabled";
  unavailableReason: string | null;
}

const providers = ref<ProviderItem[]>([]);
const tabs = ["渠道配置", "历史状态", "IP 代理池"];
const route = useRoute();
const router = useRouter();
const tab = computed(() =>
  route.query.tab === "history" ? 1 : route.query.tab === "proxies" ? 2 : 0
);
function selectTab(index: number) {
  void router.replace({
    query: { ...route.query, tab: index === 1 ? "history" : index === 2 ? "proxies" : undefined }
  });
  if (index === 0) void loadProviders();
}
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
const showSecret = ref(false);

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
    toast.error(error instanceof Error ? error.message : "加载渠道失败");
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
    toast.success(`${row.name} 已${enabled ? "启用" : "停用"}`);
    await loadProviders();
  } catch (error) {
    toast.error(error instanceof Error ? error.message : "更新失败");
    await loadProviders();
  }
}

function openSettings(row: ProviderItem) {
  editingProvider.value = row;
  providerForm.value = {
    priority: row.priority,
    weight: row.weight,
    timeoutMs: row.timeoutMs,
    baseUrl: row.baseUrl ?? ""
  };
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
    toast.success("渠道参数已保存");
    await loadProviders();
  } catch (error) {
    toast.error(error instanceof Error ? error.message : "保存失败");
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
  } catch (error) {
    toast.error(error instanceof Error ? error.message : "加载凭据失败");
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
    toast.success("API Key 已添加");
    await Promise.all([loadCredentials(activeProvider.value.id), loadProviders()]);
  } catch (error) {
    toast.error(error instanceof Error ? error.message : "添加失败");
  }
}

async function testAnonymous(code: string, name: string) {
  testingAnonymousCode.value = code;
  try {
    const res = await request<{ ok: boolean; latencyMs: number; resultCount: number }>(
      `/api/admin/v1/providers/${code}/test`,
      { method: "POST" }
    );
    toast.success(`${name} 匿名测活成功：${res.latencyMs}ms，返回 ${res.resultCount} 条结果`);
  } catch (error) {
    toast.error(error instanceof Error ? error.message : "匿名测活失败");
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
    toast.success(`测活成功：${res.latencyMs}ms，返回 ${res.resultCount} 条结果`);
  } catch (error) {
    toast.error(error instanceof Error ? error.message : "测活失败");
  } finally {
    testingId.value = null;
    if (activeProvider.value) {
      await Promise.all([loadCredentials(activeProvider.value.id), loadProviders()]);
    }
  }
}

async function toggleCredentialStatus(cred: CredentialItem) {
  const disabling = cred.operatorStatus !== "disabled";
  // Resume keeps the recorded health; only reset explicitly when the retained
  // health (or a legacy status=disabled row) would keep the key unusable.
  const needsActiveReset =
    !disabling &&
    (cred.status === "disabled" ||
      cred.healthStatus === "invalid" ||
      cred.healthStatus === "exhausted");
  const body = disabling
    ? { operatorDisabled: true }
    : needsActiveReset
      ? { operatorDisabled: false, status: "active" }
      : { operatorDisabled: false };
  try {
    await request(`/api/admin/v1/credentials/${cred.id}`, {
      method: "PATCH",
      body: JSON.stringify(body)
    });
  } catch (error) {
    toast.error(error instanceof Error ? error.message : "更新状态失败");
  }
  if (activeProvider.value) {
    await Promise.all([loadCredentials(activeProvider.value.id), loadProviders()]);
  }
}

async function deleteCredential(cred: CredentialItem) {
  const ok = await askConfirm(`确认删除凭据 "${cred.alias}"？`, "删除凭据");
  if (!ok) return;
  await request(`/api/admin/v1/credentials/${cred.id}`, { method: "DELETE" });
  toast.success("凭据已删除");
  if (activeProvider.value) {
    await Promise.all([loadCredentials(activeProvider.value.id), loadProviders()]);
  }
}

onMounted(loadProviders);
</script>

<template>
  <nav class="mb-4 flex flex-wrap gap-1 border-b" aria-label="渠道管理">
    <button
      v-for="(name, i) in tabs"
      :key="name"
      type="button"
      class="cursor-pointer border-b-2 px-2.5 sm:px-4 py-2.5 text-[13px] font-medium"
      :aria-current="tab === i ? 'page' : undefined"
      :style="{
        borderColor: tab === i ? 'var(--accent)' : 'transparent',
        color: tab === i ? 'var(--accent-hover)' : 'var(--muted)'
      }"
      @click="selectTab(i)"
    >
      {{ name }}
    </button>
  </nav>
  <ChannelHistory v-if="tab === 1" :providers="providers" />
  <ProxyPool v-else-if="tab === 2" :providers="providers" />
  <div v-else class="panel flex flex-col gap-4 p-5">
    <div class="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h2 class="m-0 text-[15.5px] font-semibold">已集成搜索渠道（{{ providers.length }}）</h2>
        <p class="mt-1 mb-0 text-[12.5px]" style="color: var(--muted)">
          配置渠道开关、路由优先级与权重，并在 Key 池中添加或测活 API 密钥。
        </p>
      </div>
      <button type="button" class="btn btn-sm" :disabled="loading" @click="loadProviders">
        <AppIcon name="refresh" :size="14" />
        {{ loading ? "刷新中..." : "刷新" }}
      </button>
    </div>

    <div class="flex flex-col gap-2.5">
      <div
        v-for="p in providers"
        :key="p.id"
        class="flex flex-col justify-between gap-3 rounded-xl border p-4 transition-colors md:flex-row md:items-center"
        :style="{ backgroundColor: 'var(--surface-subtle)' }"
      >
        <div class="flex min-w-0 flex-col gap-1.5">
          <div class="flex flex-wrap items-center gap-2">
            <strong class="text-[14.5px] font-semibold">{{ p.name }}</strong>
            <StatusBadge
              v-if="p.credentialMode === 'optional'"
              tone="info"
              label="支持免 Key 匿名"
            />
            <ProviderState :provider="p" />
            <span class="num text-[12px]" style="color: var(--muted)">
              优先级 {{ p.priority }} · 权重 {{ p.weight }} · 超时 {{ p.timeoutMs }}ms
            </span>
          </div>
          <div class="text-[12.5px]" style="color: var(--ink-secondary)">{{ p.description }}</div>
          <div class="flex flex-wrap gap-1.5 pt-0.5">
            <span v-for="cap in p.capabilities" :key="cap" class="cap-chip">{{ cap }}</span>
          </div>
        </div>

        <div class="flex flex-wrap items-center gap-2.5 shrink-0">
          <div class="num text-right text-[12.5px] mr-1">
            <template v-if="p.credentialMode === 'optional' && p.credentialCount === 0">
              <div class="font-semibold" style="color: var(--info)">免 Key 匿名</div>
              <div class="text-[11px]" style="color: var(--muted)">无需凭据</div>
            </template>
            <template v-else>
              <div class="font-semibold">
                {{ p.activeCredentialCount }} / {{ p.credentialCount }}
              </div>
              <div class="text-[11px]" style="color: var(--muted)">可用 Key</div>
            </template>
          </div>

          <UiSwitch
            :model-value="p.enabled"
            :label="`切换 ${p.name}`"
            @update:model-value="(v: boolean) => toggleEnabled(p, v)"
          />

          <button
            v-if="p.credentialMode === 'optional'"
            type="button"
            class="btn btn-sm"
            :disabled="testingAnonymousCode === p.id"
            @click="testAnonymous(p.id, p.name)"
          >
            {{ testingAnonymousCode === p.id ? "测活中..." : "匿名测活" }}
          </button>

          <button type="button" class="btn btn-sm" @click="openSettings(p)">
            <AppIcon name="sliders" :size="13" />
            参数
          </button>

          <button type="button" class="btn btn-primary btn-sm" @click="openKeys(p)">
            <AppIcon name="key" :size="13" />
            Key 池
          </button>
        </div>
      </div>
    </div>
  </div>

  <UiModal :open="settingsOpen" :title="settingsTitle" width="460px" @close="settingsOpen = false">
    <div class="flex flex-col gap-4">
      <div class="grid grid-cols-3 gap-3">
        <div>
          <label class="mb-1.5 block text-[12px] font-medium" style="color: var(--ink-secondary)">
            优先级（越小越前）
          </label>
          <input
            v-model.number="providerForm.priority"
            type="number"
            min="0"
            max="10000"
            class="field num"
          />
        </div>
        <div>
          <label class="mb-1.5 block text-[12px] font-medium" style="color: var(--ink-secondary)">
            RRF 权重
          </label>
          <input
            v-model.number="providerForm.weight"
            type="number"
            min="1"
            max="1000"
            class="field num"
          />
        </div>
        <div>
          <label class="mb-1.5 block text-[12px] font-medium" style="color: var(--ink-secondary)">
            超时 (ms)
          </label>
          <input
            v-model.number="providerForm.timeoutMs"
            type="number"
            min="500"
            max="120000"
            step="500"
            class="field num"
          />
        </div>
      </div>
      <div>
        <label class="mb-1.5 block text-[12px] font-medium" style="color: var(--ink-secondary)">
          {{ baseUrlLabel }}
        </label>
        <input v-model="providerForm.baseUrl" class="field mono" placeholder="https://..." />
      </div>
    </div>
    <template #footer>
      <button type="button" class="btn" @click="settingsOpen = false">取消</button>
      <button type="button" class="btn btn-primary" @click="saveProviderSettings">保存</button>
    </template>
  </UiModal>

  <UiDrawer :open="drawerOpen" :title="drawerTitle" width="660px" @close="drawerOpen = false">
    <div class="flex flex-col gap-4">
      <div
        v-if="activeProvider?.credentialMode === 'optional'"
        class="rounded-xl border px-4 py-3 text-[12.5px] leading-relaxed"
        style="background: var(--info-bg); border-color: var(--info); color: var(--ink)"
      >
        <div class="font-semibold">该渠道支持免 Key 匿名搜索</div>
        <div style="color: var(--ink-secondary)">
          不添加 API Key 也可直接启用并匿名调用；配置 Key 后优先使用您的
          Key，耗尽或限流时自动回退匿名模式。
        </div>
      </div>

      <form class="panel flex flex-col gap-3 p-4" @submit.prevent="addCredential">
        <div class="flex items-center justify-between">
          <strong class="text-[13.5px]">添加 API Key</strong>
          <button type="button" class="btn btn-ghost btn-sm" @click="showAdvanced = !showAdvanced">
            {{ showAdvanced ? "收起高级参数" : "高级参数（权重/并发/RPM）" }}
          </button>
        </div>

        <div class="grid grid-cols-1 gap-2 sm:grid-cols-[150px_1fr_auto]">
          <input v-model="keyForm.alias" class="field field-sm" placeholder="别名（可选）" />
          <div class="relative">
            <input
              v-model="keyForm.secret"
              :type="showSecret ? 'text' : 'password'"
              class="field field-sm pr-9 mono"
              placeholder="粘贴 API Key *"
              required
            />
            <button
              type="button"
              class="btn btn-ghost btn-sm absolute top-1/2 right-0.5 -translate-y-1/2 p-1"
              @click="showSecret = !showSecret"
            >
              <AppIcon :name="showSecret ? 'eye-off' : 'eye'" :size="14" />
            </button>
          </div>
          <button type="submit" class="btn btn-primary btn-sm">添加</button>
        </div>

        <div v-if="showAdvanced" class="grid grid-cols-3 gap-2">
          <div>
            <label class="mb-1 block text-[11px]" style="color: var(--muted)">权重</label>
            <input
              v-model.number="keyForm.weight"
              type="number"
              min="1"
              max="100"
              class="field field-sm num"
            />
          </div>
          <div>
            <label class="mb-1 block text-[11px]" style="color: var(--muted)">最大并发</label>
            <input
              v-model.number="keyForm.maxConcurrency"
              type="number"
              min="1"
              max="100"
              class="field field-sm num"
            />
          </div>
          <div>
            <label class="mb-1 block text-[11px]" style="color: var(--muted)">RPM 限制</label>
            <input
              v-model.number="keyForm.rpmLimit"
              type="number"
              min="1"
              class="field field-sm num"
              placeholder="不限"
            />
          </div>
        </div>
      </form>

      <div class="panel overflow-hidden">
        <div v-if="credLoading" class="p-6 text-center text-[13px]" style="color: var(--muted)">
          正在加载凭据...
        </div>
        <div
          v-else-if="credentials.length === 0"
          class="p-6 text-center text-[13px]"
          style="color: var(--muted)"
        >
          暂无已配置的 API Key
        </div>
        <table v-else class="data-table">
          <thead>
            <tr>
              <th>别名</th>
              <th>状态</th>
              <th>请求 / 失败</th>
              <th>最近报错</th>
              <th style="text-align: right">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="row in credentials" :key="row.id">
              <td class="font-medium">{{ row.alias }}</td>
              <td>
                <StatusBadge :tone="statusTone(row.effectiveStatus)" :label="row.effectiveStatus" />
                <div v-if="row.operatorStatus === 'disabled'" class="text-xs text-muted">
                  已停用 · 健康 {{ row.healthStatus }}
                </div>
              </td>
              <td class="num">
                {{ row.totalRequests }} / {{ row.totalFailures }}
                <div class="text-xs text-muted">
                  并发 {{ row.inflight }}/{{ row.maxConcurrency }} · RPM {{ row.rpmUsed }}/{{
                    row.rpmLimit ?? "∞"
                  }}
                </div>
                <div class="text-xs text-muted">
                  日 {{ row.dailyUsed }}/{{ row.dailyQuota ?? "∞" }} · 月 {{ row.monthlyUsed }}/{{
                    row.monthlyQuota ?? "∞"
                  }}
                </div>
                <div v-if="row.unavailableReason" class="text-xs">{{ row.unavailableReason }}</div>
              </td>
              <td
                class="max-w-[140px] truncate text-[12px]"
                style="color: var(--muted)"
                :title="row.lastError ?? ''"
              >
                {{ row.lastError || "-" }}
              </td>
              <td style="text-align: right">
                <div class="inline-flex items-center gap-1">
                  <button
                    type="button"
                    class="btn btn-sm"
                    :disabled="testingId === row.id"
                    @click="testCredential(row)"
                  >
                    {{ testingId === row.id ? "..." : "测活" }}
                  </button>
                  <button type="button" class="btn btn-sm" @click="toggleCredentialStatus(row)">
                    {{ row.operatorStatus === "disabled" ? "启用" : "停用" }}
                  </button>
                  <button
                    type="button"
                    class="btn btn-danger-ghost btn-sm"
                    @click="deleteCredential(row)"
                  >
                    删除
                  </button>
                </div>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </UiDrawer>
</template>
