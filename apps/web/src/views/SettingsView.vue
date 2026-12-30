<script setup lang="ts">
import ChangePasswordPanel from "@/components/ChangePasswordPanel.vue";
import { onMounted, ref } from "vue";
import { request } from "@/api";
import { toast } from "@/composables/useFeedback";

const form = ref({
  qualityRouting: false,
  earlyFallback: false,
  autoRefine: true,
  autoMaxProviders: 2,
  parallelMaxProviders: 3,
  searchTimeoutMs: 30000
});
const loading = ref(false);
const saving = ref(false);

async function load() {
  loading.value = true;
  try {
    const res = await request<{ routing: typeof form.value }>("/api/admin/v1/settings");
    form.value = { ...form.value, ...res.routing };
  } catch (err) {
    toast.error(err instanceof Error ? err.message : "加载设置失败");
  } finally {
    loading.value = false;
  }
}

async function save() {
  saving.value = true;
  try {
    await request("/api/admin/v1/settings/routing", {
      method: "PUT",
      body: JSON.stringify(form.value)
    });
    toast.success("路由配置已保存并立即生效");
  } catch (error) {
    toast.error(error instanceof Error ? error.message : "保存失败");
  } finally {
    saving.value = false;
  }
}

onMounted(load);
</script>

<template>
  <div class="grid max-w-[1144px] items-start gap-6 xl:grid-cols-2">
    <section class="panel flex w-full max-w-[560px] flex-col gap-5 p-6">
      <div>
        <h2 class="m-0 text-[16px] font-semibold">路由策略默认参数</h2>
        <p class="mt-1 mb-0 text-[13px]" style="color: var(--muted)">
          调整后将即时更新内存中的 SearchRouter 策略并清空旧查询缓存，无需重启服务。
        </p>
      </div>

      <div v-if="loading" class="py-4 text-[13px]" style="color: var(--muted)">加载配置中...</div>

      <form v-else class="flex flex-col gap-4" @submit.prevent="save">
        <div>
          <label class="mb-1.5 block text-[12.5px] font-medium" style="color: var(--ink-secondary)">
            Auto 策略最大使用渠道数 (1–5)
          </label>
          <input
            v-model.number="form.autoMaxProviders"
            type="number"
            min="1"
            max="5"
            class="field num max-w-[200px]"
          />
        </div>

        <div>
          <label class="mb-1.5 block text-[12.5px] font-medium" style="color: var(--ink-secondary)">
            Parallel 策略最大并发渠道数 (1–5)
          </label>
          <input
            v-model.number="form.parallelMaxProviders"
            type="number"
            min="1"
            max="5"
            class="field num max-w-[200px]"
          />
        </div>

        <div>
          <label class="mb-1.5 block text-[12.5px] font-medium" style="color: var(--ink-secondary)">
            单次搜索总超时 (ms)
          </label>
          <input
            v-model.number="form.searchTimeoutMs"
            type="number"
            min="1000"
            max="120000"
            step="1000"
            class="field num max-w-[200px]"
          />
        </div>

        <label class="flex items-start gap-3 text-[13px]">
          <input type="checkbox" v-model="form.qualityRouting" class="mt-1" />
          <span
            >开发者查询相关性排序（实验性）
            <span class="block mt-1 text-[12px]" style="color: var(--muted)"
              >适用于通用搜索的 Auto 和 Parallel 模式。匹配不足时，Auto
              会等待慢渠道，结果达到最低条数后最多再请求一个渠道，可能增加等待时间。</span
            >
          </span>
        </label>
        <label class="flex items-start gap-3 text-[13px]">
          <input type="checkbox" v-model="form.earlyFallback" class="mt-1" />
          <span
            >提前启用备用渠道（实验性）
            <span class="block mt-1 text-[12px]" style="color: var(--muted)"
              >Auto 搜索在 1.4
              秒时仍无结果且有空闲并发位时，提前调用一个备用渠道。可能增加用量，并占用一次补搜预算。</span
            ></span
          >
        </label>
        <label class="flex items-start gap-3 text-[13px]">
          <input type="checkbox" v-model="form.autoRefine" class="mt-1" />
          <span
            >自动补充搜索
            <span class="block mt-1 text-[12px]" style="color: var(--muted)"
              >自动模式下，若缺少目标版本、报错或文档证据，最多追加两次搜索，共用 1.8 秒预算。</span
            >
          </span>
        </label>
        <div class="pt-1">
          <button type="submit" class="btn btn-primary" :disabled="saving">
            {{ saving ? "保存中..." : "保存配置" }}
          </button>
        </div>
      </form>
    </section>
    <ChangePasswordPanel />
  </div>
</template>
