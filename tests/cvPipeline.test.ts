import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  A4_LANDSCAPE_HEIGHT,
  A4_LANDSCAPE_WIDTH,
  A4_PORTRAIT_HEIGHT,
  A4_PORTRAIT_WIDTH,
  THUMB_WIDTH_PX,
  detectPaperQuad,
  detectSpreadSeamX,
  getDefaultImageCodec,
  getOpenCv,
  isValidManualQuad,
  orderQuad,
  processCapture,
  processRawCapture,
} from '../src/cv/cvPipeline';
import {
  createCvClient,
  type CvBatchProgress,
  type WorkerLike,
} from '../src/cv/cvClient';
import type { CvWorkerInboundMessage, CvWorkerOutboundMessage } from '../src/workers/cv.worker';
import type {
  CvProcessRequest,
  QuadCorners,
  RawCaptureItem,
} from '../src/types/scanner';
import {
  createBookSpreadPng,
  createSkewedPartsSheetPng,
  decodePngRgba,
  encodeRgbaToPngBlob,
  type DecodedRgba,
} from './helpers/syntheticImages';

function makeRawCapture(
  overrides: Partial<RawCaptureItem> = {},
): RawCaptureItem {
  return {
    id: overrides.id ?? 'cap-1',
    sessionId: overrides.sessionId ?? 'sess-1',
    mode: overrides.mode ?? 'PARTS',
    timestamp: overrides.timestamp ?? Date.now(),
    rawBlobKey: overrides.rawBlobKey ?? 'raw:sess-1:cap-1',
    manualDividerAfter: overrides.manualDividerAfter ?? false,
    rotationDeg: overrides.rotationDeg ?? 0,
    detectedQuad: overrides.detectedQuad,
  };
}

function meanRegionBrightness(
  img: DecodedRgba,
  x0Ratio: number,
  y0Ratio: number,
  x1Ratio: number,
  y1Ratio: number,
): { mean: number; min: number; max: number; pureWhiteFrac: number; pureBlackFrac: number } {
  const x0 = Math.max(0, Math.floor(img.width * x0Ratio));
  const x1 = Math.min(img.width, Math.ceil(img.width * x1Ratio));
  const y0 = Math.max(0, Math.floor(img.height * y0Ratio));
  const y1 = Math.min(img.height, Math.ceil(img.height * y1Ratio));

  let sum = 0;
  let count = 0;
  let min = 255;
  let max = 0;
  let pureWhite = 0;
  let pureBlack = 0;

  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      const off = (y * img.width + x) * 4;
      const lum = Math.round((img.data[off] + img.data[off + 1] + img.data[off + 2]) / 3);
      sum += lum;
      if (lum < min) min = lum;
      if (lum > max) max = lum;
      if (img.data[off] === 255 && img.data[off + 1] === 255 && img.data[off + 2] === 255) {
        pureWhite += 1;
      }
      if (img.data[off] === 0 && img.data[off + 1] === 0 && img.data[off + 2] === 0) {
        pureBlack += 1;
      }
      count += 1;
    }
  }

  return {
    mean: count > 0 ? sum / count : 0,
    min,
    max,
    pureWhiteFrac: count > 0 ? pureWhite / count : 0,
    pureBlackFrac: count > 0 ? pureBlack / count : 0,
  };
}

function maxCornerDistance(a: QuadCorners, b: QuadCorners): number {
  let maxDist = 0;
  for (let i = 0; i < 4; i += 1) {
    const d = Math.hypot(a[i].x - b[i].x, a[i].y - b[i].y);
    if (d > maxDist) maxDist = d;
  }
  return maxDist;
}

describe('M3 Offline OpenCV.js CV Pipeline & Worker Bridge', () => {
  let fetchSpy: ReturnType<typeof vi.fn>;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    fetchSpy = vi.fn(() => {
      throw new Error('Netwerkaanroep geblokkeerd in offline CV-tests!');
    });
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('initializes @techstark/opencv-js locally without network calls and selects a working ImageCodec in happy-dom', async () => {
    const cv = await getOpenCv();
    expect(typeof cv.Mat).toBe('function');

    const codec = getDefaultImageCodec();
    expect(codec).toBeDefined();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('de-skews a 22-degree portrait PARTS sheet to 2480x3508 with 300x424 thumbnail and horizontal staves', async () => {
    const synthetic = await createSkewedPartsSheetPng({
      orientation: 'portrait',
      skewDeg: 22,
    });

    const request: CvProcessRequest = {
      requestId: 'req-portrait-1',
      rawCapture: makeRawCapture({ id: 'cap-portrait', mode: 'PARTS' }),
      rawBlob: synthetic.blob,
      colorMode: 'BW',
    };

    const res = await processRawCapture(request);
    expect(res.error).toBeUndefined();
    expect(res.outputs).toHaveLength(1);

    const out = res.outputs[0];
    expect(out.spreadSide).toBe('SINGLE');
    expect(out.widthPx).toBe(A4_PORTRAIT_WIDTH);
    expect(out.heightPx).toBe(A4_PORTRAIT_HEIGHT);
    expect(out.hasTitleHeader).toBe(true);
    expect(out.detectedQuad).toBeDefined();
    expect(
      maxCornerDistance(out.detectedQuad!, synthetic.expectedQuad),
    ).toBeLessThan(0.025);

    const clean = await decodePngRgba(out.cleanBlob);
    expect(clean.width).toBe(2480);
    expect(clean.height).toBe(3508);

    const thumb = await decodePngRgba(out.thumbBlob);
    expect(thumb.width).toBe(THUMB_WIDTH_PX);
    expect(thumb.height).toBe(424);

    // Title block near top center should be crisp black (anti-hollowing)
    const titleStats = meanRegionBrightness(clean, 0.35, 0.088, 0.65, 0.105);
    expect(titleStats.pureBlackFrac).toBeGreaterThan(0.85);

    // Check staves in system 1 (y ~ 0.22..0.28) are horizontal:
    // Row projection across x=[0.20..0.80] should have >= 4 sharp dark horizontal rows (<80 mean)
    let darkStaffRows = 0;
    for (let y = Math.floor(clean.height * 0.20); y < Math.ceil(clean.height * 0.29); y += 1) {
      let rowDarkCount = 0;
      const xStart = Math.floor(clean.width * 0.2);
      const xEnd = Math.ceil(clean.width * 0.8);
      for (let x = xStart; x < xEnd; x += 2) {
        const off = (y * clean.width + x) * 4;
        if (clean.data[off] === 0) {
          rowDarkCount += 1;
        }
      }
      if (rowDarkCount / ((xEnd - xStart) / 2) > 0.7) {
        darkStaffRows += 1;
      }
    }
    expect(darkStaffRows).toBeGreaterThanOrEqual(5);
    expect(fetchSpy).not.toHaveBeenCalled();
  }, 30000);

  it('de-skews a -25-degree landscape march booklet to 3508x2480 with 300x212 thumbnail', async () => {
    const synthetic = await createSkewedPartsSheetPng({
      orientation: 'landscape',
      skewDeg: -25,
    });

    const res = await processCapture({
      requestId: 'req-landscape-1',
      rawCapture: makeRawCapture({ id: 'cap-landscape', mode: 'PARTS' }),
      rawBlob: synthetic.blob,
      colorMode: 'BW',
    });

    expect(res.error).toBeUndefined();
    expect(res.outputs).toHaveLength(1);
    const out = res.outputs[0];
    expect(out.spreadSide).toBe('SINGLE');
    expect(out.widthPx).toBe(A4_LANDSCAPE_WIDTH);
    expect(out.heightPx).toBe(A4_LANDSCAPE_HEIGHT);

    const thumb = await decodePngRgba(out.thumbBlob);
    expect(thumb.width).toBe(300);
    expect(thumb.height).toBe(212);
    expect(fetchSpy).not.toHaveBeenCalled();
  }, 30000);

  it('splits a skewed BOOK spread along 45%-55% seam into LEFT and RIGHT with gutter equalization and spine un-curving', async () => {
    const spread = await createBookSpreadPng({
      skewDeg: 18,
      seamRatio: 0.485,
      gutterDarkness: 0.42,
      spineCurvePx: 24,
    });

    const res = await processRawCapture({
      requestId: 'req-book-1',
      rawCapture: makeRawCapture({ id: 'cap-book', mode: 'BOOK' }),
      rawBlob: spread.blob,
      colorMode: 'BW',
    });

    expect(res.error).toBeUndefined();
    expect(res.outputs).toHaveLength(2);
    expect(res.outputs[0].spreadSide).toBe('LEFT');
    expect(res.outputs[1].spreadSide).toBe('RIGHT');
    expect(res.outputs[0].hasTitleHeader).toBeUndefined();
    expect(res.outputs[1].hasTitleHeader).toBeUndefined();

    const leftImg = await decodePngRgba(res.outputs[0].cleanBlob);
    const rightImg = await decodePngRgba(res.outputs[1].cleanBlob);
    const leftThumb = await decodePngRgba(res.outputs[0].thumbBlob);
    const rightThumb = await decodePngRgba(res.outputs[1].thumbBlob);

    expect(leftImg.width).toBe(2480);
    expect(leftImg.height).toBe(3508);
    expect(rightImg.width).toBe(2480);
    expect(rightImg.height).toBe(3508);
    expect(leftThumb.width).toBe(300);
    expect(leftThumb.height).toBe(424);
    expect(rightThumb.width).toBe(300);
    expect(rightThumb.height).toBe(424);

    // Distinct LEFT vs RIGHT markers:
    // Left marker is at top-left; Right marker is at bottom-right
    const leftTopLeft = meanRegionBrightness(leftImg, 0.10, 0.085, 0.20, 0.125);
    const leftBottomRight = meanRegionBrightness(leftImg, 0.78, 0.85, 0.90, 0.90);
    expect(leftTopLeft.pureBlackFrac).toBeGreaterThan(0.7);
    expect(leftBottomRight.pureWhiteFrac).toBeGreaterThan(0.95);

    const rightTopLeft = meanRegionBrightness(rightImg, 0.10, 0.085, 0.20, 0.125);
    const rightBottomRight = meanRegionBrightness(rightImg, 0.78, 0.85, 0.90, 0.90);
    expect(rightTopLeft.pureWhiteFrac).toBeGreaterThan(0.95);
    expect(rightBottomRight.pureBlackFrac).toBeGreaterThan(0.7);

    // Gutter shadow equalized to clean #FFFFFF paper near inner edges (away from ink staves)
    const leftInnerMargin = meanRegionBrightness(leftImg, 0.91, 0.10, 0.97, 0.20);
    const rightInnerMargin = meanRegionBrightness(rightImg, 0.03, 0.10, 0.09, 0.20);
    expect(leftInnerMargin.mean).toBeGreaterThanOrEqual(245);
    expect(rightInnerMargin.mean).toBeGreaterThanOrEqual(245);

    // Verify spine curvature reduction on RIGHT page first staff (y ~ 0.22..0.28):
    // Find y-centroid of the top staff line in flat outer region (x=0.35..0.55) vs inner gutter region (x=0.06..0.14)
    const findTopStaffRow = (img: DecodedRgba, x0r: number, x1r: number): number => {
      const xs = Math.floor(img.width * x0r);
      const xe = Math.ceil(img.width * x1r);
      const ys = Math.floor(img.height * 0.22);
      const ye = Math.ceil(img.height * 0.27);
      let bestY = ys;
      let maxDark = -1;
      for (let y = ys; y < ye; y += 1) {
        let dark = 0;
        for (let x = xs; x < xe; x += 2) {
          if (img.data[(y * img.width + x) * 4] < 128) dark += 1;
        }
        if (dark > maxDark) {
          maxDark = dark;
          bestY = y;
        }
      }
      return bestY;
    };
    const flatY = findTopStaffRow(rightImg, 0.35, 0.55);
    const innerY = findTopStaffRow(rightImg, 0.06, 0.14);
    // Original 24px droop scaled to 3508px height is ~74px; after un-curving, drift should be small (<= 22px)
    expect(Math.abs(innerY - flatY)).toBeLessThanOrEqual(22);
    expect(fetchSpy).not.toHaveBeenCalled();
  }, 35000);

  it('normalizes yellowed and unevenly lit paper to >=95% #FFFFFF in BW while preserving thin staves and faint pencil in GRAYSCALE', async () => {
    const synthetic = await createSkewedPartsSheetPng({
      orientation: 'portrait',
      skewDeg: 16,
      yellowed: true,
      unevenLight: true,
      addPencil: true,
    });

    const bwRes = await processRawCapture({
      requestId: 'req-bw-yellow',
      rawCapture: makeRawCapture({ id: 'cap-yellow', mode: 'PARTS' }),
      rawBlob: synthetic.blob,
      colorMode: 'BW',
    });
    expect(bwRes.error).toBeUndefined();
    const bwImg = await decodePngRgba(bwRes.outputs[0].cleanBlob);

    const fullStats = meanRegionBrightness(bwImg, 0.02, 0.02, 0.98, 0.98);
    expect(fullStats.pureWhiteFrac).toBeGreaterThanOrEqual(0.95);

    // Bold title center remains solid #000000
    const titleStats = meanRegionBrightness(bwImg, 0.35, 0.088, 0.65, 0.105);
    expect(titleStats.pureBlackFrac).toBeGreaterThan(0.85);

    // Thin 1px staff line preserved
    const staffBand = meanRegionBrightness(bwImg, 0.2, 0.215, 0.8, 0.275);
    expect(staffBand.pureBlackFrac).toBeGreaterThan(0.02);

    // Now test GRAYSCALE mode on the exact same yellowed unevenly lit capture
    const grayRes = await processRawCapture({
      requestId: 'req-gray-yellow',
      rawCapture: makeRawCapture({ id: 'cap-yellow', mode: 'PARTS' }),
      rawBlob: synthetic.blob,
      colorMode: 'GRAYSCALE',
    });
    expect(grayRes.error).toBeUndefined();
    const grayImg = await decodePngRgba(grayRes.outputs[0].cleanBlob);

    // Unevenly lit yellowed paper margin (bottom-right) is whitened to >= 245
    const paperMargin = meanRegionBrightness(grayImg, 0.82, 0.82, 0.95, 0.95);
    expect(paperMargin.mean).toBeGreaterThanOrEqual(245);

    // Faint gray pencil stroke at y ~ 0.86, x ~ 0.30..0.70 remains visibly darker than #FFFFFF
    const pencilRegion = meanRegionBrightness(grayImg, 0.35, 0.855, 0.65, 0.875);
    expect(pencilRegion.min).toBeLessThan(220);

    // Ink title remains deep black
    const grayTitle = meanRegionBrightness(grayImg, 0.35, 0.088, 0.65, 0.105);
    expect(grayTitle.mean).toBeLessThan(35);
    expect(fetchSpy).not.toHaveBeenCalled();
  }, 35000);

  it('respects manual quadOverride, rotationOverride (90/180/270), and spreadSideTarget', async () => {
    const parts = await createSkewedPartsSheetPng({
      orientation: 'portrait',
      skewDeg: 0,
    });

    // 1. rotationOverride: 90 swaps 2480x3508 -> 3508x2480
    const rot90 = await processRawCapture({
      requestId: 'req-rot-90',
      rawCapture: makeRawCapture({ id: 'cap-rot', mode: 'PARTS' }),
      rawBlob: parts.blob,
      colorMode: 'BW',
      rotationOverride: 90,
    });
    expect(rot90.outputs[0].widthPx).toBe(3508);
    expect(rot90.outputs[0].heightPx).toBe(2480);

    // 2. rotationOverride: 270 swaps 2480x3508 -> 3508x2480
    const rot270 = await processRawCapture({
      requestId: 'req-rot-270',
      rawCapture: makeRawCapture({ id: 'cap-rot', mode: 'PARTS' }),
      rawBlob: parts.blob,
      colorMode: 'BW',
      rotationOverride: 270,
    });
    expect(rot270.outputs[0].widthPx).toBe(3508);
    expect(rot270.outputs[0].heightPx).toBe(2480);

    // 3. rotationOverride: 180 keeps 2480x3508 and moves top title block to bottom
    const rot180 = await processRawCapture({
      requestId: 'req-rot-180',
      rawCapture: makeRawCapture({ id: 'cap-rot', mode: 'PARTS' }),
      rawBlob: parts.blob,
      colorMode: 'BW',
      rotationOverride: 180,
    });
    expect(rot180.outputs[0].widthPx).toBe(2480);
    expect(rot180.outputs[0].heightPx).toBe(3508);
    const img180 = await decodePngRgba(rot180.outputs[0].cleanBlob);
    const topAfter180 = meanRegionBrightness(img180, 0.35, 0.088, 0.65, 0.105);
    const bottomAfter180 = meanRegionBrightness(img180, 0.35, 0.895, 0.65, 0.912);
    expect(topAfter180.pureWhiteFrac).toBeGreaterThan(0.95);
    expect(bottomAfter180.pureBlackFrac).toBeGreaterThan(0.85);

    // 4. manual quadOverride
    const customQuad: QuadCorners = [
      { x: 0.25, y: 0.25 },
      { x: 0.75, y: 0.25 },
      { x: 0.75, y: 0.75 },
      { x: 0.25, y: 0.75 },
    ];
    const overrideRes = await processRawCapture({
      requestId: 'req-quad-override',
      rawCapture: makeRawCapture({ id: 'cap-quad', mode: 'PARTS' }),
      rawBlob: parts.blob,
      colorMode: 'BW',
      quadOverride: customQuad,
    });
    expect(overrideRes.outputs[0].detectedQuad).toEqual(customQuad);

    // 5. BOOK spreadSideTarget + delta rotation on sideways-shot spread
    const sidewaysSpread = await createBookSpreadPng({
      skewDeg: 0,
      preRotateDeg: 90,
    });
    const rightOnly = await processRawCapture({
      requestId: 'req-book-target',
      rawCapture: makeRawCapture({
        id: 'cap-sideways',
        mode: 'BOOK',
        rotationDeg: 270,
      }),
      rawBlob: sidewaysSpread.blob,
      colorMode: 'BW',
      spreadSideTarget: 'RIGHT',
      rotationOverride: 0, // delta = (0 - 270 + 360) % 360 = 90 deg on output RIGHT page
    });
    expect(rightOnly.outputs).toHaveLength(1);
    expect(rightOnly.outputs[0].spreadSide).toBe('RIGHT');
    expect(rightOnly.outputs[0].widthPx).toBe(3508);
    expect(rightOnly.outputs[0].heightPx).toBe(2480);
    expect(fetchSpy).not.toHaveBeenCalled();
  }, 45000);

  it('cvClient bridges sequential requests via WorkerLike, reports batch progress, handles termination, and supports in-process fallback', async () => {
    const posted: CvWorkerInboundMessage[] = [];
    let workerInstance: WorkerLike | null = null;

    const mockWorkerFactory = (): WorkerLike => {
      const instance: WorkerLike = {
        onmessage: null,
        onerror: null,
        postMessage(msg: unknown) {
          const typed = msg as CvWorkerInboundMessage;
          posted.push(typed);
          queueMicrotask(() => {
            if (typed.type === 'INIT') {
              const reply: CvWorkerOutboundMessage = {
                type: 'READY',
                requestId: typed.requestId,
              };
              instance.onmessage?.({ data: reply } as MessageEvent);
            } else if (typed.type === 'PROCESS') {
              const reply: CvWorkerOutboundMessage = {
                type: 'RESULT',
                response: {
                  requestId: typed.request.requestId,
                  rawCaptureId: typed.request.rawCapture.id,
                  outputs: [
                    {
                      spreadSide: 'SINGLE',
                      cleanBlob: new Blob([new Uint8Array([1, 2, 3])], {
                        type: 'image/png',
                      }),
                      thumbBlob: new Blob([new Uint8Array([4, 5])], {
                        type: 'image/png',
                      }),
                      widthPx: 2480,
                      heightPx: 3508,
                    },
                  ],
                },
              };
              instance.onmessage?.({ data: reply } as MessageEvent);
            }
          });
        },
        terminate: vi.fn(),
      };
      workerInstance = instance;
      return instance;
    };

    const client = createCvClient({ workerFactory: mockWorkerFactory });
    const progressEvents: CvBatchProgress[] = [];

    const req1: CvProcessRequest = {
      requestId: 'r1',
      rawCapture: makeRawCapture({ id: 'c1' }),
      rawBlob: new Blob([new Uint8Array([10])], { type: 'image/png' }),
      colorMode: 'BW',
    };
    const req2: CvProcessRequest = {
      requestId: 'r2',
      rawCapture: makeRawCapture({ id: 'c2' }),
      rawBlob: new Blob([new Uint8Array([20])], { type: 'image/png' }),
      colorMode: 'GRAYSCALE',
    };

    const results = await client.processBatch([req1, req2], (p) => {
      progressEvents.push(p);
    });

    expect(results).toHaveLength(2);
    expect(results[0].requestId).toBe('r1');
    expect(results[1].requestId).toBe('r2');
    expect(progressEvents).toEqual([
      {
        completed: 1,
        total: 2,
        currentRequestId: 'r1',
        currentRawCaptureId: 'c1',
      },
      {
        completed: 2,
        total: 2,
        currentRequestId: 'r2',
        currentRawCaptureId: 'c2',
      },
    ]);
    expect(posted.map((m) => m.type)).toEqual(['INIT', 'PROCESS', 'PROCESS']);

    client.terminate();
    expect(workerInstance!.terminate).toHaveBeenCalledTimes(1);
    await expect(client.processCapture(req1)).rejects.toThrow(/beëindigd/i);

    // Also test in-flight rejection on terminate()
    let pendingWorker: WorkerLike | null = null;
    const hangingClient = createCvClient({
      workerFactory: () => {
        const w: WorkerLike = {
          onmessage: null,
          onerror: null,
          postMessage: (msg: unknown) => {
            const typed = msg as CvWorkerInboundMessage;
            if (typed.type === 'INIT') {
              queueMicrotask(() => {
                w.onmessage?.({
                  data: { type: 'READY', requestId: typed.requestId },
                } as MessageEvent);
              });
            }
            // Intentionally never reply to PROCESS
          },
          terminate: vi.fn(),
        };
        pendingWorker = w;
        return w;
      },
    });

    const inflight = hangingClient.processCapture(req1);
    await Promise.resolve();
    await Promise.resolve();
    hangingClient.terminate();
    await expect(inflight).rejects.toThrow(/beëindigd/i);
    expect(pendingWorker!.terminate).toHaveBeenCalledTimes(1);

    // Also test real in-process fallback
    const synthetic = await createSkewedPartsSheetPng({
      orientation: 'portrait',
      skewDeg: 15,
    });
    const inProcessClient = createCvClient({ fallbackInProcess: true });
    const inProcessRes = await inProcessClient.processCapture({
      requestId: 'r-inproc',
      rawCapture: makeRawCapture({ id: 'c-inproc', mode: 'PARTS' }),
      rawBlob: synthetic.blob,
      colorMode: 'BW',
    });
    expect(inProcessRes.error).toBeUndefined();
    expect(inProcessRes.outputs[0].widthPx).toBe(2480);
    expect(inProcessRes.outputs[0].heightPx).toBe(3508);
    expect(fetchSpy).not.toHaveBeenCalled();
  }, 30000);

  it('orders tilted perspective-foreshortened quads without corner collapse and canonicalizes inverted quadOverride', async () => {
    const expectedQuad: QuadCorners = [
      { x: 0.3, y: 0.25 },
      { x: 0.48, y: 0.06 },
      { x: 0.78, y: 0.72 },
      { x: 0.42, y: 0.88 },
    ];

    const shuffled = [
      expectedQuad[2],
      expectedQuad[0],
      expectedQuad[3],
      expectedQuad[1],
    ];
    const ordered = orderQuad(shuffled);
    const uniqueKeys = new Set(
      ordered.map((p) => `${p.x.toFixed(4)},${p.y.toFixed(4)}`),
    );
    expect(uniqueKeys.size).toBe(4);
    expect(maxCornerDistance(ordered, expectedQuad)).toBeLessThan(1e-6);

    // Synthesize 1600x1600 dark table with bright tilted perspective quad
    const size = 1600;
    const rgba = new Uint8ClampedArray(size * size * 4);
    const pxCorners = expectedQuad.map((p) => ({
      x: p.x * size,
      y: p.y * size,
    }));

    const isInsideQuad = (x: number, y: number): boolean => {
      let sign = 0;
      for (let i = 0; i < 4; i += 1) {
        const a = pxCorners[i];
        const b = pxCorners[(i + 1) % 4];
        const cross = (b.x - a.x) * (y - a.y) - (b.y - a.y) * (x - a.x);
        const s = cross >= 0 ? 1 : -1;
        if (sign === 0) sign = s;
        else if (sign !== s) return false;
      }
      return true;
    };

    for (let y = 0; y < size; y += 1) {
      for (let x = 0; x < size; x += 1) {
        const off = (y * size + x) * 4;
        if (isInsideQuad(x, y)) {
          rgba[off] = 248;
          rgba[off + 1] = 246;
          rgba[off + 2] = 240;
        } else {
          rgba[off] = 36;
          rgba[off + 1] = 30;
          rgba[off + 2] = 24;
        }
        rgba[off + 3] = 255;
      }
    }

    const cv = await getOpenCv();
    const detected = detectPaperQuad(cv, { width: size, height: size, data: rgba });
    expect(detected).not.toBeNull();
    const detectedUnique = new Set(
      detected!.map((p) => `${p.x.toFixed(4)},${p.y.toFixed(4)}`),
    );
    expect(detectedUnique.size).toBe(4);
    expect(maxCornerDistance(detected!, expectedQuad)).toBeLessThan(0.03);

    // Verify inverted quadOverride [BR, BL, TL, TR] is canonicalized rather than warped upside-down
    const upright = await createSkewedPartsSheetPng({
      orientation: 'portrait',
      skewDeg: 0,
    });
    const [tl, tr, br, bl] = upright.expectedQuad;
    const invertedRes = await processRawCapture({
      requestId: 'req-inverted-override',
      rawCapture: makeRawCapture({ id: 'cap-inv', mode: 'PARTS' }),
      rawBlob: upright.blob,
      colorMode: 'BW',
      quadOverride: [br, bl, tl, tr],
    });
    expect(invertedRes.error).toBeUndefined();
    const clean = await decodePngRgba(invertedRes.outputs[0].cleanBlob);
    const topTitle = meanRegionBrightness(clean, 0.35, 0.088, 0.65, 0.105);
    const botBlank = meanRegionBrightness(clean, 0.35, 0.895, 0.65, 0.912);
    expect(topTitle.pureBlackFrac).toBeGreaterThan(0.85);
    expect(botBlank.pureWhiteFrac).toBeGreaterThan(0.95);
    expect(fetchSpy).not.toHaveBeenCalled();
  }, 30000);

  it('detects and splits a BOOK spread with a deep dark spine gutter (gutterDarkness: 0.10) into LEFT and RIGHT', async () => {
    const spread = await createBookSpreadPng({
      skewDeg: 18,
      seamRatio: 0.48,
      gutterDarkness: 0.1,
      spineCurvePx: 15,
    });

    const res = await processRawCapture({
      requestId: 'req-deep-gutter',
      rawCapture: makeRawCapture({ id: 'cap-deep-gutter', mode: 'BOOK' }),
      rawBlob: spread.blob,
      colorMode: 'BW',
    });

    expect(res.error).toBeUndefined();
    expect(res.outputs).toHaveLength(2);
    expect(res.outputs[0].spreadSide).toBe('LEFT');
    expect(res.outputs[1].spreadSide).toBe('RIGHT');
    expect(res.outputs[0].hasTitleHeader).toBeUndefined();
    expect(res.outputs[1].hasTitleHeader).toBeUndefined();
    expect(res.outputs[0].widthPx).toBe(A4_PORTRAIT_WIDTH);
    expect(res.outputs[0].heightPx).toBe(A4_PORTRAIT_HEIGHT);
    expect(res.outputs[1].widthPx).toBe(A4_PORTRAIT_WIDTH);
    expect(res.outputs[1].heightPx).toBe(A4_PORTRAIT_HEIGHT);

    const leftImg = await decodePngRgba(res.outputs[0].cleanBlob);
    const rightImg = await decodePngRgba(res.outputs[1].cleanBlob);
    const leftTopLeft = meanRegionBrightness(leftImg, 0.1, 0.085, 0.2, 0.125);
    const rightBottomRight = meanRegionBrightness(rightImg, 0.78, 0.85, 0.9, 0.9);
    expect(leftTopLeft.pureBlackFrac).toBeGreaterThan(0.7);
    expect(rightBottomRight.pureBlackFrac).toBeGreaterThan(0.7);
    expect(fetchSpy).not.toHaveBeenCalled();
  }, 35000);

  it('detectSpreadSeamX locks onto an off-center spine shadow at 46.5% despite a sharp 4px barline at 51%', async () => {
    const cv = await getOpenCv();
    const width = 2000;
    const height = 1400;
    const trueSeam = Math.round(width * 0.465); // 930
    const barX = Math.round(width * 0.51); // 1020
    const sigma = 22;

    const spreadMat = new cv.Mat(height, width, cv.CV_8UC1, new cv.Scalar(245));
    try {
      const data = spreadMat.data;
      const yBarStart = Math.floor(height * 0.1);
      const yBarEnd = Math.ceil(height * 0.9);

      for (let y = 0; y < height; y += 1) {
        const rowOff = y * width;
        const inBarY = y >= yBarStart && y < yBarEnd;
        for (let x = Math.round(width * 0.4); x <= Math.round(width * 0.6); x += 1) {
          const dist = Math.abs(x - trueSeam);
          let val = 245 - (245 - 150) * Math.exp(-(dist * dist) / (sigma * sigma));
          if (inBarY && x >= barX - 1 && x <= barX + 2) {
            val = 15;
          }
          data[rowOff + x] = Math.round(val);
        }
      }

      const foundSeam = detectSpreadSeamX(cv, spreadMat);
      expect(Math.abs(foundSeam - trueSeam)).toBeLessThan(30);
    } finally {
      spreadMat.delete();
    }
    expect(fetchSpy).not.toHaveBeenCalled();
  }, 20000);

  it('splits an upright BOOK spread into LEFT and RIGHT before applying rotationOverride: 90 when spreadSideTarget is omitted', async () => {
    const spread = await createBookSpreadPng({ skewDeg: 0 });
    const res = await processRawCapture({
      requestId: 'req-book-rot90',
      rawCapture: makeRawCapture({
        id: 'cap-book-rot90',
        mode: 'BOOK',
        rotationDeg: 0,
      }),
      rawBlob: spread.blob,
      colorMode: 'BW',
      rotationOverride: 90,
    });

    expect(res.error).toBeUndefined();
    expect(res.outputs).toHaveLength(2);
    expect(res.outputs[0].spreadSide).toBe('LEFT');
    expect(res.outputs[1].spreadSide).toBe('RIGHT');
    expect(res.outputs[0].hasTitleHeader).toBeUndefined();
    expect(res.outputs[1].hasTitleHeader).toBeUndefined();
    expect(res.outputs[0].widthPx).toBe(A4_LANDSCAPE_WIDTH);
    expect(res.outputs[0].heightPx).toBe(A4_LANDSCAPE_HEIGHT);
    expect(res.outputs[1].widthPx).toBe(A4_LANDSCAPE_WIDTH);
    expect(res.outputs[1].heightPx).toBe(A4_LANDSCAPE_HEIGHT);
    expect(fetchSpy).not.toHaveBeenCalled();
  }, 35000);

  it('populates hasTitleHeader on PARTS outputs (true for title sheet, false for continuation sheet)', async () => {
    const titleSheet = await createSkewedPartsSheetPng({
      orientation: 'portrait',
      skewDeg: 10,
    });
    const titleRes = await processRawCapture({
      requestId: 'req-title-header',
      rawCapture: makeRawCapture({ id: 'cap-title', mode: 'PARTS' }),
      rawBlob: titleSheet.blob,
      colorMode: 'BW',
    });
    expect(titleRes.error).toBeUndefined();
    expect(titleRes.outputs).toHaveLength(1);
    expect(titleRes.outputs[0].hasTitleHeader).toBe(true);

    // Synthesize a continuation PARTS sheet (immediate 5-line staves near top, no title block)
    const canvasW = 1200;
    const canvasH = 1600;
    const rgba = new Uint8Array(canvasW * canvasH * 4);
    for (let i = 0; i < canvasW * canvasH; i += 1) {
      const off = i * 4;
      rgba[off] = 35;
      rgba[off + 1] = 28;
      rgba[off + 2] = 22;
      rgba[off + 3] = 255;
    }

    const sheetX0 = 150;
    const sheetY0 = 120;
    const sheetW = 900;
    const sheetH = 1273;
    for (let y = sheetY0; y < sheetY0 + sheetH; y += 1) {
      for (let x = sheetX0; x < sheetX0 + sheetW; x += 1) {
        const off = (y * canvasW + x) * 4;
        rgba[off] = 250;
        rgba[off + 1] = 250;
        rgba[off + 2] = 248;
      }
    }

    const staffYs = [0.08, 0.28, 0.48, 0.68];
    const lineGap = Math.round(sheetH * 0.012);
    const staffX0 = sheetX0 + Math.round(sheetW * 0.1);
    const staffX1 = sheetX0 + Math.round(sheetW * 0.9);
    for (const sy of staffYs) {
      const topY = sheetY0 + Math.round(sheetH * sy);
      for (let line = 0; line < 5; line += 1) {
        const ly = topY + line * lineGap;
        for (let y = ly; y < ly + 2; y += 1) {
          for (let x = staffX0; x < staffX1; x += 1) {
            const off = (y * canvasW + x) * 4;
            rgba[off] = 15;
            rgba[off + 1] = 15;
            rgba[off + 2] = 18;
          }
        }
      }
    }

    const continuationBlob = encodeRgbaToPngBlob(rgba, canvasW, canvasH);
    const contRes = await processRawCapture({
      requestId: 'req-cont-header',
      rawCapture: makeRawCapture({ id: 'cap-cont', mode: 'PARTS' }),
      rawBlob: continuationBlob,
      colorMode: 'BW',
    });
    expect(contRes.error).toBeUndefined();
    expect(contRes.outputs).toHaveLength(1);
    expect(contRes.outputs[0].hasTitleHeader).toBe(false);
    expect(fetchSpy).not.toHaveBeenCalled();
  }, 30000);

  it('rejects degenerate quadOverride (collapsed or collinear corners) with a clear Dutch error and empty outputs', async () => {
    const parts = await createSkewedPartsSheetPng({
      orientation: 'portrait',
      skewDeg: 0,
    });

    const collapsedQuad: QuadCorners = [
      { x: 0.5, y: 0.5 },
      { x: 0.5, y: 0.5 },
      { x: 0.5, y: 0.5 },
      { x: 0.5, y: 0.5 },
    ];
    const collinearQuad: QuadCorners = [
      { x: 0.1, y: 0.5 },
      { x: 0.4, y: 0.5 },
      { x: 0.7, y: 0.5 },
      { x: 0.9, y: 0.5 },
    ];
    const concaveQuad: QuadCorners = [
      { x: 0.1, y: 0.1 },
      { x: 0.9, y: 0.1 },
      { x: 0.3, y: 0.3 },
      { x: 0.1, y: 0.9 },
    ];

    expect(isValidManualQuad(collapsedQuad)).toBe(false);
    expect(isValidManualQuad(collinearQuad)).toBe(false);
    expect(isValidManualQuad(concaveQuad)).toBe(false);
    expect(
      isValidManualQuad([
        { x: 0, y: 0 },
        { x: 1, y: 0 },
        { x: 1, y: 1 },
        { x: 0, y: 1 },
      ]),
    ).toBe(true);

    const collapsedRes = await processRawCapture({
      requestId: 'req-collapsed-quad',
      rawCapture: makeRawCapture({ id: 'cap-collapsed', mode: 'PARTS' }),
      rawBlob: parts.blob,
      colorMode: 'BW',
      quadOverride: collapsedQuad,
    });
    expect(collapsedRes.error).toMatch(/Ongeldige|hoekpunten/i);
    expect(collapsedRes.outputs).toEqual([]);

    const collinearRes = await processRawCapture({
      requestId: 'req-collinear-quad',
      rawCapture: makeRawCapture({ id: 'cap-collinear', mode: 'PARTS' }),
      rawBlob: parts.blob,
      colorMode: 'BW',
      quadOverride: collinearQuad,
    });
    expect(collinearRes.error).toMatch(/Ongeldige|hoekpunten/i);
    expect(collinearRes.outputs).toEqual([]);
    expect(fetchSpy).not.toHaveBeenCalled();
  }, 30000);
});
