import { load } from "cheerio";
import type { FetchQualityNote } from "../core/types.js";

/** Notes that mean the page itself is inaccessible. Never re-request these through a renderer. */
export const BLOCKING_QUALITY_CODES: ReadonlySet<string> = new Set([
  "captcha_challenge",
  "login_required",
  "paywall_detected"
]);

/** Notes that may be recovered by the configured extract/render processor. */
export const RECOVERABLE_QUALITY_CODES: ReadonlySet<string> = new Set([
  "javascript_shell",
  "boilerplate_content"
]);

export type PageObstruction = "captcha" | "login" | "paywall" | "javascript_shell" | "boilerplate";

export interface PageAssessment {
  readonly obstruction?: PageObstruction;
  readonly notes: readonly FetchQualityNote[];
}

export function isBlockingQualityNote(note: FetchQualityNote): boolean {
  return BLOCKING_QUALITY_CODES.has(note.code);
}

const CAPTCHA_MARKER =
  /(?:g-recaptcha|h-captcha|hcaptcha|cf-turnstile|challenges\.cloudflare\.com|recaptcha\/api|arkoselabs|px-captcha|datadome)/i;

const CAPTCHA_TEXT =
  /(?:verify (?:that )?you are (?:a )?human|are you a robot|complete the (?:security )?(?:check|captcha)|checking your browser|unusual traffic|enable javascript and cookies to continue|please (?:verify|complete) (?:the )?(?:captcha|challenge)|bot detection|请完成.{0,4}(?:验证|校验)|人机验证|访问(?:过于)?频繁)/i;

const LOGIN_TEXT =
  /(?:sign in to (?:continue|view|read|see|access)|log ?in to (?:continue|view|read|see|access)|(?:you must|you need to) (?:be )?(?:logged|signed) in|please (?:sign|log) in|create an? (?:free )?account to (?:continue|read|view)|登录后(?:查看|继续|阅读)|请先登录)/i;

const PAYWALL_TEXT =
  /(?:subscribe to (?:continue|read|keep reading)|subscribers?[- ]only|already a subscriber|this (?:article|story|content|post) is (?:for|reserved for|available to) (?:subscribers|members)|premium content|to continue reading|start your (?:free )?trial to read|订阅后(?:继续|查看)|付费(?:阅读|内容))/i;

const BOILERPLATE =
  /(?:cookie|consent|privacy policy|terms of service|all rights reserved|advertis\w*|newsletter|skip to (?:main )?content|accept all|manage (?:preferences|cookies)|enable javascript|access denied|403 forbidden|page not found|service unavailable)/gi;

const ERROR_ONLY =
  /^(?:access denied|403 forbidden|404|404 not found|page not found|service unavailable|something went wrong|request blocked|you (?:do not|don't) have permission)\b/i;

const JS_HINT = /\b(?:javascript|js)\b.{0,40}(?:enable|required|disabled)/i;

const THIN_MESSAGE =
  "Little readable text was extracted. Try a raw/API URL or search for an authoritative copy.";

const MESSAGES: Record<PageObstruction, string> = {
  captcha:
    "This page is a CAPTCHA or bot challenge, not content. Use the official API, a search snippet, or an archived copy; automated challenges are never solved.",
  login:
    "This page requires sign-in. SearchHub does not bypass authentication; use a public copy, an official API, or an authenticated source you control.",
  paywall:
    "This page is paywalled. Use an open-access copy, the publisher's API, or a search snippet instead of attempting to bypass the wall.",
  javascript_shell:
    "The page renders its content in the browser. Configure an extract/render endpoint for recovery, or fetch an API/raw source.",
  boilerplate:
    "Only navigation, consent, or error boilerplate was extracted. Try the printable, AMP, or API URL, or search for an authoritative copy."
};

function normalize(text: string): string {
  return text
    .replace(/[\u200B-\u200D\uFEFF]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function obstructionNote(obstruction: PageObstruction): FetchQualityNote {
  const code = {
    captcha: "captcha_challenge",
    login: "login_required",
    paywall: "paywall_detected",
    javascript_shell: "javascript_shell",
    boilerplate: "boilerplate_content"
  }[obstruction];
  return { code, message: MESSAGES[obstruction] };
}

function boilerplateOnly(text: string): boolean {
  if (!text || text.length > 700) return false;
  if (ERROR_ONLY.test(text)) return true;
  const matches = text.match(BOILERPLATE)?.length ?? 0;
  if (matches < 2) return false;
  const remaining = text
    .replace(BOILERPLATE, " ")
    .split(/\s+/)
    .filter((word) => word.length > 2);
  return remaining.length < 25;
}

interface ContentSignals {
  readonly text: string;
  readonly markdown: string;
  readonly title?: string;
  readonly htmlBytes: number;
  readonly passwordFields?: number;
  readonly codeBlocks?: number;
  readonly headings?: number;
  readonly scriptCount?: number;
  readonly frameworkRoot?: boolean;
  readonly noscriptHint?: string;
  readonly captchaMarker?: boolean;
}

function assessContent(signals: ContentSignals): PageAssessment {
  const text = signals.text;
  const haystack = `${signals.title ?? ""} ${text}`;
  const technical =
    ((signals.codeBlocks ?? 0) >= 2 || (signals.headings ?? 0) >= 3) && text.length >= 240;

  let obstruction: PageObstruction | undefined;
  if (!technical) {
    const captchaText = CAPTCHA_TEXT.test(haystack);
    const captcha =
      signals.captchaMarker === true
        ? captchaText || text.length < 120
        : captchaText && text.length > 0 && text.length < 1200;
    const login =
      LOGIN_TEXT.test(haystack) && ((signals.passwordFields ?? 0) > 0 || text.length < 800);
    const paywall = PAYWALL_TEXT.test(haystack) && text.length < 3000;
    const shell =
      text.length < 200 &&
      signals.markdown.trim().length < 240 &&
      signals.htmlBytes >= 256 &&
      (signals.frameworkRoot === true ||
        JS_HINT.test(signals.noscriptHint ?? "") ||
        (signals.scriptCount ?? 0) >= 6);

    if (captcha) obstruction = "captcha";
    else if (login) obstruction = "login";
    else if (paywall) obstruction = "paywall";
    else if (shell) obstruction = "javascript_shell";
    else if (boilerplateOnly(text)) obstruction = "boilerplate";
  }

  if (!obstruction) return { notes: [] };
  const notes: FetchQualityNote[] = [obstructionNote(obstruction)];
  if (obstruction === "javascript_shell" && signals.markdown.trim().length < 120) {
    notes.push({ code: "thin_extraction", message: THIN_MESSAGE });
  }
  return { obstruction, notes };
}

/** Inspect a raw HTML response together with the Markdown extracted from it. */
export function assessHtmlQuality(rawHtml: string, markdown: string): PageAssessment {
  const $ = load(rawHtml);
  const title = $("title").first().text().trim() || undefined;
  const passwordFields = $('input[type="password"]').length;
  const codeBlocks = $("pre, code").length;
  const headings = $("h1, h2, h3, h4").length;
  const scriptCount = $("script").length;
  const frameworkRoot = $("#root, #app, #__next, #___gatsby, [data-reactroot]").length > 0;
  const noscriptHint = $("noscript").text();
  const captchaMarker = CAPTCHA_MARKER.test(rawHtml);
  $("script, style, noscript, template, svg").remove();
  const text = normalize($("body").text() || $.root().text());
  return assessContent({
    text,
    markdown,
    ...(title ? { title } : {}),
    htmlBytes: Buffer.byteLength(rawHtml, "utf8"),
    passwordFields,
    codeBlocks,
    headings,
    scriptCount,
    frameworkRoot,
    noscriptHint,
    captchaMarker
  });
}

/** Re-check content returned by an optional extract/render processor before accepting it. */
export function assessMarkdownQuality(markdown: string, htmlBytes = 0): PageAssessment {
  const codeBlocks = Math.floor((markdown.match(/^```/gm)?.length ?? 0) / 2);
  return assessContent({
    text: normalize(markdown.replace(/```[\s\S]*?```/g, " ")),
    markdown,
    htmlBytes,
    codeBlocks,
    headings: markdown.match(/^#{1,6} /gm)?.length ?? 0
  });
}
