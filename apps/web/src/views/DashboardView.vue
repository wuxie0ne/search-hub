<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { ElMessage } from "element-plus";

import { request, withQuery } from "@/api";
import { copyText } from "@/clipboard";
import { dateLocale, t } from "@/i18n";

interface Overview {
  requests: number;
  success_rate: number;
  nonempty_rate: number;
  avg_latency_ms: number;
  p95_latency_ms: number;
  providers: { total: number; enabled: number };
  credentials: { total: number; active: number; cooldown: number; exhausted: number };
}
interface ProviderStat {
  provider_code: string;
  provider_name: string;
  request_count: number;
  success_count: number;
  avg_latency_ms: number;
  updated_at: string;
}
interface SearchLog {
  id: string;
  query_text?: string;
  status: string;
  error_type?: string;
  created_at: string;
}
interface Integration {
  public_origin: string;
  mcp_enabled: boolean;
  mcp_path: string;
}

const statusLabels: Record<string, string> = {
  success: "成功",
  partial: "部分成功",
  failure: "失败"
};
function statusLabel(status: string) {
  return t(statusLabels[status] ?? status);
}
const range = ref("24h");
const loading = ref(false);
const overview = ref<Overview | null>(null);
const integration = ref<Integration | null>(null);
const providers = ref<ProviderStat[]>([]);
const failures = ref<SearchLog[]>([]);
const integrationTab = ref("codex");
function usableOrigin(configured?: string): string {
  if (!configured) return window.location.origin;
  const endpoint = new URL(configured);
  const browserHost = window.location.hostname;
  const browserIsLocal = ["localhost", "127.0.0.1", "::1"].includes(browserHost);
  const configuredIsLocal = ["localhost", "127.0.0.1", "::1"].includes(endpoint.hostname);
  if (!browserIsLocal && configuredIsLocal) {
    endpoint.protocol = window.location.protocol;
    endpoint.hostname = browserHost;
  }
  return endpoint.origin;
}
const integrationBase = computed(() => usableOrigin(integration.value?.public_origin));
const mcpUrl = computed(() => `${integrationBase.value}${integration.value?.mcp_path ?? "/mcp"}`);
const restUrl = computed(() => `${integrationBase.value}/api/v1/search`);
const codexConfig = computed(
  () => `[mcp_servers.searchhub]
url = "${mcpUrl.value}"
bearer_token_env_var = "SEARCHHUB_TOKEN"
required = false
startup_timeout_sec = 20`
);
const claudeCommand = computed(
  () => `claude mcp add --transport http searchhub "${mcpUrl.value}" \\
  --header "Authorization: Bearer $SEARCHHUB_TOKEN"`
);
const genericConfig = computed(
  () => `{
  "mcpServers": {
    "searchhub": {
      "type": "streamable-http",
      "url": "${mcpUrl.value}",
      "headers": {
        "Authorization": "Bearer \${SEARCHHUB_TOKEN}"
      }
    }
  }
}`
);
const stdioConfig = `[mcp_servers.searchhub]
command = "pnpm"
args = ["--filter", "@searchhub/server", "start:stdio"]
startup_timeout_sec = 20`;
const restCommand = computed(
  () => `curl -H "Authorization: Bearer $SEARCHHUB_TOKEN" \\
  -H "Content-Type: application/json" \\
  -d '{"query":"Qwen3 architecture","strategy":"auto"}' \\
  ${restUrl.value}`
);
const activeSnippet = computed(() => {
  if (integrationTab.value === "claude") return claudeCommand.value;
  if (integrationTab.value === "generic") return genericConfig.value;
  if (integrationTab.value === "stdio") return stdioConfig;
  if (integrationTab.value === "rest") return restCommand.value;
  return codexConfig.value;
});
const ranges = computed(
  () =>
    [
      ["1h", t("最近 1 小时")],
      ["24h", t("最近 24 小时")],
      ["7d", t("最近 7 天")],
      ["30d", t("最近 30 天")]
    ] as const
);
const selectedProviders = computed(() =>
  [...providers.value].sort((a, b) => b.request_count - a.request_count).slice(0, 8)
);
const maxRequests = computed(() =>
  Math.max(1, ...selectedProviders.value.map((provider) => provider.request_count))
);

function dates() {
  const end = new Date();
  const hours =
    range.value === "1h" ? 1 : range.value === "24h" ? 24 : range.value === "7d" ? 168 : 720;
  return {
    start: new Date(end.getTime() - hours * 3_600_000).toISOString(),
    end: end.toISOString()
  };
}
async function load() {
  loading.value = true;
  try {
    const time = dates();
    const [summary, providerResponse, logResponse, integrationResponse] = await Promise.all([
      request<Overview>(withQuery("/api/admin/v1/stats/overview", time)),
      request<{ providers: ProviderStat[] }>(withQuery("/api/admin/v1/stats/providers", time)),
      request<{ logs: SearchLog[] }>("/api/admin/v1/search-logs?limit=100"),
      request<Integration>("/api/admin/v1/integration")
    ]);
    overview.value = summary;
    providers.value = providerResponse.providers;
    failures.value = logResponse.logs.filter((log) => log.status !== "success").slice(0, 6);
    integration.value = integrationResponse;
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : t("概览加载失败"));
  } finally {
    loading.value = false;
  }
}
async function copy(value: string) {
  try {
    await copyText(value);
    ElMessage.success(t("已复制"));
  } catch {
    ElMessage.error(t("复制失败"));
  }
}
onMounted(load);
</script>

<template>
  <section class="page-section" v-loading="loading">
    <div class="toolbar">
      <div>
        <p class="eyebrow">{{ t("流量与可靠性") }}</p>
        <h2>{{ t("系统概览") }}</h2>
      </div>
      <el-segmented
        v-model="range"
        :options="ranges.map(([value, label]) => ({ value, label }))"
        @change="load"
      />
    </div>
    <div class="metric-grid" v-if="overview">
      <article class="metric">
        <span class="metric-label">{{ t("请求数") }}</span><strong class="metric-value">{{
          overview.requests.toLocaleString(dateLocale)
        }}</strong>
        <div class="metric-note">{{ t("所选时间范围") }}</div>
      </article>
      <article class="metric">
        <span class="metric-label">{{ t("API 成功率") }}</span><strong class="metric-value"
          >{{ (overview.success_rate * 100).toFixed(1) }}%</strong
        >
        <div class="metric-note">
          {{
            t("{rate}% 非空结果", {
              rate: (overview.nonempty_rate * 100).toFixed(1)
            })
          }}
        </div>
      </article>
      <article class="metric">
        <span class="metric-label">{{ t("平均延迟") }}</span><strong class="metric-value"
          >{{ overview.avg_latency_ms.toFixed(0) }} ms</strong
        >
        <div class="metric-note">P95 {{ overview.p95_latency_ms.toFixed(0) }} ms</div>
      </article>
      <article class="metric">
        <span class="metric-label">{{ t("已启用渠道") }}</span><strong class="metric-value"
          >{{ overview.providers.enabled }} / {{ overview.providers.total }}</strong
        >
        <div class="metric-note">
          {{ t("{count} 个可用 Key", { count: overview.credentials.active }) }}
        </div>
      </article>
    </div>
    <article class="panel integration-panel">
      <div class="panel-head">
        <div>
          <h3>{{ t("Agent 接入") }}</h3>
          <p class="form-hint">
            {{
              t(
                "通过一个 MCP 地址连接 Codex、Claude Code 或其他兼容客户端，无需向 Agent 暴露上游搜索 Key。"
              )
            }}
          </p>
        </div>
        <router-link to="/tokens">{{ t("创建或管理 Token") }}</router-link>
      </div>
      <div class="integration-endpoint">
        <span>{{ t("Streamable HTTP MCP 地址") }}</span>
        <code>{{ mcpUrl }}</code>
        <el-button size="small" @click="copy(mcpUrl)">{{ t("复制地址") }}</el-button>
      </div>
      <el-alert
        v-if="integration && !integration.mcp_enabled"
        :title="t('当前已关闭 MCP 服务，请启用 MCP_ENABLED 后重启。')"
        type="warning"
        :closable="false"
        show-icon
        style="margin-top: 12px"
      />
      <ol class="integration-steps">
        <li>{{ t("在 API Token 页面创建 Token，并至少选择 search:read。") }}</li>
        <li>{{ t("将 Token 放入客户端环境变量 SEARCHHUB_TOKEN，不要写入仓库或聊天记录。") }}</li>
        <li>{{ t("选择下方客户端模板完成连接，然后在客户端中调用 search_web 验证。") }}</li>
      </ol>
      <el-tabs v-model="integrationTab" class="integration-tabs">
        <el-tab-pane :label="t('Codex')" name="codex" />
        <el-tab-pane :label="t('Claude Code')" name="claude" />
        <el-tab-pane :label="t('通用 JSON')" name="generic" />
        <el-tab-pane :label="t('本地 stdio')" name="stdio" />
        <el-tab-pane :label="t('REST API')" name="rest" />
      </el-tabs>
      <div class="integration-code-wrap">
        <pre class="integration-code">{{ activeSnippet }}</pre>
        <el-button class="integration-copy" size="small" @click="copy(activeSnippet)">{{
          t("复制配置")
        }}</el-button>
      </div>
      <div class="integration-scopes">
        <span>{{ t("权限建议") }}</span>
        <el-tag size="small" effect="plain">search:read</el-tag>
        <el-tag size="small" effect="plain">fetch:read</el-tag>
        <el-tag size="small" effect="plain">providers:read</el-tag>
        <span class="form-hint">{{
          t("按实际需要授予，网页抓取和渠道状态查询可以分别关闭。")
        }}</span>
      </div>
    </article>
    <div class="split-grid">
      <article class="panel">
        <div class="panel-head">
          <h3>{{ t("渠道请求量") }}</h3>
          <span class="mono">{{ t("请求数") }}</span>
        </div>
        <div v-if="selectedProviders.length" class="bar-list">
          <div class="bar-row" v-for="provider in selectedProviders" :key="provider.provider_code">
            <span>{{ provider.provider_name }}</span>
            <div class="bar-track">
              <div
                class="bar-fill"
                :style="{ width: `${(provider.request_count / maxRequests) * 100}%` }"
              ></div>
            </div>
            <span>{{ provider.request_count }}</span>
          </div>
        </div>
        <div v-else class="empty">{{ t("当前时间范围内没有渠道请求。") }}</div>
      </article>
      <article class="panel">
        <div class="panel-head">
          <h3>{{ t("Key 池") }}</h3>
          <router-link to="/credentials">{{ t("管理") }}</router-link>
        </div>
        <el-descriptions :column="1" border v-if="overview">
          <el-descriptions-item :label="t('Key 总数')">{{
            overview.credentials.total
          }}</el-descriptions-item>
          <el-descriptions-item :label="t('可用')">{{
            overview.credentials.active
          }}</el-descriptions-item>
          <el-descriptions-item :label="t('冷却中')"
            ><span class="danger">{{ overview.credentials.cooldown }}</span></el-descriptions-item
          >
          <el-descriptions-item :label="t('额度耗尽')"
            ><span class="danger">{{ overview.credentials.exhausted }}</span></el-descriptions-item
          >
        </el-descriptions>
      </article>
    </div>
    <article class="panel">
      <div class="panel-head">
        <h3>{{ t("最近失败记录") }}</h3>
        <router-link to="/logs">{{ t("查看历史") }}</router-link>
      </div>
      <el-table v-if="failures.length" :data="failures" size="small">
        <el-table-column prop="created_at" :label="t('时间')" width="190"
          ><template #default="{ row }">{{
            new Date(row.created_at).toLocaleString(dateLocale)
          }}</template></el-table-column
        >
        <el-table-column
          prop="query_text"
          :label="t('查询词')"
          min-width="220"
          show-overflow-tooltip
        />
        <el-table-column :label="t('状态')" width="100"
          ><template #default="{ row }">{{ statusLabel(row.status) }}</template></el-table-column
        >
        <el-table-column prop="error_type" :label="t('错误')" width="150" />
      </el-table>
      <div v-else class="empty">{{ t("最近没有失败记录。") }}</div>
    </article>
  </section>
</template>
