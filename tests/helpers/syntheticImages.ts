import { PNG } from 'pngjs';
import type { QuadCorners, RotationDeg } from '../../src/types/scanner';

export interface DecodedRgba {
  width: number;
  height: number;
  data: Uint8Array;
}

export interface SyntheticPartsSheetResult {
  blob: Blob;
  width: number;
  height: number;
  expectedQuad: QuadCorners;
  sheetWidth: number;
  sheetHeight: number;
}

export interface SyntheticBookSpreadResult {
  blob: Blob;
  width: number;
  height: number;
  expectedQuad: QuadCorners;
  expectedSeamRatio: number;
}

export function encodeRgbaToPngBlob(
  data: Uint8Array,
  width: number,
  height: number,
): Blob {
  const png = new PNG({ width, height });
  png.data = Buffer.from(data);
  const buf = PNG.sync.write(png);
  return new Blob([Uint8Array.from(buf)], { type: 'image/png' });
}

export async function decodePngRgba(blob: Blob): Promise<DecodedRgba> {
  const buf = Buffer.from(await blob.arrayBuffer());
  const png = PNG.sync.read(buf);
  return {
    width: png.width,
    height: png.height,
    data: new Uint8Array(png.data),
  };
}

function setPixel(
  buf: Uint8Array,
  w: number,
  h: number,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
): void {
  const ix = Math.round(x);
  const iy = Math.round(y);
  if (ix < 0 || ix >= w || iy < 0 || iy >= h) {
    return;
  }
  const off = (iy * w + ix) * 4;
  buf[off] = r;
  buf[off + 1] = g;
  buf[off + 2] = b;
  buf[off + 3] = 255;
}

function fillRect(
  buf: Uint8Array,
  w: number,
  h: number,
  x0: number,
  y0: number,
  rw: number,
  rh: number,
  r: number,
  g: number,
  b: number,
): void {
  const startX = Math.max(0, Math.round(x0));
  const endX = Math.min(w, Math.round(x0 + rw));
  const startY = Math.max(0, Math.round(y0));
  const endY = Math.min(h, Math.round(y0 + rh));
  for (let y = startY; y < endY; y += 1) {
    for (let x = startX; x < endX; x += 1) {
      const off = (y * w + x) * 4;
      buf[off] = r;
      buf[off + 1] = g;
      buf[off + 2] = b;
      buf[off + 3] = 255;
    }
  }
}

function fillEllipse(
  buf: Uint8Array,
  w: number,
  h: number,
  cx: number,
  cy: number,
  rx: number,
  ry: number,
  r: number,
  g: number,
  b: number,
): void {
  const minX = Math.max(0, Math.floor(cx - rx));
  const maxX = Math.min(w - 1, Math.ceil(cx + rx));
  const minY = Math.max(0, Math.floor(cy - ry));
  const maxY = Math.min(h - 1, Math.ceil(cy + ry));
  for (let y = minY; y <= maxY; y += 1) {
    for (let x = minX; x <= maxX; x += 1) {
      const dx = (x - cx) / rx;
      const dy = (y - cy) / ry;
      if (dx * dx + dy * dy <= 1) {
        const off = (y * w + x) * 4;
        buf[off] = r;
        buf[off + 1] = g;
        buf[off + 2] = b;
        buf[off + 3] = 255;
      }
    }
  }
}

function placeSheetOnTable(
  sheet: Uint8Array,
  sheetW: number,
  sheetH: number,
  canvasW: number,
  canvasH: number,
  skewDeg: number,
): { rgba: Uint8Array; expectedQuad: QuadCorners } {
  const rgba = new Uint8Array(canvasW * canvasH * 4);

  // Dark textured wood table background
  for (let y = 0; y < canvasH; y += 1) {
    const grain = Math.sin(y * 0.08) * 4 + Math.cos(y * 0.23) * 2;
    for (let x = 0; x < canvasW; x += 1) {
      const streak = Math.sin((x + y * 0.15) * 0.03) * 3;
      const off = (y * canvasW + x) * 4;
      rgba[off] = Math.max(15, Math.min(80, Math.round(46 + grain + streak)));
      rgba[off + 1] = Math.max(12, Math.min(70, Math.round(34 + grain * 0.8)));
      rgba[off + 2] = Math.max(10, Math.min(60, Math.round(25 + streak * 0.6)));
      rgba[off + 3] = 255;
    }
  }

  const rad = (skewDeg * Math.PI) / 180;
  const cosA = Math.cos(rad);
  const sinA = Math.sin(rad);

  const rotBBoxW = Math.abs(sheetW * cosA) + Math.abs(sheetH * sinA);
  const rotBBoxH = Math.abs(sheetW * sinA) + Math.abs(sheetH * cosA);
  const fitScale = Math.min(
    (canvasW * 0.84) / rotBBoxW,
    (canvasH * 0.84) / rotBBoxH,
  );

  const cx = canvasW * 0.5;
  const cy = canvasH * 0.5;
  const sxCenter = sheetW * 0.5;
  const syCenter = sheetH * 0.5;

  const mapToCanvas = (sx: number, sy: number) => {
    const dx = (sx - sxCenter) * fitScale;
    const dy = (sy - syCenter) * fitScale;
    return {
      x: (cx + dx * cosA - dy * sinA) / canvasW,
      y: (cy + dx * sinA + dy * cosA) / canvasH,
    };
  };

  const expectedQuad: QuadCorners = [
    mapToCanvas(0, 0),
    mapToCanvas(sheetW, 0),
    mapToCanvas(sheetW, sheetH),
    mapToCanvas(0, sheetH),
  ];

  // Inverse map every canvas pixel in rotated bounding box back to sheet coords
  const minX = Math.max(0, Math.floor(cx - (rotBBoxW * fitScale) * 0.5 - 2));
  const maxX = Math.min(canvasW - 1, Math.ceil(cx + (rotBBoxW * fitScale) * 0.5 + 2));
  const minY = Math.max(0, Math.floor(cy - (rotBBoxH * fitScale) * 0.5 - 2));
  const maxY = Math.min(canvasH - 1, Math.ceil(cy + (rotBBoxH * fitScale) * 0.5 + 2));

  const invScale = 1 / fitScale;

  for (let y = minY; y <= maxY; y += 1) {
    const dy = y - cy;
    for (let x = minX; x <= maxX; x += 1) {
      const dx = x - cx;
      const sx = (dx * cosA + dy * sinA) * invScale + sxCenter;
      const sy = (-dx * sinA + dy * cosA) * invScale + syCenter;
      if (sx >= 0 && sx < sheetW - 1 && sy >= 0 && sy < sheetH - 1) {
        const x0 = Math.floor(sx);
        const y0 = Math.floor(sy);
        const fx = sx - x0;
        const fy = sy - y0;
        const i00 = (y0 * sheetW + x0) * 4;
        const i10 = i00 + 4;
        const i01 = i00 + sheetW * 4;
        const i11 = i01 + 4;

        const w00 = (1 - fx) * (1 - fy);
        const w10 = fx * (1 - fy);
        const w01 = (1 - fx) * fy;
        const w11 = fx * fy;

        const dstOff = (y * canvasW + x) * 4;
        rgba[dstOff] = Math.round(
          sheet[i00] * w00 + sheet[i10] * w10 + sheet[i01] * w01 + sheet[i11] * w11,
        );
        rgba[dstOff + 1] = Math.round(
          sheet[i00 + 1] * w00 +
            sheet[i10 + 1] * w10 +
            sheet[i01 + 1] * w01 +
            sheet[i11 + 1] * w11,
        );
        rgba[dstOff + 2] = Math.round(
          sheet[i00 + 2] * w00 +
            sheet[i10 + 2] * w10 +
            sheet[i01 + 2] * w01 +
            sheet[i11 + 2] * w11,
        );
        rgba[dstOff + 3] = 255;
      }
    }
  }

  return { rgba, expectedQuad };
}

export async function createSkewedPartsSheetPng(opts: {
  orientation: 'portrait' | 'landscape';
  skewDeg: number;
  yellowed?: boolean;
  unevenLight?: boolean;
  addPencil?: boolean;
  canvasW?: number;
  canvasH?: number;
}): Promise<SyntheticPartsSheetResult> {
  const sheetW = opts.orientation === 'portrait' ? 900 : 1273;
  const sheetH = opts.orientation === 'portrait' ? 1273 : 900;
  const canvasW = opts.canvasW ?? 1700;
  const canvasH = opts.canvasH ?? 1700;

  const sheet = new Uint8Array(sheetW * sheetH * 4);
  const baseR = opts.yellowed ? 236 : 250;
  const baseG = opts.yellowed ? 222 : 250;
  const baseB = opts.yellowed ? 180 : 247;

  // Fill paper base
  for (let y = 0; y < sheetH; y += 1) {
    for (let x = 0; x < sheetW; x += 1) {
      const off = (y * sheetW + x) * 4;
      sheet[off] = baseR;
      sheet[off + 1] = baseG;
      sheet[off + 2] = baseB;
      sheet[off + 3] = 255;
    }
  }

  // Bold solid title block (for anti-hollowing check)
  fillRect(
    sheet,
    sheetW,
    sheetH,
    sheetW * 0.25,
    sheetH * 0.08,
    sheetW * 0.45,
    sheetH * 0.032,
    18,
    18,
    20,
  );

  // 4 systems of 5-line staves (alternating 1px and 2px lines) + ledger lines + noteheads
  const staffYs = [0.22, 0.39, 0.56, 0.73];
  const lineGap = Math.round(sheetH * 0.012);
  const xStart = Math.round(sheetW * 0.1);
  const xEnd = Math.round(sheetW * 0.9);

  for (let s = 0; s < staffYs.length; s += 1) {
    const topY = Math.round(sheetH * staffYs[s]);
    const thickness = s % 2 === 0 ? 1 : 2;
    for (let l = 0; l < 5; l += 1) {
      fillRect(
        sheet,
        sheetW,
        sheetH,
        xStart,
        topY + l * lineGap,
        xEnd - xStart,
        thickness,
        15,
        15,
        18,
      );
    }
    // Barlines
    for (const bxRatio of [0.1, 0.37, 0.64, 0.9]) {
      fillRect(
        sheet,
        sheetW,
        sheetH,
        Math.round(sheetW * bxRatio),
        topY,
        2,
        4 * lineGap + thickness,
        15,
        15,
        18,
      );
    }
    // Ledger line below staff + noteheads
    const ledgerY = topY + 5 * lineGap;
    fillRect(
      sheet,
      sheetW,
      sheetH,
      Math.round(sheetW * 0.22),
      ledgerY,
      26,
      1,
      15,
      15,
      18,
    );
    fillEllipse(
      sheet,
      sheetW,
      sheetH,
      Math.round(sheetW * 0.22) + 13,
      ledgerY,
      7,
      5,
      15,
      15,
      18,
    );
    fillEllipse(
      sheet,
      sheetW,
      sheetH,
      Math.round(sheetW * 0.48),
      topY + 2 * lineGap,
      7,
      5,
      15,
      15,
      18,
    );
    fillEllipse(
      sheet,
      sheetW,
      sheetH,
      Math.round(sheetW * 0.75),
      topY + 1 * lineGap,
      7,
      5,
      15,
      15,
      18,
    );
  }

  // Optional faint gray pencil mark in clean bottom region (y: 0.85..0.90)
  if (opts.addPencil) {
    fillRect(
      sheet,
      sheetW,
      sheetH,
      sheetW * 0.3,
      sheetH * 0.86,
      sheetW * 0.4,
      5,
      168,
      165,
      160,
    );
  }

  // Apply uneven illumination gradient after drawing ink/pencil so shading affects the whole sheet realistically
  if (opts.unevenLight) {
    for (let y = 0; y < sheetH; y += 1) {
      const fy = y / sheetH;
      for (let x = 0; x < sheetW; x += 1) {
        const fx = x / sheetW;
        const shade = 1.0 - 0.45 * (0.55 * fx + 0.45 * fy);
        const off = (y * sheetW + x) * 4;
        sheet[off] = Math.round(sheet[off] * shade);
        sheet[off + 1] = Math.round(sheet[off + 1] * shade);
        sheet[off + 2] = Math.round(sheet[off + 2] * shade);
      }
    }
  }

  const { rgba, expectedQuad } = placeSheetOnTable(
    sheet,
    sheetW,
    sheetH,
    canvasW,
    canvasH,
    opts.skewDeg,
  );

  return {
    blob: encodeRgbaToPngBlob(rgba, canvasW, canvasH),
    width: canvasW,
    height: canvasH,
    expectedQuad,
    sheetWidth: sheetW,
    sheetHeight: sheetH,
  };
}

function rotateRgbaBuffer90(
  src: Uint8Array,
  width: number,
  height: number,
  deg: RotationDeg,
): { data: Uint8Array; width: number; height: number } {
  if (deg === 0) {
    return { data: src, width, height };
  }
  const outW = deg === 90 || deg === 270 ? height : width;
  const outH = deg === 90 || deg === 270 ? width : height;
  const dst = new Uint8Array(outW * outH * 4);

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      let nx: number;
      let ny: number;
      if (deg === 90) {
        nx = height - 1 - y;
        ny = x;
      } else if (deg === 180) {
        nx = width - 1 - x;
        ny = height - 1 - y;
      } else {
        nx = y;
        ny = width - 1 - x;
      }
      const sOff = (y * width + x) * 4;
      const dOff = (ny * outW + nx) * 4;
      dst[dOff] = src[sOff];
      dst[dOff + 1] = src[sOff + 1];
      dst[dOff + 2] = src[sOff + 2];
      dst[dOff + 3] = 255;
    }
  }
  return { data: dst, width: outW, height: outH };
}

export async function createBookSpreadPng(opts: {
  skewDeg?: number;
  seamRatio?: number;
  gutterDarkness?: number;
  spineCurvePx?: number;
  preRotateDeg?: RotationDeg;
} = {}): Promise<SyntheticBookSpreadResult> {
  const sheetW = 1600;
  const sheetH = 1132;
  const seamRatio = opts.seamRatio ?? 0.485;
  const seamX = Math.round(sheetW * seamRatio);
  const gutterDarkness = opts.gutterDarkness ?? 0.45;
  const spineCurvePx = opts.spineCurvePx ?? 22;
  const skewDeg = opts.skewDeg ?? 18;

  const sheet = new Uint8Array(sheetW * sheetH * 4);
  for (let i = 0; i < sheetW * sheetH; i += 1) {
    const off = i * 4;
    sheet[off] = 246;
    sheet[off + 1] = 244;
    sheet[off + 2] = 236;
    sheet[off + 3] = 255;
  }

  // Distinct LEFT page marker (solid block at upper-left of left page)
  fillRect(sheet, sheetW, sheetH, 65, 80, 120, 75, 16, 16, 18);

  // Distinct RIGHT page marker (solid block at lower-right of right page)
  fillRect(sheet, sheetW, sheetH, sheetW - 210, sheetH - 165, 130, 80, 16, 16, 18);

  // Staves on LEFT and RIGHT pages with spine curvature near seamX
  const staffYs = [0.24, 0.42, 0.60, 0.76];
  const lineGap = 14;
  const leftRadius = seamX * 0.24;
  const rightRadius = (sheetW - seamX) * 0.24;

  for (const sy of staffYs) {
    const baseY = Math.round(sheetH * sy);
    for (let l = 0; l < 5; l += 1) {
      const ly = baseY + l * lineGap;
      // Left page staff
      for (let x = 70; x < seamX - 18; x += 1) {
        const d = seamX - x;
        const droop =
          d < leftRadius ? spineCurvePx * Math.pow(1 - d / leftRadius, 2) : 0;
        const py = Math.round(ly + droop);
        setPixel(sheet, sheetW, sheetH, x, py, 16, 16, 18);
        setPixel(sheet, sheetW, sheetH, x, py + 1, 16, 16, 18);
      }
      // Right page staff
      for (let x = seamX + 18; x < sheetW - 70; x += 1) {
        const d = x - seamX;
        const droop =
          d < rightRadius ? spineCurvePx * Math.pow(1 - d / rightRadius, 2) : 0;
        const py = Math.round(ly + droop);
        setPixel(sheet, sheetW, sheetH, x, py, 16, 16, 18);
        setPixel(sheet, sheetW, sheetH, x, py + 1, 16, 16, 18);
      }
    }
  }

  // Gutter crease + smooth shadow around seamX
  const shadowSigma = sheetW * 0.055;
  for (let y = 0; y < sheetH; y += 1) {
    for (let x = 0; x < sheetW; x += 1) {
      const dist = Math.abs(x - seamX);
      if (dist < shadowSigma * 3) {
        const factor =
          1 - (1 - gutterDarkness) * Math.exp(-Math.pow(dist / shadowSigma, 2));
        const off = (y * sheetW + x) * 4;
        sheet[off] = Math.round(sheet[off] * factor);
        sheet[off + 1] = Math.round(sheet[off + 1] * factor);
        sheet[off + 2] = Math.round(sheet[off + 2] * factor);
      }
    }
  }
  fillRect(sheet, sheetW, sheetH, seamX - 1, 0, 3, sheetH, 55, 52, 48);

  const canvasW = 2100;
  const canvasH = 1800;
  const placed = placeSheetOnTable(
    sheet,
    sheetW,
    sheetH,
    canvasW,
    canvasH,
    skewDeg,
  );

  const final = rotateRgbaBuffer90(
    placed.rgba,
    canvasW,
    canvasH,
    opts.preRotateDeg ?? 0,
  );

  return {
    blob: encodeRgbaToPngBlob(final.data, final.width, final.height),
    width: final.width,
    height: final.height,
    expectedQuad: placed.expectedQuad,
    expectedSeamRatio: seamRatio,
  };
}
