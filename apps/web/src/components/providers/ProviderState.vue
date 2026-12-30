<script setup lang="ts">
import StatusBadge from "@/components/StatusBadge.vue";

defineProps<{
  provider: {
    enabled: boolean;
    circuitState: string;
    credentialMode: "required" | "optional";
    activeCredentialCount: number;
    anonymousPausedUntil: number | null;
  };
}>();
</script>

<template>
  <StatusBadge v-if="!provider.enabled" tone="muted" label="未启用" />
  <StatusBadge v-else-if="provider.circuitState === 'open'" tone="danger" label="熔断" />
  <StatusBadge v-else-if="provider.circuitState === 'half_open'" tone="warn" label="半开" />
  <StatusBadge
    v-else-if="!provider.activeCredentialCount && provider.credentialMode === 'required'"
    tone="warn"
    label="无可用 Key"
  />
  <StatusBadge
    v-else-if="provider.anonymousPausedUntil && !provider.activeCredentialCount"
    tone="warn"
    label="匿名冷却中"
  />
  <StatusBadge v-else tone="ok" label="已启用" />
</template>
