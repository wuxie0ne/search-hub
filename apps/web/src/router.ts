import { createRouter, createWebHistory } from "vue-router";

import { useAuthStore } from "@/stores/auth";

const routes = [
  {
    path: "/login",
    name: "login",
    component: () => import("@/views/LoginView.vue"),
    meta: { public: true }
  },
  {
    path: "/",
    name: "dashboard",
    component: () => import("@/views/DashboardView.vue"),
    meta: { title: "Overview" }
  },
  {
    path: "/providers",
    name: "providers",
    component: () => import("@/views/ProvidersView.vue"),
    meta: { title: "Providers" }
  },
  {
    path: "/credentials",
    name: "credentials",
    component: () => import("@/views/CredentialsView.vue"),
    meta: { title: "Credentials" }
  },
  {
    path: "/search",
    name: "search",
    component: () => import("@/views/SearchView.vue"),
    meta: { title: "Search Playground" }
  },
  {
    path: "/monitoring",
    name: "monitoring",
    component: () => import("@/views/MonitoringView.vue"),
    meta: { title: "Monitoring" }
  },
  {
    path: "/tokens",
    name: "tokens",
    component: () => import("@/views/TokensView.vue"),
    meta: { title: "API Tokens" }
  },
  {
    path: "/settings",
    name: "settings",
    component: () => import("@/views/SettingsView.vue"),
    meta: { title: "Settings" }
  },
  {
    path: "/logs",
    name: "logs",
    component: () => import("@/views/LogsView.vue"),
    meta: { title: "History & Audit" }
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
