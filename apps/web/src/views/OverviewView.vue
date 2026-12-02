<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useRouter } from "vue-router";
import { ElMessage } from "element-plus";
import { request } from "@/api";
import { copyText } from "@/clipboard";
import AppIcon from "@/components/AppIcon.vue";
import StatusBadge from "@/components/StatusBadge.vue";

interface OverviewData {
  publicOrigin: string;
  mcpPath?: string;
  mcpEndpoint: string;
  enabledProviders: number;
  totalProviders: number;
  activeCredentials: number;
  totalCredentials: number;
  stats24h: {
    totalRequests: number;
    successRate: number;
    cacheHitRate: number;
    avgLatencyMs: number;
  };
}

interface ProviderSummary {
  id: string;
  name: string;
  credentialMode: "required" | "optional";
  enabled: boolean;
  circuitState: string;
  activeCredentialCount: number;
  credentialCount: number;
}

const router = useRouter();
const overview = ref<OverviewData | null>(null);
const providers = ref<ProviderSummary[]>([]);
const loading = ref(false);
const activeTab = ref<"codex" | "claude" | "mcp" | "curl">("codex");

const resolvedOrigin = computed(() => {
  const browserOrigin =
    typeof window !== "undefined" && window.location?.origin
      ? window.location.origin.replace(/\/$/, "")
      : "";
  const serverOrigin = overview.value?.publicOrigin?.replace(/\/$/, "") ?? "";
  if (import.meta.env.DEV && serverOrigin) {
    return serverOrigin;
  }
  return browserOrigin || serverOrigin || "http://localhost:8080";
});

const resolvedMcpEndpoint = computed(() => {
  let mcpPath = overview.value?.mcpPath;
  if (!mcpPath && overview.value?.mcpEndpoint) {
    try {
      mcpPath = new URL(overview.value.mcpEndpoint).pathname;
    } catch {
      mcpPath = "/mcp";
    }
  }
  const normalizedPath = mcpPath
    ? mcpPath.startsWith("/")
      ? mcpPath
      : `/${mcpPath}`
    : "/mcp";
  return `${resolvedOrigin.value}${normalizedPath}`;
});

const currentSnippet = computed(() => {
  const endpoint = resolvedMcpEndpoint.value;
  const origin = resolvedOrigin.value;
  switch (activeTab.value) {
    case "codex":
      return `# ~/.codex/config.toml\n[mcp_servers.searchhub]\nurl = "${endpoint}"\nbearer_token_env_var = "SEARCHHUB_TOKEN"`;
    case "claude":
      return `claude mcp add --transport http searchhub ${endpoint} \\\n  --header "Authorization: Bearer $SEARCHHUB_TOKEN"`;
    case "mcp":
      return JSON.stringify(
        {
          mcpServers: {
            searchhub: {
              type: "http",
              url: endpoint,
              headers: { Authorization: "Bearer ${SEARCHHUB_TOKEN}" }
            }
          }
        },
        null,
        2
      );
    case "curl":
      return `curl -X POST ${origin}/api/v1/search \\\n  -H "Authorization: Bearer $SEARCHHUB_TOKEN" \\\n  -H "Content-Type: application/json" \\\n  -d '{"query":"Qwen3 architecture","strategy":"auto"}'`;
  }
});

async function load() {
  loading.value = true;
  try {
    const [ov, pr] = await Promise.all([
      request<OverviewData>("/api/admin/v1/overview"),
      request<{ providers: ProviderSummary[] }>("/api/admin/v1/providers")
    ]);
    overview.value = ov;
    providers.value = pr.providers;
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "加载概览失败");
  } finally {
    loading.value = false;
  }
}

async function copySnippet() {
  await copyText(currentSnippet.value);
  ElMessage.success("配置已复制到剪贴板");
}

onMounted(load);
</script>

<template>
  <div v-loading="loading" class="stack-md">
    <section v-if="overview" class="kpi-grid">
      <article class="kpi-card">
        <span class="kpi-label">已启用渠道</span>
        <span class="kpi-value">{{ overview.enabledProviders }} / {{ overview.totalProviders }}</span>
        <span class="kpi-sub">Phase 1 精选优质搜索源</span>
      </article>
      <article class="kpi-card">
        <span class="kpi-label">可用 API Key</span>
        <span class="kpi-value">{{ overview.activeCredentials }} / {{ overview.totalCredentials }}</span>
        <span class="kpi-sub">Key 池健康凭据</span>
      </article>
      <article class="kpi-card">
        <span class="kpi-label">24h 搜索请求</span>
        <span class="kpi-value">{{ overview.stats24h.totalRequests }}</span>
        <span class="kpi-sub">成功率 {{ Math.round(overview.stats24h.successRate * 100) }}%</span>
      </article>
      <article class="kpi-card">
        <span class="kpi-label">平均响应耗时</span>
        <span class="kpi-value">{{ overview.stats24h.avgLatencyMs }}ms</span>
        <span class="kpi-sub">缓存命中率 {{ Math.round(overview.stats24h.cacheHitRate * 100) }}%</span>
      </article>
    </section>

    <section class="split-7-5">
      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">快速接入 Agent</h2>
            <p class="card-desc">
              MCP 地址：<span class="mono">{{ resolvedMcpEndpoint }}</span>
            </p>
          </div>
          <div class="row-inline">
            <el-button size="small" @click="copySnippet">
              <AppIcon name="copy" :size="14" style="margin-right: 5px" />
              复制配置
            </el-button>
          </div>
        </div>

        <el-tabs v-model="activeTab">
          <el-tab-pane label="Codex" name="codex" />
          <el-tab-pane label="Claude Code" name="claude" />
          <el-tab-pane label="MCP JSON" name="mcp" />
          <el-tab-pane label="REST cURL" name="curl" />
        </el-tabs>

        <pre class="code-box">{{ currentSnippet }}</pre>
      </div>

      <div class="card">
        <div class="card-header">
          <div>
            <h2 class="card-title">渠道健康矩阵</h2>
            <p class="card-desc">实时开关、熔断器与凭据状态</p>
          </div>
          <el-button size="small" text @click="router.push('/providers')">配置渠道 →</el-button>
        </div>

        <div class="stack-sm">
          <div
            v-for="p in providers"
            :key="p.id"
            class="row-inline"
            style="justify-content: space-between; padding: 8px 0; border-bottom: 1px solid var(--border-subtle)"
          >
            <div>
              <div class="row-inline" style="gap: 6px">
                <span style="font-weight: 600; font-size: 13.5px">{{ p.name }}</span>
                <StatusBadge v-if="p.credentialMode === 'optional'" tone="info" label="免 Key" />
              </div>
              <div class="muted num" style="font-size: 12px">
                <template v-if="p.credentialMode === 'optional' && p.credentialCount === 0">
                  匿名直连可用
                </template>
                <template v-else>
                  Key: {{ p.activeCredentialCount }}/{{ p.credentialCount }}
                </template>
              </div>
            </div>
            <div class="row-inline">
              <StatusBadge
                :tone="p.circuitState === 'closed' ? 'ok' : 'danger'"
                :label="p.circuitState === 'closed' ? '电路正常' : '熔断中'"
              />
              <StatusBadge
                :tone="p.enabled ? 'ok' : 'muted'"
                :label="p.enabled ? '已启用' : '未启用'"
              />
            </div>
          </div>
        </div>
      </div>
    </section>
  </div>
</template>
