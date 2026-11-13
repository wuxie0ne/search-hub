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
    ElMessage.error(error instanceof Error ? error.message : "Login failed");
  } finally {
    loading.value = false;
  }
}
</script>

<template>
  <div class="login-page">
    <section class="login-card">
      <span class="brand-mark">S</span>
      <h1>SearchHub</h1>
      <p>
        Administrator access for provider routing, credentials, quality monitoring, and Agent
        tokens.
      </p>
      <form @submit.prevent="submit">
        <el-input
          v-model="username"
          autocomplete="username"
          placeholder="Administrator"
          size="large"
        />
        <el-input
          v-model="password"
          type="password"
          show-password
          autocomplete="current-password"
          placeholder="Password"
          size="large"
        />
        <el-button native-type="submit" type="primary" size="large" :loading="loading"
          >Sign in</el-button
        >
      </form>
    </section>
  </div>
</template>
