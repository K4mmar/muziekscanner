import { Capacitor, registerPlugin } from '@capacitor/core';
import type {
  CameraAdapter,
  CameraCapabilitiesInfo,
  CameraLockSettings,
} from '../types/scanner';

export interface ExtendedMediaRange {
  min?: number;
  max?: number;
  step?: number;
}

export interface ExtendedMediaTrackCapabilities extends MediaTrackCapabilities {
  focusMode?: string[];
  focusDistance?: ExtendedMediaRange;
  exposureMode?: string[];
  exposureCompensation?: ExtendedMediaRange;
  whiteBalanceMode?: string[];
  colorTemperature?: ExtendedMediaRange;
  width?: ULongRange;
  height?: ULongRange;
}

export interface ExtendedMediaTrackConstraintSet
  extends MediaTrackConstraintSet {
  focusMode?: string | string[];
  focusDistance?: number;
  exposureMode?: string | string[];
  exposureCompensation?: number;
  whiteBalanceMode?: string | string[];
  colorTemperature?: number;
}

export interface CameraXCaptureResult {
  blob?: Blob;
  bytes?: ArrayBuffer | Uint8Array;
  mimeType?: string;
  webPath?: string;
}

export interface CameraXPlugin {
  startPreview(options: {
    facingMode: 'environment' | 'user';
  }): Promise<CameraCapabilitiesInfo>;
  stopPreview(): Promise<void>;
  takePhoto(): Promise<CameraXCaptureResult>;
  applyLocks(settings: CameraLockSettings): Promise<void>;
}

export interface ImageCaptureLike {
  getPhotoCapabilities?: () => Promise<PhotoCapabilities>;
  takePhoto: (photoSettings?: PhotoSettings) => Promise<Blob>;
}

export interface MediaDevicesLike {
  getUserMedia: (constraints: MediaStreamConstraints) => Promise<MediaStream>;
}

export interface BrowserCameraAdapterDeps {
  mediaDevices?: MediaDevicesLike;
  createImageCapture?: (track: MediaStreamTrack) => ImageCaptureLike | null;
  createCanvas?: () => HTMLCanvasElement;
}

type ImageCaptureCtor = new (track: MediaStreamTrack) => ImageCapture;

interface GlobalCapacitorLike {
  Plugins?: {
    CameraX?: CameraXPlugin;
  };
  isPluginAvailable?: (name: string) => boolean;
  isNativePlatform?: () => boolean;
}

function isPositiveFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function clampToRange(
  value: number,
  range?: ExtendedMediaRange,
): number {
  let clamped = value;
  if (typeof range?.min === 'number' && Number.isFinite(range.min)) {
    clamped = Math.max(range.min, clamped);
  }
  if (typeof range?.max === 'number' && Number.isFinite(range.max)) {
    clamped = Math.min(range.max, clamped);
  }
  return clamped;
}

function toNumericRange(
  range: ExtendedMediaRange | undefined,
  defaultStep: number,
): { min: number; max: number; step: number } | undefined {
  if (
    !range ||
    typeof range.min !== 'number' ||
    !Number.isFinite(range.min) ||
    typeof range.max !== 'number' ||
    !Number.isFinite(range.max)
  ) {
    return undefined;
  }
  return {
    min: range.min,
    max: range.max,
    step: isPositiveFinite(range.step) ? range.step : defaultStep,
  };
}

function isBlobLike(value: unknown): value is Blob {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  if (typeof Blob !== 'undefined' && value instanceof Blob) {
    return true;
  }
  const candidate = value as Partial<Blob>;
  return (
    typeof candidate.arrayBuffer === 'function' &&
    typeof candidate.slice === 'function' &&
    typeof candidate.size === 'number'
  );
}

function stopStreamTracks(stream: MediaStream | null): void {
  if (!stream) {
    return;
  }
  const tracks = typeof stream.getTracks === 'function' ? stream.getTracks() : [];
  for (const track of tracks) {
    try {
      track.stop();
    } catch {
      // Negeer hardware-cleanup fouten op individuele tracks
    }
  }
}

export function extractCapabilitiesInfo(
  trackCaps: ExtendedMediaTrackCapabilities,
  photoCaps: PhotoCapabilities | null,
): CameraCapabilitiesInfo {
  const maxPhotoWidth = isPositiveFinite(photoCaps?.imageWidth?.max)
    ? photoCaps.imageWidth.max
    : isPositiveFinite(trackCaps.width?.max)
      ? trackCaps.width.max
      : undefined;

  const maxPhotoHeight = isPositiveFinite(photoCaps?.imageHeight?.max)
    ? photoCaps.imageHeight.max
    : isPositiveFinite(trackCaps.height?.max)
      ? trackCaps.height.max
      : undefined;

  const focusDistanceRange = toNumericRange(trackCaps.focusDistance, 0.01);
  const exposureCompRange = toNumericRange(trackCaps.exposureCompensation, 0.1);

  return {
    supportsFocusManual:
      Array.isArray(trackCaps.focusMode) &&
      trackCaps.focusMode.includes('manual'),
    supportsExposureManual:
      Array.isArray(trackCaps.exposureMode) &&
      trackCaps.exposureMode.includes('manual'),
    supportsWhiteBalanceManual:
      Array.isArray(trackCaps.whiteBalanceMode) &&
      trackCaps.whiteBalanceMode.includes('manual'),
    ...(maxPhotoWidth !== undefined ? { maxPhotoWidth } : {}),
    ...(maxPhotoHeight !== undefined ? { maxPhotoHeight } : {}),
    ...(focusDistanceRange !== undefined ? { focusDistanceRange } : {}),
    ...(exposureCompRange !== undefined ? { exposureCompRange } : {}),
  };
}

const NON_SETTINGS_TAKE_PHOTO_ERRORS = new Set([
  'NotReadableError',
  'NotAllowedError',
  'AbortError',
  'SecurityError',
  'InvalidStateError',
  'OperationError',
  'TrackStartError',
  'UnknownError',
]);

export class BrowserCameraAdapter implements CameraAdapter {
  readonly kind = 'browser-image-capture' as const;

  private readonly deps: BrowserCameraAdapterDeps;
  private stream: MediaStream | null = null;
  private videoTrack: MediaStreamTrack | null = null;
  private videoEl: HTMLVideoElement | null = null;
  private imageCapture: ImageCaptureLike | null = null;
  private photoCapabilities: PhotoCapabilities | null = null;
  private previewGeneration = 0;

  constructor(deps: BrowserCameraAdapterDeps = {}) {
    this.deps = deps;
  }

  private emptyCapabilitiesInfo(): CameraCapabilitiesInfo {
    return {
      supportsFocusManual: false,
      supportsExposureManual: false,
      supportsWhiteBalanceManual: false,
    };
  }

  private cleanupActivePreview(): void {
    const currentStream = this.stream;
    const currentVideo = this.videoEl;

    this.stream = null;
    this.videoTrack = null;
    this.videoEl = null;
    this.imageCapture = null;
    this.photoCapabilities = null;

    stopStreamTracks(currentStream);

    if (currentVideo) {
      try {
        if (typeof currentVideo.pause === 'function') {
          currentVideo.pause();
        }
      } catch {
        // Negeer pause-fout bij afbreken
      }
      try {
        currentVideo.srcObject = null;
      } catch {
        // Negeer srcObject-fout bij afbreken
      }
    }
  }

  private resolveMediaDevices(): MediaDevicesLike {
    if (this.deps.mediaDevices) {
      return this.deps.mediaDevices;
    }
    if (
      typeof navigator !== 'undefined' &&
      navigator.mediaDevices &&
      typeof navigator.mediaDevices.getUserMedia === 'function'
    ) {
      return navigator.mediaDevices;
    }
    throw new Error(
      'Camera-toegang (navigator.mediaDevices.getUserMedia) is niet beschikbaar in deze browseromgeving.',
    );
  }

  private instantiateImageCapture(
    track: MediaStreamTrack,
  ): ImageCaptureLike | null {
    if (this.deps.createImageCapture) {
      return this.deps.createImageCapture(track);
    }
    const globalObj = globalThis as { ImageCapture?: ImageCaptureCtor };
    if (typeof globalObj.ImageCapture === 'function') {
      return new globalObj.ImageCapture(track);
    }
    return null;
  }

  private createOffscreenCanvas(): HTMLCanvasElement {
    if (this.deps.createCanvas) {
      return this.deps.createCanvas();
    }
    if (typeof document !== 'undefined') {
      return document.createElement('canvas');
    }
    throw new Error('Canvas is niet beschikbaar voor camerafallback.');
  }

  async startPreview(
    videoEl: HTMLVideoElement,
    facingMode: 'environment' | 'user' = 'environment',
  ): Promise<CameraCapabilitiesInfo> {
    const myGen = ++this.previewGeneration;
    this.cleanupActivePreview();

    const mediaDevices = this.resolveMediaDevices();
    let stream: MediaStream;
    try {
      stream = await mediaDevices.getUserMedia({
        audio: false,
        video: {
          facingMode: { ideal: facingMode },
          width: { ideal: 4096 },
          height: { ideal: 3072 },
        },
      });
    } catch (err) {
      if (myGen !== this.previewGeneration) {
        return this.emptyCapabilitiesInfo();
      }
      throw err;
    }

    if (myGen !== this.previewGeneration) {
      stopStreamTracks(stream);
      return this.emptyCapabilitiesInfo();
    }

    let assignedSrcObject = false;

    try {
      const videoTracks =
        typeof stream.getVideoTracks === 'function'
          ? stream.getVideoTracks()
          : [];
      const track = videoTracks[0];
      if (!track) {
        throw new Error('Geen videotrack gevonden in de camerastream.');
      }

      videoEl.playsInline = true;
      videoEl.muted = true;
      videoEl.srcObject = stream;
      assignedSrcObject = true;

      if (typeof videoEl.play === 'function') {
        await videoEl.play();
      }

      if (myGen !== this.previewGeneration) {
        stopStreamTracks(stream);
        if (videoEl.srcObject === stream) {
          try {
            videoEl.srcObject = null;
          } catch {
            // Negeer cleanup-fout
          }
        }
        return this.emptyCapabilitiesInfo();
      }

      let imageCapture: ImageCaptureLike | null = null;
      let photoCaps: PhotoCapabilities | null = null;

      try {
        imageCapture = this.instantiateImageCapture(track);
      } catch {
        imageCapture = null;
      }

      if (imageCapture && typeof imageCapture.getPhotoCapabilities === 'function') {
        try {
          photoCaps = await imageCapture.getPhotoCapabilities();
        } catch {
          photoCaps = null;
        }
      }

      if (myGen !== this.previewGeneration) {
        stopStreamTracks(stream);
        if (videoEl.srcObject === stream) {
          try {
            videoEl.srcObject = null;
          } catch {
            // Negeer cleanup-fout
          }
        }
        return this.emptyCapabilitiesInfo();
      }

      const trackCaps = (
        typeof track.getCapabilities === 'function'
          ? track.getCapabilities()
          : {}
      ) as ExtendedMediaTrackCapabilities;

      const capabilitiesInfo = extractCapabilitiesInfo(trackCaps, photoCaps);

      this.stream = stream;
      this.videoTrack = track;
      this.videoEl = videoEl;
      this.imageCapture = imageCapture;
      this.photoCapabilities = photoCaps;

      return capabilitiesInfo;
    } catch (err) {
      stopStreamTracks(stream);
      if (assignedSrcObject && videoEl.srcObject === stream) {
        try {
          videoEl.srcObject = null;
        } catch {
          // Negeer cleanup-fout
        }
      }
      if (this.stream === stream || myGen === this.previewGeneration) {
        this.cleanupActivePreview();
      }
      if (myGen !== this.previewGeneration) {
        return this.emptyCapabilitiesInfo();
      }
      throw err;
    }
  }

  async stopPreview(): Promise<void> {
    this.previewGeneration += 1;
    this.cleanupActivePreview();
  }

  private isPreviewActiveForGeneration(generation: number): boolean {
    return (
      generation === this.previewGeneration &&
      this.stream !== null &&
      this.videoTrack !== null &&
      this.videoEl !== null &&
      this.videoTrack.readyState !== 'ended'
    );
  }

  private assertPreviewActiveForGeneration(generation: number): void {
    if (!this.isPreviewActiveForGeneration(generation)) {
      throw new Error('Camera-preview is niet actief. Start eerst de camera.');
    }
  }

  async takePhoto(): Promise<Blob> {
    const myGen = this.previewGeneration;
    this.assertPreviewActiveForGeneration(myGen);

    const imageCapture = this.imageCapture;
    if (imageCapture) {
      let photoCapabilities = this.photoCapabilities;
      if (
        !photoCapabilities &&
        typeof imageCapture.getPhotoCapabilities === 'function'
      ) {
        let fetchedCapabilities: PhotoCapabilities | null = null;
        try {
          fetchedCapabilities = await imageCapture.getPhotoCapabilities();
        } catch {
          fetchedCapabilities = null;
        }
        this.assertPreviewActiveForGeneration(myGen);
        photoCapabilities = fetchedCapabilities;
        this.photoCapabilities = fetchedCapabilities;
      }

      const photoSettings: PhotoSettings = {};
      if (isPositiveFinite(photoCapabilities?.imageWidth?.max)) {
        photoSettings.imageWidth = photoCapabilities.imageWidth.max;
      }
      if (isPositiveFinite(photoCapabilities?.imageHeight?.max)) {
        photoSettings.imageHeight = photoCapabilities.imageHeight.max;
      }

      const hasMaxDimensions =
        photoSettings.imageWidth !== undefined ||
        photoSettings.imageHeight !== undefined;

      if (hasMaxDimensions) {
        try {
          const blob = await imageCapture.takePhoto(photoSettings);
          this.assertPreviewActiveForGeneration(myGen);
          if (!isBlobLike(blob)) {
            throw new Error(
              'ImageCapture.takePhoto() leverde geen geldige Blob op.',
            );
          }
          return blob;
        } catch (err) {
          this.assertPreviewActiveForGeneration(myGen);
          if (
            err instanceof Error &&
            (err.message ===
              'ImageCapture.takePhoto() leverde geen geldige Blob op.' ||
              NON_SETTINGS_TAKE_PHOTO_ERRORS.has(err.name))
          ) {
            throw err;
          }
          // Sommige Android-drivers weigeren expliciete PhotoSettings; probeer eenmaal zonder argumenten
          let fallbackBlob: Blob;
          try {
            fallbackBlob = await imageCapture.takePhoto();
          } catch (fallbackErr) {
            this.assertPreviewActiveForGeneration(myGen);
            throw fallbackErr;
          }
          this.assertPreviewActiveForGeneration(myGen);
          if (!isBlobLike(fallbackBlob)) {
            throw new Error(
              'ImageCapture.takePhoto() leverde geen geldige Blob op.',
            );
          }
          return fallbackBlob;
        }
      }

      let blob: Blob;
      try {
        blob = await imageCapture.takePhoto();
      } catch (err) {
        this.assertPreviewActiveForGeneration(myGen);
        throw err;
      }
      this.assertPreviewActiveForGeneration(myGen);
      if (!isBlobLike(blob)) {
        throw new Error(
          'ImageCapture.takePhoto() leverde geen geldige Blob op.',
        );
      }
      return blob;
    }

    const videoEl = this.videoEl;
    const videoTrack = this.videoTrack;
    if (!videoEl || !videoTrack) {
      throw new Error('Camera-preview is niet actief. Start eerst de camera.');
    }
    return this.captureFromVideoCanvas(videoEl, videoTrack, myGen);
  }

  private captureFromVideoCanvas(
    videoEl: HTMLVideoElement,
    track: MediaStreamTrack,
    generation: number,
  ): Promise<Blob> {
    this.assertPreviewActiveForGeneration(generation);
    const trackSettings =
      typeof track.getSettings === 'function' ? track.getSettings() : {};
    const width = isPositiveFinite(videoEl.videoWidth)
      ? videoEl.videoWidth
      : isPositiveFinite(trackSettings.width)
        ? trackSettings.width
        : 1920;
    const height = isPositiveFinite(videoEl.videoHeight)
      ? videoEl.videoHeight
      : isPositiveFinite(trackSettings.height)
        ? trackSettings.height
        : 1080;

    const canvas = this.createOffscreenCanvas();
    canvas.width = width;
    canvas.height = height;

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error(
        'Kan geen 2D-canvascontext openen voor foto-opnamefallback.',
      );
    }

    ctx.drawImage(videoEl, 0, 0, width, height);

    return new Promise<Blob>((resolve, reject) => {
      if (typeof canvas.toBlob !== 'function') {
        reject(
          new Error('canvas.toBlob is niet beschikbaar in deze omgeving.'),
        );
        return;
      }
      canvas.toBlob(
        (blob) => {
          if (!this.isPreviewActiveForGeneration(generation)) {
            reject(
              new Error('Camera-preview is niet actief. Start eerst de camera.'),
            );
            return;
          }
          if (!blob || !isBlobLike(blob)) {
            reject(new Error('Canvas foto-opname leverde geen Blob op.'));
            return;
          }
          resolve(blob);
        },
        'image/jpeg',
        0.95,
      );
    });
  }

  async applyLocks(settings: CameraLockSettings): Promise<void> {
    const myGen = this.previewGeneration;
    const track = this.videoTrack;
    if (
      !track ||
      track.readyState === 'ended' ||
      typeof track.applyConstraints !== 'function'
    ) {
      return;
    }

    const caps = (
      typeof track.getCapabilities === 'function'
        ? track.getCapabilities()
        : {}
    ) as ExtendedMediaTrackCapabilities;

    const focusGroup: ExtendedMediaTrackConstraintSet = {};
    if (
      Array.isArray(caps.focusMode) &&
      caps.focusMode.includes(settings.focusMode)
    ) {
      focusGroup.focusMode = settings.focusMode;
      if (
        settings.focusMode === 'manual' &&
        typeof settings.focusDistance === 'number' &&
        Number.isFinite(settings.focusDistance) &&
        caps.focusDistance
      ) {
        focusGroup.focusDistance = clampToRange(
          settings.focusDistance,
          caps.focusDistance,
        );
      }
    }

    const exposureGroup: ExtendedMediaTrackConstraintSet = {};
    if (
      Array.isArray(caps.exposureMode) &&
      caps.exposureMode.includes(settings.exposureMode)
    ) {
      exposureGroup.exposureMode = settings.exposureMode;
    }
    if (
      typeof settings.exposureCompensation === 'number' &&
      Number.isFinite(settings.exposureCompensation) &&
      caps.exposureCompensation
    ) {
      exposureGroup.exposureCompensation = clampToRange(
        settings.exposureCompensation,
        caps.exposureCompensation,
      );
    }

    const whiteBalanceGroup: ExtendedMediaTrackConstraintSet = {};
    if (
      Array.isArray(caps.whiteBalanceMode) &&
      caps.whiteBalanceMode.includes(settings.whiteBalanceMode)
    ) {
      whiteBalanceGroup.whiteBalanceMode = settings.whiteBalanceMode;
      if (
        settings.whiteBalanceMode === 'manual' &&
        typeof settings.colorTemperature === 'number' &&
        Number.isFinite(settings.colorTemperature) &&
        caps.colorTemperature
      ) {
        whiteBalanceGroup.colorTemperature = clampToRange(
          settings.colorTemperature,
          caps.colorTemperature,
        );
      }
    }

    const groups = [focusGroup, exposureGroup, whiteBalanceGroup].filter(
      (group) => Object.keys(group).length > 0,
    );

    if (groups.length === 0) {
      return;
    }

    const combined: ExtendedMediaTrackConstraintSet = Object.assign(
      {},
      ...groups,
    );

    const isTrackStillActive = (): boolean =>
      myGen === this.previewGeneration &&
      this.videoTrack === track &&
      track.readyState !== 'ended';

    if (!isTrackStillActive()) {
      return;
    }

    try {
      await track.applyConstraints({
        advanced: [combined as MediaTrackConstraintSet],
      });
    } catch {
      if (!isTrackStillActive()) {
        return;
      }
      // Android Chrome HAL's kunnen een gecombineerde constraint-set weigeren ondanks getCapabilities();
      // pas daarom elke ondersteunde groep afzonderlijk toe zonder te crashen.
      for (const group of groups) {
        if (!isTrackStillActive()) {
          return;
        }
        try {
          await track.applyConstraints({
            advanced: [group as MediaTrackConstraintSet],
          });
        } catch {
          // Negeer niet-ondersteunde hardware-constraint
        }
      }
    }
  }
}

function getWindowCameraXPlugin(): CameraXPlugin | undefined {
  const globalCap = (globalThis as { Capacitor?: GlobalCapacitorLike })
    .Capacitor;
  const plugin = globalCap?.Plugins?.CameraX;
  if (
    plugin &&
    typeof plugin.startPreview === 'function' &&
    typeof plugin.takePhoto === 'function'
  ) {
    return plugin;
  }
  return undefined;
}

function isCameraXAvailable(): boolean {
  if (getWindowCameraXPlugin() !== undefined) {
    return true;
  }
  const globalCap = (globalThis as { Capacitor?: GlobalCapacitorLike })
    .Capacitor;
  if (
    typeof globalCap?.isPluginAvailable === 'function' &&
    globalCap.isPluginAvailable('CameraX')
  ) {
    return true;
  }
  return Capacitor.isPluginAvailable('CameraX');
}

export class CapacitorCameraXAdapter implements CameraAdapter {
  readonly kind = 'capacitor-camerax' as const;

  private readonly injectedPlugin?: CameraXPlugin;
  private cachedPlugin: CameraXPlugin | null = null;
  private active = false;

  constructor(plugin?: CameraXPlugin) {
    this.injectedPlugin = plugin;
  }

  private requirePlugin(): CameraXPlugin {
    if (this.injectedPlugin) {
      return this.injectedPlugin;
    }
    if (this.cachedPlugin) {
      return this.cachedPlugin;
    }
    const windowPlugin = getWindowCameraXPlugin();
    if (windowPlugin) {
      this.cachedPlugin = windowPlugin;
      return windowPlugin;
    }
    if (Capacitor.isPluginAvailable('CameraX')) {
      this.cachedPlugin = registerPlugin<CameraXPlugin>('CameraX');
      return this.cachedPlugin;
    }
    throw new Error(
      'Native CameraX-plugin is niet geïnstalleerd of niet beschikbaar buiten een Android Capacitor-build.',
    );
  }

  async startPreview(
    _videoEl: HTMLVideoElement,
    facingMode: 'environment' | 'user' = 'environment',
  ): Promise<CameraCapabilitiesInfo> {
    const plugin = this.requirePlugin();
    const caps = await plugin.startPreview({ facingMode });
    this.active = true;
    return caps;
  }

  async stopPreview(): Promise<void> {
    if (!this.active && !this.injectedPlugin && !isCameraXAvailable()) {
      return;
    }
    this.active = false;
    const plugin = this.requirePlugin();
    await plugin.stopPreview();
  }

  async takePhoto(): Promise<Blob> {
    const plugin = this.requirePlugin();
    const result = await plugin.takePhoto();

    if (result.blob && isBlobLike(result.blob)) {
      return result.blob;
    }

    if (result.bytes) {
      const source =
        result.bytes instanceof ArrayBuffer
          ? new Uint8Array(result.bytes)
          : result.bytes;
      const copy = new Uint8Array(source.byteLength);
      copy.set(source);
      return new Blob([copy], { type: result.mimeType || 'image/jpeg' });
    }

    if (typeof result.webPath === 'string' && result.webPath.length > 0) {
      if (/^\s*data:/i.test(result.webPath)) {
        throw new Error(
          'CameraX takePhoto() gaf een Base64/data-URL terug; uitsluitend Blobs, binaire bytes of bestandspaden zijn toegestaan.',
        );
      }
      const response = await fetch(result.webPath);
      if (!response.ok) {
        throw new Error(
          `Kan CameraX-opname niet lezen vanaf webPath (status ${response.status}).`,
        );
      }
      return response.blob();
    }

    throw new Error(
      'CameraX takePhoto() leverde geen geldige Blob, binaire bytes of webPath op.',
    );
  }

  async applyLocks(settings: CameraLockSettings): Promise<void> {
    const plugin = this.requirePlugin();
    await plugin.applyLocks(settings);
  }
}

export function createCameraAdapter(
  preferNative = true,
  cameraXPlugin?: CameraXPlugin,
): CameraAdapter {
  const globalCap = (globalThis as { Capacitor?: GlobalCapacitorLike })
    .Capacitor;
  const nativeCapAvailable =
    (typeof globalCap?.isNativePlatform === 'function' &&
      globalCap.isNativePlatform() &&
      isCameraXAvailable()) ||
    (Capacitor.isNativePlatform() && Capacitor.isPluginAvailable('CameraX'));

  if (
    preferNative &&
    (cameraXPlugin !== undefined ||
      getWindowCameraXPlugin() !== undefined ||
      nativeCapAvailable)
  ) {
    return new CapacitorCameraXAdapter(cameraXPlugin);
  }

  return new BrowserCameraAdapter();
}
