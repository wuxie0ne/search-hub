<script setup lang="ts">
import { onMounted, ref } from "vue";
import { request } from "@/api";
import { copyText } from "@/clipboard";
import AppIcon from "@/components/AppIcon.vue";
import UiModal from "@/components/ui/UiModal.vue";
import UiSwitch from "@/components/ui/UiSwitch.vue";
import { askConfirm, toast } from "@/composables/useFeedback";

interface TokenItem {
  id: string;
  name: string;
  tokenPrefix: string;
  scopes: string[];
  allowedProviders: string[];
  rpmLimit: number | null;
  dailyLimit: number | null;
  enabled: boolean;
  lastUsedAt: string | null;
  createdAt: string;
}

const AVAILABLE_SCOPES = ["search:read", "fetch:read", "providers:read"] as const;

const tokens = ref<TokenItem[]>([]);
const loading = ref(false);
const createDialog = ref(false);
const createdPlaintext = ref("");
const copyingId = ref<string | null>(null);
const plaintextDialogTitle = ref("Token 已生成");
const plaintextDialogHint = ref("Token 已加密保存在服务端，后续也可在列表中再次复制：");

const form = ref({
  name: "",
  scopes: ["search:read", "fetch:read", "providers:read"] as string[],
  rpmLimit: 120,
  dailyLimit: 5000
});

function toggleScope(scope: string) {
  if (form.value.scopes.includes(scope)) {
    if (form.value.scopes.length <= 1) return;
    form.value.scopes = form.value.scopes.filter((s) => s !== scope);
  } else {
    form.value.scopes = [...form.value.scopes, scope];
  }
}

async function load() {
  loading.value = true;
  try {
    const res = await request<{ tokens: TokenItem[] }>("/api/admin/v1/tokens");
    tokens.value = res.tokens;
  } catch (err) {
    toast.error(err instanceof Error ? err.message : "Failed to load tokens");
  } finally {
    loading.value = false;
  }
}

async function createToken() {
  if (!form.value.name.trim()) return;
  try {
    const res = await request<{ token: { plaintextToken: string } }>("/api/admin/v1/tokens", {
      method: "POST",
      body: JSON.stringify({
        name: form.value.name.trim(),
        scopes: form.value.scopes,
        rpmLimit: form.value.rpmLimit,
        dailyLimit: form.value.dailyLimit
      })
    });
    form.value.name = "";
    createDialog.value = false;
    plaintextDialogTitle.value = "Token 已生成";
    plaintextDialogHint.value = "Token 已加密保存在服务端，后续也可在列表中再次复制：";
    createdPlaintext.value = res.token.plaintextToken;
    await load();
  } catch (err) {
    toast.error(err instanceof Error ? err.message : "创建 Token 失败");
  }
}

async function copyExistingToken(row: TokenItem) {
  copyingId.value = row.id;
  try {
    const res = await request<{ id: string; plaintextToken: string }>(
      `/api/admin/v1/tokens/${row.id}/secret`
    );
    try {
      await copyText(res.plaintextToken);
      toast.success("Token 已复制到剪贴板");
    } catch {
      plaintextDialogTitle.value = "复制 API Token";
      plaintextDialogHint.value = "当前环境无法直接写入剪贴板，请手动复制以下 Token：";
      createdPlaintext.value = res.plaintextToken;
    }
  } catch (err) {
    toast.error(err instanceof Error ? err.message : "获取 Token 失败");
  } finally {
    copyingId.value = null;
  }
}

async function toggleEnabled(row: TokenItem) {
  await request(`/api/admin/v1/tokens/${row.id}`, {
    method: "PATCH",
    body: JSON.stringify({ enabled: !row.enabled })
  });
  await load();
}

async function remove(row: TokenItem) {
  const ok = await askConfirm(`确认吊销并删除令牌 "${row.name}"？`, "删除确认");
  if (!ok) return;
  await request(`/api/admin/v1/tokens/${row.id}`, { method: "DELETE" });
  toast.success("Token 已删除");
  await load();
}

async function copySecret() {
  await copyText(createdPlaintext.value);
  toast.success("Token 已复制到剪贴板");
}

onMounted(load);
</script>

<template>
  <div class="panel flex flex-col gap-4 p-5">
    <div class="flex flex-wrap items-start justify-between gap-3">
      <div>
        <h2 class="m-0 text-[15.5px] font-semibold">Agent API Token</h2>
        <p class="mt-1 mb-0 text-[12.5px]" style="color: var(--muted)">
          用于 REST API 与 MCP Bearer 鉴权。数据库使用 SHA-256 哈希校验并通过 AES-256-GCM
          加密保存，支持随时再次复制。
        </p>
      </div>
      <button type="button" class="btn btn-primary btn-sm" @click="createDialog = true">
        <AppIcon name="plus" :size="14" />
        新建 Token
      </button>
    </div>

    <div class="overflow-x-auto rounded-xl border">
      <div v-if="loading" class="p-8 text-center text-[13px]" style="color: var(--muted)">
        正在加载 Token...
      </div>
      <div
        v-else-if="tokens.length === 0"
        class="p-8 text-center text-[13px]"
        style="color: var(--muted)"
      >
        暂无 API Token，点击右上角「新建 Token」创建一个。
      </div>
      <table v-else class="data-table">
        <thead>
          <tr>
            <th>名称</th>
            <th>前缀</th>
            <th>权限范围</th>
            <th>限额 (RPM / 日)</th>
            <th>最后使用</th>
            <th>启用</th>
            <th style="text-align: right">操作</th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="row in tokens" :key="row.id">
            <td class="font-medium">{{ row.name }}</td>
            <td>
              <span class="mono text-[12.5px]">{{ row.tokenPrefix }}...</span>
            </td>
            <td>
              <div class="flex flex-wrap gap-1">
                <span v-for="s in row.scopes" :key="s" class="cap-chip">{{ s }}</span>
              </div>
            </td>
            <td class="num">{{ row.rpmLimit ?? "∞" }} / {{ row.dailyLimit ?? "∞" }}</td>
            <td class="num text-[12.5px]" style="color: var(--muted)">
              {{ row.lastUsedAt ? new Date(row.lastUsedAt).toLocaleString() : "未使用" }}
            </td>
            <td>
              <UiSwitch
                :model-value="row.enabled"
                :label="`启用 ${row.name}`"
                @update:model-value="toggleEnabled(row)"
              />
            </td>
            <td style="text-align: right">
              <div class="inline-flex items-center gap-1">
                <button
                  type="button"
                  class="btn btn-ghost btn-sm"
                  style="color: var(--accent)"
                  :disabled="copyingId === row.id"
                  @click="copyExistingToken(row)"
                >
                  {{ copyingId === row.id ? "..." : "复制" }}
                </button>
                <button type="button" class="btn btn-danger-ghost btn-sm" @click="remove(row)">
                  删除
                </button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
    </div>
  </div>

  <UiModal :open="createDialog" title="新建 API Token" width="440px" @close="createDialog = false">
    <form class="flex flex-col gap-4" @submit.prevent="createToken">
      <div>
        <label class="mb-1.5 block text-[12.5px] font-medium" style="color: var(--ink-secondary)">
          令牌名称
        </label>
        <input
          v-model="form.name"
          class="field"
          placeholder="例如：codex-local / claude-code"
          required
        />
      </div>

      <div>
        <label class="mb-1.5 block text-[12.5px] font-medium" style="color: var(--ink-secondary)">
          权限范围 (Scopes)
        </label>
        <div class="flex flex-wrap gap-2">
          <button
            v-for="s in AVAILABLE_SCOPES"
            :key="s"
            type="button"
            class="cursor-pointer rounded-lg border px-2.5 py-1 text-[12px] font-medium transition-colors"
            :style="{
              backgroundColor: form.scopes.includes(s)
                ? 'var(--accent-soft)'
                : 'var(--surface-subtle)',
              borderColor: form.scopes.includes(s) ? 'var(--accent)' : 'var(--border)',
              color: form.scopes.includes(s) ? 'var(--accent)' : 'var(--ink-secondary)'
            }"
            @click="toggleScope(s)"
          >
            {{ s }}
          </button>
        </div>
      </div>

      <div class="grid grid-cols-2 gap-3">
        <div>
          <label class="mb-1.5 block text-[12px] font-medium" style="color: var(--ink-secondary)">
            每分钟请求数 (RPM)
          </label>
          <input v-model.number="form.rpmLimit" type="number" min="1" class="field num" />
        </div>
        <div>
          <label class="mb-1.5 block text-[12px] font-medium" style="color: var(--ink-secondary)">
            每日请求上限
          </label>
          <input v-model.number="form.dailyLimit" type="number" min="1" class="field num" />
        </div>
      </div>

      <button type="submit" class="btn btn-primary w-full mt-1">生成 Token</button>
    </form>
  </UiModal>

  <UiModal
    :open="Boolean(createdPlaintext)"
    :title="plaintextDialogTitle"
    width="500px"
    @close="createdPlaintext = ''"
  >
    <div class="flex flex-col gap-3">
      <p class="m-0 text-[13px]" style="color: var(--muted)">
        {{ plaintextDialogHint }}
      </p>
      <pre class="code-box">{{ createdPlaintext }}</pre>
      <button type="button" class="btn btn-primary w-full" @click="copySecret">
        <AppIcon name="copy" :size="14" />
        复制 Token
      </button>
    </div>
  </UiModal>
</template>
