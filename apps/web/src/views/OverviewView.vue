<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { useRouter } from "vue-router";
import { request } from "@/api";
import { copyText } from "@/clipboard";
import AppIcon from "@/components/AppIcon.vue";
import ProviderState from "@/components/providers/ProviderState.vue";
import StatusBadge from "@/components/StatusBadge.vue";
import { toast } from "@/composables/useFeedback";

interface OverviewData {
  publicOrigin: string;
  mcpEnabled: boolean;
  mcpPath?: string;
  mcpEndpoint: string;
  enabledProviders: number;
  totalProviders: number;
  activeCredentials: number;
  totalCredentials: number;
  stats24h: {
    totalRequests: number;
    slowRequests: number;
    dedupHits: number;
    successRate: number;
    emptyRate: number;
    partialRate: number;
    fallbackRate: number;
    cacheHitRate: number;
    avgLatencyMs: number;
    p50LatencyMs: number;
    p95LatencyMs: number;
    avgUpstreamAttempts: number;
  };
}

interface ProviderSummary {
  id: string;
  name: string;
  credentialMode: "required" | "optional";
  enabled: boolean;
  circuitState: string;
  anonymousPausedUntil: number | null;
  activeCredentialCount: number;
  credentialCount: number;
}

const router = useRouter();
const overview = ref<OverviewData | null>(null);
const providers = ref<ProviderSummary[]>([]);
const loading = ref(false);
const activeTab = ref<"codex" | "claude" | "mcp" | "curl">("codex");

const tabs = [
  { id: "codex", label: "Codex" },
  { id: "claude", label: "Claude Code" },
  { id: "mcp", label: "MCP JSON" },
  { id: "curl", label: "REST cURL" }
] as const;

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
  const normalizedPath = mcpPath ? (mcpPath.startsWith("/") ? mcpPath : `/${mcpPath}`) : "/mcp";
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
    if (!ov.mcpEnabled) activeTab.value = "curl";
    providers.value = pr.providers;
  } catch (error) {
    toast.error(error instanceof Error ? error.message : "加载概览失败");
  } finally {
    loading.value = false;
  }
}

async function copySnippet() {
  await copyText(currentSnippet.value);
  toast.success("配置已复制到剪贴板");
}

function formatRate(rate: number): string {
  return `${Math.round(rate * 100)}%`;
}

function formatAttempts(value: number): string {
  return Number.isInteger(value)
    ? String(value)
    : value.toFixed(2).replace(/0+$/, "").replace(/\.$/, "");
}

onMounted(load);
</script>

<template>
  <div class="flex flex-col gap-5">
    <section v-if="overview" class="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-4">
      <article class="panel flex flex-col gap-1.5 p-4">
        <span class="text-[12px] font-medium" style="color: var(--muted)">已启用渠道</span>
        <span class="num text-[26px] font-bold tracking-tight">
          {{ overview.enabledProviders }}
          <span class="text-[15px] font-medium" style="color: var(--muted)"
            >/ {{ overview.totalProviders }}</span
          >
        </span>
        <span class="text-[12px]" style="color: var(--muted)">精选搜索源运行态</span>
      </article>

      <article class="panel flex flex-col gap-1.5 p-4">
        <span class="text-[12px] font-medium" style="color: var(--muted)">可用 API Key</span>
        <span class="num text-[26px] font-bold tracking-tight">
          {{ overview.activeCredentials }}
          <span class="text-[15px] font-medium" style="color: var(--muted)"
            >/ {{ overview.totalCredentials }}</span
          >
        </span>
        <span class="text-[12px]" style="color: var(--muted)">Key 池健康凭据</span>
      </article>

      <article class="panel flex flex-col gap-1.5 p-4">
        <span class="text-[12px] font-medium" style="color: var(--muted)">24h 搜索请求</span>
        <span class="num text-[26px] font-bold tracking-tight">{{
          overview.stats24h.totalRequests
        }}</span>
        <span class="num text-[12px]" style="color: var(--muted)">
          成功率 {{ formatRate(overview.stats24h.successRate) }}
        </span>
      </article>

      <article class="panel flex flex-col gap-1.5 p-4">
        <span class="text-[12px] font-medium" style="color: var(--muted)">响应耗时 P50</span>
        <span class="num text-[26px] font-bold tracking-tight"
          >{{ overview.stats24h.p50LatencyMs }}ms</span
        >
        <span class="num text-[12px]" style="color: var(--muted)">
          P95 {{ overview.stats24h.p95LatencyMs }}ms · 缓存命中
          {{ formatRate(overview.stats24h.cacheHitRate) }}
        </span>
      </article>
    </section>

    <section v-if="overview" class="panel flex flex-col gap-3 p-4">
      <div class="flex flex-wrap items-baseline justify-between gap-2">
        <span class="text-[12px] font-medium" style="color: var(--muted)">24h 路由质量</span>
        <span class="text-[11.5px]" style="color: var(--muted)">
          ≥5 秒 {{ overview.stats24h.slowRequests }} 次 · 并发合并
          {{ overview.stats24h.dedupHits }} 次 · 调用与恢复率按缓存未命中请求统计
        </span>
      </div>
      <div class="grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-4">
        <div class="flex flex-col gap-0.5">
          <span class="text-[11.5px]" style="color: var(--muted)">平均渠道调用次数</span>
          <span class="num text-[15px] font-semibold">
            {{ formatAttempts(overview.stats24h.avgUpstreamAttempts) }}
            <span class="text-[11.5px] font-normal" style="color: var(--muted)">次/请求</span>
          </span>
        </div>
        <div class="flex flex-col gap-0.5">
          <span class="text-[11.5px]" style="color: var(--muted)">失败后成功率</span>
          <span class="num text-[15px] font-semibold">
            {{ formatRate(overview.stats24h.fallbackRate) }}
          </span>
        </div>
        <div class="flex flex-col gap-0.5">
          <span class="text-[11.5px]" style="color: var(--muted)">部分成功率</span>
          <span class="num text-[15px] font-semibold">
            {{ formatRate(overview.stats24h.partialRate) }}
          </span>
        </div>
        <div class="flex flex-col gap-0.5">
          <span class="text-[11.5px]" style="color: var(--muted)">空结果率</span>
          <span class="num text-[15px] font-semibold">
            {{ formatRate(overview.stats24h.emptyRate) }}
          </span>
        </div>
      </div>
    </section>

    <div v-else-if="loading" class="panel p-8 text-center text-[13px]" style="color: var(--muted)">
      正在加载网关概览...
    </div>

    <section class="grid grid-cols-1 gap-5 lg:grid-cols-12">
      <div class="panel flex flex-col gap-4 p-5 lg:col-span-7">
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div>
            <h2 class="m-0 text-[15px] font-semibold">快速接入 Agent</h2>
            <p class="mt-1 mb-0 text-[12.5px]" style="color: var(--muted)">
              <template v-if="overview?.mcpEnabled"
                >MCP 地址：<span class="mono">{{ resolvedMcpEndpoint }}</span></template
              >
              <template v-else-if="overview">HTTP MCP 未启用，请使用 REST 接口。</template>
            </p>
          </div>
          <button type="button" class="btn btn-sm" :disabled="!overview" @click="copySnippet">
            <AppIcon name="copy" :size="14" />
            复制配置
          </button>
        </div>

        <div
          class="inline-flex flex-wrap gap-1 rounded-lg border p-1 self-start"
          style="background: var(--surface-subtle)"
        >
          <button
            v-for="tab in tabs"
            v-show="overview?.mcpEnabled || tab.id === 'curl'"
            :key="tab.id"
            type="button"
            class="rounded-md px-3 py-1.5 text-[12.5px] font-medium transition-colors cursor-pointer border-0"
            :style="{
              backgroundColor: activeTab === tab.id ? 'var(--surface)' : 'transparent',
              color: activeTab === tab.id ? 'var(--ink)' : 'var(--muted)',
              boxShadow: activeTab === tab.id ? 'var(--shadow-sm)' : 'none'
            }"
            @click="activeTab = tab.id"
          >
            {{ tab.label }}
          </button>
        </div>

        <pre class="code-box">{{ currentSnippet }}</pre>
      </div>

      <div class="panel flex flex-col gap-3 p-5 lg:col-span-5">
        <div class="flex items-start justify-between gap-2">
          <div>
            <h2 class="m-0 text-[15px] font-semibold">渠道健康矩阵</h2>
            <p class="mt-1 mb-0 text-[12.5px]" style="color: var(--muted)">
              实时开关、熔断器与凭据状态
            </p>
          </div>
          <div class="flex flex-wrap justify-end gap-1">
            <button
              type="button"
              class="btn btn-ghost btn-sm"
              @click="router.push('/providers?tab=history')"
            >
              历史状态
            </button>
            <button type="button" class="btn btn-ghost btn-sm" @click="router.push('/providers')">
              配置渠道 →
            </button>
          </div>
        </div>

        <div class="divide-y">
          <div
            v-for="p in providers"
            :key="p.id"
            class="flex items-center justify-between gap-2 py-2.5 first:pt-1 last:pb-1"
          >
            <div class="min-w-0">
              <div class="flex items-center gap-1.5">
                <span class="text-[13.5px] font-semibold truncate">{{ p.name }}</span>
                <StatusBadge v-if="p.credentialMode === 'optional'" tone="info" label="免 Key" />
              </div>
              <div class="num text-[12px]" style="color: var(--muted)">
                <template v-if="p.credentialMode === 'optional' && p.credentialCount === 0">
                  支持匿名搜索
                </template>
                <template v-else>
                  Key: {{ p.activeCredentialCount }}/{{ p.credentialCount }}
                </template>
              </div>
            </div>
            <ProviderState :provider="p" />
          </div>
        </div>
      </div>
    </section>
  </div>
</template>
