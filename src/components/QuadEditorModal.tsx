import { useEffect, useRef, useState } from 'react';
import { AlertTriangle, Crop, RotateCcw, X } from 'lucide-react';
import { isValidManualQuad } from '../cv/cvPipeline';
import { useBlobObjectUrl } from '../store/sessionStore';
import type {
  ProcessedPage,
  QuadCorners,
  RawCaptureItem,
} from '../types/scanner';

export interface QuadEditorModalProps {
  isOpen: boolean;
  page: ProcessedPage | null;
  rawCapture: RawCaptureItem | null;
  onConfirm: (pageId: string, quad: QuadCorners) => void;
  onCancel: () => void;
}

const DEFAULT_QUAD: QuadCorners = [
  { x: 0.06, y: 0.06 },
  { x: 0.94, y: 0.06 },
  { x: 0.94, y: 0.94 },
  { x: 0.06, y: 0.94 },
];

const CORNER_LABELS = [
  'Hoek linksboven',
  'Hoek rechtsboven',
  'Hoek rechtsonder',
  'Hoek linksonder',
] as const;

function clamp01(value: number): number {
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(1, Math.max(0, value));
}

function cloneQuad(quad: QuadCorners): QuadCorners {
  return [
    { x: clamp01(quad[0].x), y: clamp01(quad[0].y) },
    { x: clamp01(quad[1].x), y: clamp01(quad[1].y) },
    { x: clamp01(quad[2].x), y: clamp01(quad[2].y) },
    { x: clamp01(quad[3].x), y: clamp01(quad[3].y) },
  ];
}

export function QuadEditorModal({
  isOpen,
  page,
  rawCapture,
  onConfirm,
  onCancel,
}: QuadEditorModalProps) {
  const rawBlobUrl = useBlobObjectUrl(
    isOpen && rawCapture ? rawCapture.rawBlobKey : null,
    'raw',
  );

  const [quad, setQuad] = useState<QuadCorners>(() => cloneQuad(DEFAULT_QUAD));
  const [draggingIndex, setDraggingIndex] = useState<number | null>(null);
  const stageRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!isOpen || !page || !rawCapture) {
      setDraggingIndex(null);
      return;
    }
    const initial = page.customQuad ?? rawCapture.detectedQuad ?? DEFAULT_QUAD;
    setQuad(cloneQuad(initial));
    setDraggingIndex(null);
  }, [isOpen, page, rawCapture]);

  useEffect(() => {
    if (draggingIndex === null) {
      return;
    }

    const updateCornerFromClientCoords = (clientX: number, clientY: number) => {
      const stage = stageRef.current;
      if (!stage) {
        return;
      }
      const rect = stage.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) {
        return;
      }
      const nx = clamp01((clientX - rect.left) / rect.width);
      const ny = clamp01((clientY - rect.top) / rect.height);
      setQuad((prev) => {
        const next = cloneQuad(prev);
        next[draggingIndex] = { x: nx, y: ny };
        return next;
      });
    };

    const handlePointerMove = (ev: PointerEvent) => {
      updateCornerFromClientCoords(ev.clientX, ev.clientY);
    };

    const handleMouseMove = (ev: MouseEvent) => {
      updateCornerFromClientCoords(ev.clientX, ev.clientY);
    };

    const stopDragging = () => {
      setDraggingIndex(null);
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('mousemove', handleMouseMove);
    window.addEventListener('pointerup', stopDragging);
    window.addEventListener('mouseup', stopDragging);
    window.addEventListener('pointercancel', stopDragging);

    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('mousemove', handleMouseMove);
      window.removeEventListener('pointerup', stopDragging);
      window.removeEventListener('mouseup', stopDragging);
      window.removeEventListener('pointercancel', stopDragging);
    };
  }, [draggingIndex]);

  if (!isOpen || !page || !rawCapture) {
    return null;
  }

  const handleReset = () => {
    setQuad(cloneQuad(rawCapture.detectedQuad ?? DEFAULT_QUAD));
  };

  const handleKeyAdjust = (
    idx: number,
    event: React.KeyboardEvent<HTMLButtonElement>,
  ) => {
    const step = event.shiftKey ? 0.05 : 0.01;
    let dx = 0;
    let dy = 0;
    if (event.key === 'ArrowLeft') dx = -step;
    if (event.key === 'ArrowRight') dx = step;
    if (event.key === 'ArrowUp') dy = -step;
    if (event.key === 'ArrowDown') dy = step;
    if (dx === 0 && dy === 0) {
      return;
    }
    event.preventDefault();
    setQuad((prev) => {
      const next = cloneQuad(prev);
      next[idx] = {
        x: clamp01(next[idx].x + dx),
        y: clamp01(next[idx].y + dy),
      };
      return next;
    });
  };

  const quadIsValid = isValidManualQuad(quad);
  const polygonPoints = quad
    .map((pt) => `${(pt.x * 100).toFixed(2)},${(pt.y * 100).toFixed(2)}`)
    .join(' ');

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/85 p-3 backdrop-blur-sm"
      role="presentation"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Hoeken aanpassen"
        data-testid="quad-editor-dialog"
        className="flex max-h-[92vh] w-full max-w-2xl flex-col rounded-2xl border border-slate-700 bg-slate-900 p-4 text-slate-100 shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2">
            <Crop className="h-5 w-5 text-emerald-400" aria-hidden="true" />
            <h2 className="text-lg font-semibold text-white">
              Hoeken aanpassen
            </h2>
          </div>
          <button
            type="button"
            onClick={onCancel}
            aria-label="Hoekbewerking sluiten"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        <p className="mt-2 text-xs text-slate-300">
          Sleep de vier groene hoekpunten naar de randen van het blad en klik op
          Toepassen om de pagina opnieuw recht te trekken.
        </p>

        <div className="mt-3 flex flex-1 items-center justify-center overflow-hidden rounded-xl border border-slate-800 bg-slate-950 p-4">
          <div
            ref={stageRef}
            className="relative inline-block max-w-full select-none touch-none"
          >
            {rawBlobUrl ? (
              <img
                src={rawBlobUrl}
                alt="Originele opname voor hoekselectie"
                draggable={false}
                className="pointer-events-none block max-h-[56vh] w-auto max-w-full select-none rounded"
              />
            ) : (
              <div className="flex h-72 w-56 items-center justify-center rounded bg-slate-900 text-xs text-slate-400">
                Originele opname laden...
              </div>
            )}

            <svg
              viewBox="0 0 100 100"
              preserveAspectRatio="none"
              aria-hidden="true"
              className="pointer-events-none absolute inset-0 h-full w-full"
            >
              <polygon
                points={polygonPoints}
                fill={
                  quadIsValid
                    ? 'rgba(16, 185, 129, 0.16)'
                    : 'rgba(244, 63, 94, 0.18)'
                }
                stroke={quadIsValid ? '#10b981' : '#f43f5e'}
                strokeWidth="2"
                vectorEffect="non-scaling-stroke"
              />
            </svg>

            {quad.map((pt, idx) => (
              <button
                key={idx}
                type="button"
                role="slider"
                aria-label={CORNER_LABELS[idx]}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={Math.round(pt.x * 100)}
                data-testid={`quad-handle-${idx}`}
                data-corner-index={idx}
                onPointerDown={(e) => {
                  e.preventDefault();
                  setDraggingIndex(idx);
                }}
                onMouseDown={(e) => {
                  e.preventDefault();
                  setDraggingIndex(idx);
                }}
                onKeyDown={(e) => handleKeyAdjust(idx, e)}
                style={{
                  left: `${pt.x * 100}%`,
                  top: `${pt.y * 100}%`,
                  transform: 'translate(-50%, -50%)',
                  touchAction: 'none',
                }}
                className={`absolute flex h-7 w-7 min-h-[28px] min-w-[28px] items-center justify-center rounded-full border-2 border-white text-[11px] font-bold text-slate-950 shadow-lg transition-transform ${
                  draggingIndex === idx
                    ? 'scale-110 bg-emerald-300 cursor-grabbing'
                    : 'bg-emerald-500 hover:bg-emerald-400 cursor-grab'
                }`}
              >
                {idx + 1}
              </button>
            ))}
          </div>
        </div>

        {!quadIsValid && (
          <div
            role="alert"
            data-testid="quad-invalid-warning"
            className="mt-3 flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-950/60 px-3 py-2 text-xs text-rose-200"
          >
            <AlertTriangle
              className="mt-0.5 h-4 w-4 shrink-0 text-rose-400"
              aria-hidden="true"
            />
            <span>
              Plaats de vier hoeken in een geldige vierhoek rond het blad.
            </span>
          </div>
        )}

        <div className="mt-4 flex flex-wrap items-center justify-between gap-2 border-t border-slate-800 pt-3">
          <button
            type="button"
            onClick={handleReset}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-xs font-medium text-slate-200 hover:bg-slate-700"
          >
            <RotateCcw className="h-4 w-4" aria-hidden="true" />
            Herstellen
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              data-testid="quad-cancel-btn"
              onClick={onCancel}
              className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-sm font-medium text-slate-200 hover:bg-slate-700"
            >
              Annuleren
            </button>
            <button
              type="button"
              data-testid="quad-confirm-btn"
              disabled={!quadIsValid}
              onClick={() => {
                if (!quadIsValid) {
                  return;
                }
                onConfirm(page.id, cloneQuad(quad));
              }}
              className="rounded-lg bg-emerald-500 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Toepassen
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
