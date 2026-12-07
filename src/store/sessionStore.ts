import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import {
  assertNoBase64,
  createManagedObjectUrl,
  deleteSessionWithBlobs,
  getDefaultDb,
  getLatestRecoverableSession,
  getProcessedBlob,
  getRawBlob,
  getSession,
  isBlobInstance,
  putRawBlob,
  saveSession,
  type MuziekScannerDB,
} from '../db/storage';
import type {
  AppSettings,
  BlobStoreKind,
  CameraLockSettings,
  ColorMode,
  ManagedObjectUrl,
  QuadCorners,
  RawCaptureItem,
  RotationDeg,
  ScanMode,
  ScanSession,
  SessionStatus,
} from '../types/scanner';

export const SETTINGS_STORAGE_KEY = 'muziekscanner_settings_v1';
export const GEMINI_API_KEY_STORAGE_KEY = 'muziekscanner_gemini_api_key';

export const DEFAULT_APP_SETTINGS: AppSettings = {
  geminiApiKey: '',
  autoScanEnabled: false,
  stabilizationMs: 700,
  motionSensitivity: 0.5,
  defaultColorMode: 'BW',
  dimModeBrightness: 0.15,
};

function sanitizeCameraLocks(raw: unknown): CameraLockSettings | undefined {
  if (typeof raw !== 'object' || raw === null) {
    return undefined;
  }
  const obj = raw as Partial<CameraLockSettings>;
  if (
    (obj.focusMode !== 'continuous' && obj.focusMode !== 'manual') ||
    (obj.exposureMode !== 'continuous' && obj.exposureMode !== 'manual') ||
    (obj.whiteBalanceMode !== 'continuous' && obj.whiteBalanceMode !== 'manual')
  ) {
    return undefined;
  }
  return {
    focusMode: obj.focusMode,
    focusDistance:
      typeof obj.focusDistance === 'number' && Number.isFinite(obj.focusDistance)
        ? obj.focusDistance
        : undefined,
    exposureMode: obj.exposureMode,
    exposureCompensation:
      typeof obj.exposureCompensation === 'number' &&
      Number.isFinite(obj.exposureCompensation)
        ? obj.exposureCompensation
        : undefined,
    whiteBalanceMode: obj.whiteBalanceMode,
    colorTemperature:
      typeof obj.colorTemperature === 'number' &&
      Number.isFinite(obj.colorTemperature)
        ? obj.colorTemperature
        : undefined,
  };
}

export function loadSettings(): AppSettings {
  const defaults: AppSettings = { ...DEFAULT_APP_SETTINGS };

  if (typeof localStorage === 'undefined') {
    return defaults;
  }

  const standaloneKey = (
    localStorage.getItem(GEMINI_API_KEY_STORAGE_KEY) ?? ''
  ).trim();

  try {
    const rawJson = localStorage.getItem(SETTINGS_STORAGE_KEY);

    if (!rawJson) {
      return {
        ...defaults,
        geminiApiKey: standaloneKey,
      };
    }

    const parsed = JSON.parse(rawJson) as Partial<AppSettings> | null;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return {
        ...defaults,
        geminiApiKey: standaloneKey,
      };
    }

    const parsedKey =
      typeof parsed.geminiApiKey === 'string' ? parsed.geminiApiKey.trim() : '';
    const geminiApiKey = parsedKey.length > 0 ? parsedKey : standaloneKey;

    const result: AppSettings = {
      geminiApiKey,
      autoScanEnabled:
        typeof parsed.autoScanEnabled === 'boolean'
          ? parsed.autoScanEnabled
          : defaults.autoScanEnabled,
      stabilizationMs:
        typeof parsed.stabilizationMs === 'number' &&
        Number.isFinite(parsed.stabilizationMs) &&
        parsed.stabilizationMs >= 0
          ? parsed.stabilizationMs
          : defaults.stabilizationMs,
      motionSensitivity:
        typeof parsed.motionSensitivity === 'number' &&
        Number.isFinite(parsed.motionSensitivity)
          ? Math.min(1, Math.max(0, parsed.motionSensitivity))
          : defaults.motionSensitivity,
      defaultColorMode:
        parsed.defaultColorMode === 'BW' || parsed.defaultColorMode === 'GRAYSCALE'
          ? parsed.defaultColorMode
          : defaults.defaultColorMode,
      dimModeBrightness:
        typeof parsed.dimModeBrightness === 'number' &&
        Number.isFinite(parsed.dimModeBrightness)
          ? Math.min(1, Math.max(0.02, parsed.dimModeBrightness))
          : defaults.dimModeBrightness,
    };

    if (
      typeof parsed.changeThreshold === 'number' &&
      Number.isFinite(parsed.changeThreshold)
    ) {
      result.changeThreshold = parsed.changeThreshold;
    }

    const cameraLocks = sanitizeCameraLocks(parsed.defaultCameraLocks);
    if (cameraLocks) {
      result.defaultCameraLocks = cameraLocks;
    }

    return result;
  } catch {
    return {
      ...defaults,
      geminiApiKey: standaloneKey,
    };
  }
}

export function saveSettings(settings: AppSettings): void {
  assertNoBase64(settings, 'saveSettings');

  if (typeof localStorage === 'undefined') {
    return;
  }

  const trimmedKey =
    typeof settings.geminiApiKey === 'string'
      ? settings.geminiApiKey.trim()
      : '';
  const normalized: AppSettings = {
    ...settings,
    geminiApiKey: trimmedKey,
  };

  localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(normalized));
  if (trimmedKey.length > 0) {
    localStorage.setItem(GEMINI_API_KEY_STORAGE_KEY, trimmedKey);
  } else {
    localStorage.removeItem(GEMINI_API_KEY_STORAGE_KEY);
  }
}

export function createNewSession(
  mode: ScanMode,
  defaultColorMode: ColorMode = 'BW',
  name?: string,
): ScanSession {
  const now = Date.now();
  const id = crypto.randomUUID();
  const labelPrefix = mode === 'PARTS' ? 'Partijen-sessie' : 'Lesboek-sessie';
  const defaultName = `${labelPrefix} ${new Date(now).toLocaleTimeString('nl-NL', {
    hour: '2-digit',
    minute: '2-digit',
  })}`;

  return {
    id,
    name: name?.trim() ? name.trim() : defaultName,
    mode,
    defaultColorMode,
    createdAt: now,
    updatedAt: now,
    status: 'CAPTURING',
    rawCaptures: [],
    rawCaptureIds: [],
    processedPages: [],
    partMetadata: {},
    bookMetadata: {},
    bundles: [],
  };
}

export interface AddRawCaptureInput {
  blob: Blob;
  mode?: ScanMode;
  detectedQuad?: QuadCorners;
  manualDividerAfter?: boolean;
  rotationDeg?: RotationDeg;
}

export interface SessionStoreValue {
  activeSession: ScanSession | null;
  isHydrated: boolean;
  wasRecovered: boolean;
  settings: AppSettings;
  startNewSession: (mode: ScanMode, name?: string) => Promise<ScanSession>;
  resumeSession: (sessionId: string) => Promise<ScanSession | null>;
  addRawCapture: (input: AddRawCaptureInput) => Promise<RawCaptureItem>;
  setManualDividerAfter: (
    captureId: string,
    manualDividerAfter: boolean,
  ) => Promise<void>;
  markLastCaptureDivider: (manualDividerAfter?: boolean) => Promise<boolean>;
  updateSession: (
    updater: (current: ScanSession) => ScanSession,
  ) => Promise<ScanSession>;
  setSessionMode: (mode: ScanMode) => Promise<void>;
  setSessionColorMode: (colorMode: ColorMode) => Promise<void>;
  setSessionStatus: (status: SessionStatus) => Promise<ScanSession>;
  deleteActiveSession: () => Promise<void>;
  updateSettings: (patch: Partial<AppSettings>) => AppSettings;
}

const SessionDbContext = createContext<MuziekScannerDB | undefined>(undefined);
const SessionStoreContext = createContext<SessionStoreValue | null>(null);

export interface SessionProviderProps {
  children: ReactNode;
  db?: MuziekScannerDB;
}

export function SessionProvider({ children, db }: SessionProviderProps) {
  const targetDb = useMemo(() => db ?? getDefaultDb(), [db]);

  const [activeSession, setActiveSession] = useState<ScanSession | null>(null);
  const [isHydrated, setIsHydrated] = useState(false);
  const [wasRecovered, setWasRecovered] = useState(false);
  const [settings, setSettings] = useState<AppSettings>(() => loadSettings());

  const sessionRef = useRef<ScanSession | null>(null);
  const settingsRef = useRef<AppSettings>(settings);
  settingsRef.current = settings;

  const writeQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const sessionMutationEpochRef = useRef(0);

  const enqueueWrite = useCallback(
    <T,>(task: () => Promise<T>): Promise<T> => {
      const next = writeQueueRef.current.then(task, task);
      writeQueueRef.current = next.then(
        () => undefined,
        () => undefined,
      );
      return next;
    },
    [],
  );

  useEffect(() => {
    let cancelled = false;
    sessionMutationEpochRef.current += 1;
    const epochAtMount = sessionMutationEpochRef.current;

    setIsHydrated(false);
    setWasRecovered(false);
    sessionRef.current = null;
    setActiveSession(null);

    const recover = async () => {
      try {
        const recovered = await getLatestRecoverableSession(targetDb);
        if (
          cancelled ||
          sessionMutationEpochRef.current !== epochAtMount ||
          sessionRef.current !== null
        ) {
          return;
        }
        await enqueueWrite(async () => {
          if (
            cancelled ||
            sessionMutationEpochRef.current !== epochAtMount ||
            sessionRef.current !== null
          ) {
            return;
          }
          if (recovered) {
            sessionRef.current = recovered;
            setActiveSession(recovered);
            setWasRecovered(true);
          }
        });
      } catch (err) {
        if (
          !cancelled &&
          !(err instanceof Error && err.name === 'DatabaseClosedError')
        ) {
          console.error('Sessieherstel mislukt:', err);
        }
      } finally {
        if (!cancelled) {
          setIsHydrated(true);
        }
      }
    };

    void recover();

    return () => {
      cancelled = true;
    };
  }, [enqueueWrite, targetDb]);

  const startNewSession = useCallback(
    (mode: ScanMode, name?: string) => {
      sessionMutationEpochRef.current += 1;
      return enqueueWrite(async () => {
        const created = createNewSession(
          mode,
          settingsRef.current.defaultColorMode,
          name,
        );
        await saveSession(created, targetDb);
        sessionRef.current = created;
        setActiveSession(created);
        setWasRecovered(false);
        return created;
      });
    },
    [enqueueWrite, targetDb],
  );

  const resumeSession = useCallback(
    (sessionId: string) => {
      sessionMutationEpochRef.current += 1;
      return enqueueWrite(async () => {
        const found = await getSession(sessionId, targetDb);
        if (!found) {
          return null;
        }
        sessionRef.current = found;
        setActiveSession(found);
        setWasRecovered(true);
        return found;
      });
    },
    [enqueueWrite, targetDb],
  );

  const addRawCapture = useCallback(
    (input: AddRawCaptureInput) => {
      if (isBlobInstance(input.blob)) {
        sessionMutationEpochRef.current += 1;
      }
      return enqueueWrite(async () => {
        if (!isBlobInstance(input.blob)) {
          throw new Error(
            'addRawCapture: verwacht een echte Blob (Base64 is niet toegestaan).',
          );
        }
        if (input.detectedQuad !== undefined) {
          assertNoBase64(input.detectedQuad, 'addRawCapture.detectedQuad');
        }

        const current =
          sessionRef.current ??
          createNewSession(
            input.mode ?? 'PARTS',
            settingsRef.current.defaultColorMode,
          );

        const timestamp = Date.now();
        const captureId = crypto.randomUUID();
        const rawBlobKey = `raw:${current.id}:${captureId}`;

        await putRawBlob(
          {
            key: rawBlobKey,
            sessionId: current.id,
            blob: input.blob,
            mimeType: input.blob.type || 'image/jpeg',
            createdAt: timestamp,
          },
          targetDb,
        );

        const captureItem: RawCaptureItem = {
          id: captureId,
          sessionId: current.id,
          mode: input.mode ?? current.mode,
          timestamp,
          rawBlobKey,
          detectedQuad: input.detectedQuad,
          manualDividerAfter: input.manualDividerAfter ?? false,
          rotationDeg: input.rotationDeg ?? 0,
        };

        const rawCaptures = [...current.rawCaptures, captureItem];
        const updated: ScanSession = {
          ...current,
          updatedAt: timestamp,
          rawCaptures,
          rawCaptureIds: rawCaptures.map((item) => item.id),
        };

        await saveSession(updated, targetDb);
        sessionRef.current = updated;
        setActiveSession(updated);
        return captureItem;
      });
    },
    [enqueueWrite, targetDb],
  );

  const updateSession = useCallback(
    (updater: (current: ScanSession) => ScanSession) => {
      sessionMutationEpochRef.current += 1;
      return enqueueWrite(async () => {
        const current = sessionRef.current;
        if (!current) {
          throw new Error('Geen actieve scansessie om bij te werken.');
        }

        const nextDraft = updater(current);
        assertNoBase64(nextDraft, 'updateSession');

        const rawCaptures = [...nextDraft.rawCaptures];
        const nextSession: ScanSession = {
          ...nextDraft,
          rawCaptures,
          rawCaptureIds: rawCaptures.map((item) => item.id),
          updatedAt: Date.now(),
        };

        await saveSession(nextSession, targetDb);
        sessionRef.current = nextSession;
        setActiveSession(nextSession);
        return nextSession;
      });
    },
    [enqueueWrite, targetDb],
  );

  const setManualDividerAfter = useCallback(
    async (captureId: string, manualDividerAfter: boolean) => {
      await updateSession((current) => ({
        ...current,
        rawCaptures: current.rawCaptures.map((capture) =>
          capture.id === captureId
            ? {
                ...capture,
                manualDividerAfter,
                ...(manualDividerAfter ? { manualMergeAfter: false } : {}),
              }
            : capture,
        ),
      }));
    },
    [updateSession],
  );

  const markLastCaptureDivider = useCallback(
    (manualDividerAfter = true): Promise<boolean> => {
      sessionMutationEpochRef.current += 1;
      return enqueueWrite(async () => {
        const current = sessionRef.current;
        if (!current || current.rawCaptures.length === 0) {
          return false;
        }
        const lastIndex = current.rawCaptures.length - 1;
        const rawCaptures = current.rawCaptures.map((capture, index) =>
          index === lastIndex
            ? {
                ...capture,
                manualDividerAfter,
                ...(manualDividerAfter ? { manualMergeAfter: false } : {}),
              }
            : capture,
        );
        const nextSession: ScanSession = {
          ...current,
          rawCaptures,
          rawCaptureIds: rawCaptures.map((item) => item.id),
          updatedAt: Date.now(),
        };
        assertNoBase64(nextSession, 'markLastCaptureDivider');
        await saveSession(nextSession, targetDb);
        sessionRef.current = nextSession;
        setActiveSession(nextSession);
        return true;
      });
    },
    [enqueueWrite, targetDb],
  );

  const setSessionMode = useCallback(
    (mode: ScanMode): Promise<void> => {
      sessionMutationEpochRef.current += 1;
      return enqueueWrite(async () => {
        const current = sessionRef.current;
        if (!current) {
          const created = createNewSession(
            mode,
            settingsRef.current.defaultColorMode,
          );
          await saveSession(created, targetDb);
          sessionRef.current = created;
          setActiveSession(created);
          setWasRecovered(false);
          return;
        }
        const nextSession: ScanSession = {
          ...current,
          mode,
          updatedAt: Date.now(),
        };
        assertNoBase64(nextSession, 'setSessionMode');
        await saveSession(nextSession, targetDb);
        sessionRef.current = nextSession;
        setActiveSession(nextSession);
      });
    },
    [enqueueWrite, targetDb],
  );

  const setSessionColorMode = useCallback(
    (defaultColorMode: ColorMode): Promise<void> => {
      sessionMutationEpochRef.current += 1;
      return enqueueWrite(async () => {
        const current = sessionRef.current;
        if (!current) {
          return;
        }
        const nextSession: ScanSession = {
          ...current,
          defaultColorMode,
          updatedAt: Date.now(),
        };
        assertNoBase64(nextSession, 'setSessionColorMode');
        await saveSession(nextSession, targetDb);
        sessionRef.current = nextSession;
        setActiveSession(nextSession);
      });
    },
    [enqueueWrite, targetDb],
  );

  const setSessionStatus = useCallback(
    (status: SessionStatus): Promise<ScanSession> =>
      updateSession((current) => ({
        ...current,
        status,
      })),
    [updateSession],
  );

  const deleteActiveSession = useCallback(
    () => {
      sessionMutationEpochRef.current += 1;
      return enqueueWrite(async () => {
        const current = sessionRef.current;
        if (!current) {
          return;
        }
        await deleteSessionWithBlobs(current.id, targetDb);
        sessionRef.current = null;
        setActiveSession(null);
        setWasRecovered(false);
      });
    },
    [enqueueWrite, targetDb],
  );

  const updateSettings = useCallback((patch: Partial<AppSettings>): AppSettings => {
    const mergedRaw: AppSettings = {
      ...settingsRef.current,
      ...patch,
    };
    const merged: AppSettings = {
      ...mergedRaw,
      geminiApiKey:
        typeof mergedRaw.geminiApiKey === 'string'
          ? mergedRaw.geminiApiKey.trim()
          : '',
    };
    saveSettings(merged);
    settingsRef.current = merged;
    setSettings(merged);
    return merged;
  }, []);

  const value = useMemo<SessionStoreValue>(
    () => ({
      activeSession,
      isHydrated,
      wasRecovered,
      settings,
      startNewSession,
      resumeSession,
      addRawCapture,
      setManualDividerAfter,
      markLastCaptureDivider,
      updateSession,
      setSessionMode,
      setSessionColorMode,
      setSessionStatus,
      deleteActiveSession,
      updateSettings,
    }),
    [
      activeSession,
      isHydrated,
      wasRecovered,
      settings,
      startNewSession,
      resumeSession,
      addRawCapture,
      setManualDividerAfter,
      markLastCaptureDivider,
      updateSession,
      setSessionMode,
      setSessionColorMode,
      setSessionStatus,
      deleteActiveSession,
      updateSettings,
    ],
  );

  return createElement(
    SessionDbContext.Provider,
    { value: targetDb },
    createElement(SessionStoreContext.Provider, { value }, children),
  );
}

export function useSessionStore(): SessionStoreValue {
  const ctx = useContext(SessionStoreContext);
  if (!ctx) {
    throw new Error(
      'useSessionStore moet binnen een SessionProvider gebruikt worden.',
    );
  }
  return ctx;
}

export function useBlobObjectUrl(
  blobKey?: string | null,
  store: BlobStoreKind = 'processed',
  dbOverride?: MuziekScannerDB,
): string | null {
  const contextDb = useContext(SessionDbContext);
  const targetDb = dbOverride ?? contextDb ?? getDefaultDb();
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!blobKey) {
      setUrl(null);
      return;
    }

    let cancelled = false;
    let managed: ManagedObjectUrl | null = null;
    setUrl(null);

    const load = async () => {
      try {
        const blob =
          store === 'raw'
            ? await getRawBlob(blobKey, targetDb)
            : await getProcessedBlob(blobKey, targetDb);

        if (!blob || cancelled) {
          return;
        }

        managed = createManagedObjectUrl(blob);
        setUrl(managed.url);
      } catch (err) {
        if (
          !cancelled &&
          !(err instanceof Error && err.name === 'DatabaseClosedError')
        ) {
          console.error('Fout bij laden van Blob voor ObjectURL:', err);
        }
      }
    };

    void load();

    return () => {
      cancelled = true;
      if (managed) {
        managed.revoke();
        managed = null;
      }
    };
  }, [blobKey, store, targetDb]);

  return url;
}
