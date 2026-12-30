export interface Collection {
  mode: "public" | "custom" | "off";
  intervalSeconds: number;
  refreshing: boolean;
  refreshFailed: boolean;
  lastAttemptAt: number | null;
  lastSuccessAt: number | null;
  nextRefreshAt: number | null;
  sources: { name: string; count: number | null; checked?: number; passed?: number }[];
  checkTotal: number;
  checked: number;
  passed: number;
}
export function duration(seconds: number) {
  if (seconds % 3600 === 0) return seconds / 3600 + " 小时";
  if (seconds % 60 === 0) return seconds / 60 + " 分钟";
  return seconds + " 秒";
}
export function time(ts: number | null) {
  return ts
    ? new Date(ts).toLocaleString("zh-CN", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hour12: false
      })
    : "—";
}

export function schedulePreview(
  lastAttemptAt: number | null,
  seconds: number,
  refreshing: boolean,
  now = Date.now()
) {
  const next = lastAttemptAt === null ? now : lastAttemptAt + seconds * 1000;
  if (next <= now)
    return refreshing ? "本轮结束后将开始下一轮。" : "新间隔已到，保存后将立即采集。";
  return "下次采集预计在 " + time(next) + "。";
}
