<script setup lang="ts">
import { ref } from "vue";
import { useRouter } from "vue-router";
import { ApiError, request } from "@/api";
import { toast } from "@/composables/useFeedback";
import { useAuthStore } from "@/stores/auth";

const auth = useAuthStore();
const router = useRouter();
const currentPassword = ref("");
const newPassword = ref("");
const confirmation = ref("");
const saving = ref(false);
const error = ref("");

async function submit() {
  if (saving.value) return;
  error.value = "";
  if (newPassword.value !== confirmation.value) {
    error.value = "两次输入的新密码不一致";
    return;
  }
  if (currentPassword.value === newPassword.value) {
    error.value = "新密码不能与当前密码相同";
    return;
  }
  if (!/[a-zA-Z]/.test(newPassword.value) || !/[0-9]/.test(newPassword.value)) {
    error.value = "新密码需同时包含英文字母和数字";
    return;
  }
  saving.value = true;
  try {
    await request("/api/admin/v1/password", {
      method: "PUT",
      body: JSON.stringify({
        currentPassword: currentPassword.value,
        newPassword: newPassword.value
      })
    });
    auth.user = null;
    currentPassword.value = newPassword.value = confirmation.value = "";
    toast.success("密码已修改，请使用新密码重新登录");
    await router.replace({ name: "login" });
  } catch (err) {
    if (err instanceof ApiError && err.code === "incorrect_password") {
      currentPassword.value = "";
      error.value = "当前密码不正确，请重新输入";
    } else if (err instanceof ApiError && err.status === 429) {
      error.value = "尝试次数过多，请在 15 分钟后重试";
    } else {
      error.value = "修改密码失败，请稍后重试";
    }
  } finally {
    saving.value = false;
  }
}
</script>

<template>
  <section class="panel flex w-full max-w-[560px] flex-col gap-5 p-6">
    <div>
      <h2 class="m-0 text-[16px] font-semibold">修改密码</h2>
      <p class="mt-1 mb-0 text-[13px]" style="color: var(--muted)">
        修改后，账号 {{ auth.user?.username }} 将在所有设备上退出登录。
      </p>
    </div>
    <form class="flex flex-col gap-4" @submit.prevent="submit" @input="error = ''">
      <input type="hidden" autocomplete="username" :value="auth.user?.username" />
      <label class="text-[12.5px] font-medium">
        当前密码
        <input
          v-model="currentPassword"
          class="field mt-1.5"
          type="password"
          autocomplete="current-password"
          maxlength="256"
          required
        />
      </label>
      <label class="text-[12.5px] font-medium">
        新密码
        <input
          v-model="newPassword"
          class="field mt-1.5"
          type="password"
          autocomplete="new-password"
          minlength="12"
          maxlength="256"
          required
          aria-describedby="password-policy"
        />
        <span
          id="password-policy"
          class="mt-1 block text-xs font-normal"
          style="color: var(--muted)"
        >
          12–256 个字符，需同时包含英文字母和数字。
        </span>
      </label>
      <label class="text-[12.5px] font-medium">
        确认新密码
        <input
          v-model="confirmation"
          class="field mt-1.5"
          type="password"
          autocomplete="new-password"
          maxlength="256"
          required
        />
      </label>
      <p v-if="error" role="alert" class="m-0 text-[13px]" style="color: var(--danger-ink)">
        {{ error }}
      </p>
      <button type="submit" class="btn btn-primary self-start" :disabled="saving">
        {{ saving ? "修改中..." : "修改密码" }}
      </button>
    </form>
  </section>
</template>
