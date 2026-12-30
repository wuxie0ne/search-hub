import { describe, expect, it } from "vitest";
import { duration, schedulePreview, time } from "../src/lib/proxy-schedule";

describe("public collection interval display", () => {
  it("shows actual intervals without rounding away minutes", () => {
    expect(duration(43200)).toBe("12 小时");
    expect(duration(5400)).toBe("90 分钟");
    expect(duration(300)).toBe("5 分钟");
    expect(duration(95)).toBe("95 秒");
  });
  it("previews saved seconds against a millisecond start timestamp even across midnight", () => {
    const start = new Date(2026, 11, 19, 23, 0).getTime();
    const expected = new Date(2026, 11, 20, 0, 30).getTime();
    expect(schedulePreview(start, 5400, false, start + 60_000)).toContain(time(expected));
    expect(schedulePreview(start, 5400, false, expected)).toContain("立即采集");
    expect(schedulePreview(start, 5400, true, expected)).toContain("本轮结束后");
  });
});
