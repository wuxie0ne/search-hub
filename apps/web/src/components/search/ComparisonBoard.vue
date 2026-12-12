<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { request } from "@/api";
import AppIcon from "@/components/AppIcon.vue";
import StatusBadge from "@/components/StatusBadge.vue";
import { toast } from "@/composables/useFeedback";
import {
  compareProviders,
  MAX_COMPARE_PROVIDERS,
  type ComparisonEntry
} from "@/lib/provider-comparison";
import { formatCount } from "@/lib/fetch-workbench";
import { hostOf, type ProviderSummary } from "@/lib/search";

const props = defineProps<{ providers: ProviderSummary[] }>();

const query = ref("");
const maxResults = ref(10);
const selected = ref<string[]>([]);
const running = ref(false);
const entries = ref<ComparisonEntry[]>([]);
const comparedAt = ref("");

watch(
  () => props.providers,
  (list) => {
    const available = new Set(list.map((provider) => provider.id));
    const kept = selected.value.filter((id) => available.has(id));
    const additions = list.map((provider) => provider.id).filter((id) => !kept.includes(id));
    selected.value = [...kept, ...additions].slice(0, MAX_COMPARE_PROVIDERS);
  },
  { immediate: true }
);

const maxLatency = computed(() => Math.max(1, ...entries.value.map((entry) => entry.latencyMs)));

function isFastest(entry: ComparisonEntry): boolean {
  const successful = entries.value.filter((item) => item.ok);
  if (successful.length < 2) return false;
  const best = Math.min(...successful.map((item) => item.latencyMs));
  return entry.ok && entry.latencyMs === best;
}

function toggleProvider(code: string) {
  if (selected.value.includes(code)) {
    selected.value = selected.value.filter((id) => id !== code);
    return;
  }
  if (selected.value.length >= MAX_COMPARE_PROVIDERS) {
    toast.info(`最多同时对比 ${MAX_COMPARE_PROVIDERS} 个渠道`);
    return;
  }
  selected.value = [...selected.value, code];
}

async function runComparison() {
  if (!query.value.trim()) return;
  if (selected.value.length === 0) {
    toast.error("请至少选择一个渠道");
    return;
  }
  running.value = true;
  try {
    const chosen = props.providers.filter((provider) => selected.value.includes(provider.id));
    entries.value = await compareProviders({
      query: query.value,
      providers: chosen,
      maxResults: maxResults.value,
      requestImpl: request
    });
    comparedAt.value = new Date().toLocaleTimeString();
    const okCount = entries.value.filter((entry) => entry.ok).length;
    toast.success(`对比完成：${okCount}/${entries.value.length} 个渠道返回成功`);
  } catch (error) {
    toast.error(error instanceof Error ? error.message : "对比失败");
  } finally {
    running.value = false;
  }
}
</script>

<template>
  <div class="flex flex-col gap-5">
    <form class="panel flex flex-col gap-3 p-4" @submit.prevent="runComparison">
      <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-[1fr_120px_auto]">
        <input
          v-model="query"
          class="field"
          placeholder="输入同一个查询，比较各渠道的首条结果、耗时与 Token 成本..."
          required
        />
        <input
          v-model.number="maxResults"
          type="number"
          min="1"
          max="50"
          class="field num"
          title="每个渠道请求的结果数"
        />
        <button type="submit" class="btn btn-primary btn-lg" :disabled="running">
          <AppIcon name="sliders" :size="15" />
          {{ running ? "对比中..." : "开始对比" }}
        </button>
      </div>

      <div class="flex flex-wrap items-center gap-1.5 border-t pt-2.5">
        <span class="mr-1 text-[12px]" style="color: var(--muted)">
          对比渠道（最多 {{ MAX_COMPARE_PROVIDERS }} 个）:
        </span>
        <span v-if="providers.length === 0" class="text-[12px]" style="color: var(--muted)">
          暂无已启用渠道，请先在「渠道与 Key 池」启用。
        </span>
        <button
          v-for="provider in providers"
          :key="provider.id"
          type="button"
          class="cursor-pointer rounded-md border px-2 py-0.5 text-[11.5px] font-medium transition-colors"
          :style="{
            backgroundColor: selected.includes(provider.id)
              ? 'var(--accent-soft)'
              : 'var(--surface-subtle)',
            borderColor: selected.includes(provider.id) ? 'var(--accent)' : 'var(--border)',
            color: selected.includes(provider.id) ? 'var(--accent)' : 'var(--ink-secondary)'
          }"
          @click="toggleProvider(provider.id)"
        >
          {{ provider.id }}
        </button>
        <span class="ml-auto text-[11.5px]" style="color: var(--muted)">
          已选 {{ selected.length }} / {{ MAX_COMPARE_PROVIDERS }}
          <template v-if="comparedAt"> · {{ comparedAt }}</template>
        </span>
      </div>
    </form>

    <div
      v-if="entries.length === 0"
      class="panel px-4 py-10 text-center text-[13px]"
      style="color: var(--muted)"
    >
      选择 2–{{ MAX_COMPARE_PROVIDERS }} 个渠道并行调用单渠道搜索，比较耗时、独立域名数与 Token
      成本。
    </div>

    <div v-else class="grid grid-cols-1 items-start gap-4 md:grid-cols-2 xl:grid-cols-4">
      <section
        v-for="entry in entries"
        :key="entry.provider"
        class="panel flex flex-col gap-2.5 p-4"
        :style="
          isFastest(entry)
            ? { borderColor: 'var(--accent)', boxShadow: '0 0 0 1px var(--accent-soft)' }
            : undefined
        "
      >
        <div class="flex items-center justify-between gap-2">
          <strong class="text-[14px] font-semibold">{{ entry.label }}</strong>
          <StatusBadge v-if="isFastest(entry)" tone="ok" label="最快" />
          <StatusBadge
            v-else
            :tone="entry.ok ? 'info' : 'danger'"
            :label="entry.ok ? (entry.cacheHit ? '缓存' : '完成') : '失败'"
          />
        </div>

        <div class="flex items-baseline gap-1">
          <span class="num text-[24px] font-semibold leading-none">{{ entry.latencyMs }}</span>
          <span class="text-[11.5px]" style="color: var(--muted)">ms</span>
          <span
            v-if="entry.serverLatencyMs !== null"
            class="num ml-auto text-[11px]"
            style="color: var(--muted)"
          >
            服务端 {{ entry.serverLatencyMs }}ms
          </span>
        </div>

        <div
          class="h-1.5 w-full overflow-hidden rounded-full"
          style="background: var(--surface-subtle)"
        >
          <div
            class="h-full rounded-full transition-all"
            :style="{
              width: `${Math.max(4, Math.round((entry.latencyMs / maxLatency) * 100))}%`,
              backgroundColor: entry.ok ? 'var(--accent)' : 'var(--danger)'
            }"
          ></div>
        </div>

        <div class="grid grid-cols-3 gap-1.5">
          <div class="rounded-md border px-2 py-1.5" style="background: var(--surface-subtle)">
            <div class="text-[10px] uppercase" style="color: var(--muted)">结果</div>
            <div class="num text-[12.5px] font-semibold">{{ entry.resultCount }}</div>
          </div>
          <div class="rounded-md border px-2 py-1.5" style="background: var(--surface-subtle)">
            <div class="text-[10px] uppercase" style="color: var(--muted)">独立域名</div>
            <div class="num text-[12.5px] font-semibold">{{ entry.distinctDomains }}</div>
          </div>
          <div class="rounded-md border px-2 py-1.5" style="background: var(--surface-subtle)">
            <div class="text-[10px] uppercase" style="color: var(--muted)">Tokens</div>
            <div class="num text-[12.5px] font-semibold">
              ~{{ formatCount(entry.estimatedTokens) }}
            </div>
          </div>
        </div>

        <div
          v-if="!entry.ok"
          class="rounded-lg border px-3 py-2 text-[12px] leading-relaxed"
          style="
            background: var(--danger-bg);
            border-color: var(--danger);
            color: var(--danger-ink);
          "
        >
          {{ entry.errorMessage }}
        </div>

        <div v-else class="flex flex-col divide-y">
          <a
            v-for="(item, idx) in entry.results.slice(0, 5)"
            :key="item.url + idx"
            :href="item.url"
            target="_blank"
            rel="noopener noreferrer"
            class="flex flex-col gap-0.5 py-1.5 first:pt-0 last:pb-0"
          >
            <span class="flex items-center gap-1.5 text-[11px]" style="color: var(--muted)">
              <span class="mono">#{{ idx + 1 }}</span>
              <span class="mono truncate">{{ hostOf(item.url) }}</span>
            </span>
            <span class="truncate text-[12.5px] font-medium" style="color: var(--ink)">
              {{ item.title }}
            </span>
            <span class="line-clamp-2 text-[11.5px] leading-snug" style="color: var(--muted)">
              {{ item.snippet }}
            </span>
          </a>
          <div
            v-if="entry.results.length === 0"
            class="py-2 text-center text-[12px]"
            style="color: var(--muted)"
          >
            该渠道未返回结果。
          </div>
          <div
            v-if="entry.results.length > 5"
            class="pt-1.5 text-[11px]"
            style="color: var(--muted)"
          >
            其余 {{ entry.results.length - 5 }} 条已省略
          </div>
        </div>
      </section>
    </div>
  </div>
</template>
