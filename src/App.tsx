import { useCallback, useRef, useState } from 'react';
import {
  buildLocalBookBundles,
  buildLocalPartBundles,
  detectHasTitleHeader,
  sortProcessedPages,
} from './ai/localHeuristics';
import { ReviewGrid } from './components/ReviewGrid';
import { ScannerView } from './components/ScannerView';
import { SettingsModal } from './components/SettingsModal';
import { cvClient, type CvBatchProgress } from './cv/cvClient';
import { getDefaultImageCodec } from './cv/cvPipeline';
import {
  getDefaultDb,
  getRawBlob,
  putProcessedBlob,
  type MuziekScannerDB,
} from './db/storage';
import { SessionProvider, useSessionStore } from './store/sessionStore';
import type {
  CvProcessRequest,
  ProcessedPage,
  QuadCorners,
  RawCaptureItem,
} from './types/scanner';

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(1, Math.max(0, value));
}

function clampQuad(quad: QuadCorners): QuadCorners {
  return [
    { x: clamp01(quad[0].x), y: clamp01(quad[0].y) },
    { x: clamp01(quad[1].x), y: clamp01(quad[1].y) },
    { x: clamp01(quad[2].x), y: clamp01(quad[2].y) },
    { x: clamp01(quad[3].x), y: clamp01(quad[3].y) },
  ];
}

/**
 * Masks the outer 2% perimeter of a cleaned page image to pure #FFFFFF before
 * invoking `detectHasTitleHeader`, avoiding false positives from warp border edges.
 */
export async function detectTitleHeaderForCleanBlob(
  cleanBlob: Blob,
): Promise<boolean | undefined> {
  try {
    const codec = getDefaultImageCodec();
    const rgba = await codec.decodeBlob(cleanBlob);
    const { width, height, data } = rgba;
    if (width <= 0 || height <= 0 || data.length !== width * height * 4) {
      return undefined;
    }

    const minX = 0.02 * width;
    const maxX = 0.98 * width;
    const minY = 0.02 * height;
    const maxY = 0.98 * height;
    const topRows = Math.min(height, Math.max(1, Math.ceil(0.25 * height)));
    const leftEnd = Math.min(width, Math.max(0, Math.ceil(minX)));
    const rightStart = Math.min(width, Math.max(0, Math.ceil(maxX)));

    for (let y = 0; y < topRows; y += 1) {
      const rowBase = y * width * 4;
      if (y < minY || y >= maxY) {
        data.fill(255, rowBase, rowBase + width * 4);
      } else {
        if (leftEnd > 0) {
          data.fill(255, rowBase, rowBase + leftEnd * 4);
        }
        if (rightStart < width) {
          data.fill(255, rowBase + rightStart * 4, rowBase + width * 4);
        }
      }
    }

    return detectHasTitleHeader(data, width, height);
  } catch {
    return undefined;
  }
}

function AppContent() {
  const {
    activeSession,
    isHydrated,
    settings,
    setSessionStatus,
    updateSession,
    updateSettings,
  } = useSessionStore();

  const [isSettingsOpen, setIsSettingsOpen] = useState(false);
  const [isProcessingBatch, setIsProcessingBatch] = useState(false);
  const [processingProgress, setProcessingProgress] =
    useState<CvBatchProgress | null>(null);
  const [processingError, setProcessingError] = useState<string | null>(null);

  const activeSessionRef = useRef(activeSession);
  activeSessionRef.current = activeSession;

  const runBatchAndEnterReview = useCallback(
    async (forceReprocessAll = false) => {
      const initialSession = activeSessionRef.current;
      if (!initialSession) {
        return;
      }

      const previousStatus = initialSession.status;
      setIsProcessingBatch(true);
      setProcessingError(null);
      setProcessingProgress(null);

      try {
        const session = await setSessionStatus('PROCESSING');
        if (session.rawCaptures.length === 0) {
          await setSessionStatus(
            previousStatus === 'REVIEW' || previousStatus === 'EXPORTED'
              ? previousStatus
              : 'CAPTURING',
          );
          return;
        }

        if (forceReprocessAll) {
          const oldKeys = session.processedPages.flatMap((p) => [
            p.cleanBlobKey,
            p.thumbBlobKey,
          ]);
          if (oldKeys.length > 0) {
            await getDefaultDb().processedBlobs.bulkDelete(oldKeys);
          }
        }

        const existingPages = forceReprocessAll ? [] : session.processedPages;
        const alreadyProcessedCaptureIds = new Set(
          existingPages.map((p) => p.rawCaptureId),
        );

        const captureIndexById = new Map<string, number>();
        session.rawCaptures.forEach((rc, idx) => {
          captureIndexById.set(rc.id, idx);
        });

        const pendingCaptures = session.rawCaptures.filter(
          (rc) => !alreadyProcessedCaptureIds.has(rc.id),
        );

        const requests: CvProcessRequest[] = [];
        for (const capture of pendingCaptures) {
          const rawBlob = await getRawBlob(capture.rawBlobKey);
          if (!rawBlob) {
            throw new Error(
              `Ruwe opname ontbreekt in lokale opslag voor opname ${capture.id}.`,
            );
          }
          requests.push({
            requestId: crypto.randomUUID(),
            rawCapture: capture,
            rawBlob,
            colorMode: session.defaultColorMode,
          });
        }

        const responses =
          requests.length > 0
            ? await cvClient.processBatch(requests, (progress) => {
                setProcessingProgress(progress);
              })
            : [];

        const newPages: ProcessedPage[] = [];
        const backfilledQuads = new Map<string, QuadCorners>();
        const headerByPageId: Record<string, boolean> = {};

        for (const res of responses) {
          if (res.error || res.outputs.length === 0) {
            throw new Error(
              res.error ||
                'Beeldverwerking van een opname leverde geen resultaat op.',
            );
          }

          const seqIdx = captureIndexById.get(res.rawCaptureId) ?? 0;

          for (const output of res.outputs) {
            const pageId = crypto.randomUUID();
            const nonce = crypto.randomUUID();
            const cleanBlobKey = `clean:${session.id}:${pageId}:${nonce}`;
            const thumbBlobKey = `thumb:${session.id}:${pageId}:${nonce}`;

            await putProcessedBlob({
              key: cleanBlobKey,
              sessionId: session.id,
              blob: output.cleanBlob,
              mimeType: output.cleanBlob.type || 'image/png',
            });
            await putProcessedBlob({
              key: thumbBlobKey,
              sessionId: session.id,
              blob: output.thumbBlob,
              mimeType: output.thumbBlob.type || 'image/png',
            });

            if (output.detectedQuad && !backfilledQuads.has(res.rawCaptureId)) {
              backfilledQuads.set(
                res.rawCaptureId,
                clampQuad(output.detectedQuad),
              );
            }

            if (session.mode === 'PARTS') {
              const hasHeader =
                output.hasTitleHeader !== undefined
                  ? output.hasTitleHeader
                  : await detectTitleHeaderForCleanBlob(output.cleanBlob);
              if (hasHeader !== undefined) {
                headerByPageId[pageId] = hasHeader;
              }
            }

            newPages.push({
              id: pageId,
              sessionId: session.id,
              rawCaptureId: res.rawCaptureId,
              sequenceIndex: seqIdx,
              spreadSide: output.spreadSide,
              cleanBlobKey,
              thumbBlobKey,
              widthPx: output.widthPx,
              heightPx: output.heightPx,
              rotationDeg: 0,
              colorMode: session.defaultColorMode,
            });
          }
        }

        await updateSession((latest) => {
          const updatedCaptures: RawCaptureItem[] = latest.rawCaptures.map(
            (rc) => {
              const backfilled = backfilledQuads.get(rc.id);
              if (!rc.detectedQuad && backfilled) {
                return { ...rc, detectedQuad: backfilled };
              }
              return rc;
            },
          );

          const combinedPages = sortProcessedPages([
            ...(forceReprocessAll ? [] : latest.processedPages),
            ...newPages,
          ]);

          if (latest.mode === 'PARTS') {
            const grouped = buildLocalPartBundles(
              updatedCaptures,
              combinedPages,
              {
                existingPartMetadata: latest.partMetadata,
                headerByPageId,
              },
            );

            return {
              ...latest,
              status: 'REVIEW',
              rawCaptures: updatedCaptures,
              processedPages: combinedPages,
              partMetadata: grouped.partMetadata,
              bundles: grouped.bundles,
            };
          }

          const bookBundles = buildLocalBookBundles(
            combinedPages,
            latest.bookMetadata,
            latest.bundles[0]?.filename,
          );

          return {
            ...latest,
            status: 'REVIEW',
            rawCaptures: updatedCaptures,
            processedPages: combinedPages,
            bundles: bookBundles,
          };
        });
      } catch (err) {
        const message =
          err instanceof Error
            ? err.message
            : 'Verwerken van opnames is mislukt.';
        if (activeSessionRef.current) {
          setProcessingError(message);
        }
        try {
          if (activeSessionRef.current) {
            await setSessionStatus(
              previousStatus === 'REVIEW' || previousStatus === 'EXPORTED'
                ? previousStatus
                : 'CAPTURING',
            );
          }
        } catch {
          // Negeer status-herstel fout
        }
      } finally {
        setIsProcessingBatch(false);
        setProcessingProgress(null);
      }
    },
    [setSessionStatus, updateSession],
  );

  if (!isHydrated) {
    return (
      <main className="flex min-h-screen flex-col items-center justify-center bg-slate-950 p-6 text-center text-slate-100">
        <div className="h-8 w-8 animate-spin rounded-full border-4 border-emerald-500 border-t-transparent" />
        <p className="mt-3 text-sm text-slate-300">
          Bladmuziek Scanner Studio laden...
        </p>
      </main>
    );
  }

  const isReviewView =
    activeSession?.status === 'REVIEW' || activeSession?.status === 'EXPORTED';

  return (
    <>
      {isReviewView ? (
        <ReviewGrid
          onOpenSettings={() => setIsSettingsOpen(true)}
          onReprocessAll={() => runBatchAndEnterReview(true)}
          isProcessingBatch={isProcessingBatch}
          processingProgress={processingProgress}
          processingError={processingError}
          onClearProcessingError={() => setProcessingError(null)}
        />
      ) : (
        <ScannerView
          onOpenSettings={() => setIsSettingsOpen(true)}
          onOpenReview={() => runBatchAndEnterReview(false)}
          isSettingsOpen={isSettingsOpen}
          isProcessingBatch={isProcessingBatch}
          processingProgress={processingProgress}
          processingError={processingError}
        />
      )}

      <SettingsModal
        isOpen={isSettingsOpen}
        settings={settings}
        onSave={(patch) => updateSettings(patch)}
        onClose={() => setIsSettingsOpen(false)}
      />
    </>
  );
}

export interface AppProps {
  db?: MuziekScannerDB;
}

export default function App({ db }: AppProps) {
  return (
    <SessionProvider db={db}>
      <AppContent />
    </SessionProvider>
  );
}
