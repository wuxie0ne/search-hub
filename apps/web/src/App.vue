<script setup lang="ts">
import { computed } from "vue";
import zhCn from "element-plus/es/locale/lang/zh-cn";
import { useRoute, useRouter } from "vue-router";
import { useAuthStore } from "@/stores/auth";

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const publicPage = computed(() => Boolean(route.meta.public));
const navigation = [
  ["/", "概览", "览"],
  ["/providers", "搜索渠道", "渠"],
  ["/credentials", "Key 池", "钥"],
  ["/search", "搜索调试", "搜"],
  ["/monitoring", "运行监控", "监"],
  ["/tokens", "API Token", "证"],
  ["/logs", "历史与审计", "志"],
  ["/settings", "系统设置", "设"]
] as const;
async function logout() {
  await auth.logout();
  await router.push("/login");
}
</script>

<template>
  <el-config-provider :locale="zhCn">
    <router-view v-if="publicPage" />
    <div v-else class="shell">
      <aside class="sidebar">
        <div class="brand">
          <span class="brand-mark">S</span>
          <div><strong>SearchHub</strong><small>搜索网关控制台</small></div>
        </div>
        <nav>
          <router-link
            v-for="[path, label, glyph] in navigation"
            :key="path"
            :to="path"
            class="nav-link"
          >
            <span class="nav-glyph">{{ glyph }}</span><span>{{ label }}</span>
          </router-link>
        </nav>
        <div class="sidebar-foot">
          <span class="status-dot"></span><span>{{ auth.user?.username }}</span>
          <button class="link-button" @click="logout">退出登录</button>
        </div>
      </aside>
      <main class="main-panel">
        <header class="topbar">
          <div>
            <p class="eyebrow">运维控制台</p>
            <h1>{{ route.meta.title ?? "SearchHub" }}</h1>
          </div>
          <div class="environment">自托管</div>
        </header>
        <router-view />
      </main>
    </div>
  </el-config-provider>
</template>
