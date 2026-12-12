import { normalizeNovelChapter } from "./novelHelpers.js";
import { sanitizeDownloadFilename } from "./sharedHelpers.js";

/** Format the active branch for a Markdown or plain-text download. */
export function formatNovelExport(novelState, format, useFormatted) {
  const view = novelState && typeof novelState === "object" ? novelState : {};
  const outFormat = format === "txt" ? "txt" : "md";
  const preferFormatted = Boolean(useFormatted);
  const title =
    (typeof view.title === "string" && view.title.trim()) || "Novel";
  const rawChapters = Array.isArray(view.chapters) ? view.chapters : [];
  const chapters = rawChapters
    .filter((ch) => ch && typeof ch === "object")
    .map((ch, idx) => normalizeNovelChapter(ch, idx))
    .sort((a, b) => a.number - b.number);
  const lines = outFormat === "txt" ? [title, ""] : [`# ${title}`, ""];

  if (typeof view.premise === "string" && view.premise.trim()) {
    const premise = view.premise.trim();
    if (outFormat === "txt") {
      lines.push(premise, "");
    } else {
      lines.push(`> ${premise.replace(/\n+/g, "\n> ")}`, "");
    }
  }

  for (const chapter of chapters) {
    const num = Number.isInteger(chapter.number) ? chapter.number : 0;
    const chTitle = chapter.title
      ? chapter.title
      : num === 0
        ? "Prologue"
        : `Chapter ${num}`;
    const heading = num === 0 ? chTitle : `${num}. ${chTitle}`;
    if (outFormat === "txt") {
      lines.push(heading, "");
    } else {
      lines.push(`## ${heading}`, "");
    }
    if (chapter.imageCaption) {
      lines.push(
        outFormat === "txt" ? `[${chapter.imageCaption}]` : `*${chapter.imageCaption}*`,
        "",
      );
    }
    const canonical = (chapter.cleanProse || chapter.prose || "").trim();
    const formatted = typeof chapter.displayProse === "string" ? chapter.displayProse.trim() : "";
    const body = preferFormatted && formatted ? formatted : canonical;
    if (body) {
      lines.push(body, "");
    }
  }

  return `${lines.join("\n").trimEnd()}\n`;
}

/** Download the reader's localized projection, leaving notification and view state to the caller. */
export function downloadNovelDocument(view, format, useFormatted) {
  const isText = format === "txt";
  const name = sanitizeDownloadFilename(view.title, "json").replace(/\.json$/i, isText ? ".txt" : ".md");
  const blob = new Blob([formatNovelExport(view, format, useFormatted)], {
    type: isText ? "text/plain;charset=utf-8" : "text/markdown;charset=utf-8",
  });
  const link = document.createElement("a");
  const url = URL.createObjectURL(blob);
  try {
    link.href = url;
    link.download = name;
    link.style.display = "none";
    document.body.appendChild(link);
    link.click();
  } finally {
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  return name;
}
