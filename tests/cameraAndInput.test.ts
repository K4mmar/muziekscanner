import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BrowserCameraAdapter,
  CapacitorCameraXAdapter,
  createCameraAdapter,
  type CameraXPlugin,
  type ExtendedMediaTrackCapabilities,
} from '../src/camera/captureEngine';
import {
  AutoScanStateMachine,
  LIVE_DETECTOR_HEIGHT,
  LIVE_DETECTOR_INTERVAL_MS,
  LIVE_DETECTOR_WIDTH,
  LiveDetector,
  computeNormalizedFrameDiff,
  detectQuadFromRgba160x220,
} from '../src/camera/liveDetector';
import { ScreenWakeLockManager } from '../src/camera/wakeLock';
import {
  PointerListener,
  createPointerListener,
  isEditableEventTarget,
  type AudioContextLike,
} from '../src/input/pointerListener';
import type {
  AutoScanConfig,
  CameraLockSettings,
  LiveDetectionResult,
  Point2D,
} from '../src/types/scanner';

interface MockTrackOptions {
  readyState?: MediaStreamTrackState;
  settings?: MediaTrackSettings;
  applyConstraintsImpl?: (
    constraints?: MediaTrackConstraints,
  ) => Promise<void>;
}

function createMockMediaTrack(
  capabilities: ExtendedMediaTrackCapabilities,
  options: MockTrackOptions = {},
) {
  const stop = vi.fn();
  const applyConstraints = vi.fn(
    options.applyConstraintsImpl ?? (async () => undefined),
  );
  const getCapabilities = vi.fn(() => capabilities as MediaTrackCapabilities);
  const getSettings = vi.fn(
    () =>
      options.settings ??
      ({ width: 1920, height: 1080 } as MediaTrackSettings),
  );

  const track = {
    kind: 'video',
    readyState: options.readyState ?? 'live',
    stop,
    applyConstraints,
    getCapabilities,
    getSettings,
  } as unknown as MediaStreamTrack;

  return { track, stop, applyConstraints, getCapabilities, getSettings };
}

function createMockMediaStream(tracks: MediaStreamTrack[]): MediaStream {
  return {
    getVideoTracks: () => tracks,
    getTracks: () => tracks,
  } as unknown as MediaStream;
}

function createMockVideoElement(
  overrides: Partial<{
    videoWidth: number;
    videoHeight: number;
    readyState: number;
    playImpl: () => Promise<void>;
  }> = {},
) {
  const play = vi.fn(overrides.playImpl ?? (async () => undefined));
  const pause = vi.fn();
  const el = {
    videoWidth: overrides.videoWidth ?? 1920,
    videoHeight: overrides.videoHeight ?? 1080,
    readyState: overrides.readyState ?? 4,
    playsInline: false,
    muted: false,
    srcObject: null as MediaProvider | null,
    play,
    pause,
  };
  return {
    videoEl: el as unknown as HTMLVideoElement,
    play,
    pause,
  };
}

interface SyntheticSheetOptions {
  width?: number;
  height?: number;
  angleDeg?: number;
  sheetWidthRatio?: number;
  sheetHeightRatio?: number;
  centerXRatio?: number;
  centerYRatio?: number;
  tableRgb?: [number, number, number];
  paperRgb?: [number, number, number];
  unevenLighting?: boolean;
  addMusicStaves?: boolean;
  bookSeamXRatio?: number;
}

function renderSyntheticSheetRgba(options: SyntheticSheetOptions = {}): {
  rgba: Uint8ClampedArray;
  width: number;
  height: number;
  expectedQuad: [Point2D, Point2D, Point2D, Point2D];
} {
  const width = options.width ?? LIVE_DETECTOR_WIDTH;
  const height = options.height ?? LIVE_DETECTOR_HEIGHT;
  const angleRad = ((options.angleDeg ?? 0) * Math.PI) / 180;
  const cos = Math.cos(angleRad);
  const sin = Math.sin(angleRad);

  const cx = width * (options.centerXRatio ?? 0.5);
  const cy = height * (options.centerYRatio ?? 0.5);
  const halfW = width * (options.sheetWidthRatio ?? 0.64) * 0.5;
  const halfH = height * (options.sheetHeightRatio ?? 0.68) * 0.5;

  const [tr, tg, tb] = options.tableRgb ?? [38, 34, 32];
  const [pr, pg, pb] = options.paperRgb ?? [238, 232, 214];

  const rgba = new Uint8ClampedArray(width * height * 4);

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const dx = x - cx;
      const dy = y - cy;
      // Lokale papiercoördinaten (inverse rotatie)
      const lx = dx * cos + dy * sin;
      const ly = -dx * sin + dy * cos;

      const inside = Math.abs(lx) <= halfW && Math.abs(ly) <= halfH;
      let r = inside ? pr : tr;
      let g = inside ? pg : tg;
      let b = inside ? pb : tb;

      if (inside && options.addMusicStaves) {
        const u = (lx + halfW) / (2 * halfW);
        const v = (ly + halfH) / (2 * halfH);
        if (u > 0.1 && u < 0.9 && v > 0.14 && v < 0.88) {
          // 5-lijnige notenbalken + dunne maatstrepen en nootkoppen
          const staffPeriod = Math.floor((v - 0.14) / 0.14);
          const inStaff = ((v - 0.14) % 0.14) / 0.14;
          if (staffPeriod >= 0 && staffPeriod < 5 && inStaff < 0.42) {
            const linePos = (inStaff / 0.42) * 4;
            const nearestLine = Math.round(linePos);
            if (
              Math.abs(linePos - nearestLine) < 0.14 ||
              Math.abs(((u - 0.1) % 0.25) - 0.12) < 0.01
            ) {
              r = 45;
              g = 45;
              b = 45;
            }
          }
        }
      }

      if (inside && options.bookSeamXRatio !== undefined) {
        const u = (lx + halfW) / (2 * halfW);
        const distFromSeam = Math.abs(u - options.bookSeamXRatio);
        if (distFromSeam < 0.045) {
          const factor = 1 - 0.65 * Math.exp(-(distFromSeam * distFromSeam) / (2 * 0.015 * 0.015));
          r *= factor;
          g *= factor;
          b *= factor;
        }
      }

      if (options.unevenLighting) {
        // Sterke lichtval van links (1.05) naar rechts (0.48)
        const lightFactor = 1.05 - 0.57 * (x / (width - 1));
        r *= lightFactor;
        g *= lightFactor;
        b *= lightFactor;
      }

      const idx = (y * width + x) * 4;
      rgba[idx] = Math.max(0, Math.min(255, Math.round(r)));
      rgba[idx + 1] = Math.max(0, Math.min(255, Math.round(g)));
      rgba[idx + 2] = Math.max(0, Math.min(255, Math.round(b)));
      rgba[idx + 3] = 255;
    }
  }

  const localCorners: Array<[number, number]> = [
    [-halfW, -halfH],
    [halfW, -halfH],
    [halfW, halfH],
    [-halfW, halfH],
  ];

  const expectedQuad = localCorners.map(([lx, ly]) => ({
    x: (cx + lx * cos - ly * sin) / width,
    y: (cy + lx * sin + ly * cos) / height,
  })) as [Point2D, Point2D, Point2D, Point2D];

  return { rgba, width, height, expectedQuad };
}

function createUniformRgba(
  r: number,
  g: number,
  b: number,
  width = LIVE_DETECTOR_WIDTH,
  height = LIVE_DETECTOR_HEIGHT,
): Uint8ClampedArray {
  const rgba = new Uint8ClampedArray(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    const o = i * 4;
    rgba[o] = r;
    rgba[o + 1] = g;
    rgba[o + 2] = b;
    rgba[o + 3] = 255;
  }
  return rgba;
}

function createMockAudioContext(initialState: AudioContextState = 'suspended') {
  const createdOscillators: Array<{
    type: OscillatorType;
    frequencies: Array<{ value: number; time: number }>;
    startTimes: number[];
    stopTimes: number[];
  }> = [];

  const resume = vi.fn(async () => {
    ctx.state = 'running';
  });
  const close = vi.fn(async () => {
    ctx.state = 'closed';
  });

  const ctx: AudioContextLike & { state: AudioContextState } = {
    currentTime: 10,
    state: initialState,
    destination: { kind: 'destination' },
    createOscillator: () => {
      const record = {
        type: 'sine' as OscillatorType,
        frequencies: [] as Array<{ value: number; time: number }>,
        startTimes: [] as number[],
        stopTimes: [] as number[],
      };
      createdOscillators.push(record);
      return {
        get type() {
          return record.type;
        },
        set type(value: OscillatorType) {
          record.type = value;
        },
        frequency: {
          value: 440,
          setValueAtTime: (value: number, time: number) => {
            record.frequencies.push({ value, time });
          },
          exponentialRampToValueAtTime: vi.fn(),
        },
        connect: vi.fn(),
        start: (when = 0) => {
          record.startTimes.push(when);
        },
        stop: (when = 0) => {
          record.stopTimes.push(when);
        },
      };
    },
    createGain: () => ({
      gain: {
        value: 1,
        setValueAtTime: vi.fn(),
        exponentialRampToValueAtTime: vi.fn(),
      },
      connect: vi.fn(),
    }),
    resume,
    close,
  };

  return { ctx, createdOscillators, resume, close };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('captureEngine — BrowserCameraAdapter & CapacitorCameraXAdapter', () => {
  it('startPreview vraagt hoge resolutie op en takePhoto gebruikt ImageCapture op max sensorresolutie (>=12 MP)', async () => {
    const expectedBlob = new Blob([new Uint8Array([0xff, 0xd8, 0xff])], {
      type: 'image/jpeg',
    });

    const { track } = createMockMediaTrack({
      focusMode: ['continuous', 'manual'],
      focusDistance: { min: 0.1, max: 1.0, step: 0.05 },
      exposureMode: ['continuous', 'manual'],
      exposureCompensation: { min: -2, max: 2, step: 0.25 },
      whiteBalanceMode: ['continuous', 'manual'],
      colorTemperature: { min: 2800, max: 6500, step: 100 },
    });

    const getUserMedia = vi.fn(async () => createMockMediaStream([track]));
    const takePhotoMock = vi.fn(async () => expectedBlob);
    const getPhotoCapabilitiesMock = vi.fn(
      async () =>
        ({
          imageWidth: { min: 640, max: 4032, step: 2 },
          imageHeight: { min: 480, max: 3024, step: 2 },
        }) as PhotoCapabilities,
    );

    class MockImageCapture {
      getPhotoCapabilities = getPhotoCapabilitiesMock;
      takePhoto = takePhotoMock;
    }

    vi.stubGlobal('ImageCapture', MockImageCapture);

    const adapter = new BrowserCameraAdapter({
      mediaDevices: { getUserMedia },
    });
    const { videoEl, play } = createMockVideoElement();

    const caps = await adapter.startPreview(videoEl, 'environment');

    expect(getUserMedia).toHaveBeenCalledWith({
      audio: false,
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 4096 },
        height: { ideal: 3072 },
      },
    });
    expect(play).toHaveBeenCalledTimes(1);
    expect(caps.supportsFocusManual).toBe(true);
    expect(caps.supportsExposureManual).toBe(true);
    expect(caps.supportsWhiteBalanceManual).toBe(true);
    expect(caps.maxPhotoWidth).toBe(4032);
    expect(caps.maxPhotoHeight).toBe(3024);
    expect(4032 * 3024).toBeGreaterThanOrEqual(12_000_000);
    expect(caps.focusDistanceRange).toEqual({ min: 0.1, max: 1.0, step: 0.05 });
    expect(caps.exposureCompRange).toEqual({ min: -2, max: 2, step: 0.25 });

    const photo = await adapter.takePhoto();
    expect(photo).toBe(expectedBlob);
    expect(takePhotoMock).toHaveBeenCalledWith({
      imageWidth: 4032,
      imageHeight: 3024,
    });
  });

  it('herprobeert takePhoto() zonder PhotoSettings als Android-driver expliciete resolutie weigert, maar valt nooit stil terug op canvas als ImageCapture bestaat', async () => {
    const fallbackICBlob = new Blob([new Uint8Array([1, 2, 3, 4])], {
      type: 'image/jpeg',
    });
    const { track } = createMockMediaTrack({});
    const getUserMedia = vi.fn(async () => createMockMediaStream([track]));

    const takePhotoMock = vi
      .fn()
      .mockRejectedValueOnce(new Error('Driver rejected explicit dimensions'))
      .mockResolvedValueOnce(fallbackICBlob);

    const createCanvas = vi.fn();

    const adapter = new BrowserCameraAdapter({
      mediaDevices: { getUserMedia },
      createImageCapture: () => ({
        getPhotoCapabilities: async () =>
          ({
            imageWidth: { min: 640, max: 4000, step: 2 },
            imageHeight: { min: 480, max: 3000, step: 2 },
          }) as PhotoCapabilities,
        takePhoto: takePhotoMock,
      }),
      createCanvas,
    });

    const { videoEl } = createMockVideoElement();
    await adapter.startPreview(videoEl);

    const photo = await adapter.takePhoto();
    expect(photo).toBe(fallbackICBlob);
    expect(takePhotoMock).toHaveBeenCalledTimes(2);
    expect(createCanvas).not.toHaveBeenCalled();

    // Als ook argloze ImageCapture.takePhoto() faalt, moet takePhoto() rejecten (geen canvas-fallback)
    takePhotoMock.mockRejectedValue(new Error('Hardware busy'));
    await expect(adapter.takePhoto()).rejects.toThrow('Hardware busy');
    expect(createCanvas).not.toHaveBeenCalled();
  });

  it('gooit hardware-/permissie-fouten zoals NotReadableError direct door zonder fallback takePhoto() aan te roepen', async () => {
    const fallbackICBlob = new Blob([new Uint8Array([5, 6, 7, 8])], {
      type: 'image/jpeg',
    });
    const { track } = createMockMediaTrack({});
    const getUserMedia = vi.fn(async () => createMockMediaStream([track]));

    const takePhotoMock = vi
      .fn()
      .mockRejectedValueOnce(new DOMException('Sensor busy', 'NotReadableError'))
      .mockResolvedValueOnce(fallbackICBlob);

    const adapter = new BrowserCameraAdapter({
      mediaDevices: { getUserMedia },
      createImageCapture: () => ({
        getPhotoCapabilities: async () =>
          ({
            imageWidth: { min: 640, max: 4000, step: 2 },
            imageHeight: { min: 480, max: 3000, step: 2 },
          }) as PhotoCapabilities,
        takePhoto: takePhotoMock,
      }),
    });

    const { videoEl } = createMockVideoElement();
    await adapter.startPreview(videoEl);

    const err = await adapter.takePhoto().catch((reason: unknown) => reason);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).name).toBe('NotReadableError');
    expect((err as Error).message).toBe('Sensor busy');
    expect(takePhotoMock).toHaveBeenCalledTimes(1);
    expect(takePhotoMock).toHaveBeenCalledWith({
      imageWidth: 4000,
      imageHeight: 3000,
    });

    // OverconstrainedError blijft wél eenmaal herproberen zonder PhotoSettings
    takePhotoMock.mockReset();
    takePhotoMock
      .mockRejectedValueOnce(
        new DOMException('Max dimensions unsupported', 'OverconstrainedError'),
      )
      .mockResolvedValueOnce(fallbackICBlob);

    const retryPhoto = await adapter.takePhoto();
    expect(retryPhoto).toBe(fallbackICBlob);
    expect(takePhotoMock).toHaveBeenCalledTimes(2);
    expect(takePhotoMock.mock.calls[1]).toEqual([]);
  });

  it('gebruikt canvas-fallback uitsluitend wanneer ImageCapture ontbreekt (happy-dom standaard)', async () => {
    expect((globalThis as { ImageCapture?: unknown }).ImageCapture).toBeUndefined();

    const { track } = createMockMediaTrack({});
    const getUserMedia = vi.fn(async () => createMockMediaStream([track]));

    const drawImage = vi.fn();
    const canvasBlob = new Blob([new Uint8Array([9, 8, 7])], {
      type: 'image/jpeg',
    });

    const mockCanvas = {
      width: 0,
      height: 0,
      getContext: vi.fn(() => ({ drawImage })),
      toBlob: vi.fn((cb: BlobCallback) => cb(canvasBlob)),
    } as unknown as HTMLCanvasElement;

    const adapter = new BrowserCameraAdapter({
      mediaDevices: { getUserMedia },
      createCanvas: () => mockCanvas,
    });

    const { videoEl } = createMockVideoElement({
      videoWidth: 1920,
      videoHeight: 1080,
    });
    await adapter.startPreview(videoEl);

    const result = await adapter.takePhoto();
    expect(result).toBe(canvasBlob);
    expect(mockCanvas.width).toBe(1920);
    expect(mockCanvas.height).toBe(1080);
    expect(drawImage).toHaveBeenCalledWith(videoEl, 0, 0, 1920, 1080);

    let deferredToBlobCb!: BlobCallback;
    (mockCanvas.toBlob as ReturnType<typeof vi.fn>).mockImplementationOnce(
      (cb: BlobCallback) => {
        deferredToBlobCb = cb;
      },
    );
    const pendingCanvasPhoto = adapter.takePhoto();
    await adapter.stopPreview();
    deferredToBlobCb(canvasBlob);
    await expect(pendingCanvasPhoto).rejects.toThrow(/niet actief/i);
  });

  it('applyLocks filtert op capabilities, clampt waarden en valt terug per groep bij gedeeltelijke hardware-ondersteuning', async () => {
    const { track, applyConstraints } = createMockMediaTrack({
      focusMode: ['continuous', 'manual'],
      focusDistance: { min: 0.2, max: 5.0, step: 0.1 },
      // exposureMode ontbreekt volledig; whiteBalanceMode heeft geen 'manual'
      whiteBalanceMode: ['continuous'],
    });

    const adapter = new BrowserCameraAdapter({
      mediaDevices: {
        getUserMedia: async () => createMockMediaStream([track]),
      },
    });
    const { videoEl } = createMockVideoElement();
    await adapter.startPreview(videoEl);

    const lockSettings: CameraLockSettings = {
      focusMode: 'manual',
      focusDistance: 25,
      exposureMode: 'manual',
      exposureCompensation: 1.5,
      whiteBalanceMode: 'manual',
      colorTemperature: 5200,
    };

    await adapter.applyLocks(lockSettings);

    expect(applyConstraints).toHaveBeenCalledTimes(1);
    expect(applyConstraints).toHaveBeenCalledWith({
      advanced: [{ focusMode: 'manual', focusDistance: 5.0 }],
    });

    // Volledig ondersteunde camera: controleer clamping voor focusDistance, exposureCompensation en colorTemperature
    const fullTrack = createMockMediaTrack({
      focusMode: ['continuous', 'manual'],
      focusDistance: { min: 0.1, max: 2.0, step: 0.05 },
      exposureMode: ['continuous', 'manual'],
      exposureCompensation: { min: -2, max: 2, step: 0.25 },
      whiteBalanceMode: ['continuous', 'manual'],
      colorTemperature: { min: 2800, max: 6500, step: 100 },
    });
    const fullAdapter = new BrowserCameraAdapter({
      mediaDevices: {
        getUserMedia: async () => createMockMediaStream([fullTrack.track]),
      },
    });
    await fullAdapter.startPreview(createMockVideoElement().videoEl);
    await fullAdapter.applyLocks({
      focusMode: 'manual',
      focusDistance: -1,
      exposureMode: 'manual',
      exposureCompensation: 5,
      whiteBalanceMode: 'manual',
      colorTemperature: 9000,
    });
    expect(fullTrack.applyConstraints).toHaveBeenCalledWith({
      advanced: [
        {
          focusMode: 'manual',
          focusDistance: 0.1,
          exposureMode: 'manual',
          exposureCompensation: 2,
          whiteBalanceMode: 'manual',
          colorTemperature: 6500,
        },
      ],
    });

    // Gedeeltelijke ondersteuning: gecombineerde call faalt, individuele focus slaagt zonder exception
    const partialTrack = createMockMediaTrack(
      {
        focusMode: ['continuous', 'manual'],
        exposureMode: ['continuous', 'manual'],
        whiteBalanceMode: ['continuous', 'manual'],
      },
      {
        applyConstraintsImpl: async (constraints) => {
          const adv = (constraints?.advanced?.[0] ?? {}) as Record<
            string,
            unknown
          >;
          if ('focusMode' in adv && 'exposureMode' in adv) {
            throw new Error('Combined constraint rejected by HAL');
          }
          if ('whiteBalanceMode' in adv) {
            throw new Error('WB rejected by HAL');
          }
        },
      },
    );

    const partialAdapter = new BrowserCameraAdapter({
      mediaDevices: {
        getUserMedia: async () => createMockMediaStream([partialTrack.track]),
      },
    });
    await partialAdapter.startPreview(createMockVideoElement().videoEl);

    await expect(
      partialAdapter.applyLocks({
        focusMode: 'manual',
        exposureMode: 'manual',
        whiteBalanceMode: 'manual',
      }),
    ).resolves.toBeUndefined();

    expect(partialTrack.applyConstraints).toHaveBeenCalledTimes(4);

    // Lege capabilities -> applyConstraints wordt niet aangeroepen
    const emptyTrack = createMockMediaTrack({});
    const emptyAdapter = new BrowserCameraAdapter({
      mediaDevices: {
        getUserMedia: async () => createMockMediaStream([emptyTrack.track]),
      },
    });
    await emptyAdapter.startPreview(createMockVideoElement().videoEl);
    await emptyAdapter.applyLocks(lockSettings);
    expect(emptyTrack.applyConstraints).not.toHaveBeenCalled();
  });

  it('stopPreview stopt tracks idempotent en startPreview ruimt tracks op als play() faalt', async () => {
    const { track, stop } = createMockMediaTrack({});
    const adapter = new BrowserCameraAdapter({
      mediaDevices: {
        getUserMedia: async () => createMockMediaStream([track]),
      },
    });

    const { videoEl, pause } = createMockVideoElement();
    await adapter.startPreview(videoEl);
    await adapter.stopPreview();
    await adapter.stopPreview();

    expect(stop).toHaveBeenCalledTimes(1);
    expect(pause).toHaveBeenCalledTimes(1);
    expect(videoEl.srcObject).toBeNull();

    const failTrack = createMockMediaTrack({});
    const failAdapter = new BrowserCameraAdapter({
      mediaDevices: {
        getUserMedia: async () => createMockMediaStream([failTrack.track]),
      },
    });
    const failingVideo = createMockVideoElement({
      playImpl: async () => {
        throw new Error('Autoplay blocked');
      },
    });

    await expect(
      failAdapter.startPreview(failingVideo.videoEl),
    ).rejects.toThrow('Autoplay blocked');
    expect(failTrack.stop).toHaveBeenCalledTimes(1);
    expect(failingVideo.videoEl.srcObject).toBeNull();
  });

  it('stopt achtergebleven tracks bij gelijktijdige startPreview()-aanroepen en bij stopPreview() tijdens getUserMedia()', async () => {
    const t1 = createMockMediaTrack({});
    const t2 = createMockMediaTrack({});
    const t3 = createMockMediaTrack({});

    let resolveGUM1!: (stream: MediaStream) => void;
    let resolveGUM2!: (stream: MediaStream) => void;
    let resolveGUM3!: (stream: MediaStream) => void;

    const getUserMedia = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<MediaStream>((resolve) => {
            resolveGUM1 = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<MediaStream>((resolve) => {
            resolveGUM2 = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise<MediaStream>((resolve) => {
            resolveGUM3 = resolve;
          }),
      );

    const adapter = new BrowserCameraAdapter({
      mediaDevices: { getUserMedia },
    });

    const v1 = createMockVideoElement();
    const v2 = createMockVideoElement();

    const p1 = adapter.startPreview(v1.videoEl);
    const p2 = adapter.startPreview(v2.videoEl);

    resolveGUM1(createMockMediaStream([t1.track]));
    resolveGUM2(createMockMediaStream([t2.track]));

    await expect(p1).resolves.toBeDefined();
    await expect(p2).resolves.toBeDefined();

    // Verouderde stream 1 moet direct zijn gestopt zonder v1.srcObject te zetten
    expect(t1.stop).toHaveBeenCalledTimes(1);
    expect(v1.videoEl.srcObject).toBeNull();
    expect(t2.stop).not.toHaveBeenCalled();

    await adapter.stopPreview();
    expect(t2.stop).toHaveBeenCalledTimes(1);

    // stopPreview() terwijl getUserMedia() nog loopt moet late stream direct opruimen
    const v3 = createMockVideoElement();
    const p3 = adapter.startPreview(v3.videoEl);
    await adapter.stopPreview();
    resolveGUM3(createMockMediaStream([t3.track]));

    await expect(p3).resolves.toBeDefined();
    expect(t3.stop).toHaveBeenCalledTimes(1);
    expect(v3.videoEl.srcObject).toBeNull();
    await expect(adapter.takePhoto()).rejects.toThrow(/niet actief/i);
  });

  it('wijst takePhoto() netjes af zonder photoCapabilities te muteren als stopPreview() tijdens getPhotoCapabilities() wordt aangeroepen', async () => {
    const { track } = createMockMediaTrack({});
    let resolveCaps!: (caps: PhotoCapabilities) => void;
    const takePhotoMock = vi.fn(async () => new Blob([new Uint8Array([1])]));
    const getPhotoCapabilities = vi
      .fn<() => Promise<PhotoCapabilities>>()
      .mockRejectedValueOnce(new Error('Capabilities tijdelijk niet gereed'))
      .mockImplementationOnce(
        () =>
          new Promise<PhotoCapabilities>((resolve) => {
            resolveCaps = resolve;
          }),
      );

    const adapter = new BrowserCameraAdapter({
      mediaDevices: {
        getUserMedia: async () => createMockMediaStream([track]),
      },
      createImageCapture: () => ({
        getPhotoCapabilities,
        takePhoto: takePhotoMock,
      }),
    });

    const { videoEl } = createMockVideoElement();
    await adapter.startPreview(videoEl);

    const photoPromise = adapter.takePhoto();
    expect(getPhotoCapabilities).toHaveBeenCalledTimes(2);

    await adapter.stopPreview();
    resolveCaps({
      imageWidth: { min: 640, max: 4000, step: 2 },
      imageHeight: { min: 480, max: 3000, step: 2 },
    } as PhotoCapabilities);

    const err = await photoPromise.catch((reason: unknown) => reason);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(TypeError);
    expect((err as Error).message).toMatch(/niet actief/i);
    expect(takePhotoMock).not.toHaveBeenCalled();
    expect(
      (adapter as unknown as { photoCapabilities: PhotoCapabilities | null })
        .photoCapabilities,
    ).toBeNull();
  });

  it('roept geen fallback takePhoto() aan en gooit geen TypeError als stopPreview() loopt terwijl takePhoto(photoSettings) rejectt', async () => {
    const { track } = createMockMediaTrack({});
    let rejectPendingTakePhoto!: (reason?: unknown) => void;

    const takePhotoMock = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<Blob>((_resolve, reject) => {
            rejectPendingTakePhoto = reject;
          }),
      )
      .mockResolvedValue(new Blob([new Uint8Array([9])]));

    const adapter = new BrowserCameraAdapter({
      mediaDevices: {
        getUserMedia: async () => createMockMediaStream([track]),
      },
      createImageCapture: () => ({
        getPhotoCapabilities: async () =>
          ({
            imageWidth: { min: 640, max: 4000, step: 2 },
            imageHeight: { min: 480, max: 3000, step: 2 },
          }) as PhotoCapabilities,
        takePhoto: takePhotoMock,
      }),
    });

    const { videoEl } = createMockVideoElement();
    await adapter.startPreview(videoEl);

    const photoPromise = adapter.takePhoto();
    await Promise.resolve();
    expect(takePhotoMock).toHaveBeenCalledTimes(1);
    expect(takePhotoMock).toHaveBeenCalledWith({
      imageWidth: 4000,
      imageHeight: 3000,
    });

    await adapter.stopPreview();
    rejectPendingTakePhoto(new DOMException('Track ended', 'InvalidStateError'));

    const err = await photoPromise.catch((reason: unknown) => reason);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(TypeError);
    expect((err as Error).message).toMatch(/niet actief/i);
    expect(takePhotoMock).toHaveBeenCalledTimes(1);
  });

  it('laat een verouderde takePhoto() afbreken en raakt sessie-2 ImageCapture niet aan als startPreview() tijdens getPhotoCapabilities() wordt aangeroepen', async () => {
    const t1 = createMockMediaTrack({});
    const t2 = createMockMediaTrack({});
    const session2Blob = new Blob([new Uint8Array([2, 2, 2])], {
      type: 'image/jpeg',
    });

    let resolveCaps1!: (caps: PhotoCapabilities) => void;
    const getPhotoCapabilities1 = vi
      .fn<() => Promise<PhotoCapabilities>>()
      .mockRejectedValueOnce(new Error('Sessie 1 capabilities nog niet gereed'))
      .mockImplementationOnce(
        () =>
          new Promise<PhotoCapabilities>((resolve) => {
            resolveCaps1 = resolve;
          }),
      );
    const takePhoto1 = vi.fn(async () => new Blob([new Uint8Array([1])]));

    const getPhotoCapabilities2 = vi.fn(
      async () =>
        ({
          imageWidth: { min: 640, max: 4032, step: 2 },
          imageHeight: { min: 480, max: 3024, step: 2 },
        }) as PhotoCapabilities,
    );
    const takePhoto2 = vi.fn(async () => session2Blob);

    const getUserMedia = vi
      .fn()
      .mockResolvedValueOnce(createMockMediaStream([t1.track]))
      .mockResolvedValueOnce(createMockMediaStream([t2.track]));

    const createImageCapture = vi
      .fn()
      .mockImplementationOnce(() => ({
        getPhotoCapabilities: getPhotoCapabilities1,
        takePhoto: takePhoto1,
      }))
      .mockImplementationOnce(() => ({
        getPhotoCapabilities: getPhotoCapabilities2,
        takePhoto: takePhoto2,
      }));

    const adapter = new BrowserCameraAdapter({
      mediaDevices: { getUserMedia },
      createImageCapture,
    });

    const v1 = createMockVideoElement();
    const v2 = createMockVideoElement();

    await adapter.startPreview(v1.videoEl, 'environment');
    const stalePhotoPromise = adapter.takePhoto();
    expect(getPhotoCapabilities1).toHaveBeenCalledTimes(2);

    await adapter.startPreview(v2.videoEl, 'user');
    expect(t1.stop).toHaveBeenCalledTimes(1);

    resolveCaps1({
      imageWidth: { min: 640, max: 4000, step: 2 },
      imageHeight: { min: 480, max: 3000, step: 2 },
    } as PhotoCapabilities);

    const err = await stalePhotoPromise.catch((reason: unknown) => reason);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(TypeError);
    expect((err as Error).message).toMatch(/niet actief/i);
    expect(takePhoto1).not.toHaveBeenCalled();
    expect(takePhoto2).not.toHaveBeenCalled();

    // Sessie 2 moet daarna zelfstandig normaal kunnen fotograferen
    const freshBlob = await adapter.takePhoto();
    expect(freshBlob).toBe(session2Blob);
    expect(takePhoto2).toHaveBeenCalledTimes(1);
    expect(takePhoto2).toHaveBeenCalledWith({
      imageWidth: 4032,
      imageHeight: 3024,
    });
  });

  it('wijst takePhoto() af zonder canvas-fallback terwijl startPreview() nog wacht op imageCapture.getPhotoCapabilities()', async () => {
    const expectedBlob = new Blob([new Uint8Array([5, 6, 7])], {
      type: 'image/jpeg',
    });
    const { track } = createMockMediaTrack({});
    let resolveCaps!: (caps: PhotoCapabilities) => void;

    const getPhotoCapabilities = vi.fn(
      () =>
        new Promise<PhotoCapabilities>((resolve) => {
          resolveCaps = resolve;
        }),
    );
    const takePhotoMock = vi.fn(async () => expectedBlob);
    const createCanvas = vi.fn();

    const adapter = new BrowserCameraAdapter({
      mediaDevices: {
        getUserMedia: async () => createMockMediaStream([track]),
      },
      createImageCapture: () => ({
        getPhotoCapabilities,
        takePhoto: takePhotoMock,
      }),
      createCanvas,
    });

    const { videoEl } = createMockVideoElement();
    const startPromise = adapter.startPreview(videoEl, 'environment');

    for (let i = 0; i < 10 && getPhotoCapabilities.mock.calls.length === 0; i += 1) {
      await Promise.resolve();
    }
    expect(getPhotoCapabilities).toHaveBeenCalledTimes(1);

    await expect(adapter.takePhoto()).rejects.toThrow(/niet actief/i);
    expect(createCanvas).not.toHaveBeenCalled();
    expect(takePhotoMock).not.toHaveBeenCalled();

    resolveCaps({
      imageWidth: { min: 640, max: 4000, step: 2 },
      imageHeight: { min: 480, max: 3000, step: 2 },
    } as PhotoCapabilities);

    const caps = await startPromise;
    expect(caps.maxPhotoWidth).toBe(4000);

    const photo = await adapter.takePhoto();
    expect(photo).toBe(expectedBlob);
    expect(takePhotoMock).toHaveBeenCalledTimes(1);
    expect(createCanvas).not.toHaveBeenCalled();
  });

  it('lekte geen sessie-1 constraints naar sessie-2 track wanneer startPreview() wisselt tijdens een rejectende applyLocks()', async () => {
    let rejectCombinedT1!: (reason?: unknown) => void;
    const t1 = createMockMediaTrack(
      {
        focusMode: ['continuous', 'manual'],
        exposureMode: ['continuous', 'manual'],
        whiteBalanceMode: ['continuous', 'manual'],
      },
      {
        applyConstraintsImpl: () =>
          new Promise<void>((_resolve, reject) => {
            rejectCombinedT1 = reject;
          }),
      },
    );
    const t2 = createMockMediaTrack({
      focusMode: ['continuous'],
      exposureMode: ['continuous'],
      whiteBalanceMode: ['continuous'],
    });

    const getUserMedia = vi
      .fn()
      .mockResolvedValueOnce(createMockMediaStream([t1.track]))
      .mockResolvedValueOnce(createMockMediaStream([t2.track]));

    const adapter = new BrowserCameraAdapter({
      mediaDevices: { getUserMedia },
    });

    const v1 = createMockVideoElement();
    const v2 = createMockVideoElement();

    await adapter.startPreview(v1.videoEl, 'environment');

    const locksPromise = adapter.applyLocks({
      focusMode: 'manual',
      exposureMode: 'manual',
      whiteBalanceMode: 'manual',
    });
    expect(t1.applyConstraints).toHaveBeenCalledTimes(1);

    await adapter.startPreview(v2.videoEl, 'user');
    expect(t1.stop).toHaveBeenCalledTimes(1);

    rejectCombinedT1(new DOMException('Track stopped', 'InvalidStateError'));
    await expect(locksPromise).resolves.toBeUndefined();

    expect(t1.applyConstraints).toHaveBeenCalledTimes(1);
    expect(t2.applyConstraints).not.toHaveBeenCalled();
  });

  it('CapacitorCameraXAdapter delegeert naar CameraXPlugin zonder Base64 en geeft duidelijke fout zonder native plugin', async () => {
    const sampleBlob = new Blob([new Uint8Array([10, 20, 30])], {
      type: 'image/jpeg',
    });

    const mockPlugin: CameraXPlugin = {
      startPreview: vi.fn(async () => ({
        supportsFocusManual: true,
        supportsExposureManual: true,
        supportsWhiteBalanceManual: false,
        maxPhotoWidth: 4000,
        maxPhotoHeight: 3000,
      })),
      stopPreview: vi.fn(async () => undefined),
      takePhoto: vi
        .fn()
        .mockResolvedValueOnce({ blob: sampleBlob })
        .mockResolvedValueOnce({
          bytes: new Uint8Array([1, 2, 3, 4]),
          mimeType: 'image/png',
        })
        .mockResolvedValueOnce({ webPath: 'https://localhost/_capacitor_file_/shot.jpg' })
        .mockResolvedValueOnce({ webPath: 'data:image/jpeg;base64,AAAA' }),
      applyLocks: vi.fn(async () => undefined),
    };

    const fetchMock = vi.fn(
      async () =>
        ({
          ok: true,
          status: 200,
          blob: async () => sampleBlob,
        }) as unknown as Response,
    );
    vi.stubGlobal('fetch', fetchMock);

    const adapter = createCameraAdapter(true, mockPlugin);
    expect(adapter).toBeInstanceOf(CapacitorCameraXAdapter);
    expect(adapter.kind).toBe('capacitor-camerax');

    const { videoEl } = createMockVideoElement();
    const caps = await adapter.startPreview(videoEl, 'environment');
    expect(caps.maxPhotoWidth).toBe(4000);

    await adapter.applyLocks({
      focusMode: 'manual',
      exposureMode: 'continuous',
      whiteBalanceMode: 'continuous',
    });

    const b1 = await adapter.takePhoto();
    expect(b1).toBe(sampleBlob);

    const b2 = await adapter.takePhoto();
    expect(b2.type).toBe('image/png');
    expect(b2.size).toBe(4);

    const b3 = await adapter.takePhoto();
    expect(b3).toBe(sampleBlob);
    expect(fetchMock).toHaveBeenCalledWith(
      'https://localhost/_capacitor_file_/shot.jpg',
    );

    await expect(adapter.takePhoto()).rejects.toThrow(/Base64\/data-URL/i);

    await adapter.stopPreview();
    expect(mockPlugin.stopPreview).toHaveBeenCalledTimes(1);

    // Zonder native plugin moet BrowserCameraAdapter gekozen worden en directe CameraX-aanroep duidelijk falen
    expect(createCameraAdapter(false, mockPlugin)).toBeInstanceOf(
      BrowserCameraAdapter,
    );
    expect(createCameraAdapter(true)).toBeInstanceOf(BrowserCameraAdapter);

    const unconfigured = new CapacitorCameraXAdapter();
    await expect(
      unconfigured.startPreview(videoEl, 'environment'),
    ).rejects.toThrow(/CameraX-plugin/);

    // window.Capacitor.Plugins.CameraX bridge wanneer native platform actief is
    vi.stubGlobal('Capacitor', {
      isNativePlatform: () => true,
      isPluginAvailable: (name: string) => name === 'CameraX',
      Plugins: { CameraX: mockPlugin },
    });
    const bridged = createCameraAdapter(true);
    expect(bridged).toBeInstanceOf(CapacitorCameraXAdapter);
    await bridged.startPreview(videoEl, 'user');
    expect(mockPlugin.startPreview).toHaveBeenLastCalledWith({
      facingMode: 'user',
    });
  });
});

describe('wakeLock — ScreenWakeLockManager', () => {
  it('handelt ontbrekende navigator.wakeLock veilig af zonder fouten (happy-dom standaard)', async () => {
    expect((navigator as { wakeLock?: unknown }).wakeLock).toBeUndefined();

    const manager = new ScreenWakeLockManager();
    expect(manager.isSupported()).toBe(false);
    expect(manager.isActive()).toBe(false);
    await expect(manager.request()).resolves.toBe(false);
    expect(manager.isActive()).toBe(false);
    await expect(manager.release()).resolves.toBeUndefined();
  });

  it('vraagt WakeLock aan, herstelt automatisch bij visibilitychange en stopt herstel na release()', async () => {
    const sentinels: Array<{
      released: boolean;
      release: ReturnType<typeof vi.fn>;
      triggerOsRelease: () => void;
    }> = [];

    const requestMock = vi.fn(async () => {
      const listeners = new Set<EventListenerOrEventListenerObject>();
      const sentinel = {
        released: false,
        type: 'screen' as WakeLockType,
        release: vi.fn(async () => {
          sentinel.released = true;
        }),
        addEventListener: (
          _type: 'release',
          fn: EventListenerOrEventListenerObject,
        ) => {
          listeners.add(fn);
        },
        removeEventListener: (
          _type: 'release',
          fn: EventListenerOrEventListenerObject,
        ) => {
          listeners.delete(fn);
        },
        triggerOsRelease: () => {
          sentinel.released = true;
          for (const listener of listeners) {
            if (typeof listener === 'function') {
              listener(new Event('release'));
            }
          }
        },
      };
      sentinels.push(sentinel);
      return sentinel;
    });

    Object.defineProperty(navigator, 'wakeLock', {
      value: { request: requestMock },
      configurable: true,
    });
    Object.defineProperty(document, 'visibilityState', {
      value: 'visible',
      configurable: true,
    });

    const manager = new ScreenWakeLockManager();
    expect(manager.isSupported()).toBe(true);

    expect(await manager.request()).toBe(true);
    expect(manager.isActive()).toBe(true);
    expect(requestMock).toHaveBeenCalledTimes(1);
    expect(requestMock).toHaveBeenCalledWith('screen');

    // Tabblad gaat naar achtergrond en OS geeft sentinel vrij
    Object.defineProperty(document, 'visibilityState', {
      value: 'hidden',
      configurable: true,
    });
    sentinels[0].triggerOsRelease();
    expect(manager.isActive()).toBe(false);

    // Tabblad wordt weer zichtbaar -> automatische heraanvraag
    Object.defineProperty(document, 'visibilityState', {
      value: 'visible',
      configurable: true,
    });
    document.dispatchEvent(new Event('visibilitychange'));

    await Promise.resolve();
    await Promise.resolve();

    expect(requestMock).toHaveBeenCalledTimes(2);
    expect(manager.isActive()).toBe(true);

    // Expliciete release() voorkomt toekomstige heraanvragen
    await manager.release();
    expect(manager.isActive()).toBe(false);
    expect(sentinels[1].release).toHaveBeenCalledTimes(1);

    document.dispatchEvent(new Event('visibilitychange'));
    await Promise.resolve();
    expect(requestMock).toHaveBeenCalledTimes(2);
  });

  it('dedupliceert gelijktijdige request()-aanroepen en geeft sentinel vrij als release() tijdens pending request() wordt aangeroepen', async () => {
    let resolvePending!: (value: {
      released: boolean;
      release: () => Promise<void>;
    }) => void;
    const releaseSentinel = vi.fn(async () => undefined);

    const requestMock = vi.fn(
      () =>
        new Promise<{ released: boolean; release: () => Promise<void> }>(
          (resolve) => {
            resolvePending = resolve;
          },
        ),
    );

    const manager = new ScreenWakeLockManager({
      navigator: { wakeLock: { request: requestMock } },
      document: {
        visibilityState: 'visible',
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    const p1 = manager.request();
    const p2 = manager.request();
    expect(requestMock).toHaveBeenCalledTimes(1);

    await manager.release();
    resolvePending({ released: false, release: releaseSentinel });

    expect(await p1).toBe(false);
    expect(await p2).toBe(false);
    expect(releaseSentinel).toHaveBeenCalledTimes(1);
    expect(manager.isActive()).toBe(false);
  });

  it('staat nieuwe request() toe terwijl geannuleerde sentinel.release() nog loopt', async () => {
    let resolveReq1!: (value: {
      released: boolean;
      release: () => Promise<void>;
    }) => void;
    let resolveSentinelRelease1!: () => void;
    let resolveReq2!: (value: {
      released: boolean;
      release: () => Promise<void>;
    }) => void;

    const sentinel1Release = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSentinelRelease1 = resolve;
        }),
    );
    const sentinel1 = {
      released: false,
      release: sentinel1Release,
    };

    const sentinel2Release = vi.fn(async () => {
      sentinel2.released = true;
    });
    const sentinel2 = {
      released: false,
      release: sentinel2Release,
    };

    const requestMock = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ released: boolean; release: () => Promise<void> }>(
            (resolve) => {
              resolveReq1 = resolve;
            },
          ),
      )
      .mockImplementationOnce(
        () =>
          new Promise<{ released: boolean; release: () => Promise<void> }>(
            (resolve) => {
              resolveReq2 = resolve;
            },
          ),
      );

    const manager = new ScreenWakeLockManager({
      navigator: { wakeLock: { request: requestMock } },
      document: {
        visibilityState: 'visible',
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
      },
    });

    const p1 = manager.request();
    await manager.release();

    // Req1 resolves terwijl release() actief was; sentinel1.release() blijft nog open
    resolveReq1(sentinel1);
    await Promise.resolve();
    await Promise.resolve();

    // Nieuwe request() terwijl sentinel1.release() nog loopt moet nieuw slot verkrijgen
    const p2 = manager.request();
    expect(requestMock).toHaveBeenCalledTimes(2);

    resolveSentinelRelease1();
    resolveReq2(sentinel2);

    expect(await p1).toBe(false);
    expect(await p2).toBe(true);
    expect(sentinel1Release).toHaveBeenCalledTimes(1);
    expect(manager.isActive()).toBe(true);

    await manager.release();
    expect(sentinel2Release).toHaveBeenCalledTimes(1);
    expect(manager.isActive()).toBe(false);
  });
});

describe('liveDetector — detectQuadFromRgba160x220, AutoScanStateMachine & LiveDetector', () => {
  it('detecteert papierhoeken [TL, TR, BR, BL] bij recht, +22°/-28° scheef, met notenbalken en ongelijke belichting', () => {
    const cases: Array<{ name: string; opts: SyntheticSheetOptions; tol: number }> = [
      {
        name: 'recht vel',
        opts: { angleDeg: 0 },
        tol: 0.035,
      },
      {
        name: '+22° scheef vel met notenbalken',
        opts: { angleDeg: 22, addMusicStaves: true, sheetWidthRatio: 0.56, sheetHeightRatio: 0.62 },
        tol: 0.045,
      },
      {
        name: '-28° scheef vel met notenbalken en ongelijke belichting',
        opts: {
          angleDeg: -28,
          addMusicStaves: true,
          unevenLighting: true,
          sheetWidthRatio: 0.54,
          sheetHeightRatio: 0.6,
        },
        tol: 0.055,
      },
    ];

    for (const testCase of cases) {
      const { rgba, width, height, expectedQuad } = renderSyntheticSheetRgba(
        testCase.opts,
      );
      const res = detectQuadFromRgba160x220(rgba, width, height, 'PARTS');

      expect(res.quad, testCase.name).not.toBeNull();
      expect(res.confidence, testCase.name).toBeGreaterThanOrEqual(0.5);
      expect(res.seamXNormalized, testCase.name).toBeUndefined();

      const quad = res.quad!;
      for (let i = 0; i < 4; i += 1) {
        expect(
          Math.abs(quad[i].x - expectedQuad[i].x),
          `${testCase.name} corner ${i} x`,
        ).toBeLessThanOrEqual(testCase.tol);
        expect(
          Math.abs(quad[i].y - expectedQuad[i].y),
          `${testCase.name} corner ${i} y`,
        ).toBeLessThanOrEqual(testCase.tol);
      }
    }
  });

  it('detecteert in BOOK-modus de buitenhoeken en de middennaad in 0.45..0.55', () => {
    const leftShifted = renderSyntheticSheetRgba({
      sheetWidthRatio: 0.86,
      sheetHeightRatio: 0.54,
      addMusicStaves: true,
      bookSeamXRatio: 0.47,
    });
    const resLeft = detectQuadFromRgba160x220(
      leftShifted.rgba,
      leftShifted.width,
      leftShifted.height,
      'BOOK',
    );

    expect(resLeft.quad).not.toBeNull();
    expect(resLeft.seamXNormalized).toBeDefined();
    expect(resLeft.seamXNormalized!).toBeGreaterThanOrEqual(0.45);
    expect(resLeft.seamXNormalized!).toBeLessThanOrEqual(0.55);
    expect(resLeft.seamXNormalized!).toBeLessThan(0.5);

    const rightShifted = renderSyntheticSheetRgba({
      sheetWidthRatio: 0.86,
      sheetHeightRatio: 0.54,
      addMusicStaves: true,
      bookSeamXRatio: 0.535,
    });
    const resRight = detectQuadFromRgba160x220(
      rightShifted.rgba,
      rightShifted.width,
      rightShifted.height,
      'BOOK',
    );

    expect(resRight.quad).not.toBeNull();
    expect(resRight.seamXNormalized).toBeDefined();
    expect(resRight.seamXNormalized!).toBeGreaterThanOrEqual(0.45);
    expect(resRight.seamXNormalized!).toBeLessThanOrEqual(0.55);
    expect(resRight.seamXNormalized!).toBeGreaterThan(0.5);

    // Ook een 18° scheve BOOK-spread moet buitenhoeken én middennaad in 0.45..0.55 vinden
    const skewedBook = renderSyntheticSheetRgba({
      angleDeg: 18,
      sheetWidthRatio: 0.78,
      sheetHeightRatio: 0.5,
      addMusicStaves: true,
      bookSeamXRatio: 0.5,
    });
    const resSkewed = detectQuadFromRgba160x220(
      skewedBook.rgba,
      skewedBook.width,
      skewedBook.height,
      'BOOK',
    );
    expect(resSkewed.quad).not.toBeNull();
    expect(resSkewed.seamXNormalized).toBeGreaterThanOrEqual(0.45);
    expect(resSkewed.seamXNormalized).toBeLessThanOrEqual(0.55);
  });

  it('rapporteert spread-relatieve seamXNormalized nauwkeurig bij uit het midden geplaatste BOOK-spreads', () => {
    const offCenterLeft = renderSyntheticSheetRgba({
      centerXRatio: 0.38,
      sheetWidthRatio: 0.68,
      sheetHeightRatio: 0.5,
      addMusicStaves: true,
      bookSeamXRatio: 0.53,
    });
    const resLeftSpread = detectQuadFromRgba160x220(
      offCenterLeft.rgba,
      offCenterLeft.width,
      offCenterLeft.height,
      'BOOK',
    );
    expect(resLeftSpread.quad).not.toBeNull();
    expect(resLeftSpread.seamXNormalized).toBeDefined();
    expect(resLeftSpread.seamXNormalized!).toBeGreaterThan(0.51);
    expect(Math.abs(resLeftSpread.seamXNormalized! - 0.53)).toBeLessThanOrEqual(
      0.015,
    );

    const offCenterRight = renderSyntheticSheetRgba({
      centerXRatio: 0.6,
      sheetWidthRatio: 0.7,
      sheetHeightRatio: 0.5,
      addMusicStaves: true,
      bookSeamXRatio: 0.47,
    });
    const resRightSpread = detectQuadFromRgba160x220(
      offCenterRight.rgba,
      offCenterRight.width,
      offCenterRight.height,
      'BOOK',
    );
    expect(resRightSpread.quad).not.toBeNull();
    expect(resRightSpread.seamXNormalized).toBeDefined();
    expect(resRightSpread.seamXNormalized!).toBeLessThan(0.49);
    expect(
      Math.abs(resRightSpread.seamXNormalized! - 0.47),
    ).toBeLessThanOrEqual(0.015);
  });

  it('geeft quad: null terug bij uniforme tafel, uniform wit beeld, te klein object of ongeldige buffer', () => {
    const dark = createUniformRgba(25, 25, 25);
    expect(
      detectQuadFromRgba160x220(dark, LIVE_DETECTOR_WIDTH, LIVE_DETECTOR_HEIGHT, 'PARTS').quad,
    ).toBeNull();

    const white = createUniformRgba(245, 245, 245);
    expect(
      detectQuadFromRgba160x220(white, LIVE_DETECTOR_WIDTH, LIVE_DETECTOR_HEIGHT, 'PARTS').quad,
    ).toBeNull();

    const tinySpeck = renderSyntheticSheetRgba({
      sheetWidthRatio: 0.12,
      sheetHeightRatio: 0.12,
    });
    expect(
      detectQuadFromRgba160x220(
        tinySpeck.rgba,
        tinySpeck.width,
        tinySpeck.height,
        'PARTS',
      ).quad,
    ).toBeNull();

    expect(
      detectQuadFromRgba160x220(new Uint8ClampedArray(16), 160, 220, 'PARTS').quad,
    ).toBeNull();
  });

  it('AutoScanStateMachine doorloopt WAITING_FOR_PAGE -> STABILIZING -> CAPTURED_WAIT_FOR_CHANGE en blokkeert sluiter tot beeldverandering', () => {
    const sheetA = renderSyntheticSheetRgba({ angleDeg: 5, addMusicStaves: true });
    const sheetB = renderSyntheticSheetRgba({
      angleDeg: -14,
      centerXRatio: 0.52,
      sheetWidthRatio: 0.5,
      addMusicStaves: true,
    });
    const tableOnly = createUniformRgba(35, 32, 30);

    const fsm = new AutoScanStateMachine({
      enabled: true,
      stabilizationMs: 700,
      motionSensitivity: 0.5,
      changeThreshold: 0.12,
    });

    // Frame 1 op t=0 -> ziet stabiel vel -> STABILIZING
    const s0 = fsm.step(sheetA.rgba, sheetA.width, sheetA.height, 'PARTS', 0);
    expect(s0.state).toBe('STABILIZING');
    expect(s0.triggered).toBe(false);

    // t=699 -> nog niet genoeg gestabiliseerd
    const s699 = fsm.step(sheetA.rgba, sheetA.width, sheetA.height, 'PARTS', 699);
    expect(s699.state).toBe('STABILIZING');
    expect(s699.triggered).toBe(false);

    // t=700 -> triggert capture en vergrendelt sluiter
    const s700 = fsm.step(sheetA.rgba, sheetA.width, sheetA.height, 'PARTS', 700);
    expect(s700.state).toBe('CAPTURED_WAIT_FOR_CHANGE');
    expect(s700.triggered).toBe(true);

    // Zelfde vel gedurende langere tijd blijft geblokkeerd
    const sLocked1 = fsm.step(sheetA.rgba, sheetA.width, sheetA.height, 'PARTS', 2000);
    const sLocked2 = fsm.step(sheetA.rgba, sheetA.width, sheetA.height, 'PARTS', 5000);
    expect(sLocked1.state).toBe('CAPTURED_WAIT_FOR_CHANGE');
    expect(sLocked1.triggered).toBe(false);
    expect(sLocked2.state).toBe('CAPTURED_WAIT_FOR_CHANGE');
    expect(sLocked2.triggered).toBe(false);

    // Hand/vel weg (tafel) -> ontgrendelt naar WAITING_FOR_PAGE
    const sRemoved = fsm.step(
      tableOnly,
      LIVE_DETECTOR_WIDTH,
      LIVE_DETECTOR_HEIGHT,
      'PARTS',
      5150,
    );
    expect(sRemoved.state).toBe('WAITING_FOR_PAGE');
    expect(sRemoved.triggered).toBe(false);

    // Nieuw vel met aangepaste stabilisatietijd 300ms
    // Eerste frame (tafel -> vel B) bevat beweging door het neerleggen en blijft in WAITING_FOR_PAGE
    fsm.updateConfig({ stabilizationMs: 300 });
    const sPlaced = fsm.step(sheetB.rgba, sheetB.width, sheetB.height, 'PARTS', 5300);
    expect(sPlaced.state).toBe('WAITING_FOR_PAGE');
    expect(sPlaced.triggered).toBe(false);

    // Zodra vel B stil ligt -> STABILIZING en na 300ms trigger
    const sNew0 = fsm.step(sheetB.rgba, sheetB.width, sheetB.height, 'PARTS', 5450);
    expect(sNew0.state).toBe('STABILIZING');
    const sNew1 = fsm.step(sheetB.rgba, sheetB.width, sheetB.height, 'PARTS', 5600);
    expect(sNew1.state).toBe('STABILIZING');
    const sNew2 = fsm.step(sheetB.rgba, sheetB.width, sheetB.height, 'PARTS', 5750);
    expect(sNew2.state).toBe('CAPTURED_WAIT_FOR_CHANGE');
    expect(sNew2.triggered).toBe(true);
  });

  it('AutoScanStateMachine reset bij handbeweging tijdens STABILIZING en respecteert motionSensitivity & enabled', () => {
    const thumbSize = 40 * 55;
    const baseThumb = new Uint8Array(thumbSize).fill(180);
    const slightlyMovedThumb = new Uint8Array(thumbSize).fill(180);
    // Verander ~15% van pixels met +60 -> diff ~ 0.15 * 60 / 255 ≈ 0.0353
    for (let i = 0; i < Math.floor(thumbSize * 0.15); i += 1) {
      slightlyMovedThumb[i] = 240;
    }
    const diff = computeNormalizedFrameDiff(baseThumb, slightlyMovedThumb);
    expect(diff).toBeGreaterThan(0.03);
    expect(diff).toBeLessThan(0.05);

    const mockQuad = {
      quad: [
        { x: 0.1, y: 0.1 },
        { x: 0.9, y: 0.1 },
        { x: 0.9, y: 0.9 },
        { x: 0.1, y: 0.9 },
      ] as [Point2D, Point2D, Point2D, Point2D],
      confidence: 0.9,
    };

    // Hoge gevoeligheid (1.0 -> drempel 0.010): subtiele beweging reset stabilisatie
    const sensitiveFsm = new AutoScanStateMachine({
      enabled: true,
      stabilizationMs: 700,
      motionSensitivity: 1.0,
      changeThreshold: 0.12,
    });
    expect(sensitiveFsm.stepWithDetection(baseThumb, mockQuad, 0).state).toBe(
      'STABILIZING',
    );
    const afterMotion = sensitiveFsm.stepWithDetection(
      slightlyMovedThumb,
      mockQuad,
      500,
    );
    expect(afterMotion.state).toBe('WAITING_FOR_PAGE');
    expect(afterMotion.triggered).toBe(false);

    // Lage gevoeligheid (0.0 -> drempel 0.055): dezelfde subtiele ruis wordt getolereerd
    const tolerantFsm = new AutoScanStateMachine({
      enabled: true,
      stabilizationMs: 700,
      motionSensitivity: 0.0,
      changeThreshold: 0.12,
    });
    expect(tolerantFsm.stepWithDetection(baseThumb, mockQuad, 0).state).toBe(
      'STABILIZING',
    );
    expect(
      tolerantFsm.stepWithDetection(slightlyMovedThumb, mockQuad, 500).state,
    ).toBe('STABILIZING');

    // Uitgeschakeld (enabled: false) blijft altijd in WAITING_FOR_PAGE zonder trigger
    tolerantFsm.updateConfig({ enabled: false });
    const disabledRes = tolerantFsm.stepWithDetection(baseThumb, mockQuad, 2000);
    expect(disabledRes.state).toBe('WAITING_FOR_PAGE');
    expect(disabledRes.triggered).toBe(false);
  });

  it('LiveDetector pollt elke 150 ms, triggert capture na stabilisatie en crasht niet in happy-dom zonder 2D-canvas', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1000);

    const sheet = renderSyntheticSheetRgba({ angleDeg: 16, addMusicStaves: true });
    let currentFrame = sheet.rgba;

    const detector = new LiveDetector({
      readFrameRgba: () => currentFrame,
    });

    const { videoEl } = createMockVideoElement();
    const results: LiveDetectionResult[] = [];
    const triggers: LiveDetectionResult[] = [];

    const config: AutoScanConfig = {
      enabled: true,
      stabilizationMs: 450,
      motionSensitivity: 0.5,
      changeThreshold: 0.12,
    };

    detector.start(
      videoEl,
      'PARTS',
      config,
      (res) => results.push(res),
      (res) => triggers.push(res),
    );

    expect(detector.isRunning()).toBe(true);

    // 150ms -> eerste meting -> STABILIZING
    vi.advanceTimersByTime(LIVE_DETECTOR_INTERVAL_MS);
    expect(results).toHaveLength(1);
    expect(results[0].state).toBe('STABILIZING');
    expect(triggers).toHaveLength(0);

    // +450ms (3 ticks) -> 600ms bereikt -> trigger!
    vi.advanceTimersByTime(450);
    expect(results).toHaveLength(4);
    expect(triggers).toHaveLength(1);
    expect(detector.getState()).toBe('CAPTURED_WAIT_FOR_CHANGE');

    // Nog eens 450ms met hetzelfde frame -> geen tweede trigger
    vi.advanceTimersByTime(450);
    expect(triggers).toHaveLength(1);

    // Frame weghalen -> ontgrendelt
    currentFrame = createUniformRgba(30, 30, 30);
    vi.advanceTimersByTime(150);
    expect(detector.getState()).toBe('WAITING_FOR_PAGE');

    // Handmatige opname tijdens stabiel vel vergrendelt Auto-Scan via resetAfterCapture()
    currentFrame = sheet.rgba;
    vi.advanceTimersByTime(300);
    expect(detector.getState()).toBe('STABILIZING');
    detector.resetAfterCapture();
    expect(detector.getState()).toBe('CAPTURED_WAIT_FOR_CHANGE');

    detector.stop();
    expect(detector.isRunning()).toBe(false);

    // Ongemockte happy-dom canvas.getContext('2d') === null mag geen fout gooien
    const defaultDetector = new LiveDetector();
    defaultDetector.start(
      videoEl,
      'PARTS',
      config,
      () => undefined,
      () => undefined,
    );
    expect(() => vi.advanceTimersByTime(300)).not.toThrow();
    defaultDetector.stop();
  });

  it('LiveDetector overleeft een gooiende drawImage/getImageData of onvolledige 2D-canvascontext', () => {
    vi.useFakeTimers();
    vi.setSystemTime(2000);

    const sheet = renderSyntheticSheetRgba({ angleDeg: 8, addMusicStaves: true });
    let shouldThrow = true;

    const throwingCtx = {
      drawImage: vi.fn(() => {
        if (shouldThrow) {
          throw new DOMException('Video frame not ready', 'InvalidStateError');
        }
      }),
      getImageData: vi.fn(() => ({
        data: sheet.rgba,
        width: sheet.width,
        height: sheet.height,
      })),
    } as unknown as CanvasRenderingContext2D;

    const throwingDetector = new LiveDetector({
      createCanvas: () =>
        ({
          width: 0,
          height: 0,
          getContext: () => throwingCtx,
        }) as unknown as HTMLCanvasElement,
    });

    const { videoEl } = createMockVideoElement();
    const results: LiveDetectionResult[] = [];
    const config: AutoScanConfig = {
      enabled: true,
      stabilizationMs: 450,
      motionSensitivity: 0.5,
      changeThreshold: 0.12,
    };

    throwingDetector.start(
      videoEl,
      'PARTS',
      config,
      (res) => results.push(res),
      () => undefined,
    );

    expect(() => vi.advanceTimersByTime(150)).not.toThrow();
    expect(results).toHaveLength(0);

    // Zodra de video herstelt mag de interval-lus gewoon doorgaan
    shouldThrow = false;
    expect(() => vi.advanceTimersByTime(150)).not.toThrow();
    expect(results).toHaveLength(1);
    expect(results[0].quad).not.toBeNull();
    throwingDetector.stop();

    // Onvolledige context zonder getImageData mag geen uncaught error veroorzaken
    const partialDetector = new LiveDetector({
      createCanvas: () =>
        ({
          width: 0,
          height: 0,
          getContext: () => ({ drawImage: vi.fn() }),
        }) as unknown as HTMLCanvasElement,
    });
    partialDetector.start(
      videoEl,
      'PARTS',
      config,
      () => undefined,
      () => undefined,
    );
    expect(() => vi.advanceTimersByTime(300)).not.toThrow();
    partialDetector.stop();
  });
});

describe('pointerListener — HID toetsen & Web Audio bevestigingstonen', () => {
  it('vangt alle scan- en scheidingstoetsen af, roept preventDefault() aan en speelt de juiste Web Audio tonen', () => {
    const audioMock = createMockAudioContext('suspended');
    const createAudioContext = vi.fn(() => audioMock.ctx);

    const onScan = vi.fn();
    const onDivider = vi.fn();
    const onAction = vi.fn();

    const listener = createPointerListener({
      onScan,
      onDivider,
      onAction,
      createAudioContext,
    });

    // AudioContext mag pas lui worden aangemaakt bij de eerste geldige toetsaanslag
    expect(createAudioContext).not.toHaveBeenCalled();

    const scanKeys = ['PageDown', 'ArrowRight', ' ', 'Space', 'Spacebar', 'Enter'];
    for (const key of scanKeys) {
      const evt = new KeyboardEvent('keydown', {
        key,
        code:
          key === ' ' || key === 'Space' || key === 'Spacebar' ? 'Space' : key,
        cancelable: true,
      });
      window.dispatchEvent(evt);
      expect(evt.defaultPrevented, `scan key ${key}`).toBe(true);
    }

    expect(createAudioContext).toHaveBeenCalledTimes(1);
    expect(audioMock.resume).toHaveBeenCalledTimes(1);
    expect(onScan).toHaveBeenCalledTimes(scanKeys.length);
    expect(onDivider).not.toHaveBeenCalled();
    // 1 hoge toon per scan-actie
    expect(audioMock.createdOscillators).toHaveLength(scanKeys.length);
    for (const osc of audioMock.createdOscillators) {
      expect(osc.frequencies[0].value).toBeGreaterThanOrEqual(1000);
    }

    const dividerKeys = ['PageUp', 'ArrowLeft', 'b', 'B', '.'];
    for (const key of dividerKeys) {
      const evt = new KeyboardEvent('keydown', { key, cancelable: true });
      window.dispatchEvent(evt);
      expect(evt.defaultPrevented, `divider key ${key}`).toBe(true);
    }

    expect(onDivider).toHaveBeenCalledTimes(dividerKeys.length);
    expect(onAction).toHaveBeenCalledTimes(scanKeys.length + dividerKeys.length);

    // 2 lage tonen per scheidingstoets
    const dividerOscillators = audioMock.createdOscillators.slice(scanKeys.length);
    expect(dividerOscillators).toHaveLength(dividerKeys.length * 2);
    for (const osc of dividerOscillators) {
      expect(osc.frequencies[0].value).toBeLessThanOrEqual(400);
    }

    // soundEnabled: false en setEnabled(false)
    listener.setSoundEnabled(false);
    window.dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Enter', cancelable: true }),
    );
    expect(audioMock.createdOscillators).toHaveLength(
      scanKeys.length + dividerKeys.length * 2,
    );
    expect(onScan).toHaveBeenCalledTimes(scanKeys.length + 1);

    listener.setEnabled(false);
    const disabledEvt = new KeyboardEvent('keydown', {
      key: 'PageDown',
      cancelable: true,
    });
    window.dispatchEvent(disabledEvt);
    expect(disabledEvt.defaultPrevented).toBe(false);

    listener.destroy();
    listener.dispose(); // idempotent
    expect(listener.isDestroyed()).toBe(true);
    expect(audioMock.close).toHaveBeenCalledTimes(1);

    // Na destroy() worden toetsen niet meer afgevangen
    const afterDestroyEvt = new KeyboardEvent('keydown', {
      key: 'PageDown',
      cancelable: true,
    });
    window.dispatchEvent(afterDestroyEvt);
    expect(afterDestroyEvt.defaultPrevented).toBe(false);
    expect(onScan).toHaveBeenCalledTimes(scanKeys.length + 1);
  });

  it('negeert invoervelden (INPUT, TEXTAREA, SELECT, contentEditable en kinderen), modifier-shortcuts en repeat-events', () => {
    const onScan = vi.fn();
    const onDivider = vi.fn();

    const listener = new PointerListener({ onScan, onDivider });

    const input = document.createElement('input');
    const textarea = document.createElement('textarea');
    const select = document.createElement('select');
    const editableHost = document.createElement('div');
    editableHost.setAttribute('contenteditable', 'true');
    const editableChild = document.createElement('span');
    editableHost.appendChild(editableChild);

    document.body.append(input, textarea, select, editableHost);

    for (const el of [input, textarea, select, editableHost, editableChild]) {
      const evt = new KeyboardEvent('keydown', {
        key: 'Enter',
        bubbles: true,
        cancelable: true,
      });
      el.dispatchEvent(evt);
      expect(evt.defaultPrevented).toBe(false);
    }
    expect(onScan).not.toHaveBeenCalled();

    // Browser-shortcuts met Ctrl/Alt/Meta negeren
    for (const mod of [
      { ctrlKey: true },
      { altKey: true },
      { metaKey: true },
    ]) {
      const evt = new KeyboardEvent('keydown', {
        key: 'ArrowLeft',
        cancelable: true,
        ...mod,
      });
      window.dispatchEvent(evt);
      expect(evt.defaultPrevented).toBe(false);
    }
    expect(onDivider).not.toHaveBeenCalled();

    // Repeat voorkomt dubbele scan maar blokkeert wel standaardgedrag
    const repeatEvt = new KeyboardEvent('keydown', {
      key: ' ',
      code: 'Space',
      repeat: true,
      cancelable: true,
    });
    window.dispatchEvent(repeatEvt);
    expect(repeatEvt.defaultPrevented).toBe(true);
    expect(onScan).not.toHaveBeenCalled();

    // Niet-bewerkbare knop triggert wel en crasht niet als AudioContext ontbreekt in happy-dom
    const button = document.createElement('button');
    document.body.appendChild(button);
    const btnEvt = new KeyboardEvent('keydown', {
      key: 'PageDown',
      bubbles: true,
      cancelable: true,
    });
    button.dispatchEvent(btnEvt);
    expect(btnEvt.defaultPrevented).toBe(true);
    expect(onScan).toHaveBeenCalledTimes(1);

    listener.destroy();
    input.remove();
    textarea.remove();
    select.remove();
    editableHost.remove();
    button.remove();
  });

  it('behandelt contenteditable="false"-eiland binnen contenteditable="true" als niet-bewerkbaar', () => {
    const onScan = vi.fn();
    const onDivider = vi.fn();
    const listener = new PointerListener({
      onScan,
      onDivider,
      soundEnabled: false,
    });

    const outerEditable = document.createElement('div');
    outerEditable.setAttribute('contenteditable', 'true');

    const island = document.createElement('div');
    island.setAttribute('contenteditable', 'false');

    const innerButton = document.createElement('button');
    innerButton.textContent = 'Scan';
    const innerInput = document.createElement('input');

    const nestedEditable = document.createElement('div');
    nestedEditable.setAttribute('contenteditable', 'true');
    const nestedSpan = document.createElement('span');
    nestedEditable.appendChild(nestedSpan);

    island.append(innerButton, innerInput, nestedEditable);
    outerEditable.appendChild(island);
    document.body.appendChild(outerEditable);

    expect(isEditableEventTarget(innerButton)).toBe(false);
    expect(isEditableEventTarget(innerButton.firstChild)).toBe(false);
    expect(isEditableEventTarget(island)).toBe(false);
    expect(isEditableEventTarget(innerInput)).toBe(true);
    expect(isEditableEventTarget(nestedSpan)).toBe(true);

    const btnEvt = new KeyboardEvent('keydown', {
      key: 'PageDown',
      bubbles: true,
      cancelable: true,
    });
    innerButton.dispatchEvent(btnEvt);
    expect(btnEvt.defaultPrevented).toBe(true);
    expect(onScan).toHaveBeenCalledTimes(1);

    const inputEvt = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    innerInput.dispatchEvent(inputEvt);
    expect(inputEvt.defaultPrevented).toBe(false);

    const nestedSpanEvt = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    nestedSpan.dispatchEvent(nestedSpanEvt);
    expect(nestedSpanEvt.defaultPrevented).toBe(false);
    expect(onScan).toHaveBeenCalledTimes(1);

    listener.destroy();
    outerEditable.remove();
  });
});
