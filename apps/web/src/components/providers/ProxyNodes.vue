<script lang="ts">
export interface ProxyNode {
  id: string;
  score: number;
  available: boolean;
  retained: boolean;
  checkedAt: number | null;
  checkMs: number | null;
  success: number;
  empty: number;
  failures: number;
  latencyMs: number | null;
  cooldownUntil: number | null;
  inflight: number;
}
</script>

<script setup lang="ts">
import StatusBadge from "@/components/StatusBadge.vue";

const props = defineProps<{
  nodes: ProxyNode[];
  pausedUntil: number | null;
  expired: boolean;
  customEndpoint: boolean;
  isPublic: boolean;
}>();

function state(node: ProxyNode) {
  if (props.customEndpoint) return "直连";
  if (props.pausedUntil) return "渠道暂停";
  if (props.expired) return "已过期";
  if (node.cooldownUntil) return "冷却中";
  if (!node.available) return node.retained ? "仅限达标渠道" : "待复检";
  if (node.success) return "有搜索结果";
  if (node.latencyMs !== null) return "暂无命中";
  return node.checkedAt ? "已测通" : "待验证";
}
function time(ts: number | null) {
  return ts ? new Date(ts).toLocaleTimeString("zh-CN", { hour12: false }) : "—";
}
</script>

<template>
  <div class="overflow-x-auto">
    <table class="data-table provider-stats num whitespace-nowrap">
      <thead>
        <tr>
          <th>节点</th>
          <th>状态</th>
          <th v-if="isPublic">连通检测</th>
          <th>渠道评分</th>
          <th>有结果</th>
          <th>空结果</th>
          <th>失败</th>
          <th>搜索延迟</th>
          <th>并发</th>
          <th>冷却至</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="node in nodes" :key="node.id">
          <td data-label="节点">
            <span class="mono">{{ node.id }}</span>
            <span v-if="node.retained" class="ml-2 text-xs" style="color: var(--accent-hover)"
              >上批保留</span
            >
          </td>
          <td data-label="状态">
            <StatusBadge
              class="self-start"
              :tone="
                customEndpoint
                  ? 'muted'
                  : !node.available
                    ? 'warn'
                    : node.success
                      ? 'ok'
                      : node.checkedAt
                        ? 'info'
                        : 'muted'
              "
              :label="state(node)"
            />
          </td>
          <td
            v-if="isPublic"
            data-label="连通检测"
            :title="node.checkedAt ? new Date(node.checkedAt).toLocaleString('zh-CN') : undefined"
          >
            {{ node.checkMs }} ms
          </td>
          <td data-label="渠道评分">
            <div class="flex items-center gap-2">
              <div
                class="h-1.5 w-14 overflow-hidden rounded-full"
                style="background: var(--border)"
              >
                <div
                  class="h-full rounded-full"
                  :style="{
                    width: node.score + '%',
                    background: node.available && !customEndpoint ? 'var(--accent)' : 'var(--muted)'
                  }"
                ></div>
              </div>
              {{ node.score }}
            </div>
          </td>
          <td data-label="有结果">{{ node.success }}</td>
          <td data-label="空结果">{{ node.empty }}</td>
          <td data-label="失败">{{ node.failures }}</td>
          <td data-label="搜索延迟">
            {{ node.latencyMs === null ? "—" : node.latencyMs + " ms" }}
          </td>
          <td data-label="并发">{{ node.inflight }}</td>
          <td data-label="冷却至">{{ time(node.cooldownUntil) }}</td>
        </tr>
      </tbody>
    </table>
  </div>
</template>
