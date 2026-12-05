<script setup lang="ts">
import { onMounted, onUnmounted } from "vue";
import { useFeedbackState } from "@/composables/useFeedback";

const { confirmState, resolveConfirm } = useFeedbackState();

function onKeydown(e: KeyboardEvent) {
  if (confirmState.value.open && e.key === "Escape") {
    resolveConfirm(false);
  }
}

onMounted(() => window.addEventListener("keydown", onKeydown));
onUnmounted(() => window.removeEventListener("keydown", onKeydown));
</script>

<template>
  <Teleport to="body">
    <div
      v-if="confirmState.open"
      class="fixed inset-0 z-[95] flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
      @click.self="resolveConfirm(false)"
    >
      <div
        class="panel w-full max-w-md p-5"
        :style="{ boxShadow: 'var(--shadow-lg)' }"
        role="dialog"
        aria-modal="true"
      >
        <h3 class="m-0 text-[15px] font-semibold">{{ confirmState.title }}</h3>
        <p class="mt-2 mb-5 text-[13.5px] leading-relaxed" style="color: var(--ink-secondary)">
          {{ confirmState.message }}
        </p>
        <div class="flex justify-end gap-2">
          <button type="button" class="btn" @click="resolveConfirm(false)">取消</button>
          <button
            type="button"
            class="btn"
            :style="{ backgroundColor: 'var(--danger)', color: '#fff', borderColor: 'transparent' }"
            @click="resolveConfirm(true)"
          >
            {{ confirmState.confirmLabel }}
          </button>
        </div>
      </div>
    </div>
  </Teleport>
</template>
