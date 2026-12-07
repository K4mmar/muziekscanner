export type ScanMode = 'PARTS' | 'BOOK';
export type ColorMode = 'BW' | 'GRAYSCALE';
export type RotationDeg = 0 | 90 | 180 | 270;
export type SpreadSide = 'SINGLE' | 'LEFT' | 'RIGHT';
export type SessionStatus = 'CAPTURING' | 'PROCESSING' | 'REVIEW' | 'EXPORTED';
export type BlobStoreKind = 'raw' | 'processed';
export type PointerAction = 'SCAN' | 'DIVIDER';

/** Normalized coordinates in [0.0, 1.0] relative to source image dimensions */
export interface Point2D {
  x: number;
  y: number;
}

/** Ordered [topLeft, topRight, bottomRight, bottomLeft] */
export type QuadCorners = [Point2D, Point2D, Point2D, Point2D];

export interface RawCaptureItem {
  id: string;
  sessionId: string;
  mode: ScanMode;
  timestamp: number;
  rawBlobKey: string;
  detectedQuad?: QuadCorners;
  manualDividerAfter: boolean;
  manualMergeAfter?: boolean;
  rotationDeg: RotationDeg;
}

export interface ProcessedPage {
  id: string;
  sessionId: string;
  rawCaptureId: string;
  sequenceIndex: number;
  spreadSide: SpreadSide;
  cleanBlobKey: string;
  thumbBlobKey: string;
  widthPx: number;
  heightPx: number;
  rotationDeg: RotationDeg;
  colorMode: ColorMode;
  customQuad?: QuadCorners;
  aiAnalyzed?: boolean;
  manuallyEdited?: boolean;
}

export interface PartMetadata {
  pageId: string;
  startsNewPart: boolean;
  titel: string;
  instrument: string;
  partijNummer: string;
  stemming: string;
  paginaInPartij: number;
}

export interface BookPageMetadata {
  pageId: string;
  gedruktPaginanummer: string;
  hoofdstuk: string;
  oefeningenEnTitels: string[];
}

export interface ExportBookmark {
  title: string;
  pageIndexInBundle: number;
}

export interface ExportBundle {
  id: string;
  mode: ScanMode;
  filename: string;
  pageIds: string[];
  bookmarks: ExportBookmark[];
}

export interface ScanSession {
  id: string;
  name: string;
  mode: ScanMode;
  defaultColorMode: ColorMode;
  createdAt: number;
  updatedAt: number;
  status: SessionStatus;
  rawCaptures: RawCaptureItem[];
  rawCaptureIds: string[];
  processedPages: ProcessedPage[];
  partMetadata: Record<string, PartMetadata>;
  bookMetadata: Record<string, BookPageMetadata>;
  bundles: ExportBundle[];
}

export interface BlobRecord {
  key: string;
  sessionId: string;
  mimeType: string;
  blob: Blob;
  createdAt: number;
}

export interface ManagedObjectUrl {
  url: string;
  revoke: () => void;
}

// --- Camera & Auto-Scan Contracts ---

export interface CameraLockSettings {
  focusMode: 'continuous' | 'manual';
  focusDistance?: number;
  exposureMode: 'continuous' | 'manual';
  exposureCompensation?: number;
  whiteBalanceMode: 'continuous' | 'manual';
  colorTemperature?: number;
}

export interface CameraCapabilitiesInfo {
  supportsFocusManual: boolean;
  supportsExposureManual: boolean;
  supportsWhiteBalanceManual: boolean;
  maxPhotoWidth?: number;
  maxPhotoHeight?: number;
  focusDistanceRange?: { min: number; max: number; step: number };
  exposureCompRange?: { min: number; max: number; step: number };
}

export interface CameraAdapter {
  readonly kind: 'browser-image-capture' | 'capacitor-camerax';
  startPreview(
    videoEl: HTMLVideoElement,
    facingMode?: 'environment' | 'user',
  ): Promise<CameraCapabilitiesInfo>;
  stopPreview(): Promise<void>;
  takePhoto(): Promise<Blob>;
  applyLocks(settings: CameraLockSettings): Promise<void>;
}

export type AutoScanState =
  | 'WAITING_FOR_PAGE'
  | 'STABILIZING'
  | 'CAPTURED_WAIT_FOR_CHANGE';

export interface AutoScanConfig {
  enabled: boolean;
  stabilizationMs: number;
  motionSensitivity: number;
  changeThreshold: number;
}

export interface LiveDetectionResult {
  quad: QuadCorners | null;
  confidence: number;
  motionScore: number;
  state: AutoScanState;
  seamXNormalized?: number;
}

// --- CV Worker Contracts ---

export interface CvProcessRequest {
  requestId: string;
  rawCapture: RawCaptureItem;
  rawBlob: Blob;
  colorMode: ColorMode;
  quadOverride?: QuadCorners;
  spreadSideTarget?: SpreadSide;
  rotationOverride?: RotationDeg;
}

export interface CvProcessedOutput {
  spreadSide: SpreadSide;
  cleanBlob: Blob;
  thumbBlob: Blob;
  widthPx: number;
  heightPx: number;
  detectedQuad?: QuadCorners;
  hasTitleHeader?: boolean;
}

export interface CvProcessResponse {
  requestId: string;
  rawCaptureId: string;
  outputs: CvProcessedOutput[];
  error?: string;
}

// --- AI, Settings & Export Contracts ---

export interface AppSettings {
  geminiApiKey: string;
  autoScanEnabled: boolean;
  stabilizationMs: number;
  motionSensitivity: number;
  changeThreshold?: number;
  defaultColorMode: ColorMode;
  dimModeBrightness: number;
  defaultCameraLocks?: CameraLockSettings;
}

export interface StripPreviewSummary {
  totalEligiblePages: number;
  skippedResolvedPages: number;
  targetPageIds: string[];
}

export interface AiBatchResult {
  analyzedPageIds: string[];
  partMetadataUpdates: Record<string, PartMetadata>;
  bookMetadataUpdates: Record<string, BookPageMetadata>;
}

export interface GeneratedPdfFile {
  bundleId: string;
  filename: string;
  bytes: Uint8Array;
}

export interface PartsZipResult {
  zipBlob: Blob;
  individualPdfs: GeneratedPdfFile[];
}
