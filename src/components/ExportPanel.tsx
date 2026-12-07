import { AlertTriangle, CheckCircle2, FileArchive, FileText } from 'lucide-react';
import { createManagedObjectUrl } from '../db/storage';
import type { ScanSession } from '../types/scanner';

export function triggerBlobDownload(blob: Blob, filename: string): void {
  const managed = createManagedObjectUrl(blob);
  try {
    const anchor = document.createElement('a');
    anchor.href = managed.url;
    anchor.download = filename;
    anchor.style.display = 'none';
    document.body.appendChild(anchor);
    anchor.click();
    document.body.removeChild(anchor);
  } finally {
    globalThis.setTimeout(() => {
      managed.revoke();
    }, 1500);
  }
}

export interface ExportPanelProps {
  session: ScanSession;
  isExporting: boolean;
  exportError: string | null;
  exportSuccess: string | null;
  onDownloadZip: () => Promise<void> | void;
  onDownloadFirstBookPdf?: () => Promise<void> | void;
}

export function ExportPanel({
  session,
  isExporting,
  exportError,
  exportSuccess,
  onDownloadZip,
  onDownloadFirstBookPdf,
}: ExportPanelProps) {
  const totalPages = session.processedPages.length;
  const totalBundles = session.bundles.length;

  return (
    <section
      aria-label="Exportoverzicht"
      data-testid="export-panel"
      className="rounded-2xl border border-emerald-500/40 bg-slate-900/95 p-4 shadow-lg"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <div>
          <h2 className="text-base font-semibold text-white">
            300 DPI A4 Export klaar
          </h2>
          <p className="mt-0.5 text-xs text-slate-300">
            {totalBundles}{' '}
            {totalBundles === 1 ? 'bundel' : 'bundels'} · {totalPages}{' '}
            {totalPages === 1 ? 'pagina' : "pagina's"} · 100% lokaal opgebouwd
            zonder internetverbinding.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {session.mode === 'PARTS' ? (
            <button
              type="button"
              data-testid="download-zip-btn"
              disabled={isExporting || totalBundles === 0}
              onClick={() => void onDownloadZip()}
              className="inline-flex items-center gap-2 rounded-xl bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-slate-950 shadow hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50"
            >
              <FileArchive className="h-4 w-4" aria-hidden="true" />
              {isExporting ? 'ZIP opbouwen...' : 'Download ZIP'}
            </button>
          ) : (
            onDownloadFirstBookPdf && (
              <button
                type="button"
                disabled={isExporting || totalBundles === 0}
                onClick={() => void onDownloadFirstBookPdf()}
                className="inline-flex items-center gap-2 rounded-xl bg-emerald-500 px-4 py-2.5 text-sm font-semibold text-slate-950 shadow hover:bg-emerald-400 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <FileText className="h-4 w-4" aria-hidden="true" />
                {isExporting ? 'PDF opbouwen...' : 'Download PDF (met bladwijzers)'}
              </button>
            )
          )}
        </div>
      </div>

      {exportError && (
        <div
          role="alert"
          className="mt-3 flex items-start gap-2 rounded-xl border border-rose-500/40 bg-rose-950/60 px-3 py-2 text-xs text-rose-200"
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-400" aria-hidden="true" />
          <span>{exportError}</span>
        </div>
      )}

      {exportSuccess && !exportError && (
        <div
          role="status"
          className="mt-3 flex items-start gap-2 rounded-xl border border-emerald-500/40 bg-emerald-950/50 px-3 py-2 text-xs text-emerald-200"
        >
          <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-400" aria-hidden="true" />
          <span>{exportSuccess}</span>
        </div>
      )}
    </section>
  );
}
