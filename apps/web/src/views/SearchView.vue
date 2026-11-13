<script setup lang="ts">
import { computed, onMounted, reactive, ref } from "vue";
import { ElMessage } from "element-plus";
import { request } from "@/api";
import { t } from "@/i18n";

type FilterKey = "language" | "region" | "freshness" | "includeDomains" | "excludeDomains";
interface Provider {
  instanceId: string;
  code: string;
  name: string;
  enabled: boolean;
  capabilities: string[];
  supported_filters: Record<FilterKey, boolean>;
  max_results: number;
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
const intentOptions = computed(
  () =>
    [
      ["general", t("通用")],
      ["news", t("新闻")],
      ["technical", t("技术")],
      ["academic", t("学术")]
    ] as const
);
const strategyOptions = computed(
  () =>
    [
      ["auto", t("自动")],
      ["fallback", t("顺序回退")],
      ["parallel", t("并行搜索")],
      ["single", t("指定渠道")]
    ] as const
);
const freshnessOptions = computed(
  () =>
    [
      ["day", t("最近一天")],
      ["week", t("最近一周")],
      ["month", t("最近一月")],
      ["year", t("最近一年")]
    ] as const
);
const capabilityLabels: Record<string, string> = {
  web_search: "网页搜索",
  news_search: "新闻搜索",
  academic_search: "学术搜索",
  image_search: "图片搜索",
  shopping_search: "购物搜索",
  maps_search: "地图搜索",
  extract: "网页提取",
  crawl: "网页爬取",
  research: "深度研究"
};
const filterLabels: Record<FilterKey, string> = {
  language: "语言",
  region: "地区",
  freshness: "时间范围",
  includeDomains: "包含域名",
  excludeDomains: "排除域名"
};
const filterKeys: FilterKey[] = [
  "language",
  "region",
  "freshness",
  "includeDomains",
  "excludeDomains"
];
function capabilityLabel(capability: string) {
  return t(capabilityLabels[capability] ?? capability);
}
function filterLabel(filter: FilterKey) {
  return t(filterLabels[filter]);
}
function providerSupportsIntent(provider: Provider): boolean {
  if (form.intent === "news") return provider.capabilities.includes("news_search");
  if (form.intent === "academic") return provider.capabilities.includes("academic_search");
  return provider.capabilities.includes("web_search") || provider.capabilities.includes("research");
}
function activeFilter(filter: FilterKey): boolean {
  if (filter === "includeDomains")
    return form.includeDomains.split(",").some((value) => value.trim());
  if (filter === "excludeDomains")
    return form.excludeDomains.split(",").some((value) => value.trim());
  if (filter === "freshness") return Boolean(form.freshness);
  return Boolean(form[filter].trim());
}
function selectedFilterHint(filter: FilterKey): string {
  if (!activeFilter(filter) || !form.providers.length) return "";
  const selected = providers.value.filter((provider) => form.providers.includes(provider.code));
  const unsupported = selected.filter((provider) => !provider.supported_filters[filter]);
  if (unsupported.length === 0) return "";
  const names = unsupported.map((provider) => provider.name).join("、");
  return unsupported.length === selected.length
    ? t("已选渠道均不支持{filter}", { filter: filterLabel(filter) })
    : t("以下渠道不支持{filter}，搜索时会跳过：{providers}", {
        filter: filterLabel(filter),
        providers: names
      });
}
function unsupportedActiveFilters(): string[] {
  if (!form.providers.length) return [];
  const selected = providers.value.filter((provider) => form.providers.includes(provider.code));
  return filterKeys
    .filter(
      (filter) =>
        activeFilter(filter) && selected.every((provider) => !provider.supported_filters[filter])
    )
    .map(filterLabel);
}
const capabilityPanels = ref<string[]>(["capabilities"]);
const selectedProviderObjects = computed(() =>
  providers.value.filter((provider) => form.providers.includes(provider.code))
);
const selectedIntentMismatch = computed(
  () =>
    selectedProviderObjects.value.length > 0 &&
    !selectedProviderObjects.value.some((provider) => providerSupportsIntent(provider))
);
const attemptStatusLabels: Record<string, string> = {
  success: "成功",
  empty: "空结果",
  failure: "失败",
  timeout: "超时",
  skipped: "跳过"
};
function attemptStatusLabel(status: string) {
  return t(attemptStatusLabels[status] ?? status);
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
    ElMessage.error(error instanceof Error ? error.message : t("渠道加载失败"));
  }
}
async function search() {
  if (!form.query.trim()) return;
  if (form.strategy === "single" && form.providers.length !== 1) {
    ElMessage.warning(t("“指定渠道”策略必须且只能选择一个渠道"));
    return;
  }
  if (selectedIntentMismatch.value) {
    ElMessage.warning(t("已选渠道不支持当前搜索意图"));
    return;
  }
  const unsupported = unsupportedActiveFilters();
  if (unsupported.length > 0) {
    ElMessage.warning(
      t("已选渠道不支持这些筛选条件：{filters}", { filters: unsupported.join("、") })
    );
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
    ElMessage.error(error instanceof Error ? error.message : t("搜索失败"));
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
        <p class="eyebrow">{{ t("管理员调试工具") }}</p>
        <h2>{{ t("搜索与渠道对比") }}</h2>
      </div>
      <el-switch v-model="rawMode" :active-text="t('显示内部调用数据')" />
    </div>
    <article class="panel">
      <el-form label-position="top">
        <div class="form-grid">
          <el-form-item :label="t('查询词')" class="wide"
            ><el-input v-model="form.query" size="large" @keyup.enter="search"
          /></el-form-item>
          <el-form-item :label="t('搜索意图')"
            ><el-select v-model="form.intent"
              ><el-option
                v-for="[value, label] in intentOptions"
                :key="value"
                :label="label"
                :value="value" /></el-select
          ></el-form-item>
          <el-form-item :label="t('搜索策略')"
            ><el-select v-model="form.strategy"
              ><el-option
                v-for="[value, label] in strategyOptions"
                :key="value"
                :label="label"
                :value="value" /></el-select
          ></el-form-item>
          <el-form-item :label="t('渠道')"
            ><el-select
              v-model="form.providers"
              multiple
              clearable
              collapse-tags
              style="width: 100%"
              ><el-option
                v-for="provider in providers"
                :key="provider.code"
                :label="provider.name"
                :value="provider.code"
                :disabled="!provider.enabled"
              >
                <div class="provider-option">
                  <span>{{ provider.name }}</span>
                  <small>{{
                    provider.capabilities.map(capabilityLabel).join(" · ") || t("未声明能力")
                  }}</small>
                </div>
              </el-option></el-select
            >
            <div class="form-hint">
              {{ t("留空时自动选择渠道；自动模式会跳过不支持当前参数的渠道，指定渠道必须兼容") }}
            </div>
          </el-form-item>
          <el-form-item :label="t('语言')">
            <el-input v-model="form.language" clearable />
            <div v-if="selectedFilterHint('language')" class="form-hint warning">
              {{ selectedFilterHint("language") }}
            </div>
          </el-form-item>
          <el-form-item :label="t('地区')">
            <el-input v-model="form.region" clearable />
            <div v-if="selectedFilterHint('region')" class="form-hint warning">
              {{ selectedFilterHint("region") }}
            </div>
          </el-form-item>
          <el-form-item :label="t('时间范围')">
            <el-select v-model="form.freshness" clearable>
              <el-option
                v-for="[value, label] in freshnessOptions"
                :key="value"
                :label="label"
                :value="value"
              />
            </el-select>
            <div v-if="selectedFilterHint('freshness')" class="form-hint warning">
              {{ selectedFilterHint("freshness") }}
            </div>
          </el-form-item>
          <el-form-item :label="t('最大结果数')"
            ><el-input-number v-model="form.maxResults" :min="1" :max="50"
          /></el-form-item>
          <el-form-item :label="t('最低结果数')"
            ><el-input-number v-model="form.minResults" :min="0" :max="50"
          /></el-form-item>
          <el-form-item :label="t('包含域名')">
            <el-input v-model="form.includeDomains" placeholder="example.com, docs.example.com" />
            <div v-if="selectedFilterHint('includeDomains')" class="form-hint warning">
              {{ selectedFilterHint("includeDomains") }}
            </div>
          </el-form-item>
          <el-form-item :label="t('排除域名')">
            <el-input v-model="form.excludeDomains" placeholder="spam.example" />
            <div v-if="selectedFilterHint('excludeDomains')" class="form-hint warning">
              {{ selectedFilterHint("excludeDomains") }}
            </div>
          </el-form-item>
        </div>
        <el-button type="primary" size="large" :loading="loading" @click="search">{{
          t("开始搜索")
        }}</el-button>
      </el-form>
    </article>

    <article class="panel">
      <el-collapse v-model="capabilityPanels">
        <el-collapse-item :title="t('渠道参数能力')" name="capabilities">
          <p class="form-hint">{{ t("这里列出每个渠道支持的搜索类型、筛选参数和最大结果数。") }}</p>
          <el-table :data="providers" size="small" max-height="420">
            <el-table-column :label="t('渠道')" min-width="140">
              <template #default="{ row }">
                <strong>{{ row.name }}</strong><br /><span class="mono">{{ row.code }}</span>
              </template>
            </el-table-column>
            <el-table-column :label="t('启用')" width="80">
              <template #default="{ row }">{{ row.enabled ? t("是") : t("否") }}</template>
            </el-table-column>
            <el-table-column :label="t('搜索类型')" min-width="210">
              <template #default="{ row }">
                <div class="table-tags">
                  <el-tag
                    v-for="capability in row.capabilities"
                    :key="capability"
                    size="small"
                    effect="plain"
                    >{{ capabilityLabel(capability) }}</el-tag
                  >
                </div>
              </template>
            </el-table-column>
            <el-table-column :label="t('可用筛选参数')" min-width="280">
              <template #default="{ row }">
                <div class="table-tags">
                  <el-tag
                    v-for="filter in filterKeys.filter((key) => row.supported_filters[key])"
                    :key="filter"
                    size="small"
                    type="success"
                    effect="plain"
                    >{{ filterLabel(filter) }}</el-tag
                  >
                  <span
                    v-if="!filterKeys.some((key) => row.supported_filters[key])"
                    class="form-hint"
                    >{{ t("无额外筛选") }}</span
                  >
                </div>
              </template>
            </el-table-column>
            <el-table-column prop="max_results" :label="t('最大结果数')" width="110" />
          </el-table>
        </el-collapse-item>
      </el-collapse>
    </article>

    <template v-if="response">
      <div class="metric-grid">
        <article class="metric">
          <span class="metric-label">{{ t("结果数") }}</span><strong class="metric-value">{{
            response.results.length
          }}</strong>
        </article>
        <article class="metric">
          <span class="metric-label">{{ t("延迟") }}</span><strong class="metric-value"
            >{{ response.latencyMs }} ms</strong
          >
        </article>
        <article class="metric">
          <span class="metric-label">{{ t("使用渠道数") }}</span><strong class="metric-value">{{
            response.providersUsed.length
          }}</strong>
        </article>
        <article class="metric">
          <span class="metric-label">{{ t("去重数量") }}</span>
          ><strong class="metric-value">{{ response.deduplicatedCount }}</strong>
        </article>
      </div>
      <article class="panel" v-if="rawMode">
        <div class="panel-head">
          <h3>{{ t("渠道调用记录") }}</h3>
          <span class="mono">{{ response.request_id }}</span>
        </div>
        <el-table :data="response.attempts" size="small">
          <el-table-column prop="provider" :label="t('渠道')" />
          <el-table-column :label="t('状态')"
            ><template #default="{ row }">{{
              attemptStatusLabel(row.status)
            }}</template></el-table-column
          >
          <el-table-column prop="latencyMs" :label="t('延迟')" />
          <el-table-column prop="rawResultCount" :label="t('原始结果')" />
          <el-table-column prop="validUrlCount" :label="t('有效结果')" />
          <el-table-column prop="fallbackReason" :label="t('回退原因')" />
          <el-table-column :label="t('错误')"
            ><template #default="{ row }">{{ row.error?.code ?? "—" }}</template></el-table-column
          >
          <el-table-column prop="credentialId" :label="t('Key 内部 ID')" show-overflow-tooltip />
        </el-table>
      </article>
      <article class="panel">
        <div class="panel-head">
          <h3>{{ t("统一搜索结果") }}</h3>
          <span>{{ response.cacheHit ? t("命中缓存") : t("实时搜索") }}</span>
        </div>
        <div v-if="response.results.length">
          <div v-for="result in response.results" :key="result.url" class="result-card">
            <a :href="result.url" target="_blank" rel="noopener noreferrer">{{ result.title }}</a>
            <div class="mono" style="margin-top: 5px; color: #6b7883">
              {{ result.domain }} · {{ t("排名得分") }} {{ result.normalizedScore?.toFixed(4) }}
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
        <div v-else class="empty">{{ t("没有统一搜索结果。") }}</div>
      </article>
    </template>
  </section>
</template>
