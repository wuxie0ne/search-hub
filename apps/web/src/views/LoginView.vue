<script setup lang="ts">
import { ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import AppIcon from "@/components/AppIcon.vue";
import { toast } from "@/composables/useFeedback";
import { useTheme } from "@/composables/useTheme";
import { useAuthStore } from "@/stores/auth";

const username = ref("");
const password = ref("");
const showPassword = ref(false);
const loading = ref(false);
const auth = useAuthStore();
const router = useRouter();
const route = useRoute();
const { theme, toggleTheme } = useTheme();

async function submit() {
  if (!username.value || !password.value) return;
  loading.value = true;
  try {
    await auth.login(username.value, password.value);
    await router.push(typeof route.query.redirect === "string" ? route.query.redirect : "/");
  } catch (error) {
    toast.error(error instanceof Error ? error.message : "登录失败");
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <div class="relative flex min-h-screen items-center justify-center p-4">
    <button
      type="button"
      class="btn btn-ghost btn-sm fixed top-4 right-4 p-2"
      :title="theme === 'dark' ? '切换浅色模式' : '切换深色模式'"
      @click="toggleTheme"
    >
      <AppIcon :name="theme === 'dark' ? 'sun' : 'moon'" :size="16" />
    </button>

    <section class="panel w-full max-w-[380px] p-7">
      <div class="flex items-center gap-3 mb-6">
        <span
          class="flex h-10 w-10 items-center justify-center rounded-xl text-base font-bold"
          style="background-color: var(--accent); color: var(--accent-fg)"
        >
          S
        </span>
        <div>
          <div class="text-[18px] font-bold tracking-tight">SearchHub</div>
          <div class="text-[12.5px]" style="color: var(--muted)">自托管 AI 搜索网关控制台</div>
        </div>
      </div>

      <form class="flex flex-col gap-3.5" @submit.prevent="submit">
        <div>
          <label class="mb-1.5 block text-[12px] font-medium" style="color: var(--ink-secondary)">
            管理员账号
          </label>
          <input
            v-model="username"
            class="field"
            autocomplete="username"
            placeholder="输入管理员用户名"
            required
          />
        </div>

        <div>
          <label class="mb-1.5 block text-[12px] font-medium" style="color: var(--ink-secondary)">
            管理员密码
          </label>
          <div class="relative">
            <input
              v-model="password"
              :type="showPassword ? 'text' : 'password'"
              class="field pr-10"
              autocomplete="current-password"
              placeholder="输入管理员密码"
              required
            />
            <button
              type="button"
              class="btn btn-ghost btn-sm absolute top-1/2 right-1 -translate-y-1/2 p-1.5"
              aria-label="显示或隐藏密码"
              @click="showPassword = !showPassword"
            >
              <AppIcon :name="showPassword ? 'eye-off' : 'eye'" :size="15" />
            </button>
          </div>
        </div>

        <button type="submit" class="btn btn-primary btn-lg mt-1 w-full" :disabled="loading">
          {{ loading ? "登录中..." : "登录控制台" }}
        </button>
      </form>
    </section>
  </div>
</template>
