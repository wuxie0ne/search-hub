<script setup lang="ts">
import { computed, reactive, ref } from "vue";
import { ElMessage } from "element-plus";
import { request } from "@/api";
import AppIcon from "@/components/AppIcon.vue";
import StatusBadge from "@/components/StatusBadge.vue";

interface SearchResultItem {
  title: string;
  url: string;
  snippet: string;
  providers: string[];
  rrfScore?: number;
}

interface AttemptItem {
  provider: string;
  status: string;
  latencyMs: number;
  resultCount: number;
  errorCode?: string;
  errorMessage?: string;
}

interface SearchOutput {
  requestId: string;
  status: string;
  results: SearchResultItem[];
  providersUsed: string[];
  deduplicatedCount: number;
  cacheHit: boolean;
  latencyMs: number;
  attempts: AttemptItem[];
}

const form = reactive({
  query: "",
  strategy: "auto",
  intent: "general",
  maxResults: 10,
  freshness: "",
  providers: [] as string[],
  includeDomainsText: "",
  excludeDomainsText: ""
});

const showMoreFilters = ref(false);
const loading = ref(false);
const output = ref<SearchOutput | null>(null);

const maxAttemptLatency = computed(() => {
  if (!output.value?.attempts.length) return 1;
  return Math.max(1, ...output.value.attempts.map((a) => a.latencyMs));
});

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

async function runSearch() {
  if (!form.query.trim()) return;
  loading.value = true;
  try {
    const splitCsv = (v: string) =>
      v
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    const includeDomains = splitCsv(form.includeDomainsText);
    const excludeDomains = splitCsv(form.excludeDomainsText);

    output.value = await request<SearchOutput>("/api/admin/v1/search/playground", {
      method: "POST",
      body: JSON.stringify({
        query: form.query.trim(),
        strategy: form.strategy,
        intent: form.intent,
        maxResults: form.maxResults,
        ...(form.freshness ? { freshness: form.freshness } : {}),
        ...(form.providers.length ? { providers: form.providers } : {}),
        ...(includeDomains.length ? { includeDomains } : {}),
        ...(excludeDomains.length ? { excludeDomains } : {})
      })
    });
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "搜索失败");
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <div class="stack-md">
    <form class="card stack-sm" @submit.prevent="runSearch">
      <div style="display: grid; grid-template-columns: 1fr 150px auto; gap: 10px">
        <el-input v-model="form.query" placeholder="输入检索词测试路由与融合效果..." size="large" clearable />
        <el-select v-model="form.strategy" size="large">
          <el-option label="auto（智能）" value="auto" />
          <el-option label="fallback（兜底）" value="fallback" />
          <el-option label="parallel（并发）" value="parallel" />
          <el-option label="single（单源）" value="single" />
        </el-select>
        <el-button native-type="submit" type="primary" size="large" :loading="loading">
          <AppIcon name="search" :size="15" style="margin-right: 6px" />
          搜索
        </el-button>
      </div>

      <div class="row-inline" style="justify-content: space-between">
        <div class="row-inline">
          <el-select v-model="form.intent" size="small" style="width: 130px">
            <el-option label="通用 (general)" value="general" />
            <el-option label="新闻 (news)" value="news" />
            <el-option label="学术 (academic)" value="academic" />
          </el-select>
          <el-select v-model="form.freshness" clearable placeholder="时间范围" size="small" style="width: 120px">
            <el-option label="24 小时" value="day" />
            <el-option label="1 周内" value="week" />
            <el-option label="1 月内" value="month" />
            <el-option label="1 年内" value="year" />
          </el-select>
          <el-select
            v-model="form.providers"
            multiple
            collapse-tags
            placeholder="指定渠道（默认自动）"
            size="small"
            style="width: 220px"
          >
            <el-option label="Tavily" value="tavily" />
            <el-option label="Exa" value="exa" />
            <el-option label="Parallel" value="parallel" />
            <el-option label="AnySearch" value="anysearch" />
            <el-option label="Keenable" value="keenable" />
            <el-option label="Serper" value="serper" />
            <el-option label="DuckDuckGo" value="duckduckgo" />
            <el-option label="Jina" value="jina" />
            <el-option label="Bocha" value="bocha" />
            <el-option label="Brave" value="brave" />
            <el-option label="Firecrawl" value="firecrawl" />
            <el-option label="Perplexity" value="perplexity" />
            <el-option label="Kagi" value="kagi" />
            <el-option label="SerpApi" value="serpapi" />
            <el-option label="Metaso" value="metaso" />
            <el-option label="Zhipu" value="zhipu" />
          </el-select>
        </div>

        <el-button link size="small" @click="showMoreFilters = !showMoreFilters">
          {{ showMoreFilters ? "收起域名过滤" : "域名过滤 / 条数" }}
        </el-button>
      </div>

      <div v-if="showMoreFilters" style="display: grid; grid-template-columns: 1fr 1fr 120px; gap: 10px">
        <el-input v-model="form.includeDomainsText" size="small" placeholder="仅包含域名（逗号分隔）" />
        <el-input v-model="form.excludeDomainsText" size="small" placeholder="排除域名（逗号分隔）" />
        <el-input-number v-model="form.maxResults" :min="1" :max="50" size="small" />
      </div>
    </form>

    <div v-if="output" class="split-workbench">
      <section class="stack-sm">
        <div class="row-inline" style="justify-content: space-between; padding: 0 2px">
          <span class="muted num" style="font-size: 13px">
            共 <strong style="color: var(--ink-primary)">{{ output.results.length }}</strong> 条结果
            <template v-if="output.deduplicatedCount > 0">
              （已去重 {{ output.deduplicatedCount }} 条）
            </template>
          </span>
          <StatusBadge
            :tone="output.cacheHit ? 'info' : 'ok'"
            :label="output.cacheHit ? '命中缓存' : '实时上游'"
          />
        </div>

        <article v-for="(item, idx) in output.results" :key="item.url" class="search-result">
          <div class="row-inline" style="justify-content: space-between">
            <span class="muted mono" style="font-size: 11.5px">
              #{{ idx + 1 }} · {{ hostOf(item.url) }}
            </span>
            <div class="row-inline" style="gap: 6px">
              <span v-if="item.rrfScore" class="muted num" style="font-size: 11.5px">
                RRF {{ item.rrfScore.toFixed(4) }}
              </span>
              <span v-for="p in item.providers" :key="p" class="cap-chip">{{ p }}</span>
            </div>
          </div>
          <a :href="item.url" target="_blank" rel="noopener noreferrer" class="search-result-title">
            {{ item.title }}
          </a>
          <div class="search-result-url">{{ item.url }}</div>
          <p v-if="item.snippet" class="search-result-snippet">{{ item.snippet }}</p>
        </article>

        <div v-if="output.results.length === 0" class="card muted" style="text-align: center; padding: 36px">
          当前查询未返回结果。
        </div>
      </section>

      <aside class="card stack-sm">
        <div class="card-header" style="margin-bottom: 4px">
          <h3 class="card-title">执行轨迹 (Trace)</h3>
          <span class="num mono" style="font-size: 12.5px; font-weight: 600">
            {{ output.latencyMs }}ms
          </span>
        </div>

        <div class="muted" style="font-size: 12px">
          使用渠道：{{ output.providersUsed.join(", ") || "无" }}
        </div>

        <div>
          <div v-for="att in output.attempts" :key="att.provider + att.latencyMs" class="trace-row">
            <div class="row-inline" style="justify-content: space-between; font-size: 12.5px">
              <strong>{{ att.provider }}</strong>
              <span class="num muted">{{ att.status }} · {{ att.latencyMs }}ms · {{ att.resultCount }}条</span>
            </div>
            <div class="trace-bar-track">
              <div
                class="trace-bar-fill"
                :class="{ 'is-fail': att.status !== 'success' && att.status !== 'empty' }"
                :style="{ width: `${Math.max(8, Math.round((att.latencyMs / maxAttemptLatency) * 100))}%` }"
              ></div>
            </div>
            <div v-if="att.errorCode" style="font-size: 11.5px; color: var(--danger)">
              {{ att.errorCode }}: {{ att.errorMessage }}
            </div>
          </div>
        </div>
      </aside>
    </div>
  </div>
</template>
