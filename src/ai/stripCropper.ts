import type sharp from 'sharp';
import type { ScanMode } from '../types/scanner';

export const DEFAULT_STRIP_MAX_WIDTH_PX = 640;
export const DEFAULT_STRIP_JPEG_QUALITY = 0.78;
export const PARTS_TOP_CROP_RATIO = 0.28;
export const BOOK_TOP_CROP_RATIO = 0.12;
export const BOOK_BOTTOM_CROP_RATIO = 0.12;

export interface StripGeometry {
  mode: ScanMode;
  sourceWidth: number;
  sourceHeight: number;
  topCropHeight: number;
  bottomCropY: number;
  bottomCropHeight: number;
  outputWidth: number;
  outputTopHeight: number;
  outputBottomHeight: number;
  outputHeight: number;
}

export interface StripRasterBackend {
  cropAndResize(
    blob: Blob,
    mode: ScanMode,
    maxWidthPx: number,
    jpegQuality: number,
  ): Promise<Blob>;
}

export interface StripCropOptions {
  maxWidthPx?: number;
  jpegQuality?: number;
  backend?: StripRasterBackend;
}

export function computeStripGeometry(
  srcWidth: number,
  srcHeight: number,
  mode: ScanMode,
  maxWidthPx = DEFAULT_STRIP_MAX_WIDTH_PX,
): StripGeometry {
  if (
    !Number.isFinite(srcWidth) ||
    !Number.isFinite(srcHeight) ||
    srcWidth <= 0 ||
    srcHeight <= 0
  ) {
    throw new Error('Ongeldige afbeeldingsafmetingen voor strookuitsnede.');
  }
  if (!Number.isFinite(maxWidthPx) || maxWidthPx <= 0) {
    throw new Error('Ongeldige maximale breedte voor strookuitsnede.');
  }

  const sourceWidth = Math.max(1, Math.round(srcWidth));
  const sourceHeight = Math.max(1, Math.round(srcHeight));
  const targetMaxWidth = Math.max(1, Math.round(maxWidthPx));
  const scale = Math.min(1, targetMaxWidth / sourceWidth);
  const outputWidth = Math.max(1, Math.round(sourceWidth * scale));

  if (mode === 'PARTS') {
    const topCropHeight = Math.max(
      1,
      Math.min(sourceHeight, Math.round(sourceHeight * PARTS_TOP_CROP_RATIO)),
    );
    const outputTopHeight = Math.max(1, Math.round(topCropHeight * scale));
    return {
      mode,
      sourceWidth,
      sourceHeight,
      topCropHeight,
      bottomCropY: 0,
      bottomCropHeight: 0,
      outputWidth,
      outputTopHeight,
      outputBottomHeight: 0,
      outputHeight: outputTopHeight,
    };
  }

  const topCropHeight = Math.max(
    1,
    Math.min(sourceHeight, Math.round(sourceHeight * BOOK_TOP_CROP_RATIO)),
  );
  const bottomCropHeight = Math.max(
    1,
    Math.min(sourceHeight, Math.round(sourceHeight * BOOK_BOTTOM_CROP_RATIO)),
  );
  const bottomCropY = Math.max(0, sourceHeight - bottomCropHeight);
  const outputTopHeight = Math.max(1, Math.round(topCropHeight * scale));
  const outputBottomHeight = Math.max(1, Math.round(bottomCropHeight * scale));

  return {
    mode,
    sourceWidth,
    sourceHeight,
    topCropHeight,
    bottomCropY,
    bottomCropHeight,
    outputWidth,
    outputTopHeight,
    outputBottomHeight,
    outputHeight: outputTopHeight + outputBottomHeight,
  };
}

function isNodeRuntime(): boolean {
  return (
    typeof process !== 'undefined' &&
    typeof process.versions === 'object' &&
    process.versions !== null &&
    Boolean(process.versions.node)
  );
}

function canUseBrowserRaster(): boolean {
  if (isNodeRuntime()) {
    return false;
  }
  if (typeof createImageBitmap !== 'function') {
    return false;
  }
  if (typeof OffscreenCanvas !== 'undefined') {
    try {
      const probe = new OffscreenCanvas(1, 1);
      if (probe.getContext('2d') !== null) {
        return true;
      }
    } catch {
      // Fall through to HTMLCanvasElement probe
    }
  }
  if (
    typeof document !== 'undefined' &&
    typeof document.createElement === 'function'
  ) {
    try {
      const canvas = document.createElement('canvas');
      return canvas.getContext('2d') !== null;
    } catch {
      return false;
    }
  }
  return false;
}

async function cropWithBrowserCanvas(
  blob: Blob,
  mode: ScanMode,
  maxWidthPx: number,
  jpegQuality: number,
): Promise<Blob> {
  const bitmap = await createImageBitmap(blob);
  try {
    const geom = computeStripGeometry(
      bitmap.width,
      bitmap.height,
      mode,
      maxWidthPx,
    );

    if (typeof OffscreenCanvas !== 'undefined') {
      const offscreen = new OffscreenCanvas(geom.outputWidth, geom.outputHeight);
      const ctx = offscreen.getContext('2d');
      if (ctx) {
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, geom.outputWidth, geom.outputHeight);
        ctx.drawImage(
          bitmap,
          0,
          0,
          geom.sourceWidth,
          geom.topCropHeight,
          0,
          0,
          geom.outputWidth,
          geom.outputTopHeight,
        );
        if (mode === 'BOOK') {
          ctx.drawImage(
            bitmap,
            0,
            geom.bottomCropY,
            geom.sourceWidth,
            geom.bottomCropHeight,
            0,
            geom.outputTopHeight,
            geom.outputWidth,
            geom.outputBottomHeight,
          );
        }
        return await offscreen.convertToBlob({
          type: 'image/jpeg',
          quality: jpegQuality,
        });
      }
    }

    const canvas = document.createElement('canvas');
    canvas.width = geom.outputWidth;
    canvas.height = geom.outputHeight;
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      throw new Error('Geen 2D-canvascontext beschikbaar voor strookuitsnede.');
    }

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, geom.outputWidth, geom.outputHeight);
    ctx.drawImage(
      bitmap,
      0,
      0,
      geom.sourceWidth,
      geom.topCropHeight,
      0,
      0,
      geom.outputWidth,
      geom.outputTopHeight,
    );
    if (mode === 'BOOK') {
      ctx.drawImage(
        bitmap,
        0,
        geom.bottomCropY,
        geom.sourceWidth,
        geom.bottomCropHeight,
        0,
        geom.outputTopHeight,
        geom.outputWidth,
        geom.outputBottomHeight,
      );
    }

    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (result) => {
          if (result) {
            resolve(result);
          } else {
            reject(new Error('Canvas.toBlob gaf geen JPEG-blob terug.'));
          }
        },
        'image/jpeg',
        jpegQuality,
      );
    });
  } finally {
    bitmap.close();
  }
}

type SharpFactory = typeof sharp;

async function loadSharp(): Promise<SharpFactory> {
  const sharpPkg = 'sharp';
  const imported = (await import(/* @vite-ignore */ sharpPkg)) as {
    default?: SharpFactory;
  };
  return imported.default ?? (imported as unknown as SharpFactory);
}

async function cropWithSharp(
  blob: Blob,
  mode: ScanMode,
  maxWidthPx: number,
  jpegQuality: number,
): Promise<Blob> {
  const sharpFn = await loadSharp();
  const inputBytes = new Uint8Array(await blob.arrayBuffer());
  const meta = await sharpFn(inputBytes).metadata();

  if (!meta.width || !meta.height) {
    throw new Error('Kan afbeeldingsafmetingen niet lezen voor strookuitsnede.');
  }

  const geom = computeStripGeometry(meta.width, meta.height, mode, maxWidthPx);
  const qualityInt = Math.max(10, Math.min(100, Math.round(jpegQuality * 100)));

  if (mode === 'PARTS') {
    const outBuf = await sharpFn(inputBytes)
      .extract({
        left: 0,
        top: 0,
        width: geom.sourceWidth,
        height: geom.topCropHeight,
      })
      .resize(geom.outputWidth, geom.outputTopHeight, { fit: 'fill' })
      .jpeg({ quality: qualityInt, mozjpeg: false })
      .toBuffer();

    return new Blob([new Uint8Array(outBuf)], { type: 'image/jpeg' });
  }

  const topBandBuf = await sharpFn(inputBytes)
    .extract({
      left: 0,
      top: 0,
      width: geom.sourceWidth,
      height: geom.topCropHeight,
    })
    .resize(geom.outputWidth, geom.outputTopHeight, { fit: 'fill' })
    .png()
    .toBuffer();

  const bottomBandBuf = await sharpFn(inputBytes)
    .extract({
      left: 0,
      top: geom.bottomCropY,
      width: geom.sourceWidth,
      height: geom.bottomCropHeight,
    })
    .resize(geom.outputWidth, geom.outputBottomHeight, { fit: 'fill' })
    .png()
    .toBuffer();

  const stitchedBuf = await sharpFn({
    create: {
      width: geom.outputWidth,
      height: geom.outputHeight,
      channels: 3,
      background: { r: 255, g: 255, b: 255 },
    },
  })
    .composite([
      { input: topBandBuf, left: 0, top: 0 },
      { input: bottomBandBuf, left: 0, top: geom.outputTopHeight },
    ])
    .jpeg({ quality: qualityInt, mozjpeg: false })
    .toBuffer();

  return new Blob([new Uint8Array(stitchedBuf)], { type: 'image/jpeg' });
}

/**
 * Crops and downscales a cleaned page image into a compact, low-resolution JPEG Blob
 * for optional minimal-token AI analysis:
 * - PARTS: top 28% (within 25%-30%)
 * - BOOK: top 12% + bottom 12% stitched vertically (~24%)
 */
export async function createAnalysisStrip(
  blob: Blob,
  mode: ScanMode,
  options: StripCropOptions = {},
): Promise<Blob> {
  if (!blob || blob.size === 0) {
    throw new Error('Kan geen analyse-strook maken van een lege Blob.');
  }

  const maxWidthPx = options.maxWidthPx ?? DEFAULT_STRIP_MAX_WIDTH_PX;
  const jpegQuality = options.jpegQuality ?? DEFAULT_STRIP_JPEG_QUALITY;

  if (options.backend) {
    return options.backend.cropAndResize(blob, mode, maxWidthPx, jpegQuality);
  }

  if (canUseBrowserRaster()) {
    return cropWithBrowserCanvas(blob, mode, maxWidthPx, jpegQuality);
  }

  return cropWithSharp(blob, mode, maxWidthPx, jpegQuality);
}
