import type { CV, Mat } from '@techstark/opencv-js';
import { detectHasTitleHeader } from '../ai/localHeuristics';
import type {
  ColorMode,
  CvProcessedOutput,
  CvProcessRequest,
  CvProcessResponse,
  Point2D,
  QuadCorners,
  RotationDeg,
  ScanMode,
  SpreadSide,
} from '../types/scanner';

export const A4_PORTRAIT_WIDTH = 2480;
export const A4_PORTRAIT_HEIGHT = 3508;
export const A4_LANDSCAPE_WIDTH = 3508;
export const A4_LANDSCAPE_HEIGHT = 2480;
export const THUMB_WIDTH_PX = 300;

export type OpenCvNamespace = CV;

export interface RgbaImageData {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

export interface ImageCodec {
  decodeBlob(blob: Blob): Promise<RgbaImageData>;
  encodeRgba(
    image: RgbaImageData,
    mimeType?: 'image/png' | 'image/jpeg',
    quality?: number,
  ): Promise<Blob>;
}

export interface PipelineOptions {
  codec?: ImageCodec;
  cv?: OpenCvNamespace;
}

export interface ProcessRgbaParams {
  mode: ScanMode;
  colorMode: ColorMode;
  detectedQuad?: QuadCorners;
  quadOverride?: QuadCorners;
  spreadSideTarget?: SpreadSide;
  captureRotationDeg?: RotationDeg;
  rotationOverride?: RotationDeg;
}

export interface ProcessedRgbaOutput {
  spreadSide: SpreadSide;
  cleanRgba: RgbaImageData;
  thumbRgba: RgbaImageData;
  widthPx: number;
  heightPx: number;
  detectedQuad: QuadCorners;
  hasTitleHeader?: boolean;
}

interface Deletable {
  delete(): void;
}

class MatTracker {
  private readonly items: Deletable[] = [];

  track<T extends Deletable>(item: T): T {
    this.items.push(item);
    return item;
  }

  dispose(): void {
    for (let i = this.items.length - 1; i >= 0; i -= 1) {
      try {
        this.items[i].delete();
      } catch {
        // Ignore already-disposed OpenCV objects
      }
    }
    this.items.length = 0;
  }
}

let cachedCvPromise: Promise<OpenCvNamespace> | null = null;
let registeredCv: OpenCvNamespace | null = null;

export async function resolveOpenCvModule(
  rawCandidate: unknown,
): Promise<OpenCvNamespace> {
  const candidate = rawCandidate as {
    Mat?: unknown;
    default?: unknown;
    then?: (onfulfilled: (value: OpenCvNamespace) => void) => unknown;
    onRuntimeInitialized?: () => void;
  };

  if (typeof candidate?.Mat === 'function') {
    return candidate as unknown as OpenCvNamespace;
  }

  if (typeof candidate?.then === 'function') {
    const resolved = await (candidate as unknown as Promise<OpenCvNamespace>);
    if (typeof (resolved as unknown as { Mat?: unknown })?.Mat === 'function') {
      return resolved;
    }
  }

  if (candidate?.default && candidate.default !== candidate) {
    return resolveOpenCvModule(candidate.default);
  }

  return new Promise<OpenCvNamespace>((resolve) => {
    const prevCallback = candidate.onRuntimeInitialized;
    candidate.onRuntimeInitialized = () => {
      prevCallback?.();
      resolve(candidate as unknown as OpenCvNamespace);
    };
    if (typeof candidate.Mat === 'function') {
      resolve(candidate as unknown as OpenCvNamespace);
    }
  });
}

export function setDefaultOpenCv(cv: OpenCvNamespace | null): void {
  registeredCv = cv;
  if (cv) {
    cachedCvPromise = Promise.resolve(cv);
  } else {
    cachedCvPromise = null;
  }
}

export async function getOpenCv(): Promise<OpenCvNamespace> {
  if (registeredCv) {
    return registeredCv;
  }
  if (!cachedCvPromise) {
    cachedCvPromise = (async () => {
      const isNode =
        typeof process !== 'undefined' && Boolean(process.versions?.node);
      if (isNode) {
        const nodeModulePkg = 'node:module';
        const mod = (await import(/* @vite-ignore */ nodeModulePkg)) as {
          createRequire: (url: string) => (id: string) => unknown;
        };
        const req = mod.createRequire(import.meta.url);
        const cvRaw = req('@techstark/opencv-js');
        const resolved = await resolveOpenCvModule(cvRaw);
        registeredCv = resolved;
        return resolved;
      }

      throw new Error(
        'OpenCV.js moet via cv.worker.ts of PipelineOptions.cv geïnitialiseerd worden in de browser.',
      );
    })().catch((err) => {
      cachedCvPromise = null;
      throw err;
    });
  }
  return cachedCvPromise;
}

function hasWorkingOffscreenCanvas(): boolean {
  if (
    typeof createImageBitmap !== 'function' ||
    typeof OffscreenCanvas === 'undefined'
  ) {
    return false;
  }
  try {
    const probe = new OffscreenCanvas(1, 1);
    return Boolean(probe.getContext('2d'));
  } catch {
    return false;
  }
}

export function createBrowserImageCodec(): ImageCodec {
  return {
    async decodeBlob(blob: Blob): Promise<RgbaImageData> {
      const bitmap = await createImageBitmap(blob);
      try {
        const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) {
          throw new Error('OffscreenCanvas 2D context is niet beschikbaar.');
        }
        ctx.drawImage(bitmap, 0, 0);
        const imageData = ctx.getImageData(0, 0, bitmap.width, bitmap.height);
        return {
          width: imageData.width,
          height: imageData.height,
          data: imageData.data,
        };
      } finally {
        bitmap.close();
      }
    },

    async encodeRgba(
      image: RgbaImageData,
      mimeType: 'image/png' | 'image/jpeg' = 'image/png',
      quality = 0.92,
    ): Promise<Blob> {
      const canvas = new OffscreenCanvas(image.width, image.height);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) {
        throw new Error('OffscreenCanvas 2D context is niet beschikbaar.');
      }
      const clamped = new Uint8ClampedArray(image.data.length);
      clamped.set(image.data);
      const imageData = new ImageData(clamped, image.width, image.height);
      ctx.putImageData(imageData, 0, 0);
      return canvas.convertToBlob({ type: mimeType, quality });
    },
  };
}

interface SharpLikeInstance {
  ensureAlpha(): SharpLikeInstance;
  raw(): SharpLikeInstance;
  toBuffer(opts: {
    resolveWithObject: true;
  }): Promise<{ data: Uint8Array; info: { width: number; height: number } }>;
  toBuffer(): Promise<Uint8Array>;
  png(opts?: { compressionLevel?: number }): SharpLikeInstance;
  jpeg(opts?: { quality?: number }): SharpLikeInstance;
}

type SharpFactory = (
  input: Uint8Array,
  options?: { raw?: { width: number; height: number; channels: 4 } },
) => SharpLikeInstance;

export function createNodeImageCodec(): ImageCodec {
  let cachedSharp: SharpFactory | null = null;

  async function loadSharp(): Promise<SharpFactory> {
    if (!cachedSharp) {
      const pkg = 'sharp';
      const mod = (await import(/* @vite-ignore */ pkg)) as {
        default?: SharpFactory;
      };
      cachedSharp = (mod.default ?? (mod as unknown as SharpFactory));
    }
    return cachedSharp;
  }

  return {
    async decodeBlob(blob: Blob): Promise<RgbaImageData> {
      const sharp = await loadSharp();
      const buffer = new Uint8Array(await blob.arrayBuffer());
      const { data, info } = await sharp(buffer)
        .ensureAlpha()
        .raw()
        .toBuffer({ resolveWithObject: true });

      return {
        width: info.width,
        height: info.height,
        data: new Uint8ClampedArray(data.buffer, data.byteOffset, data.byteLength),
      };
    },

    async encodeRgba(
      image: RgbaImageData,
      mimeType: 'image/png' | 'image/jpeg' = 'image/png',
      quality = 0.92,
    ): Promise<Blob> {
      const sharp = await loadSharp();
      const rawBytes = new Uint8Array(
        image.data.buffer,
        image.data.byteOffset,
        image.data.byteLength,
      );
      const pipeline = sharp(rawBytes, {
        raw: { width: image.width, height: image.height, channels: 4 },
      });

      const outBuf =
        mimeType === 'image/jpeg'
          ? await pipeline
              .jpeg({ quality: Math.round(Math.min(1, Math.max(0.1, quality)) * 100) })
              .toBuffer()
          : await pipeline.png({ compressionLevel: 6 }).toBuffer();

      return new Blob([Uint8Array.from(outBuf)], { type: mimeType });
    },
  };
}

let customDefaultCodec: ImageCodec | null = null;

export function setDefaultImageCodec(codec: ImageCodec | null): void {
  customDefaultCodec = codec;
}

export function getDefaultImageCodec(): ImageCodec {
  if (customDefaultCodec) {
    return customDefaultCodec;
  }
  return hasWorkingOffscreenCanvas()
    ? createBrowserImageCodec()
    : createNodeImageCodec();
}

function clamp01(val: number): number {
  if (!Number.isFinite(val)) {
    return 0;
  }
  return Math.min(1, Math.max(0, val));
}

function clampQuad(quad: QuadCorners): QuadCorners {
  return [
    { x: clamp01(quad[0].x), y: clamp01(quad[0].y) },
    { x: clamp01(quad[1].x), y: clamp01(quad[1].y) },
    { x: clamp01(quad[2].x), y: clamp01(quad[2].y) },
    { x: clamp01(quad[3].x), y: clamp01(quad[3].y) },
  ];
}

function fullFrameQuad(): QuadCorners {
  return [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 1, y: 1 },
    { x: 0, y: 1 },
  ];
}

function dist2D(a: Point2D, b: Point2D): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function polygonAreaNormalized(pts: readonly Point2D[]): number {
  let sum = 0;
  for (let i = 0; i < pts.length; i += 1) {
    const p1 = pts[i];
    const p2 = pts[(i + 1) % pts.length];
    sum += p1.x * p2.y - p2.x * p1.y;
  }
  return Math.abs(sum) * 0.5;
}

function isConvexQuad(q: QuadCorners): boolean {
  let sign = 0;
  for (let i = 0; i < 4; i += 1) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    const c = q[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) < 1e-6) {
      return false;
    }
    const s = cross > 0 ? 1 : -1;
    if (sign === 0) {
      sign = s;
    } else if (sign !== s) {
      return false;
    }
  }
  return true;
}

function circularAngleDiff(a: number, b: number): number {
  let d = a - b;
  while (d > Math.PI) d -= 2 * Math.PI;
  while (d < -Math.PI) d += 2 * Math.PI;
  return Math.abs(d);
}

export function orderQuad(pts: readonly Point2D[]): QuadCorners {
  if (pts.length !== 4) {
    throw new Error(`orderQuad verwacht 4 punten, ontving ${pts.length}.`);
  }

  let cx = 0;
  let cy = 0;
  for (const p of pts) {
    cx += p.x;
    cy += p.y;
  }
  cx *= 0.25;
  cy *= 0.25;

  // In screen coordinates (y downward), ascending atan2 around the centroid is clockwise
  const withAngles = pts.map((p) => ({
    pt: p,
    angle: Math.atan2(p.y - cy, p.x - cx),
  }));
  withAngles.sort((a, b) => a.angle - b.angle);

  // Cyclically shift so index 0 is the corner closest in angle to top-left (-3*pi/4)
  const targetTlAngle = (-3 * Math.PI) / 4;
  let tlIdx = 0;
  let bestAngleDiff = Infinity;
  let bestSum = Infinity;

  for (let i = 0; i < 4; i += 1) {
    const diff = circularAngleDiff(withAngles[i].angle, targetTlAngle);
    const sum = withAngles[i].pt.x + withAngles[i].pt.y;
    if (
      diff < bestAngleDiff - 1e-6 ||
      (Math.abs(diff - bestAngleDiff) <= 1e-6 && sum < bestSum)
    ) {
      bestAngleDiff = diff;
      bestSum = sum;
      tlIdx = i;
    }
  }

  return clampQuad([
    withAngles[tlIdx].pt,
    withAngles[(tlIdx + 1) % 4].pt,
    withAngles[(tlIdx + 2) % 4].pt,
    withAngles[(tlIdx + 3) % 4].pt,
  ]);
}

function isValidQuad(q: QuadCorners): boolean {
  if (!isConvexQuad(q)) {
    return false;
  }
  const area = polygonAreaNormalized(q);
  if (area < 0.12 || area > 0.995) {
    return false;
  }
  const topW = dist2D(q[0], q[1]);
  const rightH = dist2D(q[1], q[2]);
  const bottomW = dist2D(q[2], q[3]);
  const leftH = dist2D(q[3], q[0]);

  const minSide = Math.min(topW, rightH, bottomW, leftH);
  if (minSide < 0.15) {
    return false;
  }

  const avgW = (topW + bottomW) * 0.5;
  const avgH = (leftH + rightH) * 0.5;
  const aspect = avgW / Math.max(1e-5, avgH);
  return aspect >= 0.3 && aspect <= 3.3;
}

export function isValidManualQuad(q: QuadCorners): boolean {
  if (
    q.length !== 4 ||
    q.some((pt) => !Number.isFinite(pt.x) || !Number.isFinite(pt.y))
  ) {
    return false;
  }
  if (!isConvexQuad(q)) {
    return false;
  }
  const area = polygonAreaNormalized(q);
  if (area < 0.01) {
    return false;
  }
  const minSide = Math.min(
    dist2D(q[0], q[1]),
    dist2D(q[1], q[2]),
    dist2D(q[2], q[3]),
    dist2D(q[3], q[0]),
  );
  return minSide >= 0.05;
}

function matToRgbaImageData(mat: Mat): RgbaImageData {
  const copy = new Uint8ClampedArray(mat.data.length);
  copy.set(mat.data);
  return {
    width: mat.cols,
    height: mat.rows,
    data: copy,
  };
}

function rgbaImageDataToMat(
  cv: OpenCvNamespace,
  rgba: RgbaImageData,
  tracker: MatTracker,
): Mat {
  const mat = tracker.track(new cv.Mat(rgba.height, rgba.width, cv.CV_8UC4));
  mat.data.set(rgba.data);
  return mat;
}

export function detectPaperQuad(
  cv: OpenCvNamespace,
  rgba: RgbaImageData,
): QuadCorners | null {
  if (rgba.width < 16 || rgba.height < 16) {
    return null;
  }

  const tracker = new MatTracker();
  try {
    const srcMat = rgbaImageDataToMat(cv, rgba, tracker);
    const maxDim = 1000;
    const scale = Math.min(1, maxDim / Math.max(rgba.width, rgba.height));
    const workW = Math.max(16, Math.round(rgba.width * scale));
    const workH = Math.max(16, Math.round(rgba.height * scale));

    const smallRgba = tracker.track(new cv.Mat());
    if (scale < 1) {
      cv.resize(
        srcMat,
        smallRgba,
        new cv.Size(workW, workH),
        0,
        0,
        cv.INTER_AREA,
      );
    } else {
      srcMat.copyTo(smallRgba);
    }

    const gray = tracker.track(new cv.Mat());
    cv.cvtColor(smallRgba, gray, cv.COLOR_RGBA2GRAY);

    const blurred = tracker.track(new cv.Mat());
    cv.GaussianBlur(
      gray,
      blurred,
      new cv.Size(5, 5),
      0,
      0,
      cv.BORDER_REPLICATE,
    );

    const closeKernel = tracker.track(
      cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(5, 5)),
    );
    const closed = tracker.track(new cv.Mat());
    cv.morphologyEx(
      blurred,
      closed,
      cv.MORPH_CLOSE,
      closeKernel,
      new cv.Point(-1, -1),
      1,
      cv.BORDER_REPLICATE,
    );

    const dilateKernel = tracker.track(
      cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3)),
    );

    const pass1 = tracker.track(new cv.Mat());
    cv.Canny(closed, pass1, 50, 150);
    cv.dilate(pass1, pass1, dilateKernel);

    const pass2 = tracker.track(new cv.Mat());
    cv.Canny(closed, pass2, 25, 80);
    cv.dilate(pass2, pass2, dilateKernel);

    const pass3 = tracker.track(new cv.Mat());
    cv.threshold(closed, pass3, 0, 255, cv.THRESH_BINARY | cv.THRESH_OTSU);
    // Zero 1px outer border so edge-touching paper yields closed contours
    for (let x = 0; x < workW; x += 1) {
      pass3.data[x] = 0;
      pass3.data[(workH - 1) * workW + x] = 0;
    }
    for (let y = 0; y < workH; y += 1) {
      pass3.data[y * workW] = 0;
      pass3.data[y * workW + (workW - 1)] = 0;
    }

    const passes = [pass1, pass2, pass3];
    const epsilons = [0.008, 0.012, 0.018, 0.025, 0.035, 0.05];
    const workArea = workW * workH;

    let bestQuad: QuadCorners | null = null;
    let bestScore = -1;
    let largestContourArea = 0;
    let largestRectCorners: QuadCorners | null = null;

    const evaluateHullCandidate = (
      hull: Mat,
      hullArea: number,
      passBias: number,
    ): void => {
      if (hullArea < workArea * 0.12 || hullArea >= workArea * 0.995) {
        return;
      }

      if (hullArea > largestContourArea) {
        largestContourArea = hullArea;
        const rotRect = cv.minAreaRect(hull);
        const angleRad = (rotRect.angle * Math.PI) / 180;
        const cosA = Math.cos(angleRad);
        const sinA = Math.sin(angleRad);
        const hw = rotRect.size.width * 0.5;
        const hh = rotRect.size.height * 0.5;
        const cx = rotRect.center.x;
        const cy = rotRect.center.y;
        const boxPts: Point2D[] = [
          { x: (cx - hw * cosA + hh * sinA) / workW, y: (cy - hw * sinA - hh * cosA) / workH },
          { x: (cx + hw * cosA + hh * sinA) / workW, y: (cy + hw * sinA - hh * cosA) / workH },
          { x: (cx + hw * cosA - hh * sinA) / workW, y: (cy + hw * sinA + hh * cosA) / workH },
          { x: (cx - hw * cosA - hh * sinA) / workW, y: (cy - hw * sinA + hh * cosA) / workH },
        ];
        const orderedBox = orderQuad(boxPts);
        if (isValidQuad(orderedBox)) {
          largestRectCorners = orderedBox;
        }
      }

      const peri = cv.arcLength(hull, true);
      for (const eps of epsilons) {
        const approx = tracker.track(new cv.Mat());
        cv.approxPolyDP(hull, approx, eps * peri, true);
        if (approx.rows === 4 && cv.isContourConvex(approx)) {
          const pts: Point2D[] = [];
          for (let r = 0; r < 4; r += 1) {
            const px = approx.data32S[r * 2];
            const py = approx.data32S[r * 2 + 1];
            pts.push({ x: px / workW, y: py / workH });
          }
          const ordered = orderQuad(pts);
          if (isValidQuad(ordered)) {
            const normArea = polygonAreaNormalized(ordered);
            const score = normArea * passBias;
            if (score > bestScore) {
              bestScore = score;
              bestQuad = ordered;
            }
          }
          break;
        }
      }
    };

    for (let passIdx = 0; passIdx < passes.length; passIdx += 1) {
      const mask = passes[passIdx];
      const passBias = passIdx === 0 ? 1.05 : passIdx === 1 ? 1.0 : 0.92;
      const contours = tracker.track(new cv.MatVector());
      const hierarchy = tracker.track(new cv.Mat());
      cv.findContours(
        mask,
        contours,
        hierarchy,
        cv.RETR_EXTERNAL,
        cv.CHAIN_APPROX_SIMPLE,
      );

      const passHulls: Array<{ hull: Mat; area: number }> = [];
      const count = contours.size();
      for (let i = 0; i < count; i += 1) {
        const cnt = tracker.track(contours.get(i));
        const area = cv.contourArea(cnt);
        if (area < workArea * 0.08) {
          continue;
        }

        const hull = tracker.track(new cv.Mat());
        cv.convexHull(cnt, hull, false, true);
        const hullArea = cv.contourArea(hull);
        if (hullArea < workArea * 0.08 || hullArea >= workArea * 0.995) {
          continue;
        }

        evaluateHullCandidate(hull, hullArea, passBias);
        passHulls.push({ hull, area: hullArea });
      }

      // Bridge dark open-book spine gutters by pairing adjacent half-page hulls into full-spread quads
      if (passHulls.length >= 2) {
        passHulls.sort((a, b) => b.area - a.area);
        const topHulls = passHulls.slice(0, 6);
        for (let aIdx = 0; aIdx < topHulls.length; aIdx += 1) {
          for (let bIdx = aIdx + 1; bIdx < topHulls.length; bIdx += 1) {
            const a = topHulls[aIdx];
            const b = topHulls[bIdx];
            if (Math.min(a.area, b.area) / Math.max(a.area, b.area) < 0.45) {
              continue;
            }
            if (a.area + b.area >= workArea * 0.995) {
              continue;
            }

            const aPtCount = a.hull.rows * a.hull.cols;
            const bPtCount = b.hull.rows * b.hull.cols;
            const combinedPts: number[] = [];
            const aData = a.hull.data32S;
            const bData = b.hull.data32S;
            for (let k = 0; k < aPtCount * 2; k += 1) {
              combinedPts.push(aData[k]);
            }
            for (let k = 0; k < bPtCount * 2; k += 1) {
              combinedPts.push(bData[k]);
            }

            const combinedInput = tracker.track(
              cv.matFromArray(aPtCount + bPtCount, 1, cv.CV_32SC2, combinedPts),
            );
            const combinedHull = tracker.track(new cv.Mat());
            cv.convexHull(combinedInput, combinedHull, false, true);
            const combinedArea = cv.contourArea(combinedHull);
            if (combinedArea < workArea * 0.12 || combinedArea >= workArea * 0.995) {
              continue;
            }

            const fillRatio = (a.area + b.area) / combinedArea;
            if (fillRatio < 0.72 || fillRatio > 1.05) {
              continue;
            }

            evaluateHullCandidate(combinedHull, combinedArea, passBias);
          }
        }
      }
    }

    return bestQuad ?? largestRectCorners;
  } finally {
    tracker.dispose();
  }
}

function rotateMatByDeg(
  cv: OpenCvNamespace,
  src: Mat,
  deg: RotationDeg,
  tracker: MatTracker,
): Mat {
  if (deg === 0) {
    const out = tracker.track(new cv.Mat());
    src.copyTo(out);
    return out;
  }
  const dst = tracker.track(new cv.Mat());
  if (deg === 90) {
    cv.rotate(src, dst, cv.ROTATE_90_CLOCKWISE);
  } else if (deg === 180) {
    cv.rotate(src, dst, cv.ROTATE_180);
  } else {
    cv.rotate(src, dst, cv.ROTATE_90_COUNTERCLOCKWISE);
  }
  return dst;
}

export function detectSpreadSeamX(
  cv: OpenCvNamespace,
  spreadGrayMat: Mat,
): number {
  const width = spreadGrayMat.cols;
  const height = spreadGrayMat.rows;
  const xStart = Math.max(1, Math.floor(width * 0.45));
  const xEnd = Math.min(width - 2, Math.ceil(width * 0.55));
  if (xEnd <= xStart || height < 4) {
    return Math.floor(width * 0.5);
  }

  const tracker = new MatTracker();
  try {
    let gray = spreadGrayMat;
    if (!spreadGrayMat.isContinuous()) {
      const cloned = tracker.track(new cv.Mat());
      spreadGrayMat.copyTo(cloned);
      gray = cloned;
    }

    const sobelX = tracker.track(new cv.Mat());
    cv.Sobel(gray, sobelX, cv.CV_16S, 1, 0, 3);
    const absSobel = tracker.track(new cv.Mat());
    cv.convertScaleAbs(sobelX, absSobel);

    const grayData = gray.data;
    const edgeData = absSobel.data;

    const wideRadius = Math.max(8, Math.round(width * 0.012));
    const narrowRadius = Math.max(3, Math.round(width * 0.003));
    const midRadius = Math.max(5, Math.round(width * 0.006));
    const xPadStart = Math.max(0, xStart - wideRadius);
    const xPadEnd = Math.min(width - 1, xEnd + wideRadius);
    const padLen = xPadEnd - xPadStart + 1;

    const fullDarkCol = new Float64Array(padLen);
    const marginDarkCol = new Float64Array(padLen);
    const marginEdgeCol = new Float64Array(padLen);

    const numBands = 10;
    const bandDarkCols: Float64Array[] = [];
    for (let b = 0; b < numBands; b += 1) {
      bandDarkCols.push(new Float64Array(padLen));
    }
    const bandCounts = new Int32Array(numBands);

    const topMarginStart = Math.min(height - 1, Math.floor(height * 0.01));
    const topMarginEnd = Math.max(topMarginStart + 1, Math.floor(height * 0.08));
    const botMarginStart = Math.max(topMarginEnd, Math.floor(height * 0.92));
    const botMarginEnd = Math.max(botMarginStart + 1, Math.ceil(height * 0.99));
    let marginRows = 0;

    for (let y = 0; y < height; y += 1) {
      const rowOff = y * width;
      const inMargin =
        (y >= topMarginStart && y < topMarginEnd) ||
        (y >= botMarginStart && y < botMarginEnd);
      const bandIdx = Math.min(
        numBands - 1,
        Math.floor((y * numBands) / height),
      );
      bandCounts[bandIdx] += 1;
      if (inMargin) {
        marginRows += 1;
      }

      const bandArr = bandDarkCols[bandIdx];
      for (let x = xPadStart; x <= xPadEnd; x += 1) {
        const pIdx = x - xPadStart;
        const dark = 255 - grayData[rowOff + x];
        fullDarkCol[pIdx] += dark;
        bandArr[pIdx] += dark;
        if (inMargin) {
          marginDarkCol[pIdx] += dark;
          marginEdgeCol[pIdx] += edgeData[rowOff + x];
        }
      }
    }

    for (let i = 0; i < padLen; i += 1) {
      fullDarkCol[i] /= height;
      if (marginRows > 0) {
        marginDarkCol[i] /= marginRows;
        marginEdgeCol[i] /= marginRows;
      }
    }
    for (let b = 0; b < numBands; b += 1) {
      const cnt = Math.max(1, bandCounts[b]);
      const bandArr = bandDarkCols[b];
      for (let i = 0; i < padLen; i += 1) {
        bandArr[i] /= cnt;
      }
    }

    const len = xEnd - xStart + 1;
    const wideDark = new Float64Array(len);
    const marginDark = new Float64Array(len);
    const marginEdge = new Float64Array(len);
    const continuityDark = new Float64Array(len);

    let minWide = Infinity;
    let maxWide = -Infinity;
    let minMarginD = Infinity;
    let maxMarginD = -Infinity;
    let minMarginE = Infinity;
    let maxMarginE = -Infinity;
    let minCont = Infinity;
    let maxCont = -Infinity;

    const bandVals = new Float64Array(numBands);

    for (let x = xStart; x <= xEnd; x += 1) {
      const idx = x - xStart;

      let wSum = 0;
      let wCnt = 0;
      const wx0 = Math.max(xPadStart, x - wideRadius);
      const wx1 = Math.min(xPadEnd, x + wideRadius);
      for (let xx = wx0; xx <= wx1; xx += 1) {
        wSum += fullDarkCol[xx - xPadStart];
        wCnt += 1;
      }
      const wVal = wSum / wCnt;
      wideDark[idx] = wVal;
      if (wVal < minWide) minWide = wVal;
      if (wVal > maxWide) maxWide = wVal;

      let mdSum = 0;
      let meSum = 0;
      let mCnt = 0;
      const nx0 = Math.max(xPadStart, x - narrowRadius);
      const nx1 = Math.min(xPadEnd, x + narrowRadius);
      for (let xx = nx0; xx <= nx1; xx += 1) {
        const pIdx = xx - xPadStart;
        mdSum += marginDarkCol[pIdx];
        meSum += marginEdgeCol[pIdx];
        mCnt += 1;
      }
      const mdVal = mdSum / mCnt;
      const meVal = meSum / mCnt;
      marginDark[idx] = mdVal;
      marginEdge[idx] = meVal;
      if (mdVal < minMarginD) minMarginD = mdVal;
      if (mdVal > maxMarginD) maxMarginD = mdVal;
      if (meVal < minMarginE) minMarginE = meVal;
      if (meVal > maxMarginE) maxMarginE = meVal;

      const mx0 = Math.max(xPadStart, x - midRadius);
      const mx1 = Math.min(xPadEnd, x + midRadius);
      const mSpan = mx1 - mx0 + 1;
      for (let b = 0; b < numBands; b += 1) {
        const bandArr = bandDarkCols[b];
        let bSum = 0;
        for (let xx = mx0; xx <= mx1; xx += 1) {
          bSum += bandArr[xx - xPadStart];
        }
        bandVals[b] = bSum / mSpan;
      }
      bandVals.sort();
      // 2nd smallest band rejects ink lines absent from top & bottom paper margins while tolerating 1 noisy edge
      const cVal = bandVals[1];
      continuityDark[idx] = cVal;
      if (cVal < minCont) minCont = cVal;
      if (cVal > maxCont) maxCont = cVal;
    }

    const wideRange = Math.max(4.0, maxWide - minWide);
    const marginDRange = Math.max(4.0, maxMarginD - minMarginD);
    const marginERange = Math.max(4.0, maxMarginE - minMarginE);
    const contRange = Math.max(4.0, maxCont - minCont);
    const center = width * 0.5;
    const halfWindow = Math.max(1, width * 0.05);

    let bestX = Math.round(center);
    let bestScore = -Infinity;

    for (let x = xStart; x <= xEnd; x += 1) {
      const idx = x - xStart;
      const normWide = (wideDark[idx] - minWide) / wideRange;
      const normMarginD = (marginDark[idx] - minMarginD) / marginDRange;
      const normMarginE = (marginEdge[idx] - minMarginE) / marginERange;
      const normCont = (continuityDark[idx] - minCont) / contRange;
      const centerPrior = 1 - Math.min(1, Math.abs(x - center) / halfWindow);

      const score =
        0.35 * normWide +
        0.35 * normMarginD +
        0.15 * normCont +
        0.1 * normMarginE +
        0.05 * centerPrior;
      if (score > bestScore) {
        bestScore = score;
        bestX = x;
      }
    }

    return bestX;
  } finally {
    tracker.dispose();
  }
}

function pearsonCorrelation(a: Float64Array, b: Float64Array, shiftY: number): number {
  const n = a.length;
  const start = Math.max(0, -shiftY);
  const end = Math.min(n, n - shiftY);
  const count = end - start;
  if (count < 32) {
    return 0;
  }

  let sumA = 0;
  let sumB = 0;
  for (let y = start; y < end; y += 1) {
    sumA += a[y];
    sumB += b[y + shiftY];
  }
  const meanA = sumA / count;
  const meanB = sumB / count;

  let num = 0;
  let denA = 0;
  let denB = 0;
  for (let y = start; y < end; y += 1) {
    const da = a[y] - meanA;
    const db = b[y + shiftY] - meanB;
    num += da * db;
    denA += da * da;
    denB += db * db;
  }
  const denom = Math.sqrt(denA * denB);
  return denom > 1e-6 ? num / denom : 0;
}

function correctSpineCurvature(
  cv: OpenCvNamespace,
  pageMat: Mat,
  gutterEdge: 'LEFT' | 'RIGHT',
  tracker: MatTracker,
): Mat {
  const width = pageMat.cols;
  const height = pageMat.rows;

  const gray = tracker.track(new cv.Mat());
  cv.cvtColor(pageMat, gray, cv.COLOR_RGBA2GRAY);

  // Estimate curvature at 0.5x scale for speed
  const estW = Math.max(64, Math.round(width * 0.5));
  const estH = Math.max(64, Math.round(height * 0.5));
  const smallGray = tracker.track(new cv.Mat());
  cv.resize(gray, smallGray, new cv.Size(estW, estH), 0, 0, cv.INTER_AREA);

  const sobelY = tracker.track(new cv.Mat());
  cv.Sobel(smallGray, sobelY, cv.CV_16S, 0, 1, 3);
  const absY = tracker.track(new cv.Mat());
  cv.convertScaleAbs(sobelY, absY);

  const refStart = Math.round(estW * 0.28);
  const refEnd = Math.round(estW * 0.46);
  const gutterInnerStart = Math.round(estW * 0.04);
  const gutterInnerEnd = Math.round(estW * 0.16);

  const refProfile = new Float64Array(estH);
  const innerProfile = new Float64Array(estH);
  const data = absY.data;

  let totalEnergy = 0;
  for (let y = 0; y < estH; y += 1) {
    const rowOff = y * estW;
    let refSum = 0;
    let refCnt = 0;
    for (let d = refStart; d < refEnd; d += 1) {
      const x = gutterEdge === 'LEFT' ? d : estW - 1 - d;
      refSum += data[rowOff + x];
      refCnt += 1;
    }
    const rVal = refCnt > 0 ? refSum / refCnt : 0;
    refProfile[y] = rVal;

    let inSum = 0;
    let inCnt = 0;
    for (let d = gutterInnerStart; d < gutterInnerEnd; d += 1) {
      const x = gutterEdge === 'LEFT' ? d : estW - 1 - d;
      inSum += data[rowOff + x];
      inCnt += 1;
    }
    const iVal = inCnt > 0 ? inSum / inCnt : 0;
    innerProfile[y] = iVal;
    totalEnergy += rVal + iVal;
  }

  if (totalEnergy < estH * 2) {
    const unchanged = tracker.track(new cv.Mat());
    pageMat.copyTo(unchanged);
    return unchanged;
  }

  // Mean distance from gutter in inner band is ~0.10*estW, R = 0.24*estW -> factor = (1 - 0.10/0.24)^2 = 0.340
  const meanInnerFactor = Math.pow(1 - 0.1 / 0.24, 2);
  const zeroCorr = pearsonCorrelation(refProfile, innerProfile, 0);

  let bestShiftEst = 0;
  let bestCorr = zeroCorr;
  const maxShiftEst = Math.round(45 * 0.5 * meanInnerFactor);

  for (let s = -maxShiftEst; s <= maxShiftEst; s += 1) {
    if (s === 0) continue;
    const c = pearsonCorrelation(refProfile, innerProfile, s);
    if (c > bestCorr) {
      bestCorr = c;
      bestShiftEst = s;
    }
  }

  if (bestCorr <= zeroCorr + 0.02 || bestCorr <= 0.35 || bestShiftEst === 0) {
    const unchanged = tracker.track(new cv.Mat());
    pageMat.copyTo(unchanged);
    return unchanged;
  }

  const rawAmplitude = (bestShiftEst / 0.5) / meanInnerFactor;
  const amplitudePx = Math.max(-45, Math.min(45, rawAmplitude));
  if (Math.abs(amplitudePx) < 2) {
    const unchanged = tracker.track(new cv.Mat());
    pageMat.copyTo(unchanged);
    return unchanged;
  }

  const radiusPx = width * 0.24;
  const rowShiftX = new Float32Array(width);
  const rowDy = new Float32Array(width);
  for (let x = 0; x < width; x += 1) {
    rowShiftX[x] = x;
    const distFromGutter = gutterEdge === 'LEFT' ? x : width - 1 - x;
    if (distFromGutter < radiusPx) {
      const t = 1 - distFromGutter / radiusPx;
      rowDy[x] = amplitudePx * t * t;
    } else {
      rowDy[x] = 0;
    }
  }

  const mapX = tracker.track(new cv.Mat(height, width, cv.CV_32FC1));
  const mapY = tracker.track(new cv.Mat(height, width, cv.CV_32FC1));
  const mapXData = mapX.data32F;
  const mapYData = mapY.data32F;

  for (let y = 0; y < height; y += 1) {
    const rowOff = y * width;
    mapXData.set(rowShiftX, rowOff);
    for (let x = 0; x < width; x += 1) {
      mapYData[rowOff + x] = y + rowDy[x];
    }
  }

  const remapped = tracker.track(new cv.Mat());
  cv.remap(
    pageMat,
    remapped,
    mapX,
    mapY,
    cv.INTER_LINEAR,
    cv.BORDER_REPLICATE,
  );
  return remapped;
}

function enhancePageMat(
  cv: OpenCvNamespace,
  rgbaMat: Mat,
  colorMode: ColorMode,
  tracker: MatTracker,
): { rgbaMat: Mat; grayMat: Mat } {
  const width = rgbaMat.cols;
  const height = rgbaMat.rows;

  const gray = tracker.track(new cv.Mat());
  cv.cvtColor(rgbaMat, gray, cv.COLOR_RGBA2GRAY);

  const smallW = Math.max(16, Math.round(width * 0.125));
  const smallH = Math.max(16, Math.round(height * 0.125));

  const smallGray = tracker.track(new cv.Mat());
  cv.resize(gray, smallGray, new cv.Size(smallW, smallH), 0, 0, cv.INTER_AREA);

  const fineKernel = tracker.track(
    cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(11, 11)),
  );
  const fineClosed = tracker.track(new cv.Mat());
  cv.morphologyEx(
    smallGray,
    fineClosed,
    cv.MORPH_CLOSE,
    fineKernel,
    new cv.Point(-1, -1),
    1,
    cv.BORDER_REPLICATE,
  );

  const fineBlurred = tracker.track(new cv.Mat());
  cv.GaussianBlur(
    fineClosed,
    fineBlurred,
    new cv.Size(9, 9),
    0,
    0,
    cv.BORDER_REPLICATE,
  );

  // Coarse scale (0.0625x with 25x25 kernel -> ~400 px effective diameter) bridges large solid title blocks
  // so their interiors are not treated as local background illumination.
  const coarseW = Math.max(12, Math.round(width * 0.0625));
  const coarseH = Math.max(12, Math.round(height * 0.0625));
  const coarseGray = tracker.track(new cv.Mat());
  cv.resize(gray, coarseGray, new cv.Size(coarseW, coarseH), 0, 0, cv.INTER_AREA);

  const coarseKernel = tracker.track(
    cv.getStructuringElement(cv.MORPH_ELLIPSE, new cv.Size(25, 25)),
  );
  const coarseClosed = tracker.track(new cv.Mat());
  cv.morphologyEx(
    coarseGray,
    coarseClosed,
    cv.MORPH_CLOSE,
    coarseKernel,
    new cv.Point(-1, -1),
    1,
    cv.BORDER_REPLICATE,
  );

  const coarseBlurred = tracker.track(new cv.Mat());
  cv.GaussianBlur(
    coarseClosed,
    coarseBlurred,
    new cv.Size(15, 15),
    0,
    0,
    cv.BORDER_REPLICATE,
  );

  const fineFull = tracker.track(new cv.Mat());
  cv.resize(fineBlurred, fineFull, new cv.Size(width, height), 0, 0, cv.INTER_LINEAR);

  const coarseFull = tracker.track(new cv.Mat());
  cv.resize(coarseBlurred, coarseFull, new cv.Size(width, height), 0, 0, cv.INTER_LINEAR);

  const coarseHalf = tracker.track(new cv.Mat());
  coarseFull.convertTo(coarseHalf, cv.CV_8UC1, 0.55, 0);

  const bgFull = tracker.track(new cv.Mat());
  cv.max(fineFull, coarseHalf, bgFull);

  // Prevent division by zero on pitch-black edges
  const minBgFloor = tracker.track(new cv.Mat(height, width, cv.CV_8UC1, new cv.Scalar(4)));
  const safeBg = tracker.track(new cv.Mat());
  cv.max(bgFull, minBgFloor, safeBg);

  const norm = tracker.track(new cv.Mat());
  cv.divide(gray, safeBg, norm, 255.0);

  const finalGray = tracker.track(new cv.Mat());
  if (colorMode === 'BW') {
    const adaptive = tracker.track(new cv.Mat());
    cv.adaptiveThreshold(
      norm,
      adaptive,
      255,
      cv.ADAPTIVE_THRESH_GAUSSIAN_C,
      cv.THRESH_BINARY,
      35,
      16,
    );

    const darkLock = tracker.track(new cv.Mat());
    cv.threshold(norm, darkLock, 165, 255, cv.THRESH_BINARY);

    const whiteFloor = tracker.track(new cv.Mat());
    cv.threshold(norm, whiteFloor, 224, 255, cv.THRESH_BINARY);

    const combined = tracker.track(new cv.Mat());
    cv.bitwise_and(adaptive, darkLock, combined);
    cv.bitwise_or(combined, whiteFloor, finalGray);
  } else {
    const alpha = 255 / (242 - 20);
    const beta = -20 * alpha;
    norm.convertTo(finalGray, cv.CV_8UC1, alpha, beta);
  }

  const outRgba = tracker.track(new cv.Mat());
  cv.cvtColor(finalGray, outRgba, cv.COLOR_GRAY2RGBA);
  return { rgbaMat: outRgba, grayMat: finalGray };
}

function detectHasTitleHeaderFromGrayMat(grayMat: Mat): boolean {
  const width = grayMat.cols;
  const height = grayMat.rows;
  if (width <= 0 || height <= 0) {
    return false;
  }

  const topEnd = Math.max(1, Math.floor(height * 0.25));
  const minX = Math.ceil(0.02 * width);
  const maxX = Math.ceil(0.98 * width);
  const minY = Math.ceil(0.02 * height);
  const maxY = Math.min(topEnd, Math.ceil(0.98 * height));

  const grayBuf = new Uint8Array(width * height).fill(255);
  if (maxX > minX && maxY > minY) {
    const src = grayMat.data;
    for (let y = minY; y < maxY; y += 1) {
      const rowBase = y * width;
      grayBuf.set(src.subarray(rowBase + minX, rowBase + maxX), rowBase + minX);
    }
  }

  return detectHasTitleHeader(grayBuf, width, height);
}

function makeThumbnailRgba(
  cv: OpenCvNamespace,
  cleanRgbaMat: Mat,
  tracker: MatTracker,
): RgbaImageData {
  const thumbW = THUMB_WIDTH_PX;
  const thumbH = Math.max(
    1,
    Math.round((THUMB_WIDTH_PX * cleanRgbaMat.rows) / cleanRgbaMat.cols),
  );
  const thumbMat = tracker.track(new cv.Mat());
  cv.resize(
    cleanRgbaMat,
    thumbMat,
    new cv.Size(thumbW, thumbH),
    0,
    0,
    cv.INTER_AREA,
  );
  return matToRgbaImageData(thumbMat);
}

export function processRgbaDocument(
  cv: OpenCvNamespace,
  rgba: RgbaImageData,
  params: ProcessRgbaParams,
): ProcessedRgbaOutput[] {
  const tracker = new MatTracker();
  try {
    const srcMat = rgbaImageDataToMat(cv, rgba, tracker);
    let detected: QuadCorners;
    if (params.quadOverride) {
      if (
        params.quadOverride.some(
          (pt) => !Number.isFinite(pt.x) || !Number.isFinite(pt.y),
        )
      ) {
        throw new Error('Ongeldige of samengevallen hoekpunten geselecteerd.');
      }
      const clamped = clampQuad(params.quadOverride);
      const ordered = orderQuad(clamped);
      if (!isValidManualQuad(ordered)) {
        throw new Error('Ongeldige of samengevallen hoekpunten geselecteerd.');
      }
      detected = ordered;
    } else {
      const fallback = params.detectedQuad ? clampQuad(params.detectedQuad) : null;
      const orderedFallback = fallback ? orderQuad(fallback) : null;
      detected =
        detectPaperQuad(cv, rgba) ??
        (orderedFallback && isConvexQuad(orderedFallback)
          ? orderedFallback
          : fallback ?? fullFrameQuad());
    }

    const srcW = rgba.width;
    const srcH = rgba.height;
    const srcPtsPx = [
      detected[0].x * srcW,
      detected[0].y * srcH,
      detected[1].x * srcW,
      detected[1].y * srcH,
      detected[2].x * srcW,
      detected[2].y * srcH,
      detected[3].x * srcW,
      detected[3].y * srcH,
    ];

    const topW = Math.hypot(srcPtsPx[2] - srcPtsPx[0], srcPtsPx[3] - srcPtsPx[1]);
    const bottomW = Math.hypot(srcPtsPx[4] - srcPtsPx[6], srcPtsPx[5] - srcPtsPx[7]);
    const leftH = Math.hypot(srcPtsPx[6] - srcPtsPx[0], srcPtsPx[7] - srcPtsPx[1]);
    const rightH = Math.hypot(srcPtsPx[4] - srcPtsPx[2], srcPtsPx[5] - srcPtsPx[3]);
    const avgW = (topW + bottomW) * 0.5;
    const avgH = (leftH + rightH) * 0.5;

    const captureRot: RotationDeg = params.captureRotationDeg ?? 0;
    const targetRot: RotationDeg = params.rotationOverride ?? captureRot;
    const splitBookOrientation =
      params.mode === 'BOOK' && params.spreadSideTarget !== 'SINGLE';
    const orientRot: RotationDeg = splitBookOrientation ? captureRot : targetRot;

    let warpW: number;
    let warpH: number;

    if (params.mode === 'BOOK') {
      if (avgW > avgH * 1.05) {
        if (avgW >= 3200) {
          warpW = A4_PORTRAIT_WIDTH * 2;
          warpH = A4_PORTRAIT_HEIGHT;
        } else {
          warpW = A4_LANDSCAPE_WIDTH;
          warpH = A4_LANDSCAPE_HEIGHT;
        }
      } else if (
        avgH > avgW * 1.05 &&
        (orientRot === 90 || orientRot === 270)
      ) {
        if (avgH >= 3200) {
          warpW = A4_PORTRAIT_HEIGHT;
          warpH = A4_PORTRAIT_WIDTH * 2;
        } else {
          warpW = A4_LANDSCAPE_HEIGHT;
          warpH = A4_LANDSCAPE_WIDTH;
        }
      } else {
        warpW = A4_PORTRAIT_WIDTH;
        warpH = A4_PORTRAIT_HEIGHT;
      }
    } else {
      if (avgW > avgH) {
        warpW = A4_LANDSCAPE_WIDTH;
        warpH = A4_LANDSCAPE_HEIGHT;
      } else {
        warpW = A4_PORTRAIT_WIDTH;
        warpH = A4_PORTRAIT_HEIGHT;
      }
    }

    const srcTri = tracker.track(cv.matFromArray(4, 1, cv.CV_32FC2, srcPtsPx));
    const dstTri = tracker.track(
      cv.matFromArray(4, 1, cv.CV_32FC2, [
        0,
        0,
        warpW,
        0,
        warpW,
        warpH,
        0,
        warpH,
      ]),
    );

    const transform = tracker.track(cv.getPerspectiveTransform(srcTri, dstTri));
    const warped = tracker.track(new cv.Mat());
    cv.warpPerspective(
      srcMat,
      warped,
      transform,
      new cv.Size(warpW, warpH),
      cv.INTER_LINEAR,
      cv.BORDER_REPLICATE,
    );

    const oriented = rotateMatByDeg(cv, warped, orientRot, tracker);

    if (
      params.mode === 'BOOK' &&
      oriented.cols > oriented.rows &&
      params.spreadSideTarget !== 'SINGLE'
    ) {
      const spreadGray = tracker.track(new cv.Mat());
      cv.cvtColor(oriented, spreadGray, cv.COLOR_RGBA2GRAY);
      const seamX = detectSpreadSeamX(cv, spreadGray);

      const leftRect = new cv.Rect(0, 0, seamX, oriented.rows);
      const rightRect = new cv.Rect(
        seamX,
        0,
        oriented.cols - seamX,
        oriented.rows,
      );

      const sidesToProduce: Array<{
        side: 'LEFT' | 'RIGHT';
        rect: InstanceType<OpenCvNamespace['Rect']>;
        gutterEdge: 'LEFT' | 'RIGHT';
      }> = [];

      if (!params.spreadSideTarget || params.spreadSideTarget === 'LEFT') {
        sidesToProduce.push({
          side: 'LEFT',
          rect: leftRect,
          gutterEdge: 'RIGHT',
        });
      }
      if (!params.spreadSideTarget || params.spreadSideTarget === 'RIGHT') {
        sidesToProduce.push({
          side: 'RIGHT',
          rect: rightRect,
          gutterEdge: 'LEFT',
        });
      }

      const deltaRot: RotationDeg = splitBookOrientation
        ? (((targetRot - captureRot + 360) % 360) as RotationDeg)
        : 0;

      const results: ProcessedRgbaOutput[] = [];
      for (const item of sidesToProduce) {
        const sideTracker = new MatTracker();
        try {
          const halfRoi = sideTracker.track(oriented.roi(item.rect));
          const resizedHalf = sideTracker.track(new cv.Mat());
          cv.resize(
            halfRoi,
            resizedHalf,
            new cv.Size(A4_PORTRAIT_WIDTH, A4_PORTRAIT_HEIGHT),
            0,
            0,
            cv.INTER_CUBIC,
          );

          const uncurved = correctSpineCurvature(
            cv,
            resizedHalf,
            item.gutterEdge,
            sideTracker,
          );
          const { rgbaMat: enhanced } = enhancePageMat(
            cv,
            uncurved,
            params.colorMode,
            sideTracker,
          );
          const finalPage = rotateMatByDeg(cv, enhanced, deltaRot, sideTracker);
          const cleanRgba = matToRgbaImageData(finalPage);
          const thumbRgba = makeThumbnailRgba(cv, finalPage, sideTracker);

          results.push({
            spreadSide: item.side,
            cleanRgba,
            thumbRgba,
            widthPx: finalPage.cols,
            heightPx: finalPage.rows,
            detectedQuad: detected,
          });
        } finally {
          sideTracker.dispose();
        }
      }

      return results;
    }

    // Single page (PARTS, portrait BOOK, or spreadSideTarget === 'SINGLE')
    let singleMat = oriented;
    if (splitBookOrientation) {
      const deltaRot = (((targetRot - captureRot + 360) % 360) as RotationDeg);
      singleMat = rotateMatByDeg(cv, oriented, deltaRot, tracker);
    }

    const targetW =
      singleMat.cols > singleMat.rows
        ? A4_LANDSCAPE_WIDTH
        : A4_PORTRAIT_WIDTH;
    const targetH =
      singleMat.cols > singleMat.rows
        ? A4_LANDSCAPE_HEIGHT
        : A4_PORTRAIT_HEIGHT;

    let sizedMat = singleMat;
    if (singleMat.cols !== targetW || singleMat.rows !== targetH) {
      sizedMat = tracker.track(new cv.Mat());
      cv.resize(
        singleMat,
        sizedMat,
        new cv.Size(targetW, targetH),
        0,
        0,
        cv.INTER_CUBIC,
      );
    }

    const { rgbaMat: enhanced, grayMat: finalGray } = enhancePageMat(
      cv,
      sizedMat,
      params.colorMode,
      tracker,
    );
    const cleanRgba = matToRgbaImageData(enhanced);
    const thumbRgba = makeThumbnailRgba(cv, enhanced, tracker);
    const hasTitleHeader =
      params.mode === 'PARTS'
        ? detectHasTitleHeaderFromGrayMat(finalGray)
        : undefined;

    return [
      {
        spreadSide: 'SINGLE',
        cleanRgba,
        thumbRgba,
        widthPx: enhanced.cols,
        heightPx: enhanced.rows,
        detectedQuad: detected,
        ...(hasTitleHeader !== undefined ? { hasTitleHeader } : {}),
      },
    ];
  } finally {
    tracker.dispose();
  }
}

export async function processRawCapture(
  request: CvProcessRequest,
  options?: PipelineOptions,
): Promise<CvProcessResponse> {
  try {
    if (!request.rawBlob || typeof request.rawBlob.arrayBuffer !== 'function') {
      return {
        requestId: request.requestId,
        rawCaptureId: request.rawCapture.id,
        outputs: [],
        error: 'Ongeldige invoer: rawBlob ontbreekt.',
      };
    }

    const cv = options?.cv ?? (await getOpenCv());
    const codec = options?.codec ?? getDefaultImageCodec();
    const rgba = await codec.decodeBlob(request.rawBlob);

    const processed = processRgbaDocument(cv, rgba, {
      mode: request.rawCapture.mode,
      colorMode: request.colorMode,
      detectedQuad: request.rawCapture.detectedQuad,
      quadOverride: request.quadOverride,
      spreadSideTarget: request.spreadSideTarget,
      captureRotationDeg: request.rawCapture.rotationDeg,
      rotationOverride: request.rotationOverride,
    });

    const outputs: CvProcessedOutput[] = [];
    for (const page of processed) {
      const cleanBlob = await codec.encodeRgba(page.cleanRgba, 'image/png');
      const thumbBlob = await codec.encodeRgba(page.thumbRgba, 'image/png');
      outputs.push({
        spreadSide: page.spreadSide,
        cleanBlob,
        thumbBlob,
        widthPx: page.widthPx,
        heightPx: page.heightPx,
        detectedQuad: page.detectedQuad,
        ...(page.hasTitleHeader !== undefined
          ? { hasTitleHeader: page.hasTitleHeader }
          : {}),
      });
    }

    return {
      requestId: request.requestId,
      rawCaptureId: request.rawCapture.id,
      outputs,
    };
  } catch (err) {
    const message =
      err instanceof Error ? err.message : 'Onbekende fout in CV-pipeline.';
    return {
      requestId: request.requestId,
      rawCaptureId: request.rawCapture.id,
      outputs: [],
      error: message,
    };
  }
}

export const processCapture = processRawCapture;
