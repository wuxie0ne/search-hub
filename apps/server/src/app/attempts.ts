/** New records count adapter invocations. Older logs only describe route outcomes. */
export function adapterCalls(item: unknown): number {
  if (!item || typeof item !== "object") return 0;
  const { calls, status, errorCode, errorMessage } = item as Record<string, unknown>;
  if (typeof calls === "number" && Number.isSafeInteger(calls) && calls >= 0) return calls;
  if (
    errorCode === "configuration" ||
    errorCode === "unsupported_filters" ||
    errorMessage === "Aborted while waiting for a concurrency slot"
  )
    return 0;
  if (status === "skipped") return errorCode === "timeout" ? 1 : 0;
  return status === "success" || status === "failure" || status === "timeout" || status === "empty"
    ? 1
    : 0;
}

export function countCalls(records: readonly unknown[]) {
  return records.reduce<number>((sum, record) => sum + adapterCalls(record), 0);
}
