const MAX_ESTIMATE_DEPTH = 8;
const UNKNOWN_SIZE = 256;

/**
 * Best-effort, cycle-safe byte estimate for cache values.
 *
 * This is an accounting heuristic, not a serialization: it avoids JSON
 * stringify cost and never throws on functions, cycles, maps, or buffers.
 */
export function estimateBytes(value: unknown): number {
  return estimateValue(value, 0, new WeakSet<object>());
}

function estimateValue(value: unknown, depth: number, seen: WeakSet<object>): number {
  if (value === null || value === undefined) return 8;
  switch (typeof value) {
    case "string":
      return Buffer.byteLength(value);
    case "number":
      return 8;
    case "bigint":
      return 16;
    case "boolean":
      return 4;
    case "symbol":
      return 8;
    case "function":
      return 64;
    default:
      break;
  }

  const object = value as object;
  if (seen.has(object)) return 8;
  if (depth >= MAX_ESTIMATE_DEPTH) return UNKNOWN_SIZE;

  seen.add(object);
  const size = estimateObject(object, depth, seen);
  seen.delete(object);
  return size;
}

function estimateObject(object: object, depth: number, seen: WeakSet<object>): number {
  let size = 16;
  if (typeof ArrayBuffer !== "undefined" && object instanceof ArrayBuffer) {
    return object.byteLength;
  }
  if (typeof ArrayBuffer !== "undefined" && ArrayBuffer.isView(object)) {
    return object.byteLength;
  }
  if (object instanceof Date) return size + 8;
  if (Array.isArray(object)) {
    for (const item of object) size += 8 + estimateValue(item, depth + 1, seen);
    return size;
  }
  if (object instanceof Map) {
    for (const [key, item] of object) {
      size += estimateValue(key, depth + 1, seen) + estimateValue(item, depth + 1, seen);
    }
    return size;
  }
  if (object instanceof Set) {
    for (const item of object) size += estimateValue(item, depth + 1, seen);
    return size;
  }
  for (const [key, item] of Object.entries(object)) {
    size += Buffer.byteLength(key) + 8 + estimateValue(item, depth + 1, seen);
  }
  return size;
}
