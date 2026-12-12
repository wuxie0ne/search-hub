<script setup lang="ts">
import { computed, ref } from "vue";
import { request } from "@/api";
import AppIcon from "@/components/AppIcon.vue";
import StatusBadge from "@/components/StatusBadge.vue";
import { toast } from "@/composables/useFeedback";
import { hostOf, type ProviderSummary, type SearchOutput } from "@/lib/search";

const props = defineProps<{
  providers: ProviderSummary[];
  providersLoading: boolean;
}>();

const emit = defineEmits<{ refreshProviders: [] }>();

const query = ref("");
const strategy = ref<"auto" | "fallback" | "parallel" | "single">("auto");
const intent = ref<"general" | "news" | "academic">("general");
const freshness = ref<"" | "day" | "week" | "month" | "year">("");
const strictFilters = ref(false);
const maxResults = ref(10);
const selectedProviders = ref<string[]>([]);
const includeDomainsText = ref("");
const excludeDomainsText = ref("");

const showMoreFilters = ref(false);
const loading = ref(false);
const output = ref<SearchOutput | null>(null);

const providerCodes = computed(() => props.providers.map((p) => p.id));

const maxAttemptLatency = computed(() => {
  if (!output.value?.attempts.length) return 1;
  return Math.max(1, ...output.value.attempts.map((a) => a.latencyMs));
});

function toggleProvider(code: string) {
  if (selectedProviders.value.includes(code)) {
    selectedProviders.value = selectedProviders.value.filter((p) => p !== code);
  } else {
    selectedProviders.value = [...selectedProviders.value, code];
  }
}

async function runSearch() {
  if (!query.value.trim()) return;
  loading.value = true;
  try {
    const splitCsv = (value: string) =>
      value
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
    const includeDomains = splitCsv(includeDomainsText.value);
    const excludeDomains = splitCsv(excludeDomainsText.value);
    const providers = selectedProviders.value.filter((code) => providerCodes.value.includes(code));

    output.value = await request<SearchOutput>("/api/admin/v1/search/playground", {
      method: "POST",
      body: JSON.stringify({
        query: query.value.trim(),
        strategy: strategy.value,
        intent: intent.value,
        maxResults: maxResults.value,
        strictFilters: strictFilters.value,
        ...(freshness.value ? { freshness: freshness.value } : {}),
        ...(providers.length ? { providers } : {}),
        ...(includeDomains.length ? { includeDomains } : {}),
        ...(excludeDomains.length ? { excludeDomains } : {})
      })
    });
  } catch (error) {
    toast.error(error instanceof Error ? error.message : "搜索失败");
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <div class="flex flex-col gap-5">
    <form class="panel flex flex-col gap-3 p-4" @submit.prevent="runSearch">
      <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-[1fr_160px_auto]">
        <input
          v-model="query"
          class="field"
          placeholder="输入检索词测试路由与融合效果..."
          required
        />
        <select v-model="strategy" class="field">
          <option value="auto">auto（智能）</option>
          <option value="fallback">fallback（兜底）</option>
          <option value="parallel">parallel（并发）</option>
          <option value="single">single（单源）</option>
        </select>
        <button type="submit" class="btn btn-primary btn-lg" :disabled="loading">
          <AppIcon name="search" :size="15" />
          {{ loading ? "搜索中..." : "搜索" }}
        </button>
      </div>

      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-2">
          <select v-model="intent" class="field field-sm w-auto">
            <option value="general">通用 (general)</option>
            <option value="news">新闻 (news)</option>
            <option value="academic">学术 (academic)</option>
          </select>

          <select v-model="freshness" class="field field-sm w-auto">
            <option value="">不限时间</option>
            <option value="day">24 小时内</option>
            <option value="week">1 周内</option>
            <option value="month">1 月内</option>
            <option value="year">1 年内</option>
          </select>

          <label
            class="inline-flex cursor-pointer items-center gap-1.5 px-2 text-[12px]"
            style="color: var(--ink-secondary)"
          >
            <input v-model="strictFilters" type="checkbox" class="accent-[var(--accent)]" />
            严格过滤 (strictFilters)
          </label>
        </div>

        <button
          type="button"
          class="btn btn-ghost btn-sm"
          @click="showMoreFilters = !showMoreFilters"
        >
          {{ showMoreFilters ? "收起高级过滤" : "指定渠道 / 域名 / 条数" }}
        </button>
      </div>

      <div v-if="showMoreFilters" class="flex flex-col gap-3 border-t pt-3">
        <div class="flex flex-wrap items-center gap-1.5">
          <span class="mr-1 text-[12px]" style="color: var(--muted)">指定渠道:</span>
          <span v-if="providersLoading" class="text-[12px]" style="color: var(--muted)">
            加载渠道中...
          </span>
          <template v-else-if="providers.length">
            <button
              v-for="p in providers"
              :key="p.id"
              type="button"
              class="cursor-pointer rounded-md border px-2 py-0.5 text-[11.5px] font-medium transition-colors"
              :style="{
                backgroundColor: selectedProviders.includes(p.id)
                  ? 'var(--accent-soft)'
                  : 'var(--surface-subtle)',
                borderColor: selectedProviders.includes(p.id) ? 'var(--accent)' : 'var(--border)',
                color: selectedProviders.includes(p.id) ? 'var(--accent)' : 'var(--ink-secondary)'
              }"
              @click="toggleProvider(p.id)"
            >
              {{ p.id }}
            </button>
          </template>
          <span v-else class="text-[12px]" style="color: var(--muted)">
            暂无已启用渠道，请先在「渠道与 Key 池」启用。
          </span>
          <button
            type="button"
            class="btn btn-ghost btn-sm ml-auto"
            @click="emit('refreshProviders')"
          >
            <AppIcon name="refresh" :size="12" />
            刷新渠道
          </button>
        </div>
        <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-[1fr_1fr_110px]">
          <input
            v-model="includeDomainsText"
            class="field field-sm"
            placeholder="仅包含域名（逗号分隔）"
          />
          <input
            v-model="excludeDomainsText"
            class="field field-sm"
            placeholder="排除域名（逗号分隔）"
          />
          <input
            v-model.number="maxResults"
            type="number"
            min="1"
            max="50"
            class="field field-sm num"
          />
        </div>
      </div>
    </form>

    <div v-if="output" class="grid grid-cols-1 items-start gap-5 lg:grid-cols-12">
      <section class="flex flex-col gap-3 lg:col-span-8">
        <div class="flex flex-wrap items-center justify-between gap-2 px-0.5">
          <div class="flex flex-wrap items-center gap-2 text-[13px]" style="color: var(--muted)">
            <span class="num">
              共 <strong style="color: var(--ink)">{{ output.results.length }}</strong> 条结果
              <template v-if="output.deduplicatedCount > 0">
                （已去重 {{ output.deduplicatedCount }} 条）
              </template>
            </span>
            <StatusBadge
              v-if="output.ignoredFilters?.length"
              tone="warn"
              :label="`已放宽: ${output.ignoredFilters.join(', ')}`"
            />
            <StatusBadge
              v-if="output.unverifiedFreshnessCount"
              tone="warn"
              :label="`${output.unverifiedFreshnessCount} 条无发布日期`"
            />
          </div>
          <StatusBadge
            :tone="output.cacheHit ? 'info' : 'ok'"
            :label="output.cacheHit ? '命中缓存' : '实时上游'"
          />
        </div>

        <article
          v-for="(item, idx) in output.results"
          :key="item.url"
          class="panel flex flex-col gap-1.5 p-4 transition-colors hover:border-[var(--border-strong)]"
        >
          <div class="flex flex-wrap items-center justify-between gap-2">
            <span class="mono text-[11.5px]" style="color: var(--muted)">
              #{{ idx + 1 }} · {{ hostOf(item.url) }}
              <template v-if="item.publishedAt"> · {{ item.publishedAt.slice(0, 10) }}</template>
            </span>
            <div class="flex flex-wrap items-center gap-1.5">
              <span v-if="item.rrfScore" class="num text-[11.5px]" style="color: var(--muted)">
                RRF {{ item.rrfScore.toFixed(4) }}
              </span>
              <span v-for="p in item.providers" :key="p" class="cap-chip">{{ p }}</span>
            </div>
          </div>

          <a
            :href="item.url"
            target="_blank"
            rel="noopener noreferrer"
            class="text-[14.5px] font-semibold leading-snug hover:underline"
            style="color: var(--ink)"
          >
            {{ item.title }}
          </a>
          <div class="mono truncate text-[11.5px]" style="color: var(--accent)">{{ item.url }}</div>
          <p
            v-if="item.snippet"
            class="m-0 text-[13px] leading-relaxed"
            style="color: var(--ink-secondary)"
          >
            {{ item.snippet }}
          </p>
        </article>

        <div
          v-if="output.results.length === 0"
          class="panel p-9 text-center text-[13px]"
          style="color: var(--muted)"
        >
          当前查询未返回结果。
        </div>
      </section>

      <aside class="panel flex flex-col gap-3 p-4 lg:col-span-4">
        <div class="flex items-center justify-between">
          <h3 class="m-0 text-[14.5px] font-semibold">执行轨迹 (Trace)</h3>
          <span class="num text-[12.5px] font-semibold">{{ output.latencyMs }}ms</span>
        </div>

        <div class="text-[12px]" style="color: var(--muted)">
          使用渠道：{{ output.providersUsed.join(", ") || "无" }}
        </div>

        <div class="flex flex-col divide-y">
          <div
            v-for="(att, idx) in output.attempts"
            :key="att.provider + idx"
            class="flex flex-col gap-1.5 py-2.5 first:pt-1 last:pb-1"
          >
            <div class="flex items-center justify-between text-[12.5px]">
              <strong class="font-semibold">{{ att.provider }}</strong>
              <span class="num" style="color: var(--muted)">
                {{ att.status }} · {{ att.latencyMs }}ms · {{ att.resultCount }}条
              </span>
            </div>
            <div
              class="h-1.5 w-full overflow-hidden rounded-full"
              style="background: var(--surface-subtle)"
            >
              <div
                class="h-full rounded-full transition-all"
                :style="{
                  width: `${Math.max(8, Math.round((att.latencyMs / maxAttemptLatency) * 100))}%`,
                  backgroundColor:
                    att.status === 'success' || att.status === 'empty'
                      ? 'var(--accent)'
                      : 'var(--danger)'
                }"
              ></div>
            </div>
            <div v-if="att.errorCode" class="text-[11.5px]" style="color: var(--danger)">
              {{ att.errorCode }}: {{ att.errorMessage }}
            </div>
          </div>
        </div>
      </aside>
    </div>
  </div>
</template>
