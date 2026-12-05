<script setup lang="ts">
import { useFeedbackState } from "@/composables/useFeedback";
import AppIcon from "@/components/AppIcon.vue";

const { toasts } = useFeedbackState();
</script>

<template>
  <Teleport to="body">
    <div class="fixed top-4 right-4 z-[100] flex flex-col gap-2 pointer-events-none max-w-sm">
      <div
        v-for="item in toasts"
        :key="item.id"
        class="pointer-events-auto flex items-center gap-2.5 rounded-xl border px-3.5 py-2.5 text-[13px] font-medium shadow-lg backdrop-blur-md"
        :style="{
          backgroundColor: 'var(--surface)',
          borderColor:
            item.tone === 'error'
              ? 'var(--danger)'
              : item.tone === 'success'
                ? 'var(--accent)'
                : 'var(--border-strong)',
          color: 'var(--ink)'
        }"
      >
        <span
          class="h-2 w-2 rounded-full shrink-0"
          :style="{
            backgroundColor:
              item.tone === 'error'
                ? 'var(--danger)'
                : item.tone === 'success'
                  ? 'var(--ok)'
                  : 'var(--info)'
          }"
        ></span>
        <span class="leading-snug">{{ item.message }}</span>
        <AppIcon
          v-if="item.tone === 'success'"
          name="check"
          :size="14"
          style="color: var(--ok); margin-left: auto"
        />
      </div>
    </div>
  </Teleport>
</template>
