<script setup lang="ts">
import { ref } from "vue";
import UiModal from "@/components/ui/UiModal.vue";
import { request } from "@/api";
import { toast } from "@/composables/useFeedback";

const props = defineProps<{ existing: boolean; intervalSeconds: number }>();
const emit = defineEmits<{ close: []; saved: [] }>();
const feed = ref("");
const interval = ref(props.intervalSeconds);
const busy = ref(false);
async function save() {
  if (busy.value) return;
  busy.value = true;
  try {
    await request("/api/admin/v1/proxy-pool", {
      method: "PUT",
      body: JSON.stringify({
        intervalSeconds: interval.value,
        ...(feed.value.trim() ? { feed: feed.value.trim() } : {})
      })
    });
    emit("saved");
  } catch (error) {
    toast.error(error instanceof Error ? error.message : "保存失败");
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <UiModal open :title="existing ? '修改代理订阅' : '添加代理订阅'" @close="emit('close')">
    <form class="flex flex-col gap-4 text-[13px]" @submit.prevent="save()">
      <label
        >HTTPS 订阅地址
        <input
          v-model.trim="feed"
          class="field mt-1.5"
          type="password"
          autocomplete="new-password"
          :required="!existing"
          maxlength="4096"
          :placeholder="existing ? '留空保留现有订阅' : 'https://…'"
        />
      </label>
      <label
        >采集间隔（秒）
        <input
          v-model.number="interval"
          class="field mt-1.5 num"
          type="number"
          min="60"
          max="86400"
          required
        />
      </label>
      <div class="text-xs leading-5" style="color: var(--muted)">
        仅使用获授权的代理。订阅地址加密保存，节点可以看到目标 IP 和连接时间。每行填写一个
        IPv4:端口，最多读取 100 个节点。
      </div>
      <div class="flex justify-end gap-2">
        <button type="button" class="btn" @click="emit('close')">取消</button>
        <button class="btn btn-primary" :disabled="busy">保存并采集</button>
      </div>
    </form>
  </UiModal>
</template>
