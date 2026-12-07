import type {
  BookPageMetadata,
  ExportBookmark,
  ExportBundle,
  PartMetadata,
  ProcessedPage,
  RawCaptureItem,
  SpreadSide,
} from '../types/scanner';

const SPREAD_ORDER: Record<SpreadSide, number> = {
  SINGLE: 0,
  LEFT: 1,
  RIGHT: 2,
};

export const DEFAULT_PART_FILENAME = 'Onbekende_Partij';
export const DEFAULT_BOOK_FILENAME = 'Lesboek_Bundel';
const MAX_FILENAME_LENGTH = 120;

export interface LocalPartGroupingOptions {
  existingPartMetadata?: Record<string, PartMetadata>;
  headerByPageId?: Record<string, boolean>;
  fallbackPrefix?: string;
}

export interface LocalPartGroupingResult {
  bundles: ExportBundle[];
  partMetadata: Record<string, PartMetadata>;
}

/**
 * Deterministic ordering of processed pages by sequenceIndex, spreadSide (SINGLE < LEFT < RIGHT), and id.
 */
export function sortProcessedPages(
  pages: readonly ProcessedPage[],
): ProcessedPage[] {
  return [...pages].sort((a, b) => {
    if (a.sequenceIndex !== b.sequenceIndex) {
      return a.sequenceIndex - b.sequenceIndex;
    }
    const spreadDiff = SPREAD_ORDER[a.spreadSide] - SPREAD_ORDER[b.spreadSide];
    if (spreadDiff !== 0) {
      return spreadDiff;
    }
    if (a.id < b.id) return -1;
    if (a.id > b.id) return 1;
    return 0;
  });
}

/**
 * Sanitizes an instrument or title string into a safe filename stem without
 * applying ensemble/association-profile guessing.
 */
export function sanitizeFilename(
  raw: string,
  fallback: string = DEFAULT_PART_FILENAME,
): string {
  if (typeof raw !== 'string') {
    return fallback;
  }

  let normalized = raw
    .trim()
    .replace(/♭/g, 'b')
    .replace(/♯/g, 'is')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '');

  normalized = normalized
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^[ _-]+|[ _-]+$/g, '');

  if (normalized.length > MAX_FILENAME_LENGTH) {
    normalized = normalized
      .slice(0, MAX_FILENAME_LENGTH)
      .replace(/^[ _-]+|[ _-]+$/g, '');
  }

  return normalized.length > 0 ? normalized : fallback;
}

interface RowProfile {
  darkCount: number;
  density: number;
  span: number;
}

interface VerticalBand {
  startY: number;
  endY: number;
  rowCount: number;
  peakDensity: number;
  maxSpan: number;
}

/**
 * Offline pixel heuristic inspecting the top 25% of a cleaned page (grayscale or RGBA)
 * to distinguish title header blocks/text above staves from immediate 5-line staves or blank margins.
 */
export function detectHasTitleHeader(
  rgbaOrGrayPixels: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
): boolean {
  if (
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return false;
  }

  const w = Math.floor(width);
  const h = Math.floor(height);
  const pixelCount = w * h;

  let stride: 1 | 4;
  if (rgbaOrGrayPixels.length === pixelCount) {
    stride = 1;
  } else if (rgbaOrGrayPixels.length === pixelCount * 4) {
    stride = 4;
  } else {
    return false;
  }

  const topEnd = Math.max(1, Math.floor(h * 0.25));
  const darkThreshold = 160;
  const activeRowMinDensity = 0.008;
  const maxStaffLineRows = Math.max(4, Math.ceil(h * 0.0045));

  const rows: RowProfile[] = new Array(topEnd);
  const candidateDenseRow: boolean[] = new Array(topEnd).fill(false);

  for (let y = 0; y < topEnd; y += 1) {
    let darkCount = 0;
    let minX = w;
    let maxX = -1;
    const rowBase = y * w * stride;

    for (let x = 0; x < w; x += 1) {
      const idx = rowBase + x * stride;
      let lum: number;
      if (stride === 1) {
        lum = rgbaOrGrayPixels[idx];
      } else {
        const alpha = rgbaOrGrayPixels[idx + 3];
        if (alpha < 128) {
          lum = 255;
        } else {
          lum =
            0.299 * rgbaOrGrayPixels[idx] +
            0.587 * rgbaOrGrayPixels[idx + 1] +
            0.114 * rgbaOrGrayPixels[idx + 2];
        }
      }

      if (lum < darkThreshold) {
        darkCount += 1;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
      }
    }

    const density = darkCount / w;
    const span = darkCount > 0 ? (maxX - minX + 1) / w : 0;
    rows[y] = { darkCount, density, span };
    if (density >= 0.38 && span >= 0.45) {
      candidateDenseRow[y] = true;
    }
  }

  // Locate contiguous thin horizontal staff-line runs inside topEnd;
  // thick solid blocks (> maxStaffLineRows) are NOT staff lines.
  const isStaffRow: boolean[] = new Array(topEnd).fill(false);
  const staffRuns: Array<{ startY: number; endY: number }> = [];
  let runStart = -1;
  for (let y = 0; y < topEnd; y += 1) {
    if (candidateDenseRow[y]) {
      if (runStart === -1) runStart = y;
    } else if (runStart !== -1) {
      const runLen = y - runStart;
      if (runLen <= maxStaffLineRows) {
        staffRuns.push({ startY: runStart, endY: y - 1 });
        for (let r = runStart; r < y; r += 1) {
          isStaffRow[r] = true;
        }
      }
      runStart = -1;
    }
  }
  if (runStart !== -1) {
    const runLen = topEnd - runStart;
    if (runLen <= maxStaffLineRows) {
      staffRuns.push({ startY: runStart, endY: topEnd - 1 });
      for (let r = runStart; r < topEnd; r += 1) {
        isStaffRow[r] = true;
      }
    }
  }

  // Detect first 5-line (or 3+ line) staff cluster in topEnd with consistent inter-line spacing
  let firstStaffY = topEnd;
  const maxStaffGap = Math.max(24, Math.round(h * 0.025));
  const clusterWindow = Math.max(30, Math.round(h * 0.14));
  if (staffRuns.length >= 3) {
    for (let i = 0; i <= staffRuns.length - 3; i += 1) {
      const gap1 = staffRuns[i + 1].startY - staffRuns[i].endY;
      const gap2 = staffRuns[i + 2].startY - staffRuns[i + 1].endY;
      const minGap = Math.min(gap1, gap2);
      const maxGap = Math.max(gap1, gap2);
      if (
        gap1 >= 1 &&
        gap2 >= 1 &&
        gap1 <= maxStaffGap &&
        gap2 <= maxStaffGap &&
        maxGap <= Math.max(4, minGap * 2.5) &&
        staffRuns[i + 2].endY - staffRuns[i].startY <= clusterWindow
      ) {
        firstStaffY = staffRuns[i].startY;
        break;
      }
    }
  }

  // Group contiguous active rows strictly above firstStaffY (excluding staff-line rows)
  const bands: VerticalBand[] = [];
  let current: VerticalBand | null = null;
  for (let y = 0; y < firstStaffY; y += 1) {
    const row = rows[y];
    const active = row.density >= activeRowMinDensity && !isStaffRow[y];
    if (active) {
      if (!current) {
        current = {
          startY: y,
          endY: y,
          rowCount: 1,
          peakDensity: row.density,
          maxSpan: row.span,
        };
      } else {
        current.endY = y;
        current.rowCount += 1;
        if (row.density > current.peakDensity) current.peakDensity = row.density;
        if (row.span > current.maxSpan) current.maxSpan = row.span;
      }
    } else if (current) {
      bands.push(current);
      current = null;
    }
  }
  if (current) {
    bands.push(current);
  }

  const minTitleRows = Math.max(3, Math.round(h * 0.005));
  for (const band of bands) {
    if (band.rowCount < minTitleRows) {
      continue;
    }
    if (band.maxSpan < 0.08) {
      continue;
    }
    if (band.peakDensity < 0.38 || band.rowCount > maxStaffLineRows) {
      return true;
    }
  }

  return false;
}

function isLocalPartGroupingOptions(
  value: Record<string, PartMetadata> | LocalPartGroupingOptions | undefined,
): value is LocalPartGroupingOptions {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const candidate = value as LocalPartGroupingOptions;
  return (
    candidate.existingPartMetadata !== undefined ||
    candidate.headerByPageId !== undefined ||
    typeof candidate.fallbackPrefix === 'string'
  );
}

function normalizeGroupingArgs(
  arg1: readonly RawCaptureItem[] | readonly ProcessedPage[],
  arg2: readonly ProcessedPage[] | readonly RawCaptureItem[],
  arg3?: Record<string, PartMetadata> | LocalPartGroupingOptions,
): {
  rawCaptures: readonly RawCaptureItem[];
  pages: readonly ProcessedPage[];
  options: LocalPartGroupingOptions;
} {
  let rawCaptures: readonly RawCaptureItem[];
  let pages: readonly ProcessedPage[];

  const firstItem1 = arg1[0];
  const firstItem2 = arg2[0];

  if (firstItem1 && 'rawCaptureId' in firstItem1) {
    pages = arg1 as readonly ProcessedPage[];
    rawCaptures = arg2 as readonly RawCaptureItem[];
  } else if (firstItem1 && ('rawBlobKey' in firstItem1 || 'manualDividerAfter' in firstItem1)) {
    rawCaptures = arg1 as readonly RawCaptureItem[];
    pages = arg2 as readonly ProcessedPage[];
  } else if (firstItem2 && 'rawCaptureId' in firstItem2) {
    rawCaptures = arg1 as readonly RawCaptureItem[];
    pages = arg2 as readonly ProcessedPage[];
  } else {
    pages = arg1 as readonly ProcessedPage[];
    rawCaptures = arg2 as readonly RawCaptureItem[];
  }

  const options: LocalPartGroupingOptions = isLocalPartGroupingOptions(arg3)
    ? arg3
    : { existingPartMetadata: arg3 ?? {} };

  return { rawCaptures, pages, options };
}

function allocateUniqueFilename(
  baseStem: string,
  usedFilenames: Set<string>,
): string {
  const sanitized = sanitizeFilename(baseStem);
  let candidate = sanitized;
  let suffix = 2;
  while (usedFilenames.has(candidate.toLowerCase())) {
    candidate = `${sanitized}_${suffix}`;
    suffix += 1;
  }
  usedFilenames.add(candidate.toLowerCase());
  return candidate;
}

function allocateUniqueBundleId(
  preferredId: string,
  usedIds: Set<string>,
): string {
  let candidate = preferredId;
  let suffix = 2;
  while (usedIds.has(candidate)) {
    candidate = `${preferredId}-${suffix}`;
    suffix += 1;
  }
  usedIds.add(candidate);
  return candidate;
}

function clonePartMetadataRecord(
  record?: Record<string, PartMetadata>,
): Record<string, PartMetadata> {
  if (!record) return {};
  const copy: Record<string, PartMetadata> = {};
  for (const [key, value] of Object.entries(record)) {
    copy[key] = { ...value };
  }
  return copy;
}

function ensurePartMeta(
  map: Record<string, PartMetadata>,
  pageId: string,
): PartMetadata {
  const existing = map[pageId];
  if (existing) {
    return existing;
  }
  const created: PartMetadata = {
    pageId,
    startsNewPart: false,
    titel: '',
    instrument: '',
    partijNummer: '',
    stemming: '',
    paginaInPartij: 1,
  };
  map[pageId] = created;
  return created;
}

/**
 * Offline grouping for PARTS mode.
 * Honors `manualDividerAfter` hard boundaries, existing metadata (`manuallyEdited`/`aiAnalyzed`),
 * and optional `headerByPageId` pixel heuristics, while deduplicating output filenames.
 */
export function buildLocalPartBundles(
  rawCaptures: readonly RawCaptureItem[],
  pages: readonly ProcessedPage[],
  existingMetadataOrOptions?: Record<string, PartMetadata> | LocalPartGroupingOptions,
): LocalPartGroupingResult;
export function buildLocalPartBundles(
  pages: readonly ProcessedPage[],
  rawCaptures: readonly RawCaptureItem[],
  existingMetadataOrOptions?: Record<string, PartMetadata> | LocalPartGroupingOptions,
): LocalPartGroupingResult;
export function buildLocalPartBundles(
  arg1: readonly RawCaptureItem[] | readonly ProcessedPage[],
  arg2: readonly ProcessedPage[] | readonly RawCaptureItem[],
  arg3?: Record<string, PartMetadata> | LocalPartGroupingOptions,
): LocalPartGroupingResult {
  const { rawCaptures, pages, options } = normalizeGroupingArgs(arg1, arg2, arg3);
  const existingPartMetadata = options.existingPartMetadata ?? {};
  const headerByPageId = options.headerByPageId;
  const fallbackPrefix = options.fallbackPrefix?.trim() || 'Partij';

  const sortedPages = sortProcessedPages(pages);
  if (sortedPages.length === 0) {
    return { bundles: [], partMetadata: {} };
  }

  const rawCaptureById = new Map<string, RawCaptureItem>();
  for (const capture of rawCaptures) {
    rawCaptureById.set(capture.id, capture);
  }

  // Track last sorted index per rawCaptureId so manualDividerAfter applies after a spread's final side.
  const lastIndexByCaptureId = new Map<string, number>();
  for (let i = 0; i < sortedPages.length; i += 1) {
    lastIndexByCaptureId.set(sortedPages[i].rawCaptureId, i);
  }

  const groups: ProcessedPage[][] = [];
  let currentGroup: ProcessedPage[] = [];

  for (let i = 0; i < sortedPages.length; i += 1) {
    const page = sortedPages[i];
    const prevPage = i > 0 ? sortedPages[i - 1] : undefined;
    const prevCapture = prevPage
      ? rawCaptureById.get(prevPage.rawCaptureId)
      : undefined;
    const prevCaptureEnded =
      prevPage !== undefined &&
      lastIndexByCaptureId.get(prevPage.rawCaptureId) === i - 1;

    const forcedByDivider =
      i === 0 || Boolean(prevCapture?.manualDividerAfter && prevCaptureEnded);
    const forcedMerge =
      i > 0 &&
      Boolean(
        prevCapture?.manualMergeAfter &&
          prevCaptureEnded &&
          !prevCapture?.manualDividerAfter,
      );

    const existing = existingPartMetadata[page.id];
    const detectedHeader = headerByPageId?.[page.id];

    let startsNewPart: boolean;
    if (forcedByDivider) {
      startsNewPart = true;
    } else if (forcedMerge) {
      startsNewPart = false;
    } else if (existing && (page.manuallyEdited || page.aiAnalyzed)) {
      startsNewPart = existing.startsNewPart;
    } else if (detectedHeader !== undefined) {
      startsNewPart = detectedHeader;
    } else if (existing) {
      startsNewPart = existing.startsNewPart;
    } else {
      startsNewPart = false;
    }

    if (startsNewPart || currentGroup.length === 0) {
      currentGroup = [page];
      groups.push(currentGroup);
    } else {
      currentGroup.push(page);
    }
  }

  const usedFilenames = new Set<string>();
  const bundles: ExportBundle[] = [];
  const nextPartMetadata: Record<string, PartMetadata> = {};

  for (let bundleIdx = 0; bundleIdx < groups.length; bundleIdx += 1) {
    const groupPages = groups[bundleIdx];

    let rawLabel = '';
    for (const p of groupPages) {
      const meta = existingPartMetadata[p.id];
      const inst = meta?.instrument?.trim() ?? '';
      const title = meta?.titel?.trim() ?? '';
      if (inst.length > 0) {
        rawLabel = inst;
        break;
      }
      if (title.length > 0 && rawLabel.length === 0) {
        rawLabel = title;
      }
    }

    const fallbackLabel = `${fallbackPrefix} ${bundleIdx + 1}`;
    const displayLabel = rawLabel.length > 0 ? rawLabel : fallbackLabel;
    const filename = allocateUniqueFilename(
      rawLabel.length > 0 ? rawLabel : `${fallbackPrefix}_${bundleIdx + 1}`,
      usedFilenames,
    );

    const bookmarks: ExportBookmark[] = [];
    const pageIds: string[] = [];

    for (let pageIdx = 0; pageIdx < groupPages.length; pageIdx += 1) {
      const page = groupPages[pageIdx];
      pageIds.push(page.id);

      const existing = existingPartMetadata[page.id];
      nextPartMetadata[page.id] = {
        pageId: page.id,
        startsNewPart: pageIdx === 0,
        titel: existing?.titel ?? '',
        instrument: existing?.instrument ?? '',
        partijNummer: existing?.partijNummer ?? '',
        stemming: existing?.stemming ?? '',
        paginaInPartij: pageIdx + 1,
      };

      bookmarks.push({
        title:
          pageIdx === 0
            ? displayLabel
            : `${displayLabel} - Pagina ${pageIdx + 1}`,
        pageIndexInBundle: pageIdx,
      });
    }

    bundles.push({
      id: `part-bundle-${bundleIdx + 1}`,
      mode: 'PARTS',
      filename,
      pageIds,
      bookmarks,
    });
  }

  return {
    bundles,
    partMetadata: nextPartMetadata,
  };
}

/**
 * Splits an existing ExportBundle cleanly starting at `pageId`, creating a new bundle
 * and updating `startsNewPart`, `paginaInPartij`, and shifted bookmarks immutably.
 */
export function splitBundleAtPage(
  bundles: readonly ExportBundle[],
  pageId: string,
  partMetadata?: Record<string, PartMetadata>,
): LocalPartGroupingResult {
  const nextMeta = clonePartMetadataRecord(partMetadata);
  const clonedBundles = bundles.map((b) => ({
    ...b,
    pageIds: [...b.pageIds],
    bookmarks: b.bookmarks.map((bm) => ({ ...bm })),
  }));

  const targetBundleIdx = clonedBundles.findIndex((b) =>
    b.pageIds.includes(pageId),
  );
  if (targetBundleIdx === -1) {
    return { bundles: clonedBundles, partMetadata: nextMeta };
  }

  const targetBundle = clonedBundles[targetBundleIdx];
  const splitIdx = targetBundle.pageIds.indexOf(pageId);
  if (splitIdx <= 0) {
    return { bundles: clonedBundles, partMetadata: nextMeta };
  }

  const leftPageIds = targetBundle.pageIds.slice(0, splitIdx);
  const rightPageIds = targetBundle.pageIds.slice(splitIdx);

  const usedIds = new Set(clonedBundles.map((b) => b.id));
  const usedFilenames = new Set(
    clonedBundles.map((b) => b.filename.toLowerCase()),
  );

  const rightMeta = nextMeta[pageId];
  const rightRawLabel =
    rightMeta?.instrument?.trim() ||
    rightMeta?.titel?.trim() ||
    `Partij_${clonedBundles.length + 1}`;
  const rightFilename = allocateUniqueFilename(rightRawLabel, usedFilenames);
  const rightId = allocateUniqueBundleId(
    `${targetBundle.id}-split`,
    usedIds,
  );

  const leftBookmarks = targetBundle.bookmarks
    .filter((bm) => bm.pageIndexInBundle < splitIdx)
    .map((bm) => ({ ...bm }));
  if (leftBookmarks.length === 0) {
    leftBookmarks.push({
      title: targetBundle.filename,
      pageIndexInBundle: 0,
    });
  }

  const rightBookmarks = targetBundle.bookmarks
    .filter((bm) => bm.pageIndexInBundle >= splitIdx)
    .map((bm) => ({
      title: bm.title,
      pageIndexInBundle: bm.pageIndexInBundle - splitIdx,
    }));
  if (rightBookmarks.length === 0) {
    rightBookmarks.push({
      title: rightRawLabel,
      pageIndexInBundle: 0,
    });
  }

  for (let i = 0; i < leftPageIds.length; i += 1) {
    const meta = ensurePartMeta(nextMeta, leftPageIds[i]);
    meta.startsNewPart = i === 0;
    meta.paginaInPartij = i + 1;
  }

  for (let i = 0; i < rightPageIds.length; i += 1) {
    const meta = ensurePartMeta(nextMeta, rightPageIds[i]);
    meta.startsNewPart = i === 0;
    meta.paginaInPartij = i + 1;
  }

  const leftBundle: ExportBundle = {
    ...targetBundle,
    pageIds: leftPageIds,
    bookmarks: leftBookmarks,
  };

  const rightBundle: ExportBundle = {
    id: rightId,
    mode: targetBundle.mode,
    filename: rightFilename,
    pageIds: rightPageIds,
    bookmarks: rightBookmarks,
  };

  const nextBundles = [
    ...clonedBundles.slice(0, targetBundleIdx),
    leftBundle,
    rightBundle,
    ...clonedBundles.slice(targetBundleIdx + 1),
  ];

  return {
    bundles: nextBundles,
    partMetadata: nextMeta,
  };
}

/**
 * Merges the specified bundle into the immediately preceding bundle immutably,
 * updating `startsNewPart`, `paginaInPartij`, and bookmark offsets.
 */
export function mergeBundleWithPrevious(
  bundles: readonly ExportBundle[],
  bundleId: string,
  partMetadata?: Record<string, PartMetadata>,
): LocalPartGroupingResult {
  const nextMeta = clonePartMetadataRecord(partMetadata);
  const clonedBundles = bundles.map((b) => ({
    ...b,
    pageIds: [...b.pageIds],
    bookmarks: b.bookmarks.map((bm) => ({ ...bm })),
  }));

  const targetIdx = clonedBundles.findIndex((b) => b.id === bundleId);
  if (targetIdx <= 0) {
    return { bundles: clonedBundles, partMetadata: nextMeta };
  }

  const prevBundle = clonedBundles[targetIdx - 1];
  const currBundle = clonedBundles[targetIdx];
  const prevLength = prevBundle.pageIds.length;

  const mergedPageIds = [...prevBundle.pageIds, ...currBundle.pageIds];
  const mergedBookmarks: ExportBookmark[] = [
    ...prevBundle.bookmarks.map((bm) => ({ ...bm })),
    ...currBundle.bookmarks.map((bm) => ({
      title: bm.title,
      pageIndexInBundle: bm.pageIndexInBundle + prevLength,
    })),
  ];

  for (let i = 0; i < mergedPageIds.length; i += 1) {
    const meta = ensurePartMeta(nextMeta, mergedPageIds[i]);
    meta.startsNewPart = i === 0;
    meta.paginaInPartij = i + 1;
  }

  const mergedBundle: ExportBundle = {
    ...prevBundle,
    pageIds: mergedPageIds,
    bookmarks: mergedBookmarks,
  };

  const nextBundles = [
    ...clonedBundles.slice(0, targetIdx - 1),
    mergedBundle,
    ...clonedBundles.slice(targetIdx + 1),
  ];

  return {
    bundles: nextBundles,
    partMetadata: nextMeta,
  };
}

/**
 * Builds an ordered BOOK ExportBundle maintaining LEFT -> RIGHT spread sequence
 * and sequential ExportBookmarks for every printed page number and exercise title.
 */
export function buildLocalBookBundles(
  pages: readonly ProcessedPage[],
  existingMetadata?: Record<string, BookPageMetadata>,
  bookFilename = DEFAULT_BOOK_FILENAME,
): ExportBundle[] {
  const sortedPages = sortProcessedPages(pages);
  if (sortedPages.length === 0) {
    return [];
  }

  const bookmarks: ExportBookmark[] = [];
  const pageIds: string[] = [];

  for (let i = 0; i < sortedPages.length; i += 1) {
    const page = sortedPages[i];
    pageIds.push(page.id);

    const meta = existingMetadata?.[page.id];
    const printedNum = meta?.gedruktPaginanummer?.trim() ?? '';
    const chapter = meta?.hoofdstuk?.trim() ?? '';

    let pageTitle: string;
    if (printedNum.length > 0 && chapter.length > 0) {
      pageTitle = `${chapter} - Pagina ${printedNum}`;
    } else if (printedNum.length > 0) {
      pageTitle = `Pagina ${printedNum}`;
    } else if (chapter.length > 0) {
      pageTitle = `${chapter} - Pagina ${i + 1}`;
    } else {
      pageTitle = `Pagina ${i + 1}`;
    }

    bookmarks.push({
      title: pageTitle,
      pageIndexInBundle: i,
    });

    const exercises = meta?.oefeningenEnTitels ?? [];
    for (const rawExercise of exercises) {
      const trimmed = rawExercise.trim();
      if (trimmed.length > 0) {
        bookmarks.push({
          title: trimmed,
          pageIndexInBundle: i,
        });
      }
    }
  }

  return [
    {
      id: 'book-bundle-1',
      mode: 'BOOK',
      filename: sanitizeFilename(bookFilename, DEFAULT_BOOK_FILENAME),
      pageIds,
      bookmarks,
    },
  ];
}
