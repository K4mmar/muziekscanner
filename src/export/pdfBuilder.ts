import JSZip from 'jszip';
import {
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFPage,
  PDFRef,
  PageSizes,
} from 'pdf-lib';
import { sanitizeFilename } from '../ai/localHeuristics';
import type {
  BookPageMetadata,
  ExportBookmark,
  ExportBundle,
  GeneratedPdfFile,
  PartMetadata,
  PartsZipResult,
  ProcessedPage,
} from '../types/scanner';

export type BlobResolver = (page: ProcessedPage) => Promise<Blob | undefined>;

export const A4_PORTRAIT_PT: readonly [number, number] = [
  PageSizes.A4[0],
  PageSizes.A4[1],
];
export const A4_LANDSCAPE_PT: readonly [number, number] = [
  PageSizes.A4[1],
  PageSizes.A4[0],
];

type ImageFormat = 'png' | 'jpeg';

function detectImageFormat(bytes: Uint8Array, mimeType: string): ImageFormat {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'png';
  }

  if (
    bytes.length >= 3 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff
  ) {
    return 'jpeg';
  }

  const lowerType = mimeType.toLowerCase();
  if (lowerType.includes('png')) {
    return 'png';
  }
  if (lowerType.includes('jpeg') || lowerType.includes('jpg')) {
    return 'jpeg';
  }

  throw new Error(
    'Niet-ondersteund afbeeldingsformaat voor PDF-export (verwacht PNG of JPEG).',
  );
}

function collectNormalizedBookmarks(
  bundle: ExportBundle,
  bundlePages: readonly ProcessedPage[],
  metadata?: Record<string, BookPageMetadata> | Record<string, PartMetadata>,
): ExportBookmark[] {
  const maxIdx = Math.max(0, bundlePages.length - 1);
  const rawBookmarks = Array.isArray(bundle.bookmarks) ? bundle.bookmarks : [];
  const explicit = rawBookmarks
    .filter(
      (bm): bm is ExportBookmark => bm !== null && typeof bm === 'object',
    )
    .map((bm) => {
      const safeIndex = Number.isFinite(bm.pageIndexInBundle)
        ? Math.floor(bm.pageIndexInBundle)
        : 0;
      return {
        title: typeof bm.title === 'string' ? bm.title.trim() : '',
        pageIndexInBundle: Math.max(0, Math.min(maxIdx, safeIndex)),
      };
    })
    .filter((bm) => bm.title.length > 0);

  if (explicit.length > 0) {
    return explicit;
  }

  if (bundle.mode === 'BOOK') {
    const bookMetaMap = metadata as
      | Record<string, BookPageMetadata>
      | undefined;
    const derived: ExportBookmark[] = [];
    for (let i = 0; i < bundlePages.length; i += 1) {
      const page = bundlePages[i];
      const meta = bookMetaMap?.[page.id];
      const printedNum = meta?.gedruktPaginanummer?.trim() ?? '';
      const chapter = meta?.hoofdstuk?.trim() ?? '';

      let title: string;
      if (printedNum.length > 0 && chapter.length > 0) {
        title = `${chapter} - Pagina ${printedNum}`;
      } else if (printedNum.length > 0) {
        title = `Pagina ${printedNum}`;
      } else if (chapter.length > 0) {
        title = `${chapter} - Pagina ${i + 1}`;
      } else {
        title = `Pagina ${i + 1}`;
      }

      derived.push({ title, pageIndexInBundle: i });

      const exercises = Array.isArray(meta?.oefeningenEnTitels)
        ? meta.oefeningenEnTitels
        : [];
      for (const rawEx of exercises) {
        if (typeof rawEx !== 'string') continue;
        const ex = rawEx.trim();
        if (ex.length > 0) {
          derived.push({ title: ex, pageIndexInBundle: i });
        }
      }
    }
    return derived;
  }

  return [];
}

function attachPdfOutlines(
  pdfDoc: PDFDocument,
  addedPages: readonly PDFPage[],
  bookmarks: readonly ExportBookmark[],
): void {
  if (bookmarks.length === 0 || addedPages.length === 0) {
    return;
  }

  const { context } = pdfDoc;
  const outlinesDict = context.obj({
    Type: 'Outlines',
  });
  const outlinesRef = context.register(outlinesDict);

  const itemRefs: PDFRef[] = bookmarks.map(() => context.nextRef());

  for (let i = 0; i < bookmarks.length; i += 1) {
    const bm = bookmarks[i];
    const safeIdx = Number.isFinite(bm.pageIndexInBundle)
      ? Math.max(
          0,
          Math.min(addedPages.length - 1, Math.floor(bm.pageIndexInBundle)),
        )
      : 0;
    const targetPage = addedPages[safeIdx];
    const destArray = context.obj([
      targetPage.ref,
      PDFName.of('XYZ'),
      null,
      targetPage.getHeight(),
      null,
    ]);

    const itemDict = context.obj({
      Title: PDFHexString.fromText(bm.title),
      Parent: outlinesRef,
      Dest: destArray,
    });

    if (i > 0) {
      itemDict.set(PDFName.of('Prev'), itemRefs[i - 1]);
    }
    if (i < bookmarks.length - 1) {
      itemDict.set(PDFName.of('Next'), itemRefs[i + 1]);
    }

    context.assign(itemRefs[i], itemDict);
  }

  outlinesDict.set(PDFName.of('First'), itemRefs[0]);
  outlinesDict.set(PDFName.of('Last'), itemRefs[itemRefs.length - 1]);
  outlinesDict.set(PDFName.of('Count'), PDFNumber.of(bookmarks.length));

  pdfDoc.catalog.set(PDFName.of('Outlines'), outlinesRef);
  pdfDoc.catalog.set(PDFName.of('PageMode'), PDFName.of('UseOutlines'));
}

/**
 * Builds a 100% local 300 DPI A4 PDF (`595.28 × 841.89 pt` portrait or
 * `841.89 × 595.28 pt` landscape) for a single ExportBundle, attaching genuine
 * PDF `/Outlines` bookmarks for `BOOK` mode (and any bundle bookmarks).
 */
export async function buildBundlePdf(
  bundle: ExportBundle,
  pages: readonly ProcessedPage[],
  metadata:
    | Record<string, BookPageMetadata>
    | Record<string, PartMetadata>
    | undefined,
  blobResolver: BlobResolver,
): Promise<Uint8Array> {
  if (!bundle.pageIds || bundle.pageIds.length === 0) {
    throw new Error(
      `Exportbundel "${bundle.filename}" bevat geen pagina's om een PDF te maken.`,
    );
  }

  const pageById = new Map<string, ProcessedPage>();
  for (const page of pages) {
    pageById.set(page.id, page);
  }

  const bundlePages: ProcessedPage[] = [];
  for (const pageId of bundle.pageIds) {
    const found = pageById.get(pageId);
    if (!found) {
      throw new Error(
        `Pagina "${pageId}" in bundel "${bundle.filename}" werd niet gevonden.`,
      );
    }
    bundlePages.push(found);
  }

  const pdfDoc = await PDFDocument.create();
  pdfDoc.setTitle(bundle.filename || 'Bladmuziek');
  pdfDoc.setCreator('Bladmuziek & Lesboek Scanner Studio');

  const addedPages: PDFPage[] = [];

  for (const page of bundlePages) {
    const blob = await blobResolver(page);
    if (!blob || blob.size === 0) {
      throw new Error(
        `Opgeschoonde afbeelding ontbreekt of is leeg voor pagina "${page.id}".`,
      );
    }

    // Construct a fresh Uint8Array with byteOffset === 0 to avoid pdf-lib JpegEmbedder buffer-view offset bug
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const format = detectImageFormat(bytes, blob.type);
    const embeddedImage =
      format === 'png'
        ? await pdfDoc.embedPng(bytes)
        : await pdfDoc.embedJpg(bytes);

    const isLandscape = embeddedImage.width > embeddedImage.height;
    const [pageWidth, pageHeight] = isLandscape
      ? A4_LANDSCAPE_PT
      : A4_PORTRAIT_PT;

    const pdfPage = pdfDoc.addPage([pageWidth, pageHeight]);
    pdfPage.drawImage(embeddedImage, {
      x: 0,
      y: 0,
      width: pageWidth,
      height: pageHeight,
    });
    addedPages.push(pdfPage);
  }

  const bookmarks = collectNormalizedBookmarks(bundle, bundlePages, metadata);
  if (bookmarks.length > 0) {
    attachPdfOutlines(pdfDoc, addedPages, bookmarks);
  }

  return pdfDoc.save();
}

/**
 * Generates individual A4 PDFs for every PARTS bundle and packages them
 * locally into a single ZIP archive using JSZip.
 */
export async function buildPartsZip(
  bundles: readonly ExportBundle[],
  pages: readonly ProcessedPage[],
  partMetadata: Record<string, PartMetadata> | undefined,
  blobResolver: BlobResolver,
): Promise<PartsZipResult> {
  const zip = new JSZip();
  const individualPdfs: GeneratedPdfFile[] = [];
  const usedFilenames = new Set<string>();

  for (const bundle of bundles) {
    const pdfBytes = await buildBundlePdf(
      bundle,
      pages,
      partMetadata,
      blobResolver,
    );

    const rawStem = bundle.filename.replace(/\.pdf$/i, '');
    const stem = sanitizeFilename(rawStem);
    let candidate = `${stem}.pdf`;
    let suffix = 2;
    while (usedFilenames.has(candidate.toLowerCase())) {
      candidate = `${stem}_${suffix}.pdf`;
      suffix += 1;
    }
    usedFilenames.add(candidate.toLowerCase());

    zip.file(candidate, pdfBytes);
    individualPdfs.push({
      bundleId: bundle.id,
      filename: candidate,
      bytes: pdfBytes,
    });
  }

  const zipBytes = await zip.generateAsync({
    type: 'uint8array',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });

  const zipBlob = new Blob([new Uint8Array(zipBytes)], {
    type: 'application/zip',
  });

  return {
    zipBlob,
    individualPdfs,
  };
}
