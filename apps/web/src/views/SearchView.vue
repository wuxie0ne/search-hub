<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { request } from "@/api";
import AppIcon from "@/components/AppIcon.vue";
import FetchWorkbench from "@/components/fetch/FetchWorkbench.vue";
import ComparisonBoard from "@/components/search/ComparisonBoard.vue";
import SearchPlayground from "@/components/search/SearchPlayground.vue";
import { toast } from "@/composables/useFeedback";
import type { AdminProviderRow, ProviderSummary } from "@/lib/search";

const tabs = [
  { key: "search", label: "搜索测试", icon: "search" },
  { key: "fetch", label: "网页读取", icon: "eye" },
  { key: "compare", label: "渠道对比", icon: "sliders" }
] as const;

type TabKey = (typeof tabs)[number]["key"];

const activeTab = ref<TabKey>("search");
const providers = ref<ProviderSummary[]>([]);
const loadingProviders = ref(false);

const enabledProviders = computed(() => providers.value.filter((provider) => provider.enabled));

async function loadProviders() {
  loadingProviders.value = true;
  try {
    const res = await request<{ providers: AdminProviderRow[] }>("/api/admin/v1/providers");
    providers.value = res.providers.map((provider) => ({
      id: provider.id,
      name: provider.name,
      enabled: provider.enabled,
      credentialMode: provider.credentialMode,
      capabilities: provider.capabilities ?? []
    }));
  } catch (error) {
    toast.error(error instanceof Error ? error.message : "加载渠道失败");
  } finally {
    loadingProviders.value = false;
  }
}

onMounted(loadProviders);
</script>

<template>
  <div class="flex flex-col gap-5">
    <div class="flex flex-wrap items-center justify-between gap-2">
      <div
        class="flex flex-wrap items-center gap-1 rounded-xl border p-1"
        style="background: var(--surface)"
      >
        <button
          v-for="tab in tabs"
          :key="tab.key"
          type="button"
          class="inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12.5px] font-medium transition-colors"
          :style="{
            backgroundColor: activeTab === tab.key ? 'var(--accent-soft)' : 'transparent',
            color: activeTab === tab.key ? 'var(--accent)' : 'var(--ink-secondary)'
          }"
          @click="activeTab = tab.key"
        >
          <AppIcon :name="tab.icon" :size="14" />
          {{ tab.label }}
        </button>
      </div>

      <div class="flex items-center gap-2 text-[12px]" style="color: var(--muted)">
        <span>
          已启用 <strong style="color: var(--ink)">{{ enabledProviders.length }}</strong> /
          {{ providers.length }} 个渠道
        </span>
        <button
          type="button"
          class="btn btn-ghost btn-sm"
          :disabled="loadingProviders"
          title="刷新渠道列表"
          @click="loadProviders"
        >
          <AppIcon name="refresh" :size="13" />
        </button>
      </div>
    </div>

    <SearchPlayground
      v-show="activeTab === 'search'"
      :providers="enabledProviders"
      :providers-loading="loadingProviders"
      @refresh-providers="loadProviders"
    />

    <FetchWorkbench v-show="activeTab === 'fetch'" />

    <ComparisonBoard v-show="activeTab === 'compare'" :providers="enabledProviders" />
  </div>
</template>
