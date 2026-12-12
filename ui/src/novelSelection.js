import { computed, onBeforeUnmount, onMounted, watch } from "vue";
import {
  buildOffsetParagraphs,
  splitNovelProseParagraphs,
  splitParagraphSegments,
  utf16OffsetToCodePoint,
} from "./novelHelpers.js";

function resolveArticleSelectionRange(articleEl, range) {
  if (!articleEl || !range || range.collapsed) return null;
  const paraEls = [...articleEl.querySelectorAll("[data-para-start]")];
  if (!paraEls.length) return null;

  let minStart = Infinity;
  let maxEnd = -1;

  for (const paraEl of paraEls) {
    const baseStart = Number(paraEl.getAttribute("data-para-start")) || 0;
    let cursor = baseStart;

    const visit = (node) => {
      if (node.nodeType === 3) {
        const len = node.nodeValue ? node.nodeValue.length : 0;
        const previewMark =
          typeof node.parentElement?.closest === "function"
            ? node.parentElement.closest("mark.is-preview[data-orig-start][data-orig-end]")
            : null;
        if (len > 0) {
          let c0 = 1;
          let c1 = -1;
          try {
            c0 = range.comparePoint(node, 0);
            c1 = range.comparePoint(node, len);
          } catch {
            c0 = 1;
            c1 = -1;
          }
          if (c0 <= 0 && c1 >= 0) {
            const localStart =
              c0 === 0 ? 0 : Math.max(0, Math.min(len, range.startOffset));
            const localEnd =
              c1 === 0 ? len : Math.max(0, Math.min(len, range.endOffset));
            if (localEnd > localStart) {
              let spanStart;
              let spanEnd;
              if (previewMark) {
                const origStart = Number(previewMark.getAttribute("data-orig-start")) || cursor;
                const origEnd = Number(previewMark.getAttribute("data-orig-end")) || origStart;
                spanStart = Math.round(origStart + ((origEnd - origStart) * localStart) / len);
                spanEnd = Math.round(origStart + ((origEnd - origStart) * localEnd) / len);
              } else {
                spanStart = cursor + localStart;
                spanEnd = cursor + localEnd;
              }
              if (spanEnd > spanStart) {
                minStart = Math.min(minStart, spanStart);
                maxEnd = Math.max(maxEnd, spanEnd);
              }
            }
          }
        }
        if (!previewMark) {
          cursor += len;
        }
        return;
      }

      if (node.nodeType === 1) {
        const isPreviewMark =
          typeof node.matches === "function" &&
          node.matches("mark.is-preview[data-orig-start][data-orig-end]");
        for (let i = 0; i < node.childNodes.length; i += 1) {
          visit(node.childNodes[i]);
        }
        if (isPreviewMark) {
          const origEnd = Number(node.getAttribute("data-orig-end"));
          if (Number.isFinite(origEnd)) {
            cursor = origEnd;
          }
        }
      }
    };

    visit(paraEl);
  }

  return maxEnd > minStart ? { start: minStart, end: maxEnd } : null;
}

export function selectionLockSignature(lock) {
  if (!lock) return "";
  return JSON.stringify([
    lock.number,
    lock.start,
    lock.end,
    lock.selectedText,
    lock.variantId || "",
  ]);
}

// Do not subscribe to chapter or revision data while the studio is closed.
export function watchLockedSelection({
  selectionLock, chapters, activeVariantIdForChapter, isChapterFormatted, clearSelectionStudio,
}) {
  return watch(
    () => {
      const lock = selectionLock.value;
      if (!lock) return true;
      const chapter = chapters.value.find((item) => item.number === lock.number);
      if (!chapter || isChapterFormatted(chapter)) return false;
      if ((lock.variantId ?? null) !== activeVariantIdForChapter(lock.number)) return false;
      const text = chapter.cleanProse || chapter.prose || "";
      return text.slice(lock.start, lock.end) === lock.selectedText;
    },
    (valid) => {
      if (!valid) clearSelectionStudio();
    },
    { immediate: true },
  );
}

export function useNovelSelection({
  chapters, revision, stageEl, composerLocked, runtimeActive,
  applyDisplayRegex, rawEditMode, selectionLock, selectionPreviewText,
}) {
  let selectionDebounceTimer = null;

  function activeVariantIdForChapter(chapterNumber) {
    const rev = revision.value;
    if (!rev || rev.sceneNumber !== chapterNumber || !Array.isArray(rev.variants)) {
      return null;
    }
    const active =
      rev.variants.find((v) => v.index === rev.activeIndex) || rev.variants[rev.activeIndex];
    return typeof active?.id === "string" && active.id ? active.id : null;
  }

  function isChapterFormatted(chapter) {
    return Boolean(
      chapter &&
        applyDisplayRegex.value &&
        !rawEditMode.value &&
        typeof chapter.displayProse === "string",
    );
  }

  function formattedChapterParagraphs(chapter) {
    if (!chapter || typeof chapter.displayProse !== "string") return [];
    const paras = splitNovelProseParagraphs(chapter.displayProse);
    if (paras.length) return paras;
    return chapter.displayProse.trim() ? [chapter.displayProse] : [];
  }

  function setRawEditMode(nextRaw) {
    rawEditMode.value = Boolean(nextRaw);
  }

  function chapterParagraphs(chapter) {
    return buildOffsetParagraphs(chapter.cleanProse || chapter.prose || "");
  }

  // Resolve the first preview paragraph once per lock, not once per paragraph rendered.
  const firstTouchedStart = computed(() => {
    const lock = selectionLock.value;
    if (!lock || typeof selectionPreviewText.value !== "string") return -1;
    const chapter = chapters.value.find((item) => item.number === lock.number);
    if (!chapter) return -1;
    const first = chapterParagraphs(chapter).find((p) => p.end > lock.start && p.start < lock.end);
    return first ? first.start : -1;
  });

  function paragraphSegments(chapter, paragraph) {
    return splitParagraphSegments(
      paragraph,
      selectionLock.value,
      selectionPreviewText.value,
      chapter.number,
      firstTouchedStart.value,
    );
  }

  function lockSelectionSpan(chapterNumber, start, end) {
    if (composerLocked.value || !runtimeActive.value) return false;
    const chapter = chapters.value.find((c) => c.number === chapterNumber);
    if (!chapter || isChapterFormatted(chapter)) return false;
    const cleanProse = chapter.cleanProse || chapter.prose || "";
    const lo = Math.max(0, Math.min(start, end));
    const hi = Math.min(cleanProse.length, Math.max(start, end));
    const selectedText = cleanProse.slice(lo, hi);
    if (hi - lo < 2 || selectedText.trim().length < 2) return false;
    selectionLock.value = {
      number: chapterNumber,
      start: lo,
      end: hi,
      cpStart: utf16OffsetToCodePoint(cleanProse, lo),
      cpEnd: utf16OffsetToCodePoint(cleanProse, hi),
      selectedText,
      variantId: activeVariantIdForChapter(chapterNumber),
    };
    selectionPreviewText.value = null;
    return true;
  }

  function handleStageSelection() {
    if (composerLocked.value || !runtimeActive.value || !stageEl.value) return;
    const sel =
      typeof window !== "undefined" && typeof window.getSelection === "function"
        ? window.getSelection()
        : null;
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return;
    const range = sel.getRangeAt(0);
    const articles = [...stageEl.value.querySelectorAll("article[data-chapter-number]")];
    const matches = [];
    for (const articleEl of articles) {
      const chNum = Number(articleEl.getAttribute("data-chapter-number"));
      if (!Number.isInteger(chNum)) continue;
      const targetChapter = chapters.value.find((c) => c.number === chNum);
      if (isChapterFormatted(targetChapter)) continue;
      const span = resolveArticleSelectionRange(articleEl, range);
      if (span) {
        matches.push({ chNum, start: span.start, end: span.end, articleEl });
      }
    }
    if (!matches.length) return;
    let target = matches[0];
    if (matches.length > 1) {
      const startInArticle = matches.find((m) => m.articleEl.contains(range.startContainer));
      if (!startInArticle) return;
      target = startInArticle;
    }
    lockSelectionSpan(target.chNum, target.start, target.end);
  }

  function onDocumentMouseUp(event) {
    const target = event?.target;
    if (
      target &&
      typeof target.closest === "function" &&
      target.closest('[data-testid="kt-rp-selection-studio"]')
    ) {
      return;
    }
    if (selectionDebounceTimer !== null) {
      clearTimeout(selectionDebounceTimer);
    }
    selectionDebounceTimer = setTimeout(() => {
      selectionDebounceTimer = null;
      handleStageSelection();
    }, 0);
  }

  function onDocumentKeyUp(event) {
    const target = event?.target;
    if (
      target &&
      typeof target.closest === "function" &&
      target.closest('[data-testid="kt-rp-selection-studio"]')
    ) {
      return;
    }
    if (event?.key === "Shift" || String(event?.key || "").startsWith("Arrow")) {
      handleStageSelection();
    }
  }

  function clearSelectionStudio() {
    selectionLock.value = null;
    selectionPreviewText.value = null;
  }

  function updateSelectionPreview(nextText) {
    selectionPreviewText.value = typeof nextText === "string" ? nextText : null;
  }

  watchLockedSelection({
    selectionLock, chapters, activeVariantIdForChapter, isChapterFormatted, clearSelectionStudio,
  });

  onMounted(() => {
    if (typeof document === "undefined") return;
    document.addEventListener("mouseup", onDocumentMouseUp);
    document.addEventListener("keyup", onDocumentKeyUp);
  });

  onBeforeUnmount(() => {
    if (selectionDebounceTimer !== null) clearTimeout(selectionDebounceTimer);
    if (typeof document === "undefined") return;
    document.removeEventListener("mouseup", onDocumentMouseUp);
    document.removeEventListener("keyup", onDocumentKeyUp);
  });

  return {
    activeVariantIdForChapter,
    isChapterFormatted,
    formattedChapterParagraphs,
    setRawEditMode,
    chapterParagraphs,
    paragraphSegments,
    lockSelectionSpan,
    handleStageSelection,
    clearSelectionStudio,
    updateSelectionPreview,
  };
}
