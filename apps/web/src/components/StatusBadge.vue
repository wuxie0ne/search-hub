<script setup lang="ts">
import { computed } from "vue";

const props = defineProps<{
  tone: "ok" | "warn" | "danger" | "info" | "muted";
  label: string;
}>();

const palette = computed(() => {
  switch (props.tone) {
    case "ok":
      return { bg: "var(--ok-bg)", color: "#047857", dot: "var(--ok)" };
    case "warn":
      return { bg: "var(--warn-bg)", color: "#b45309", dot: "var(--warn)" };
    case "danger":
      return { bg: "var(--danger-bg)", color: "#b91c1c", dot: "var(--danger)" };
    case "info":
      return { bg: "var(--info-bg)", color: "#4338ca", dot: "var(--info)" };
    default:
      return { bg: "var(--bg-subtle)", color: "var(--ink-secondary)", dot: "#94a3b8" };
  }
});
</script>

<template>
  <span
    class="status-badge"
    :style="{ backgroundColor: palette.bg, color: palette.color }"
  >
    <span class="status-badge-dot" :style="{ backgroundColor: palette.dot }"></span>
    <span>{{ label }}</span>
  </span>
</template>

<style scoped>
.status-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 9px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 500;
  white-space: nowrap;
}
.status-badge-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
}
</style>
