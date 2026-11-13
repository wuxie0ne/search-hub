<script setup lang="ts">
import { onMounted, reactive, ref } from "vue";
import { ElMessage } from "element-plus";
import { request } from "@/api";

interface Provider {
  instanceId: string;
  code: string;
  name: string;
  enabled: boolean;
  implementation_status: string;
  adapter_available: boolean;
}
interface Source {
  provider: string;
  providerRank: number;
}
interface SearchResult {
  title: string;
  url: string;
  snippet: string;
  domain?: string;
  provider: string;
  sources?: Source[];
  normalizedScore?: number;
  publishedAt?: string;
}
interface Attempt {
  provider: string;
  status: string;
  latencyMs: number;
  resultCount: number;
  validUrlCount: number;
  rawResultCount: number;
  error?: { code: string; message: string };
  fallbackReason?: string;
  credentialId?: string;
}
interface SearchResponse {
  request_id: string;
  results: SearchResult[];
  attempts: Attempt[];
  providersUsed: string[];
  deduplicatedCount: number;
  latencyMs: number;
  cacheHit: boolean;
}
const providers = ref<Provider[]>([]);
const loading = ref(false);
const rawMode = ref(false);
const response = ref<SearchResponse | null>(null);
const form = reactive({
  query: "Qwen3 model architecture",
  intent: "technical",
  language: "en",
  region: "us",
  freshness: "",
  maxResults: 10,
  strategy: "auto",
  providers: [] as string[],
  includeDomains: "",
  excludeDomains: "",
  minResults: 1
});
async function loadProviders() {
  try {
    providers.value = (
      await request<{ providers: Provider[] }>("/api/admin/v1/providers")
    ).providers.filter((provider) => provider.adapter_available);
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "Unable to load providers");
  }
}
async function search() {
  if (!form.query.trim()) return;
  if (form.strategy === "single" && form.providers.length !== 1) {
    ElMessage.warning("Single strategy requires exactly one provider");
    return;
  }
  loading.value = true;
  response.value = null;
  try {
    response.value = await request<SearchResponse>("/api/admin/v1/search", {
      method: "POST",
      body: JSON.stringify({
        query: form.query,
        intent: form.intent,
        ...(form.language ? { language: form.language } : {}),
        ...(form.region ? { region: form.region } : {}),
        ...(form.freshness ? { freshness: form.freshness } : {}),
        maxResults: form.maxResults,
        strategy: form.strategy,
        providers: form.providers,
        includeDomains: form.includeDomains
          .split(",")
          .map((value) => value.trim())
          .filter(Boolean),
        excludeDomains: form.excludeDomains
          .split(",")
          .map((value) => value.trim())
          .filter(Boolean),
        minResults: form.minResults,
        cache: "bypass"
      })
    });
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "Search failed");
  } finally {
    loading.value = false;
  }
}
onMounted(loadProviders);
</script>

<template>
  <section class="page-section">
    <div class="toolbar">
      <div>
        <p class="eyebrow">Administrator debugging</p>
        <h2>Search and provider comparison</h2>
      </div>
      <el-switch v-model="rawMode" active-text="Show internal attempt data" />
    </div>
    <article class="panel">
      <el-form label-position="top">
        <div class="form-grid">
          <el-form-item label="Query" class="wide"
            ><el-input v-model="form.query" size="large" @keyup.enter="search"
          /></el-form-item>
          <el-form-item label="Intent"
            ><el-select v-model="form.intent"
              ><el-option
                v-for="value in ['general', 'news', 'technical', 'academic']"
                :key="value"
                :label="value"
                :value="value" /></el-select
          ></el-form-item>
          <el-form-item label="Strategy"
            ><el-select v-model="form.strategy"
              ><el-option
                v-for="value in ['auto', 'fallback', 'parallel', 'single']"
                :key="value"
                :label="value"
                :value="value" /></el-select
          ></el-form-item>
          <el-form-item label="Providers"
            ><el-select v-model="form.providers" multiple collapse-tags style="width: 100%"
              ><el-option
                v-for="provider in providers"
                :key="provider.code"
                :label="provider.name"
                :value="provider.code" /></el-select
          ></el-form-item>
          <el-form-item label="Language"><el-input v-model="form.language" /></el-form-item>
          <el-form-item label="Region"><el-input v-model="form.region" /></el-form-item>
          <el-form-item label="Freshness"
            ><el-select v-model="form.freshness" clearable
              ><el-option
                v-for="value in ['day', 'week', 'month', 'year']"
                :key="value"
                :label="value"
                :value="value" /></el-select
          ></el-form-item>
          <el-form-item label="Max results"
            ><el-input-number v-model="form.maxResults" :min="1" :max="50"
          /></el-form-item>
          <el-form-item label="Minimum results"
            ><el-input-number v-model="form.minResults" :min="0" :max="50"
          /></el-form-item>
          <el-form-item label="Include domains"
            ><el-input v-model="form.includeDomains" placeholder="example.com, docs.example.com"
          /></el-form-item>
          <el-form-item label="Exclude domains"
            ><el-input v-model="form.excludeDomains" placeholder="spam.example"
          /></el-form-item>
        </div>
        <el-button type="primary" size="large" :loading="loading" @click="search"
          >Run search</el-button
        >
      </el-form>
    </article>

    <template v-if="response">
      <div class="metric-grid">
        <article class="metric">
          <span class="metric-label">Results</span
          ><strong class="metric-value">{{ response.results.length }}</strong>
        </article>
        <article class="metric">
          <span class="metric-label">Latency</span
          ><strong class="metric-value">{{ response.latencyMs }} ms</strong>
        </article>
        <article class="metric">
          <span class="metric-label">Fallback / providers</span
          ><strong class="metric-value">{{ response.providersUsed.length }}</strong>
        </article>
        <article class="metric">
          <span class="metric-label">Deduplicated</span
          ><strong class="metric-value">{{ response.deduplicatedCount }}</strong>
        </article>
      </div>
      <article class="panel" v-if="rawMode">
        <div class="panel-head">
          <h3>Provider attempts</h3>
          <span class="mono">{{ response.request_id }}</span>
        </div>
        <el-table :data="response.attempts" size="small">
          <el-table-column prop="provider" label="Provider" />
          <el-table-column prop="status" label="Status" />
          <el-table-column prop="latencyMs" label="Latency" />
          <el-table-column prop="rawResultCount" label="Raw" />
          <el-table-column prop="validUrlCount" label="Valid" />
          <el-table-column prop="fallbackReason" label="Fallback reason" />
          <el-table-column label="Error"
            ><template #default="{ row }">{{ row.error?.code ?? "—" }}</template></el-table-column
          >
          <el-table-column prop="credentialId" label="Credential ID" show-overflow-tooltip />
        </el-table>
      </article>
      <article class="panel">
        <div class="panel-head">
          <h3>Unified results</h3>
          <span>{{ response.cacheHit ? "Cache hit" : "Fresh search" }}</span>
        </div>
        <div v-if="response.results.length">
          <div v-for="result in response.results" :key="result.url" class="result-card">
            <a :href="result.url" target="_blank" rel="noopener noreferrer">{{ result.title }}</a>
            <div class="mono" style="margin-top: 5px; color: #6b7883">
              {{ result.domain }} · rank score {{ result.normalizedScore?.toFixed(4) }}
            </div>
            <p>{{ result.snippet }}</p>
            <div class="source-tags">
              <span
                v-for="source in result.sources ?? [{ provider: result.provider, providerRank: 1 }]"
                :key="source.provider"
                class="source-tag"
                >{{ source.provider }} #{{ source.providerRank }}</span
              >
            </div>
          </div>
        </div>
        <div v-else class="empty">No unified results.</div>
      </article>
    </template>
  </section>
</template>
