import { onMounted, onUnmounted, ref } from "vue";
import { request } from "@/api";
import { askConfirm, toast } from "@/composables/useFeedback";
import { duration, type Collection } from "@/lib/proxy-schedule";
import type { ProxyNode } from "@/components/providers/ProxyNodes.vue";

interface Pool extends Collection {
  provider: string;
  enabled: boolean;
  managedByEnv: boolean;
  storageFailed: boolean;
  expired: boolean;
  pausedUntil: number | null;
  nodes: ProxyNode[];
}

const url = "/api/admin/v1/proxy-pool";
export function useProxyPool() {
  const pool = ref<Pool | null>(null);
  const provider = ref("duckduckgo");
  const busy = ref(false);
  const scheduleOpen = ref(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let disposed = false;
  async function load(
    action?: "public" | "refresh" | "remove" | "schedule",
    intervalSeconds?: number
  ) {
    if (busy.value) return;
    clearTimeout(timer);
    busy.value = true;
    try {
      if (action === "public" || action === "schedule") {
        await request(url, {
          method: "PUT",
          body: JSON.stringify({ mode: "public", intervalSeconds })
        });
        if (intervalSeconds) {
          scheduleOpen.value = false;
          toast.success("采集间隔已更新为 " + duration(intervalSeconds));
        }
      } else if (action === "refresh") {
        await request(url + "/refresh", { method: "POST" });
      } else if (action === "remove") {
        await request(url, { method: "DELETE" });
        toast.success("已停用代理池，匿名搜索恢复直连");
      }
      const data = await request<Pool>(url + "?provider=" + encodeURIComponent(provider.value));
      if (disposed) return;
      pool.value = data;
      if (data.refreshing) timer = setTimeout(() => void load(), 1000);
      else if (data.enabled) {
        const due = [
          data.nextRefreshAt,
          data.pausedUntil,
          ...data.nodes.map((n) => n.cooldownUntil)
        ].filter((ts): ts is number => ts !== null);
        if (due.length)
          timer = setTimeout(
            () => void load(),
            Math.max(1000, Math.min(...due) - Date.now() + 1000)
          );
      }
    } catch (error) {
      if (disposed) return;
      if (pool.value) provider.value = pool.value.provider;
      toast.error(error instanceof Error ? error.message : "加载代理池失败");
    } finally {
      busy.value = false;
    }
  }
  async function remove() {
    if (
      await askConfirm(
        "停用后将停止采集，清除节点、评分和已保存的订阅，后续匿名请求恢复直连。",
        "停用代理池",
        "确认停用"
      )
    )
      await load("remove");
  }
  async function usePublic() {
    if (
      pool.value?.mode === "custom" &&
      !(await askConfirm(
        "切换后会移除自有订阅和现有节点，按已保存的间隔自动采集并检测公开代理。",
        "切换为公开采集",
        "确认切换"
      ))
    )
      return;
    await load("public");
  }
  onMounted(() => load());
  onUnmounted(() => {
    disposed = true;
    clearTimeout(timer);
  });

  return { pool, provider, busy, scheduleOpen, load, remove, usePublic };
}
