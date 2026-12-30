<script setup lang="ts">
import { computed, ref } from "vue";
import { useProxyPool } from "@/composables/useProxyPool";
import { duration, time } from "@/lib/proxy-schedule";
import StatusBadge from "@/components/StatusBadge.vue";
import AppIcon from "@/components/AppIcon.vue";
import ProxySubscription from "./ProxySubscription.vue";
import ProxySchedule from "./ProxySchedule.vue";
import ProxyNodes from "./ProxyNodes.vue";
import ProxyCollection from "./ProxyCollection.vue";

const { pool, provider, busy, scheduleOpen, load, remove, usePublic } = useProxyPool();
const props = defineProps<{
  providers: { id: string; name: string; credentialMode: string; baseUrl: string | null }[];
}>();
const choices = computed(() => props.providers.filter((p) => p.credentialMode === "optional"));
const custom = computed(() => Boolean(choices.value.find((p) => p.id === provider.value)?.baseUrl));
const editable = ref(false);
const eligible = computed(() =>
  custom.value ? 0 : (pool.value?.nodes.filter((n) => n.available).length ?? 0)
);
const isPublic = computed(() => pool.value?.mode === "public");
const status = computed(() => {
  const p = pool.value;
  if (!p?.enabled) return "已停用";
  if (p.refreshing) return p.checkTotal ? "检测中" : "采集中";
  if (p.refreshFailed) return p.nodes.length ? "采集异常" : "暂无可用节点";
  return isPublic.value ? "公开采集" : "自有订阅";
});
</script>

<template>
  <section class="panel overflow-hidden">
    <div class="flex flex-wrap items-start justify-between gap-3 p-5">
      <div>
        <div class="flex items-center gap-2">
          <h2 class="m-0 text-[15.5px] font-semibold">匿名搜索代理池</h2>
          <StatusBadge
            v-if="pool"
            :tone="
              !pool.enabled
                ? 'muted'
                : pool.refreshing
                  ? 'info'
                  : pool.refreshFailed
                    ? 'warn'
                    : 'ok'
            "
            :label="status"
          />
        </div>
        <p class="mb-0 mt-1 text-xs leading-5" style="color: var(--muted)">
          只有默认端点的匿名搜索使用代理。带 Key 的请求、自定义端点和网页抓取始终直连。
        </p>
      </div>
      <div class="flex flex-wrap items-center gap-2">
        <button class="btn btn-sm" :disabled="busy" @click="load()">
          <AppIcon name="refresh" :size="14" />刷新状态
        </button>
        <template v-if="pool">
          <span v-if="pool.managedByEnv" class="text-xs" style="color: var(--muted)"
            >由环境变量管理</span
          >
          <template v-else>
            <button
              v-if="pool.enabled"
              class="btn btn-sm btn-danger-ghost"
              :disabled="busy"
              @click="remove"
            >
              停用
            </button>
            <button
              v-if="isPublic"
              class="btn btn-sm"
              :disabled="busy"
              @click="scheduleOpen = true"
            >
              <AppIcon name="sliders" :size="14" />设置间隔
            </button>
            <template v-else>
              <button class="btn btn-sm" :disabled="busy" @click="editable = true">
                {{ pool.enabled ? "修改订阅" : "自有订阅" }}
              </button>
              <button
                class="btn btn-sm"
                :class="{ 'btn-primary': !pool.enabled }"
                :disabled="busy"
                @click="usePublic"
              >
                {{ pool.enabled ? "切换为公开采集" : "开启公开采集" }}
              </button>
            </template>
          </template>
          <button
            v-if="pool.enabled"
            class="btn btn-sm btn-primary"
            :disabled="busy || pool.refreshing"
            @click="load('refresh')"
          >
            立即采集
          </button>
        </template>
      </div>
    </div>
    <div
      v-if="!pool?.enabled"
      class="border-t p-5 text-[13px] leading-6"
      style="color: var(--ink-secondary)"
    >
      <template v-if="pool"
        >当前使用直连。开启公开采集后，每
        {{ duration(pool.intervalSeconds) }}自动更新并检测节点，无需订阅。</template
      >
      <template v-else>{{ busy ? "加载中…" : "加载失败，请刷新重试。" }}</template>
    </div>
    <template v-else>
      <ProxyCollection :pool="pool" />
      <div
        class="flex flex-wrap items-center gap-3 border-t px-5 py-3 text-xs num"
        style="color: var(--ink-secondary)"
      >
        <select
          v-model="provider"
          aria-label="查看渠道代理评分"
          class="field field-sm"
          style="width: auto"
          :disabled="busy"
          @change="load()"
        >
          <option v-for="p in choices" :key="p.id" :value="p.id">{{ p.name }}</option>
        </select>
        <strong v-if="pool.nodes.length && !custom"
          >{{ eligible }} / {{ pool.nodes.length }} 个可用</strong
        >
        <span v-if="custom">当前渠道使用自定义端点，保持直连。</span>
        <span v-else-if="pool.pausedUntil" style="color: var(--warn-ink)"
          >匿名请求暂停至 {{ time(pool.pausedUntil) }}。</span
        >
        <span v-else-if="pool.refreshing && !eligible">检测完成后更新节点，当前暂时直连。</span>
        <span v-else-if="!eligible">没有可用节点，匿名请求暂时直连。</span>
      </div>
      <div class="px-5 text-xs leading-5" style="color: var(--warn-ink)">
        <p v-if="pool.refreshFailed && !pool.refreshing" class="mt-0 mb-3">
          {{
            !isPublic
              ? "请检查订阅是否可访问、内容是否有效。"
              : pool.sources.some((s) => s.count)
                ? "本批节点均未通过 HTTPS 连通检测。"
                : "公开来源不可用，只保留仍在有效期内且复检通过的节点。"
          }}
        </p>
        <p v-if="pool.storageFailed" class="mt-0 mb-3">
          代理状态未能保存到数据库，重启后可能丢失评分。
        </p>
      </div>
      <ProxyNodes
        v-if="pool.nodes.length"
        :nodes="pool.nodes"
        :paused-until="pool.pausedUntil"
        :expired="pool.expired"
        :custom-endpoint="custom"
        :is-public="isPublic"
      />
      <div class="border-t px-5 py-3 text-xs leading-5" style="color: var(--muted)">
        <div v-if="isPublic">
          公开节点通过 HTTPS 连通检测后入池。检测不计入搜索成绩，代理可看到连接目标和时间。
        </div>
        <div>
          初始评分为 50 分。每个渠道优先使用有结果、延迟低、负载低的节点。<template v-if="isPublic"
            >上批高分节点须通过复检，离开来源列表后最多保留 36 小时。</template
          >
        </div>
      </div>
    </template>
  </section>
  <ProxySchedule
    v-if="scheduleOpen && isPublic && pool"
    :pool="pool"
    :busy="busy"
    @save="load('schedule', $event)"
    @close="scheduleOpen = false"
  />
  <ProxySubscription
    v-if="editable && pool"
    :existing="pool.mode === 'custom'"
    :interval-seconds="pool.intervalSeconds"
    @close="editable = false"
    @saved="
      editable = false;
      load();
    "
  />
</template>
