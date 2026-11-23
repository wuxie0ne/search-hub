import { defineStore } from "pinia";
import { ref } from "vue";
import { request } from "@/api";

export interface AdminUser {
  id: string;
  username: string;
}

export const useAuthStore = defineStore("auth", () => {
  const user = ref<AdminUser | null>(null);
  const initialized = ref(false);

  async function initialize(): Promise<void> {
    if (initialized.value) return;
    try {
      const res = await request<{ user: AdminUser }>("/api/admin/v1/me");
      user.value = res.user;
    } catch {
      user.value = null;
    } finally {
      initialized.value = true;
    }
  }

  async function login(username: string, password: string): Promise<void> {
    const res = await request<{ user: AdminUser }>("/api/admin/v1/login", {
      method: "POST",
      body: JSON.stringify({ username, password })
    });
    user.value = res.user;
    initialized.value = true;
  }

  async function logout(): Promise<void> {
    await request("/api/admin/v1/logout", { method: "POST" }).catch(() => undefined);
    user.value = null;
    initialized.value = true;
  }

  return { user, initialized, initialize, login, logout };
});
