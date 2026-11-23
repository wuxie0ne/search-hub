<script setup lang="ts">
import { ref } from "vue";
import { useRoute, useRouter } from "vue-router";
import { ElMessage } from "element-plus";
import { useAuthStore } from "@/stores/auth";

const username = ref("");
const password = ref("");
const loading = ref(false);
const auth = useAuthStore();
const router = useRouter();
const route = useRoute();

async function submit() {
  if (!username.value || !password.value) return;
  loading.value = true;
  try {
    await auth.login(username.value, password.value);
    await router.push(typeof route.query.redirect === "string" ? route.query.redirect : "/");
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : "登录失败");
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <div class="login-shell">
    <section class="login-card">
      <div class="row-inline" style="gap: 12px">
        <span class="brand-mark" style="width: 36px; height: 36px; font-size: 16px">S</span>
        <div>
          <div style="font-size: 18px; font-weight: 700">SearchHub</div>
          <div class="muted" style="font-size: 12.5px">自托管 AI 搜索网关控制台</div>
        </div>
      </div>

      <form class="stack-sm" @submit.prevent="submit">
        <el-input v-model="username" autocomplete="username" placeholder="管理员账号" size="large" />
        <el-input
          v-model="password"
          type="password"
          show-password
          autocomplete="current-password"
          placeholder="管理员密码"
          size="large"
        />
        <el-button
          native-type="submit"
          type="primary"
          size="large"
          :loading="loading"
          style="width: 100%; margin-top: 4px"
        >
          登录控制台
        </el-button>
      </form>
    </section>
  </div>
</template>
