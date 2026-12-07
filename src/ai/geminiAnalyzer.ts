import { assertNoBase64 } from '../db/storage';
import { GEMINI_API_KEY_STORAGE_KEY, loadSettings } from '../store/sessionStore';
import type {
  AiBatchResult,
  BookPageMetadata,
  PartMetadata,
  ProcessedPage,
  RawCaptureItem,
  ScanSession,
  StripPreviewSummary,
} from '../types/scanner';
import {
  buildLocalBookBundles,
  buildLocalPartBundles,
  sortProcessedPages,
} from './localHeuristics';
import { createAnalysisStrip, type StripCropOptions } from './stripCropper';

export const GEMINI_FLASH_ENDPOINT =
  'https://generativelanguage.googleapis.com/v1beta/models/gemini-3-flash-preview:generateContent';

export interface AnalyzeGeminiOptions {
  apiKey?: string;
  selectedPageIds?: string[];
  fetchFn?: typeof fetch;
  stripOptions?: StripCropOptions;
}

const PARTS_PROMPT =
  'Extraheer per bladmuziekstrook JSON: pageId, startsNewPart (boolean, true bij titel/partijkop of nieuwe partij), titel, instrument (letterlijk zoals gedrukt), partijNummer, stemming.';

const BOOK_PROMPT =
  'Extraheer per lesboekstrook (bovenste 12% + onderste 12%) JSON: pageId, gedruktPaginanummer, hoofdstuk, oefeningenEnTitels (string[]).';

const PARTS_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    pages: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          pageId: { type: 'STRING' },
          startsNewPart: { type: 'BOOLEAN' },
          titel: { type: 'STRING' },
          instrument: { type: 'STRING' },
          partijNummer: { type: 'STRING' },
          stemming: { type: 'STRING' },
        },
        required: [
          'pageId',
          'startsNewPart',
          'titel',
          'instrument',
          'partijNummer',
          'stemming',
        ],
      },
    },
  },
  required: ['pages'],
} as const;

const BOOK_RESPONSE_SCHEMA = {
  type: 'OBJECT',
  properties: {
    pages: {
      type: 'ARRAY',
      items: {
        type: 'OBJECT',
        properties: {
          pageId: { type: 'STRING' },
          gedruktPaginanummer: { type: 'STRING' },
          hoofdstuk: { type: 'STRING' },
          oefeningenEnTitels: {
            type: 'ARRAY',
            items: { type: 'STRING' },
          },
        },
        required: [
          'pageId',
          'gedruktPaginanummer',
          'hoofdstuk',
          'oefeningenEnTitels',
        ],
      },
    },
  },
  required: ['pages'],
} as const;

function isPageResolved(session: ScanSession, page: ProcessedPage): boolean {
  if (page.aiAnalyzed === true || page.manuallyEdited === true) {
    return true;
  }

  if (session.mode === 'PARTS') {
    const meta = session.partMetadata[page.id];
    if (!meta) return false;
    return (
      meta.instrument.trim().length > 0 || meta.titel.trim().length > 0
    );
  }

  const bookMeta = session.bookMetadata[page.id];
  if (!bookMeta) return false;
  return (
    bookMeta.gedruktPaginanummer.trim().length > 0 ||
    bookMeta.hoofdstuk.trim().length > 0 ||
    bookMeta.oefeningenEnTitels.some((item) => item.trim().length > 0)
  );
}

/**
 * Determines which pages require AI analysis while skipping already AI-analyzed,
 * manually edited, or metadata-populated pages.
 */
export function getUnresolvedTargetPages(
  session: ScanSession,
  selectedPageIds?: string[],
): StripPreviewSummary {
  const sorted = sortProcessedPages(session.processedPages);
  const selectedSet =
    selectedPageIds !== undefined ? new Set(selectedPageIds) : null;

  const eligiblePages =
    selectedSet !== null
      ? sorted.filter((page) => selectedSet.has(page.id))
      : sorted;

  const targetPageIds: string[] = [];
  let skippedResolvedPages = 0;

  for (const page of eligiblePages) {
    if (isPageResolved(session, page)) {
      skippedResolvedPages += 1;
    } else {
      targetPageIds.push(page.id);
    }
  }

  return {
    totalEligiblePages: eligiblePages.length,
    skippedResolvedPages,
    targetPageIds,
  };
}

function resolveGeminiApiKey(explicitApiKey?: string): string {
  if (explicitApiKey !== undefined) {
    return explicitApiKey.trim();
  }
  if (typeof localStorage === 'undefined') {
    return '';
  }
  const directKey = (
    localStorage.getItem(GEMINI_API_KEY_STORAGE_KEY) ?? ''
  ).trim();
  if (directKey.length > 0) {
    return directKey;
  }
  return loadSettings().geminiApiKey.trim();
}

async function blobToEphemeralBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const chunkSize = 0x8000;
  const chunks: string[] = [];
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, i + chunkSize);
    chunks.push(String.fromCharCode(...slice));
  }
  return btoa(chunks.join(''));
}

function extractResponseText(payload: unknown): string {
  if (typeof payload !== 'object' || payload === null) {
    throw new Error('Ongeldig antwoord ontvangen van Gemini API.');
  }
  const candidates = (payload as { candidates?: unknown[] }).candidates;
  if (!Array.isArray(candidates) || candidates.length === 0) {
    throw new Error('Gemini API gaf geen resultaten (candidates) terug.');
  }
  const firstCandidate = candidates[0] as {
    content?: { parts?: Array<{ text?: string }> };
  };
  const parts = firstCandidate?.content?.parts;
  if (!Array.isArray(parts)) {
    throw new Error('Gemini-respons bevat geen tekstdelen.');
  }
  const rawText = parts
    .map((p) => (typeof p?.text === 'string' ? p.text : ''))
    .join('')
    .trim();

  if (rawText.length === 0) {
    throw new Error('Gemini-respons bevat een lege JSON-tekst.');
  }

  // Defensively strip optional markdown code fences if present
  return rawText
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
}

function getManualDividerPageSet(
  sortedPages: readonly ProcessedPage[],
  rawCaptures: readonly RawCaptureItem[],
): Set<string> {
  const forcedPages = new Set<string>();
  if (sortedPages.length === 0) {
    return forcedPages;
  }

  const captureById = new Map<string, RawCaptureItem>();
  for (const capture of rawCaptures) {
    captureById.set(capture.id, capture);
  }

  const lastIndexByCaptureId = new Map<string, number>();
  for (let i = 0; i < sortedPages.length; i += 1) {
    lastIndexByCaptureId.set(sortedPages[i].rawCaptureId, i);
  }

  forcedPages.add(sortedPages[0].id);

  for (let i = 1; i < sortedPages.length; i += 1) {
    const prevPage = sortedPages[i - 1];
    const prevCapture = captureById.get(prevPage.rawCaptureId);
    const prevCaptureEnded =
      lastIndexByCaptureId.get(prevPage.rawCaptureId) === i - 1;
    if (prevCapture?.manualDividerAfter && prevCaptureEnded) {
      forcedPages.add(sortedPages[i].id);
    }
  }

  return forcedPages;
}

function getManualMergedPageSet(
  sortedPages: readonly ProcessedPage[],
  rawCaptures: readonly RawCaptureItem[],
): Set<string> {
  const mergedPages = new Set<string>();
  if (sortedPages.length <= 1) {
    return mergedPages;
  }

  const captureById = new Map<string, RawCaptureItem>();
  for (const capture of rawCaptures) {
    captureById.set(capture.id, capture);
  }

  const lastIndexByCaptureId = new Map<string, number>();
  for (let i = 0; i < sortedPages.length; i += 1) {
    lastIndexByCaptureId.set(sortedPages[i].rawCaptureId, i);
  }

  for (let i = 1; i < sortedPages.length; i += 1) {
    const prevPage = sortedPages[i - 1];
    const prevCapture = captureById.get(prevPage.rawCaptureId);
    const prevCaptureEnded =
      lastIndexByCaptureId.get(prevPage.rawCaptureId) === i - 1;
    if (
      prevCapture?.manualMergeAfter &&
      !prevCapture.manualDividerAfter &&
      prevCaptureEnded
    ) {
      mergedPages.add(sortedPages[i].id);
    }
  }

  return mergedPages;
}

interface RawGeminiPartEntry {
  pageId?: unknown;
  startsNewPart?: unknown;
  titel?: unknown;
  instrument?: unknown;
  partijNummer?: unknown;
  stemming?: unknown;
}

interface RawGeminiBookEntry {
  pageId?: unknown;
  gedruktPaginanummer?: unknown;
  hoofdstuk?: unknown;
  oefeningenEnTitels?: unknown;
}

function matchGeminiEntriesToPages<T extends { pageId?: unknown }>(
  rawEntries: readonly T[],
  targetPages: readonly ProcessedPage[],
): Map<string, T> {
  const targetIdSet = new Set(targetPages.map((p) => p.id));
  const matchedById = new Map<string, T>();
  const matchedEntryIndices = new Set<number>();

  // Pass 1: Match entries whose trimmed pageId is in targetIdSet
  for (let i = 0; i < rawEntries.length; i += 1) {
    const entry = rawEntries[i];
    const entryId =
      typeof entry?.pageId === 'string' ? entry.pageId.trim() : '';
    if (entryId && targetIdSet.has(entryId) && !matchedById.has(entryId)) {
      matchedById.set(entryId, entry);
      matchedEntryIndices.add(i);
    }
  }

  // Pass 2: Pair remaining unmatched entries sequentially with remaining unmatched targetPages
  const unmatchedPages = targetPages.filter((p) => !matchedById.has(p.id));
  const unmatchedEntries = rawEntries.filter(
    (_, idx) => !matchedEntryIndices.has(idx),
  );
  const pairCount = Math.min(unmatchedPages.length, unmatchedEntries.length);
  for (let k = 0; k < pairCount; k += 1) {
    matchedById.set(unmatchedPages[k].id, unmatchedEntries[k]);
  }

  return matchedById;
}

/**
 * Strictly optional on-demand batch analyzer using gemini-3-flash-preview.
 * Never called automatically during capture or export. Sends only compact,
 * downscaled strips for unresolved pages and never stores Base64 in results or state.
 */
export async function analyzeSessionWithGemini(
  session: ScanSession,
  pageBlobResolver: (page: ProcessedPage) => Promise<Blob | undefined>,
  options: AnalyzeGeminiOptions = {},
): Promise<AiBatchResult> {
  const preview = getUnresolvedTargetPages(session, options.selectedPageIds);
  if (preview.targetPageIds.length === 0) {
    return {
      analyzedPageIds: [],
      partMetadataUpdates: {},
      bookMetadataUpdates: {},
    };
  }

  const apiKey = resolveGeminiApiKey(options.apiKey);
  if (apiKey.length === 0) {
    throw new Error(
      'Geen Gemini API-sleutel gevonden. Voer uw optionele API-sleutel in bij Instellingen.',
    );
  }

  const fetchImpl = options.fetchFn ?? globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('Geen fetch-implementatie beschikbaar voor Gemini-aanroep.');
  }

  const sortedAllPages = sortProcessedPages(session.processedPages);
  const pageById = new Map(sortedAllPages.map((p) => [p.id, p]));
  const targetPages = preview.targetPageIds
    .map((id) => pageById.get(id))
    .filter((p): p is ProcessedPage => p !== undefined);

  const requestParts: Array<
    | { text: string }
    | { inlineData: { mimeType: string; data: string } }
  > = [
    {
      text: session.mode === 'PARTS' ? PARTS_PROMPT : BOOK_PROMPT,
    },
  ];

  for (const page of targetPages) {
    const cleanBlob = await pageBlobResolver(page);
    if (!cleanBlob || cleanBlob.size === 0) {
      throw new Error(
        `Opgeschoonde afbeelding ontbreekt voor pagina ${page.id}.`,
      );
    }

    const stripBlob = await createAnalysisStrip(
      cleanBlob,
      session.mode,
      options.stripOptions,
    );
    const ephemeralBase64 = await blobToEphemeralBase64(stripBlob);

    requestParts.push({ text: `pageId=${page.id}` });
    requestParts.push({
      inlineData: {
        mimeType: stripBlob.type || 'image/jpeg',
        data: ephemeralBase64,
      },
    });
  }

  let response: Response;
  try {
    response = await fetchImpl(GEMINI_FLASH_ENDPOINT, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: requestParts,
          },
        ],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: 'application/json',
          responseSchema:
            session.mode === 'PARTS'
              ? PARTS_RESPONSE_SCHEMA
              : BOOK_RESPONSE_SCHEMA,
          thinkingConfig: {
            thinkingLevel: 'minimal',
          },
        },
      }),
    });
  } catch (err) {
    throw new Error(
      'Netwerkfout: Gemini-herkenning vereist een actieve internetverbinding.',
      { cause: err },
    );
  }

  if (!response.ok) {
    let errorDetail = response.statusText || 'Onbekende fout';
    try {
      const errText = await response.text();
      if (errText.trim().length > 0) {
        errorDetail = errText.trim();
      }
    } catch {
      // Ignore secondary body read error
    }
    throw new Error(`Gemini API-fout (${response.status}): ${errorDetail}`);
  }

  let payload: unknown;
  try {
    payload = (await response.json()) as unknown;
  } catch {
    throw new Error('Gemini API gaf ongeldige JSON terug.');
  }
  const jsonText = extractResponseText(payload);

  let parsed: { pages?: unknown };
  try {
    parsed = JSON.parse(jsonText) as { pages?: unknown };
  } catch {
    throw new Error('Gemini API gaf ongeldige JSON terug.');
  }

  if (!Array.isArray(parsed?.pages)) {
    throw new Error('Gemini JSON-respons mist de verwachte "pages"-array.');
  }

  const analyzedPageIds: string[] = [];
  const partMetadataUpdates: Record<string, PartMetadata> = {};
  const bookMetadataUpdates: Record<string, BookPageMetadata> = {};

  if (session.mode === 'PARTS') {
    const rawEntries = parsed.pages as RawGeminiPartEntry[];
    const forcedNewPartIds = getManualDividerPageSet(
      sortedAllPages,
      session.rawCaptures,
    );
    const forcedMergedIds = getManualMergedPageSet(
      sortedAllPages,
      session.rawCaptures,
    );

    const matchedById = matchGeminiEntriesToPages(rawEntries, targetPages);

    for (const page of targetPages) {
      const entry = matchedById.get(page.id);
      if (!entry) continue;

      const isForcedNew = forcedNewPartIds.has(page.id);
      const isForcedMerged = !isForcedNew && forcedMergedIds.has(page.id);
      const startsNewPart = isForcedNew
        ? true
        : isForcedMerged
          ? false
          : Boolean(entry.startsNewPart);

      partMetadataUpdates[page.id] = {
        pageId: page.id,
        startsNewPart,
        titel: typeof entry.titel === 'string' ? entry.titel.trim() : '',
        instrument:
          typeof entry.instrument === 'string' ? entry.instrument.trim() : '',
        partijNummer:
          typeof entry.partijNummer === 'string'
            ? entry.partijNummer.trim()
            : '',
        stemming:
          typeof entry.stemming === 'string' ? entry.stemming.trim() : '',
        paginaInPartij: 1,
      };
      analyzedPageIds.push(page.id);
    }

    // Recompute sequential paginaInPartij across the entire session order
    let runningPageInPart = 0;
    for (let i = 0; i < sortedAllPages.length; i += 1) {
      const page = sortedAllPages[i];
      const mergedMeta =
        partMetadataUpdates[page.id] ?? session.partMetadata[page.id];
      const startsNew =
        i === 0 ||
        forcedNewPartIds.has(page.id) ||
        (!forcedMergedIds.has(page.id) && Boolean(mergedMeta?.startsNewPart));

      runningPageInPart = startsNew ? 1 : runningPageInPart + 1;

      if (partMetadataUpdates[page.id]) {
        partMetadataUpdates[page.id].startsNewPart = startsNew;
        partMetadataUpdates[page.id].paginaInPartij = runningPageInPart;
      }
    }
  } else {
    const rawEntries = parsed.pages as RawGeminiBookEntry[];
    const matchedById = matchGeminiEntriesToPages(rawEntries, targetPages);

    for (const page of targetPages) {
      const entry = matchedById.get(page.id);
      if (!entry) continue;

      const exercises = Array.isArray(entry.oefeningenEnTitels)
        ? entry.oefeningenEnTitels
            .filter((item): item is string => typeof item === 'string')
            .map((item) => item.trim())
            .filter((item) => item.length > 0)
        : [];

      bookMetadataUpdates[page.id] = {
        pageId: page.id,
        gedruktPaginanummer:
          typeof entry.gedruktPaginanummer === 'string'
            ? entry.gedruktPaginanummer.trim()
            : '',
        hoofdstuk:
          typeof entry.hoofdstuk === 'string' ? entry.hoofdstuk.trim() : '',
        oefeningenEnTitels: exercises,
      };
      analyzedPageIds.push(page.id);
    }
  }

  const result: AiBatchResult = {
    analyzedPageIds,
    partMetadataUpdates,
    bookMetadataUpdates,
  };

  assertNoBase64(result, 'AiBatchResult');
  return result;
}

/**
 * Applies an AiBatchResult immutably onto a ScanSession, marking analyzed pages
 * with `aiAnalyzed: true`, merging metadata, and rebuilding ExportBundles.
 */
export function applyAiResultToSession(
  session: ScanSession,
  result: AiBatchResult,
): ScanSession {
  const analyzedSet = new Set(result.analyzedPageIds);
  const pageById = new Map(session.processedPages.map((p) => [p.id, p]));

  const nextProcessedPages = session.processedPages.map((page) =>
    analyzedSet.has(page.id) && !page.manuallyEdited
      ? { ...page, aiAnalyzed: true }
      : { ...page },
  );

  const mergedPartMeta: Record<string, PartMetadata> = {
    ...session.partMetadata,
  };
  for (const [pageId, meta] of Object.entries(result.partMetadataUpdates)) {
    if (pageById.get(pageId)?.manuallyEdited) {
      continue;
    }
    mergedPartMeta[pageId] = { ...meta };
  }

  const mergedBookMeta: Record<string, BookPageMetadata> = {
    ...session.bookMetadata,
  };
  for (const [pageId, meta] of Object.entries(result.bookMetadataUpdates)) {
    if (pageById.get(pageId)?.manuallyEdited) {
      continue;
    }
    mergedBookMeta[pageId] = {
      ...meta,
      oefeningenEnTitels: [...meta.oefeningenEnTitels],
    };
  }

  let nextSession: ScanSession;
  if (session.mode === 'PARTS') {
    const grouped = buildLocalPartBundles(
      session.rawCaptures,
      nextProcessedPages,
      { existingPartMetadata: mergedPartMeta },
    );
    nextSession = {
      ...session,
      updatedAt: Date.now(),
      processedPages: nextProcessedPages,
      partMetadata: grouped.partMetadata,
      bookMetadata: mergedBookMeta,
      bundles: grouped.bundles,
    };
  } else {
    const bookBundles = buildLocalBookBundles(
      nextProcessedPages,
      mergedBookMeta,
      session.bundles[0]?.filename,
    );
    nextSession = {
      ...session,
      updatedAt: Date.now(),
      processedPages: nextProcessedPages,
      partMetadata: mergedPartMeta,
      bookMetadata: mergedBookMeta,
      bundles: bookBundles,
    };
  }

  assertNoBase64(nextSession, 'applyAiResultToSession');
  return nextSession;
}
