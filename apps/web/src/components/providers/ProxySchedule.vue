<script setup lang="ts">
import { computed, ref } from "vue";
import UiModal from "@/components/ui/UiModal.vue";
import { duration, schedulePreview, type Collection } from "@/lib/proxy-schedule";

const props = defineProps<{ pool: Collection; busy: boolean }>();
const emit = defineEmits<{ close: []; save: [seconds: number] }>();
const presets = [1800, 3600, 10800, 21600, 43200, 86400];
const unit = ref(props.pool.intervalSeconds % 3600 === 0 ? 3600 : 60);
const amount = ref<number | string>(props.pool.intervalSeconds / unit.value);
const seconds = computed(() => Number(amount.value) * unit.value);
const valid = computed(
  () => Number.isInteger(Number(amount.value)) && seconds.value >= 300 && seconds.value <= 86400
);
const changed = computed(() => seconds.value !== props.pool.intervalSeconds);
const preview = computed(() => {
  if (!valid.value) return "请输入 5 至 1440 分钟，或 1 至 24 小时的整数。";
  return schedulePreview(props.pool.lastAttemptAt, seconds.value, props.pool.refreshing);
});
function preset(value: number) {
  unit.value = value % 3600 === 0 ? 3600 : 60;
  amount.value = value / unit.value;
}
function save() {
  if (!props.busy && valid.value && changed.value) emit("save", seconds.value);
}
</script>

<template>
  <UiModal open title="设置公开采集间隔" @close="emit('close')">
    <form class="flex flex-col gap-4 text-[13px]" @submit.prevent="save">
      <div>
        <label for="public-interval" class="font-medium">采集间隔</label>
        <div class="mt-2 flex gap-2">
          <input
            id="public-interval"
            v-model.number="amount"
            type="number"
            class="field num min-w-0"
            :min="unit === 60 ? 5 : 1"
            :max="unit === 60 ? 1440 : 24"
            step="1"
            required
            aria-describedby="interval-help"
            :aria-invalid="!valid"
          />
          <select v-model="unit" aria-label="间隔单位" class="field" style="width: 100px">
            <option :value="3600">小时</option>
            <option :value="60">分钟</option>
          </select>
        </div>
        <div class="mt-2 grid grid-cols-3 gap-1.5 sm:grid-cols-6" aria-label="常用间隔">
          <button
            v-for="value in presets"
            :key="value"
            type="button"
            class="btn btn-sm"
            :aria-pressed="seconds === value"
            :class="{ 'btn-primary': seconds === value }"
            @click="preset(value)"
          >
            {{ duration(value) }}
          </button>
        </div>
      </div>
      <div
        id="interval-help"
        class="rounded-lg px-3 py-2 text-xs leading-5"
        style="background: var(--surface-subtle)"
      >
        <div style="color: var(--muted)">
          可设 5 分钟至 24 小时，默认 12 小时。以本轮开始时间为准，调整间隔会保留节点和评分。
        </div>
        <div
          aria-live="polite"
          class="mt-1 font-medium num"
          :style="{ color: valid ? 'var(--accent-hover)' : 'var(--warn-ink)' }"
        >
          {{ preview }}
        </div>
        <div v-if="pool.refreshing" style="color: var(--muted)">本轮检测将继续完成。</div>
      </div>
      <div class="flex justify-end gap-2">
        <button type="button" class="btn" @click="emit('close')">取消</button>
        <button type="submit" class="btn btn-primary" :disabled="!valid || !changed || busy">
          保存间隔
        </button>
      </div>
    </form>
  </UiModal>
</template>
