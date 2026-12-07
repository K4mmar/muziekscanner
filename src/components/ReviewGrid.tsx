import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  CheckCircle2,
  Crop,
  Download,
  Merge,
  RefreshCw,
  RotateCw,
  Scissors,
  Settings,
  Sparkles,
  Trash2,
} from 'lucide-react';
import {
  analyzeSessionWithGemini,
  applyAiResultToSession,
  getUnresolvedTargetPages,
} from '../ai/geminiAnalyzer';
import {
  DEFAULT_BOOK_FILENAME,
  DEFAULT_PART_FILENAME,
  buildLocalBookBundles,
  mergeBundleWithPrevious,
  sanitizeFilename,
  splitBundleAtPage,
} from '../ai/localHeuristics';
import { cvClient } from '../cv/cvClient';
import {
  getDefaultDb,
  getProcessedBlob,
  getRawBlob,
  putProcessedBlob,
} from '../db/storage';
import { buildBundlePdf, buildPartsZip } from '../export/pdfBuilder';
import {
  GEMINI_API_KEY_STORAGE_KEY,
  useBlobObjectUrl,
  useSessionStore,
} from '../store/sessionStore';
import type {
  BookPageMetadata,
  ColorMode,
  ExportBundle,
  PartMetadata,
  ProcessedPage,
  QuadCorners,
  RawCaptureItem,
  RotationDeg,
  ScanMode,
  ScanSession,
} from '../types/scanner';
import { ExportPanel, triggerBlobDownload } from './ExportPanel';
import { QuadEditorModal } from './QuadEditorModal';

export interface ReviewGridProps {
  onOpenSettings: () => void;
  onReprocessAll: () => Promise<void>;
  isProcessingBatch: boolean;
  processingProgress?: { completed: number; total: number } | null;
  processingError?: string | null;
  onClearProcessingError?: () => void;
}

interface PageCardProps {
  page: ProcessedPage;
  mode: ScanMode;
  pageIdxInBundle: number;
  isBusy: boolean;
  isMissingBlob: boolean;
  partMeta?: PartMetadata;
  bookMeta?: BookPageMetadata;
  onSetColorMode: (pageId: string, colorMode: ColorMode) => void;
  onRotate90: (pageId: string) => void;
  onOpenQuadEditor: (page: ProcessedPage) => void;
  onSplitAtPage: (pageId: string) => void;
  onBookMetaChange: (
    pageId: string,
    patch: Partial<Pick<BookPageMetadata, 'gedruktPaginanummer' | 'oefeningenEnTitels'>>,
  ) => void;
}

function parseExerciseTitlesInput(raw: string): string[] {
  return raw
    .split(/[\n,;]+/)
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function PageCard({
  page,
  mode,
  pageIdxInBundle,
  isBusy,
  isMissingBlob,
  partMeta,
  bookMeta,
  onSetColorMode,
  onRotate90,
  onOpenQuadEditor,
  onSplitAtPage,
  onBookMetaChange,
}: PageCardProps) {
  const thumbUrl = useBlobObjectUrl(page.thumbBlobKey, 'processed');

  const [pageNumberDraft, setPageNumberDraft] = useState(
    bookMeta?.gedruktPaginanummer ?? '',
  );
  const [exercisesDraft, setExercisesDraft] = useState(
    (bookMeta?.oefeningenEnTitels ?? []).join(', '),
  );
  const pageNumFocusedRef = useRef(false);
  const exercisesFocusedRef = useRef(false);

  useEffect(() => {
    if (!pageNumFocusedRef.current) {
      setPageNumberDraft(bookMeta?.gedruktPaginanummer ?? '');
    }
  }, [bookMeta?.gedruktPaginanummer]);

  useEffect(() => {
    if (!exercisesFocusedRef.current) {
      setExercisesDraft((bookMeta?.oefeningenEnTitels ?? []).join(', '));
    }
  }, [bookMeta?.oefeningenEnTitels]);

  return (
    <article
      data-testid="review-page-card"
      data-page-card="true"
      className="flex flex-col gap-3 rounded-xl border border-slate-800 bg-slate-950/80 p-3"
    >
      <div className="relative flex aspect-[3/4] w-full items-center justify-center overflow-hidden rounded-lg border border-slate-800 bg-slate-900">
        {thumbUrl ? (
          <img
            src={thumbUrl}
            alt={`Pagina ${page.sequenceIndex + 1} (${
              page.spreadSide === 'LEFT'
                ? 'links'
                : page.spreadSide === 'RIGHT'
                  ? 'rechts'
                  : 'enkel'
            })`}
            className="h-full w-full object-contain bg-white"
          />
        ) : (
          <div className="p-3 text-center text-xs text-slate-400">
            {isMissingBlob
              ? 'Afbeelding ontbreekt in lokale opslag'
              : 'Voorbeeld laden...'}
          </div>
        )}

        {isBusy && (
          <div className="absolute inset-0 flex items-center justify-center bg-slate-950/75 text-xs font-medium text-emerald-300 backdrop-blur-[1px]">
            Verwerken...
          </div>
        )}
      </div>

      <div className="flex flex-wrap items-center justify-between gap-1 text-[11px] text-slate-400">
        <span>
          #{page.sequenceIndex + 1}
          {page.spreadSide !== 'SINGLE'
            ? ` (${page.spreadSide === 'LEFT' ? 'Links' : 'Rechts'})`
            : ''}
          {' · '}
          {page.widthPx}×{page.heightPx}
        </span>
        <span>
          {page.rotationDeg}° ·{' '}
          {page.colorMode === 'BW' ? 'Print Zwart-Wit' : 'Grijswaarden'}
        </span>
      </div>

      {mode === 'PARTS' && partMeta && (partMeta.titel || partMeta.instrument) && (
        <div className="rounded-lg bg-slate-900 px-2.5 py-1.5 text-[11px] text-slate-300">
          {partMeta.titel && <div className="font-medium text-white">{partMeta.titel}</div>}
          {partMeta.instrument && (
            <div className="text-slate-400">
              {partMeta.instrument}
              {partMeta.stemming ? ` (${partMeta.stemming})` : ''}
            </div>
          )}
        </div>
      )}

      {mode === 'BOOK' && (
        <div className="space-y-2">
          <div>
            <label
              htmlFor={`page-num-${page.id}`}
              className="block text-[11px] font-medium text-slate-300"
            >
              Paginanummer
            </label>
            <input
              id={`page-num-${page.id}`}
              data-testid="page-number-input"
              type="text"
              value={pageNumberDraft}
              onFocus={() => {
                pageNumFocusedRef.current = true;
              }}
              onBlur={() => {
                pageNumFocusedRef.current = false;
              }}
              onChange={(e) => {
                const nextVal = e.target.value;
                setPageNumberDraft(nextVal);
                onBookMetaChange(page.id, { gedruktPaginanummer: nextVal });
              }}
              placeholder="bijv. 12"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-white placeholder-slate-500 focus:border-sky-500 focus:outline-none"
            />
          </div>

          <div>
            <label
              htmlFor={`ex-titles-${page.id}`}
              className="block text-[11px] font-medium text-slate-300"
            >
              Oefeningtitels
            </label>
            <input
              id={`ex-titles-${page.id}`}
              data-testid="exercise-titles-input"
              type="text"
              value={exercisesDraft}
              onFocus={() => {
                exercisesFocusedRef.current = true;
              }}
              onBlur={() => {
                exercisesFocusedRef.current = false;
              }}
              onChange={(e) => {
                const nextVal = e.target.value;
                setExercisesDraft(nextVal);
                onBookMetaChange(page.id, {
                  oefeningenEnTitels: parseExerciseTitlesInput(nextVal),
                });
              }}
              placeholder="bijv. Oefening 14: Arpeggio"
              className="mt-1 w-full rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-xs text-white placeholder-slate-500 focus:border-sky-500 focus:outline-none"
            />
          </div>
        </div>
      )}

      {/* Per-page Color Mode */}
      <div className="grid grid-cols-2 gap-1.5">
        <button
          type="button"
          data-testid="color-bw-btn"
          disabled={isBusy}
          aria-pressed={page.colorMode === 'BW'}
          onClick={() => onSetColorMode(page.id, 'BW')}
          className={`rounded-lg border px-2 py-1.5 text-[11px] font-medium transition disabled:opacity-50 ${
            page.colorMode === 'BW'
              ? 'border-emerald-500 bg-emerald-500/20 text-emerald-200'
              : 'border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800'
          }`}
        >
          Print Zwart-Wit
        </button>
        <button
          type="button"
          data-testid="color-gray-btn"
          disabled={isBusy}
          aria-pressed={page.colorMode === 'GRAYSCALE'}
          onClick={() => onSetColorMode(page.id, 'GRAYSCALE')}
          className={`rounded-lg border px-2 py-1.5 text-[11px] font-medium transition disabled:opacity-50 ${
            page.colorMode === 'GRAYSCALE'
              ? 'border-amber-400 bg-amber-400/20 text-amber-200'
              : 'border-slate-700 bg-slate-900 text-slate-300 hover:bg-slate-800'
          }`}
        >
          Grijswaarden
        </button>
      </div>

      {/* Transform & Split Actions */}
      <div className="grid grid-cols-2 gap-1.5">
        <button
          type="button"
          data-testid="rotate-90-btn"
          disabled={isBusy}
          onClick={() => onRotate90(page.id)}
          className="inline-flex items-center justify-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2 py-1.5 text-[11px] font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50"
        >
          <RotateCw className="h-3.5 w-3.5" aria-hidden="true" />
          90° draaien
        </button>

        <button
          type="button"
          data-testid="adjust-corners-btn"
          disabled={isBusy}
          onClick={() => onOpenQuadEditor(page)}
          className="inline-flex items-center justify-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-2 py-1.5 text-[11px] font-medium text-slate-200 hover:bg-slate-800 disabled:opacity-50"
        >
          <Crop className="h-3.5 w-3.5" aria-hidden="true" />
          Hoeken aanpassen
        </button>
      </div>

      {mode === 'PARTS' && (
        <button
          type="button"
          data-testid="split-bundle-btn"
          disabled={isBusy || pageIdxInBundle === 0}
          onClick={() => onSplitAtPage(page.id)}
          className="inline-flex items-center justify-center gap-1.5 rounded-lg border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-[11px] font-medium text-slate-200 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <Scissors className="h-3.5 w-3.5 text-amber-400" aria-hidden="true" />
          Partij splitsen vanaf hier
        </button>
      )}
    </article>
  );
}

interface BundleCardProps {
  bundle: ExportBundle;
  bundleIdx: number;
  mode: ScanMode;
  pagesById: Map<string, ProcessedPage>;
  partMetadata: Record<string, PartMetadata>;
  bookMetadata: Record<string, BookPageMetadata>;
  busyPageIds: Set<string>;
  missingBlobPageIds: Set<string>;
  isExporting: boolean;
  onFilenameChange: (bundleId: string, filename: string) => void;
  onMergeWithPrevious: (bundleId: string) => void;
  onDownloadPdf: (bundle: ExportBundle) => void;
  onSetColorMode: (pageId: string, colorMode: ColorMode) => void;
  onRotate90: (pageId: string) => void;
  onOpenQuadEditor: (page: ProcessedPage) => void;
  onSplitAtPage: (pageId: string) => void;
  onBookMetaChange: (
    pageId: string,
    patch: Partial<Pick<BookPageMetadata, 'gedruktPaginanummer' | 'oefeningenEnTitels'>>,
  ) => void;
}

function BundleCard({
  bundle,
  bundleIdx,
  mode,
  pagesById,
  partMetadata,
  bookMetadata,
  busyPageIds,
  missingBlobPageIds,
  isExporting,
  onFilenameChange,
  onMergeWithPrevious,
  onDownloadPdf,
  onSetColorMode,
  onRotate90,
  onOpenQuadEditor,
  onSplitAtPage,
  onBookMetaChange,
}: BundleCardProps) {
  const [filenameDraft, setFilenameDraft] = useState(bundle.filename);
  const focusedRef = useRef(false);

  useEffect(() => {
    if (!focusedRef.current) {
      setFilenameDraft(bundle.filename);
    }
  }, [bundle.filename]);

  return (
    <section
      data-testid="export-bundle"
      data-bundle-group="true"
      className="rounded-2xl border border-slate-800 bg-slate-900/80 p-4 shadow-lg"
    >
      <div className="flex flex-col gap-3 border-b border-slate-800 pb-3 sm:flex-row sm:items-end sm:justify-between">
        <div className="flex-1">
          <label
            htmlFor={`bundle-filename-${bundle.id}`}
            className="block text-xs font-medium text-slate-300"
          >
            Bestandsnaam ({bundle.pageIds.length}{' '}
            {bundle.pageIds.length === 1 ? 'pagina' : "pagina's"})
          </label>
          <input
            id={`bundle-filename-${bundle.id}`}
            data-testid="bundle-filename-input"
            type="text"
            value={filenameDraft}
            onFocus={() => {
              focusedRef.current = true;
            }}
            onBlur={() => {
              focusedRef.current = false;
            }}
            onChange={(e) => {
              const nextVal = e.target.value;
              setFilenameDraft(nextVal);
              onFilenameChange(bundle.id, nextVal);
            }}
            className="mt-1 w-full rounded-xl border border-slate-700 bg-slate-950 px-3 py-2 text-sm font-medium text-white focus:border-emerald-500 focus:outline-none"
          />
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {mode === 'PARTS' && (
            <button
              type="button"
              data-testid="merge-prev-btn"
              disabled={bundleIdx === 0}
              onClick={() => onMergeWithPrevious(bundle.id)}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-40"
            >
              <Merge className="h-3.5 w-3.5" aria-hidden="true" />
              Samenvoegen met vorige
            </button>
          )}

          <button
            type="button"
            data-testid="download-bundle-pdf-btn"
            disabled={isExporting || bundle.pageIds.length === 0}
            onClick={() => onDownloadPdf(bundle)}
            className="inline-flex items-center gap-1.5 rounded-xl bg-sky-500 px-3.5 py-2 text-xs font-semibold text-slate-950 hover:bg-sky-400 disabled:opacity-50"
          >
            <Download className="h-3.5 w-3.5" aria-hidden="true" />
            Download PDF
          </button>
        </div>
      </div>

      <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {bundle.pageIds.map((pageId, idxInBundle) => {
          const page = pagesById.get(pageId);
          if (!page) {
            return null;
          }
          return (
            <PageCard
              key={page.id}
              page={page}
              mode={mode}
              pageIdxInBundle={idxInBundle}
              isBusy={busyPageIds.has(page.id)}
              isMissingBlob={missingBlobPageIds.has(page.id)}
              partMeta={partMetadata[page.id]}
              bookMeta={bookMetadata[page.id]}
              onSetColorMode={onSetColorMode}
              onRotate90={onRotate90}
              onOpenQuadEditor={onOpenQuadEditor}
              onSplitAtPage={onSplitAtPage}
              onBookMetaChange={onBookMetaChange}
            />
          );
        })}
      </div>
    </section>
  );
}

export function ReviewGrid({
  onOpenSettings,
  onReprocessAll,
  isProcessingBatch,
  processingProgress,
  processingError,
  onClearProcessingError,
}: ReviewGridProps) {
  const {
    activeSession,
    settings,
    setSessionStatus,
    setSessionColorMode,
    updateSession,
    deleteActiveSession,
  } = useSessionStore();

  const sessionRef = useRef<ScanSession | null>(activeSession);
  sessionRef.current = activeSession;

  const mountedRef = useRef(true);
  const deletingRef = useRef(false);
  const leavingReviewRef = useRef(false);
  const reprocessQueueRef = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    deletingRef.current = false;
    if (
      activeSession?.status === 'REVIEW' ||
      activeSession?.status === 'EXPORTED'
    ) {
      leavingReviewRef.current = false;
    }
  }, [activeSession?.id, activeSession?.status]);

  const [busyPageIds, setBusyPageIds] = useState<Set<string>>(new Set());
  const [missingBlobPageIds, setMissingBlobPageIds] = useState<Set<string>>(
    new Set(),
  );
  const [editingPage, setEditingPage] = useState<ProcessedPage | null>(null);
  const [showExportPanel, setShowExportPanel] = useState<boolean>(
    () => activeSession?.status === 'EXPORTED',
  );
  const [confirmDelete, setConfirmDelete] = useState(false);

  const [isAiRunning, setIsAiRunning] = useState(false);
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiStatus, setAiStatus] = useState<string | null>(null);

  const [isExporting, setIsExporting] = useState(false);
  const [exportError, setExportError] = useState<string | null>(null);
  const [exportSuccess, setExportSuccess] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Verify processedBlobs presence on mount or when processedPages keys change
  const blobKeySignature = useMemo(
    () =>
      (activeSession?.processedPages ?? [])
        .map((p) => `${p.id}:${p.cleanBlobKey}:${p.thumbBlobKey}`)
        .join('|'),
    [activeSession?.processedPages],
  );

  useEffect(() => {
    const pages = activeSession?.processedPages ?? [];
    if (pages.length === 0) {
      setMissingBlobPageIds(new Set());
      return;
    }

    let cancelled = false;
    const verify = async () => {
      const missing = new Set<string>();
      for (const page of pages) {
        const [clean, thumb] = await Promise.all([
          getProcessedBlob(page.cleanBlobKey),
          getProcessedBlob(page.thumbBlobKey),
        ]);
        if (!clean || !thumb) {
          missing.add(page.id);
        }
      }
      if (!cancelled) {
        setMissingBlobPageIds(missing);
      }
    };

    void verify();
    return () => {
      cancelled = true;
    };
  }, [activeSession?.processedPages, blobKeySignature]);

  const pagesById = useMemo(() => {
    const map = new Map<string, ProcessedPage>();
    for (const page of activeSession?.processedPages ?? []) {
      map.set(page.id, page);
    }
    return map;
  }, [activeSession?.processedPages]);

  const rawCapturesById = useMemo(() => {
    const map = new Map<string, RawCaptureItem>();
    for (const capture of activeSession?.rawCaptures ?? []) {
      map.set(capture.id, capture);
    }
    return map;
  }, [activeSession?.rawCaptures]);

  const unresolvedSummary = useMemo(
    () =>
      activeSession
        ? getUnresolvedTargetPages(activeSession)
        : { totalEligiblePages: 0, skippedResolvedPages: 0, targetPageIds: [] },
    [activeSession],
  );

  const enqueuePageReprocess = useCallback(
    (
      pageId: string,
      computeNext: (page: ProcessedPage) => {
        colorMode: ColorMode;
        rotationDeg: RotationDeg;
        customQuad?: QuadCorners;
      },
    ) => {
      setBusyPageIds((prev) => new Set(prev).add(pageId));

      const task = reprocessQueueRef.current.then(async () => {
        try {
          const current = sessionRef.current;
          if (!mountedRef.current || deletingRef.current || !current) {
            return;
          }
          const targetSessionId = current.id;
          const page = current.processedPages.find((p) => p.id === pageId);
          if (!page) {
            return;
          }
          const nextParams = computeNext(page);
          if (
            page.colorMode === nextParams.colorMode &&
            page.rotationDeg === nextParams.rotationDeg &&
            nextParams.customQuad === page.customQuad
          ) {
            return;
          }

          const rawCapture = current.rawCaptures.find(
            (rc) => rc.id === page.rawCaptureId,
          );
          if (!rawCapture) {
            if (
              mountedRef.current &&
              !deletingRef.current &&
              sessionRef.current?.id === targetSessionId
            ) {
              setActionError('Originele opname niet gevonden.');
            }
            return;
          }
          const rawBlob = await getRawBlob(rawCapture.rawBlobKey);
          if (
            !mountedRef.current ||
            deletingRef.current ||
            sessionRef.current?.id !== targetSessionId
          ) {
            return;
          }
          if (!rawBlob) {
            setActionError('Originele opname ontbreekt in lokale opslag.');
            return;
          }

          const response = await cvClient.processCapture({
            requestId: crypto.randomUUID(),
            rawCapture,
            rawBlob,
            colorMode: nextParams.colorMode,
            quadOverride: nextParams.customQuad ?? rawCapture.detectedQuad,
            spreadSideTarget: page.spreadSide,
            rotationOverride: nextParams.rotationDeg,
          });

          if (
            !mountedRef.current ||
            deletingRef.current ||
            sessionRef.current?.id !== targetSessionId
          ) {
            return;
          }

          if (response.error || response.outputs.length === 0) {
            setActionError(
              response.error || 'Opnieuw verwerken van pagina is mislukt.',
            );
            return;
          }

          const matchedOutput =
            response.outputs.find((o) => o.spreadSide === page.spreadSide) ??
            response.outputs[0];

          const nonce = crypto.randomUUID();
          const newCleanKey = `clean:${targetSessionId}:${page.id}:${nonce}`;
          const newThumbKey = `thumb:${targetSessionId}:${page.id}:${nonce}`;
          const oldCleanKey = page.cleanBlobKey;
          const oldThumbKey = page.thumbBlobKey;

          await putProcessedBlob({
            key: newCleanKey,
            sessionId: targetSessionId,
            blob: matchedOutput.cleanBlob,
            mimeType: matchedOutput.cleanBlob.type || 'image/png',
          });
          await putProcessedBlob({
            key: newThumbKey,
            sessionId: targetSessionId,
            blob: matchedOutput.thumbBlob,
            mimeType: matchedOutput.thumbBlob.type || 'image/png',
          });

          if (
            !mountedRef.current ||
            deletingRef.current ||
            sessionRef.current?.id !== targetSessionId
          ) {
            await getDefaultDb()
              .processedBlobs.bulkDelete([newCleanKey, newThumbKey])
              .catch(() => undefined);
            return;
          }

          const updatedSession = await updateSession((latest) => ({
            ...latest,
            processedPages: latest.processedPages.map((p) =>
              p.id === pageId
                ? {
                    ...p,
                    cleanBlobKey: newCleanKey,
                    thumbBlobKey: newThumbKey,
                    widthPx: matchedOutput.widthPx,
                    heightPx: matchedOutput.heightPx,
                    rotationDeg: nextParams.rotationDeg,
                    colorMode: nextParams.colorMode,
                    customQuad: nextParams.customQuad ?? p.customQuad,
                  }
                : p,
            ),
          }));

          sessionRef.current = updatedSession;

          const referencedKeys = new Set<string>();
          for (const p of updatedSession.processedPages) {
            referencedKeys.add(p.cleanBlobKey);
            referencedKeys.add(p.thumbBlobKey);
          }
          const keysToDelete = [oldCleanKey, oldThumbKey].filter(
            (key) => Boolean(key) && !referencedKeys.has(key),
          );
          if (keysToDelete.length > 0) {
            await getDefaultDb().processedBlobs.bulkDelete(keysToDelete);
          }

          if (mountedRef.current) {
            setActionError(null);
          }
        } catch (err) {
          if (mountedRef.current && !deletingRef.current) {
            setActionError(
              err instanceof Error
                ? err.message
                : 'Fout bij opnieuw verwerken van pagina.',
            );
          }
        } finally {
          if (mountedRef.current) {
            setBusyPageIds((prev) => {
              const next = new Set(prev);
              next.delete(pageId);
              return next;
            });
          }
        }
      });

      reprocessQueueRef.current = task.then(
        () => undefined,
        () => undefined,
      );
      return task;
    },
    [updateSession],
  );

  if (!activeSession) {
    return null;
  }

  const handleSessionColorChange = async (colorMode: ColorMode) => {
    const targetSessionId = activeSession.id;
    await setSessionColorMode(colorMode);
    if (
      !mountedRef.current ||
      deletingRef.current ||
      sessionRef.current?.id !== targetSessionId
    ) {
      return;
    }
    const pages =
      sessionRef.current?.processedPages ?? activeSession.processedPages;
    for (const page of pages) {
      void enqueuePageReprocess(page.id, (latest) => ({
        colorMode,
        rotationDeg: latest.rotationDeg,
        customQuad: latest.customQuad,
      }));
    }
  };

  const handleSetPageColorMode = (pageId: string, colorMode: ColorMode) => {
    void enqueuePageReprocess(pageId, (latest) => ({
      colorMode,
      rotationDeg: latest.rotationDeg,
      customQuad: latest.customQuad,
    }));
  };

  const handleRotate90 = (pageId: string) => {
    void enqueuePageReprocess(pageId, (latest) => ({
      colorMode: latest.colorMode,
      rotationDeg: ((latest.rotationDeg + 90) % 360) as RotationDeg,
      customQuad: latest.customQuad,
    }));
  };

  const handleConfirmQuad = (pageId: string, quad: QuadCorners) => {
    setEditingPage(null);
    void enqueuePageReprocess(pageId, (latest) => ({
      colorMode: latest.colorMode,
      rotationDeg: latest.rotationDeg,
      customQuad: quad,
    }));
  };

  const handleFilenameChange = (bundleId: string, nextFilename: string) => {
    void updateSession((latest) => {
      const targetBundle = latest.bundles.find((b) => b.id === bundleId);
      if (!targetBundle) {
        return latest;
      }

      const targetPageSet = new Set(targetBundle.pageIds);
      const nextBundles = latest.bundles.map((b) =>
        b.id === bundleId ? { ...b, filename: nextFilename } : b,
      );

      if (latest.mode === 'PARTS') {
        const nextPartMeta: Record<string, PartMetadata> = {
          ...latest.partMetadata,
        };
        for (const pageId of targetBundle.pageIds) {
          const existing = nextPartMeta[pageId];
          nextPartMeta[pageId] = {
            pageId,
            startsNewPart: existing?.startsNewPart ?? pageId === targetBundle.pageIds[0],
            titel: existing?.titel ?? '',
            instrument: nextFilename,
            partijNummer: existing?.partijNummer ?? '',
            stemming: existing?.stemming ?? '',
            paginaInPartij: existing?.paginaInPartij ?? 1,
          };
        }

        const nextPages = latest.processedPages.map((p) =>
          targetPageSet.has(p.id) ? { ...p, manuallyEdited: true } : p,
        );

        return {
          ...latest,
          bundles: nextBundles,
          partMetadata: nextPartMeta,
          processedPages: nextPages,
        };
      }

      return {
        ...latest,
        bundles: nextBundles,
      };
    }).then((updated) => {
      sessionRef.current = updated;
    });
  };

  const handleBookMetaChange = (
    pageId: string,
    patch: Partial<Pick<BookPageMetadata, 'gedruktPaginanummer' | 'oefeningenEnTitels'>>,
  ) => {
    void updateSession((latest) => {
      const existing = latest.bookMetadata[pageId] ?? {
        pageId,
        gedruktPaginanummer: '',
        hoofdstuk: '',
        oefeningenEnTitels: [],
      };
      const nextBookMeta: Record<string, BookPageMetadata> = {
        ...latest.bookMetadata,
        [pageId]: {
          ...existing,
          ...patch,
          pageId,
        },
      };
      const nextPages = latest.processedPages.map((p) =>
        p.id === pageId ? { ...p, manuallyEdited: true } : p,
      );
      const nextBundles = buildLocalBookBundles(
        nextPages,
        nextBookMeta,
        latest.bundles[0]?.filename,
      );

      return {
        ...latest,
        bookMetadata: nextBookMeta,
        processedPages: nextPages,
        bundles: nextBundles,
      };
    }).then((updated) => {
      sessionRef.current = updated;
    });
  };

  const handleSplitAtPage = (pageId: string) => {
    void updateSession((latest) => {
      const targetBundle = latest.bundles.find((b) =>
        b.pageIds.includes(pageId),
      );
      const splitIdx = targetBundle ? targetBundle.pageIds.indexOf(pageId) : -1;
      const prevPageId =
        targetBundle && splitIdx > 0
          ? targetBundle.pageIds[splitIdx - 1]
          : undefined;
      const prevRawId = prevPageId
        ? latest.processedPages.find((p) => p.id === prevPageId)?.rawCaptureId
        : undefined;
      const currRawId = latest.processedPages.find(
        (p) => p.id === pageId,
      )?.rawCaptureId;

      const nextRawCaptures =
        latest.mode === 'PARTS' && prevRawId && prevRawId !== currRawId
          ? latest.rawCaptures.map((rc) =>
              rc.id === prevRawId
                ? { ...rc, manualDividerAfter: true, manualMergeAfter: false }
                : rc,
            )
          : latest.rawCaptures;

      const result = splitBundleAtPage(
        latest.bundles,
        pageId,
        latest.partMetadata,
      );
      return {
        ...latest,
        rawCaptures: nextRawCaptures,
        bundles: result.bundles,
        partMetadata: result.partMetadata,
      };
    }).then((updated) => {
      sessionRef.current = updated;
    });
  };

  const handleMergeWithPrevious = (bundleId: string) => {
    void updateSession((latest) => {
      const targetIdx = latest.bundles.findIndex((b) => b.id === bundleId);
      const prevBundle =
        targetIdx > 0 ? latest.bundles[targetIdx - 1] : undefined;
      const currBundle =
        targetIdx > 0 ? latest.bundles[targetIdx] : undefined;
      const lastPrevPageId =
        prevBundle && prevBundle.pageIds.length > 0
          ? prevBundle.pageIds[prevBundle.pageIds.length - 1]
          : undefined;
      const firstCurrPageId =
        currBundle && currBundle.pageIds.length > 0
          ? currBundle.pageIds[0]
          : undefined;
      const prevRawId = lastPrevPageId
        ? latest.processedPages.find((p) => p.id === lastPrevPageId)
            ?.rawCaptureId
        : undefined;
      const currRawId = firstCurrPageId
        ? latest.processedPages.find((p) => p.id === firstCurrPageId)
            ?.rawCaptureId
        : undefined;

      const nextRawCaptures =
        latest.mode === 'PARTS' && prevRawId && prevRawId !== currRawId
          ? latest.rawCaptures.map((rc) =>
              rc.id === prevRawId
                ? { ...rc, manualDividerAfter: false, manualMergeAfter: true }
                : rc,
            )
          : latest.rawCaptures;

      const result = mergeBundleWithPrevious(
        latest.bundles,
        bundleId,
        latest.partMetadata,
      );
      return {
        ...latest,
        rawCaptures: nextRawCaptures,
        bundles: result.bundles,
        partMetadata: result.partMetadata,
      };
    }).then((updated) => {
      sessionRef.current = updated;
    });
  };

  const handleRunAi = async () => {
    const current = sessionRef.current ?? activeSession;
    const targetSessionId = current.id;
    const summary = getUnresolvedTargetPages(current);
    if (summary.targetPageIds.length === 0) {
      setAiError(null);
      setAiStatus(
        "Alle pagina's zijn al handmatig bewerkt of door AI herkend (0 stroken te verzenden).",
      );
      return;
    }

    const storedKey =
      typeof localStorage !== 'undefined'
        ? (localStorage.getItem(GEMINI_API_KEY_STORAGE_KEY) ?? '').trim()
        : '';
    const apiKey = (settings.geminiApiKey || storedKey).trim();
    if (!apiKey) {
      setAiStatus(null);
      setAiError(
        'Geen Gemini API-sleutel ingesteld. Open Instellingen om optioneel een API-sleutel in te voeren.',
      );
      return;
    }

    setIsAiRunning(true);
    setAiError(null);
    setAiStatus(null);
    try {
      const result = await analyzeSessionWithGemini(
        current,
        (page) => getProcessedBlob(page.cleanBlobKey),
        { apiKey },
      );
      if (
        !mountedRef.current ||
        deletingRef.current ||
        leavingReviewRef.current ||
        sessionRef.current?.id !== targetSessionId
      ) {
        return;
      }
      const updated = await updateSession((latest) =>
        applyAiResultToSession(latest, result),
      );
      if (
        !mountedRef.current ||
        deletingRef.current ||
        leavingReviewRef.current ||
        sessionRef.current?.id !== targetSessionId
      ) {
        return;
      }
      sessionRef.current = updated;
      setAiStatus(
        `AI-herkenning voltooid voor ${result.analyzedPageIds.length} ${
          result.analyzedPageIds.length === 1 ? 'strook' : 'stroken'
        }.`,
      );
    } catch (err) {
      if (
        mountedRef.current &&
        !deletingRef.current &&
        !leavingReviewRef.current
      ) {
        setAiError(
          err instanceof Error
            ? err.message
            : 'AI-herkenning is mislukt. Uw lokale scan blijft behouden.',
        );
      }
    } finally {
      if (mountedRef.current) {
        setIsAiRunning(false);
      }
    }
  };

  const handleDownloadPdf = async (bundle: ExportBundle) => {
    const current = sessionRef.current ?? activeSession;
    const targetSessionId = current.id;
    setIsExporting(true);
    setExportError(null);
    setExportSuccess(null);
    try {
      const metadata =
        current.mode === 'PARTS'
          ? current.partMetadata
          : current.bookMetadata;
      const pdfBytes = await buildBundlePdf(
        bundle,
        current.processedPages,
        metadata,
        (page) => getProcessedBlob(page.cleanBlobKey),
      );
      if (
        !mountedRef.current ||
        deletingRef.current ||
        leavingReviewRef.current ||
        sessionRef.current?.id !== targetSessionId
      ) {
        return;
      }
      const pdfBlob = new Blob([new Uint8Array(pdfBytes)], {
        type: 'application/pdf',
      });
      const fallbackName =
        current.mode === 'BOOK' ? DEFAULT_BOOK_FILENAME : DEFAULT_PART_FILENAME;
      const filename = `${sanitizeFilename(bundle.filename, fallbackName)}.pdf`;
      triggerBlobDownload(pdfBlob, filename);
      await setSessionStatus('EXPORTED');
      if (
        !mountedRef.current ||
        deletingRef.current ||
        leavingReviewRef.current ||
        sessionRef.current?.id !== targetSessionId
      ) {
        return;
      }
      setExportSuccess(`PDF "${filename}" gedownload.`);
    } catch (err) {
      if (
        mountedRef.current &&
        !deletingRef.current &&
        !leavingReviewRef.current &&
        sessionRef.current?.id === targetSessionId
      ) {
        setExportError(
          err instanceof Error ? err.message : 'PDF-export is mislukt.',
        );
      }
    } finally {
      if (mountedRef.current) {
        setIsExporting(false);
      }
    }
  };

  const handleDownloadZip = async () => {
    const current = sessionRef.current ?? activeSession;
    const targetSessionId = current.id;
    setIsExporting(true);
    setExportError(null);
    setExportSuccess(null);
    try {
      const result = await buildPartsZip(
        current.bundles,
        current.processedPages,
        current.partMetadata,
        (page) => getProcessedBlob(page.cleanBlobKey),
      );
      if (
        !mountedRef.current ||
        deletingRef.current ||
        leavingReviewRef.current ||
        sessionRef.current?.id !== targetSessionId
      ) {
        return;
      }
      const zipName = `${sanitizeFilename(
        current.name || 'Bladmuziek_Partijen',
      )}.zip`;
      triggerBlobDownload(result.zipBlob, zipName);
      await setSessionStatus('EXPORTED');
      if (
        !mountedRef.current ||
        deletingRef.current ||
        leavingReviewRef.current ||
        sessionRef.current?.id !== targetSessionId
      ) {
        return;
      }
      setExportSuccess(
        `ZIP "${zipName}" met ${result.individualPdfs.length} PDF-bestanden gedownload.`,
      );
    } catch (err) {
      if (
        mountedRef.current &&
        !deletingRef.current &&
        !leavingReviewRef.current &&
        sessionRef.current?.id === targetSessionId
      ) {
        setExportError(
          err instanceof Error ? err.message : 'ZIP-export is mislukt.',
        );
      }
    } finally {
      if (mountedRef.current) {
        setIsExporting(false);
      }
    }
  };

  const handleDeleteSession = async () => {
    deletingRef.current = true;
    setConfirmDelete(false);
    try {
      await deleteActiveSession();
    } catch (err) {
      deletingRef.current = false;
      if (mountedRef.current) {
        setActionError(
          err instanceof Error
            ? err.message
            : 'Verwijderen van sessie is mislukt.',
        );
      }
    }
  };

  const handleBackToScanner = async () => {
    leavingReviewRef.current = true;
    onClearProcessingError?.();
    try {
      await setSessionStatus('CAPTURING');
    } catch (err) {
      leavingReviewRef.current = false;
      if (mountedRef.current) {
        setActionError(
          err instanceof Error
            ? err.message
            : 'Terugkeren naar scannen is mislukt.',
        );
      }
    }
  };

  const unresolvedCount = unresolvedSummary.targetPageIds.length;
  const editingRawCapture = editingPage
    ? (rawCapturesById.get(editingPage.rawCaptureId) ?? null)
    : null;

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <header className="sticky top-0 z-30 border-b border-slate-800 bg-slate-900/95 px-3 py-3 backdrop-blur">
        <div className="mx-auto flex max-w-5xl flex-wrap items-center justify-between gap-2">
          <div>
            <h1 className="text-base font-bold text-white sm:text-lg">
              Controle &amp; Export — Bladmuziek Scanner Studio
            </h1>
            <p className="text-xs text-slate-400">
              {activeSession.mode === 'PARTS'
                ? 'Partijen (Los A4)'
                : 'Lesboek (Spread / Bundel)'}{' '}
              · {activeSession.processedPages.length}{' '}
              {activeSession.processedPages.length === 1 ? 'pagina' : "pagina's"}{' '}
              · {activeSession.bundles.length}{' '}
              {activeSession.bundles.length === 1 ? 'bundel' : 'bundels'}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="back-to-scanner-btn"
              onClick={() => void handleBackToScanner()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-slate-100 hover:bg-slate-700"
            >
              <ArrowLeft className="h-4 w-4" aria-hidden="true" />
              Terug naar scannen
            </button>

            <button
              type="button"
              data-testid="settings-btn"
              onClick={onOpenSettings}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-slate-100 hover:bg-slate-700"
            >
              <Settings className="h-4 w-4" aria-hidden="true" />
              Instellingen
            </button>

            {!confirmDelete ? (
              <button
                type="button"
                data-testid="delete-session-btn"
                onClick={() => setConfirmDelete(true)}
                className="inline-flex items-center gap-1.5 rounded-xl border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs font-medium text-rose-200 hover:bg-rose-900/60"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                Sessie verwijderen
              </button>
            ) : (
              <div className="flex items-center gap-1.5 rounded-xl border border-rose-500/50 bg-rose-950/80 px-2.5 py-1.5">
                <span className="text-xs text-rose-100">Verwijderen?</span>
                <button
                  type="button"
                  onClick={() => void handleDeleteSession()}
                  className="rounded-lg bg-rose-500 px-2.5 py-1 text-xs font-semibold text-white hover:bg-rose-400"
                >
                  Bevestigen
                </button>
                <button
                  type="button"
                  onClick={() => setConfirmDelete(false)}
                  className="rounded-lg bg-slate-800 px-2.5 py-1 text-xs font-medium text-slate-200 hover:bg-slate-700"
                >
                  Annuleren
                </button>
              </div>
            )}
          </div>
        </div>

        {/* Action Toolbar */}
        <div className="mx-auto mt-3 flex max-w-5xl flex-wrap items-center justify-between gap-2 border-t border-slate-800 pt-3">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() => void handleSessionColorChange('BW')}
              className={`rounded-xl border px-3 py-2 text-xs font-medium transition ${
                activeSession.defaultColorMode === 'BW'
                  ? 'border-emerald-500 bg-emerald-500/15 text-emerald-200'
                  : 'border-slate-700 bg-slate-950 text-slate-300 hover:bg-slate-800'
              }`}
            >
              Alles Zwart-Wit
            </button>
            <button
              type="button"
              onClick={() => void handleSessionColorChange('GRAYSCALE')}
              className={`rounded-xl border px-3 py-2 text-xs font-medium transition ${
                activeSession.defaultColorMode === 'GRAYSCALE'
                  ? 'border-amber-400 bg-amber-400/15 text-amber-200'
                  : 'border-slate-700 bg-slate-950 text-slate-300 hover:bg-slate-800'
              }`}
            >
              Alles potlood-grijs
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              data-testid="ai-analyze-btn"
              disabled={isAiRunning}
              onClick={() => void handleRunAi()}
              className="inline-flex items-center gap-1.5 rounded-xl border border-violet-500/40 bg-violet-950/60 px-3.5 py-2 text-xs font-semibold text-violet-100 hover:bg-violet-900/70 disabled:opacity-50"
            >
              <Sparkles className="h-4 w-4 text-violet-300" aria-hidden="true" />
              {isAiRunning
                ? 'AI bezig...'
                : `AI-herkenning (${unresolvedCount} ${
                    unresolvedCount === 1 ? 'strook' : 'stroken'
                  })`}
            </button>

            <button
              type="button"
              data-testid="export-btn"
              onClick={() => setShowExportPanel(true)}
              className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-500 px-4 py-2 text-xs font-bold text-slate-950 shadow hover:bg-emerald-400"
            >
              <Download className="h-4 w-4" aria-hidden="true" />
              Exporteren
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-5xl space-y-4 p-4">
        {/* Missing Blob Recovery Banner */}
        {missingBlobPageIds.size > 0 && (
          <div
            role="alert"
            className="flex flex-col gap-3 rounded-2xl border border-amber-500/50 bg-amber-950/60 p-4 text-sm text-amber-100 sm:flex-row sm:items-center sm:justify-between"
          >
            <div className="flex items-start gap-2">
              <AlertTriangle
                className="mt-0.5 h-5 w-5 shrink-0 text-amber-400"
                aria-hidden="true"
              />
              <div>
                <p className="font-semibold">
                  Afbeelding ontbreekt in lokale opslag
                </p>
                <p className="mt-0.5 text-xs text-amber-200/90">
                  Een of meer verwerkte pagina&apos;s ontbreken in de browseropslag.
                  Verwerk de ruwe opnames opnieuw of ga terug naar scannen.
                </p>
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                data-testid="reprocess-missing-btn"
                disabled={isProcessingBatch}
                onClick={() => void onReprocessAll()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-amber-400 px-3.5 py-2 text-xs font-bold text-slate-950 hover:bg-amber-300 disabled:opacity-50"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                {isProcessingBatch ? 'Verwerken...' : 'Opnieuw verwerken'}
              </button>
            </div>
          </div>
        )}

        {isProcessingBatch && (
          <div
            role="status"
            className="rounded-xl border border-emerald-500/40 bg-emerald-950/50 px-4 py-3 text-xs text-emerald-200"
          >
            Beelden opnieuw verwerken...{' '}
            {processingProgress
              ? `(${processingProgress.completed}/${processingProgress.total})`
              : ''}
          </div>
        )}

        {processingError && (
          <div
            role="alert"
            data-testid="review-processing-error"
            className="flex items-start justify-between gap-2 rounded-xl border border-rose-500/40 bg-rose-950/60 px-3 py-2 text-xs text-rose-200"
          >
            <div className="flex items-start gap-2">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" aria-hidden="true" />
              <span>{processingError}</span>
            </div>
            {onClearProcessingError && (
              <button
                type="button"
                onClick={onClearProcessingError}
                aria-label="Foutmelding sluiten"
                className="rounded px-1.5 py-0.5 text-[11px] font-medium text-rose-200 hover:bg-rose-900/60"
              >
                Sluiten
              </button>
            )}
          </div>
        )}

        {actionError && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-950/60 px-3 py-2 text-xs text-rose-200"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" aria-hidden="true" />
            <span>{actionError}</span>
          </div>
        )}

        {aiError && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-950/60 px-3 py-2 text-xs text-rose-200"
          >
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" aria-hidden="true" />
            <span>{aiError}</span>
          </div>
        )}

        {aiStatus && !aiError && (
          <div
            role="status"
            className="flex items-start gap-2 rounded-xl border border-violet-500/40 bg-violet-950/50 px-3 py-2 text-xs text-violet-200"
          >
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-violet-300" aria-hidden="true" />
            <span>{aiStatus}</span>
          </div>
        )}

        {(showExportPanel || activeSession.status === 'EXPORTED') && (
          <ExportPanel
            session={activeSession}
            isExporting={isExporting}
            exportError={exportError}
            exportSuccess={exportSuccess}
            onDownloadZip={handleDownloadZip}
            onDownloadFirstBookPdf={
              activeSession.bundles[0]
                ? () => handleDownloadPdf(activeSession.bundles[0])
                : undefined
            }
          />
        )}

        <div className="space-y-4">
          {activeSession.bundles.map((bundle, bundleIdx) => (
            <BundleCard
              key={bundle.id}
              bundle={bundle}
              bundleIdx={bundleIdx}
              mode={activeSession.mode}
              pagesById={pagesById}
              partMetadata={activeSession.partMetadata}
              bookMetadata={activeSession.bookMetadata}
              busyPageIds={busyPageIds}
              missingBlobPageIds={missingBlobPageIds}
              isExporting={isExporting}
              onFilenameChange={handleFilenameChange}
              onMergeWithPrevious={handleMergeWithPrevious}
              onDownloadPdf={handleDownloadPdf}
              onSetColorMode={handleSetPageColorMode}
              onRotate90={handleRotate90}
              onOpenQuadEditor={(page) => setEditingPage(page)}
              onSplitAtPage={handleSplitAtPage}
              onBookMetaChange={handleBookMetaChange}
            />
          ))}
        </div>
      </main>

      <QuadEditorModal
        isOpen={editingPage !== null}
        page={editingPage}
        rawCapture={editingRawCapture}
        onConfirm={handleConfirmQuad}
        onCancel={() => setEditingPage(null)}
      />
    </div>
  );
}
