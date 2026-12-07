import JSZip from 'jszip';
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFRef,
  PDFString,
} from 'pdf-lib';
import sharp from 'sharp';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  analyzeSessionWithGemini,
  applyAiResultToSession,
  GEMINI_FLASH_ENDPOINT,
  getUnresolvedTargetPages,
} from '../src/ai/geminiAnalyzer';
import {
  DEFAULT_BOOK_FILENAME,
  buildLocalBookBundles,
  buildLocalPartBundles,
  detectHasTitleHeader,
  mergeBundleWithPrevious,
  sanitizeFilename,
  sortProcessedPages,
  splitBundleAtPage,
} from '../src/ai/localHeuristics';
import {
  computeStripGeometry,
  createAnalysisStrip,
} from '../src/ai/stripCropper';
import { containsBase64 } from '../src/db/storage';
import { buildBundlePdf, buildPartsZip } from '../src/export/pdfBuilder';
import {
  createNewSession,
  GEMINI_API_KEY_STORAGE_KEY,
} from '../src/store/sessionStore';
import type {
  BookPageMetadata,
  PartMetadata,
  ProcessedPage,
  RawCaptureItem,
  ScanSession,
} from '../src/types/scanner';

function makeRawCapture(
  id: string,
  sessionId: string,
  mode: 'PARTS' | 'BOOK',
  manualDividerAfter = false,
): RawCaptureItem {
  return {
    id,
    sessionId,
    mode,
    timestamp: 1700000000000,
    rawBlobKey: `raw:${sessionId}:${id}`,
    manualDividerAfter,
    rotationDeg: 0,
  };
}

function makeProcessedPage(
  id: string,
  sessionId: string,
  rawCaptureId: string,
  sequenceIndex: number,
  spreadSide: 'SINGLE' | 'LEFT' | 'RIGHT' = 'SINGLE',
  widthPx = 2480,
  heightPx = 3508,
  extras: Partial<ProcessedPage> = {},
): ProcessedPage {
  return {
    id,
    sessionId,
    rawCaptureId,
    sequenceIndex,
    spreadSide,
    cleanBlobKey: `clean:${sessionId}:${id}`,
    thumbBlobKey: `thumb:${sessionId}:${id}`,
    widthPx,
    heightPx,
    rotationDeg: 0,
    colorMode: 'BW',
    ...extras,
  };
}

function createBlankGrayPixels(width: number, height: number): Uint8Array {
  return new Uint8Array(width * height).fill(255);
}

function createBlankRgbaPixels(width: number, height: number): Uint8ClampedArray {
  return new Uint8ClampedArray(width * height * 4).fill(255);
}

function drawGrayRect(
  pixels: Uint8Array,
  imgWidth: number,
  x: number,
  y: number,
  w: number,
  h: number,
  value = 0,
): void {
  for (let row = y; row < y + h; row += 1) {
    for (let col = x; col < x + w; col += 1) {
      pixels[row * imgWidth + col] = value;
    }
  }
}

function drawRgbaRect(
  pixels: Uint8ClampedArray,
  imgWidth: number,
  x: number,
  y: number,
  w: number,
  h: number,
  r = 0,
  g = 0,
  b = 0,
): void {
  for (let row = y; row < y + h; row += 1) {
    for (let col = x; col < x + w; col += 1) {
      const idx = (row * imgWidth + col) * 4;
      pixels[idx] = r;
      pixels[idx + 1] = g;
      pixels[idx + 2] = b;
      pixels[idx + 3] = 255;
    }
  }
}

function drawFiveLineStaffGray(
  pixels: Uint8Array,
  imgWidth: number,
  startY: number,
  lineThickness = 3,
  lineSpacing = 12,
): void {
  const xStart = Math.round(imgWidth * 0.08);
  const staffWidth = Math.round(imgWidth * 0.84);
  for (let line = 0; line < 5; line += 1) {
    drawGrayRect(
      pixels,
      imgWidth,
      xStart,
      startY + line * lineSpacing,
      staffWidth,
      lineThickness,
      0,
    );
  }
}

function drawFiveLineStaffRgba(
  pixels: Uint8ClampedArray,
  imgWidth: number,
  startY: number,
  lineThickness = 3,
  lineSpacing = 12,
): void {
  const xStart = Math.round(imgWidth * 0.08);
  const staffWidth = Math.round(imgWidth * 0.84);
  for (let line = 0; line < 5; line += 1) {
    drawRgbaRect(
      pixels,
      imgWidth,
      xStart,
      startY + line * lineSpacing,
      staffWidth,
      lineThickness,
      0,
      0,
      0,
    );
  }
}

async function createSyntheticSheetPngBlob(
  width: number,
  height: number,
  bands: Array<{
    top: number;
    left: number;
    width: number;
    height: number;
    r: number;
    g: number;
    b: number;
  }>,
): Promise<Blob> {
  const composites = await Promise.all(
    bands.map(async (band) => ({
      input: await sharp({
        create: {
          width: band.width,
          height: band.height,
          channels: 3,
          background: { r: band.r, g: band.g, b: band.b },
        },
      })
        .png()
        .toBuffer(),
      top: band.top,
      left: band.left,
    })),
  );

  const buf = await sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 255, g: 255, b: 255 },
    },
  })
    .composite(composites)
    .png()
    .toBuffer();

  return new Blob([new Uint8Array(buf)], { type: 'image/png' });
}

async function createSyntheticSheetJpegBlob(
  width: number,
  height: number,
  r = 250,
  g = 250,
  b = 250,
): Promise<Blob> {
  const buf = await sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r, g, b },
    },
  })
    .jpeg({ quality: 85 })
    .toBuffer();

  return new Blob([new Uint8Array(buf)], { type: 'image/jpeg' });
}

describe('M4: Offline Heuristics, Strip Cropper, Gemini AI & PDF/ZIP Export', () => {
  beforeEach(() => {
    localStorage.clear();
    vi.restoreAllMocks();
  });

  describe('1. sanitizeFilename, sortProcessedPages & detectHasTitleHeader', () => {
    it('sanitizes filenames literally without association-profile guessing', () => {
      expect(sanitizeFilename('1e Klarinet in Bes')).toBe('1e_Klarinet_in_Bes');
      expect(sanitizeFilename('B♭ Trompet 1 / 2')).toBe('Bb_Trompet_1_2');
      expect(sanitizeFilename('F♯ Hoorn — Café')).toBe('Fis_Hoorn_Cafe');
      expect(sanitizeFilename('../../../etc/passwd')).toBe('etc_passwd');
      expect(sanitizeFilename('   /// ---   ')).toBe('Onbekende_Partij');
      expect(sanitizeFilename('')).toBe('Onbekende_Partij');
      expect(sanitizeFilename('', DEFAULT_BOOK_FILENAME)).toBe('Lesboek_Bundel');
      const emptyNameBook = buildLocalBookBundles(
        [makeProcessedPage('b1', 's1', 'c1', 0, 'LEFT')],
        {},
        '',
      );
      expect(emptyNameBook[0].filename).toBe(DEFAULT_BOOK_FILENAME);
    });

    it('sorts pages deterministically by sequenceIndex then LEFT -> RIGHT spreadSide', () => {
      const p3 = makeProcessedPage('p3', 's1', 'c2', 1, 'RIGHT');
      const p2 = makeProcessedPage('p2', 's1', 'c2', 1, 'LEFT');
      const p1 = makeProcessedPage('p1', 's1', 'c1', 0, 'SINGLE');
      const sorted = sortProcessedPages([p3, p1, p2]);
      expect(sorted.map((p) => p.id)).toEqual(['p1', 'p2', 'p3']);
    });

    it('detects title headers vs immediate 5-line staves and blank margins in both Grayscale and RGBA', () => {
      const w = 600;
      const h = 800;

      // Blank margin -> false
      expect(detectHasTitleHeader(createBlankGrayPixels(w, h), w, h)).toBe(false);
      expect(detectHasTitleHeader(createBlankRgbaPixels(w, h), w, h)).toBe(false);

      // Immediate 5-line staff near top + tiny corner page number -> false
      const staffOnlyGray = createBlankGrayPixels(w, h);
      drawGrayRect(staffOnlyGray, w, w - 35, 18, 12, 14, 0); // corner "2"
      drawFiveLineStaffGray(staffOnlyGray, w, 45, 3, 12);
      expect(detectHasTitleHeader(staffOnlyGray, w, h)).toBe(false);

      const staffOnlyRgba = createBlankRgbaPixels(w, h);
      drawRgbaRect(staffOnlyRgba, w, w - 35, 18, 12, 14);
      drawFiveLineStaffRgba(staffOnlyRgba, w, 45, 3, 12);
      expect(detectHasTitleHeader(staffOnlyRgba, w, h)).toBe(false);

      // Title header block above 5-line staff -> true (Grayscale & RGBA)
      const withTitleGray = createBlankGrayPixels(w, h);
      drawGrayRect(withTitleGray, w, 150, 32, 300, 26, 0); // title block
      drawFiveLineStaffGray(withTitleGray, w, 110, 3, 12);
      expect(detectHasTitleHeader(withTitleGray, w, h)).toBe(true);

      const withTitleRgba = createBlankRgbaPixels(w, h);
      drawRgbaRect(withTitleRgba, w, 160, 28, 280, 24, 15, 15, 15);
      drawFiveLineStaffRgba(withTitleRgba, w, 115, 3, 12);
      expect(detectHasTitleHeader(withTitleRgba, w, h)).toBe(true);

      // Simulated sparse text-glyph title (peakDensity < 0.38) above 5-line staff
      const textGlyphTitleGray = createBlankGrayPixels(w, h);
      for (let letter = 0; letter < 10; letter += 1) {
        drawGrayRect(textGlyphTitleGray, w, 120 + letter * 30, 30, 12, 24, 0);
      }
      drawFiveLineStaffGray(textGlyphTitleGray, w, 110, 3, 12);
      expect(detectHasTitleHeader(textGlyphTitleGray, w, h)).toBe(true);
    });

    it('distinguishes top horizontal border + title from top border + immediate staff at 600x800 and 2480x3508', () => {
      // 600x800: 3px horizontal scan border at y=12 + 8-glyph title at y=40..64 + 5-line staff at y=100 -> true
      const wSmall = 600;
      const hSmall = 800;
      const smallBorderWithTitle = createBlankGrayPixels(wSmall, hSmall);
      drawGrayRect(smallBorderWithTitle, wSmall, 20, 12, 560, 3, 0);
      for (let letter = 0; letter < 8; letter += 1) {
        drawGrayRect(smallBorderWithTitle, wSmall, 120 + letter * 40, 40, 16, 24, 0);
      }
      drawFiveLineStaffGray(smallBorderWithTitle, wSmall, 100, 3, 12);
      expect(detectHasTitleHeader(smallBorderWithTitle, wSmall, hSmall)).toBe(true);

      // 600x800: 3px horizontal scan border at y=12 + 5-line staff at y=100 with NO title -> false
      const smallBorderNoTitle = createBlankGrayPixels(wSmall, hSmall);
      drawGrayRect(smallBorderNoTitle, wSmall, 20, 12, 560, 3, 0);
      drawFiveLineStaffGray(smallBorderNoTitle, wSmall, 100, 3, 12);
      expect(detectHasTitleHeader(smallBorderNoTitle, wSmall, hSmall)).toBe(false);

      // 2480x3508: 8px horizontal scan border at y=30 + 12-glyph title at y=180..260 + 5-line staff at y=420 -> true
      const wFull = 2480;
      const hFull = 3508;
      const fullBorderWithTitle = createBlankGrayPixels(wFull, hFull);
      drawGrayRect(fullBorderWithTitle, wFull, 80, 30, 2320, 8, 0);
      for (let letter = 0; letter < 12; letter += 1) {
        drawGrayRect(fullBorderWithTitle, wFull, 420 + letter * 130, 180, 56, 80, 0);
      }
      drawFiveLineStaffGray(fullBorderWithTitle, wFull, 420, 8, 36);
      expect(detectHasTitleHeader(fullBorderWithTitle, wFull, hFull)).toBe(true);

      // 2480x3508: 8px horizontal scan border at y=30 + 5-line staff at y=420 with NO title -> false
      const fullBorderNoTitle = createBlankGrayPixels(wFull, hFull);
      drawGrayRect(fullBorderNoTitle, wFull, 80, 30, 2320, 8, 0);
      drawFiveLineStaffGray(fullBorderNoTitle, wFull, 420, 8, 36);
      expect(detectHasTitleHeader(fullBorderNoTitle, wFull, hFull)).toBe(false);

      // 2480x3508: immediate 5-line staff + corner page number -> false
      const fullImmediateStaff = createBlankGrayPixels(wFull, hFull);
      drawGrayRect(fullImmediateStaff, wFull, wFull - 140, 60, 48, 56, 0);
      drawFiveLineStaffGray(fullImmediateStaff, wFull, 140, 8, 36);
      expect(detectHasTitleHeader(fullImmediateStaff, wFull, hFull)).toBe(false);
    });

    it('supports both parameter orders and plain Record<string, PartMetadata> in buildLocalPartBundles', () => {
      const sessionId = 'compat-order';
      const captures: RawCaptureItem[] = [
        makeRawCapture('c1', sessionId, 'PARTS', false),
        makeRawCapture('c2', sessionId, 'PARTS', false),
      ];
      const pages: ProcessedPage[] = [
        makeProcessedPage('p1', sessionId, 'c1', 0, 'SINGLE', 2480, 3508, {
          manuallyEdited: true,
        }),
        makeProcessedPage('p2', sessionId, 'c2', 1, 'SINGLE', 2480, 3508, {
          manuallyEdited: true,
        }),
      ];
      const plainMeta: Record<string, PartMetadata> = {
        p1: {
          pageId: 'p1',
          startsNewPart: true,
          titel: 'Suite',
          instrument: 'Altsaxofoon 1',
          partijNummer: '1',
          stemming: 'Es',
          paginaInPartij: 1,
        },
        p2: {
          pageId: 'p2',
          startsNewPart: true,
          titel: 'Suite',
          instrument: 'Altsaxofoon 2',
          partijNummer: '2',
          stemming: 'Es',
          paginaInPartij: 1,
        },
      };

      const resOrderA = buildLocalPartBundles(captures, pages, plainMeta);
      const resOrderB = buildLocalPartBundles(pages, captures, plainMeta);
      expect(resOrderA.bundles.map((b) => b.filename)).toEqual([
        'Altsaxofoon_1',
        'Altsaxofoon_2',
      ]);
      expect(resOrderB.bundles.map((b) => b.filename)).toEqual([
        'Altsaxofoon_1',
        'Altsaxofoon_2',
      ]);
    });
  });

  describe('2. 100% Offline E2E Flow (localHeuristics -> split/merge -> pdfBuilder)', () => {
    it('completes PARTS & BOOK offline bundling, split/merge, and PDF/ZIP export with zero network calls', async () => {
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const sessionId = 'offline-sess-1';

      // Create synthetic 300 DPI portrait and landscape blobs
      const blobP1 = await createSyntheticSheetPngBlob(2480, 3508, [
        { top: 120, left: 600, width: 1280, height: 120, r: 0, g: 0, b: 0 },
      ]);
      const blobP2 = await createSyntheticSheetJpegBlob(2480, 3508, 248, 248, 248);
      const blobP3 = await createSyntheticSheetPngBlob(3508, 2480, [
        { top: 100, left: 800, width: 1400, height: 90, r: 10, g: 10, b: 10 },
      ]);

      const captures: RawCaptureItem[] = [
        makeRawCapture('c1', sessionId, 'PARTS', false),
        makeRawCapture('c2', sessionId, 'PARTS', true), // divider AFTER c2!
        makeRawCapture('c3', sessionId, 'PARTS', false),
      ];
      const pages: ProcessedPage[] = [
        makeProcessedPage('p1', sessionId, 'c1', 0, 'SINGLE', 2480, 3508),
        makeProcessedPage('p2', sessionId, 'c2', 1, 'SINGLE', 2480, 3508),
        makeProcessedPage('p3', sessionId, 'c3', 2, 'SINGLE', 3508, 2480),
      ];

      const existingMeta: Record<string, PartMetadata> = {
        p1: {
          pageId: 'p1',
          startsNewPart: true,
          titel: 'Mars van de Vrijheid',
          instrument: '1e Klarinet in Bes',
          partijNummer: '1',
          stemming: 'Bes',
          paginaInPartij: 1,
        },
        p3: {
          pageId: 'p3',
          startsNewPart: false, // manualDividerAfter on c2 MUST override this!
          titel: 'Mars van de Vrijheid',
          instrument: '1e Klarinet in Bes', // colliding name -> deduplicated to _2
          partijNummer: '2',
          stemming: 'Bes',
          paginaInPartij: 1,
        },
      };

      const grouped = buildLocalPartBundles(captures, pages, {
        existingPartMetadata: existingMeta,
        headerByPageId: { p1: true, p2: false, p3: false },
      });

      expect(grouped.bundles).toHaveLength(2);
      expect(grouped.bundles[0].pageIds).toEqual(['p1', 'p2']);
      expect(grouped.bundles[0].filename).toBe('1e_Klarinet_in_Bes');
      expect(grouped.bundles[1].pageIds).toEqual(['p3']);
      expect(grouped.bundles[1].filename).toBe('1e_Klarinet_in_Bes_2');
      expect(grouped.partMetadata.p2.paginaInPartij).toBe(2);
      expect(grouped.partMetadata.p3.startsNewPart).toBe(true);

      // Test splitBundleAtPage + mergeBundleWithPrevious immutability
      const splitRes = splitBundleAtPage(
        grouped.bundles,
        'p2',
        grouped.partMetadata,
      );
      expect(splitRes.bundles).toHaveLength(3);
      expect(splitRes.bundles[0].pageIds).toEqual(['p1']);
      expect(splitRes.bundles[1].pageIds).toEqual(['p2']);
      expect(splitRes.partMetadata.p2.startsNewPart).toBe(true);
      expect(splitRes.partMetadata.p2.paginaInPartij).toBe(1);

      const mergedRes = mergeBundleWithPrevious(
        splitRes.bundles,
        splitRes.bundles[1].id,
        splitRes.partMetadata,
      );
      expect(mergedRes.bundles).toHaveLength(2);
      expect(mergedRes.bundles[0].pageIds).toEqual(['p1', 'p2']);
      expect(mergedRes.partMetadata.p2.startsNewPart).toBe(false);
      expect(mergedRes.partMetadata.p2.paginaInPartij).toBe(2);

      // Export PARTS ZIP offline
      const blobMap = new Map<string, Blob>([
        ['p1', blobP1],
        ['p2', blobP2],
        ['p3', blobP3],
      ]);
      const zipResult = await buildPartsZip(
        mergedRes.bundles,
        pages,
        mergedRes.partMetadata,
        async (page) => blobMap.get(page.id),
      );

      expect(zipResult.individualPdfs).toHaveLength(2);
      expect(zipResult.individualPdfs[0].filename).toBe('1e_Klarinet_in_Bes.pdf');
      expect(zipResult.individualPdfs[1].filename).toBe(
        '1e_Klarinet_in_Bes_2.pdf',
      );

      const loadedZip = await JSZip.loadAsync(
        await zipResult.zipBlob.arrayBuffer(),
      );
      expect(Object.keys(loadedZip.files).sort()).toEqual([
        '1e_Klarinet_in_Bes.pdf',
        '1e_Klarinet_in_Bes_2.pdf',
      ]);

      const pdf1Bytes = await loadedZip
        .file('1e_Klarinet_in_Bes.pdf')!
        .async('uint8array');
      const pdf1Doc = await PDFDocument.load(pdf1Bytes);
      expect(pdf1Doc.getPageCount()).toBe(2);
      expect(pdf1Doc.getPage(0).getSize().width).toBeCloseTo(595.28, 2);
      expect(pdf1Doc.getPage(0).getSize().height).toBeCloseTo(841.89, 2);

      const pdf2Bytes = await loadedZip
        .file('1e_Klarinet_in_Bes_2.pdf')!
        .async('uint8array');
      const pdf2Doc = await PDFDocument.load(pdf2Bytes);
      expect(pdf2Doc.getPageCount()).toBe(1);
      // Landscape 3508x2480 image -> A4 landscape 841.89 x 595.28 pt
      expect(pdf2Doc.getPage(0).getSize().width).toBeCloseTo(841.89, 2);
      expect(pdf2Doc.getPage(0).getSize().height).toBeCloseTo(595.28, 2);

      // Assert zero outgoing network calls
      expect(fetchSpy).toHaveBeenCalledTimes(0);
    });
  });

  describe('3. stripCropper: minimal token/data strips', () => {
    it('crops top 25-30% for PARTS and downscales to maxWidthPx', async () => {
      const srcBlob = await createSyntheticSheetPngBlob(2480, 3508, [
        { top: 100, left: 200, width: 1800, height: 180, r: 0, g: 0, b: 0 },
        { top: 2000, left: 200, width: 1800, height: 400, r: 220, g: 20, b: 20 },
      ]);

      const geom = computeStripGeometry(2480, 3508, 'PARTS', 600);
      expect(geom.topCropHeight / 3508).toBeGreaterThanOrEqual(0.25);
      expect(geom.topCropHeight / 3508).toBeLessThanOrEqual(0.3);

      const stripBlob = await createAnalysisStrip(srcBlob, 'PARTS', {
        maxWidthPx: 600,
      });
      expect(stripBlob.type).toBe('image/jpeg');
      expect(stripBlob.size).toBeGreaterThan(0);

      const meta = await sharp(
        Buffer.from(await stripBlob.arrayBuffer()),
      ).metadata();
      expect(meta.format).toBe('jpeg');
      expect(meta.width).toBe(600);
      expect(meta.height).toBe(geom.outputHeight);
      expect(meta.height! / meta.width!).toBeCloseTo(
        geom.topCropHeight / 2480,
        2,
      );
    });

    it('stitches top 12% + bottom 12% for BOOK excluding the middle 76%, and handles landscape 3508x2480', async () => {
      // Paint bright RED in the middle 76% (rows 600..2600), BLUE in top 12%, GREEN in bottom 12%
      const srcBlob = await createSyntheticSheetPngBlob(2480, 3508, [
        { top: 40, left: 100, width: 2200, height: 220, r: 10, g: 30, b: 220 }, // top 12%
        { top: 900, left: 100, width: 2200, height: 1600, r: 240, g: 10, b: 10 }, // middle 76% (excluded)
        { top: 3200, left: 100, width: 2200, height: 200, r: 10, g: 200, b: 30 }, // bottom 12%
      ]);

      const geom = computeStripGeometry(2480, 3508, 'BOOK', 512);
      expect(geom.topCropHeight / 3508).toBeCloseTo(0.12, 2);
      expect(geom.bottomCropHeight / 3508).toBeCloseTo(0.12, 2);

      const stripBlob = await createAnalysisStrip(srcBlob, 'BOOK', {
        maxWidthPx: 512,
      });
      const decoded = await sharp(Buffer.from(await stripBlob.arrayBuffer()))
        .raw()
        .toBuffer({ resolveWithObject: true });

      expect(decoded.info.width).toBe(512);
      expect(decoded.info.height).toBe(geom.outputHeight);
      // ~24% of scaled full height (512 / 2480 * 3508 ≈ 724 -> 24% ≈ 174 px)
      const fullScaledHeight = Math.round((3508 * 512) / 2480);
      expect(decoded.info.height / fullScaledHeight).toBeCloseTo(0.24, 2);

      // Verify NO red middle band leaked into the stitched strip
      const { data, info } = decoded;
      let maxRedDominance = 0;
      for (let i = 0; i < info.width * info.height; i += 1) {
        const r = data[i * info.channels];
        const g = data[i * info.channels + 1];
        const b = data[i * info.channels + 2];
        maxRedDominance = Math.max(maxRedDominance, r - Math.max(g, b));
      }
      expect(maxRedDominance).toBeLessThan(40);

      // Also verify landscape 3508x2480 BOOK strip dimensions
      const landscapeBlob = await createSyntheticSheetPngBlob(3508, 2480, [
        { top: 40, left: 200, width: 2800, height: 140, r: 0, g: 0, b: 0 },
      ]);
      const landscapeStrip = await createAnalysisStrip(landscapeBlob, 'BOOK', {
        maxWidthPx: 640,
      });
      const landscapeMeta = await sharp(
        Buffer.from(await landscapeStrip.arrayBuffer()),
      ).metadata();
      expect(landscapeMeta.width).toBe(640);
      const expectedLandscapeFullH = Math.round((2480 * 640) / 3508);
      expect(landscapeMeta.height! / expectedLandscapeFullH).toBeCloseTo(
        0.24,
        2,
      );
    });

    it('honors injected StripRasterBackend and rejects empty blobs', async () => {
      const sentinelBlob = new Blob([new Uint8Array([1, 2, 3])], {
        type: 'image/jpeg',
      });
      const customBackend = {
        cropAndResize: vi.fn(async () => sentinelBlob),
      };

      const inputBlob = await createSyntheticSheetJpegBlob(1000, 1400);
      const out = await createAnalysisStrip(inputBlob, 'PARTS', {
        maxWidthPx: 512,
        jpegQuality: 0.7,
        backend: customBackend,
      });

      expect(out).toBe(sentinelBlob);
      expect(customBackend.cropAndResize).toHaveBeenCalledWith(
        inputBlob,
        'PARTS',
        512,
        0.7,
      );

      await expect(
        createAnalysisStrip(new Blob([]), 'PARTS'),
      ).rejects.toThrow(/lege Blob/i);
    });
  });

  describe('4. geminiAnalyzer: optional on-demand batch AI & skip logic', () => {
    it('throws a clear Dutch error when target pages exist and no API key is configured', async () => {
      const session = createNewSession('PARTS', 'BW', 'Test Partijen');
      const p1 = makeProcessedPage('p1', session.id, 'c1', 0);
      session.rawCaptures = [makeRawCapture('c1', session.id, 'PARTS', false)];
      session.processedPages = [p1];

      const blob = await createSyntheticSheetJpegBlob(2480, 3508);

      await expect(
        analyzeSessionWithGemini(session, async () => blob),
      ).rejects.toThrow(/Geen Gemini API-sleutel/i);
    });

    it('skips aiAnalyzed, manuallyEdited, and resolved metadata pages and respects selectedPageIds', () => {
      const session = createNewSession('PARTS', 'BW', 'Skip Test');
      session.processedPages = [
        makeProcessedPage('p1', session.id, 'c1', 0, 'SINGLE', 2480, 3508, {
          aiAnalyzed: true,
        }),
        makeProcessedPage('p2', session.id, 'c2', 1, 'SINGLE', 2480, 3508, {
          manuallyEdited: true,
        }),
        makeProcessedPage('p3', session.id, 'c3', 2, 'SINGLE', 2480, 3508), // has metadata below
        makeProcessedPage('p4', session.id, 'c4', 3, 'SINGLE', 2480, 3508), // unresolved!
        makeProcessedPage('p5', session.id, 'c5', 4, 'SINGLE', 2480, 3508), // unresolved!
      ];
      session.partMetadata = {
        p3: {
          pageId: 'p3',
          startsNewPart: true,
          titel: 'Mars',
          instrument: 'Altsaxofoon',
          partijNummer: '1',
          stemming: 'Es',
          paginaInPartij: 1,
        },
      };

      const allSummary = getUnresolvedTargetPages(session);
      expect(allSummary).toEqual({
        totalEligiblePages: 5,
        skippedResolvedPages: 3,
        targetPageIds: ['p4', 'p5'],
      });

      const selectedSummary = getUnresolvedTargetPages(session, ['p1', 'p4']);
      expect(selectedSummary).toEqual({
        totalEligiblePages: 2,
        skippedResolvedPages: 1,
        targetPageIds: ['p4'],
      });
    });

    it('sends compact single-batch request to gemini-3-flash-preview, honors manualDividerAfter, sanitizes bundle filenames, and stores zero Base64', async () => {
      localStorage.setItem(GEMINI_API_KEY_STORAGE_KEY, 'test-key-xyz');

      const session = createNewSession('PARTS', 'BW', 'Harmonie Mars');
      session.rawCaptures = [
        makeRawCapture('c1', session.id, 'PARTS', false), // already resolved
        makeRawCapture('c2', session.id, 'PARTS', true), // manual divider AFTER c2!
        makeRawCapture('c3', session.id, 'PARTS', false),
        makeRawCapture('c4', session.id, 'PARTS', false),
      ];
      session.processedPages = [
        makeProcessedPage('p1', session.id, 'c1', 0, 'SINGLE', 2480, 3508, {
          aiAnalyzed: true,
        }),
        makeProcessedPage('p2', session.id, 'c2', 1, 'SINGLE', 2480, 3508),
        makeProcessedPage('p3', session.id, 'c3', 2, 'SINGLE', 2480, 3508),
        makeProcessedPage('p4', session.id, 'c4', 3, 'SINGLE', 2480, 3508),
      ];
      session.partMetadata = {
        p1: {
          pageId: 'p1',
          startsNewPart: true,
          titel: 'Triomfmars',
          instrument: '1e Klarinet in Bes',
          partijNummer: '1',
          stemming: 'Bes',
          paginaInPartij: 1,
        },
      };

      const blob = await createSyntheticSheetPngBlob(2480, 3508, [
        { top: 100, left: 400, width: 1600, height: 120, r: 0, g: 0, b: 0 },
      ]);

      let capturedUrl = '';
      let capturedHeaders: Record<string, string> = {};
      let capturedBody: {
        contents: Array<{
          parts: Array<{
            text?: string;
            inlineData?: { mimeType: string; data: string };
          }>;
        }>;
        generationConfig: {
          temperature: number;
          responseMimeType: string;
          responseSchema: Record<string, unknown>;
          thinkingConfig: { thinkingLevel: string };
        };
      } | null = null;

      const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        capturedUrl = String(input);
        capturedHeaders = (init?.headers ?? {}) as Record<string, string>;
        capturedBody = JSON.parse(String(init?.body)) as typeof capturedBody;

        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        pages: [
                          {
                            pageId: 'p2',
                            startsNewPart: false, // continuation of p1
                            titel: 'Triomfmars',
                            instrument: '1e Klarinet in Bes',
                            partijNummer: '1',
                            stemming: 'Bes',
                          },
                          {
                            pageId: 'p3',
                            startsNewPart: false, // manualDividerAfter on c2 must override to true!
                            titel: 'Triomfmars',
                            instrument: 'B♭ Trompet 1',
                            partijNummer: '1',
                            stemming: 'Bes',
                          },
                          {
                            pageId: 'p4',
                            startsNewPart: false, // genuine continuation of p3
                            titel: 'Triomfmars',
                            instrument: '',
                            partijNummer: '1',
                            stemming: 'Bes',
                          },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } },
        );
      }) as unknown as typeof fetch;

      const result = await analyzeSessionWithGemini(
        session,
        async () => blob,
        { fetchFn: mockFetch },
      );

      expect(mockFetch).toHaveBeenCalledTimes(1);
      expect(capturedUrl).toBe(GEMINI_FLASH_ENDPOINT);
      expect(capturedHeaders['x-goog-api-key']).toBe('test-key-xyz');
      expect(capturedBody).not.toBeNull();
      expect(capturedBody!.generationConfig.responseMimeType).toBe(
        'application/json',
      );
      expect(capturedBody!.generationConfig.thinkingConfig).toEqual({
        thinkingLevel: 'minimal',
      });
      expect(capturedBody!.generationConfig.responseSchema).toBeTruthy();

      // Only 3 unresolved pages sent (p1 skipped!)
      const inlineParts = capturedBody!.contents[0].parts.filter(
        (pt) => pt.inlineData !== undefined,
      );
      expect(inlineParts).toHaveLength(3);

      // Verify sent strip is actually compact & downscaled (top 28% of 2480x3508 -> 640x~253)
      const firstSentBytes = Buffer.from(
        inlineParts[0].inlineData!.data,
        'base64',
      );
      const sentMeta = await sharp(firstSentBytes).metadata();
      expect(sentMeta.width).toBe(640);
      expect(sentMeta.height).toBeLessThan(300);

      // Verify manualDividerAfter override & paginaInPartij computation
      expect(result.analyzedPageIds).toEqual(['p2', 'p3', 'p4']);
      expect(result.partMetadataUpdates.p2.startsNewPart).toBe(false);
      expect(result.partMetadataUpdates.p2.paginaInPartij).toBe(2);
      expect(result.partMetadataUpdates.p3.startsNewPart).toBe(true);
      expect(result.partMetadataUpdates.p3.paginaInPartij).toBe(1);
      expect(result.partMetadataUpdates.p3.instrument).toBe('B♭ Trompet 1');
      expect(result.partMetadataUpdates.p4.startsNewPart).toBe(false);
      expect(result.partMetadataUpdates.p4.paginaInPartij).toBe(2);

      // Apply to session and verify zero Base64 + exact bundles
      const updatedSession: ScanSession = applyAiResultToSession(
        session,
        result,
      );
      expect(containsBase64(result)).toBe(false);
      expect(containsBase64(updatedSession)).toBe(false);
      expect(updatedSession.bundles).toHaveLength(2);
      expect(updatedSession.bundles[0].filename).toBe('1e_Klarinet_in_Bes');
      expect(updatedSession.bundles[0].pageIds).toEqual(['p1', 'p2']);
      expect(updatedSession.bundles[1].filename).toBe('Bb_Trompet_1');
      expect(updatedSession.bundles[1].pageIds).toEqual(['p3', 'p4']);
    });

    it('extracts BOOK metadata in sequence and skips fetch when all pages are resolved', async () => {
      const session = createNewSession('BOOK', 'BW', 'Horen Lezen Spelen 1');
      session.rawCaptures = [makeRawCapture('c1', session.id, 'BOOK', false)];
      session.processedPages = [
        makeProcessedPage('p_right', session.id, 'c1', 0, 'RIGHT'),
        makeProcessedPage('p_left', session.id, 'c1', 0, 'LEFT'),
      ];

      const blob = await createSyntheticSheetJpegBlob(2480, 3508);

      const mockFetch = vi.fn(async () => {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        pages: [
                          {
                            pageId: 'p_left',
                            gedruktPaginanummer: '14',
                            hoofdstuk: 'Les 4',
                            oefeningenEnTitels: ['Oefening 1: Lange noten'],
                          },
                          {
                            pageId: 'p_right',
                            gedruktPaginanummer: '15',
                            hoofdstuk: 'Les 4',
                            oefeningenEnTitels: [
                              'Oefening 2: C-majeur',
                              '3. Marsje',
                            ],
                          },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }) as unknown as typeof fetch;

      const result = await analyzeSessionWithGemini(
        session,
        async () => blob,
        { apiKey: 'key-123', fetchFn: mockFetch },
      );

      expect(result.analyzedPageIds).toEqual(['p_left', 'p_right']);
      const updated = applyAiResultToSession(session, result);
      expect(updated.bundles).toHaveLength(1);
      expect(updated.bundles[0].pageIds).toEqual(['p_left', 'p_right']);
      expect(updated.bundles[0].bookmarks.map((b) => b.title)).toEqual([
        'Les 4 - Pagina 14',
        'Oefening 1: Lange noten',
        'Les 4 - Pagina 15',
        'Oefening 2: C-majeur',
        '3. Marsje',
      ]);

      // Re-running with all pages already aiAnalyzed must NOT call fetch!
      const secondFetch = vi.fn() as unknown as typeof fetch;
      const secondResult = await analyzeSessionWithGemini(
        updated,
        async () => blob,
        { fetchFn: secondFetch }, // note: no API key needed when 0 targets!
      );
      expect(secondFetch).toHaveBeenCalledTimes(0);
      expect(secondResult.analyzedPageIds).toEqual([]);
    });

    it('throws a Dutch API error when Gemini returns a non-OK HTTP status', async () => {
      const session = createNewSession('PARTS', 'BW', 'Foutafhandeling');
      session.rawCaptures = [makeRawCapture('c1', session.id, 'PARTS', false)];
      session.processedPages = [makeProcessedPage('p1', session.id, 'c1', 0)];
      const blob = await createSyntheticSheetJpegBlob(2480, 3508);

      const errorFetch = vi.fn(async () => {
        return new Response('Ongeldige sleutel', { status: 401 });
      }) as unknown as typeof fetch;

      await expect(
        analyzeSessionWithGemini(session, async () => blob, {
          apiKey: 'bad-key',
          fetchFn: errorFetch,
        }),
      ).rejects.toThrow(/Gemini API-fout \(401\)/);
    });

    it('throws a Dutch network error when fetch rejects (offline/network failure)', async () => {
      const session = createNewSession('PARTS', 'BW', 'Netwerkfout');
      session.rawCaptures = [makeRawCapture('c1', session.id, 'PARTS', false)];
      session.processedPages = [makeProcessedPage('p1', session.id, 'c1', 0)];
      const blob = await createSyntheticSheetJpegBlob(2480, 3508);

      const offlineFetch = vi.fn(async () => {
        throw new TypeError('Failed to fetch');
      }) as unknown as typeof fetch;

      await expect(
        analyzeSessionWithGemini(session, async () => blob, {
          apiKey: 'offline-key',
          fetchFn: offlineFetch,
        }),
      ).rejects.toThrow(
        'Netwerkfout: Gemini-herkenning vereist een actieve internetverbinding.',
      );
    });

    it('throws a Dutch JSON error when Gemini returns HTTP 200 with malformed non-JSON body', async () => {
      const session = createNewSession('PARTS', 'BW', 'Ongeldige JSON');
      session.rawCaptures = [makeRawCapture('c1', session.id, 'PARTS', false)];
      session.processedPages = [makeProcessedPage('p1', session.id, 'c1', 0)];
      const blob = await createSyntheticSheetJpegBlob(2480, 3508);

      const malformedFetch = vi.fn(async () => {
        return new Response('NOT_VALID_JSON{{{', {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      }) as unknown as typeof fetch;

      await expect(
        analyzeSessionWithGemini(session, async () => blob, {
          apiKey: 'json-key',
          fetchFn: malformedFetch,
        }),
      ).rejects.toThrow('Gemini API gaf ongeldige JSON terug.');
    });

    it('matches out-of-order Gemini entries when one entry omits pageId in both PARTS and BOOK modes', async () => {
      const blob = await createSyntheticSheetJpegBlob(2480, 3508);

      // PARTS mode: targetPages = [p1_l, p1_r, p2], response = [p2, p1_r, { pageId: '' }]
      const partsSession = createNewSession('PARTS', 'BW', 'Out of Order Parts');
      partsSession.rawCaptures = [
        makeRawCapture('c1', partsSession.id, 'PARTS', false),
        makeRawCapture('c2', partsSession.id, 'PARTS', false),
      ];
      partsSession.processedPages = [
        makeProcessedPage('p1_l', partsSession.id, 'c1', 0, 'LEFT'),
        makeProcessedPage('p1_r', partsSession.id, 'c1', 0, 'RIGHT'),
        makeProcessedPage('p2', partsSession.id, 'c2', 1, 'SINGLE'),
      ];

      const partsFetch = vi.fn(async () => {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        pages: [
                          {
                            pageId: 'p2',
                            startsNewPart: true,
                            titel: 'Mars',
                            instrument: 'Trompet 1',
                            partijNummer: '1',
                            stemming: 'Bes',
                          },
                          {
                            pageId: 'p1_r',
                            startsNewPart: false,
                            titel: 'Mars',
                            instrument: 'Klarinet 1',
                            partijNummer: '1',
                            stemming: 'Bes',
                          },
                          {
                            pageId: '',
                            startsNewPart: true,
                            titel: 'Mars',
                            instrument: 'Klarinet 1',
                            partijNummer: '1',
                            stemming: 'Bes',
                          },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }) as unknown as typeof fetch;

      const partsResult = await analyzeSessionWithGemini(
        partsSession,
        async () => blob,
        { apiKey: 'key-parts', fetchFn: partsFetch },
      );
      expect(partsResult.analyzedPageIds).toEqual(['p1_l', 'p1_r', 'p2']);
      expect(partsResult.partMetadataUpdates.p1_l.instrument).toBe('Klarinet 1');
      expect(partsResult.partMetadataUpdates.p1_r.paginaInPartij).toBe(2);
      expect(partsResult.partMetadataUpdates.p2.instrument).toBe('Trompet 1');

      // BOOK mode: targetPages = [p1_l, p1_r, p2], response = [p2, p1_r, { pageId: '' }]
      const bookSession = createNewSession('BOOK', 'BW', 'Out of Order Book');
      bookSession.rawCaptures = [
        makeRawCapture('c1', bookSession.id, 'BOOK', false),
        makeRawCapture('c2', bookSession.id, 'BOOK', false),
      ];
      bookSession.processedPages = [
        makeProcessedPage('p1_l', bookSession.id, 'c1', 0, 'LEFT'),
        makeProcessedPage('p1_r', bookSession.id, 'c1', 0, 'RIGHT'),
        makeProcessedPage('p2', bookSession.id, 'c2', 1, 'SINGLE'),
      ];

      const bookFetch = vi.fn(async () => {
        return new Response(
          JSON.stringify({
            candidates: [
              {
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        pages: [
                          {
                            pageId: 'p2',
                            gedruktPaginanummer: '12',
                            hoofdstuk: 'Les 2',
                            oefeningenEnTitels: ['Oefening 3'],
                          },
                          {
                            pageId: 'p1_r',
                            gedruktPaginanummer: '11',
                            hoofdstuk: 'Les 1',
                            oefeningenEnTitels: ['Oefening 2'],
                          },
                          {
                            pageId: '',
                            gedruktPaginanummer: '10',
                            hoofdstuk: 'Les 1',
                            oefeningenEnTitels: ['Oefening 1'],
                          },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200 },
        );
      }) as unknown as typeof fetch;

      const bookResult = await analyzeSessionWithGemini(
        bookSession,
        async () => blob,
        { apiKey: 'key-book', fetchFn: bookFetch },
      );
      expect(bookResult.analyzedPageIds).toEqual(['p1_l', 'p1_r', 'p2']);
      expect(bookResult.bookMetadataUpdates.p1_l.gedruktPaginanummer).toBe('10');
      expect(bookResult.bookMetadataUpdates.p1_r.gedruktPaginanummer).toBe('11');
      expect(bookResult.bookMetadataUpdates.p2.gedruktPaginanummer).toBe('12');
    });

    it('applyAiResultToSession does not clobber manuallyEdited pages in PARTS or BOOK mode', () => {
      const bookSession = createNewSession('BOOK', 'BW', 'Manual Guard Book');
      bookSession.rawCaptures = [makeRawCapture('c1', bookSession.id, 'BOOK', false)];
      bookSession.processedPages = [
        makeProcessedPage('p1', bookSession.id, 'c1', 0, 'LEFT', 2480, 3508, {
          manuallyEdited: true,
        }),
        makeProcessedPage('p2', bookSession.id, 'c1', 0, 'RIGHT'),
      ];
      bookSession.bookMetadata = {
        p1: {
          pageId: 'p1',
          gedruktPaginanummer: '99',
          hoofdstuk: 'Eigen hoofdstuk',
          oefeningenEnTitels: ['Handmatige oefening'],
        },
      };

      const updatedBook = applyAiResultToSession(bookSession, {
        analyzedPageIds: ['p1', 'p2'],
        partMetadataUpdates: {},
        bookMetadataUpdates: {
          p1: {
            pageId: 'p1',
            gedruktPaginanummer: '12',
            hoofdstuk: 'AI hoofdstuk',
            oefeningenEnTitels: ['AI oefening'],
          },
          p2: {
            pageId: 'p2',
            gedruktPaginanummer: '13',
            hoofdstuk: 'AI hoofdstuk',
            oefeningenEnTitels: ['Oefening 2'],
          },
        },
      });

      expect(updatedBook.bookMetadata.p1.gedruktPaginanummer).toBe('99');
      expect(updatedBook.bookMetadata.p1.oefeningenEnTitels).toEqual([
        'Handmatige oefening',
      ]);
      expect(updatedBook.processedPages[0].aiAnalyzed).toBeUndefined();
      expect(updatedBook.bookMetadata.p2.gedruktPaginanummer).toBe('13');
      expect(updatedBook.processedPages[1].aiAnalyzed).toBe(true);

      const partsSession = createNewSession('PARTS', 'BW', 'Manual Guard Parts');
      partsSession.rawCaptures = [
        makeRawCapture('c1', partsSession.id, 'PARTS', false),
        makeRawCapture('c2', partsSession.id, 'PARTS', false),
      ];
      partsSession.processedPages = [
        makeProcessedPage('p1', partsSession.id, 'c1', 0, 'SINGLE', 2480, 3508, {
          manuallyEdited: true,
        }),
        makeProcessedPage('p2', partsSession.id, 'c2', 1, 'SINGLE'),
      ];
      partsSession.partMetadata = {
        p1: {
          pageId: 'p1',
          startsNewPart: true,
          titel: 'Handmatig',
          instrument: 'Altsaxofoon 1',
          partijNummer: '1',
          stemming: 'Es',
          paginaInPartij: 1,
        },
      };

      const updatedParts = applyAiResultToSession(partsSession, {
        analyzedPageIds: ['p1', 'p2'],
        partMetadataUpdates: {
          p1: {
            pageId: 'p1',
            startsNewPart: true,
            titel: 'Overschreven',
            instrument: 'Trompet',
            partijNummer: '2',
            stemming: 'Bes',
            paginaInPartij: 1,
          },
          p2: {
            pageId: 'p2',
            startsNewPart: true,
            titel: 'Mars',
            instrument: 'Klarinet',
            partijNummer: '1',
            stemming: 'Bes',
            paginaInPartij: 1,
          },
        },
        bookMetadataUpdates: {},
      });

      expect(updatedParts.partMetadata.p1.instrument).toBe('Altsaxofoon 1');
      expect(updatedParts.bundles[0].filename).toBe('Altsaxofoon_1');
      expect(updatedParts.partMetadata.p2.instrument).toBe('Klarinet');
      expect(updatedParts.bundles[1].filename).toBe('Klarinet');
    });
  });

  describe('5. pdfBuilder: A4 MediaBox, embedded images & BOOK PDF /Outlines', () => {
    it('builds valid A4 300 DPI PDF with doubly-linked /Outlines tree for BOOK mode', async () => {
      const sessionId = 'book-pdf-1';
      const pLeft = makeProcessedPage('p_left', sessionId, 'c1', 0, 'LEFT');
      const pRight = makeProcessedPage('p_right', sessionId, 'c1', 0, 'RIGHT');

      const bookMeta: Record<string, BookPageMetadata> = {
        p_left: {
          pageId: 'p_left',
          gedruktPaginanummer: '14',
          hoofdstuk: 'Hoofdstuk 2',
          oefeningenEnTitels: ['Oefening 12 (ë/é)'],
        },
        p_right: {
          pageId: 'p_right',
          gedruktPaginanummer: '15',
          hoofdstuk: '',
          oefeningenEnTitels: ['Etude in Bes', 'Slotmars'],
        },
      };

      const bundles = buildLocalBookBundles(
        [pRight, pLeft], // intentionally unsorted input
        bookMeta,
        'Lesboek Deel 1',
      );
      expect(bundles).toHaveLength(1);
      expect(bundles[0].pageIds).toEqual(['p_left', 'p_right']);

      const leftBlob = await createSyntheticSheetPngBlob(2480, 3508, [
        { top: 100, left: 200, width: 1000, height: 80, r: 0, g: 0, b: 0 },
      ]);
      const rightBlob = await createSyntheticSheetJpegBlob(2480, 3508);

      const pdfBytes = await buildBundlePdf(
        bundles[0],
        [pLeft, pRight],
        bookMeta,
        async (page) => (page.id === 'p_left' ? leftBlob : rightBlob),
      );

      const loadedDoc = await PDFDocument.load(pdfBytes);
      expect(loadedDoc.getPageCount()).toBe(2);

      // Check exact A4 MediaBox and 1 embedded XObject image per page
      for (let i = 0; i < loadedDoc.getPageCount(); i += 1) {
        const page = loadedDoc.getPage(i);
        const { width, height } = page.getSize();
        expect(width).toBeCloseTo(595.28, 2);
        expect(height).toBeCloseTo(841.89, 2);

        const resources = page.node.Resources();
        const xObjects = resources?.lookupMaybe(PDFName.of('XObject'), PDFDict);
        expect(xObjects?.keys().length).toBe(1);
      }

      // Inspect low-level PDF /Outlines tree
      const pageMode = loadedDoc.catalog.get(PDFName.of('PageMode'));
      expect(pageMode).toBe(PDFName.of('UseOutlines'));

      const outlinesRef = loadedDoc.catalog.get(PDFName.of('Outlines'));
      expect(outlinesRef).toBeInstanceOf(PDFRef);
      const outlinesDict = loadedDoc.context.lookup(outlinesRef, PDFDict);

      const countNum = outlinesDict.lookupMaybe(
        PDFName.of('Count'),
        PDFNumber,
      );
      expect(countNum?.asNumber()).toBe(5);

      const firstRef = outlinesDict.get(PDFName.of('First'));
      const lastRef = outlinesDict.get(PDFName.of('Last'));
      expect(firstRef).toBeInstanceOf(PDFRef);
      expect(lastRef).toBeInstanceOf(PDFRef);

      const titles: string[] = [];
      const destPageRefs: PDFRef[] = [];
      let prevRef: PDFRef | undefined;
      let cursor = firstRef;
      let visitedLastRef: PDFRef | undefined;

      while (cursor instanceof PDFRef) {
        visitedLastRef = cursor;
        const itemDict = loadedDoc.context.lookup(cursor, PDFDict);
        expect(itemDict.get(PDFName.of('Parent'))).toBe(outlinesRef);

        if (prevRef) {
          expect(itemDict.get(PDFName.of('Prev'))).toBe(prevRef);
        } else {
          expect(itemDict.get(PDFName.of('Prev'))).toBeUndefined();
        }

        const titleRaw = itemDict.get(PDFName.of('Title'));
        const titleObj = loadedDoc.context.lookup(titleRaw);
        expect(
          titleObj instanceof PDFHexString || titleObj instanceof PDFString,
        ).toBe(true);
        if (titleObj instanceof PDFHexString || titleObj instanceof PDFString) {
          titles.push(titleObj.decodeText());
        }

        const destArray = itemDict.lookupMaybe(PDFName.of('Dest'), PDFArray);
        expect(destArray).toBeDefined();
        expect(destArray!.size()).toBe(5);
        expect(destArray!.get(1)).toBe(PDFName.of('XYZ'));
        destPageRefs.push(destArray!.get(0) as PDFRef);

        prevRef = cursor;
        cursor = itemDict.get(PDFName.of('Next'));
      }

      expect(visitedLastRef).toBe(lastRef);
      expect(titles).toEqual([
        'Hoofdstuk 2 - Pagina 14',
        'Oefening 12 (ë/é)',
        'Pagina 15',
        'Etude in Bes',
        'Slotmars',
      ]);
      expect(destPageRefs).toEqual([
        loadedDoc.getPage(0).ref,
        loadedDoc.getPage(0).ref,
        loadedDoc.getPage(1).ref,
        loadedDoc.getPage(1).ref,
        loadedDoc.getPage(1).ref,
      ]);
    });

    it('falls back to bookMetadata for /Outlines when bundle.bookmarks is empty', async () => {
      const sessionId = 'book-fallback-1';
      const p1 = makeProcessedPage('p1', sessionId, 'c1', 0, 'LEFT');
      const bookMeta: Record<string, BookPageMetadata> = {
        p1: {
          pageId: 'p1',
          gedruktPaginanummer: '7',
          hoofdstuk: 'Deel A',
          oefeningenEnTitels: ['Oefening 7.1'],
        },
      };
      const blob = await createSyntheticSheetJpegBlob(2480, 3508);
      const pdfBytes = await buildBundlePdf(
        {
          id: 'b1',
          mode: 'BOOK',
          filename: 'Fallback_Boek',
          pageIds: ['p1'],
          bookmarks: [],
        },
        [p1],
        bookMeta,
        async () => blob,
      );

      const doc = await PDFDocument.load(pdfBytes);
      const outlinesRef = doc.catalog.get(PDFName.of('Outlines'));
      const outlinesDict = doc.context.lookup(outlinesRef, PDFDict);
      expect(
        outlinesDict.lookupMaybe(PDFName.of('Count'), PDFNumber)?.asNumber(),
      ).toBe(2);
    });

    it('handles NaN pageIndexInBundle and undefined bookmarks gracefully without throwing', async () => {
      const sessionId = 'book-malformed-bookmarks';
      const p1 = makeProcessedPage('p1', sessionId, 'c1', 0, 'LEFT');
      const bookMeta = {
        p1: {
          pageId: 'p1',
          gedruktPaginanummer: '3',
          hoofdstuk: 'Hoofdstuk 1',
          oefeningenEnTitels: undefined as unknown as string[],
        },
      } satisfies Record<string, BookPageMetadata>;

      const blob = await createSyntheticSheetJpegBlob(2480, 3508);

      // 1. NaN pageIndexInBundle clamps safely to page 0
      const nanBytes = await buildBundlePdf(
        {
          id: 'b-nan',
          mode: 'BOOK',
          filename: 'NaN_Bookmark_Boek',
          pageIds: ['p1'],
          bookmarks: [{ title: 'Broken index', pageIndexInBundle: Number.NaN }],
        },
        [p1],
        bookMeta,
        async () => blob,
      );
      const nanDoc = await PDFDocument.load(nanBytes);
      expect(nanDoc.getPageCount()).toBe(1);
      const nanOutlinesRef = nanDoc.catalog.get(PDFName.of('Outlines'));
      const nanOutlinesDict = nanDoc.context.lookup(nanOutlinesRef, PDFDict);
      expect(
        nanOutlinesDict.lookupMaybe(PDFName.of('Count'), PDFNumber)?.asNumber(),
      ).toBe(1);
      const nanFirstRef = nanOutlinesDict.get(PDFName.of('First'));
      const nanFirstDict = nanDoc.context.lookup(nanFirstRef, PDFDict);
      const nanDest = nanFirstDict.lookupMaybe(PDFName.of('Dest'), PDFArray);
      expect(nanDest?.get(0)).toBe(nanDoc.getPage(0).ref);

      // 2. undefined bookmarks + non-array oefeningenEnTitels falls back safely
      const undefBytes = await buildBundlePdf(
        {
          id: 'b-undef',
          mode: 'BOOK',
          filename: 'Undef_Bookmark_Boek',
          pageIds: ['p1'],
          bookmarks: undefined as unknown as [],
        },
        [p1],
        bookMeta,
        async () => blob,
      );
      const undefDoc = await PDFDocument.load(undefBytes);
      expect(undefDoc.getPageCount()).toBe(1);
      const undefOutlinesRef = undefDoc.catalog.get(PDFName.of('Outlines'));
      const undefOutlinesDict = undefDoc.context.lookup(
        undefOutlinesRef,
        PDFDict,
      );
      expect(
        undefOutlinesDict
          .lookupMaybe(PDFName.of('Count'), PDFNumber)
          ?.asNumber(),
      ).toBe(1);
    });
  });
});
