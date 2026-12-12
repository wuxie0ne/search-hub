<script setup lang="ts">
import { computed } from "vue";
import AppIcon from "@/components/AppIcon.vue";
import StatusBadge from "@/components/StatusBadge.vue";
import { copyText } from "@/clipboard";
import { toast } from "@/composables/useFeedback";
import {
  clampPageSize,
  estimateTokens,
  formatCount,
  kindLabel,
  qualityNoteTone,
  sanitizePreviewText,
  summarizeFetch,
  type FetchResponse
} from "@/lib/fetch-workbench";

const props = defineProps<{
  result: FetchResponse | null;
  pageSize: number;
  headingsOnly: boolean;
  find: string;
  loading: boolean;
  errorMessage: string;
}>();

const emit = defineEmits<{ navigate: [offset: number, openText?: boolean]; refresh: [] }>();

const pageSizeValue = computed(() => clampPageSize(props.pageSize));
const summary = computed(() =>
  props.result ? summarizeFetch(props.result, pageSizeValue.value) : null
);
const previewText = computed(() => (props.result ? sanitizePreviewText(props.result.content) : ""));
const headings = computed(() => props.result?.headings ?? []);
const matches = computed(() => props.result?.matches ?? []);
const qualityNotes = computed(() => props.result?.qualityNotes ?? []);
const previewTokens = computed(() => estimateTokens(previewText.value));

const stats = computed(() => {
  const res = props.result;
  if (!res) return [];
  const info = summarizeFetch(res, pageSizeValue.value);
  return [
    ...(res.pagesRead?.length
      ? [{ label: "已读页码", value: res.pagesRead.join(", ") + " / " + res.pageCount }]
      : []),
    { label: "类型", value: kindLabel(res.kind) },
    { label: "Content-Type", value: res.contentType ?? "未声明" },
    { label: "总字符", value: formatCount(info.totalLength) },
    {
      label: "当前窗口",
      value: `${formatCount(info.windowStart)}–${formatCount(info.windowEnd)}`
    },
    { label: "预览 Tokens", value: `~${formatCount(previewTokens.value)}` },
    { label: "抓取时间", value: formatTimestamp(res.fetchedAt) },
    { label: "服务端耗时", value: res.latencyMs === undefined ? "—" : `${res.latencyMs}ms` }
  ];
});

function formatTimestamp(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString();
}

function goPrevious() {
  if (!props.result) return;
  emit("navigate", Math.max(0, props.result.offset - pageSizeValue.value));
}

function goNext() {
  const next = props.result?.nextOffset;
  if (next === null || next === undefined) return;
  emit("navigate", next);
}

async function copyPreview() {
  if (!previewText.value) return;
  try {
    await copyText(previewText.value);
    toast.success("已复制当前窗口正文");
  } catch {
    toast.error("复制失败");
  }
}
</script>

<template>
  <div class="flex flex-col gap-4">
    <div
      v-if="errorMessage"
      class="rounded-xl border px-4 py-3 text-[12.5px] leading-relaxed"
      style="background: var(--danger-bg); border-color: var(--danger); color: var(--danger-ink)"
    >
      <strong>读取失败：</strong>{{ errorMessage }}
    </div>

    <template v-if="result && summary">
      <section class="panel flex flex-col gap-3 p-4">
        <div class="flex flex-wrap items-start justify-between gap-3">
          <div class="flex min-w-0 flex-col gap-1">
            <div class="flex flex-wrap items-center gap-2">
              <h3 class="m-0 text-[15px] font-semibold leading-snug">
                {{ result.title || "未命名页面" }}
              </h3>
              <StatusBadge
                :tone="result.cacheHit ? 'info' : 'ok'"
                :label="result.cacheHit ? '缓存命中' : '实时抓取'"
              />
              <StatusBadge tone="muted" :label="kindLabel(result.kind)" />
              <StatusBadge
                :tone="summary.truncated ? 'warn' : 'ok'"
                :label="summary.truncated ? '内容未读完' : '已读完'"
              />
              <StatusBadge
                v-if="headings.length"
                tone="info"
                :label="`${headings.length} 个标题`"
              />
              <StatusBadge v-if="matches.length" tone="warn" :label="`命中 ${matches.length} 处`" />
            </div>
            <a
              :href="result.url"
              target="_blank"
              rel="noopener noreferrer"
              class="mono truncate text-[11.5px] hover:underline"
              style="color: var(--accent)"
            >
              {{ result.url }}
            </a>
            <div v-if="result.publishedAt" class="text-[11.5px]" style="color: var(--muted)">
              发布于 {{ result.publishedAt }}
            </div>
          </div>

          <div class="flex shrink-0 items-center gap-1.5">
            <button type="button" class="btn btn-sm" :disabled="loading" @click="emit('refresh')">
              <AppIcon name="refresh" :size="13" />
              强制刷新
            </button>
            <button
              type="button"
              class="btn btn-sm"
              :disabled="!previewText || loading"
              @click="copyPreview"
            >
              <AppIcon name="copy" :size="13" />
              复制正文
            </button>
          </div>
        </div>

        <div class="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-7">
          <div
            v-for="stat in stats"
            :key="stat.label"
            class="rounded-lg border px-2.5 py-2"
            style="background: var(--surface-subtle)"
          >
            <div class="text-[10.5px] uppercase tracking-wide" style="color: var(--muted)">
              {{ stat.label }}
            </div>
            <div class="num mt-0.5 truncate text-[12.5px] font-semibold" :title="stat.value">
              {{ stat.value }}
            </div>
          </div>
        </div>
      </section>

      <section v-if="qualityNotes.length" class="panel flex flex-col gap-2 p-4">
        <div class="flex items-center justify-between">
          <h3 class="m-0 text-[14px] font-semibold">提取诊断</h3>
          <span class="text-[11.5px]" style="color: var(--muted)">
            来自 Readability / 上游响应
          </span>
        </div>
        <div
          v-for="note in qualityNotes"
          :key="note.code + note.message"
          class="flex items-start gap-2 rounded-lg border px-3 py-2 text-[12.5px] leading-relaxed"
          :style="{
            backgroundColor:
              qualityNoteTone(note.code) === 'warn' ? 'var(--warn-bg)' : 'var(--info-bg)',
            borderColor: qualityNoteTone(note.code) === 'warn' ? 'var(--warn)' : 'var(--info)'
          }"
        >
          <span class="cap-chip shrink-0">{{ note.code }}</span>
          <span style="color: var(--ink)">{{ note.message }}</span>
        </div>
      </section>

      <div class="grid grid-cols-1 items-start gap-4 lg:grid-cols-12">
        <section v-if="matches.length" class="panel flex flex-col gap-2 p-4 lg:col-span-4">
          <div class="flex items-center justify-between">
            <h3 class="m-0 text-[14px] font-semibold">关键词命中</h3>
            <span class="mono text-[11.5px]" style="color: var(--muted)">{{ find }}</span>
          </div>
          <button
            v-for="match in matches"
            :key="match.offset"
            type="button"
            class="flex w-full cursor-pointer flex-col gap-1 rounded-lg border px-3 py-2 text-left transition-colors hover:border-[var(--border-strong)]"
            style="background: var(--surface-subtle)"
            @click="emit('navigate', match.offset, true)"
          >
            <span class="flex items-center justify-between gap-2 text-[11px]">
              <span class="mono" style="color: var(--accent)"
                >offset {{ formatCount(match.offset) }}</span
              >
              <span v-if="match.heading" class="truncate" style="color: var(--muted)">
                {{ match.heading }}
              </span>
            </span>
            <span
              class="line-clamp-3 text-[12.5px] leading-relaxed"
              style="color: var(--ink-secondary)"
            >
              {{ match.content }}
            </span>
          </button>
        </section>

        <section
          v-if="headings.length"
          class="panel flex flex-col gap-1.5 p-4"
          :class="matches.length ? 'lg:col-span-8' : 'lg:col-span-12'"
        >
          <div class="flex items-center justify-between">
            <h3 class="m-0 text-[14px] font-semibold">标题大纲</h3>
            <span class="text-[11.5px]" style="color: var(--muted)">
              点击标题跳转到对应章节
              <template v-if="result.headingsTruncated">（已截断）</template>
            </span>
          </div>
          <div class="max-h-[320px] overflow-y-auto pr-1">
            <button
              v-for="(heading, idx) in headings"
              :key="heading.offset + '-' + idx"
              type="button"
              class="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors hover:bg-[var(--surface-subtle)]"
              :style="{ paddingLeft: `${8 + Math.min(5, Math.max(0, heading.level - 1)) * 14}px` }"
              @click="emit('navigate', heading.offset)"
            >
              <span class="cap-chip shrink-0">H{{ heading.level }}</span>
              <span class="flex-1 truncate text-[12.5px]" style="color: var(--ink)">
                {{ heading.text || "(空标题)" }}
              </span>
              <span class="mono shrink-0 text-[11px]" style="color: var(--muted)">
                {{ formatCount(heading.offset) }}
              </span>
            </button>
          </div>
        </section>
      </div>

      <section class="panel flex flex-col gap-2 p-4">
        <div class="flex flex-wrap items-center justify-between gap-2">
          <h3 class="m-0 text-[14px] font-semibold">安全预览</h3>
          <span class="text-[11.5px]" style="color: var(--muted)">
            纯文本渲染，不执行脚本或 HTML · 约 {{ formatCount(previewTokens) }} Tokens
          </span>
        </div>
        <pre
          v-if="previewText"
          class="code-box max-h-[520px] overflow-y-auto"
          style="white-space: pre-wrap; word-break: break-word"
          >{{ previewText }}</pre>
        <div
          v-else
          class="rounded-lg border px-4 py-6 text-center text-[12.5px]"
          style="color: var(--muted); background: var(--surface-subtle)"
        >
          {{
            headingsOnly
              ? "标题大纲模式不返回正文，可点击上方标题或关闭大纲模式读取章节。"
              : "当前窗口没有可预览的正文。"
          }}
        </div>
      </section>

      <section
        v-if="!headingsOnly && (summary.pageCount > 1 || summary.hasNext || summary.hasPrevious)"
        class="panel flex flex-wrap items-center justify-between gap-2 p-3.5"
      >
        <div class="num text-[12px]" style="color: var(--muted)">
          第 <strong style="color: var(--ink)">{{ summary.pageIndex + 1 }}</strong> /
          {{ summary.pageCount }} 页 · 字符 {{ formatCount(summary.windowStart) }}–{{
            formatCount(summary.windowEnd)
          }}
          / {{ formatCount(summary.totalLength) }}
        </div>
        <div class="flex items-center gap-2">
          <button
            type="button"
            class="btn btn-sm"
            :disabled="loading || !summary.hasPrevious"
            @click="goPrevious"
          >
            上一页
          </button>
          <button
            type="button"
            class="btn btn-sm"
            :disabled="loading || !summary.hasNext || result.nextOffset === null"
            @click="goNext"
          >
            下一页
          </button>
        </div>
      </section>
    </template>

    <div
      v-else-if="!loading"
      class="panel px-4 py-10 text-center text-[13px]"
      style="color: var(--muted)"
    >
      输入 URL 后读取页面，查看诊断、目录、命中与安全预览。
    </div>
  </div>
</template>
