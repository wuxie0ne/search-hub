export const PDF_WORKER_SOURCE = String.raw`
"use strict";
const { parentPort, workerData } = require("node:worker_threads");

function parseSelection(raw, pageCount) {
  var maxPages = workerData.maxPages;
  var limit = Math.min(pageCount, maxPages);
  if (raw === undefined || raw === null || String(raw).trim() === "") {
    var all = [];
    for (var i = 1; i <= limit; i++) all.push(i);
    return all;
  }
  var selected = new Set();
  var tokens = String(raw).split(/[\s,;]+/);
  for (var t = 0; t < tokens.length; t++) {
    var token = tokens[t];
    if (!token) continue;
    var range = /^(\d+)?\s*[-\u2013\u2014:]\s*(\d+)?$/.exec(token);
    if (range) {
      var start = range[1] ? parseInt(range[1], 10) : 1;
      var end = range[2] ? parseInt(range[2], 10) : pageCount;
      if (start > end) {
        var swap = start;
        start = end;
        end = swap;
      }
      if (start < 1) start = 1;
      if (end > pageCount) end = pageCount;
      for (var p = start; p <= end && selected.size < maxPages; p++) selected.add(p);
      continue;
    }
    if (!/^\d+$/.test(token)) {
      throw new Error("Invalid pages value. Use page numbers or ranges such as 1-3,5.");
    }
    if (selected.size >= maxPages) break;
    var single = parseInt(token, 10);
    if (single >= 1 && single <= pageCount) selected.add(single);
  }
  return Array.from(selected).sort(function (a, b) { return a - b; });
}

function isCjk(code) {
  return (
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef) ||
    (code >= 0x3000 && code <= 0x303f)
  );
}

function needsSpace(left, right) {
  if (!left || !right) return false;
  if (/\s$/.test(left) || /^\s/.test(right)) return false;
  var last = left.charCodeAt(left.length - 1);
  var first = right.charCodeAt(0);
  if (isCjk(last) && isCjk(first)) return false;
  if (/^[.,;:!?%)\]}\u3001\u3002\uff0c\uff1b\uff1a\uff1f\uff01\uff09\uff3d\uff5d]/.test(right)) return false;
  if (/[(\[{\u3008\u300a\u300c\u300e\u3010\uff08\uff3b\uff5b]$/.test(left)) return false;
  return true;
}

function renderText(items) {
  var lines = [];
  var line = "";
  for (var i = 0; i < items.length; i++) {
    var item = items[i];
    if (!item || typeof item.str !== "string") continue;
    var value = item.str;
    if (value) {
      if (line && needsSpace(line, value)) line += " ";
      line += value;
    }
    if (item.hasEOL) {
      lines.push(line.replace(/[ \t]+$/g, ""));
      line = "";
    }
  }
  if (line) lines.push(line.replace(/[ \t]+$/g, ""));
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

(async function () {
  try {
    var pdfjs = await import(workerData.pdfjsUrl);
    var loadingTask = pdfjs.getDocument({
      data: new Uint8Array(workerData.data),
      isEvalSupported: false,
      disableFontFace: true,
      disableAutoFetch: true,
      disableStream: true,
      useSystemFonts: false,
      useWorkerFetch: false,
      isOffscreenCanvasSupported: false,
      verbosity: 0
    });
    var document = await loadingTask.promise;
    try {
      var pageCount = document.numPages;
      var selection = parseSelection(workerData.pages, pageCount);
      var title;
      try {
        var metadata = await document.getMetadata();
        var rawTitle = metadata && metadata.info && metadata.info.Title;
        if (typeof rawTitle === "string") {
          var cleanedTitle = rawTitle.replace(/\s+/g, " ").trim().slice(0, 300);
          if (cleanedTitle) title = cleanedTitle;
        }
      } catch (metadataError) {}
      var chunks = [];
      var pagesRead = [];
      var length = 0;
      for (var i = 0; i < selection.length; i++) {
        var pageNumber = selection[i];
        if (pageNumber < 1 || pageNumber > pageCount) continue;
        var page = await document.getPage(pageNumber);
        try {
          var textContent = await page.getTextContent({
            includeMarkedContent: false,
            disableNormalization: false
          });
          var text = renderText(textContent.items);
          if (!text) {
            pagesRead.push(pageNumber);
            continue;
          }
          var separator = chunks.length ? "\n\n" : "";
          var available = workerData.maxChars - length - separator.length;
          if (available <= 0) break;
          var clipped = text.length > available ? text.slice(0, available) : text;
          if (/[\uD800-\uDBFF]$/.test(clipped)) clipped = clipped.slice(0, -1);
          if (!clipped) break;
          chunks.push(clipped);
          length += separator.length + clipped.length;
          pagesRead.push(pageNumber);
          if (clipped.length !== text.length) break;
        } finally {
          page.cleanup();
        }
      }
      parentPort.postMessage({
        ok: true,
        content: chunks.join("\n\n"),
        pageCount: pageCount,
        pagesRead: pagesRead,
        title: title || undefined
      });
    } finally {
      await loadingTask.destroy().catch(function () {});
    }
  } catch (error) {
    var message = error && typeof error.message === "string" && error.message
      ? error.message
      : "PDF text extraction failed.";
    parentPort.postMessage({ ok: false, error: message.slice(0, 300) });
  }
})();
`;
