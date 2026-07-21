const safeFilenamePart = (value) =>
  String(value || "DRAFT")
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, "-")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120) || "DRAFT";

export const quotationPdfFilename = (quoteLabel) =>
  `Quotation-${safeFilenamePart(quoteLabel)}.pdf`;

const quotationPdfCache = new Map();
const PDF_CACHE_TTL_MS = 25 * 60 * 1000;
const MAX_CACHED_PDFS = 3;

const releasePdfAsset = (asset) => {
  if (asset?.url && typeof URL?.revokeObjectURL === "function")
    URL.revokeObjectURL(asset.url);
};

// Expiry used to be checked only for the key being read, so a document that was
// never opened again kept its multi-MB blob and object URL alive for the whole
// session. Sweep the whole cache instead, and keep only a few documents.
const sweepExpiredPdfs = () => {
  const now = Date.now();
  for (const [key, asset] of quotationPdfCache) {
    if (asset.cachedUntil > now) continue;
    quotationPdfCache.delete(key);
    releasePdfAsset(asset);
  }
};

export const getCachedQuotationPdf = (cacheKey) => {
  sweepExpiredPdfs();
  return quotationPdfCache.get(cacheKey) || null;
};

export const cacheQuotationPdf = (cacheKey, asset) => {
  const previous = quotationPdfCache.get(cacheKey);
  if (previous?.url !== asset.url) releasePdfAsset(previous);
  const cachedAsset = {
    ...asset,
    cachedUntil: Date.now() + PDF_CACHE_TTL_MS,
  };
  // Re-insert so this document counts as the most recent one.
  quotationPdfCache.delete(cacheKey);
  quotationPdfCache.set(cacheKey, cachedAsset);
  sweepExpiredPdfs();
  // Map iteration is insertion-ordered, so this drops the oldest documents first
  // and never the one just cached.
  for (const [key, entry] of quotationPdfCache) {
    if (quotationPdfCache.size <= MAX_CACHED_PDFS) break;
    quotationPdfCache.delete(key);
    releasePdfAsset(entry);
  }
  return cachedAsset;
};

export const pdfFileToBase64 = (file) =>
  new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || "");
      const comma = result.indexOf(",");
      if (comma < 0) reject(new Error("ไม่สามารถเตรียมไฟล์ PDF สำหรับดาวน์โหลดได้"));
      else resolve(result.slice(comma + 1));
    };
    reader.onerror = () => reject(new Error("ไม่สามารถอ่านไฟล์ PDF ได้"));
    reader.readAsDataURL(file);
  });

// iOS Safari fails silently (blank canvas) above ~16.7M canvas pixels, so tall
// multi-page documents must render at a lower scale than the desktop default.
const PDF_PAGE_WIDTH_PX = 794;
const MAX_CANVAS_AREA_PX = 16_000_000;

const canvasScaleFor = (element) => {
  const contentHeight = Math.max(element.scrollHeight || 0, 1123);
  const maxScale = Math.sqrt(
    MAX_CANVAS_AREA_PX / (PDF_PAGE_WIDTH_PX * contentHeight),
  );
  return Math.min(2, Math.max(1, maxScale));
};

export async function createQuotationPdf(element, filename) {
  if (!element) throw new Error("ไม่พบเอกสารสำหรับสร้าง PDF");
  await document.fonts?.ready;
  const wasRendering = element.classList.contains("pdf-rendering");
  element.classList.add("pdf-rendering");

  try {
    const module = await import("html2pdf.js");
    const html2pdf = module.default || module;
    const blob = await html2pdf()
      .set({
        margin: 0,
        filename,
        image: { type: "jpeg", quality: 0.97 },
        html2canvas: {
          scale: canvasScaleFor(element),
          useCORS: true,
          allowTaint: false,
          backgroundColor: "#ffffff",
          logging: false,
          windowWidth: 1200,
          onclone: (clonedDocument) => {
            const paper = clonedDocument.querySelector("[data-pdf-document]");
            if (!paper) return;
            paper.classList.add("pdf-rendering");
            Object.assign(paper.style, {
              width: "794px",
              margin: "0",
              transform: "none",
              boxShadow: "none",
            });
            paper.querySelectorAll("[data-pdf-page]").forEach((page) => {
              Object.assign(page.style, {
                width: "794px",
                height: "1123px",
                minHeight: "1123px",
                margin: "0",
                transform: "none",
                boxShadow: "none",
              });
            });
          },
        },
        jsPDF: {
          unit: "mm",
          format: "a4",
          orientation: "portrait",
          compress: true,
        },
        // React has already split the document into exact A4 sheets. Let the
        // canvas follow those boundaries instead of inserting extra padding,
        // which can otherwise create a blank sheet between sections.
        pagebreak: { mode: ["legacy"] },
      })
      .from(element)
      .toPdf()
      .outputPdf("blob");

    if (!(blob instanceof Blob) || !blob.size)
      throw new Error("สร้างไฟล์ PDF ไม่สำเร็จ");
    return new File([blob], filename, {
      type: "application/pdf",
      lastModified: Date.now(),
    });
  } finally {
    if (!wasRendering) element.classList.remove("pdf-rendering");
  }
}
