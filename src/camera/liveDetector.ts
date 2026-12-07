import type {
  AutoScanConfig,
  AutoScanState,
  LiveDetectionResult,
  Point2D,
  QuadCorners,
  ScanMode,
} from '../types/scanner';

export const LIVE_DETECTOR_WIDTH = 160;
export const LIVE_DETECTOR_HEIGHT = 220;
export const LIVE_DETECTOR_INTERVAL_MS = 150;
export const DEFAULT_STABILIZATION_MS = 700;
export const DEFAULT_MOTION_SENSITIVITY = 0.5;
export const DEFAULT_CHANGE_THRESHOLD = 0.12;

export const DEFAULT_AUTO_SCAN_CONFIG: AutoScanConfig = {
  enabled: false,
  stabilizationMs: DEFAULT_STABILIZATION_MS,
  motionSensitivity: DEFAULT_MOTION_SENSITIVITY,
  changeThreshold: DEFAULT_CHANGE_THRESHOLD,
};

export interface QuadDetectionOutput {
  quad: QuadCorners | null;
  confidence: number;
  /**
   * Spread-relatieve genormaliseerde naadpositie in `[0.45, 0.55]` tussen de
   * linkerrand (`TL`/`BL`, `0.0`) en rechterrand (`TR`/`BR`, `1.0`) van de
   * gedetecteerde `BOOK`-vierhoek. Gelijk aan genormaliseerde beeld-X wanneer de
   * spread gecentreerd is, en blijft nauwkeurig bij verschoven of gekantelde spreads.
   */
  seamXNormalized?: number;
}

export interface AutoScanStepResult extends LiveDetectionResult {
  triggered: boolean;
}

export interface LiveDetectorOptions {
  intervalMs?: number;
  width?: number;
  height?: number;
  createCanvas?: () => HTMLCanvasElement;
  readFrameRgba?: (
    videoEl: HTMLVideoElement,
    width: number,
    height: number,
  ) => Uint8ClampedArray | null;
  now?: () => number;
}

interface LineEquation {
  a: number;
  b: number;
  c: number;
}

const THUMB_W = 40;
const THUMB_H = 55;
const GRID_SIZE = 4;

function clamp(value: number, min: number, max: number): number {
  return value < min ? min : value > max ? max : value;
}

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function computeOtsuThreshold(hist: Int32Array, totalCount: number): {
  threshold: number;
  meanDark: number;
  meanBright: number;
} {
  if (totalCount <= 0) {
    return { threshold: 128, meanDark: 0, meanBright: 255 };
  }

  let totalSum = 0;
  for (let i = 0; i < 256; i += 1) {
    totalSum += i * hist[i];
  }

  let weightBg = 0;
  let sumBg = 0;
  let bestVar = -1;
  let bestThreshold = 128;
  let bestMeanDark = 0;
  let bestMeanBright = 255;

  for (let t = 0; t < 256; t += 1) {
    weightBg += hist[t];
    if (weightBg === 0) {
      continue;
    }
    const weightFg = totalCount - weightBg;
    if (weightFg === 0) {
      break;
    }

    sumBg += t * hist[t];
    const meanBg = sumBg / weightBg;
    const meanFg = (totalSum - sumBg) / weightFg;
    const diff = meanBg - meanFg;
    const betweenVar = weightBg * weightFg * diff * diff;

    if (betweenVar > bestVar) {
      bestVar = betweenVar;
      bestThreshold = t;
      bestMeanDark = meanBg;
      bestMeanBright = meanFg;
    }
  }

  return {
    threshold: bestThreshold,
    meanDark: bestMeanDark,
    meanBright: bestMeanBright,
  };
}

function findHistogramQuantile(
  hist: Int32Array,
  totalCount: number,
  fraction: number,
): number {
  const target = Math.max(1, Math.round(totalCount * fraction));
  let acc = 0;
  for (let i = 0; i < 256; i += 1) {
    acc += hist[i];
    if (acc >= target) {
      return i;
    }
  }
  return 255;
}

function morphologicalClose5x5(
  src: Uint8Array,
  width: number,
  height: number,
): Uint8Array {
  const size = width * height;
  const temp = new Uint8Array(size);
  const dilated = new Uint8Array(size);
  const closed = new Uint8Array(size);

  // Horizontal dilate (r = 2)
  for (let y = 0; y < height; y += 1) {
    const rowOffset = y * width;
    for (let x = 0; x < width; x += 1) {
      let maxVal = 0;
      const xStart = x > 1 ? x - 2 : 0;
      const xEnd = x + 2 < width ? x + 2 : width - 1;
      for (let xx = xStart; xx <= xEnd; xx += 1) {
        const v = src[rowOffset + xx];
        if (v > maxVal) {
          maxVal = v;
        }
      }
      temp[rowOffset + x] = maxVal;
    }
  }

  // Vertical dilate (r = 2)
  for (let y = 0; y < height; y += 1) {
    const yStart = y > 1 ? y - 2 : 0;
    const yEnd = y + 2 < height ? y + 2 : height - 1;
    const rowOffset = y * width;
    for (let x = 0; x < width; x += 1) {
      let maxVal = 0;
      for (let yy = yStart; yy <= yEnd; yy += 1) {
        const v = temp[yy * width + x];
        if (v > maxVal) {
          maxVal = v;
        }
      }
      dilated[rowOffset + x] = maxVal;
    }
  }

  // Horizontal erode (r = 2)
  for (let y = 0; y < height; y += 1) {
    const rowOffset = y * width;
    for (let x = 0; x < width; x += 1) {
      let minVal = 255;
      const xStart = x > 1 ? x - 2 : 0;
      const xEnd = x + 2 < width ? x + 2 : width - 1;
      for (let xx = xStart; xx <= xEnd; xx += 1) {
        const v = dilated[rowOffset + xx];
        if (v < minVal) {
          minVal = v;
        }
      }
      temp[rowOffset + x] = minVal;
    }
  }

  // Vertical erode (r = 2)
  for (let y = 0; y < height; y += 1) {
    const yStart = y > 1 ? y - 2 : 0;
    const yEnd = y + 2 < height ? y + 2 : height - 1;
    const rowOffset = y * width;
    for (let x = 0; x < width; x += 1) {
      let minVal = 255;
      for (let yy = yStart; yy <= yEnd; yy += 1) {
        const v = temp[yy * width + x];
        if (v < minVal) {
          minVal = v;
        }
      }
      closed[rowOffset + x] = minVal;
    }
  }

  return closed;
}

function buildAdaptiveThresholdMask(
  closedLuma: Uint8Array,
  width: number,
  height: number,
  globalThreshold: number,
): Uint8Array {
  const cellThresh = new Float64Array(GRID_SIZE * GRID_SIZE);
  const cellValid = new Uint8Array(GRID_SIZE * GRID_SIZE);
  const cellHist = new Int32Array(256);

  let validCount = 0;

  for (let cy = 0; cy < GRID_SIZE; cy += 1) {
    const y0 = Math.floor((cy * height) / GRID_SIZE);
    const y1 = Math.floor(((cy + 1) * height) / GRID_SIZE);
    for (let cx = 0; cx < GRID_SIZE; cx += 1) {
      const x0 = Math.floor((cx * width) / GRID_SIZE);
      const x1 = Math.floor(((cx + 1) * width) / GRID_SIZE);

      cellHist.fill(0);
      let count = 0;
      for (let y = y0; y < y1; y += 1) {
        const row = y * width;
        for (let x = x0; x < x1; x += 1) {
          cellHist[closedLuma[row + x]] += 1;
          count += 1;
        }
      }

      if (count > 0) {
        const p10 = findHistogramQuantile(cellHist, count, 0.1);
        const p90 = findHistogramQuantile(cellHist, count, 0.9);
        if (p90 - p10 >= 28) {
          const idx = cy * GRID_SIZE + cx;
          cellThresh[idx] = (p10 + p90) * 0.5;
          cellValid[idx] = 1;
          validCount += 1;
        }
      }
    }
  }

  if (validCount < 2) {
    cellThresh.fill(globalThreshold);
  } else {
    // Vul cellen zonder rand (puur papier of puur tafel) via inverse-afstandsgewogen interpolatie
    for (let cy = 0; cy < GRID_SIZE; cy += 1) {
      for (let cx = 0; cx < GRID_SIZE; cx += 1) {
        const idx = cy * GRID_SIZE + cx;
        if (cellValid[idx] === 1) {
          continue;
        }
        let weightSum = 0;
        let valSum = 0;
        for (let vy = 0; vy < GRID_SIZE; vy += 1) {
          for (let vx = 0; vx < GRID_SIZE; vx += 1) {
            const vIdx = vy * GRID_SIZE + vx;
            if (cellValid[vIdx] === 0) {
              continue;
            }
            const dx = cx - vx;
            const dy = cy - vy;
            const w = 1 / (dx * dx + dy * dy + 0.25);
            weightSum += w;
            valSum += w * cellThresh[vIdx];
          }
        }
        cellThresh[idx] = weightSum > 0 ? valSum / weightSum : globalThreshold;
      }
    }

    for (let i = 0; i < cellThresh.length; i += 1) {
      cellThresh[i] = 0.85 * cellThresh[i] + 0.15 * globalThreshold;
    }
  }

  const mask = new Uint8Array(width * height);
  const cellW = width / GRID_SIZE;
  const cellH = height / GRID_SIZE;

  for (let y = 0; y < height; y += 1) {
    const gy = clamp((y + 0.5) / cellH - 0.5, 0, GRID_SIZE - 1);
    const cy0 = Math.floor(gy);
    const cy1 = Math.min(GRID_SIZE - 1, cy0 + 1);
    const fy = gy - cy0;
    const row = y * width;

    for (let x = 0; x < width; x += 1) {
      const gx = clamp((x + 0.5) / cellW - 0.5, 0, GRID_SIZE - 1);
      const cx0 = Math.floor(gx);
      const cx1 = Math.min(GRID_SIZE - 1, cx0 + 1);
      const fx = gx - cx0;

      const t00 = cellThresh[cy0 * GRID_SIZE + cx0];
      const t10 = cellThresh[cy0 * GRID_SIZE + cx1];
      const t01 = cellThresh[cy1 * GRID_SIZE + cx0];
      const t11 = cellThresh[cy1 * GRID_SIZE + cx1];

      const tTop = t00 + (t10 - t00) * fx;
      const tBot = t01 + (t11 - t01) * fx;
      const threshold = tTop + (tBot - tTop) * fy;

      mask[row + x] = closedLuma[row + x] > threshold ? 1 : 0;
    }
  }

  return mask;
}

function cross2D(o: Point2D, a: Point2D, b: Point2D): number {
  return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
}

function computeConvexHull(points: Point2D[]): Point2D[] {
  if (points.length <= 3) {
    return [...points];
  }

  const sorted = [...points].sort((a, b) =>
    a.x === b.x ? a.y - b.y : a.x - b.x,
  );

  const lower: Point2D[] = [];
  for (const p of sorted) {
    while (
      lower.length >= 2 &&
      cross2D(lower[lower.length - 2], lower[lower.length - 1], p) <= 0
    ) {
      lower.pop();
    }
    lower.push(p);
  }

  const upper: Point2D[] = [];
  for (let i = sorted.length - 1; i >= 0; i -= 1) {
    const p = sorted[i];
    while (
      upper.length >= 2 &&
      cross2D(upper[upper.length - 2], upper[upper.length - 1], p) <= 0
    ) {
      upper.pop();
    }
    upper.push(p);
  }

  lower.pop();
  upper.pop();
  return [...lower, ...upper];
}

function polygonArea(poly: Point2D[]): number {
  let area2 = 0;
  for (let i = 0; i < poly.length; i += 1) {
    const a = poly[i];
    const b = poly[(i + 1) % poly.length];
    area2 += a.x * b.y - b.x * a.y;
  }
  return Math.abs(area2) * 0.5;
}

function reduceHullToQuadVisvalingam(hull: Point2D[]): Point2D[] {
  const poly = [...hull];
  while (poly.length > 4) {
    let minArea = Number.POSITIVE_INFINITY;
    let removeIdx = 0;
    const n = poly.length;

    for (let i = 0; i < n; i += 1) {
      const prev = poly[(i - 1 + n) % n];
      const curr = poly[i];
      const next = poly[(i + 1) % n];
      const triArea = Math.abs(cross2D(prev, curr, next)) * 0.5;
      if (triArea < minArea) {
        minArea = triArea;
        removeIdx = i;
      }
    }

    poly.splice(removeIdx, 1);
  }
  return poly;
}

function fitLineTLS(points: Point2D[]): LineEquation | null {
  if (points.length < 4) {
    return null;
  }

  let mx = 0;
  let my = 0;
  for (const p of points) {
    mx += p.x;
    my += p.y;
  }
  mx /= points.length;
  my /= points.length;

  let sxx = 0;
  let syy = 0;
  let sxy = 0;
  for (const p of points) {
    const dx = p.x - mx;
    const dy = p.y - my;
    sxx += dx * dx;
    syy += dy * dy;
    sxy += dx * dy;
  }

  const theta = 0.5 * Math.atan2(2 * sxy, sxx - syy);
  const c1 = Math.cos(theta);
  const s1 = Math.sin(theta);

  // Kies de eigenvector met de kleinste variantie als lijnnormaal (a, b)
  const q1 = c1 * c1 * sxx + 2 * c1 * s1 * sxy + s1 * s1 * syy;
  const c2 = -s1;
  const s2 = c1;
  const q2 = c2 * c2 * sxx + 2 * c2 * s2 * sxy + s2 * s2 * syy;

  const a = q1 <= q2 ? c1 : c2;
  const b = q1 <= q2 ? s1 : s2;
  const c = -(a * mx + b * my);

  return { a, b, c };
}

function intersectLines(l1: LineEquation, l2: LineEquation): Point2D | null {
  const det = l1.a * l2.b - l2.a * l1.b;
  if (Math.abs(det) < 1e-3) {
    return null;
  }
  return {
    x: (l1.b * l2.c - l2.b * l1.c) / det,
    y: (l1.c * l2.a - l2.c * l1.a) / det,
  };
}

function refineQuadWithBoundaryLines(
  quad: Point2D[],
  boundary: Point2D[],
  width: number,
  height: number,
): Point2D[] {
  const lines: Array<LineEquation | null> = [];

  for (let k = 0; k < 4; k += 1) {
    const a = quad[k];
    const b = quad[(k + 1) % 4];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const lenSq = dx * dx + dy * dy;
    const len = Math.sqrt(lenSq);
    if (len < 8) {
      lines.push(null);
      continue;
    }

    const sidePoints: Point2D[] = [];
    for (const p of boundary) {
      const t = ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq;
      if (t < 0.12 || t > 0.88) {
        continue;
      }
      const perpDist = Math.abs((p.x - a.x) * dy - (p.y - a.y) * dx) / len;
      if (perpDist <= 3.0) {
        sidePoints.push(p);
      }
    }

    lines.push(fitLineTLS(sidePoints));
  }

  const refined: Point2D[] = [];
  for (let k = 0; k < 4; k += 1) {
    const prevLine = lines[(k + 3) % 4];
    const currLine = lines[k];
    let pt = quad[k];

    if (prevLine && currLine) {
      const inter = intersectLines(prevLine, currLine);
      if (inter) {
        const dist = Math.hypot(inter.x - pt.x, inter.y - pt.y);
        if (dist <= 10) {
          pt = inter;
        }
      }
    }

    refined.push({
      x: clamp(pt.x, 0, width - 1),
      y: clamp(pt.y, 0, height - 1),
    });
  }

  return refined;
}

function orderCornersTLTRBRBL(corners: Point2D[]): QuadCorners {
  let cx = 0;
  let cy = 0;
  for (const p of corners) {
    cx += p.x;
    cy += p.y;
  }
  cx /= 4;
  cy /= 4;

  // In schermcoördinaten (y omlaag) geeft oplopende atan2 de volgorde met de klok mee
  const sorted = [...corners].sort(
    (a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx),
  );

  let tlIdx = 0;
  let bestSum = Number.POSITIVE_INFINITY;
  for (let i = 0; i < 4; i += 1) {
    const p = sorted[i];
    const sum = p.x + p.y;
    if (
      sum < bestSum - 1e-6 ||
      (Math.abs(sum - bestSum) <= 1e-6 && p.y < sorted[tlIdx].y)
    ) {
      bestSum = sum;
      tlIdx = i;
    }
  }

  return [
    sorted[tlIdx],
    sorted[(tlIdx + 1) % 4],
    sorted[(tlIdx + 2) % 4],
    sorted[(tlIdx + 3) % 4],
  ];
}

function validateAndScoreQuad(
  quadPx: QuadCorners,
  closedLuma: Uint8Array,
  width: number,
  height: number,
  contrast: number,
  solidity: number,
  areaRatio: number,
): number | null {
  // Controleer strikte convexiteit en minimale zijdelengte
  let sign = 0;
  let minAngleScore = 1;

  for (let i = 0; i < 4; i += 1) {
    const prev = quadPx[(i + 3) % 4];
    const curr = quadPx[i];
    const next = quadPx[(i + 1) % 4];

    const v1x = prev.x - curr.x;
    const v1y = prev.y - curr.y;
    const v2x = next.x - curr.x;
    const v2y = next.y - curr.y;

    const len1 = Math.hypot(v1x, v1y);
    const len2 = Math.hypot(v2x, v2y);
    if (len1 / Math.min(width, height) < 0.12 || len2 / Math.min(width, height) < 0.12) {
      return null;
    }

    const cross = v1x * v2y - v1y * v2x;
    if (Math.abs(cross) < 1e-3) {
      return null;
    }
    const currSign = cross > 0 ? 1 : -1;
    if (sign === 0) {
      sign = currSign;
    } else if (currSign !== sign) {
      return null;
    }

    const dot = clamp((v1x * v2x + v1y * v2y) / (len1 * len2), -1, 1);
    const angleDeg = (Math.acos(dot) * 180) / Math.PI;
    if (angleDeg < 35 || angleDeg > 145) {
      return null;
    }

    const angleDev = Math.abs(angleDeg - 90) / 55;
    minAngleScore = Math.min(minAngleScore, clamp(1 - 0.5 * angleDev, 0, 1));
  }

  // Controleer of interieur duidelijk lichter is dan de omliggende tafelrand
  const [tl, tr, br, bl] = quadPx;
  let interiorSum = 0;
  let interiorCount = 0;
  const gridSteps = [0.2, 0.35, 0.5, 0.65, 0.8];

  for (const v of gridSteps) {
    const lx = lerp(tl.x, bl.x, v);
    const ly = lerp(tl.y, bl.y, v);
    const rx = lerp(tr.x, br.x, v);
    const ry = lerp(tr.y, br.y, v);
    for (const u of gridSteps) {
      const px = clamp(Math.round(lerp(lx, rx, u)), 0, width - 1);
      const py = clamp(Math.round(lerp(ly, ry, u)), 0, height - 1);
      interiorSum += closedLuma[py * width + px];
      interiorCount += 1;
    }
  }

  const cx = (tl.x + tr.x + br.x + bl.x) * 0.25;
  const cy = (tl.y + tr.y + br.y + bl.y) * 0.25;

  let exteriorSum = 0;
  let exteriorCount = 0;
  for (let i = 0; i < 4; i += 1) {
    const a = quadPx[i];
    const b = quadPx[(i + 1) % 4];
    for (const t of [0.25, 0.5, 0.75]) {
      const mx = lerp(a.x, b.x, t);
      const my = lerp(a.y, b.y, t);
      const vx = mx - cx;
      const vy = my - cy;
      const vLen = Math.hypot(vx, vy) || 1;
      const ox = Math.round(mx + (vx / vLen) * 8);
      const oy = Math.round(my + (vy / vLen) * 8);
      if (ox >= 0 && ox < width && oy >= 0 && oy < height) {
        exteriorSum += closedLuma[oy * width + ox];
        exteriorCount += 1;
      }
    }
  }

  if (exteriorCount > 0) {
    const interiorMean = interiorSum / interiorCount;
    const exteriorMean = exteriorSum / exteriorCount;
    if (interiorMean - exteriorMean < 20) {
      return null;
    }
  }

  const contrastScore = clamp((contrast - 25) / 110, 0, 1);
  const solidityScore = clamp((solidity - 0.68) / 0.3, 0, 1);
  const areaScore =
    areaRatio >= 0.15 && areaRatio <= 0.88
      ? 1
      : clamp(1 - Math.abs(areaRatio - 0.5) * 0.9, 0.3, 1);

  const confidence = clamp(
    0.35 * contrastScore +
      0.3 * solidityScore +
      0.2 * minAngleScore +
      0.15 * areaScore,
    0,
    1,
  );

  return confidence >= 0.42 ? confidence : null;
}

function detectBookCenterSeam(
  luma: Uint8Array,
  width: number,
  height: number,
  quadPx: QuadCorners,
): number {
  const [tl, tr, br, bl] = quadPx;
  let bestU = 0.5;
  let bestScore = Number.NEGATIVE_INFINITY;

  for (let step = 0; step <= 20; step += 1) {
    const u = 0.45 + step * 0.005;
    const topX = lerp(tl.x, tr.x, u);
    const topY = lerp(tl.y, tr.y, u);
    const botX = lerp(bl.x, br.x, u);
    const botY = lerp(bl.y, br.y, u);

    let valleySum = 0;
    let samples = 0;

    for (let vs = 0; vs <= 32; vs += 1) {
      const v = 0.06 + vs * 0.0275;
      const px = clamp(Math.round(lerp(topX, botX, v)), 1, width - 2);
      const py = clamp(Math.round(lerp(topY, botY, v)), 0, height - 1);
      const row = py * width;

      const center =
        (luma[row + px - 1] + luma[row + px] + luma[row + px + 1]) / 3;

      let leftSum = 0;
      let leftCount = 0;
      for (let d = 5; d <= 9; d += 1) {
        if (px - d >= 0) {
          leftSum += luma[row + px - d];
          leftCount += 1;
        }
      }

      let rightSum = 0;
      let rightCount = 0;
      for (let d = 5; d <= 9; d += 1) {
        if (px + d < width) {
          rightSum += luma[row + px + d];
          rightCount += 1;
        }
      }

      if (leftCount > 0 && rightCount > 0) {
        const baseline =
          0.5 * (leftSum / leftCount + rightSum / rightCount);
        valleySum += baseline - center;
        samples += 1;
      }
    }

    if (samples > 0) {
      const score = valleySum / samples;
      if (score > bestScore) {
        bestScore = score;
        bestU = u;
      }
    }
  }

  return clamp(Math.round(bestU * 10000) / 10000, 0.45, 0.55);
}

/**
 * Detecteert de vierhoek (`[TL, TR, BR, BL]`, genormaliseerd `[0, 1]`) van een
 * partijblad of lesboek-spread op basis van een verkleinde RGBA-buffer (`160x220`).
 *
 * In `BOOK`-modus wordt tevens `seamXNormalized` geretourneerd als
 * **spread-relatieve** genormaliseerde naadpositie in `[0.45, 0.55]` tussen de
 * linkerrand (`TL`/`BL`) en rechterrand (`TR`/`BR`) van de gedetecteerde vierhoek
 * (interpoleer langs `TL..TR` en `BL..BR`). Dit komt overeen met beeld-X wanneer
 * de spread gecentreerd is en blijft nauwkeurig bij verschoven of gekantelde spreads.
 */
export function detectQuadFromRgba160x220(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  mode: ScanMode,
): QuadDetectionOutput {
  if (
    width < 16 ||
    height < 16 ||
    rgba.length < width * height * 4
  ) {
    return { quad: null, confidence: 0 };
  }

  const pixelCount = width * height;
  const luma = new Uint8Array(pixelCount);
  const hist = new Int32Array(256);

  for (let i = 0; i < pixelCount; i += 1) {
    const o = i * 4;
    const y = (77 * rgba[o] + 150 * rgba[o + 1] + 29 * rgba[o + 2]) >> 8;
    luma[i] = y;
    hist[y] += 1;
  }

  const p05 = findHistogramQuantile(hist, pixelCount, 0.05);
  const p95 = findHistogramQuantile(hist, pixelCount, 0.95);
  if (p95 - p05 < 24) {
    return { quad: null, confidence: 0 };
  }

  const closedLuma = morphologicalClose5x5(luma, width, height);
  const closedHist = new Int32Array(256);
  for (let i = 0; i < pixelCount; i += 1) {
    closedHist[closedLuma[i]] += 1;
  }

  const otsu = computeOtsuThreshold(closedHist, pixelCount);
  const contrast = otsu.meanBright - otsu.meanDark;
  if (contrast < 28) {
    return { quad: null, confidence: 0.1 };
  }

  const mask = buildAdaptiveThresholdMask(
    closedLuma,
    width,
    height,
    otsu.threshold,
  );

  // Grootste 4-verbonden component extraheren (en in BOOK-modus gesplitste paginahelften samenvoegen)
  interface ComponentStats {
    label: number;
    area: number;
    minX: number;
    maxX: number;
    minY: number;
    maxY: number;
  }

  const labels = new Uint16Array(pixelCount);
  const queue = new Int32Array(pixelCount);
  const components: ComponentStats[] = [];
  let nextLabel = 1;
  let bestLabel = 0;
  let bestArea = 0;

  for (let i = 0; i < pixelCount; i += 1) {
    if (mask[i] === 0 || labels[i] !== 0) {
      continue;
    }

    const label = nextLabel;
    nextLabel = nextLabel < 65535 ? nextLabel + 1 : 1;

    let head = 0;
    let tail = 0;
    queue[tail] = i;
    tail += 1;
    labels[i] = label;

    let minX = width;
    let maxX = 0;
    let minY = height;
    let maxY = 0;

    while (head < tail) {
      const idx = queue[head];
      head += 1;
      const x = idx % width;
      const y = (idx - x) / width;

      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;

      if (x > 0) {
        const n = idx - 1;
        if (mask[n] === 1 && labels[n] === 0) {
          labels[n] = label;
          queue[tail] = n;
          tail += 1;
        }
      }
      if (x + 1 < width) {
        const n = idx + 1;
        if (mask[n] === 1 && labels[n] === 0) {
          labels[n] = label;
          queue[tail] = n;
          tail += 1;
        }
      }
      if (y > 0) {
        const n = idx - width;
        if (mask[n] === 1 && labels[n] === 0) {
          labels[n] = label;
          queue[tail] = n;
          tail += 1;
        }
      }
      if (y + 1 < height) {
        const n = idx + width;
        if (mask[n] === 1 && labels[n] === 0) {
          labels[n] = label;
          queue[tail] = n;
          tail += 1;
        }
      }
    }

    if (tail / pixelCount >= 0.05) {
      components.push({ label, area: tail, minX, maxX, minY, maxY });
    }

    if (tail > bestArea) {
      bestArea = tail;
      bestLabel = label;
    }
  }

  if (mode === 'BOOK' && components.length >= 2) {
    components.sort((a, b) => b.area - a.area);
    const candidates = components.slice(0, 4);
    let mergedPair: [ComponentStats, ComponentStats] | null = null;
    let mergedArea = bestArea;

    for (let aIdx = 0; aIdx < candidates.length; aIdx += 1) {
      for (let bIdx = aIdx + 1; bIdx < candidates.length; bIdx += 1) {
        const a = candidates[aIdx];
        const b = candidates[bIdx];
        const left =
          (a.minX + a.maxX) * 0.5 <= (b.minX + b.maxX) * 0.5 ? a : b;
        const right = left === a ? b : a;

        const overlapY =
          Math.min(left.maxY, right.maxY) -
          Math.max(left.minY, right.minY) +
          1;
        const minH = Math.min(
          left.maxY - left.minY + 1,
          right.maxY - right.minY + 1,
        );
        const gapX = right.minX - left.maxX;
        const leftCx = (left.minX + left.maxX) * 0.5;
        const rightCx = (right.minX + right.maxX) * 0.5;
        const combinedArea = left.area + right.area;

        if (
          minH > 0 &&
          overlapY / minH >= 0.5 &&
          left.minX < right.minX &&
          left.maxX < right.maxX &&
          rightCx - leftCx >= width * 0.2 &&
          gapX <= Math.max(14, Math.round(width * 0.1)) &&
          Math.min(left.area, right.area) / Math.max(left.area, right.area) >=
            0.4 &&
          combinedArea / pixelCount <= 0.96 &&
          combinedArea > mergedArea
        ) {
          mergedArea = combinedArea;
          mergedPair = [left, right];
        }
      }
    }

    if (mergedPair) {
      const [left, right] = mergedPair;
      for (let i = 0; i < pixelCount; i += 1) {
        if (labels[i] === right.label) {
          labels[i] = left.label;
        }
      }
      bestLabel = left.label;
      bestArea = mergedArea;
    }
  }

  const areaRatio = bestArea / pixelCount;
  if (bestLabel === 0 || areaRatio < 0.08 || areaRatio > 0.96) {
    return { quad: null, confidence: 0.15 };
  }

  const boundary: Point2D[] = [];
  for (let y = 0; y < height; y += 1) {
    const row = y * width;
    for (let x = 0; x < width; x += 1) {
      const idx = row + x;
      if (labels[idx] !== bestLabel) {
        continue;
      }
      const isBorder =
        x === 0 ||
        x === width - 1 ||
        y === 0 ||
        y === height - 1 ||
        labels[idx - 1] !== bestLabel ||
        labels[idx + 1] !== bestLabel ||
        labels[idx - width] !== bestLabel ||
        labels[idx + width] !== bestLabel;

      if (isBorder) {
        boundary.push({ x, y });
      }
    }
  }

  const hull = computeConvexHull(boundary);
  const hullArea = polygonArea(hull);
  const solidity = hullArea > 0 ? bestArea / hullArea : 0;

  if (hull.length < 4 || hullArea <= 0 || solidity < 0.68) {
    return { quad: null, confidence: 0.2 };
  }

  const reduced = reduceHullToQuadVisvalingam(hull);
  const refined = refineQuadWithBoundaryLines(reduced, boundary, width, height);
  const orderedPx = orderCornersTLTRBRBL(refined);

  const confidence = validateAndScoreQuad(
    orderedPx,
    closedLuma,
    width,
    height,
    contrast,
    solidity,
    areaRatio,
  );

  if (confidence === null) {
    return { quad: null, confidence: 0.25 };
  }

  const normalizedQuad: QuadCorners = [
    {
      x: clamp((orderedPx[0].x + 0.5) / width, 0, 1),
      y: clamp((orderedPx[0].y + 0.5) / height, 0, 1),
    },
    {
      x: clamp((orderedPx[1].x + 0.5) / width, 0, 1),
      y: clamp((orderedPx[1].y + 0.5) / height, 0, 1),
    },
    {
      x: clamp((orderedPx[2].x + 0.5) / width, 0, 1),
      y: clamp((orderedPx[2].y + 0.5) / height, 0, 1),
    },
    {
      x: clamp((orderedPx[3].x + 0.5) / width, 0, 1),
      y: clamp((orderedPx[3].y + 0.5) / height, 0, 1),
    },
  ];

  const seamXNormalized =
    mode === 'BOOK'
      ? detectBookCenterSeam(luma, width, height, orderedPx)
      : undefined;

  return seamXNormalized !== undefined
    ? { quad: normalizedQuad, confidence, seamXNormalized }
    : { quad: normalizedQuad, confidence };
}

export function extractThumbLumaFromRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
): Uint8Array {
  const thumb = new Uint8Array(THUMB_W * THUMB_H);
  if (width <= 0 || height <= 0 || rgba.length < width * height * 4) {
    return thumb;
  }

  for (let ty = 0; ty < THUMB_H; ty += 1) {
    const sy = Math.min(height - 1, Math.floor(((ty + 0.5) * height) / THUMB_H));
    const srcRow = sy * width;
    const dstRow = ty * THUMB_W;
    for (let tx = 0; tx < THUMB_W; tx += 1) {
      const sx = Math.min(width - 1, Math.floor(((tx + 0.5) * width) / THUMB_W));
      const o = (srcRow + sx) * 4;
      thumb[dstRow + tx] =
        (77 * rgba[o] + 150 * rgba[o + 1] + 29 * rgba[o + 2]) >> 8;
    }
  }

  return thumb;
}

export function computeNormalizedFrameDiff(
  a: Uint8Array,
  b: Uint8Array,
): number {
  const len = Math.min(a.length, b.length);
  if (len === 0) {
    return 0;
  }
  let sum = 0;
  for (let i = 0; i < len; i += 1) {
    sum += Math.abs(a[i] - b[i]);
  }
  return sum / (len * 255);
}

function maxCornerDistance(a: QuadCorners | null, b: QuadCorners | null): number {
  if (!a || !b) {
    return 0;
  }
  let maxDist = 0;
  for (let i = 0; i < 4; i += 1) {
    const dist = Math.hypot(a[i].x - b[i].x, a[i].y - b[i].y);
    if (dist > maxDist) {
      maxDist = dist;
    }
  }
  return maxDist;
}

function normalizeAutoScanConfig(
  config: Partial<AutoScanConfig>,
  base: AutoScanConfig = DEFAULT_AUTO_SCAN_CONFIG,
): AutoScanConfig {
  const stabilizationMs =
    typeof config.stabilizationMs === 'number' &&
    Number.isFinite(config.stabilizationMs) &&
    config.stabilizationMs >= 0
      ? config.stabilizationMs
      : base.stabilizationMs;

  const motionSensitivity =
    typeof config.motionSensitivity === 'number' &&
    Number.isFinite(config.motionSensitivity)
      ? clamp(config.motionSensitivity, 0, 1)
      : base.motionSensitivity;

  const changeThreshold =
    typeof config.changeThreshold === 'number' &&
    Number.isFinite(config.changeThreshold) &&
    config.changeThreshold > 0
      ? clamp(config.changeThreshold, 0.01, 1)
      : base.changeThreshold;

  return {
    enabled:
      typeof config.enabled === 'boolean' ? config.enabled : base.enabled,
    stabilizationMs,
    motionSensitivity,
    changeThreshold,
  };
}

export class AutoScanStateMachine {
  private config: AutoScanConfig;
  private state: AutoScanState = 'WAITING_FOR_PAGE';
  private stabilizingSinceMs: number | null = null;
  private prevThumbLuma: Uint8Array | null = null;
  private prevQuad: QuadCorners | null = null;
  private capturedThumbLuma: Uint8Array | null = null;

  constructor(initialConfig: Partial<AutoScanConfig> = {}) {
    this.config = normalizeAutoScanConfig(initialConfig);
  }

  getState(): AutoScanState {
    return this.state;
  }

  getConfig(): AutoScanConfig {
    return { ...this.config };
  }

  updateConfig(patch: Partial<AutoScanConfig>): void {
    this.config = normalizeAutoScanConfig(patch, this.config);
    if (!this.config.enabled) {
      this.state = 'WAITING_FOR_PAGE';
      this.stabilizingSinceMs = null;
      this.capturedThumbLuma = null;
    }
  }

  resetAfterCapture(): void {
    this.stabilizingSinceMs = null;
    if (this.config.enabled && this.prevThumbLuma) {
      this.capturedThumbLuma = Uint8Array.from(this.prevThumbLuma);
      this.state = 'CAPTURED_WAIT_FOR_CHANGE';
    } else {
      this.capturedThumbLuma = null;
      this.state = 'WAITING_FOR_PAGE';
    }
  }

  reset(): void {
    this.state = 'WAITING_FOR_PAGE';
    this.stabilizingSinceMs = null;
    this.prevThumbLuma = null;
    this.prevQuad = null;
    this.capturedThumbLuma = null;
  }

  step(
    rgba: Uint8ClampedArray,
    width: number,
    height: number,
    mode: ScanMode,
    timestampMs: number,
  ): AutoScanStepResult {
    const detection = detectQuadFromRgba160x220(rgba, width, height, mode);
    const thumb = extractThumbLumaFromRgba(rgba, width, height);
    return this.stepWithDetection(thumb, detection, timestampMs);
  }

  stepWithDetection(
    currThumbLuma: Uint8Array,
    detection: QuadDetectionOutput,
    timestampMs: number,
  ): AutoScanStepResult {
    const motionScore = this.prevThumbLuma
      ? computeNormalizedFrameDiff(this.prevThumbLuma, currThumbLuma)
      : 0;

    const quadJump = maxCornerDistance(this.prevQuad, detection.quad);
    this.prevThumbLuma = Uint8Array.from(currThumbLuma);
    this.prevQuad = detection.quad;

    if (!this.config.enabled) {
      this.state = 'WAITING_FOR_PAGE';
      this.stabilizingSinceMs = null;
      this.capturedThumbLuma = null;
      return {
        ...detection,
        motionScore,
        state: this.state,
        triggered: false,
      };
    }

    const motionThreshold = 0.055 - 0.045 * this.config.motionSensitivity;
    const hasStablePage =
      detection.quad !== null &&
      detection.confidence >= 0.42 &&
      motionScore <= motionThreshold &&
      quadJump <= 0.04;

    let triggered = false;

    switch (this.state) {
      case 'WAITING_FOR_PAGE': {
        if (hasStablePage) {
          this.state = 'STABILIZING';
          this.stabilizingSinceMs = timestampMs;
        }
        break;
      }

      case 'STABILIZING': {
        if (!hasStablePage || this.stabilizingSinceMs === null) {
          this.state = 'WAITING_FOR_PAGE';
          this.stabilizingSinceMs = null;
        } else if (
          timestampMs - this.stabilizingSinceMs >=
          this.config.stabilizationMs
        ) {
          this.capturedThumbLuma = Uint8Array.from(currThumbLuma);
          this.state = 'CAPTURED_WAIT_FOR_CHANGE';
          this.stabilizingSinceMs = null;
          triggered = true;
        }
        break;
      }

      case 'CAPTURED_WAIT_FOR_CHANGE': {
        const changeScore = this.capturedThumbLuma
          ? computeNormalizedFrameDiff(this.capturedThumbLuma, currThumbLuma)
          : 1;
        const pageChanged =
          changeScore >= this.config.changeThreshold ||
          (detection.quad === null &&
            changeScore >= this.config.changeThreshold * 0.5);

        if (pageChanged) {
          this.capturedThumbLuma = null;
          this.state = 'WAITING_FOR_PAGE';
        }
        break;
      }
    }

    return {
      ...detection,
      motionScore,
      state: this.state,
      triggered,
    };
  }
}

export class LiveDetector {
  private readonly intervalMs: number;
  private readonly width: number;
  private readonly height: number;
  private readonly createCanvasHook?: () => HTMLCanvasElement;
  private readonly readFrameRgbaHook?: (
    videoEl: HTMLVideoElement,
    width: number,
    height: number,
  ) => Uint8ClampedArray | null;
  private readonly nowFn: () => number;

  private readonly fsm: AutoScanStateMachine;
  private timerId: ReturnType<typeof setInterval> | null = null;
  private videoEl: HTMLVideoElement | null = null;
  private mode: ScanMode = 'PARTS';
  private onResult: ((result: LiveDetectionResult) => void) | null = null;
  private onTriggerCapture: ((result: LiveDetectionResult) => void) | null =
    null;

  private canvas: HTMLCanvasElement | null = null;
  private canvasCtx: CanvasRenderingContext2D | null = null;
  private canvasUnavailable = false;

  constructor(options: LiveDetectorOptions = {}) {
    this.intervalMs = options.intervalMs ?? LIVE_DETECTOR_INTERVAL_MS;
    this.width = options.width ?? LIVE_DETECTOR_WIDTH;
    this.height = options.height ?? LIVE_DETECTOR_HEIGHT;
    this.createCanvasHook = options.createCanvas;
    this.readFrameRgbaHook = options.readFrameRgba;
    this.nowFn = options.now ?? (() => Date.now());
    this.fsm = new AutoScanStateMachine();
  }

  start(
    videoEl: HTMLVideoElement,
    mode: ScanMode,
    config: AutoScanConfig,
    onResult: (result: LiveDetectionResult) => void,
    onTriggerCapture: (result: LiveDetectionResult) => void,
  ): void {
    this.stop();
    this.videoEl = videoEl;
    this.mode = mode;
    this.onResult = onResult;
    this.onTriggerCapture = onTriggerCapture;
    this.fsm.reset();
    this.fsm.updateConfig(config);

    this.timerId = globalThis.setInterval(() => {
      this.processTick();
    }, this.intervalMs);
  }

  stop(): void {
    if (this.timerId !== null) {
      globalThis.clearInterval(this.timerId);
      this.timerId = null;
    }
    this.videoEl = null;
    this.onResult = null;
    this.onTriggerCapture = null;
  }

  isRunning(): boolean {
    return this.timerId !== null;
  }

  getState(): AutoScanState {
    return this.fsm.getState();
  }

  setMode(mode: ScanMode): void {
    this.mode = mode;
  }

  updateConfig(config: Partial<AutoScanConfig>): void {
    this.fsm.updateConfig(config);
  }

  resetAfterCapture(): void {
    this.fsm.resetAfterCapture();
  }

  reset(): void {
    this.fsm.reset();
  }

  private ensureCanvasContext(): CanvasRenderingContext2D | null {
    if (this.canvasUnavailable) {
      return null;
    }
    if (this.canvasCtx) {
      return this.canvasCtx;
    }

    try {
      const canvas = this.createCanvasHook
        ? this.createCanvasHook()
        : typeof document !== 'undefined'
          ? document.createElement('canvas')
          : null;
      if (!canvas) {
        this.canvasUnavailable = true;
        return null;
      }
      canvas.width = this.width;
      canvas.height = this.height;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (
        !ctx ||
        typeof ctx.drawImage !== 'function' ||
        typeof ctx.getImageData !== 'function'
      ) {
        this.canvasUnavailable = true;
        return null;
      }
      this.canvas = canvas;
      this.canvasCtx = ctx;
      return ctx;
    } catch {
      this.canvasUnavailable = true;
      return null;
    }
  }

  private sampleVideoRgba(videoEl: HTMLVideoElement): Uint8ClampedArray | null {
    if (this.readFrameRgbaHook) {
      try {
        return this.readFrameRgbaHook(videoEl, this.width, this.height);
      } catch {
        return null;
      }
    }

    if (
      videoEl.readyState < 2 ||
      videoEl.videoWidth <= 0 ||
      videoEl.videoHeight <= 0
    ) {
      return null;
    }

    const ctx = this.ensureCanvasContext();
    if (
      !ctx ||
      !this.canvas ||
      typeof ctx.drawImage !== 'function' ||
      typeof ctx.getImageData !== 'function'
    ) {
      return null;
    }

    try {
      ctx.drawImage(videoEl, 0, 0, this.width, this.height);
      const imageData = ctx.getImageData(0, 0, this.width, this.height);
      return imageData && imageData.data ? imageData.data : null;
    } catch {
      return null;
    }
  }

  private processTick(): void {
    if (!this.videoEl || !this.onResult) {
      return;
    }

    const rgba = this.sampleVideoRgba(this.videoEl);
    if (!rgba) {
      return;
    }

    const stepResult = this.fsm.step(
      rgba,
      this.width,
      this.height,
      this.mode,
      this.nowFn(),
    );

    const liveResult: LiveDetectionResult = {
      quad: stepResult.quad,
      confidence: stepResult.confidence,
      motionScore: stepResult.motionScore,
      state: stepResult.state,
      ...(stepResult.seamXNormalized !== undefined
        ? { seamXNormalized: stepResult.seamXNormalized }
        : {}),
    };

    try {
      this.onResult(liveResult);
    } catch {
      // Houd de LiveDetector-interval veilig bij fouten in UI-callbacks
    }

    if (stepResult.triggered) {
      try {
        this.onTriggerCapture?.(liveResult);
      } catch {
        // Houd de LiveDetector-interval veilig bij fouten in capture-callbacks
      }
    }
  }
}
