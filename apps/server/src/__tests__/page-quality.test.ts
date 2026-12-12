import { describe, expect, it } from "vitest";
import {
  assessHtmlQuality,
  assessMarkdownQuality,
  isBlockingQualityNote
} from "../security/page-quality.js";

const page = (body: string, head = "") =>
  `<!doctype html><html><head><title>Doc</title>${head}</head><body>${body}</body></html>`;

describe("page quality assessment", () => {
  it("keeps real technical documentation free of false positives", () => {
    const html = page(
      `<main>
        <h1>Authentication guide</h1>
        <p>Sign in to continue reading is the sentence this page explains. We value your privacy and use cookies.</p>
        <p>Subscribe to the newsletter for release notes. This page is for subscribers of the docs channel only.</p>
        <pre><code>curl https://api.example.com/login</code></pre>
        <pre><code>POST /captcha/verify</code></pre>
        <script>window.__DOCS__ = { version: 3 };</script>
        <script>console.log("docs");</script>
      </main>`
    );
    const assessment = assessHtmlQuality(
      html,
      "# Authentication guide\n\nSign in to continue reading is explained here.\n\n```sh\ncurl https://api.example.com/login\n```\n\n```sh\nPOST /captcha/verify\n```"
    );
    expect(assessment.obstruction).toBeUndefined();
    expect(assessment.notes).toEqual([]);
  });

  it("flags a real CAPTCHA challenge with an actionable machine code", () => {
    const html = page(
      `<div class="cf-browser-verification"><h1>Just a moment...</h1>
        <p>Enable JavaScript and cookies to continue. Checking your browser before accessing example.com.</p>
        <script src="https://challenges.cloudflare.com/turnstile/v0/api.js"></script>
      </div>`
    );
    const assessment = assessHtmlQuality(
      html,
      "## Just a moment...\n\nEnable JavaScript and cookies to continue."
    );
    expect(assessment.obstruction).toBe("captcha");
    expect(assessment.notes[0]?.code).toBe("captcha_challenge");
    expect(assessment.notes[0]?.message).toMatch(/official API|archived copy/i);
    expect(assessment.notes.every(isBlockingQualityNote)).toBe(true);
  });

  it("detects login walls only when sign-in is actually required", () => {
    const wall = assessHtmlQuality(
      page(
        `<form action="/session"><h1>Sign in to continue</h1><input type="password" name="pw"></form>`,
        ""
      ),
      "## Sign in to continue"
    );
    expect(wall.obstruction).toBe("login");
    expect(wall.notes[0]?.code).toBe("login_required");
    expect(wall.notes[0]?.message).toMatch(/does not bypass authentication/i);

    const docs = assessHtmlQuality(
      page(
        `<main><h1>Password hashing</h1><p>Users store a password input in their own login form.</p></main>`
      ),
      "## Password hashing\n\nUsers store a password input in their own login form."
    );
    expect(docs.obstruction).toBeUndefined();
  });

  it("detects paywalls but not ordinary long-form mentions", () => {
    const walled = assessHtmlQuality(
      page(
        `<article><h1>Analysis</h1><p>Subscribe to continue reading this premium content.</p></article>`
      ),
      "## Analysis\n\nSubscribe to continue reading this premium content."
    );
    expect(walled.obstruction).toBe("paywall");
    expect(walled.notes[0]?.code).toBe("paywall_detected");

    const docs = assessHtmlQuality(
      page(
        `<main><h1>Billing API</h1><p>This endpoint reserves content for members.</p><pre><code>GET /v1/premium</code></pre><pre><code>GET /v1/free</code></pre></main>`
      ),
      "## Billing API\n\nThis endpoint reserves content for members.\n\n```\nGET /v1/premium\n```\n\n```\nGET /v1/free\n```"
    );
    expect(docs.obstruction).toBeUndefined();
  });

  it("flags an empty JavaScript shell and marks it recoverable", () => {
    const html = page(
      `<div id="root"></div><noscript>You need to enable JavaScript to run this app.</noscript>
       <script src="/static/js/main.1.js"></script><script src="/static/js/vendor.2.js"></script>`,
      `<script>window.__NEXT_DATA__ = {}</script>`
    );
    const assessment = assessHtmlQuality(html, "");
    expect(assessment.obstruction).toBe("javascript_shell");
    expect(assessment.notes.map((note) => note.code)).toEqual([
      "javascript_shell",
      "thin_extraction"
    ]);
    expect(assessment.notes.every((note) => !isBlockingQualityNote(note))).toBe(true);
  });

  it("flags broken or boilerplate-only pages", () => {
    const denied = assessHtmlQuality(
      page(`<main><h1>Access denied</h1></main>`),
      "## Access denied"
    );
    expect(denied.obstruction).toBe("boilerplate");
    expect(denied.notes[0]?.code).toBe("boilerplate_content");
    expect(denied.notes[0]?.message).toMatch(/printable|AMP|API URL/i);

    const banner = assessHtmlQuality(
      page(
        `<div>We use cookies. Manage cookies. Accept all. Privacy policy. Terms of service. Cookie consent.</div>`
      ),
      "We use cookies. Manage cookies. Accept all. Privacy policy. Terms of service. Cookie consent."
    );
    expect(banner.obstruction).toBe("boilerplate");
  });

  it("rejects unusable processor output and accepts genuine rendered text", () => {
    const rejected = assessMarkdownQuality(
      "## Sign in\n\nSign in to continue reading this article. Subscribe to continue reading."
    );
    expect(rejected.obstruction).toBe("login");
    expect(rejected.notes[0]?.code).toBe("login_required");

    const captcha = assessMarkdownQuality("Checking your browser. Please complete the captcha.");
    expect(captcha.obstruction).toBe("captcha");

    const accepted = assessMarkdownQuality(
      `# Rate limits\n\nEach token allows 60 requests per minute.\n\n${"Detailed behaviour. ".repeat(20)}`,
      5_000
    );
    expect(accepted.obstruction).toBeUndefined();
    expect(accepted.notes).toEqual([]);
    const jsOnly = assessMarkdownQuality("", 5_000);
    expect(jsOnly.notes).toEqual([]);
  });
});
