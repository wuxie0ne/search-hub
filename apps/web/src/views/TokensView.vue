<script setup lang="ts">
import { onMounted, reactive, ref } from "vue";
import { ElMessage, ElMessageBox } from "element-plus";
import { request } from "@/api";
import { dateLocale, t } from "@/i18n";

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
const scopeLabels: Record<string, string> = {
  "search:read": "搜索",
  "fetch:read": "网页读取",
  "providers:read": "渠道状态"
};
function scopeLabel(scope: string) {
  return t(scopeLabels[scope] ?? scope);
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
    ElMessage.error(error instanceof Error ? error.message : t("Token 加载失败"));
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
    ElMessage.error(error instanceof Error ? error.message : t("Token 创建失败"));
  }
}
async function revoke(token: Token) {
  try {
    await ElMessageBox.confirm(
      t("确定撤销 {name}？已接入的客户端会立即失去访问权限。", { name: token.name }),
      t("撤销 Token"),
      { type: "warning" }
    );
  } catch {
    return;
  }
  try {
    await request(`/api/admin/v1/tokens/${token.id}`, { method: "DELETE" });
    await load();
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : t("撤销失败"));
  }
}
async function copy(value: string) {
  await navigator.clipboard.writeText(value);
  ElMessage.success(t("已复制"));
}
onMounted(load);
</script>

<template>
  <section class="page-section">
    <div class="toolbar">
      <div>
        <p class="eyebrow">{{ t("Agent 接入") }}</p>
        <h2>{{ t("API 与 MCP Token") }}</h2>
      </div>
      <el-button type="primary" @click="openCreate">{{ t("创建 Token") }}</el-button>
    </div>
    <article class="panel">
      <el-table :data="tokens" size="small">
        <el-table-column prop="name" :label="t('名称')" min-width="150"
          ><template #default="{ row }"
            ><strong>{{ row.name }}</strong
            ><br /><span class="mono">{{ row.token_prefix }}…</span></template
          ></el-table-column
        >
        <el-table-column :label="t('权限范围')" min-width="230"
          ><template #default="{ row }"
            ><div style="display: flex; gap: 4px; flex-wrap: wrap">
              <el-tag v-for="scope in row.scopes" :key="scope" size="small" effect="plain">{{
                scopeLabel(scope)
              }}</el-tag>
            </div></template
          ></el-table-column
        >
        <el-table-column :label="t('渠道白名单')" min-width="150"
          ><template #default="{ row }">{{
            row.allowed_providers.length ? row.allowed_providers.join(", ") : t("全部渠道")
          }}</template></el-table-column
        >
        <el-table-column :label="t('限额')" min-width="160"
          ><template #default="{ row }"
            >{{ row.rpm_limit ?? "∞" }} RPM · {{ row.daily_limit ?? "∞" }} {{ t("/ 日") }} ·
            {{ row.monthly_limit ?? "∞" }} {{ t("/ 月") }}</template
          ></el-table-column
        >
        <el-table-column :label="t('最后使用')" width="175"
          ><template #default="{ row }">{{
            row.last_used_at ? new Date(row.last_used_at).toLocaleString(dateLocale) : t("从未使用")
          }}</template></el-table-column
        >
        <el-table-column :label="t('状态')" width="90"
          ><template #default="{ row }"
            ><el-tag :type="row.enabled ? 'success' : 'danger'">{{
              row.enabled ? t("有效") : t("已撤销")
            }}</el-tag></template
          ></el-table-column
        >
        <el-table-column :label="t('操作')" width="90"
          ><template #default="{ row }"
            ><el-button v-if="row.enabled" link type="danger" @click="revoke(row)">{{
              t("撤销")
            }}</el-button></template
          ></el-table-column
        >
      </el-table>
    </article>
    <el-dialog v-model="dialog" :title="t('创建 Agent Token')" width="min(620px, 94vw)">
      <template v-if="!plaintext">
        <el-form label-position="top">
          <div class="form-grid">
            <el-form-item :label="t('名称')" class="wide"
              ><el-input v-model="form.name" :placeholder="t('例如：Codex 笔记本')"
            /></el-form-item>
            <el-form-item :label="t('权限范围')" class="wide"
              ><el-select v-model="form.scopes" multiple
                ><el-option :label="t('搜索')" value="search:read" /><el-option
                  :label="t('网页读取')"
                  value="fetch:read" /><el-option
                  :label="t('渠道状态')"
                  value="providers:read" /></el-select
            ></el-form-item>
            <el-form-item :label="t('渠道白名单')" class="wide"
              ><el-select
                v-model="form.allowed_providers"
                multiple
                filterable
                :placeholder="t('留空表示允许全部渠道')"
                ><el-option
                  v-for="provider in providers"
                  :key="provider.code"
                  :label="provider.name"
                  :value="provider.code" /></el-select
            ></el-form-item>
            <el-form-item :label="t('每分钟限额')"
              ><el-input-number v-model="form.rpm_limit" :min="1"
            /></el-form-item>
            <el-form-item :label="t('每日限额')"
              ><el-input-number v-model="form.daily_limit" :min="1"
            /></el-form-item>
            <el-form-item :label="t('每月限额')"
              ><el-input-number v-model="form.monthly_limit" :min="1"
            /></el-form-item>
            <el-form-item :label="t('有效期')"
              ><el-date-picker
                v-model="form.expires_at"
                type="datetime"
                value-format="YYYY-MM-DDTHH:mm:ss.SSSZ"
            /></el-form-item>
          </div>
        </el-form>
      </template>
      <template v-else>
        <p>{{ t("该 Token 仅显示一次。请保存到 Agent 的密钥存储中，不要提交到 Git。") }}</p>
        <div class="secret-once mono">{{ plaintext }}</div>
        <el-button style="margin-top: 12px" @click="copy(plaintext)">{{
          t("复制 Token")
        }}</el-button>
      </template>
      <template #footer
        ><el-button @click="dialog = false">{{ plaintext ? t("关闭") : t("取消") }}</el-button
        ><el-button v-if="!plaintext" type="primary" :disabled="!form.name" @click="createToken">{{
          t("创建")
        }}</el-button></template
      >
    </el-dialog>
  </section>
</template>
