import { defineStore } from "pinia";
import { ref } from "vue";

import { request } from "@/api";

interface User {
  id: string;
  username: string;
}

export const useAuthStore = defineStore("auth", () => {
  const user = ref<User | null>(null);
  const initialized = ref(false);
  async function initialize(): Promise<void> {
    if (initialized.value) return;
    try {
      const response = await request<{ user: User }>("/api/admin/v1/auth/me");
      user.value = response.user;
    } catch {
      user.value = null;
    } finally {
      initialized.value = true;
    }
  }
  async function login(username: string, password: string): Promise<void> {
    const response = await request<{ user: User }>("/api/admin/v1/auth/login", {
      method: "POST",
      body: JSON.stringify({ username, password })
    });
    user.value = response.user;
    initialized.value = true;
  }
  async function logout(): Promise<void> {
    await request("/api/admin/v1/auth/logout", { method: "POST" }).catch(() => undefined);
    user.value = null;
    initialized.value = true;
  }
  return { user, initialized, initialize, login, logout };
});
