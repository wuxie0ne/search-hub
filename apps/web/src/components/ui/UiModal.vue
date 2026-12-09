<script setup lang="ts">
import { onMounted, onUnmounted } from "vue";
import AppIcon from "@/components/AppIcon.vue";

const props = withDefaults(
  defineProps<{
    open: boolean;
    title: string;
    width?: string;
  }>(),
  { width: "460px" }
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
      class="fixed inset-0 z-[80] flex items-center justify-center bg-black/55 p-4 backdrop-blur-[2px]"
      @click.self="emit('close')"
    >
      <div
        class="panel w-full overflow-hidden"
        :style="{ maxWidth: width, boxShadow: 'var(--shadow-lg)' }"
        role="dialog"
        aria-modal="true"
      >
        <header class="flex items-center justify-between border-b px-5 py-3.5">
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
        <div class="p-5">
          <slot />
        </div>
        <footer
          v-if="$slots.footer"
          class="flex justify-end gap-2 border-t px-5 py-3"
          style="background: var(--surface-subtle)"
        >
          <slot name="footer" />
        </footer>
      </div>
    </div>
  </Teleport>
</template>
