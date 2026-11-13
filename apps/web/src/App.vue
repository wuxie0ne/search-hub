<script setup lang="ts">
import { computed } from "vue";
import { useRoute, useRouter } from "vue-router";
import { useAuthStore } from "@/stores/auth";

const route = useRoute();
const router = useRouter();
const auth = useAuthStore();
const publicPage = computed(() => Boolean(route.meta.public));
const navigation = [
  ["/", "Overview", "OV"],
  ["/providers", "Providers", "PR"],
  ["/credentials", "Credentials", "KY"],
  ["/search", "Search Playground", "SE"],
  ["/monitoring", "Monitoring", "MO"],
  ["/tokens", "API Tokens", "TK"],
  ["/logs", "History & Audit", "LG"],
  ["/settings", "Settings", "ST"]
] as const;
async function logout() {
  await auth.logout();
  await router.push("/login");
}
</script>

<template>
  <router-view v-if="publicPage" />
  <div v-else class="shell">
    <aside class="sidebar">
      <div class="brand">
        <span class="brand-mark">S</span>
        <div><strong>SearchHub</strong><small>Gateway Console</small></div>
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
        <button class="link-button" @click="logout">Sign out</button>
      </div>
    </aside>
    <main class="main-panel">
      <header class="topbar">
        <div>
          <p class="eyebrow">Operations</p>
          <h1>{{ route.meta.title ?? "SearchHub" }}</h1>
        </div>
        <div class="environment">Self-hosted</div>
      </header>
      <router-view />
    </main>
  </div>
</template>
