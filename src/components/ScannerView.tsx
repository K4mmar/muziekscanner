import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  BookOpen,
  Camera,
  CheckCircle2,
  Layers,
  Lock,
  Moon,
  Scissors,
  Settings,
  Trash2,
  Unlock,
  Zap,
} from 'lucide-react';
import { createCameraAdapter } from '../camera/captureEngine';
import {
  DEFAULT_AUTO_SCAN_CONFIG,
  LiveDetector,
} from '../camera/liveDetector';
import { ScreenWakeLockManager } from '../camera/wakeLock';
import { createPointerListener, PointerListener } from '../input/pointerListener';
import { useSessionStore } from '../store/sessionStore';
import type {
  AutoScanConfig,
  AutoScanState,
  CameraAdapter,
  CameraCapabilitiesInfo,
  CameraLockSettings,
  ColorMode,
  LiveDetectionResult,
  QuadCorners,
  ScanMode,
} from '../types/scanner';

export interface ScannerViewProps {
  onOpenSettings: () => void;
  onOpenReview: () => Promise<void> | void;
  isSettingsOpen: boolean;
  isProcessingBatch: boolean;
  processingProgress?: { completed: number; total: number } | null;
  processingError?: string | null;
}

const DEFAULT_CAMERA_LOCKS: CameraLockSettings = {
  focusMode: 'continuous',
  exposureMode: 'continuous',
  whiteBalanceMode: 'continuous',
};

function formatAutoScanStatus(state: AutoScanState, enabled: boolean): string {
  if (!enabled) {
    return 'Handmatig';
  }
  switch (state) {
    case 'STABILIZING':
      return 'Stabiliseren...';
    case 'CAPTURED_WAIT_FOR_CHANGE':
      return 'Vastgelegd — wissel blad';
    case 'WAITING_FOR_PAGE':
    default:
      return 'Wacht op blad...';
  }
}

export function ScannerView({
  onOpenSettings,
  onOpenReview,
  isSettingsOpen,
  isProcessingBatch,
  processingProgress,
  processingError,
}: ScannerViewProps) {
  const {
    activeSession,
    settings,
    addRawCapture,
    markLastCaptureDivider,
    setSessionMode,
    setSessionColorMode,
    deleteActiveSession,
    updateSettings,
  } = useSessionStore();

  const mode: ScanMode = activeSession?.mode ?? 'PARTS';
  const colorMode: ColorMode =
    activeSession?.defaultColorMode ?? settings.defaultColorMode;
  const captureCount = activeSession?.rawCaptures.length ?? 0;
  const lastCaptureDivider =
    captureCount > 0
      ? Boolean(
          activeSession?.rawCaptures[captureCount - 1]?.manualDividerAfter,
        )
      : false;

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const cameraAdapterRef = useRef<CameraAdapter | null>(null);
  const previewReadyRef = useRef<Promise<void>>(Promise.resolve());
  const liveDetectorRef = useRef<LiveDetector | null>(null);
  const pointerListenerRef = useRef<PointerListener | null>(null);
  const wakeLockRef = useRef<ScreenWakeLockManager | null>(null);
  const captureChainRef = useRef<Promise<void>>(Promise.resolve());

  const modeRef = useRef<ScanMode>(mode);
  modeRef.current = mode;

  const [capabilities, setCapabilities] =
    useState<CameraCapabilitiesInfo | null>(null);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [captureFeedback, setCaptureFeedback] = useState<string | null>(null);
  const [liveResult, setLiveResult] = useState<LiveDetectionResult | null>(null);
  const [autoScanEnabled, setAutoScanEnabled] = useState<boolean>(
    settings.autoScanEnabled,
  );
  const [dimMode, setDimMode] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [isOpeningReview, setIsOpeningReview] = useState(false);
  const [locks, setLocks] = useState<CameraLockSettings>(
    () => settings.defaultCameraLocks ?? DEFAULT_CAMERA_LOCKS,
  );

  const liveResultRef = useRef<LiveDetectionResult | null>(null);
  liveResultRef.current = liveResult;

  const disposedRef = useRef<boolean>(false);
  const wasPausedForBatchRef = useRef<boolean>(false);
  const isProcessingBatchRef = useRef<boolean>(isProcessingBatch);
  isProcessingBatchRef.current = isProcessingBatch;
  const isSettingsOpenRef = useRef<boolean>(isSettingsOpen);
  isSettingsOpenRef.current = isSettingsOpen;
  const openingReviewRef = useRef<boolean>(false);
  const deleteQueuedRef = useRef<boolean>(false);
  const activeSessionRef = useRef(activeSession);
  activeSessionRef.current = activeSession;

  const enqueueCapture = useCallback(
    (quadOverride?: QuadCorners, playAudioTone = true): Promise<void> => {
      if (
        disposedRef.current ||
        isProcessingBatchRef.current ||
        openingReviewRef.current ||
        isSettingsOpenRef.current
      ) {
        return Promise.resolve();
      }
      deleteQueuedRef.current = false;
      const nextTask = captureChainRef.current.then(async () => {
        if (disposedRef.current) {
          return;
        }
        await previewReadyRef.current;
        if (disposedRef.current) {
          return;
        }
        const adapter = cameraAdapterRef.current;
        if (!adapter) {
          setCameraError(
            'Camera is niet beschikbaar. Controleer de cameratoestemming.',
          );
          return;
        }

        let photoBlob: Blob;
        try {
          photoBlob = await adapter.takePhoto();
        } catch (err) {
          if (disposedRef.current) {
            return;
          }
          const detail =
            err instanceof Error && err.message.trim().length > 0
              ? err.message
              : 'controleer de camera';
          setCameraError(`Opname mislukt (${detail}). Probeer het opnieuw.`);
          return;
        }

        if (disposedRef.current) {
          return;
        }

        try {
          setCameraError(null);
          const detectedQuad =
            quadOverride ?? liveResultRef.current?.quad ?? undefined;
          await addRawCapture({
            blob: photoBlob,
            mode: modeRef.current,
            detectedQuad,
          });
          if (disposedRef.current) {
            return;
          }
          if (playAudioTone) {
            pointerListenerRef.current?.playConfirmationTone('SCAN');
          }
          setCaptureFeedback('Opname opgeslagen');
        } catch (err) {
          if (disposedRef.current) {
            return;
          }
          const msg =
            err instanceof Error
              ? err.message
              : 'Opslaan van opname is mislukt.';
          setCameraError(`Opname mislukt: ${msg}`);
        }
      });

      captureChainRef.current = nextTask.then(
        () => undefined,
        () => undefined,
      );
      return nextTask;
    },
    [addRawCapture],
  );

  const handleNewPartDivider = useCallback(
    (playAudioTone = true): Promise<void> => {
      if (
        disposedRef.current ||
        isProcessingBatchRef.current ||
        openingReviewRef.current
      ) {
        return Promise.resolve();
      }
      const nextTask = captureChainRef.current.then(async () => {
        if (disposedRef.current) {
          return;
        }
        try {
          const marked = await markLastCaptureDivider(true);
          if (!marked || disposedRef.current) {
            return;
          }
          if (playAudioTone) {
            pointerListenerRef.current?.playConfirmationTone('DIVIDER');
          }
          setCaptureFeedback('Scheiding voor nieuwe partij ingesteld');
        } catch (err) {
          if (!disposedRef.current) {
            const msg =
              err instanceof Error
                ? err.message
                : 'Instellen van partijscheiding is mislukt.';
            setCameraError(`Scheiding mislukt: ${msg}`);
          }
        }
      });

      captureChainRef.current = nextTask.then(
        () => undefined,
        () => undefined,
      );
      return nextTask;
    },
    [markLastCaptureDivider],
  );

  const handleOpenReview = useCallback(async () => {
    if (
      openingReviewRef.current ||
      isProcessingBatchRef.current ||
      deleteQueuedRef.current
    ) {
      return;
    }
    openingReviewRef.current = true;
    setIsOpeningReview(true);
    try {
      await captureChainRef.current;
      if (
        disposedRef.current ||
        deleteQueuedRef.current ||
        !activeSessionRef.current
      ) {
        return;
      }
      await onOpenReview();
    } finally {
      openingReviewRef.current = false;
      if (!disposedRef.current) {
        setIsOpeningReview(false);
      }
    }
  }, [onOpenReview]);

  const triggerScanRef = useRef<(playTone: boolean) => void>(() => undefined);
  triggerScanRef.current = (playTone: boolean) => {
    void enqueueCapture(undefined, playTone);
  };

  const triggerDividerRef = useRef<(playTone: boolean) => void>(() => undefined);
  triggerDividerRef.current = (playTone: boolean) => {
    void handleNewPartDivider(playTone);
  };

  const autoScanConfigRef = useRef<AutoScanConfig>({
    ...DEFAULT_AUTO_SCAN_CONFIG,
    enabled: autoScanEnabled,
    stabilizationMs: settings.stabilizationMs,
    motionSensitivity: settings.motionSensitivity,
    changeThreshold:
      settings.changeThreshold ?? DEFAULT_AUTO_SCAN_CONFIG.changeThreshold,
  });
  autoScanConfigRef.current = {
    ...DEFAULT_AUTO_SCAN_CONFIG,
    enabled: autoScanEnabled,
    stabilizationMs: settings.stabilizationMs,
    motionSensitivity: settings.motionSensitivity,
    changeThreshold:
      settings.changeThreshold ?? DEFAULT_AUTO_SCAN_CONFIG.changeThreshold,
  };

  const enqueueCaptureRef = useRef(enqueueCapture);
  enqueueCaptureRef.current = enqueueCapture;

  const startLiveDetector = useCallback(
    (detector: LiveDetector, videoEl: HTMLVideoElement) => {
      detector.start(
        videoEl,
        modeRef.current,
        autoScanConfigRef.current,
        (result) => {
          if (!disposedRef.current) {
            setLiveResult(result);
          }
        },
        (result) => {
          if (
            !disposedRef.current &&
            !isProcessingBatchRef.current &&
            !openingReviewRef.current &&
            !isSettingsOpenRef.current
          ) {
            void enqueueCaptureRef.current(result.quad ?? undefined, true);
          }
        },
      );
    },
    [],
  );

  // Initialize Camera, LiveDetector, WakeLock and PointerListener on mount
  useEffect(() => {
    let disposed = false;
    disposedRef.current = false;
    const adapter = createCameraAdapter(true);
    cameraAdapterRef.current = adapter;

    const wakeLock = new ScreenWakeLockManager();
    wakeLockRef.current = wakeLock;

    const detector = new LiveDetector();
    liveDetectorRef.current = detector;

    const pointer = createPointerListener({
      enabled: !isSettingsOpen,
      autoPlayDividerTone: false,
      onScan: () => {
        triggerScanRef.current(false);
      },
      onDivider: () => {
        triggerDividerRef.current(true);
      },
    });
    pointerListenerRef.current = pointer;

    const videoEl = videoRef.current;
    if (videoEl) {
      if (
        !isProcessingBatchRef.current &&
        !isSettingsOpenRef.current &&
        !openingReviewRef.current
      ) {
        startLiveDetector(detector, videoEl);
      }

      previewReadyRef.current = adapter
        .startPreview(videoEl, 'environment')
        .then((caps) => {
          if (!disposed) {
            setCapabilities(caps);
            setCameraError(null);
          }
        })
        .catch((err) => {
          if (disposed) {
            return;
          }
          const errName = err instanceof Error ? err.name : '';
          const errMsg = err instanceof Error ? err.message : '';
          if (
            errName === 'NotAllowedError' ||
            /permission|denied|notallowed/i.test(errMsg)
          ) {
            setCameraError(
              'Cameratoegang geweigerd. Sta cameratoestemming toe in uw browserinstellingen.',
            );
          } else {
            setCameraError(
              `Camera niet beschikbaar: ${errMsg || 'controleer uw apparaat.'}`,
            );
          }
        });
    }

    return () => {
      disposed = true;
      disposedRef.current = true;
      detector.stop();
      pointer.destroy();
      void wakeLock.dispose();
      void adapter.stopPreview().catch(() => undefined);
      cameraAdapterRef.current = null;
      liveDetectorRef.current = null;
      pointerListenerRef.current = null;
      wakeLockRef.current = null;
    };
    // Intentionally run mount/unmount lifecycle once
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Pause LiveDetector while settings/review-drain/batch is active, and pause <video> during batch CV
  useEffect(() => {
    const detector = liveDetectorRef.current;
    const videoEl = videoRef.current;
    if (!detector || !videoEl) {
      return;
    }

    const shouldPauseDetector =
      isProcessingBatch || isSettingsOpen || isOpeningReview;

    if (isProcessingBatch) {
      detector.stop();
      wasPausedForBatchRef.current = true;
      if (typeof videoEl.pause === 'function') {
        try {
          videoEl.pause();
        } catch {
          // Negeer pause-fouten in testomgevingen
        }
      }
      return;
    }

    if (wasPausedForBatchRef.current) {
      wasPausedForBatchRef.current = false;
      if (typeof videoEl.play === 'function') {
        void videoEl.play().catch(() => undefined);
      }
    }

    if (shouldPauseDetector) {
      detector.stop();
      return;
    }

    if (!detector.isRunning()) {
      startLiveDetector(detector, videoEl);
    }
  }, [isProcessingBatch, isSettingsOpen, isOpeningReview, startLiveDetector]);

  // Sync PointerListener enabled state with modal / batch / review-drain state
  useEffect(() => {
    pointerListenerRef.current?.setEnabled(
      !isSettingsOpen && !isProcessingBatch && !isOpeningReview,
    );
  }, [isSettingsOpen, isProcessingBatch, isOpeningReview]);

  // Sync LiveDetector mode
  useEffect(() => {
    liveDetectorRef.current?.setMode(mode);
  }, [mode]);

  // Sync Auto-Scan config & Wake Lock
  useEffect(() => {
    liveDetectorRef.current?.updateConfig({
      enabled: autoScanEnabled,
      stabilizationMs: settings.stabilizationMs,
      motionSensitivity: settings.motionSensitivity,
      changeThreshold:
        settings.changeThreshold ?? DEFAULT_AUTO_SCAN_CONFIG.changeThreshold,
    });

    const wakeLock = wakeLockRef.current;
    if (!wakeLock) {
      return;
    }
    if (autoScanEnabled || dimMode) {
      void wakeLock.request();
    } else {
      void wakeLock.release();
    }
  }, [
    autoScanEnabled,
    dimMode,
    settings.stabilizationMs,
    settings.motionSensitivity,
    settings.changeThreshold,
  ]);

  const handleModeSwitch = useCallback(
    (nextMode: ScanMode): Promise<void> => {
      if (
        disposedRef.current ||
        isProcessingBatchRef.current ||
        openingReviewRef.current
      ) {
        return Promise.resolve();
      }
      deleteQueuedRef.current = false;
      const nextTask = captureChainRef.current.then(async () => {
        if (disposedRef.current) {
          return;
        }
        modeRef.current = nextMode;
        liveDetectorRef.current?.setMode(nextMode);
        await setSessionMode(nextMode);
      });
      captureChainRef.current = nextTask.then(
        () => undefined,
        () => undefined,
      );
      return nextTask;
    },
    [setSessionMode],
  );

  const handleColorModeSwitch = async (nextColor: ColorMode) => {
    if (isProcessingBatchRef.current || openingReviewRef.current) {
      return;
    }
    updateSettings({ defaultColorMode: nextColor });
    await setSessionColorMode(nextColor);
  };

  const handleToggleLock = async (
    key: 'focusMode' | 'exposureMode' | 'whiteBalanceMode',
  ) => {
    const nextValue = locks[key] === 'manual' ? 'continuous' : 'manual';
    const nextLocks: CameraLockSettings = {
      ...locks,
      [key]: nextValue,
    };
    setLocks(nextLocks);
    try {
      await cameraAdapterRef.current?.applyLocks(nextLocks);
    } catch {
      // Hardware zonder handmatige ondersteuning valt veilig terug
    }
  };

  const handleDeleteSession = useCallback((): Promise<void> => {
    if (
      disposedRef.current ||
      isProcessingBatchRef.current ||
      openingReviewRef.current
    ) {
      return Promise.resolve();
    }
    deleteQueuedRef.current = true;
    setConfirmDelete(false);
    const nextTask = captureChainRef.current.then(async () => {
      if (disposedRef.current) {
        return;
      }
      try {
        await deleteActiveSession();
        if (!disposedRef.current) {
          setCaptureFeedback(null);
        }
      } catch (err) {
        deleteQueuedRef.current = false;
        throw err;
      }
    });
    captureChainRef.current = nextTask.then(
      () => undefined,
      () => undefined,
    );
    return nextTask;
  }, [deleteActiveSession]);

  const seamCoordinates = useMemo(() => {
    const t = liveResult?.seamXNormalized ?? 0.5;
    if (liveResult?.quad) {
      const [tl, tr, br, bl] = liveResult.quad;
      return {
        x1: (tl.x + (tr.x - tl.x) * t) * 100,
        y1: (tl.y + (tr.y - tl.y) * t) * 100,
        x2: (bl.x + (br.x - bl.x) * t) * 100,
        y2: (bl.y + (br.y - bl.y) * t) * 100,
      };
    }
    return {
      x1: t * 100,
      y1: 5,
      x2: t * 100,
      y2: 95,
    };
  }, [liveResult]);

  const quadPoints = useMemo(() => {
    if (!liveResult?.quad) {
      return '';
    }
    return liveResult.quad
      .map((pt) => `${(pt.x * 100).toFixed(2)},${(pt.y * 100).toFixed(2)}`)
      .join(' ');
  }, [liveResult]);

  const dimOverlayOpacity = Math.min(
    0.98,
    Math.max(0.55, 1 - settings.dimModeBrightness),
  );

  return (
    <div className="flex h-dvh min-h-[600px] flex-col overflow-x-hidden bg-slate-950 text-slate-100">
      {/* Header */}
      <header className="shrink-0 border-b border-slate-800 bg-slate-900/90 px-3 py-2.5">
        <div className="mx-auto flex max-w-4xl flex-wrap items-center justify-between gap-2">
          <div>
            <h1 className="text-base font-bold tracking-tight text-white sm:text-lg">
              Bladmuziek &amp; Lesboek Scanner Studio
            </h1>
            <p className="text-xs text-slate-400">
              {captureCount}{' '}
              {captureCount === 1 ? 'opname vastgelegd' : 'opnames vastgelegd'}
              {activeSession ? ` · ${activeSession.name}` : ' · Klaar om te scannen'}
            </p>
          </div>

          <div className="flex items-center gap-2">
            {activeSession && !confirmDelete && (
              <button
                type="button"
                data-testid="delete-session-btn"
                disabled={isProcessingBatch || isOpeningReview}
                onClick={() => setConfirmDelete(true)}
                className="inline-flex items-center gap-1.5 rounded-xl border border-rose-500/40 bg-rose-950/50 px-3 py-2 text-xs font-medium text-rose-200 hover:bg-rose-900/60 disabled:cursor-not-allowed disabled:opacity-45"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
                Sessie verwijderen
              </button>
            )}

            {confirmDelete && (
              <div className="flex items-center gap-1.5 rounded-xl border border-rose-500/50 bg-rose-950/80 px-2.5 py-1">
                <span className="text-xs text-rose-100">Verwijderen?</span>
                <button
                  type="button"
                  disabled={isProcessingBatch || isOpeningReview}
                  onClick={() => void handleDeleteSession()}
                  className="rounded-lg bg-rose-500 px-2.5 py-1 text-xs font-semibold text-white hover:bg-rose-400 disabled:cursor-not-allowed disabled:opacity-45"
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

            <button
              type="button"
              data-testid="settings-btn"
              onClick={onOpenSettings}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-slate-100 hover:bg-slate-700"
            >
              <Settings className="h-4 w-4" aria-hidden="true" />
              Instellingen
            </button>
          </div>
        </div>

        {/* Mode Tabs & Session Color Toggle */}
        <div className="mx-auto mt-2.5 flex max-w-4xl flex-wrap items-center justify-between gap-2">
          <div
            role="tablist"
            aria-label="Scanmodus"
            className="grid grid-cols-2 gap-1.5 rounded-xl bg-slate-950 p-1"
          >
            <button
              type="button"
              role="tab"
              data-testid="mode-parts"
              aria-selected={mode === 'PARTS'}
              disabled={isProcessingBatch || isOpeningReview}
              onClick={() => void handleModeSwitch('PARTS')}
              className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-45 ${
                mode === 'PARTS'
                  ? 'bg-emerald-500 text-slate-950 shadow'
                  : 'text-slate-300 hover:bg-slate-800'
              }`}
            >
              <Layers className="h-3.5 w-3.5" aria-hidden="true" />
              Partijen (Los A4)
            </button>
            <button
              type="button"
              role="tab"
              data-testid="mode-book"
              aria-selected={mode === 'BOOK'}
              disabled={isProcessingBatch || isOpeningReview}
              onClick={() => void handleModeSwitch('BOOK')}
              className={`inline-flex items-center justify-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition disabled:cursor-not-allowed disabled:opacity-45 ${
                mode === 'BOOK'
                  ? 'bg-sky-500 text-slate-950 shadow'
                  : 'text-slate-300 hover:bg-slate-800'
              }`}
            >
              <BookOpen className="h-3.5 w-3.5" aria-hidden="true" />
              Lesboek (Spread / Bundel)
            </button>
          </div>

          <div
            role="group"
            aria-label="Standaard kleurmodus"
            className="flex items-center gap-1.5 rounded-xl bg-slate-950 p-1"
          >
            <button
              type="button"
              data-testid="color-bw-btn"
              aria-pressed={colorMode === 'BW'}
              disabled={isProcessingBatch || isOpeningReview}
              onClick={() => void handleColorModeSwitch('BW')}
              className={`rounded-lg px-2.5 py-1.5 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-45 ${
                colorMode === 'BW'
                  ? 'bg-slate-100 text-slate-950'
                  : 'text-slate-300 hover:bg-slate-800'
              }`}
            >
              Print Zwart-Wit
            </button>
            <button
              type="button"
              data-testid="color-gray-btn"
              aria-pressed={colorMode === 'GRAYSCALE'}
              disabled={isProcessingBatch || isOpeningReview}
              onClick={() => void handleColorModeSwitch('GRAYSCALE')}
              className={`rounded-lg px-2.5 py-1.5 text-xs font-medium transition disabled:cursor-not-allowed disabled:opacity-45 ${
                colorMode === 'GRAYSCALE'
                  ? 'bg-amber-400 text-slate-950'
                  : 'text-slate-300 hover:bg-slate-800'
              }`}
            >
              Grijswaarden
            </button>
          </div>
        </div>
      </header>

      {/* Alerts */}
      <div className="mx-auto w-full max-w-4xl shrink-0 px-3 pt-2 space-y-2">
        {cameraError && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-950/70 px-3 py-2 text-xs text-rose-100"
          >
            <AlertTriangle
              className="mt-0.5 h-4 w-4 shrink-0 text-rose-400"
              aria-hidden="true"
            />
            <span>{cameraError}</span>
          </div>
        )}

        {processingError && (
          <div
            role="alert"
            className="flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-950/70 px-3 py-2 text-xs text-rose-100"
          >
            <AlertTriangle
              className="mt-0.5 h-4 w-4 shrink-0 text-rose-400"
              aria-hidden="true"
            />
            <span>{processingError}</span>
          </div>
        )}

        {activeSession?.status === 'PROCESSING' && !isProcessingBatch && (
          <div
            role="status"
            className="rounded-xl border border-amber-500/40 bg-amber-950/60 px-3 py-2 text-xs text-amber-100"
          >
            Vorige verwerking werd onderbroken. Klik op Controleren om de
            opnames verder te verwerken.
          </div>
        )}
      </div>

      {/* Live Viewfinder */}
      <main className="mx-auto flex min-h-0 w-full max-w-4xl flex-1 flex-col gap-2.5 p-3">
        <div className="relative flex-1 min-h-[200px] overflow-hidden rounded-2xl border border-slate-800 bg-black shadow-inner">
          <video
            ref={videoRef}
            playsInline
            muted
            autoPlay
            className="absolute inset-0 h-full w-full object-cover"
          />

          {liveResult?.quad && (
            <svg
              data-testid="quad-overlay"
              aria-label="Live papierhoeken"
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
              className="pointer-events-none absolute inset-0 h-full w-full"
            >
              <polygon
                data-quad="true"
                points={quadPoints}
                fill="rgba(16, 185, 129, 0.14)"
                stroke="#10b981"
                strokeWidth="2.5"
                vectorEffect="non-scaling-stroke"
              />
            </svg>
          )}

          {mode === 'BOOK' && (
            <svg
              data-testid="book-seam-line"
              aria-label="Middennaad lesboek"
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
              className="pointer-events-none absolute inset-0 h-full w-full"
            >
              <line
                data-seam-line="true"
                x1={seamCoordinates.x1}
                y1={seamCoordinates.y1}
                x2={seamCoordinates.x2}
                y2={seamCoordinates.y2}
                stroke="#38bdf8"
                strokeWidth="2"
                strokeDasharray="6 4"
                vectorEffect="non-scaling-stroke"
              />
            </svg>
          )}

          {/* Top Status Badges */}
          <div className="pointer-events-none absolute inset-x-2 top-2 flex flex-wrap items-center justify-between gap-2">
            <span className="rounded-full bg-slate-950/80 px-2.5 py-1 text-[11px] font-medium text-slate-200 backdrop-blur">
              Auto-Scan:{' '}
              {formatAutoScanStatus(
                liveResult?.state ?? 'WAITING_FOR_PAGE',
                autoScanEnabled,
              )}
            </span>

            <span className="rounded-full bg-slate-950/80 px-2.5 py-1 text-[11px] font-medium text-slate-200 backdrop-blur">
              Pointer:{' '}
              {isSettingsOpen ? 'Gepauzeerd' : 'Actief (Space / B)'}
            </span>
          </div>

          {/* Bottom-left capture feedback */}
          {(captureFeedback || lastCaptureDivider) && (
            <div className="pointer-events-none absolute bottom-2 left-2 flex flex-wrap items-center gap-2">
              {captureFeedback && (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-950/85 px-2.5 py-1 text-[11px] font-medium text-emerald-200">
                  <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                  {captureFeedback}
                </span>
              )}
              {lastCaptureDivider && (
                <span className="rounded-full bg-amber-950/85 px-2.5 py-1 text-[11px] font-medium text-amber-200">
                  Nieuwe partij gemarkeerd
                </span>
              )}
            </div>
          )}

          {/* Batch Processing Overlay */}
          {isProcessingBatch && (
            <div
              role="status"
              aria-live="polite"
              className="absolute inset-0 z-20 flex flex-col items-center justify-center bg-slate-950/85 p-4 text-center backdrop-blur-sm"
            >
              <div className="h-8 w-8 animate-spin rounded-full border-4 border-emerald-500 border-t-transparent" />
              <p className="mt-3 text-sm font-semibold text-white">
                Beelden lokaal opschonen en rechtzetten...
              </p>
              {processingProgress && (
                <p className="mt-1 text-xs text-slate-300">
                  Pagina {processingProgress.completed} van{' '}
                  {processingProgress.total}
                </p>
              )}
            </div>
          )}
        </div>

        {/* Camera Lock Switches */}
        <div className="flex shrink-0 flex-col gap-1 rounded-2xl border border-slate-800 bg-slate-900/75 px-3 py-2 sm:flex-row sm:items-center sm:justify-between">
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              role="switch"
              data-testid="lock-focus"
              aria-checked={locks.focusMode === 'manual'}
              onClick={() => void handleToggleLock('focusMode')}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                locks.focusMode === 'manual'
                  ? 'border-emerald-500 bg-emerald-500/20 text-emerald-200'
                  : 'border-slate-700 bg-slate-950 text-slate-300 hover:bg-slate-800'
              }`}
            >
              {locks.focusMode === 'manual' ? (
                <Lock className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <Unlock className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              Focus
            </button>

            <button
              type="button"
              role="switch"
              data-testid="lock-exposure"
              aria-checked={locks.exposureMode === 'manual'}
              onClick={() => void handleToggleLock('exposureMode')}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                locks.exposureMode === 'manual'
                  ? 'border-emerald-500 bg-emerald-500/20 text-emerald-200'
                  : 'border-slate-700 bg-slate-950 text-slate-300 hover:bg-slate-800'
              }`}
            >
              {locks.exposureMode === 'manual' ? (
                <Lock className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <Unlock className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              Belichting
            </button>

            <button
              type="button"
              role="switch"
              data-testid="lock-wb"
              aria-checked={locks.whiteBalanceMode === 'manual'}
              onClick={() => void handleToggleLock('whiteBalanceMode')}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                locks.whiteBalanceMode === 'manual'
                  ? 'border-emerald-500 bg-emerald-500/20 text-emerald-200'
                  : 'border-slate-700 bg-slate-950 text-slate-300 hover:bg-slate-800'
              }`}
            >
              {locks.whiteBalanceMode === 'manual' ? (
                <Lock className="h-3.5 w-3.5" aria-hidden="true" />
              ) : (
                <Unlock className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              Witbalans
            </button>
          </div>

          <span
            data-testid="camera-sensor-info"
            aria-hidden={!(capabilities?.maxPhotoWidth && capabilities?.maxPhotoHeight)}
            className="h-4 shrink-0 truncate text-[11px] leading-4 text-slate-400"
          >
            {capabilities?.maxPhotoWidth && capabilities?.maxPhotoHeight
              ? `Sensor: ${capabilities.maxPhotoWidth}×${capabilities.maxPhotoHeight}`
              : '\u00A0'}
          </span>
        </div>

        {/* Thumb Action Controls */}
        <div className="grid shrink-0 grid-cols-2 gap-2 sm:grid-cols-5">
          <button
            type="button"
            data-testid="scan-now-btn"
            disabled={isProcessingBatch || isOpeningReview}
            onClick={() => void enqueueCapture(undefined, true)}
            className="col-span-2 inline-flex items-center justify-center gap-2 rounded-2xl bg-emerald-500 px-4 py-3.5 text-sm font-bold text-slate-950 shadow-lg hover:bg-emerald-400 active:scale-[0.99] disabled:cursor-not-allowed disabled:opacity-45 sm:col-span-1"
          >
            <Camera className="h-5 w-5" aria-hidden="true" />
            Scan nu
          </button>

          <button
            type="button"
            data-testid="new-part-btn"
            disabled={isProcessingBatch || isOpeningReview}
            onClick={() => void handleNewPartDivider(true)}
            className="inline-flex items-center justify-center gap-1.5 rounded-2xl border border-slate-700 bg-slate-900 px-3 py-3 text-xs font-semibold text-slate-100 hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-45"
          >
            <Scissors className="h-4 w-4 text-amber-400" aria-hidden="true" />
            Nieuwe partij
          </button>

          <button
            type="button"
            role="switch"
            aria-checked={autoScanEnabled}
            data-testid="auto-scan-toggle"
            onClick={() => setAutoScanEnabled((prev) => !prev)}
            className={`inline-flex items-center justify-center gap-1.5 rounded-2xl border px-3 py-3 text-xs font-semibold transition ${
              autoScanEnabled
                ? 'border-emerald-500 bg-emerald-500/20 text-emerald-200'
                : 'border-slate-700 bg-slate-900 text-slate-100 hover:bg-slate-800'
            }`}
          >
            <Zap className="h-4 w-4" aria-hidden="true" />
            Auto-Scan
          </button>

          <button
            type="button"
            data-testid="dim-screen-btn"
            onClick={() => setDimMode(true)}
            className="inline-flex items-center justify-center gap-1.5 rounded-2xl border border-slate-700 bg-slate-900 px-3 py-3 text-xs font-semibold text-slate-100 hover:bg-slate-800"
          >
            <Moon className="h-4 w-4 text-sky-400" aria-hidden="true" />
            Dimscherm
          </button>

          <button
            type="button"
            data-testid="review-btn"
            disabled={captureCount === 0 || isProcessingBatch || isOpeningReview}
            onClick={() => void handleOpenReview()}
            className="col-span-2 inline-flex items-center justify-center gap-1.5 rounded-2xl bg-sky-500 px-4 py-3 text-sm font-bold text-slate-950 shadow hover:bg-sky-400 disabled:cursor-not-allowed disabled:opacity-45 sm:col-span-1"
          >
            Controleren ({captureCount})
          </button>
        </div>
      </main>

      {/* Battery-Saving Dim Overlay */}
      {dimMode && (
        <div
          role="region"
          aria-label="Dim-modus"
          data-testid="dim-overlay"
          onClick={() => setDimMode(false)}
          style={{ backgroundColor: `rgba(2, 6, 23, ${dimOverlayOpacity})` }}
          className="fixed inset-0 z-50 flex flex-col items-center justify-center p-6 text-center select-none"
        >
          <Moon className="h-10 w-10 text-slate-500" aria-hidden="true" />
          <p className="mt-3 text-sm font-medium text-slate-300">
            Dim-modus actief — tik ergens op het scherm om te hervatten
          </p>
          <p className="mt-1 text-xs text-slate-400">
            Opnames: {captureCount} ·{' '}
            {autoScanEnabled ? 'Auto-Scan actief' : 'Handmatig'}
          </p>
        </div>
      )}
    </div>
  );
}
