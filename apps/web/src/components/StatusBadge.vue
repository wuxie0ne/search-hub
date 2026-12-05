<script setup lang="ts">
import { computed } from "vue";

const props = defineProps<{
  tone: "ok" | "warn" | "danger" | "info" | "muted";
  label: string;
}>();

const palette = computed(() => {
  switch (props.tone) {
    case "ok":
      return { bg: "var(--ok-bg)", color: "var(--ok-ink)", dot: "var(--ok)" };
    case "warn":
      return { bg: "var(--warn-bg)", color: "var(--warn-ink)", dot: "var(--warn)" };
    case "danger":
      return { bg: "var(--danger-bg)", color: "var(--danger-ink)", dot: "var(--danger)" };
    case "info":
      return { bg: "var(--info-bg)", color: "var(--info-ink)", dot: "var(--info)" };
    default:
      return { bg: "var(--surface-subtle)", color: "var(--muted)", dot: "var(--muted)" };
  }
});
</script>

<template>
  <span
    class="inline-flex items-center gap-1.5 rounded-full px-2.5 py-0.5 text-[11.5px] font-medium whitespace-nowrap"
    :style="{ backgroundColor: palette.bg, color: palette.color }"
  >
    <span class="h-1.5 w-1.5 rounded-full" :style="{ backgroundColor: palette.dot }"></span>
    <span>{{ label }}</span>
  </span>
</template>
