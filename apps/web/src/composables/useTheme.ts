import { ref } from "vue";

type Theme = "light" | "dark";

const STORAGE_KEY = "searchhub_theme";

function readInitialTheme(): Theme {
  if (typeof window === "undefined") return "dark";
  const saved = window.localStorage.getItem(STORAGE_KEY);
  if (saved === "light" || saved === "dark") return saved;
  return window.matchMedia?.("(prefers-color-scheme: light)").matches ? "light" : "dark";
}

const theme = ref<Theme>(readInitialTheme());

function applyTheme(value: Theme) {
  if (typeof document !== "undefined") {
    document.documentElement.dataset.theme = value;
  }
  if (typeof window !== "undefined") {
    window.localStorage.setItem(STORAGE_KEY, value);
  }
}

applyTheme(theme.value);

export function useTheme() {
  function toggleTheme() {
    theme.value = theme.value === "dark" ? "light" : "dark";
    applyTheme(theme.value);
  }

  return {
    theme,
    toggleTheme
  };
}
