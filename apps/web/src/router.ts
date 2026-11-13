import { createRouter, createWebHistory } from "vue-router";

import { useAuthStore } from "@/stores/auth";

const routes = [
  {
    path: "/login",
    name: "login",
    component: () => import("@/views/LoginView.vue"),
    meta: { public: true, title: "管理员登录" }
  },
  {
    path: "/",
    name: "dashboard",
    component: () => import("@/views/DashboardView.vue"),
    meta: { title: "概览" }
  },
  {
    path: "/providers",
    name: "providers",
    component: () => import("@/views/ProvidersView.vue"),
    meta: { title: "搜索渠道" }
  },
  {
    path: "/credentials",
    name: "credentials",
    component: () => import("@/views/CredentialsView.vue"),
    meta: { title: "Key 池" }
  },
  {
    path: "/search",
    name: "search",
    component: () => import("@/views/SearchView.vue"),
    meta: { title: "搜索调试" }
  },
  {
    path: "/monitoring",
    name: "monitoring",
    component: () => import("@/views/MonitoringView.vue"),
    meta: { title: "运行监控" }
  },
  {
    path: "/tokens",
    name: "tokens",
    component: () => import("@/views/TokensView.vue"),
    meta: { title: "API Token" }
  },
  {
    path: "/settings",
    name: "settings",
    component: () => import("@/views/SettingsView.vue"),
    meta: { title: "系统设置" }
  },
  {
    path: "/logs",
    name: "logs",
    component: () => import("@/views/LogsView.vue"),
    meta: { title: "历史与审计" }
  }
];

export const router = createRouter({ history: createWebHistory(), routes });
router.beforeEach(async (to) => {
  const auth = useAuthStore();
  await auth.initialize();
  if (!to.meta.public && !auth.user) return { name: "login", query: { redirect: to.fullPath } };
  if (to.name === "login" && auth.user) return { name: "dashboard" };
  return true;
});
