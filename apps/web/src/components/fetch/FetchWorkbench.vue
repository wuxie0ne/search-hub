<script setup lang="ts">
import { computed, ref } from "vue";
import { request } from "@/api";
import AppIcon from "@/components/AppIcon.vue";
import FetchResultPanel from "@/components/fetch/FetchResultPanel.vue";
import { toast } from "@/composables/useFeedback";
import {
  buildFetchPayload,
  clampPageSize,
  createFetchForm,
  extractLabel,
  FETCH_EXTRACTS,
  isFetchExtract,
  normalizePagesInput,
  type FetchForm,
  type FetchResponse
} from "@/lib/fetch-workbench";

const EXAMPLES = [
  "https://developer.mozilla.org/en-US/docs/Web/API/Fetch_API",
  "https://github.com/vercel/next.js",
  "https://en.wikipedia.org/wiki/Retrieval-augmented_generation"
];

const form = ref<FetchForm>(createFetchForm());
const result = ref<FetchResponse | null>(null);
const activePageSize = ref(form.value.maxCharacters);
const activeFind = ref("");
const loading = ref(false);
const errorMessage = ref("");
const showAdvanced = ref(false);

const extractChoice = computed({
  get: () => form.value.extract,
  set: (value: string) => {
    form.value = { ...form.value, extract: isFetchExtract(value) ? value : "" };
  }
});

const pagesError = computed(
  () => form.value.pages.trim() !== "" && normalizePagesInput(form.value.pages) === null
);
const pagesHint = computed(() =>
  form.value.pages.trim() === ""
    ? "留空则按偏移量读取"
    : pagesError.value
      ? "请填写连续页码，最多 20 页"
      : "偏移量相对于所选页码范围"
);

function useExample(url: string) {
  form.value = { ...form.value, url, offset: 0, pages: "" };
}

async function fetchPage(overrides: Partial<FetchForm> = {}) {
  const next: FetchForm = { ...form.value, ...overrides };
  if (!next.url.trim()) {
    toast.error("请输入要读取的 URL");
    return;
  }
  if (next.pages.trim() && normalizePagesInput(next.pages) === null) {
    toast.error("页码范围格式应为 1-3 或 2");
    return;
  }

  form.value = next;
  loading.value = true;
  errorMessage.value = "";
  try {
    const response = await request<FetchResponse>("/api/admin/v1/fetch/playground", {
      method: "POST",
      body: JSON.stringify(buildFetchPayload(next))
    });
    result.value = response;
    activePageSize.value = clampPageSize(next.maxCharacters);
    activeFind.value = next.find.trim();
    if (next.refresh) form.value = { ...form.value, refresh: false };
    if (next.headingsOnly) {
      toast.info(`已获取 ${response.headings?.length ?? 0} 个标题`);
    }
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : "读取失败";
    toast.error(errorMessage.value);
  } finally {
    loading.value = false;
  }
}

function navigateTo(offset: number, openText = false) {
  void fetchPage({
    offset: Math.max(0, Math.floor(offset)),
    ...(openText ? { find: "" } : {}),
    headingsOnly: false,
    refresh: false
  });
}

function reset() {
  form.value = createFetchForm();
  result.value = null;
  errorMessage.value = "";
  activeFind.value = "";
  showAdvanced.value = false;
}
</script>

<template>
  <div class="flex flex-col gap-5">
    <form class="panel flex flex-col gap-3 p-4" @submit.prevent="fetchPage()">
      <div class="flex flex-col gap-2.5 sm:flex-row">
        <div class="relative flex-1">
          <AppIcon
            name="external"
            :size="14"
            class="absolute top-1/2 left-3 -translate-y-1/2"
            style="color: var(--muted)"
          />
          <input
            v-model="form.url"
            class="field mono pl-8"
            placeholder="https://example.com/docs/page —— 读取公开 HTML / Markdown / 文本"
            required
          />
        </div>
        <div class="flex items-center gap-2">
          <button type="submit" class="btn btn-primary btn-lg" :disabled="loading || pagesError">
            <AppIcon name="eye" :size="15" />
            {{ loading ? "读取中..." : "读取页面" }}
          </button>
          <button type="button" class="btn btn-ghost btn-lg" :disabled="loading" @click="reset">
            重置
          </button>
        </div>
      </div>

      <div class="grid grid-cols-1 gap-2.5 sm:grid-cols-2 xl:grid-cols-4">
        <div>
          <label class="mb-1 block text-[11.5px] font-medium" style="color: var(--ink-secondary)">
            每页字符 (maxCharacters)
          </label>
          <input
            v-model.number="form.maxCharacters"
            type="number"
            min="200"
            max="100000"
            step="500"
            class="field field-sm num"
          />
        </div>
        <div>
          <label class="mb-1 block text-[11.5px] font-medium" style="color: var(--ink-secondary)">
            页码范围 (pages)
          </label>
          <input
            v-model="form.pages"
            class="field field-sm mono"
            placeholder="如 1-3"
            :aria-invalid="pagesError"
            :style="pagesError ? { borderColor: 'var(--danger)' } : undefined"
          />
          <div
            class="mt-0.5 text-[10.5px]"
            :style="{ color: pagesError ? 'var(--danger)' : 'var(--muted)' }"
          >
            {{ pagesHint }}
          </div>
        </div>
        <div>
          <label class="mb-1 block text-[11.5px] font-medium" style="color: var(--ink-secondary)">
            起始偏移 (offset)
          </label>
          <input
            v-model.number="form.offset"
            type="number"
            min="0"
            step="500"
            class="field field-sm num"
          />
        </div>
        <div>
          <label class="mb-1 block text-[11.5px] font-medium" style="color: var(--ink-secondary)">
            关键词定位 (find)
          </label>
          <input
            v-model="form.find"
            class="field field-sm"
            placeholder="在正文中查找并返回命中片段"
          />
        </div>
      </div>

      <div
        v-if="showAdvanced"
        class="grid grid-cols-1 gap-2.5 border-t pt-2.5 sm:grid-cols-2 xl:grid-cols-4"
      >
        <div>
          <label class="mb-1 block text-[11.5px] font-medium" style="color: var(--ink-secondary)">
            章节标题
          </label>
          <input
            v-model="form.section"
            maxlength="300"
            class="field field-sm"
            placeholder="仅保留匹配的章节，如 Installation"
          />
        </div>
        <div>
          <label class="mb-1 block text-[11.5px] font-medium" style="color: var(--ink-secondary)">
            查找相关段落
          </label>
          <input
            v-model="form.query"
            maxlength="300"
            class="field field-sm"
            placeholder="如 rate limiting、迁移指南"
          />
          <div class="mt-0.5 text-[10.5px]" style="color: var(--muted)">
            填写问题可提取相关段落。若同时填写查找词，将优先返回字面匹配。
          </div>
        </div>
        <div>
          <label class="mb-1 block text-[11.5px] font-medium" style="color: var(--ink-secondary)">
            提取内容
          </label>
          <select v-model="extractChoice" class="field field-sm">
            <option value="">不提取，返回正文</option>
            <option v-for="extract in FETCH_EXTRACTS" :key="extract" :value="extract">
              {{ extractLabel(extract) }} ({{ extract }})
            </option>
          </select>
        </div>
        <div>
          <label
            class="mb-1 flex cursor-pointer items-center gap-1.5 text-[11.5px] font-medium"
            style="color: var(--ink-secondary)"
          >
            <input v-model="form.discover" type="checkbox" class="accent-[var(--accent)]" />
            文档发现
          </label>
          <input
            v-model="form.discoveryQuery"
            maxlength="300"
            class="field field-sm"
            :disabled="!form.discover"
            placeholder="输入主题或版本号（可选）"
          />
        </div>
        <div class="flex items-end text-[10.5px]" style="color: var(--muted)">
          文档发现会列出本站索引中的链接。要读正文，请关闭文档发现并粘贴目标链接。主题聚焦与关键词定位可同时使用。
        </div>
      </div>

      <div class="flex flex-wrap items-center justify-between gap-2 border-t pt-2.5">
        <div class="flex flex-wrap items-center gap-4">
          <label
            class="inline-flex cursor-pointer items-center gap-1.5 text-[12px]"
            style="color: var(--ink-secondary)"
          >
            <input v-model="form.headingsOnly" type="checkbox" class="accent-[var(--accent)]" />
            仅标题大纲 (headingsOnly)
          </label>
          <label
            class="inline-flex cursor-pointer items-center gap-1.5 text-[12px]"
            style="color: var(--ink-secondary)"
          >
            <input v-model="form.refresh" type="checkbox" class="accent-[var(--accent)]" />
            绕过缓存 (refresh)
          </label>
          <button
            type="button"
            class="inline-flex cursor-pointer items-center gap-1.5 text-[12px]"
            style="color: var(--ink-secondary)"
            :aria-expanded="showAdvanced"
            @click="showAdvanced = !showAdvanced"
          >
            <AppIcon name="sliders" :size="13" />
            高级选项
            <span class="text-[11px]" style="color: var(--muted)">
              {{ showAdvanced ? "收起" : "展开" }}
            </span>
          </button>
        </div>
        <div class="flex flex-wrap items-center gap-1.5">
          <span class="text-[11px] mr-1" style="color: var(--muted)">示例:</span>
          <button
            v-for="example in EXAMPLES"
            :key="example"
            type="button"
            class="cap-chip cursor-pointer hover:border-[var(--border-strong)]"
            :title="example"
            @click="useExample(example)"
          >
            {{ example.replace(/^https?:\/\/(www\.)?/, "").split("/")[0] }}
          </button>
        </div>
      </div>
    </form>

    <FetchResultPanel
      :result="result"
      :page-size="activePageSize"
      :headings-only="form.headingsOnly"
      :find="activeFind"
      :loading="loading"
      :error-message="errorMessage"
      @navigate="navigateTo"
      @refresh="fetchPage({ refresh: true })"
    />
  </div>
</template>
