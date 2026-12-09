<script setup lang="ts">
import { onMounted, onUnmounted } from "vue";
import AppIcon from "@/components/AppIcon.vue";

const props = withDefaults(
  defineProps<{
    open: boolean;
    title: string;
    width?: string;
  }>(),
  { width: "620px" }
);

const emit = defineEmits<{ close: [] }>();

function onKeydown(e: KeyboardEvent) {
  if (props.open && e.key === "Escape") emit("close");
}

onMounted(() => window.addEventListener("keydown", onKeydown));
onUnmounted(() => window.removeEventListener("keydown", onKeydown));
</script>

<template>
  <Teleport to="body">
    <div
      v-if="open"
      class="fixed inset-0 z-[80] flex justify-end bg-black/55 backdrop-blur-[2px]"
      @click.self="emit('close')"
    >
      <aside
        class="flex h-full w-full flex-col border-l"
        :style="{
          maxWidth: width,
          backgroundColor: 'var(--surface)',
          boxShadow: 'var(--shadow-lg)'
        }"
        role="dialog"
        aria-modal="true"
      >
        <header class="flex items-center justify-between border-b px-5 py-3.5 shrink-0">
          <h3 class="m-0 text-[15px] font-semibold">{{ title }}</h3>
          <button
            type="button"
            class="btn btn-ghost btn-sm p-1.5"
            aria-label="关闭"
            @click="emit('close')"
          >
            <AppIcon name="x" :size="16" />
          </button>
        </header>
        <div class="flex-1 overflow-y-auto p-5">
          <slot />
        </div>
      </aside>
    </div>
  </Teleport>
</template>
