<script setup lang="ts">
import { onMounted, reactive, ref } from "vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { request } from "@/api";
import { copyText } from "@/clipboard";
import AppIcon from "@/components/AppIcon.vue";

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

const tokens = ref<TokenItem[]>([]);
const loading = ref(false);
const createDialog = ref(false);
const createdPlaintext = ref("");
const copyingId = ref<string | null>(null);
const plaintextDialogTitle = ref("Token 已生成");
const plaintextDialogHint = ref("Token 已加密保存在服务端，后续也可在列表中再次复制：");

const form = reactive({
  name: "",
  scopes: ["search:read", "fetch:read", "providers:read"],
  rpmLimit: 120,
  dailyLimit: 5000
});

async function load() {
  loading.value = true;
  try {
    const res = await request<{ tokens: TokenItem[] }>("/api/admin/v1/tokens");
    tokens.value = res.tokens;
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : "Failed to load tokens");
  } finally {
    loading.value = false;
  }
}

async function createToken() {
  if (!form.name.trim()) return;
  const res = await request<{ token: { plaintextToken: string } }>("/api/admin/v1/tokens", {
    method: "POST",
    body: JSON.stringify({
      name: form.name.trim(),
      scopes: form.scopes,
      rpmLimit: form.rpmLimit,
      dailyLimit: form.dailyLimit
    })
  });
  form.name = "";
  createDialog.value = false;
  plaintextDialogTitle.value = "Token 已生成";
  plaintextDialogHint.value = "Token 已加密保存在服务端，后续也可在列表中再次复制：";
  createdPlaintext.value = res.token.plaintextToken;
  await load();
}

async function copyExistingToken(row: TokenItem) {
  copyingId.value = row.id;
  try {
    const res = await request<{ id: string; plaintextToken: string }>(
      `/api/admin/v1/tokens/${row.id}/secret`
    );
    try {
      await copyText(res.plaintextToken);
      ElMessage.success("Token 已复制到剪贴板");
    } catch {
      plaintextDialogTitle.value = "复制 API Token";
      plaintextDialogHint.value = "当前环境无法直接写入剪贴板，请手动复制以下 Token：";
      createdPlaintext.value = res.plaintextToken;
    }
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : "获取 Token 失败");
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
  await ElMessageBox.confirm(`确认吊销并删除令牌 "${row.name}"？`, "删除确认", { type: "warning" });
  await request(`/api/admin/v1/tokens/${row.id}`, { method: "DELETE" });
  ElMessage.success("Token 已删除");
  await load();
}

async function copySecret() {
  await copyText(createdPlaintext.value);
  ElMessage.success("Token 已复制到剪贴板");
}

onMounted(load);
</script>

<template>
  <div class="card stack-md">
    <div class="card-header" style="margin-bottom: 0">
      <div>
        <h2 class="card-title">Agent API Token</h2>
        <p class="card-desc">
          用于 REST API 与 MCP Bearer 鉴权。数据库使用 SHA-256 哈希校验并通过 AES-256-GCM 加密保存，支持随时在列表中再次复制。
        </p>
      </div>
      <el-button type="primary" @click="createDialog = true">
        <AppIcon name="plus" :size="15" style="margin-right: 5px" />
        新建 Token
      </el-button>
    </div>

    <el-table v-loading="loading" :data="tokens">
      <el-table-column prop="name" label="名称" min-width="150" />
      <el-table-column label="前缀" width="160">
        <template #default="{ row }">
          <span class="mono" style="font-size: 12.5px">{{ row.tokenPrefix }}...</span>
        </template>
      </el-table-column>
      <el-table-column label="权限范围" min-width="230">
        <template #default="{ row }">
          <div class="row-inline" style="gap: 4px">
            <span v-for="s in row.scopes" :key="s" class="cap-chip">{{ s }}</span>
          </div>
        </template>
      </el-table-column>
      <el-table-column label="限额 (RPM / 日)" width="140" class-name="num">
        <template #default="{ row }">{{ row.rpmLimit ?? "∞" }} / {{ row.dailyLimit ?? "∞" }}</template>
      </el-table-column>
      <el-table-column label="最后使用" width="165" class-name="num">
        <template #default="{ row }">
          {{ row.lastUsedAt ? new Date(row.lastUsedAt).toLocaleString() : "未使用" }}
        </template>
      </el-table-column>
      <el-table-column label="启用" width="80">
        <template #default="{ row }">
          <el-switch :model-value="row.enabled" @change="toggleEnabled(row)" />
        </template>
      </el-table-column>
      <el-table-column label="操作" width="150" align="right">
        <template #default="{ row }">
          <el-button
            size="small"
            type="primary"
            text
            :loading="copyingId === row.id"
            @click="copyExistingToken(row)"
          >
            复制
          </el-button>
          <el-button size="small" type="danger" text @click="remove(row)">删除</el-button>
        </template>
      </el-table-column>
    </el-table>
  </div>

  <el-dialog v-model="createDialog" title="新建 API Token" width="440px">
    <form class="stack-md" @submit.prevent="createToken">
      <el-form label-position="top">
        <el-form-item label="令牌名称">
          <el-input v-model="form.name" placeholder="例如：codex-local / claude-code" />
        </el-form-item>
        <el-form-item label="权限范围 (Scopes)">
          <el-checkbox-group v-model="form.scopes">
            <el-checkbox value="search:read">search:read</el-checkbox>
            <el-checkbox value="fetch:read">fetch:read</el-checkbox>
            <el-checkbox value="providers:read">providers:read</el-checkbox>
          </el-checkbox-group>
        </el-form-item>
        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px">
          <el-form-item label="每分钟请求数 (RPM)">
            <el-input-number v-model="form.rpmLimit" :min="1" style="width: 100%" />
          </el-form-item>
          <el-form-item label="每日请求上限">
            <el-input-number v-model="form.dailyLimit" :min="1" style="width: 100%" />
          </el-form-item>
        </div>
      </el-form>
      <el-button native-type="submit" type="primary" style="width: 100%">生成 Token</el-button>
    </form>
  </el-dialog>

  <el-dialog
    :model-value="Boolean(createdPlaintext)"
    :title="plaintextDialogTitle"
    width="500px"
    @close="createdPlaintext = ''"
  >
    <div class="stack-sm">
      <p class="muted" style="margin: 0; font-size: 13px">
        {{ plaintextDialogHint }}
      </p>
      <pre class="code-box">{{ createdPlaintext }}</pre>
      <el-button type="primary" @click="copySecret" style="margin-top: 6px">
        <AppIcon name="copy" :size="14" style="margin-right: 6px" />
        复制 Token
      </el-button>
    </div>
  </el-dialog>
</template>
