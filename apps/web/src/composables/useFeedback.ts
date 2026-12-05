import { ref } from "vue";

export interface ToastItem {
  id: number;
  tone: "success" | "error" | "info";
  message: string;
}

interface ConfirmState {
  open: boolean;
  title: string;
  message: string;
  confirmLabel: string;
  resolve: ((accepted: boolean) => void) | null;
}

const toasts = ref<ToastItem[]>([]);
const confirmState = ref<ConfirmState>({
  open: false,
  title: "确认操作",
  message: "",
  confirmLabel: "确认",
  resolve: null
});

let nextId = 1;

function pushToast(tone: ToastItem["tone"], message: string) {
  const id = nextId++;
  toasts.value = [...toasts.value.slice(-4), { id, tone, message }];
  window.setTimeout(() => {
    toasts.value = toasts.value.filter((t) => t.id !== id);
  }, 3200);
}

export const toast = {
  success(message: string) {
    pushToast("success", message);
  },
  error(message: string) {
    pushToast("error", message);
  },
  info(message: string) {
    pushToast("info", message);
  }
};

export function askConfirm(
  message: string,
  title = "确认操作",
  confirmLabel = "确认删除"
): Promise<boolean> {
  return new Promise((resolve) => {
    confirmState.value = {
      open: true,
      title,
      message,
      confirmLabel,
      resolve
    };
  });
}

export function resolveConfirm(accepted: boolean) {
  const resolver = confirmState.value.resolve;
  confirmState.value = { ...confirmState.value, open: false, resolve: null };
  resolver?.(accepted);
}

export function useFeedbackState() {
  return { toasts, confirmState, resolveConfirm };
}
