<script setup lang="ts">
defineProps<{
  modelValue: boolean;
  disabled?: boolean;
  label?: string;
}>();

const emit = defineEmits<{ "update:modelValue": [value: boolean] }>();
</script>

<template>
  <button
    type="button"
    role="switch"
    :aria-checked="modelValue"
    :aria-label="label ?? '切换开关'"
    :disabled="disabled"
    class="relative inline-flex h-5 w-9 shrink-0 cursor-pointer items-center rounded-full border transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-50"
    :style="{
      backgroundColor: modelValue ? 'var(--accent)' : 'var(--surface-subtle)',
      borderColor: modelValue ? 'transparent' : 'var(--border-strong)'
    }"
    @click="emit('update:modelValue', !modelValue)"
  >
    <span
      class="inline-block h-3.5 w-3.5 rounded-full bg-white shadow transition-transform duration-150"
      :style="{ transform: modelValue ? 'translateX(17px)' : 'translateX(2px)' }"
    ></span>
  </button>
</template>
