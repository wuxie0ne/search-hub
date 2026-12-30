<script setup lang="ts">
import { computed, onMounted, onUnmounted, watchEffect } from "vue";
import { useRoute, useRouter } from "vue-router";
import AppIcon from "@/components/AppIcon.vue";
import ConfirmDialog from "@/components/ui/ConfirmDialog.vue";
import ToastHost from "@/components/ui/ToastHost.vue";
import { useTheme } from "@/composables/useTheme";
import { useAuthStore } from "@/stores/auth";

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const { theme, toggleTheme } = useTheme();
const publicPage = computed(() => Boolean(route.meta.public));

const navigation = [
  { path: "/", label: "概览与接入", icon: "overview" },
  { path: "/providers", label: "渠道与 Key 池", icon: "providers" },
  { path: "/search", label: "搜索调试台", icon: "search" },
  { path: "/tokens", label: "API Token", icon: "tokens" },
  { path: "/logs", label: "请求日志", icon: "logs" },
  { path: "/settings", label: "系统设置", icon: "settings" }
] as const;

watchEffect(() => {
  document.title = `${String(route.meta.title ?? "SearchHub")} · SearchHub`;
});

function onUnauthorized() {
  auth.user = null;
  void router.push("/login");
}

onMounted(() => window.addEventListener("searchhub:unauthorized", onUnauthorized));
onUnmounted(() => window.removeEventListener("searchhub:unauthorized", onUnauthorized));

async function logout() {
  await auth.logout();
  await router.push("/login");
}
</script>

<template>
  <router-view v-if="publicPage" />
  <div v-else class="flex min-h-screen w-full flex-col md:flex-row">
    <aside
      class="grid shrink-0 grid-cols-[1fr_auto] items-center gap-y-2 border-b p-3 md:sticky md:top-0 md:flex md:h-screen md:w-[228px] md:flex-col md:items-stretch md:gap-0 md:border-r md:border-b-0 md:py-4"
      style="background-color: var(--surface)"
    >
      <div class="flex items-center gap-2.5 px-2 md:pb-5">
        <span
          class="flex h-8 w-8 items-center justify-center rounded-lg text-sm font-bold"
          style="background-color: var(--accent); color: var(--accent-fg)"
        >
          S
        </span>
        <div>
          <div class="text-[14.5px] font-bold tracking-tight leading-tight">SearchHub</div>
          <div class="text-[11px]" style="color: var(--muted)">AI Search Gateway</div>
        </div>
      </div>

      <nav
        class="order-last col-span-2 flex gap-1 overflow-x-auto md:order-none md:flex-1 md:flex-col"
      >
        <router-link
          v-for="item in navigation"
          :key="item.path"
          :to="item.path"
          v-slot="{ isActive }"
          custom
        >
          <a
            :href="item.path"
            class="flex shrink-0 items-center gap-2.5 rounded-lg px-2.5 py-2 text-[13.5px] font-medium transition-colors"
            :style="{
              backgroundColor: isActive ? 'var(--accent-soft)' : 'transparent',
              color: isActive ? 'var(--accent)' : 'var(--ink-secondary)'
            }"
            @click.prevent="router.push(item.path)"
          >
            <AppIcon :name="item.icon" :size="16" />
            <span>{{ item.label }}</span>
          </a>
        </router-link>
      </nav>

      <div class="flex items-center justify-between px-1 md:mt-3 md:border-t md:pt-3">
        <div class="hidden items-center gap-2 text-[12.5px] font-medium min-w-0 md:flex">
          <span class="h-2 w-2 rounded-full shrink-0" style="background-color: var(--ok)"></span>
          <span class="truncate">{{ auth.user?.username ?? "admin" }}</span>
        </div>
        <div class="flex items-center gap-1">
          <button
            type="button"
            class="btn btn-ghost btn-sm p-1.5"
            :title="theme === 'dark' ? '切换浅色模式' : '切换深色模式'"
            @click="toggleTheme"
          >
            <AppIcon :name="theme === 'dark' ? 'sun' : 'moon'" :size="15" />
          </button>
          <button type="button" class="btn btn-ghost btn-sm p-1.5" title="退出登录" @click="logout">
            <AppIcon name="logout" :size="15" />
          </button>
        </div>
      </div>
    </aside>

    <div class="flex min-w-0 flex-1 flex-col">
      <header
        class="sticky top-0 z-20 flex h-13 items-center justify-between border-b px-6 backdrop-blur-md"
        style="background-color: color-mix(in srgb, var(--surface) 86%, transparent)"
      >
        <h1 class="m-0 text-[15px] font-semibold tracking-tight">
          {{ String(route.meta.title ?? "SearchHub") }}
        </h1>
        <div class="flex items-center gap-3 text-[12px]" style="color: var(--muted)">
          <span class="mono hidden sm:inline">MCP + REST Gateway</span>
        </div>
      </header>
      <main class="mx-auto w-full max-w-[1320px] flex-1 p-3 md:p-6">
        <router-view />
      </main>
    </div>
  </div>

  <ToastHost />
  <ConfirmDialog />
</template>
