<script setup lang="ts">
import { computed, watchEffect } from "vue";
import { useRoute, useRouter } from "vue-router";
import LocaleSwitcher from "@/components/LocaleSwitcher.vue";
import { elementLocale, t } from "@/i18n";
import { useAuthStore } from "@/stores/auth";

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const publicPage = computed(() => Boolean(route.meta.public));
const navigation = [
  ["/", "概览", "OV"],
  ["/providers", "搜索渠道", "PR"],
  ["/credentials", "Key 池", "KY"],
  ["/search", "搜索调试", "SE"],
  ["/monitoring", "运行监控", "MO"],
  ["/tokens", "API Token", "TK"],
  ["/logs", "历史与审计", "LG"],
  ["/settings", "系统设置", "ST"]
] as const;
watchEffect(() => {
  const pageTitle = String(route.meta.title ?? "SearchHub");
  document.title = `${t(pageTitle)} · SearchHub`;
});
async function logout() {
  await auth.logout();
  await router.push("/login");
}
</script>

<template>
  <el-config-provider :locale="elementLocale">
    <router-view v-if="publicPage" />
    <div v-else class="shell">
      <aside class="sidebar">
        <div class="brand">
          <span class="brand-mark">S</span>
          <div>
            <strong>SearchHub</strong><small>{{ t("搜索网关控制台") }}</small>
          </div>
        </div>
        <nav>
          <router-link
            v-for="[path, label, glyph] in navigation"
            :key="path"
            :to="path"
            class="nav-link"
          >
            <span class="nav-glyph">{{ glyph }}</span><span>{{ t(label) }}</span>
          </router-link>
        </nav>
        <div class="sidebar-foot">
          <span class="status-dot"></span><span>{{ auth.user?.username }}</span>
          <button class="link-button" @click="logout">{{ t("退出登录") }}</button>
        </div>
      </aside>
      <main class="main-panel">
        <header class="topbar">
          <div>
            <p class="eyebrow">{{ t("运维控制台") }}</p>
            <h1>{{ t(String(route.meta.title ?? "SearchHub")) }}</h1>
          </div>
          <div class="topbar-actions">
            <el-tag effect="plain">{{ t("自托管") }}</el-tag>
            <LocaleSwitcher />
          </div>
        </header>
        <router-view />
      </main>
    </div>
  </el-config-provider>
</template>
