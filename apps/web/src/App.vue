<script setup lang="ts">
import { computed, onMounted, onUnmounted, watchEffect } from "vue";
import { useRoute, useRouter } from "vue-router";
import zhCn from "element-plus/es/locale/lang/zh-cn";
import AppIcon from "@/components/AppIcon.vue";
import { useAuthStore } from "@/stores/auth";

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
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
  <el-config-provider :locale="zhCn">
    <router-view v-if="publicPage" />
    <div v-else class="app-shell">
      <aside class="sidebar">
        <div class="brand">
          <span class="brand-mark">S</span>
          <div>
            <div class="brand-title">SearchHub</div>
            <div class="brand-sub">AI Search Gateway</div>
          </div>
        </div>

        <nav class="nav-list">
          <router-link
            v-for="item in navigation"
            :key="item.path"
            :to="item.path"
            class="nav-item"
          >
            <AppIcon :name="item.icon" :size="16" />
            <span>{{ item.label }}</span>
          </router-link>
        </nav>

        <div class="sidebar-footer">
          <div class="user-pill">
            <span class="user-dot"></span>
            <span>{{ auth.user?.username }}</span>
          </div>
          <button class="icon-btn" title="退出登录" @click="logout">
            <AppIcon name="logout" :size="15" />
          </button>
        </div>
      </aside>

      <div class="main-area">
        <header class="topbar">
          <h1 class="topbar-title">{{ String(route.meta.title ?? "SearchHub") }}</h1>
          <div class="topbar-meta">
            <span>MCP + REST Gateway</span>
          </div>
        </header>
        <main class="page-body">
          <router-view />
        </main>
      </div>
    </div>
  </el-config-provider>
</template>
