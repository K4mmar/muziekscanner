import fs from 'node:fs/promises';
import { expect, type Download, type Page } from '@playwright/test';
import JSZip from 'jszip';
import {
  PDFArray,
  PDFDict,
  PDFDocument,
  PDFHexString,
  PDFName,
  PDFNumber,
  PDFObject,
  PDFRef,
  PDFStream,
  PDFString,
} from 'pdf-lib';
import sharp from 'sharp';

export interface PdfEmbeddedImageInfo {
  widthPx: number;
  heightPx: number;
  filter?: string;
}

export interface PdfPageInfo {
  pageIndex: number;
  widthPt: number;
  heightPt: number;
  orientation: 'PORTRAIT' | 'LANDSCAPE';
  isExactA4Portrait: boolean;
  isExactA4Landscape: boolean;
  embeddedImages: PdfEmbeddedImageInfo[];
}

export interface PdfOutlineNode {
  title: string;
  pageIndex: number;
  children: PdfOutlineNode[];
}

export interface PdfInspectionResult {
  hasPdfMagicHeader: boolean;
  byteLength: number;
  pageCount: number;
  pages: PdfPageInfo[];
  outlines: PdfOutlineNode[];
  flattenedOutlines: Array<{ title: string; pageIndex: number }>;
}

export interface ZipInspectionResult {
  entryNames: string[];
  pdfEntries: Record<string, PdfInspectionResult>;
  nonPdfEntries: string[];
  hasUnsafePaths: boolean;
}

export interface IndexedDbSnapshot {
  sessions: Array<{
    id: string;
    mode: string;
    status: string;
    rawCaptureCount: number;
    processedPageCount: number;
    bundleCount: number;
  }>;
  rawBlobs: Array<{
    key: string;
    sessionId: string;
    mimeType: string;
    size: number;
    isBlob: boolean;
  }>;
  processedBlobs: Array<{
    key: string;
    sessionId: string;
    mimeType: string;
    size: number;
    isBlob: boolean;
  }>;
}

export interface CapturedGeminiCall {
  url: string;
  apiKeyHeaderOrParam: string | null;
  model: string;
  promptText: string;
  responseMimeType?: string;
  responseSchema?: unknown;
  strips: Array<{
    mimeType: string;
    byteLength: number;
    widthPx: number;
    heightPx: number;
    aspectRatio: number;
  }>;
  rawBody: unknown;
}

export interface PixelInspectionResult {
  width: number;
  height: number;
  pureWhiteRatio: number;
  deepBlackRatio: number;
  midGrayRatio: number;
  meanLuminance: number;
  leftHalfMeanLuminance: number;
  rightHalfMeanLuminance: number;
  centerSeamMeanLuminance: number;
}

async function readInputBytes(
  input: Uint8Array | Buffer | string,
): Promise<Uint8Array> {
  if (typeof input === 'string') {
    const buf = await fs.readFile(input);
    return new Uint8Array(buf);
  }
  return input instanceof Uint8Array ? input : new Uint8Array(input);
}

async function readDownloadBytes(download: Download): Promise<Uint8Array> {
  const filePath = await download.path();
  if (filePath) {
    const buf = await fs.readFile(filePath);
    return new Uint8Array(buf);
  }
  const stream = await download.createReadStream();
  if (!stream) {
    throw new Error(`Download "${download.suggestedFilename()}" has no readable stream or path`);
  }
  const chunks: Buffer[] = [];
  for await (const chunk of stream) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return new Uint8Array(Buffer.concat(chunks));
}

function decodePdfText(obj: unknown): string {
  if (obj instanceof PDFString || obj instanceof PDFHexString) {
    return obj.decodeText();
  }
  return '';
}

function resolvePageIndexFromDest(
  destObj: PDFObject | undefined,
  pdfDoc: PDFDocument,
  pageRefMap: Map<string, number>,
): number {
  const arr = pdfDoc.context.lookupMaybe(destObj, PDFArray);
  if (!arr || arr.size() === 0) {
    return -1;
  }
  const first = arr.get(0);
  if (first instanceof PDFRef) {
    const idx = pageRefMap.get(first.toString());
    if (typeof idx === 'number') {
      return idx;
    }
  }
  return -1;
}

function readOutlineNodes(
  firstRefOrDict: PDFObject | undefined,
  pdfDoc: PDFDocument,
  pageRefMap: Map<string, number>,
  visited: Set<string>,
): PdfOutlineNode[] {
  const nodes: PdfOutlineNode[] = [];
  let current: PDFObject | undefined = firstRefOrDict;

  while (current) {
    if (current instanceof PDFRef) {
      const key = current.toString();
      if (visited.has(key)) break;
      visited.add(key);
    }

    const dict = pdfDoc.context.lookupMaybe(current, PDFDict);
    if (!dict) break;

    const titleObj = pdfDoc.context.lookup(dict.get(PDFName.of('Title')));
    const title = decodePdfText(titleObj);

    let pageIndex = -1;
    const dest = dict.get(PDFName.of('Dest'));
    if (dest) {
      pageIndex = resolvePageIndexFromDest(dest, pdfDoc, pageRefMap);
    }
    if (pageIndex === -1) {
      const action = pdfDoc.context.lookupMaybe(dict.get(PDFName.of('A')), PDFDict);
      if (action) {
        const d = action.get(PDFName.of('D'));
        if (d) {
          pageIndex = resolvePageIndexFromDest(d, pdfDoc, pageRefMap);
        }
      }
    }

    const childFirst = dict.get(PDFName.of('First'));
    const children = childFirst
      ? readOutlineNodes(childFirst, pdfDoc, pageRefMap, visited)
      : [];

    nodes.push({ title, pageIndex, children });
    current = dict.get(PDFName.of('Next'));
  }

  return nodes;
}

function flattenOutlines(
  nodes: PdfOutlineNode[],
): Array<{ title: string; pageIndex: number }> {
  const result: Array<{ title: string; pageIndex: number }> = [];
  for (const node of nodes) {
    result.push({ title: node.title, pageIndex: node.pageIndex });
    if (node.children.length > 0) {
      result.push(...flattenOutlines(node.children));
    }
  }
  return result;
}

export async function inspectPdf(
  input: Uint8Array | Buffer | string,
): Promise<PdfInspectionResult> {
  const bytes = await readInputBytes(input);
  const magic = Buffer.from(bytes.slice(0, 5)).toString('ascii');
  const hasPdfMagicHeader = magic === '%PDF-';

  const pdfDoc = await PDFDocument.load(bytes);
  const pages = pdfDoc.getPages();
  const pageRefMap = new Map<string, number>();
  pages.forEach((p, idx) => {
    pageRefMap.set(p.ref.toString(), idx);
  });

  const pageInfos: PdfPageInfo[] = pages.map((page, pageIndex) => {
    const { width, height } = page.getSize();
    const orientation: 'PORTRAIT' | 'LANDSCAPE' =
      width > height ? 'LANDSCAPE' : 'PORTRAIT';
    const isExactA4Portrait =
      Math.abs(width - 595.28) <= 0.5 && Math.abs(height - 841.89) <= 0.5;
    const isExactA4Landscape =
      Math.abs(width - 841.89) <= 0.5 && Math.abs(height - 595.28) <= 0.5;

    const embeddedImages: PdfEmbeddedImageInfo[] = [];
    const resources = page.node.Resources();
    if (resources) {
      const xObjectDict = pdfDoc.context.lookupMaybe(
        resources.get(PDFName.of('XObject')),
        PDFDict,
      );
      if (xObjectDict) {
        for (const [, val] of xObjectDict.entries()) {
          const xObj = pdfDoc.context.lookupMaybe(val, PDFStream);
          if (!xObj) continue;
          const subtype = xObj.dict.get(PDFName.of('Subtype'));
          if (subtype instanceof PDFName && subtype === PDFName.of('Image')) {
            const wObj = pdfDoc.context.lookupMaybe(
              xObj.dict.get(PDFName.of('Width')),
              PDFNumber,
            );
            const hObj = pdfDoc.context.lookupMaybe(
              xObj.dict.get(PDFName.of('Height')),
              PDFNumber,
            );
            const fObj = xObj.dict.get(PDFName.of('Filter'));
            embeddedImages.push({
              widthPx: wObj ? wObj.asNumber() : 0,
              heightPx: hObj ? hObj.asNumber() : 0,
              filter: fObj instanceof PDFName ? fObj.decodeText() : undefined,
            });
          }
        }
      }
    }

    return {
      pageIndex,
      widthPt: width,
      heightPt: height,
      orientation,
      isExactA4Portrait,
      isExactA4Landscape,
      embeddedImages,
    };
  });

  const outlinesDict = pdfDoc.context.lookupMaybe(
    pdfDoc.catalog.get(PDFName.of('Outlines')),
    PDFDict,
  );
  let outlines: PdfOutlineNode[] = [];
  if (outlinesDict) {
    const first = outlinesDict.get(PDFName.of('First'));
    if (first) {
      outlines = readOutlineNodes(first, pdfDoc, pageRefMap, new Set<string>());
    }
  }

  return {
    hasPdfMagicHeader,
    byteLength: bytes.byteLength,
    pageCount: pages.length,
    pages: pageInfos,
    outlines,
    flattenedOutlines: flattenOutlines(outlines),
  };
}

export async function inspectDownloadedPdf(
  download: Download,
): Promise<PdfInspectionResult> {
  const bytes = await readDownloadBytes(download);
  return inspectPdf(bytes);
}

function isUnsafeZipPath(entryName: string): boolean {
  if (
    entryName.startsWith('/') ||
    entryName.startsWith('\\') ||
    entryName.includes('..') ||
    entryName.includes('\\')
  ) {
    return true;
  }
  for (let i = 0; i < entryName.length; i += 1) {
    if (entryName.charCodeAt(i) < 32) {
      return true;
    }
  }
  return false;
}

export async function inspectZip(
  input: Uint8Array | Buffer | string,
): Promise<ZipInspectionResult> {
  const bytes = await readInputBytes(input);
  const zip = await JSZip.loadAsync(bytes);
  const entryNames: string[] = [];
  const pdfEntries: Record<string, PdfInspectionResult> = {};
  const nonPdfEntries: string[] = [];
  let hasUnsafePaths = false;

  for (const [name, entry] of Object.entries(zip.files)) {
    const rawName = (entry as { unsafeOriginalName?: string }).unsafeOriginalName ?? name;
    if (isUnsafeZipPath(rawName) || isUnsafeZipPath(name)) {
      hasUnsafePaths = true;
    }
    if (entry.dir) continue;
    entryNames.push(name);
    if (name.toLowerCase().endsWith('.pdf')) {
      const pdfBytes = await entry.async('uint8array');
      pdfEntries[name] = await inspectPdf(pdfBytes);
    } else {
      nonPdfEntries.push(name);
    }
  }

  return {
    entryNames,
    pdfEntries,
    nonPdfEntries,
    hasUnsafePaths,
  };
}

export async function inspectDownloadedZip(
  download: Download,
): Promise<ZipInspectionResult> {
  const bytes = await readDownloadBytes(download);
  return inspectZip(bytes);
}

export async function inspectIndexedDb(page: Page): Promise<IndexedDbSnapshot> {
  return page.evaluate(async () => {
    const dbs =
      typeof indexedDB.databases === 'function' ? await indexedDB.databases() : null;
    if (dbs && !dbs.some((d) => d.name === 'MuziekScannerDB')) {
      return { sessions: [], rawBlobs: [], processedBlobs: [] };
    }

    return new Promise<IndexedDbSnapshot>((resolve, reject) => {
      const req = indexedDB.open('MuziekScannerDB');
      req.onerror = () => reject(req.error ?? new Error('Failed to open MuziekScannerDB'));
      req.onsuccess = () => {
        const db = req.result;
        const storeNames = Array.from(db.objectStoreNames);
        const targetStores = ['sessions', 'rawBlobs', 'processedBlobs'].filter((s) =>
          storeNames.includes(s),
        );
        if (targetStores.length === 0) {
          db.close();
          resolve({ sessions: [], rawBlobs: [], processedBlobs: [] });
          return;
        }

        const tx = db.transaction(targetStores, 'readonly');
        const readAll = (name: string): Promise<unknown[]> =>
          new Promise((res, rej) => {
            if (!storeNames.includes(name)) {
              res([]);
              return;
            }
            const r = tx.objectStore(name).getAll();
            r.onsuccess = () => res((r.result as unknown[]) ?? []);
            r.onerror = () => rej(r.error);
          });

        Promise.all([
          readAll('sessions'),
          readAll('rawBlobs'),
          readAll('processedBlobs'),
        ])
          .then(([sessionsRaw, rawBlobsRaw, processedBlobsRaw]) => {
            db.close();
            resolve({
              sessions: sessionsRaw.map((s) => {
                const sess = s as Record<string, unknown>;
                return {
                  id: String(sess.id ?? ''),
                  mode: String(sess.mode ?? ''),
                  status: String(sess.status ?? ''),
                  rawCaptureCount: Array.isArray(sess.rawCaptures)
                    ? sess.rawCaptures.length
                    : 0,
                  processedPageCount: Array.isArray(sess.processedPages)
                    ? sess.processedPages.length
                    : 0,
                  bundleCount: Array.isArray(sess.bundles) ? sess.bundles.length : 0,
                };
              }),
              rawBlobs: rawBlobsRaw.map((b) => {
                const rec = b as Record<string, unknown>;
                const blob = rec.blob as Blob | undefined;
                return {
                  key: String(rec.key ?? ''),
                  sessionId: String(rec.sessionId ?? ''),
                  mimeType: String(rec.mimeType ?? blob?.type ?? ''),
                  size: typeof blob?.size === 'number' ? blob.size : 0,
                  isBlob: blob instanceof Blob,
                };
              }),
              processedBlobs: processedBlobsRaw.map((b) => {
                const rec = b as Record<string, unknown>;
                const blob = rec.blob as Blob | undefined;
                return {
                  key: String(rec.key ?? ''),
                  sessionId: String(rec.sessionId ?? ''),
                  mimeType: String(rec.mimeType ?? blob?.type ?? ''),
                  size: typeof blob?.size === 'number' ? blob.size : 0,
                  isBlob: blob instanceof Blob,
                };
              }),
            });
          })
          .catch((err) => {
            db.close();
            reject(err);
          });
      };
    });
  });
}

export async function readBlobFromIndexedDb(
  page: Page,
  store: 'rawBlobs' | 'processedBlobs',
  key: string,
): Promise<Buffer> {
  const b64 = await page.evaluate(
    async ({ storeName, blobKey }) => {
      return new Promise<string>((resolve, reject) => {
        const req = indexedDB.open('MuziekScannerDB');
        req.onerror = () => reject(req.error ?? new Error('Failed to open MuziekScannerDB'));
        req.onsuccess = () => {
          const db = req.result;
          const tx = db.transaction([storeName], 'readonly');
          const r = tx.objectStore(storeName).get(blobKey);
          r.onerror = () => {
            db.close();
            reject(r.error);
          };
          r.onsuccess = async () => {
            db.close();
            const rec = r.result as { blob?: Blob } | undefined;
            if (!rec?.blob) {
              reject(new Error(`Missing blob "${blobKey}" in ${storeName}`));
              return;
            }
            const bytes = new Uint8Array(await rec.blob.arrayBuffer());
            const chunks: string[] = [];
            const chunkSize = 0x2000;
            for (let i = 0; i < bytes.length; i += chunkSize) {
              chunks.push(String.fromCharCode(...bytes.subarray(i, i + chunkSize)));
            }
            resolve(btoa(chunks.join('')));
          };
        };
      });
    },
    { storeName: store, blobKey: key },
  );
  return Buffer.from(b64, 'base64');
}

export async function assertZeroBase64Everywhere(page: Page): Promise<void> {
  const violations = await page.evaluate(async () => {
    const hits: string[] = [];
    const isBase64Payload = (val: string): boolean => {
      if (/^\s*data:image\//i.test(val) || /^\s*data:[^,]*;base64,/i.test(val)) {
        return true;
      }
      const trimmed = val.trim();
      return trimmed.length >= 256 && /^[A-Za-z0-9+/\r\n]+={0,2}$/.test(trimmed);
    };

    const walk = (val: unknown, path: string, seen: WeakSet<object>) => {
      if (typeof val === 'string') {
        if (isBase64Payload(val)) {
          hits.push(path);
        }
        return;
      }
      if (!val || typeof val !== 'object') return;
      if (
        val instanceof Blob ||
        val instanceof ArrayBuffer ||
        ArrayBuffer.isView(val) ||
        val instanceof Date
      ) {
        return;
      }
      if (seen.has(val)) return;
      seen.add(val);
      if (Array.isArray(val)) {
        val.forEach((item, idx) => walk(item, `${path}[${idx}]`, seen));
      } else {
        for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
          walk(v, `${path}.${k}`, seen);
        }
      }
    };

    // 1. Check localStorage & sessionStorage
    for (let i = 0; i < localStorage.length; i += 1) {
      const k = localStorage.key(i);
      if (k !== null) {
        const v = localStorage.getItem(k) ?? '';
        if (isBase64Payload(v)) hits.push(`localStorage.${k}`);
      }
    }
    for (let i = 0; i < sessionStorage.length; i += 1) {
      const k = sessionStorage.key(i);
      if (k !== null) {
        const v = sessionStorage.getItem(k) ?? '';
        if (isBase64Payload(v)) hits.push(`sessionStorage.${k}`);
      }
    }

    // 2. Check DOM elements
    document.querySelectorAll('img, source').forEach((el, idx) => {
      const src = el.getAttribute('src') ?? '';
      if (/^data:image\//i.test(src)) {
        hits.push(`dom.${el.tagName.toLowerCase()}[${idx}].src`);
      }
    });
    document.querySelectorAll('[style*="data:image"]').forEach((_el, idx) => {
      hits.push(`dom.styleDataImage[${idx}]`);
    });

    // 3. Check IndexedDB MuziekScannerDB
    const dbs =
      typeof indexedDB.databases === 'function' ? await indexedDB.databases() : null;
    if (!dbs || dbs.some((d) => d.name === 'MuziekScannerDB')) {
      await new Promise<void>((resolve) => {
        const req = indexedDB.open('MuziekScannerDB');
        req.onerror = () => resolve();
        req.onsuccess = () => {
          const db = req.result;
          const stores = ['sessions', 'rawBlobs', 'processedBlobs'].filter((s) =>
            db.objectStoreNames.contains(s),
          );
          if (stores.length === 0) {
            db.close();
            resolve();
            return;
          }
          const tx = db.transaction(stores, 'readonly');
          Promise.all(
            stores.map(
              (s) =>
                new Promise<void>((res) => {
                  const r = tx.objectStore(s).getAll();
                  r.onsuccess = () => {
                    walk(r.result, `indexedDB.${s}`, new WeakSet<object>());
                    res();
                  };
                  r.onerror = () => res();
                }),
            ),
          ).then(() => {
            db.close();
            resolve();
          });
        };
      });
    }

    return hits;
  });

  expect(violations, `Unexpected Base64/data:image payloads found: ${violations.join(', ')}`).toEqual([]);
}

export async function clearAllBrowserStorage(
  page: Page,
  opts: { clearCaches?: boolean } = {},
): Promise<void> {
  await page.evaluate(async (clearCaches: boolean) => {
    localStorage.clear();
    sessionStorage.clear();
    await new Promise<void>((resolve) => {
      const req = indexedDB.deleteDatabase('MuziekScannerDB');
      req.onsuccess = () => resolve();
      req.onerror = () => resolve();
      req.onblocked = () => resolve();
    });
    if (clearCaches && 'caches' in window) {
      const names = await caches.keys();
      await Promise.all(names.map((n) => caches.delete(n)));
    }
  }, opts.clearCaches ?? false);
}

export async function installOfflineNetworkGuard(
  page: Page,
  opts: { allowGoogleApis?: boolean } = {},
): Promise<{
  getBlockedRequests: () => Array<{ url: string; resourceType: string }>;
  assertZeroExternalRequests: () => void;
}> {
  const blocked: Array<{ url: string; resourceType: string }> = [];
  const allowGoogle = opts.allowGoogleApis ?? false;

  await page.route('**/*', async (route) => {
    const req = route.request();
    const url = req.url();
    if (
      url.startsWith('http://localhost:4179/') ||
      url.startsWith('http://127.0.0.1:4179/') ||
      url.startsWith('blob:') ||
      url.startsWith('data:')
    ) {
      await route.continue();
      return;
    }
    if (allowGoogle && url.includes('generativelanguage.googleapis.com')) {
      await route.continue();
      return;
    }
    blocked.push({ url, resourceType: req.resourceType() });
    await route.abort('internetdisconnected');
  });

  return {
    getBlockedRequests: () => [...blocked],
    assertZeroExternalRequests: () => {
      expect(
        blocked,
        `Unexpected external network requests: ${blocked.map((b) => b.url).join(', ')}`,
      ).toEqual([]);
    },
  };
}

export async function installGeminiRouteMock(
  page: Page,
  responder: (
    call: CapturedGeminiCall,
    callIndex: number,
  ) => {
    status?: number;
    jsonBody?: unknown;
    rawTextBody?: string;
    abort?: boolean;
  },
): Promise<{
  getCalls: () => CapturedGeminiCall[];
}> {
  const calls: CapturedGeminiCall[] = [];

  await page.route('**/generativelanguage.googleapis.com/**', async (route) => {
    const req = route.request();
    const url = req.url();
    const parsedUrl = new URL(url);
    const apiKey =
      req.headers()['x-goog-api-key'] ?? parsedUrl.searchParams.get('key');
    const modelMatch = /\/models\/([^/:]+)/.exec(parsedUrl.pathname);
    const model = modelMatch ? modelMatch[1] : 'unknown';

    let rawBody: unknown = null;
    try {
      rawBody = req.postDataJSON();
    } catch {
      rawBody = req.postData();
    }

    const bodyObj = (rawBody && typeof rawBody === 'object' ? rawBody : {}) as Record<
      string,
      unknown
    >;
    const contents = Array.isArray(bodyObj.contents) ? bodyObj.contents : [];
    const promptChunks: string[] = [];
    const strips: CapturedGeminiCall['strips'] = [];

    for (const content of contents) {
      const parts = Array.isArray((content as Record<string, unknown>)?.parts)
        ? ((content as Record<string, unknown>).parts as Array<Record<string, unknown>>)
        : [];
      for (const part of parts) {
        if (typeof part.text === 'string') {
          promptChunks.push(part.text);
        }
        const inline = (part.inlineData ?? part.inline_data) as
          | { mimeType?: string; mime_type?: string; data?: string }
          | undefined;
        if (inline && typeof inline.data === 'string') {
          const buf = Buffer.from(inline.data, 'base64');
          const meta = await sharp(buf).metadata();
          const w = meta.width ?? 0;
          const h = meta.height ?? 0;
          strips.push({
            mimeType: inline.mimeType ?? inline.mime_type ?? 'image/jpeg',
            byteLength: buf.byteLength,
            widthPx: w,
            heightPx: h,
            aspectRatio: h > 0 ? w / h : 0,
          });
        }
      }
    }

    const genCfg = (bodyObj.generationConfig ??
      bodyObj.generation_config ??
      {}) as Record<string, unknown>;

    const captured: CapturedGeminiCall = {
      url,
      apiKeyHeaderOrParam: apiKey,
      model,
      promptText: promptChunks.join('\n'),
      responseMimeType:
        typeof (genCfg.responseMimeType ?? genCfg.response_mime_type) === 'string'
          ? String(genCfg.responseMimeType ?? genCfg.response_mime_type)
          : undefined,
      responseSchema: genCfg.responseSchema ?? genCfg.response_schema,
      strips,
      rawBody,
    };

    const callIndex = calls.length;
    calls.push(captured);

    const reply = responder(captured, callIndex);
    if (reply.abort) {
      await route.abort('failed');
      return;
    }

    await route.fulfill({
      status: reply.status ?? 200,
      contentType:
        reply.rawTextBody !== undefined ? 'text/plain; charset=utf-8' : 'application/json',
      body:
        reply.rawTextBody !== undefined
          ? reply.rawTextBody
          : JSON.stringify(reply.jsonBody ?? {}),
    });
  });

  return {
    getCalls: () => [...calls],
  };
}

export async function inspectImagePixels(
  imageBuffer: Buffer,
): Promise<PixelInspectionResult> {
  const { data, info } = await sharp(imageBuffer)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const width = info.width;
  const height = info.height;
  const totalPixels = width * height;
  let pureWhite = 0;
  let deepBlack = 0;
  let midGray = 0;
  let sumLum = 0;
  let leftSum = 0;
  let leftCount = 0;
  let rightSum = 0;
  let rightCount = 0;
  let seamSum = 0;
  let seamCount = 0;

  const seamMinX = Math.floor(width * 0.45);
  const seamMaxX = Math.ceil(width * 0.55);

  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const idx = (y * width + x) * 3;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
      sumLum += lum;

      if (r >= 250 && g >= 250 && b >= 250) {
        pureWhite += 1;
      } else if (r <= 30 && g <= 30 && b <= 30) {
        deepBlack += 1;
      } else if (
        r >= 70 &&
        r <= 190 &&
        g >= 70 &&
        g <= 190 &&
        b >= 70 &&
        b <= 190 &&
        Math.abs(r - g) <= 22 &&
        Math.abs(g - b) <= 22
      ) {
        midGray += 1;
      }

      if (x < width / 2) {
        leftSum += lum;
        leftCount += 1;
      } else {
        rightSum += lum;
        rightCount += 1;
      }

      if (x >= seamMinX && x <= seamMaxX) {
        seamSum += lum;
        seamCount += 1;
      }
    }
  }

  return {
    width,
    height,
    pureWhiteRatio: totalPixels > 0 ? pureWhite / totalPixels : 0,
    deepBlackRatio: totalPixels > 0 ? deepBlack / totalPixels : 0,
    midGrayRatio: totalPixels > 0 ? midGray / totalPixels : 0,
    meanLuminance: totalPixels > 0 ? sumLum / totalPixels : 0,
    leftHalfMeanLuminance: leftCount > 0 ? leftSum / leftCount : 0,
    rightHalfMeanLuminance: rightCount > 0 ? rightSum / rightCount : 0,
    centerSeamMeanLuminance: seamCount > 0 ? seamSum / seamCount : 0,
  };
}
