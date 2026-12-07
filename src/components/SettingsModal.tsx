import { useEffect, useState } from 'react';
import { Eye, EyeOff, Settings, X } from 'lucide-react';
import type { AppSettings, ColorMode } from '../types/scanner';

export interface SettingsModalProps {
  isOpen: boolean;
  settings: AppSettings;
  onSave: (patch: Partial<AppSettings>) => void;
  onClose: () => void;
}

export function SettingsModal({
  isOpen,
  settings,
  onSave,
  onClose,
}: SettingsModalProps) {
  const [geminiApiKey, setGeminiApiKey] = useState(settings.geminiApiKey);
  const [showKey, setShowKey] = useState(false);
  const [stabilizationMsStr, setStabilizationMsStr] = useState(
    String(settings.stabilizationMs),
  );
  const [sensitivityStr, setSensitivityStr] = useState(
    String(settings.motionSensitivity),
  );
  const [defaultColorMode, setDefaultColorMode] = useState<ColorMode>(
    settings.defaultColorMode,
  );
  const [dimBrightnessStr, setDimBrightnessStr] = useState(
    String(settings.dimModeBrightness),
  );

  useEffect(() => {
    if (!isOpen) {
      return;
    }
    setGeminiApiKey(settings.geminiApiKey);
    setStabilizationMsStr(String(settings.stabilizationMs));
    setSensitivityStr(String(settings.motionSensitivity));
    setDefaultColorMode(settings.defaultColorMode);
    setDimBrightnessStr(String(settings.dimModeBrightness));
  }, [isOpen, settings]);

  if (!isOpen) {
    return null;
  }

  const handleSave = () => {
    const parsedStab = Number(stabilizationMsStr);
    const stabilizationMs =
      Number.isFinite(parsedStab) && parsedStab >= 0
        ? Math.round(parsedStab)
        : 700;

    const parsedSens = Number(sensitivityStr);
    const motionSensitivity = Number.isFinite(parsedSens)
      ? Math.min(1, Math.max(0, parsedSens))
      : 0.5;

    const parsedBright = Number(dimBrightnessStr);
    const dimModeBrightness = Number.isFinite(parsedBright)
      ? Math.min(1, Math.max(0.02, parsedBright))
      : 0.15;

    onSave({
      geminiApiKey: geminiApiKey.trim(),
      stabilizationMs,
      motionSensitivity,
      defaultColorMode,
      dimModeBrightness,
    });
    onClose();
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/80 p-4 backdrop-blur-sm"
      role="presentation"
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label="Instellingen"
        data-testid="settings-dialog"
        className="w-full max-w-md rounded-2xl border border-slate-700 bg-slate-900 p-5 text-slate-100 shadow-2xl"
      >
        <div className="flex items-center justify-between border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2">
            <Settings className="h-5 w-5 text-emerald-400" aria-hidden="true" />
            <h2 className="text-lg font-semibold text-white">Instellingen</h2>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label="Dialoog verlaten"
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
          >
            <X className="h-5 w-5" aria-hidden="true" />
          </button>
        </div>

        <div className="mt-4 space-y-4">
          <div>
            <label
              htmlFor="gemini-api-key-input"
              className="block text-sm font-medium text-slate-200"
            >
              Gemini API-sleutel (optioneel)
            </label>
            <div className="mt-1.5 flex items-center gap-2">
              <input
                id="gemini-api-key-input"
                data-testid="gemini-api-key-input"
                type={showKey ? 'text' : 'password'}
                value={geminiApiKey}
                onChange={(e) => setGeminiApiKey(e.target.value)}
                placeholder="AIza..."
                autoComplete="off"
                spellCheck={false}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white placeholder-slate-500 focus:border-emerald-500 focus:outline-none"
              />
              <button
                type="button"
                onClick={() => setShowKey((prev) => !prev)}
                aria-label={
                  showKey ? 'Invoer verbergen' : 'Invoer tonen'
                }
                className="rounded-lg border border-slate-700 bg-slate-800 p-2 text-slate-300 hover:bg-slate-700 hover:text-white"
              >
                {showKey ? (
                  <EyeOff className="h-4 w-4" aria-hidden="true" />
                ) : (
                  <Eye className="h-4 w-4" aria-hidden="true" />
                )}
              </button>
            </div>
            <p className="mt-1 text-xs text-slate-400">
              Wordt uitsluitend lokaal opgeslagen en nooit automatisch gebruikt
              tijdens scannen of exporteren.
            </p>
          </div>

          <div className="grid grid-cols-2 gap-3">
            <div>
              <label
                htmlFor="stabilization-ms-input"
                className="block text-sm font-medium text-slate-200"
              >
                Stabilisatietijd (ms)
              </label>
              <input
                id="stabilization-ms-input"
                data-testid="stabilization-ms-input"
                type="number"
                min={100}
                max={5000}
                step={50}
                value={stabilizationMsStr}
                onChange={(e) => setStabilizationMsStr(e.target.value)}
                className="mt-1.5 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none"
              />
            </div>

            <div>
              <label
                htmlFor="sensitivity-input"
                className="block text-sm font-medium text-slate-200"
              >
                Gevoeligheid (0 - 1)
              </label>
              <input
                id="sensitivity-input"
                data-testid="sensitivity-input"
                type="number"
                min={0}
                max={1}
                step={0.05}
                value={sensitivityStr}
                onChange={(e) => setSensitivityStr(e.target.value)}
                className="mt-1.5 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none"
              />
            </div>
          </div>

          <div>
            <span className="block text-sm font-medium text-slate-200">
              Standaard kleurmodus
            </span>
            <div className="mt-1.5 grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setDefaultColorMode('BW')}
                aria-pressed={defaultColorMode === 'BW'}
                className={`rounded-lg border px-3 py-2 text-xs font-medium transition ${
                  defaultColorMode === 'BW'
                    ? 'border-emerald-500 bg-emerald-500/20 text-emerald-200'
                    : 'border-slate-700 bg-slate-950 text-slate-300 hover:bg-slate-800'
                }`}
              >
                Print Zwart-Wit
              </button>
              <button
                type="button"
                onClick={() => setDefaultColorMode('GRAYSCALE')}
                aria-pressed={defaultColorMode === 'GRAYSCALE'}
                className={`rounded-lg border px-3 py-2 text-xs font-medium transition ${
                  defaultColorMode === 'GRAYSCALE'
                    ? 'border-emerald-500 bg-emerald-500/20 text-emerald-200'
                    : 'border-slate-700 bg-slate-950 text-slate-300 hover:bg-slate-800'
                }`}
              >
                Grijswaarden (potlood)
              </button>
            </div>
          </div>

          <div>
            <label
              htmlFor="dim-brightness-input"
              className="block text-sm font-medium text-slate-200"
            >
              Dim-modus helderheid (0,02 - 1,00)
            </label>
            <input
              id="dim-brightness-input"
              type="number"
              min={0.02}
              max={1}
              step={0.05}
              value={dimBrightnessStr}
              onChange={(e) => setDimBrightnessStr(e.target.value)}
              className="mt-1.5 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-sm text-white focus:border-emerald-500 focus:outline-none"
            />
          </div>
        </div>

        <div className="mt-6 flex items-center justify-end gap-2 border-t border-slate-800 pt-4">
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg border border-slate-700 bg-slate-800 px-4 py-2 text-sm font-medium text-slate-200 hover:bg-slate-700"
          >
            Annuleren
          </button>
          <button
            type="button"
            data-testid="settings-save-btn"
            onClick={handleSave}
            className="rounded-lg bg-emerald-500 px-4 py-2 text-sm font-semibold text-slate-950 hover:bg-emerald-400"
          >
            Opslaan
          </button>
        </div>
      </div>
    </div>
  );
}
