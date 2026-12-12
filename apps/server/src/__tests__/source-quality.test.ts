import { describe, expect, it } from "vitest";
import { normalizeUrl } from "../core/normalizer.js";
import { classifySource } from "../core/source-quality.js";
import type { SearchResult } from "../core/types.js";

function mk(title: string, url: string, snippet = ""): SearchResult {
  return {
    title,
    url,
    normalizedUrl: normalizeUrl(url) ?? url,
    snippet,
    providers: ["tavily"]
  };
}

describe("classifySource", () => {
  it("marks project-specific official domains as official", () => {
    expect(
      classifySource(
        "React use hook official documentation",
        mk("use – React", "https://react.dev/reference/react/use")
      )
    ).toBe("official");
    expect(
      classifySource(
        "Vue 3 router setup guide",
        mk("Router guide", "https://router.vuejs.org/guide/")
      )
    ).toBe("official");
    expect(
      classifySource(
        "python os module docs",
        mk("os — Python docs", "https://docs.python.org/3/library/os.html")
      )
    ).toBe("official");
    expect(
      classifySource(
        "vite config server port",
        mk("Server options", "https://vite.dev/config/server-options")
      )
    ).toBe("official");
  });

  it("stays conservative when the query does not name the project", () => {
    expect(
      classifySource("best coffee brewing ratio", mk("net", "https://nodejs.org/api/net.html"))
    ).toBe("other");
    expect(
      classifySource("coffee brewing ratio", mk("net", "https://nodejs.org/api/net.html"))
    ).toBe("other");
  });

  it("does not promote lookalike third-party pages to official", () => {
    expect(
      classifySource(
        "React hooks documentation",
        mk("React hooks", "https://medium.com/@dev/react-hooks")
      )
    ).toBe("aggregator");
    expect(
      classifySource(
        "React hooks documentation",
        mk("React hooks", "https://randomblog.example/react-hooks")
      )
    ).toBe("other");
    expect(
      classifySource(
        "React hooks documentation",
        mk("React hooks", "https://react-tutorials.example/hooks")
      )
    ).toBe("other");
  });

  it("classifies code hosting as repository and its issue tracker as community", () => {
    expect(classifySource("hono routing", mk("hono", "https://github.com/honojs/hono"))).toBe(
      "repository"
    );
    expect(
      classifySource(
        "hono routing",
        mk("src/index.ts", "https://github.com/honojs/hono/blob/main/src/index.ts")
      )
    ).toBe("repository");
    expect(classifySource("fix", mk("hono", "https://gitlab.com/group/hono/-/tree/main"))).toBe(
      "repository"
    );
    expect(classifySource("snippet", mk("gist", "https://gist.github.com/alex/abc123"))).toBe(
      "repository"
    );
    expect(
      classifySource("middleware", mk("Issue #12", "https://github.com/honojs/hono/issues/12"))
    ).toBe("community");
    expect(
      classifySource("discussion", mk("Discussion", "https://github.com/honojs/hono/discussions/7"))
    ).toBe("community");
    expect(classifySource("bug", mk("Issue", "https://gitlab.com/group/hono/-/issues/42"))).toBe(
      "community"
    );
  });

  it("classifies Q&A sites and forums as community", () => {
    expect(
      classifySource(
        "nodejs ENOENT",
        mk("ENOENT", "https://stackoverflow.com/questions/123/enoent")
      )
    ).toBe("community");
    expect(
      classifySource(
        "openai rate limits",
        mk("Rate limits", "https://community.openai.com/t/rate-limits")
      )
    ).toBe("community");
    expect(
      classifySource(
        "hono middleware",
        mk("Middleware", "https://www.reddit.com/r/hono/comments/abc")
      )
    ).toBe("community");
  });

  it("classifies aggregators, content farms, and mirrors as aggregator", () => {
    expect(classifySource("react hooks", mk("Hooks", "https://medium.com/@dev/hooks"))).toBe(
      "aggregator"
    );
    expect(
      classifySource(
        "python list sort",
        mk("Sort list", "https://www.geeksforgeeks.org/python-list-sort/")
      )
    ).toBe("aggregator");
    expect(
      classifySource("hono source", mk("hono mirror", "https://gitcode.com/gh_mirrors/ho/hono"))
    ).toBe("aggregator");
    expect(classifySource("design", mk("Pin", "https://www.pinterest.com/pin/123"))).toBe(
      "aggregator"
    );
    expect(classifySource("docs", mk("Scraped", "https://docs.example.org/mirror/react"))).toBe(
      "aggregator"
    );
  });

  it("honours a pre-classified sourceKind and never throws on bad URLs", () => {
    const preset: SearchResult = {
      ...mk("useState", "https://unrelated.example/useState"),
      sourceKind: "official"
    };
    expect(classifySource("React useState", preset)).toBe("official");
    expect(classifySource("React useState", mk("broken", "not a url"))).toBe("other");
  });
});
