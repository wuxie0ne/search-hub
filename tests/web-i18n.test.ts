import { afterEach, describe, expect, it } from "vitest";

import { currentLocale, setLocale, t } from "../apps/web/src/i18n";

describe("web localization", () => {
  afterEach(() => setLocale("zh-CN"));

  it("switches navigation and interactive labels between Chinese and English", () => {
    expect(currentLocale.value).toBe("zh-CN");
    expect(t("概览")).toBe("概览");

    setLocale("en-US");

    expect(currentLocale.value).toBe("en-US");
    expect(t("概览")).toBe("Overview");
    expect(t("添加 Key")).toBe("Add key");
    expect(t("查看密钥")).toBe("View key");
    expect(t("Streamable HTTP MCP 地址")).toBe("Streamable HTTP MCP endpoint");
  });

  it("interpolates localized dynamic messages", () => {
    setLocale("en-US");

    expect(t("{count} 次请求", { count: 12 })).toBe("12 requests");
  });
});
