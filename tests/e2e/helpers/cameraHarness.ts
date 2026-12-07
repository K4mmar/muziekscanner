import type { Page } from '@playwright/test';
import type { SyntheticFrame } from './syntheticFixtures';

export interface HarnessConfig {
  photoWidth?: number;
  photoHeight?: number;
  previewWidth?: number;
  previewHeight?: number;
  supportsManualLocks?: boolean;
  supportsWakeLock?: boolean;
  supportsImageCapture?: boolean;
  permissionDenied?: boolean;
}

export interface CameraStats {
  getUserMediaCalls: number;
  takePhotoCalls: Array<{ timestamp: number; photoSettings?: unknown }>;
  appliedConstraints: unknown[];
}

export interface AudioToneRecord {
  frequencyHz: number;
  durationMs?: number;
  type: string;
  timestamp: number;
}

export interface WakeLockStats {
  requestCount: number;
  releaseCount: number;
  isCurrentlyHeld: boolean;
}

export interface ObjectUrlStats {
  createdCount: number;
  revokedCount: number;
  activeCount: number;
  activeUrls: string[];
}

export class CameraHarnessController {
  constructor(private readonly page: Page) {}

  static async install(
    page: Page,
    config: HarnessConfig = {},
  ): Promise<CameraHarnessController> {
    await page.addInitScript((cfg: HarnessConfig) => {
      const photoWidth = cfg.photoWidth ?? 4000;
      const photoHeight = cfg.photoHeight ?? 3000;
      const previewWidth = cfg.previewWidth ?? 720;
      const previewHeight = cfg.previewHeight ?? 960;
      const supportsManualLocks = cfg.supportsManualLocks ?? true;
      const supportsWakeLock = cfg.supportsWakeLock ?? true;
      const supportsImageCapture = cfg.supportsImageCapture ?? true;
      const permissionDenied = cfg.permissionDenied ?? false;

      interface InternalSentinel {
        released: boolean;
        type: 'screen';
        onrelease: ((ev: Event) => void) | null;
        _listeners: Set<EventListenerOrEventListenerObject>;
        addEventListener: (
          type: string,
          listener: EventListenerOrEventListenerObject | null,
        ) => void;
        removeEventListener: (
          type: string,
          listener: EventListenerOrEventListenerObject | null,
        ) => void;
        dispatchEvent: (ev: Event) => boolean;
        release: () => Promise<void>;
      }

      const state = {
        config: {
          photoWidth,
          photoHeight,
          previewWidth,
          previewHeight,
          supportsManualLocks,
          supportsWakeLock,
          supportsImageCapture,
          permissionDenied,
        },
        camera: {
          getUserMediaCalls: 0,
          takePhotoCalls: [] as Array<{ timestamp: number; photoSettings?: unknown }>,
          appliedConstraints: [] as unknown[],
          photoQueue: [] as Blob[],
          nextPhotoError: null as { name: string; message: string } | null,
          currentPreviewBitmap: null as ImageBitmap | null,
          canvas: null as HTMLCanvasElement | null,
          drawTimer: null as number | null,
          currentSettings: {
            width: previewWidth,
            height: previewHeight,
            facingMode: 'environment',
            focusMode: 'continuous',
            focusDistance: 1.5,
            exposureMode: 'continuous',
            exposureCompensation: 0,
            whiteBalanceMode: 'continuous',
            colorTemperature: 4500,
          } as Record<string, unknown>,
        },
        wakeLock: {
          requestCount: 0,
          releaseCount: 0,
          activeSentinel: null as InternalSentinel | null,
        },
        audio: {
          tones: [] as AudioToneRecord[],
        },
        objectUrls: {
          created: [] as Array<{ url: string; ts: number }>,
          revoked: [] as string[],
          active: new Set<string>(),
        },
      };

      (window as unknown as Record<string, unknown>).__E2E_HARNESS__ = state;

      // 1. URL.createObjectURL / revokeObjectURL spy
      const origCreateObjectURL = URL.createObjectURL.bind(URL);
      const origRevokeObjectURL = URL.revokeObjectURL.bind(URL);

      URL.createObjectURL = (obj: Blob | MediaSource): string => {
        const url = origCreateObjectURL(obj);
        state.objectUrls.created.push({ url, ts: Date.now() });
        state.objectUrls.active.add(url);
        return url;
      };

      URL.revokeObjectURL = (url: string): void => {
        state.objectUrls.revoked.push(url);
        state.objectUrls.active.delete(url);
        origRevokeObjectURL(url);
      };

      // 2. Web Audio API spy
      const NativeAudioCtx =
        window.AudioContext ||
        (window as unknown as { webkitAudioContext?: typeof AudioContext })
          .webkitAudioContext;

      const createWrappedAudioContext = function (
        this: unknown,
        contextOptions?: AudioContextOptions,
      ): AudioContext {
        let realCtx: AudioContext | null = null;
        if (NativeAudioCtx) {
          try {
            realCtx = new NativeAudioCtx(contextOptions);
          } catch {
            realCtx = null;
          }
        }

        const fallbackGain = () => ({
          gain: {
            value: 1,
            setValueAtTime: () => fallbackGain().gain,
            exponentialRampToValueAtTime: () => fallbackGain().gain,
            linearRampToValueAtTime: () => fallbackGain().gain,
          },
          connect: () => fallbackGain(),
          disconnect: () => {},
        });

        const ctxObj: Record<string, unknown> = realCtx
          ? (realCtx as unknown as Record<string, unknown>)
          : {
              state: 'running',
              currentTime: 0,
              destination: {},
              resume: async () => {},
              close: async () => {},
              createGain: fallbackGain,
            };

        const origCreateOscillator = realCtx
          ? realCtx.createOscillator.bind(realCtx)
          : null;

        ctxObj.createOscillator = () => {
          const osc = origCreateOscillator
            ? origCreateOscillator()
            : ({
                type: 'sine',
                frequency: {
                  value: 440,
                  setValueAtTime: (val: number) => {
                    osc.frequency.value = val;
                  },
                  exponentialRampToValueAtTime: (val: number) => {
                    osc.frequency.value = val;
                  },
                  linearRampToValueAtTime: (val: number) => {
                    osc.frequency.value = val;
                  },
                },
                connect: () => {},
                disconnect: () => {},
                start: () => {},
                stop: () => {},
              } as unknown as OscillatorNode);

          const defaultFreq = osc.frequency?.value ?? 440;
          let scheduledFreq: number | null = null;
          if (osc.frequency) {
            const freqParam = osc.frequency;
            const origSetValueAtTime = freqParam.setValueAtTime?.bind(freqParam);
            freqParam.setValueAtTime = (value: number, startTime: number) => {
              scheduledFreq = value;
              return origSetValueAtTime ? origSetValueAtTime(value, startTime) : freqParam;
            };
            const origExpRamp = freqParam.exponentialRampToValueAtTime?.bind(freqParam);
            freqParam.exponentialRampToValueAtTime = (value: number, endTime: number) => {
              scheduledFreq = value;
              return origExpRamp ? origExpRamp(value, endTime) : freqParam;
            };
            const origLinearRamp = freqParam.linearRampToValueAtTime?.bind(freqParam);
            freqParam.linearRampToValueAtTime = (value: number, endTime: number) => {
              scheduledFreq = value;
              return origLinearRamp ? origLinearRamp(value, endTime) : freqParam;
            };
          }

          let startAtSec = 0;
          let toneRecord: AudioToneRecord | null = null;
          const origStart = osc.start.bind(osc);
          const origStop = osc.stop.bind(osc);

          osc.start = (when = 0) => {
            startAtSec = when;
            const freq =
              osc.frequency && osc.frequency.value !== defaultFreq
                ? osc.frequency.value
                : (scheduledFreq ?? osc.frequency?.value ?? defaultFreq);
            toneRecord = {
              frequencyHz: freq,
              type: osc.type || 'sine',
              timestamp: Date.now(),
            };
            state.audio.tones.push(toneRecord);
            try {
              origStart(when);
            } catch {
              // ignore headless audio sink errors
            }
          };

          osc.stop = (when?: number) => {
            if (toneRecord && typeof when === 'number') {
              toneRecord.durationMs = Math.max(0, Math.round((when - startAtSec) * 1000));
            }
            try {
              origStop(when);
            } catch {
              // ignore headless audio sink errors
            }
          };

          return osc;
        };

        return ctxObj as unknown as AudioContext;
      };

      if (NativeAudioCtx) {
        (window as unknown as Record<string, unknown>).AudioContext =
          createWrappedAudioContext;
        (window as unknown as Record<string, unknown>).webkitAudioContext =
          createWrappedAudioContext;
      }

      // 3. navigator.wakeLock spy
      if (!supportsWakeLock) {
        Object.defineProperty(navigator, 'wakeLock', {
          value: undefined,
          configurable: true,
        });
      } else {
        const triggerRelease = (sentinel: InternalSentinel) => {
          if (sentinel.released) return;
          sentinel.released = true;
          state.wakeLock.releaseCount += 1;
          if (state.wakeLock.activeSentinel === sentinel) {
            state.wakeLock.activeSentinel = null;
          }
          const ev = new Event('release');
          sentinel.dispatchEvent(ev);
        };

        Object.defineProperty(navigator, 'wakeLock', {
          configurable: true,
          value: {
            request: async (type: 'screen' = 'screen') => {
              if (type !== 'screen') {
                throw new DOMException('Unsupported wakeLock type', 'NotSupportedError');
              }
              state.wakeLock.requestCount += 1;
              const sentinel: InternalSentinel = {
                released: false,
                type: 'screen',
                onrelease: null,
                _listeners: new Set(),
                addEventListener(evType, listener) {
                  if (evType === 'release' && listener) {
                    this._listeners.add(listener);
                  }
                },
                removeEventListener(evType, listener) {
                  if (evType === 'release' && listener) {
                    this._listeners.delete(listener);
                  }
                },
                dispatchEvent(ev) {
                  if (typeof this.onrelease === 'function') {
                    this.onrelease(ev);
                  }
                  for (const l of this._listeners) {
                    if (typeof l === 'function') {
                      l(ev);
                    } else {
                      l.handleEvent(ev);
                    }
                  }
                  return true;
                },
                release: async () => {
                  triggerRelease(sentinel);
                },
              };
              state.wakeLock.activeSentinel = sentinel;
              return sentinel;
            },
          },
        });
      }

      // 4. navigator.mediaDevices harness
      const drawPreviewToCanvas = (canvas: HTMLCanvasElement) => {
        const ctx = canvas.getContext('2d');
        if (!ctx) return;
        const bmp = state.camera.currentPreviewBitmap;
        if (bmp) {
          ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
        } else {
          ctx.fillStyle = '#1D1A17';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
        }
      };

      const hasManualConstraint = (raw: unknown): boolean => {
        if (!raw || typeof raw !== 'object') return false;
        const obj = raw as Record<string, unknown>;
        for (const key of ['focusMode', 'exposureMode', 'whiteBalanceMode']) {
          const v = obj[key];
          if (v === 'manual') return true;
          if (
            v &&
            typeof v === 'object' &&
            ((v as { exact?: unknown }).exact === 'manual' ||
              (v as { ideal?: unknown }).ideal === 'manual')
          ) {
            return true;
          }
        }
        if (Array.isArray(obj.advanced)) {
          return obj.advanced.some((item) => hasManualConstraint(item));
        }
        return false;
      };

      const mergeConstraintValues = (raw: unknown) => {
        if (!raw || typeof raw !== 'object') return;
        const obj = raw as Record<string, unknown>;
        for (const key of [
          'focusMode',
          'focusDistance',
          'exposureMode',
          'exposureCompensation',
          'whiteBalanceMode',
          'colorTemperature',
        ]) {
          if (key in obj) {
            const val = obj[key];
            if (val && typeof val === 'object' && 'ideal' in val) {
              state.camera.currentSettings[key] = (val as { ideal: unknown }).ideal;
            } else if (val && typeof val === 'object' && 'exact' in val) {
              state.camera.currentSettings[key] = (val as { exact: unknown }).exact;
            } else {
              state.camera.currentSettings[key] = val;
            }
          }
        }
        if (Array.isArray(obj.advanced)) {
          for (const item of obj.advanced) {
            mergeConstraintValues(item);
          }
        }
      };

      const mediaDevicesShim = {
        enumerateDevices: async () => [
          {
            deviceId: 'e2e-rear-camera',
            groupId: 'e2e-group',
            kind: 'videoinput',
            label: 'Achtercamera Statief (E2E)',
            toJSON() {
              return this;
            },
          },
        ],
        getSupportedConstraints: () => ({
          width: true,
          height: true,
          facingMode: true,
          focusMode: supportsManualLocks,
          focusDistance: supportsManualLocks,
          exposureMode: supportsManualLocks,
          exposureCompensation: supportsManualLocks,
          whiteBalanceMode: supportsManualLocks,
          colorTemperature: supportsManualLocks,
        }),
        getUserMedia: async (_constraints?: MediaStreamConstraints) => {
          state.camera.getUserMediaCalls += 1;
          if (permissionDenied) {
            throw new DOMException('Camera permission denied by user', 'NotAllowedError');
          }

          if (!state.camera.canvas) {
            const canvas = document.createElement('canvas');
            canvas.width = previewWidth;
            canvas.height = previewHeight;
            state.camera.canvas = canvas;
          }
          const canvas = state.camera.canvas;
          drawPreviewToCanvas(canvas);
          if (state.camera.drawTimer !== null) {
            window.clearInterval(state.camera.drawTimer);
          }
          state.camera.drawTimer = window.setInterval(() => {
            drawPreviewToCanvas(canvas);
          }, 50);

          const stream = canvas.captureStream(20);
          const tracks = stream.getVideoTracks();
          for (const track of tracks) {
            Object.defineProperty(track, 'getCapabilities', {
              configurable: true,
              value: () => ({
                width: { min: 640, max: photoWidth },
                height: { min: 480, max: photoHeight },
                facingMode: ['environment'],
                focusMode: supportsManualLocks ? ['continuous', 'manual'] : ['continuous'],
                focusDistance: supportsManualLocks
                  ? { min: 0, max: 10, step: 0.1 }
                  : undefined,
                exposureMode: supportsManualLocks
                  ? ['continuous', 'manual']
                  : ['continuous'],
                exposureCompensation: supportsManualLocks
                  ? { min: -2, max: 2, step: 0.5 }
                  : undefined,
                whiteBalanceMode: supportsManualLocks
                  ? ['continuous', 'manual']
                  : ['continuous'],
                colorTemperature: supportsManualLocks
                  ? { min: 2800, max: 6500, step: 100 }
                  : undefined,
              }),
            });

            Object.defineProperty(track, 'getSettings', {
              configurable: true,
              value: () => ({
                ...state.camera.currentSettings,
                width: canvas.width,
                height: canvas.height,
              }),
            });

            Object.defineProperty(track, 'applyConstraints', {
              configurable: true,
              value: async (constraints?: MediaTrackConstraints) => {
                state.camera.appliedConstraints.push(constraints ?? null);
                if (!supportsManualLocks && hasManualConstraint(constraints)) {
                  throw new DOMException(
                    'Manual camera lock not supported',
                    'OverconstrainedError',
                  );
                }
                mergeConstraintValues(constraints);
              },
            });

            const origTrackStop = track.stop.bind(track);
            Object.defineProperty(track, 'stop', {
              configurable: true,
              value: () => {
                if (state.camera.drawTimer !== null) {
                  window.clearInterval(state.camera.drawTimer);
                  state.camera.drawTimer = null;
                }
                origTrackStop();
              },
            });
          }
          return stream;
        },
      };

      Object.defineProperty(navigator, 'mediaDevices', {
        configurable: true,
        value: mediaDevicesShim,
      });

      // 5. window.ImageCapture harness
      if (!supportsImageCapture) {
        Object.defineProperty(window, 'ImageCapture', {
          configurable: true,
          value: undefined,
        });
      } else {
        class HarnessImageCapture {
          readonly track: MediaStreamTrack;
          constructor(track: MediaStreamTrack) {
            this.track = track;
          }
          async getPhotoCapabilities() {
            return {
              imageWidth: { min: 1280, max: photoWidth, step: 1 },
              imageHeight: { min: 960, max: photoHeight, step: 1 },
              redEyeReduction: 'never',
            };
          }
          async getPhotoSettings() {
            return {
              imageWidth: photoWidth,
              imageHeight: photoHeight,
            };
          }
          async takePhoto(photoSettings?: unknown): Promise<Blob> {
            state.camera.takePhotoCalls.push({
              timestamp: Date.now(),
              photoSettings: photoSettings ?? null,
            });
            if (state.camera.nextPhotoError) {
              const err = state.camera.nextPhotoError;
              state.camera.nextPhotoError = null;
              throw new DOMException(err.message, err.name);
            }
            if (state.camera.photoQueue.length > 0) {
              const nextBlob = state.camera.photoQueue.shift();
              if (nextBlob) {
                return nextBlob;
              }
            }
            const canvas = state.camera.canvas;
            if (!canvas) {
              throw new DOMException('No active preview canvas', 'InvalidStateError');
            }
            drawPreviewToCanvas(canvas);
            return new Promise<Blob>((resolve, reject) => {
              canvas.toBlob(
                (blob) => {
                  if (blob) resolve(blob);
                  else reject(new DOMException('Canvas toBlob failed', 'UnknownError'));
                },
                'image/jpeg',
                0.95,
              );
            });
          }
          async grabFrame(): Promise<ImageBitmap> {
            const canvas = state.camera.canvas;
            if (!canvas) {
              throw new DOMException('No active preview canvas', 'InvalidStateError');
            }
            drawPreviewToCanvas(canvas);
            return createImageBitmap(canvas);
          }
        }

        Object.defineProperty(window, 'ImageCapture', {
          configurable: true,
          value: HarnessImageCapture,
        });
      }
    }, config);

    return new CameraHarnessController(page);
  }

  async setPreviewFrame(frame: SyntheticFrame): Promise<void> {
    const b64 = Buffer.from(frame.jpegBuffer).toString('base64');
    await this.page.evaluate(
      async ({ b64Data, w, h }) => {
        const harness = (window as unknown as Record<string, unknown>).__E2E_HARNESS__ as {
          camera: {
            currentPreviewBitmap: ImageBitmap | null;
            canvas: HTMLCanvasElement | null;
          };
        };
        const u8 = Uint8Array.from(atob(b64Data), (c) => c.charCodeAt(0));
        const blob = new Blob([u8], { type: 'image/jpeg' });
        const bmp = await createImageBitmap(blob);
        if (harness.camera.currentPreviewBitmap) {
          harness.camera.currentPreviewBitmap.close();
        }
        harness.camera.currentPreviewBitmap = bmp;
        if (harness.camera.canvas) {
          if (harness.camera.canvas.width !== w || harness.camera.canvas.height !== h) {
            harness.camera.canvas.width = w;
            harness.camera.canvas.height = h;
          }
          const ctx = harness.camera.canvas.getContext('2d');
          ctx?.drawImage(bmp, 0, 0, harness.camera.canvas.width, harness.camera.canvas.height);
        }
      },
      { b64Data: b64, w: frame.width, h: frame.height },
    );
  }

  async enqueuePhoto(frame: SyntheticFrame): Promise<void> {
    const b64 = Buffer.from(frame.jpegBuffer).toString('base64');
    await this.page.evaluate((b64Data: string) => {
      const harness = (window as unknown as Record<string, unknown>).__E2E_HARNESS__ as {
        camera: { photoQueue: Blob[] };
      };
      const u8 = Uint8Array.from(atob(b64Data), (c) => c.charCodeAt(0));
      harness.camera.photoQueue.push(new Blob([u8], { type: 'image/jpeg' }));
    }, b64);
  }

  async enqueuePhotos(frames: SyntheticFrame[]): Promise<void> {
    for (const frame of frames) {
      await this.enqueuePhoto(frame);
    }
  }

  async feedFrame(
    previewFrame: SyntheticFrame,
    hiResPhoto?: SyntheticFrame,
  ): Promise<void> {
    await this.setPreviewFrame(previewFrame);
    await this.enqueuePhoto(hiResPhoto ?? previewFrame);
  }

  async armNextTakePhotoError(name: string, message: string): Promise<void> {
    await this.page.evaluate(
      ({ errName, errMsg }) => {
        const harness = (window as unknown as Record<string, unknown>).__E2E_HARNESS__ as {
          camera: { nextPhotoError: { name: string; message: string } | null };
        };
        harness.camera.nextPhotoError = { name: errName, message: errMsg };
      },
      { errName: name, errMsg: message },
    );
  }

  async getCameraStats(): Promise<CameraStats> {
    return this.page.evaluate(() => {
      const harness = (window as unknown as Record<string, unknown>).__E2E_HARNESS__ as {
        camera: {
          getUserMediaCalls: number;
          takePhotoCalls: Array<{ timestamp: number; photoSettings?: unknown }>;
          appliedConstraints: unknown[];
        };
      };
      return {
        getUserMediaCalls: harness.camera.getUserMediaCalls,
        takePhotoCalls: [...harness.camera.takePhotoCalls],
        appliedConstraints: [...harness.camera.appliedConstraints],
      };
    });
  }

  async getAudioTones(): Promise<AudioToneRecord[]> {
    return this.page.evaluate(() => {
      const harness = (window as unknown as Record<string, unknown>).__E2E_HARNESS__ as {
        audio: { tones: AudioToneRecord[] };
      };
      return [...harness.audio.tones];
    });
  }

  async getWakeLockStats(): Promise<WakeLockStats> {
    return this.page.evaluate(() => {
      const harness = (window as unknown as Record<string, unknown>).__E2E_HARNESS__ as {
        wakeLock: {
          requestCount: number;
          releaseCount: number;
          activeSentinel: { released: boolean } | null;
        };
      };
      return {
        requestCount: harness.wakeLock.requestCount,
        releaseCount: harness.wakeLock.releaseCount,
        isCurrentlyHeld:
          harness.wakeLock.activeSentinel !== null &&
          !harness.wakeLock.activeSentinel.released,
      };
    });
  }

  async simulateVisibilityChange(state: 'hidden' | 'visible'): Promise<void> {
    await this.page.evaluate((visState: 'hidden' | 'visible') => {
      const harness = (window as unknown as Record<string, unknown>).__E2E_HARNESS__ as {
        wakeLock: {
          releaseCount: number;
          activeSentinel: {
            released: boolean;
            release: () => Promise<void>;
          } | null;
        };
      };

      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        value: visState,
      });
      Object.defineProperty(document, 'hidden', {
        configurable: true,
        value: visState === 'hidden',
      });

      if (visState === 'hidden' && harness.wakeLock.activeSentinel && !harness.wakeLock.activeSentinel.released) {
        void harness.wakeLock.activeSentinel.release();
      }
      document.dispatchEvent(new Event('visibilitychange'));
    }, state);
  }

  async getObjectUrlStats(): Promise<ObjectUrlStats> {
    return this.page.evaluate(() => {
      const harness = (window as unknown as Record<string, unknown>).__E2E_HARNESS__ as {
        objectUrls: {
          created: Array<{ url: string; ts: number }>;
          revoked: string[];
          active: Set<string>;
        };
      };
      const activeUrls = Array.from(harness.objectUrls.active);
      return {
        createdCount: harness.objectUrls.created.length,
        revokedCount: harness.objectUrls.revoked.length,
        activeCount: activeUrls.length,
        activeUrls,
      };
    });
  }
}
