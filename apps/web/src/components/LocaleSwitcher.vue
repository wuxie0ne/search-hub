<script setup lang="ts">
import { currentLocale, setLocale, t } from "@/i18n";
</script>

<template>
  <div class="locale-switcher" role="group" :aria-label="t('界面语言')">
    <button
      type="button"
      :class="{ active: currentLocale === 'zh-CN' }"
      :aria-pressed="currentLocale === 'zh-CN'"
      @click="setLocale('zh-CN')"
    >
      中文
    </button>
    <button
      type="button"
      :class="{ active: currentLocale === 'en-US' }"
      :aria-pressed="currentLocale === 'en-US'"
      @click="setLocale('en-US')"
    >
      EN
    </button>
  </div>
</template>
