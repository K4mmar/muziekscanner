import { PNG } from 'pngjs';
import sharp from 'sharp';
import type { Point2D, QuadCorners } from '../../../src/types/scanner';

export interface SyntheticFrame {
  pngBuffer: Buffer;
  jpegBuffer: Buffer;
  width: number;
  height: number;
  /** Expected paper corners in normalized [0.0, 1.0] coordinates, [TL, TR, BR, BL] */
  expectedQuad: QuadCorners;
  /** Expected spine seam X in [0.0, 1.0] for BOOK spreads */
  expectedSeamX?: number;
  label: string;
}

export interface PartSheetOptions {
  seed?: number;
  width?: number;
  height?: number;
  orientation?: 'portrait' | 'landscape';
  title?: string;
  instrument?: string;
  partNumber?: string;
  pageNumber?: string;
  isContinuation?: boolean;
  yellowedAndUneven?: boolean;
  pencilAnnotations?: boolean;
  skewDeg?: number;
  paperMarginRatio?: number;
  hiRes12Mp?: boolean;
}

export interface BookSpreadOptions {
  seed?: number;
  width?: number;
  height?: number;
  seamXNormalized?: number;
  spineShadowStrength?: number;
  spineCurvaturePx?: number;
  yellowedPaper?: boolean;
  leftPageNumber?: string;
  rightPageNumber?: string;
  chapter?: string;
  leftExercises?: string[];
  rightExercises?: string[];
  pencilOnLeft?: boolean;
  pencilOnRight?: boolean;
  skewDeg?: number;
  hiRes12Mp?: boolean;
}

function createMulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function escapeXml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function clamp01(val: number): number {
  return Math.max(0, Math.min(1, val));
}

function computeRotatedQuad(
  frameW: number,
  frameH: number,
  paperW: number,
  paperH: number,
  skewDeg: number,
): QuadCorners {
  const cx = frameW / 2;
  const cy = frameH / 2;
  const hw = paperW / 2;
  const hh = paperH / 2;
  const rad = (skewDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);

  const raw: [number, number][] = [
    [-hw, -hh],
    [hw, -hh],
    [hw, hh],
    [-hw, hh],
  ];

  return raw.map(([dx, dy]): Point2D => {
    const rx = cx + dx * cos - dy * sin;
    const ry = cy + dx * sin + dy * cos;
    return {
      x: clamp01(rx / frameW),
      y: clamp01(ry / frameH),
    };
  }) as QuadCorners;
}

function createTexturedDeskPngBuffer(
  width: number,
  height: number,
  seed: number,
  baseRgb: [number, number, number] = [29, 26, 23],
  grainAmp = 6,
): Buffer {
  const png = new PNG({ width, height });
  const rng = createMulberry32(seed);
  const data = png.data;
  for (let i = 0; i < data.length; i += 4) {
    const delta = Math.round((rng() * 2 - 1) * grainAmp);
    data[i] = Math.max(0, Math.min(255, baseRgb[0] + delta));
    data[i + 1] = Math.max(0, Math.min(255, baseRgb[1] + delta));
    data[i + 2] = Math.max(0, Math.min(255, baseRgb[2] + delta));
    data[i + 3] = 255;
  }
  return PNG.sync.write(png);
}

function buildMusicalStavesSvg(params: {
  x: number;
  y: number;
  width: number;
  height: number;
  staffCount: number;
  rng: () => number;
  curvedTowardRightSpine?: boolean;
  curvedTowardLeftSpine?: boolean;
  curvaturePx?: number;
  includePencil?: boolean;
  omitFirstStaffFingerings?: boolean;
}): string {
  const {
    x,
    y,
    width,
    height,
    staffCount,
    rng,
    curvedTowardRightSpine = false,
    curvedTowardLeftSpine = false,
    curvaturePx = 12,
    includePencil = false,
    omitFirstStaffFingerings = false,
  } = params;

  const lines: string[] = [];
  const staffGap = height / Math.max(1, staffCount);
  const lineSpacing = Math.max(4, Math.min(11, staffGap * 0.085));
  const strokeW = Math.max(1.2, width * 0.0016);

  for (let s = 0; s < staffCount; s += 1) {
    const topY = y + s * staffGap + staffGap * 0.16;
    const xEnd = x + width;
    const ctrlX = x + width * 0.5;

    for (let l = 0; l < 5; l += 1) {
      const ly = topY + l * lineSpacing;
      let endDrop = 0;
      let startDrop = 0;
      if (curvedTowardRightSpine) {
        endDrop = curvaturePx;
      }
      if (curvedTowardLeftSpine) {
        startDrop = curvaturePx;
      }
      if (endDrop === 0 && startDrop === 0) {
        lines.push(
          `<line x1="${x.toFixed(1)}" y1="${ly.toFixed(1)}" x2="${xEnd.toFixed(1)}" y2="${ly.toFixed(1)}" stroke="#0A0A0A" stroke-width="${strokeW.toFixed(2)}" />`,
        );
      } else {
        const midY = ly + (startDrop + endDrop) * 0.12;
        lines.push(
          `<path d="M ${x.toFixed(1)} ${(ly + startDrop).toFixed(1)} Q ${ctrlX.toFixed(1)} ${midY.toFixed(1)} ${xEnd.toFixed(1)} ${(ly + endDrop).toFixed(1)}" fill="none" stroke="#0A0A0A" stroke-width="${strokeW.toFixed(2)}" />`,
        );
      }
    }

    // Barlines
    const numBars = 4;
    for (let b = 0; b <= numBars; b += 1) {
      const bx = x + (width * b) / numBars;
      const bTop = topY;
      const bBot = topY + 4 * lineSpacing;
      lines.push(
        `<line x1="${bx.toFixed(1)}" y1="${bTop.toFixed(1)}" x2="${bx.toFixed(1)}" y2="${bBot.toFixed(1)}" stroke="#0A0A0A" stroke-width="${(strokeW * 1.1).toFixed(2)}" />`,
      );
    }

    // Clef-like marker at staff start
    const clefX = x + width * 0.03;
    const clefY = topY + lineSpacing * 2;
    lines.push(
      `<circle cx="${clefX.toFixed(1)}" cy="${clefY.toFixed(1)}" r="${(lineSpacing * 1.15).toFixed(1)}" fill="none" stroke="#0A0A0A" stroke-width="${(strokeW * 1.4).toFixed(2)}" />`,
      `<line x1="${clefX.toFixed(1)}" y1="${(topY - lineSpacing).toFixed(1)}" x2="${clefX.toFixed(1)}" y2="${(topY + 5 * lineSpacing).toFixed(1)}" stroke="#0A0A0A" stroke-width="${(strokeW * 1.4).toFixed(2)}" />`,
    );

    // Noteheads, stems, ledger lines, and fingerings
    const notesPerStaff = 12;
    for (let n = 0; n < notesPerStaff; n += 1) {
      const nx = x + width * (0.09 + (n / notesPerStaff) * 0.86);
      const rawStep = Math.floor(rng() * 11) - 1; // includes above/below ledger zone
      const step = omitFirstStaffFingerings && s === 0 ? Math.max(1, rawStep) : rawStep;
      const ny = topY + (step * lineSpacing) / 2;
      const rx = lineSpacing * 0.62;
      const ry = lineSpacing * 0.44;
      const filled = rng() > 0.25;
      lines.push(
        `<ellipse cx="${nx.toFixed(1)}" cy="${ny.toFixed(1)}" rx="${rx.toFixed(1)}" ry="${ry.toFixed(1)}" fill="${filled ? '#080808' : 'none'}" stroke="#080808" stroke-width="${strokeW.toFixed(2)}" />`,
      );
      const stemDir = step <= 4 ? 1 : -1;
      const stemX = stemDir > 0 ? nx - rx * 0.85 : nx + rx * 0.85;
      const stemEndY = ny + stemDir * lineSpacing * 2.8;
      lines.push(
        `<line x1="${stemX.toFixed(1)}" y1="${ny.toFixed(1)}" x2="${stemX.toFixed(1)}" y2="${stemEndY.toFixed(1)}" stroke="#080808" stroke-width="${strokeW.toFixed(2)}" />`,
      );
      if (step < 0 || step > 8) {
        const ledgerY = step < 0 ? topY - lineSpacing : topY + 5 * lineSpacing;
        lines.push(
          `<line x1="${(nx - rx * 1.6).toFixed(1)}" y1="${ledgerY.toFixed(1)}" x2="${(nx + rx * 1.6).toFixed(1)}" y2="${ledgerY.toFixed(1)}" stroke="#0A0A0A" stroke-width="${strokeW.toFixed(2)}" />`,
        );
      }
      if (n % 4 === 0 && !(omitFirstStaffFingerings && s === 0)) {
        const finger = String(1 + (n % 5));
        lines.push(
          `<text x="${nx.toFixed(1)}" y="${(topY - lineSpacing * 1.5).toFixed(1)}" font-family="DejaVu Sans, Arial, sans-serif" font-size="${Math.max(10, lineSpacing * 1.5).toFixed(1)}" font-weight="bold" fill="#080808" text-anchor="middle">${finger}</text>`,
        );
      }
    }

    if (includePencil && s === 1) {
      const pStartX = x + width * 0.22;
      const pMidX = x + width * 0.48;
      const pEndX = x + width * 0.72;
      const py = topY - lineSpacing * 1.9;
      lines.push(
        `<path d="M ${pStartX.toFixed(1)} ${py.toFixed(1)} Q ${pMidX.toFixed(1)} ${(py - lineSpacing * 2.4).toFixed(1)} ${pEndX.toFixed(1)} ${py.toFixed(1)}" fill="none" stroke="#7E7E7E" stroke-width="${Math.max(2.5, width * 0.004).toFixed(2)}" stroke-linecap="round" />`,
        `<circle cx="${(x + width * 0.35).toFixed(1)}" cy="${(topY + lineSpacing * 2).toFixed(1)}" r="${(lineSpacing * 2.1).toFixed(1)}" fill="none" stroke="#848484" stroke-width="${Math.max(2.5, width * 0.0038).toFixed(2)}" />`,
        `<text x="${(x + width * 0.52).toFixed(1)}" y="${(py - lineSpacing * 2.6).toFixed(1)}" font-family="DejaVu Sans, Arial, sans-serif" font-size="${Math.max(14, lineSpacing * 2.1).toFixed(1)}" font-weight="bold" fill="#787878">rit.</text>`,
      );
    }
  }

  return lines.join('\n');
}

async function encodeFrame(
  rawRgbaOrPng: Buffer,
  width: number,
  height: number,
  expectedQuad: QuadCorners,
  label: string,
  expectedSeamX?: number,
): Promise<SyntheticFrame> {
  const pngBuffer = await sharp(rawRgbaOrPng).png({ compressionLevel: 6 }).toBuffer();
  const jpegBuffer = await sharp(rawRgbaOrPng).jpeg({ quality: 92 }).toBuffer();
  return {
    pngBuffer,
    jpegBuffer,
    width,
    height,
    expectedQuad,
    expectedSeamX,
    label,
  };
}

async function createPartSheetCore(opts: PartSheetOptions = {}): Promise<SyntheticFrame> {
  const seed = opts.seed ?? 20261206;
  const rng = createMulberry32(seed);
  const orientation = opts.orientation ?? 'portrait';
  const hiRes = opts.hiRes12Mp ?? false;

  const defaultW = hiRes
    ? orientation === 'portrait'
      ? 3000
      : 4000
    : orientation === 'portrait'
      ? 1240
      : 1754;
  const defaultH = hiRes
    ? orientation === 'portrait'
      ? 4000
      : 3000
    : orientation === 'portrait'
      ? 1754
      : 1240;

  const frameW = opts.width ?? defaultW;
  const frameH = opts.height ?? defaultH;
  const skewDeg = opts.skewDeg ?? 0;
  const marginRatio = opts.paperMarginRatio ?? (skewDeg !== 0 ? 0.14 : 0.06);

  // Shrink paper dimensions sufficiently so rotated rectangle fits inside dark desk
  const rad = (Math.abs(skewDeg) * Math.PI) / 180;
  const fitFactor =
    skewDeg === 0
      ? 1 - marginRatio * 2
      : Math.min(
          (frameW * (1 - marginRatio)) /
            (frameW * Math.cos(rad) + frameH * Math.sin(rad)),
          (frameH * (1 - marginRatio)) /
            (frameW * Math.sin(rad) + frameH * Math.cos(rad)),
        );

  const paperW = Math.round(frameW * fitFactor);
  const paperH = Math.round(frameH * fitFactor);

  const title = opts.title ?? 'MARS DER MUZIKANTEN';
  const instrument = opts.instrument ?? '1e Trompet in Bb';
  const partNumber = opts.partNumber ?? 'Partij 1';
  const pageNumber = opts.pageNumber ?? '1';
  const isContinuation = opts.isContinuation ?? false;
  const yellowed = opts.yellowedAndUneven ?? false;
  const includePencil = opts.pencilAnnotations ?? false;

  const paperFill = yellowed ? 'url(#yellowedGrad)' : '#F8F6F0';
  const titleSize = Math.round(paperH * 0.032);
  const subSize = Math.round(paperH * 0.02);
  const headerBottom = isContinuation ? paperH * 0.08 : paperH * 0.19;

  const stavesSvg = buildMusicalStavesSvg({
    x: paperW * 0.08,
    y: headerBottom,
    width: paperW * 0.84,
    height: paperH * 0.84 - (headerBottom - paperH * 0.08),
    staffCount: orientation === 'portrait' ? (isContinuation ? 8 : 7) : 5,
    rng,
    includePencil,
    omitFirstStaffFingerings: isContinuation,
  });

  const contPageSize = Math.max(10, Math.round(paperH * 0.015));
  const headerSvg = isContinuation
    ? `<text x="${(paperW * 0.92).toFixed(1)}" y="${(paperH * 0.055).toFixed(1)}" font-family="DejaVu Sans, Arial, sans-serif" font-size="${contPageSize}" font-weight="bold" fill="#111111" text-anchor="end">${escapeXml(pageNumber)}</text>`
    : `
      <text x="${(paperW * 0.5).toFixed(1)}" y="${(paperH * 0.075).toFixed(1)}" font-family="DejaVu Sans, Arial, sans-serif" font-size="${titleSize}" font-weight="bold" fill="#0B0B0B" text-anchor="middle">${escapeXml(title)}</text>
      <text x="${(paperW * 0.08).toFixed(1)}" y="${(paperH * 0.125).toFixed(1)}" font-family="DejaVu Sans, Arial, sans-serif" font-size="${subSize}" font-weight="bold" fill="#141414">${escapeXml(instrument)}</text>
      <text x="${(paperW * 0.92).toFixed(1)}" y="${(paperH * 0.125).toFixed(1)}" font-family="DejaVu Sans, Arial, sans-serif" font-size="${subSize}" font-weight="bold" fill="#141414" text-anchor="end">${escapeXml(partNumber)} · Pag. ${escapeXml(pageNumber)}</text>
      <line x1="${(paperW * 0.08).toFixed(1)}" y1="${(paperH * 0.145).toFixed(1)}" x2="${(paperW * 0.92).toFixed(1)}" y2="${(paperH * 0.145).toFixed(1)}" stroke="#222222" stroke-width="${Math.max(1.5, paperW * 0.002)}" />
    `;

  const paperSvg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="${paperW}" height="${paperH}" viewBox="0 0 ${paperW} ${paperH}">
      <defs>
        <linearGradient id="yellowedGrad" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#EFE4C4" />
          <stop offset="50%" stop-color="#DFCFA4" />
          <stop offset="100%" stop-color="#C8B483" />
        </linearGradient>
      </defs>
      <rect x="0" y="0" width="${paperW}" height="${paperH}" fill="${paperFill}" />
      ${yellowed ? `<ellipse cx="${(paperW * 0.72).toFixed(1)}" cy="${(paperH * 0.68).toFixed(1)}" rx="${(paperW * 0.45).toFixed(1)}" ry="${(paperH * 0.35).toFixed(1)}" fill="#9E8B5B" fill-opacity="0.22" />` : ''}
      ${headerSvg}
      ${stavesSvg}
    </svg>
  `;

  const deskBuf = createTexturedDeskPngBuffer(frameW, frameH, seed);
  let paperImg = sharp(Buffer.from(paperSvg)).png();
  if (skewDeg !== 0) {
    paperImg = paperImg.rotate(skewDeg, { background: { r: 0, g: 0, b: 0, alpha: 0 } });
  }
  const rotatedPaperBuf = await paperImg.toBuffer();
  const compositeBuf = await sharp(deskBuf)
    .composite([{ input: rotatedPaperBuf, gravity: 'center' }])
    .png()
    .toBuffer();

  const expectedQuad = computeRotatedQuad(frameW, frameH, paperW, paperH, skewDeg);
  return encodeFrame(
    compositeBuf,
    frameW,
    frameH,
    expectedQuad,
    `${orientation}-${title}-${instrument}-skew${skewDeg}`,
  );
}

export async function createPortraitPartSheet(
  opts: PartSheetOptions = {},
): Promise<SyntheticFrame> {
  return createPartSheetCore({ ...opts, orientation: 'portrait' });
}

export async function createLandscapeMarchBooklet(
  opts: PartSheetOptions = {},
): Promise<SyntheticFrame> {
  return createPartSheetCore({
    title: 'MARSBOEKJE CONCERT',
    instrument: 'Trombone 1',
    ...opts,
    orientation: 'landscape',
  });
}

export async function createSkewedSheetOnDarkTable(
  opts: PartSheetOptions & { skewDeg: number },
): Promise<SyntheticFrame> {
  return createPartSheetCore({
    paperMarginRatio: 0.14,
    ...opts,
  });
}

export async function createYellowedUnevenBookSpread(
  opts: BookSpreadOptions = {},
): Promise<SyntheticFrame> {
  const seed = opts.seed ?? 20261207;
  const rng = createMulberry32(seed);
  const hiRes = opts.hiRes12Mp ?? false;
  const frameW = opts.width ?? (hiRes ? 4000 : 2000);
  const frameH = opts.height ?? (hiRes ? 2800 : 1400);
  const skewDeg = opts.skewDeg ?? 0;
  const seamXNorm = Math.max(0.45, Math.min(0.55, opts.seamXNormalized ?? 0.49));
  const spineShadowStrength = opts.spineShadowStrength ?? 0.5;
  const spineCurvaturePx = opts.spineCurvaturePx ?? Math.round(frameH * 0.01);
  const yellowed = opts.yellowedPaper ?? true;
  const leftPageNumber = opts.leftPageNumber ?? '12';
  const rightPageNumber = opts.rightPageNumber ?? '13';
  const chapter = opts.chapter ?? 'Hoofdstuk 3: Akkoorden';
  const leftExercises = opts.leftExercises ?? ['Oefening 14: Arpeggio'];
  const rightExercises = opts.rightExercises ?? ['Oefening 15: Etude'];

  const marginRatio = skewDeg !== 0 ? 0.08 : 0.04;
  const rad = (Math.abs(skewDeg) * Math.PI) / 180;
  const fitFactor =
    skewDeg === 0
      ? 1 - marginRatio * 2
      : Math.min(
          (frameW * (1 - marginRatio)) /
            (frameW * Math.cos(rad) + frameH * Math.sin(rad)),
          (frameH * (1 - marginRatio)) /
            (frameW * Math.sin(rad) + frameH * Math.cos(rad)),
        );
  const bookW = Math.round(frameW * fitFactor);
  const bookH = Math.round(frameH * fitFactor);
  const seamX = Math.round(bookW * seamXNorm);

  const leftStaves = buildMusicalStavesSvg({
    x: bookW * 0.045,
    y: bookH * 0.18,
    width: seamX - bookW * 0.08,
    height: bookH * 0.72,
    staffCount: 5,
    rng,
    curvedTowardRightSpine: true,
    curvaturePx: spineCurvaturePx,
    includePencil: opts.pencilOnLeft ?? false,
  });

  const rightStaves = buildMusicalStavesSvg({
    x: seamX + bookW * 0.035,
    y: bookH * 0.18,
    width: bookW - seamX - bookW * 0.08,
    height: bookH * 0.72,
    staffCount: 5,
    rng,
    curvedTowardLeftSpine: true,
    curvaturePx: spineCurvaturePx,
    includePencil: opts.pencilOnRight ?? false,
  });

  const headerSize = Math.round(bookH * 0.028);
  const subSize = Math.round(bookH * 0.022);
  const spineShadowWidth = Math.round(bookW * 0.08);
  const paperFill = yellowed ? 'url(#bookPaperGrad)' : '#F8F6EE';

  const bookSvg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="${bookW}" height="${bookH}" viewBox="0 0 ${bookW} ${bookH}">
      <defs>
        <linearGradient id="bookPaperGrad" x1="0%" y1="0%" x2="100%" y2="100%">
          <stop offset="0%" stop-color="#ECE0BE" />
          <stop offset="45%" stop-color="#DECBA0" />
          <stop offset="100%" stop-color="#D2BF92" />
        </linearGradient>
        <linearGradient id="spineShadowGrad" x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stop-color="#000000" stop-opacity="0" />
          <stop offset="50%" stop-color="#1A1510" stop-opacity="${spineShadowStrength.toFixed(2)}" />
          <stop offset="100%" stop-color="#000000" stop-opacity="0" />
        </linearGradient>
      </defs>
      <rect x="0" y="0" width="${bookW}" height="${bookH}" fill="${paperFill}" />
      <!-- Left page headers & page number -->
      <text x="${(bookW * 0.045).toFixed(1)}" y="${(bookH * 0.07).toFixed(1)}" font-family="DejaVu Sans, Arial, sans-serif" font-size="${headerSize}" font-weight="bold" fill="#121212">${escapeXml(leftPageNumber)}</text>
      <text x="${(seamX * 0.5).toFixed(1)}" y="${(bookH * 0.07).toFixed(1)}" font-family="DejaVu Sans, Arial, sans-serif" font-size="${subSize}" font-weight="bold" fill="#151515" text-anchor="middle">${escapeXml(chapter)}</text>
      <text x="${(bookW * 0.045).toFixed(1)}" y="${(bookH * 0.13).toFixed(1)}" font-family="DejaVu Sans, Arial, sans-serif" font-size="${subSize}" font-weight="bold" fill="#111111">${escapeXml(leftExercises[0] ?? '')}</text>
      <text x="${(bookW * 0.045).toFixed(1)}" y="${(bookH * 0.95).toFixed(1)}" font-family="DejaVu Sans, Arial, sans-serif" font-size="${headerSize}" font-weight="bold" fill="#121212">${escapeXml(leftPageNumber)}</text>

      <!-- Right page headers & page number -->
      <text x="${(bookW * 0.955).toFixed(1)}" y="${(bookH * 0.07).toFixed(1)}" font-family="DejaVu Sans, Arial, sans-serif" font-size="${headerSize}" font-weight="bold" fill="#121212" text-anchor="end">${escapeXml(rightPageNumber)}</text>
      <text x="${(seamX + (bookW - seamX) * 0.5).toFixed(1)}" y="${(bookH * 0.07).toFixed(1)}" font-family="DejaVu Sans, Arial, sans-serif" font-size="${subSize}" font-weight="bold" fill="#151515" text-anchor="middle">${escapeXml(chapter)}</text>
      <text x="${(seamX + bookW * 0.035).toFixed(1)}" y="${(bookH * 0.13).toFixed(1)}" font-family="DejaVu Sans, Arial, sans-serif" font-size="${subSize}" font-weight="bold" fill="#111111">${escapeXml(rightExercises[0] ?? '')}</text>
      <text x="${(bookW * 0.955).toFixed(1)}" y="${(bookH * 0.95).toFixed(1)}" font-family="DejaVu Sans, Arial, sans-serif" font-size="${headerSize}" font-weight="bold" fill="#121212" text-anchor="end">${escapeXml(rightPageNumber)}</text>

      ${leftStaves}
      ${rightStaves}

      <!-- Center spine shadow and seam crease -->
      <rect x="${(seamX - spineShadowWidth / 2).toFixed(1)}" y="0" width="${spineShadowWidth}" height="${bookH}" fill="url(#spineShadowGrad)" />
      <line x1="${seamX}" y1="0" x2="${seamX}" y2="${bookH}" stroke="#2A2218" stroke-opacity="0.55" stroke-width="${Math.max(2, bookW * 0.0018).toFixed(1)}" />
    </svg>
  `;

  const deskBuf = createTexturedDeskPngBuffer(frameW, frameH, seed);
  let bookImg = sharp(Buffer.from(bookSvg)).png();
  if (skewDeg !== 0) {
    bookImg = bookImg.rotate(skewDeg, { background: { r: 0, g: 0, b: 0, alpha: 0 } });
  }
  const rotatedBook = await bookImg.toBuffer();
  const compositeBuf = await sharp(deskBuf)
    .composite([{ input: rotatedBook, gravity: 'center' }])
    .png()
    .toBuffer();

  const expectedQuad = computeRotatedQuad(frameW, frameH, bookW, bookH, skewDeg);
  const bookLeftOffset = (frameW - bookW) / 2;
  const expectedSeamX = (bookLeftOffset + seamX) / frameW;

  return encodeFrame(
    compositeBuf,
    frameW,
    frameH,
    expectedQuad,
    `book-spread-${leftPageNumber}-${rightPageNumber}`,
    expectedSeamX,
  );
}

export async function createAutoScanFrameSequence(
  opts: { seed?: number } = {},
): Promise<{
  emptyTable: SyntheticFrame;
  handOverPaperFrames: SyntheticFrame[];
  steadyPage1: SyntheticFrame;
  jitteredPage1: SyntheticFrame;
  steadyPage2: SyntheticFrame;
}> {
  const seed = opts.seed ?? 20261208;
  const width = 720;
  const height = 960;

  const emptyDeskBuf = createTexturedDeskPngBuffer(width, height, seed);
  const emptyTable = await encodeFrame(
    emptyDeskBuf,
    width,
    height,
    [
      { x: 0, y: 0 },
      { x: 1, y: 0 },
      { x: 1, y: 1 },
      { x: 0, y: 1 },
    ],
    'empty-table',
  );

  const steadyPage1 = await createPortraitPartSheet({
    seed,
    width,
    height,
    title: 'FANFARE IN BES',
    instrument: '1e Trompet in Bb',
    partNumber: 'Partij 1',
    pageNumber: '1',
    skewDeg: 4,
  });

  // Hand + forearm moving sharply across steadyPage1 (3 large high-contrast positions;
  // guarantees > 0.04 normalized MAD at 160x220 between every consecutive frame)
  const handPolygons = [
    // Frame 0: hand + dark sleeve entering from bottom-right
    `
      <polygon points="720,960 280,960 200,660 280,520 460,550 720,760" fill="#1F2430" stroke="#0E1118" stroke-width="4" />
      <path d="M 190 640 L 290 480 L 470 530 L 420 710 L 230 720 Z" fill="#4E3022" stroke="#2B1810" stroke-width="4" />
      <ellipse cx="260" cy="510" rx="52" ry="26" fill="#5B3929" />
    `,
    // Frame 1: hand + dark sleeve entering from upper-left
    `
      <polygon points="0,120 380,100 450,320 320,460 0,480" fill="#1F2430" stroke="#0E1118" stroke-width="4" />
      <path d="M 280 120 L 500 180 L 470 390 L 260 360 Z" fill="#4E3022" stroke="#2B1810" stroke-width="4" />
      <ellipse cx="475" cy="240" rx="58" ry="28" fill="#5B3929" />
    `,
    // Frame 2: hand + dark sleeve sweeping across center-right
    `
      <polygon points="720,220 720,660 380,640 310,360 440,210" fill="#1F2430" stroke="#0E1118" stroke-width="4" />
      <path d="M 250 370 L 450 230 L 560 420 L 420 600 L 260 520 Z" fill="#4E3022" stroke="#2B1810" stroke-width="4" />
      <ellipse cx="300" cy="430" rx="58" ry="28" fill="#5B3929" />
    `,
  ];
  const handOverPaperFrames: SyntheticFrame[] = [];
  for (let i = 0; i < handPolygons.length; i += 1) {
    const handSvg = `
      <svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
        ${handPolygons[i]}
      </svg>
    `;
    const withHand = await sharp(steadyPage1.pngBuffer)
      .composite([{ input: Buffer.from(handSvg) }])
      .png()
      .toBuffer();
    handOverPaperFrames.push(
      await encodeFrame(
        withHand,
        width,
        height,
        steadyPage1.expectedQuad,
        `hand-over-paper-${i + 1}`,
      ),
    );
  }

  // Sub-threshold pixel jitter (+/- 2 luminance) on steadyPage1
  const decoded = PNG.sync.read(steadyPage1.pngBuffer);
  const rng = createMulberry32(seed + 99);
  for (let i = 0; i < decoded.data.length; i += 4) {
    const d = rng() > 0.5 ? 2 : -2;
    decoded.data[i] = Math.max(0, Math.min(255, decoded.data[i] + d));
    decoded.data[i + 1] = Math.max(0, Math.min(255, decoded.data[i + 1] + d));
    decoded.data[i + 2] = Math.max(0, Math.min(255, decoded.data[i + 2] + d));
  }
  const jitteredBuf = PNG.sync.write(decoded);
  const jitteredPage1 = await encodeFrame(
    jitteredBuf,
    width,
    height,
    steadyPage1.expectedQuad,
    'jittered-page-1',
  );

  const steadyPage2 = await createPortraitPartSheet({
    seed: seed + 500,
    width,
    height,
    title: 'FINALE VIVACE',
    instrument: 'Klarinet 1 in Bb',
    partNumber: 'Partij 2',
    pageNumber: '1',
    skewDeg: -6,
  });

  return {
    emptyTable,
    handOverPaperFrames,
    steadyPage1,
    jitteredPage1,
    steadyPage2,
  };
}

export async function createDegenerateFrames(): Promise<{
  solidBlack: SyntheticFrame;
  solidWhite: SyntheticFrame;
  tinyFragment: SyntheticFrame;
  clippedEdgeSheet: SyntheticFrame;
}> {
  const width = 640;
  const height = 880;
  const fullQuad: QuadCorners = [
    { x: 0, y: 0 },
    { x: 1, y: 0 },
    { x: 1, y: 1 },
    { x: 0, y: 1 },
  ];

  const blackPng = createTexturedDeskPngBuffer(width, height, 101, [0, 0, 0], 0);
  const whitePng = createTexturedDeskPngBuffer(width, height, 102, [255, 255, 255], 0);

  const tinySvg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
      <rect x="0" y="0" width="${width}" height="${height}" fill="#1D1A17" />
      <rect x="290" y="420" width="42" height="28" fill="#F5F5F5" />
    </svg>
  `;
  const tinyBuf = await sharp(Buffer.from(tinySvg)).png().toBuffer();

  const clippedSvg = `
    <svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
      <rect x="0" y="0" width="${width}" height="${height}" fill="#1D1A17" />
      <polygon points="-40,120 560,60 600,920 -60,890" fill="#F6F3EA" />
      <line x1="40" y1="260" x2="500" y2="230" stroke="#0A0A0A" stroke-width="2" />
      <line x1="40" y1="274" x2="500" y2="244" stroke="#0A0A0A" stroke-width="2" />
      <line x1="40" y1="288" x2="500" y2="258" stroke="#0A0A0A" stroke-width="2" />
      <line x1="40" y1="302" x2="500" y2="272" stroke="#0A0A0A" stroke-width="2" />
      <line x1="40" y1="316" x2="500" y2="286" stroke="#0A0A0A" stroke-width="2" />
    </svg>
  `;
  const clippedBuf = await sharp(Buffer.from(clippedSvg)).png().toBuffer();

  return {
    solidBlack: await encodeFrame(blackPng, width, height, fullQuad, 'solid-black'),
    solidWhite: await encodeFrame(whitePng, width, height, fullQuad, 'solid-white'),
    tinyFragment: await encodeFrame(tinyBuf, width, height, fullQuad, 'tiny-fragment'),
    clippedEdgeSheet: await encodeFrame(
      clippedBuf,
      width,
      height,
      [
        { x: 0, y: 0.13 },
        { x: 0.875, y: 0.068 },
        { x: 0.9375, y: 1 },
        { x: 0, y: 1 },
      ],
      'clipped-edge-sheet',
    ),
  };
}
