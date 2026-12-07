import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from '@testing-library/react';
import { IDBFactory, IDBKeyRange } from 'fake-indexeddb';
import { PNG } from 'pngjs';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import App, { detectTitleHeaderForCleanBlob } from '../src/App';
import { LiveDetector } from '../src/camera/liveDetector';
import { ScannerView } from '../src/components/ScannerView';
import { cvClient } from '../src/cv/cvClient';
import * as cvPipeline from '../src/cv/cvPipeline';
import * as pdfBuilder from '../src/export/pdfBuilder';
import { PointerListener } from '../src/input/pointerListener';
import {
  MuziekScannerDB,
  containsBase64,
  getActiveObjectUrlCount,
  getSession,
  putProcessedBlob,
  putRawBlob,
  revokeAllObjectUrls,
  saveSession,
  setDefaultDb,
} from '../src/db/storage';
import {
  GEMINI_API_KEY_STORAGE_KEY,
  SETTINGS_STORAGE_KEY,
  SessionProvider,
} from '../src/store/sessionStore';
import type {
  LiveDetectionResult,
  ProcessedPage,
  RawCaptureItem,
  ScanSession,
} from '../src/types/scanner';

function createPngBlob(
  width: number,
  height: number,
  draw?: (png: PNG) => void,
): Blob {
  const png = new PNG({ width, height });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = 255;
    png.data[i + 1] = 255;
    png.data[i + 2] = 255;
    png.data[i + 3] = 255;
  }
  draw?.(png);
  const buffer = PNG.sync.write(png);
  return new Blob([new Uint8Array(buffer)], { type: 'image/png' });
}

function drawHorizontalLine(
  png: PNG,
  y: number,
  xStart: number,
  xEnd: number,
  thickness = 1,
): void {
  for (let dy = 0; dy < thickness; dy += 1) {
    const py = y + dy;
    if (py < 0 || py >= png.height) continue;
    for (let x = xStart; x <= xEnd; x += 1) {
      if (x < 0 || x >= png.width) continue;
      const idx = (py * png.width + x) * 4;
      png.data[idx] = 0;
      png.data[idx + 1] = 0;
      png.data[idx + 2] = 0;
      png.data[idx + 3] = 255;
    }
  }
}

function installMockCamera(options: { permissionDenied?: boolean } = {}) {
  const track = {
    stop: vi.fn(),
    getCapabilities: vi.fn(() => ({
      focusMode: ['continuous', 'manual'],
      exposureMode: ['continuous', 'manual'],
      whiteBalanceMode: ['continuous', 'manual'],
      width: { min: 640, max: 4000 },
      height: { min: 480, max: 3000 },
    })),
    applyConstraints: vi.fn(async () => undefined),
  };
  const baseStream =
    typeof MediaStream === 'function' ? new MediaStream() : ({} as MediaStream);
  const stream = Object.assign(baseStream, {
    getVideoTracks: () => [track],
    getTracks: () => [track],
  });

  const getUserMedia = vi.fn(async () => {
    if (options.permissionDenied) {
      const err = new Error('Permission denied');
      err.name = 'NotAllowedError';
      throw err;
    }
    return stream as unknown as MediaStream;
  });

  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia },
  });

  const sampleBlob = createPngBlob(120, 160);
  const takePhoto = vi.fn(async () => sampleBlob);

  class MockImageCapture {
    takePhoto = takePhoto;
    getPhotoCapabilities = vi.fn(async () => ({
      imageWidth: { min: 640, max: 4000, step: 1 },
      imageHeight: { min: 480, max: 3000, step: 1 },
    }));
  }

  Object.defineProperty(globalThis, 'ImageCapture', {
    configurable: true,
    writable: true,
    value: MockImageCapture,
  });

  if (typeof HTMLMediaElement !== 'undefined') {
    Object.defineProperty(HTMLMediaElement.prototype, 'play', {
      configurable: true,
      writable: true,
      value: vi.fn(async () => undefined),
    });
  }
  if (typeof HTMLVideoElement !== 'undefined') {
    Object.defineProperty(HTMLVideoElement.prototype, 'play', {
      configurable: true,
      writable: true,
      value: vi.fn(async () => undefined),
    });
  }

  return { getUserMedia, takePhoto, track };
}

async function seedReviewSession(
  db: MuziekScannerDB,
  mode: 'PARTS' | 'BOOK' = 'PARTS',
  pageCount = 2,
): Promise<ScanSession> {
  const sessionId = `session-${mode.toLowerCase()}-1`;
  const now = Date.now();
  const rawCaptures: RawCaptureItem[] = [];
  const processedPages: ProcessedPage[] = [];
  const cleanBlob = createPngBlob(200, 280);
  const thumbBlob = createPngBlob(60, 84);
  const rawBlob = createPngBlob(200, 280);

  for (let i = 0; i < pageCount; i += 1) {
    const rawId = `raw-${i + 1}`;
    const rawKey = `raw:${sessionId}:${rawId}`;
    await putRawBlob(
      { key: rawKey, sessionId, blob: rawBlob, mimeType: 'image/png' },
      db,
    );
    rawCaptures.push({
      id: rawId,
      sessionId,
      mode,
      timestamp: now + i,
      rawBlobKey: rawKey,
      detectedQuad: [
        { x: 0.05, y: 0.05 },
        { x: 0.95, y: 0.05 },
        { x: 0.95, y: 0.95 },
        { x: 0.05, y: 0.95 },
      ],
      manualDividerAfter: false,
      rotationDeg: 0,
    });

    const pageId = `page-${i + 1}`;
    const cleanKey = `clean:${sessionId}:${pageId}:init`;
    const thumbKey = `thumb:${sessionId}:${pageId}:init`;
    await putProcessedBlob(
      { key: cleanKey, sessionId, blob: cleanBlob, mimeType: 'image/png' },
      db,
    );
    await putProcessedBlob(
      { key: thumbKey, sessionId, blob: thumbBlob, mimeType: 'image/png' },
      db,
    );

    processedPages.push({
      id: pageId,
      sessionId,
      rawCaptureId: rawId,
      sequenceIndex: i,
      spreadSide: mode === 'BOOK' ? (i % 2 === 0 ? 'LEFT' : 'RIGHT') : 'SINGLE',
      cleanBlobKey: cleanKey,
      thumbBlobKey: thumbKey,
      widthPx: 200,
      heightPx: 280,
      rotationDeg: 0,
      colorMode: 'BW',
    });
  }

  const session: ScanSession = {
    id: sessionId,
    name: mode === 'PARTS' ? 'Partijen-sessie' : 'Lesboek-sessie',
    mode,
    defaultColorMode: 'BW',
    createdAt: now,
    updatedAt: now,
    status: 'REVIEW',
    rawCaptures,
    rawCaptureIds: rawCaptures.map((r) => r.id),
    processedPages,
    partMetadata:
      mode === 'PARTS'
        ? Object.fromEntries(
            processedPages.map((p, idx) => [
              p.id,
              {
                pageId: p.id,
                startsNewPart: idx === 0,
                titel: '',
                instrument: '',
                partijNummer: '',
                stemming: '',
                paginaInPartij: idx + 1,
              },
            ]),
          )
        : {},
    bookMetadata: {},
    bundles: [
      {
        id: mode === 'PARTS' ? 'part-bundle-1' : 'book-bundle-1',
        mode,
        filename: mode === 'PARTS' ? 'Partij_1' : 'Lesboek_Bundel',
        pageIds: processedPages.map((p) => p.id),
        bookmarks: processedPages.map((_, idx) => ({
          title: `Pagina ${idx + 1}`,
          pageIndexInBundle: idx,
        })),
      },
    ],
  };

  await saveSession(session, db);
  return session;
}

describe('M5 Dutch UI, Offline Workflows, Settings & ObjectURL Safety', () => {
  let idb: IDBFactory;
  let db: MuziekScannerDB;

  beforeEach(() => {
    idb = new IDBFactory();
    db = new MuziekScannerDB(`test-m5-${Math.random().toString(36).slice(2)}`, {
      indexedDB: idb,
      IDBKeyRange,
    });
    setDefaultDb(db);
    localStorage.clear();
  });

  afterEach(async () => {
    cleanup();
    revokeAllObjectUrls();
    setDefaultDb(null);
    await db.close();
    localStorage.clear();
    vi.restoreAllMocks();
  });

  it('rendert Nederlandstalige ScannerView, schakelt tussen Partijen/Lesboek, toont boeknaad en ondersteunt Dimscherm', async () => {
    installMockCamera();
    render(createElement(App, { db }));

    await waitFor(() => {
      expect(
        screen.getByRole('heading', {
          name: /Bladmuziek & Lesboek Scanner Studio/i,
        }),
      ).toBeTruthy();
    });

    expect(screen.getByTestId('mode-parts').getAttribute('aria-selected')).toBe(
      'true',
    );
    expect(screen.queryByTestId('book-seam-line')).toBeNull();
    expect(
      (screen.getByTestId('review-btn') as HTMLButtonElement).disabled,
    ).toBe(true);

    // Switch to BOOK mode -> dashed center seam guide appears
    fireEvent.click(screen.getByTestId('mode-book'));
    await waitFor(() => {
      expect(screen.getByTestId('book-seam-line')).toBeTruthy();
    });

    // Switch back to PARTS mode -> seam guide hidden
    fireEvent.click(screen.getByTestId('mode-parts'));
    await waitFor(() => {
      expect(screen.queryByTestId('book-seam-line')).toBeNull();
    });

    // Dimscherm toggle & dismiss
    fireEvent.click(screen.getByTestId('dim-screen-btn'));
    const dimRegion = screen.getByRole('region', { name: /Dim-modus/i });
    expect(dimRegion).toBeTruthy();
    fireEvent.click(dimRegion);
    expect(screen.queryByTestId('dim-overlay')).toBeNull();
  });

  it('toont duidelijke Nederlandse foutmelding bij geweigerde cameratoestemming zonder te crashen', async () => {
    installMockCamera({ permissionDenied: true });
    render(createElement(App, { db }));

    await waitFor(() => {
      expect(
        screen.getByText(/Cameratoegang geweigerd|toestemming/i),
      ).toBeTruthy();
    });
    expect(screen.getByTestId('scan-now-btn')).toBeTruthy();
  });

  it('slaat snelle opnames sequentieel op zonder race-verlies en slaat Instellingen persistent op', async () => {
    const cam = installMockCamera();
    render(createElement(App, { db }));

    await waitFor(() => {
      expect(screen.getByTestId('scan-now-btn')).toBeTruthy();
    });

    // Open Instellingen and verify typing HID keys inside input does NOT trigger scan
    fireEvent.click(screen.getByTestId('settings-btn'));
    const dialog = screen.getByRole('dialog', { name: /Instellingen/i });
    expect(dialog).toBeTruthy();

    const apiInput = screen.getByTestId('gemini-api-key-input');
    fireEvent.change(apiInput, { target: { value: 'AIzaTestKey123' } });
    fireEvent.keyDown(apiInput, { key: 'b' });
    fireEvent.keyDown(apiInput, { key: 'Enter' });

    fireEvent.change(screen.getByTestId('stabilization-ms-input'), {
      target: { value: '1200' },
    });
    fireEvent.change(screen.getByTestId('sensitivity-input'), {
      target: { value: '0.75' },
    });
    fireEvent.click(screen.getByTestId('settings-save-btn'));

    expect(localStorage.getItem(GEMINI_API_KEY_STORAGE_KEY)).toBe(
      'AIzaTestKey123',
    );
    const savedSettings = JSON.parse(
      localStorage.getItem(SETTINGS_STORAGE_KEY) || '{}',
    );
    expect(savedSettings.stabilizationMs).toBe(1200);
    expect(savedSettings.motionSensitivity).toBe(0.75);
    expect(cam.takePhoto).toHaveBeenCalledTimes(0);

    // Burst 4 rapid clicks -> all 4 persisted
    expect(cam.getUserMedia).toHaveBeenCalledTimes(1);
    const scanBtn = screen.getByTestId('scan-now-btn');
    fireEvent.click(scanBtn);
    fireEvent.click(scanBtn);
    fireEvent.click(scanBtn);
    fireEvent.click(scanBtn);

    await waitFor(() => {
      expect(cam.takePhoto).toHaveBeenCalledTimes(4);
    });
    await waitFor(async () => {
      const count = await db.rawBlobs.count();
      expect(count).toBe(4);
    });
  });

  it('herstelt REVIEW-sessie na reload, gebruikt alleen blob: ObjectURLs (nul Base64) en geeft URLs vrij bij verlaten', async () => {
    installMockCamera();
    await seedReviewSession(db, 'PARTS', 2);

    const revokeSpy = vi.spyOn(URL, 'revokeObjectURL');
    render(createElement(App, { db }));

    await waitFor(() => {
      expect(screen.getAllByTestId('review-page-card')).toHaveLength(2);
    });

    await waitFor(() => {
      const imgs = document.querySelectorAll('img');
      expect(imgs.length).toBe(2);
      imgs.forEach((img) => {
        const src = img.getAttribute('src') ?? '';
        expect(src.startsWith('blob:')).toBe(true);
        expect(src).not.toContain('data:image/');
      });
    });

    const sessionInDb = await getSession('session-parts-1', db);
    expect(containsBase64(sessionInDb)).toBe(false);
    expect(getActiveObjectUrlCount()).toBeGreaterThanOrEqual(2);

    fireEvent.click(screen.getByTestId('back-to-scanner-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('scan-now-btn')).toBeTruthy();
    });
    await waitFor(() => {
      expect(revokeSpy).toHaveBeenCalled();
      expect(getActiveObjectUrlCount()).toBe(0);
    });
  });

  it('ondersteunt splitsen, samenvoegen, handmatige bewerking -> 0 AI-stroken en nul automatische AI-calls', async () => {
    installMockCamera();
    await seedReviewSession(db, 'PARTS', 2);
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    render(createElement(App, { db }));

    await waitFor(() => {
      expect(screen.getAllByTestId('export-bundle')).toHaveLength(1);
    });

    // Page 0 split is disabled; page 1 split creates 2 bundles
    const splitButtons = screen.getAllByTestId('split-bundle-btn');
    expect((splitButtons[0] as HTMLButtonElement).disabled).toBe(true);
    expect((splitButtons[1] as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(splitButtons[1]);
    await waitFor(() => {
      expect(screen.getAllByTestId('export-bundle')).toHaveLength(2);
    });

    // First bundle merge is disabled; second bundle merges back to 1
    const mergeButtons = screen.getAllByTestId('merge-prev-btn');
    expect((mergeButtons[0] as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(mergeButtons[1]);
    await waitFor(() => {
      expect(screen.getAllByTestId('export-bundle')).toHaveLength(1);
    });

    // AI button shows 2 unresolved strips initially; clicking without key shows Dutch prompt & 0 network calls
    const aiBtn = screen.getByTestId('ai-analyze-btn');
    expect(aiBtn.textContent).toContain('2 stroken');
    fireEvent.click(aiBtn);
    await waitFor(() => {
      expect(screen.getByText(/Geen Gemini API-sleutel/i)).toBeTruthy();
    });
    expect(fetchSpy).not.toHaveBeenCalled();

    // Manually editing bundle filename marks pages manuallyEdited -> AI count drops to 0
    fireEvent.change(screen.getByTestId('bundle-filename-input'), {
      target: { value: '1e_Trompet_Bb' },
    });
    await waitFor(() => {
      expect(screen.getByTestId('ai-analyze-btn').textContent).toContain(
        '0 stroken',
      );
    });
  });

  it('toont Nederlandse herstelmelding als processedBlobs ontbreken tijdens REVIEW', async () => {
    installMockCamera();
    await seedReviewSession(db, 'PARTS', 1);
    await db.processedBlobs.clear();

    render(createElement(App, { db }));

    await waitFor(() => {
      expect(screen.getByTestId('reprocess-missing-btn')).toBeTruthy();
    });
    expect(
      screen.getAllByText(/Afbeelding ontbreekt in lokale opslag/i).length,
    ).toBeGreaterThanOrEqual(1);
  });

  it('ondersteunt Hoeken aanpassen (QuadEditorModal) en werkt processedBlobs bij zonder oude blobs achter te laten', async () => {
    installMockCamera();
    await seedReviewSession(db, 'PARTS', 1);

    const newCleanBlob = createPngBlob(200, 280);
    const newThumbBlob = createPngBlob(60, 84);
    const processSpy = vi
      .spyOn(cvClient, 'processCapture')
      .mockResolvedValue({
        requestId: 'req-1',
        rawCaptureId: 'raw-1',
        outputs: [
          {
            spreadSide: 'SINGLE',
            cleanBlob: newCleanBlob,
            thumbBlob: newThumbBlob,
            widthPx: 2480,
            heightPx: 3508,
          },
        ],
      });

    render(createElement(App, { db }));

    await waitFor(() => {
      expect(screen.getByTestId('adjust-corners-btn')).toBeTruthy();
    });

    // Open & Cancel leaves blobs untouched
    fireEvent.click(screen.getByTestId('adjust-corners-btn'));
    expect(screen.getByTestId('quad-editor-dialog')).toBeTruthy();
    expect(screen.getByTestId('quad-handle-0')).toBeTruthy();
    expect(screen.getByTestId('quad-handle-3')).toBeTruthy();

    fireEvent.click(screen.getByTestId('quad-cancel-btn'));
    expect(screen.queryByTestId('quad-editor-dialog')).toBeNull();
    expect(processSpy).not.toHaveBeenCalled();

    // Open, move handle via keyboard, confirm -> re-processes and replaces blobs cleanly
    fireEvent.click(screen.getByTestId('adjust-corners-btn'));
    const handle0 = screen.getByTestId('quad-handle-0');
    fireEvent.keyDown(handle0, { key: 'ArrowRight' });
    fireEvent.click(screen.getByTestId('quad-confirm-btn'));

    await waitFor(async () => {
      expect(processSpy).toHaveBeenCalledTimes(1);
      const sessionNow = await getSession('session-parts-1', db);
      expect(sessionNow?.processedPages[0].widthPx).toBe(2480);
    });
    expect(await db.processedBlobs.count()).toBe(2);
    const session = await getSession('session-parts-1', db);
    expect(session?.processedPages[0].cleanBlobKey).not.toContain(':init');
  });

  it('exporteert offline PDF en ZIP via ExportPanel zonder uitgaande netwerkaanroepen', async () => {
    installMockCamera();
    await seedReviewSession(db, 'PARTS', 2);

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const anchorClicks: string[] = [];
    const origCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation((tagName: string) => {
      const el = origCreateElement(tagName);
      if (tagName.toLowerCase() === 'a') {
        vi.spyOn(el as HTMLAnchorElement, 'click').mockImplementation(() => {
          anchorClicks.push((el as HTMLAnchorElement).download);
        });
      }
      return el;
    });

    render(createElement(App, { db }));

    await waitFor(() => {
      expect(screen.getByTestId('export-btn')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('export-btn'));
    expect(screen.getByTestId('export-panel')).toBeTruthy();

    fireEvent.click(screen.getByTestId('download-zip-btn'));
    await waitFor(() => {
      expect(anchorClicks.some((name) => name.endsWith('.zip'))).toBe(true);
      expect(
        (screen.getByTestId('download-bundle-pdf-btn') as HTMLButtonElement)
          .disabled,
      ).toBe(false);
    });

    fireEvent.click(screen.getByTestId('download-bundle-pdf-btn'));
    await waitFor(() => {
      expect(anchorClicks.some((name) => name.endsWith('.pdf'))).toBe(true);
    });

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('maskeert de buitenste 2% rand naar #FFFFFF voor detectHasTitleHeader zodat randartefacten geen valse titelkop geven', async () => {
    // Continuation page: 1-px dark border on outer edges + 5 staff lines near top, NO title text
    const contBlob = createPngBlob(400, 560, (png) => {
      drawHorizontalLine(png, 0, 0, 399, 2);
      drawHorizontalLine(png, 50, 30, 370, 1);
      drawHorizontalLine(png, 58, 30, 370, 1);
      drawHorizontalLine(png, 66, 30, 370, 1);
      drawHorizontalLine(png, 74, 30, 370, 1);
      drawHorizontalLine(png, 82, 30, 370, 1);
    });

    // Title page: thick title block above the 5 staff lines inside the safe interior
    const titleBlob = createPngBlob(400, 560, (png) => {
      drawHorizontalLine(png, 26, 90, 310, 10);
      drawHorizontalLine(png, 70, 30, 370, 1);
      drawHorizontalLine(png, 78, 30, 370, 1);
      drawHorizontalLine(png, 86, 30, 370, 1);
      drawHorizontalLine(png, 94, 30, 370, 1);
      drawHorizontalLine(png, 102, 30, 370, 1);
    });

    expect(await detectTitleHeaderForCleanBlob(contBlob)).toBe(false);
    expect(await detectTitleHeaderForCleanBlob(titleBlob)).toBe(true);
  });

  it('pauzeert LiveDetector tijdens batchverwerking en hervat na terugkeer naar false', async () => {
    installMockCamera();
    const startSpy = vi.spyOn(LiveDetector.prototype, 'start');
    const stopSpy = vi.spyOn(LiveDetector.prototype, 'stop');

    const onOpenSettings = vi.fn();
    const onOpenReview = vi.fn();
    const renderView = (isProcessingBatch: boolean) =>
      createElement(SessionProvider, {
        db,
        children: createElement(ScannerView, {
          onOpenSettings,
          onOpenReview,
          isSettingsOpen: false,
          isProcessingBatch,
        }),
      });

    const { rerender, unmount } = render(renderView(false));

    await waitFor(() => {
      expect(startSpy).toHaveBeenCalledTimes(1);
    });
    const stopCallsBeforePause = stopSpy.mock.calls.length;

    rerender(renderView(true));

    await waitFor(() => {
      expect(stopSpy.mock.calls.length).toBeGreaterThan(stopCallsBeforePause);
    });
    const startCallsWhilePaused = startSpy.mock.calls.length;

    rerender(renderView(false));

    await waitFor(() => {
      expect(startSpy.mock.calls.length).toBeGreaterThan(startCallsWhilePaused);
    });

    const stopCallsBeforeUnmount = stopSpy.mock.calls.length;
    unmount();
    expect(stopSpy.mock.calls.length).toBeGreaterThan(stopCallsBeforeUnmount);
  });

  it('gebruikt output.hasTitleHeader uit CV-worker zonder main-thread PNG-hercodering', async () => {
    installMockCamera();
    const cleanBlob = createPngBlob(200, 280);
    const thumbBlob = createPngBlob(60, 84);
    const codecSpy = vi.spyOn(cvPipeline, 'getDefaultImageCodec');

    vi.spyOn(cvClient, 'processBatch').mockImplementation(async (requests) =>
      requests.map((req, idx) => ({
        requestId: req.requestId,
        rawCaptureId: req.rawCapture.id,
        outputs: [
          {
            spreadSide: 'SINGLE' as const,
            cleanBlob,
            thumbBlob,
            widthPx: 200,
            heightPx: 280,
            hasTitleHeader: idx === 0 || idx === 1,
          },
        ],
      })),
    );

    render(createElement(App, { db }));
    await waitFor(() => {
      expect(screen.getByTestId('scan-now-btn')).toBeTruthy();
    });

    const scanBtn = screen.getByTestId('scan-now-btn');
    fireEvent.click(scanBtn);
    fireEvent.click(scanBtn);

    await waitFor(async () => {
      expect(await db.rawBlobs.count()).toBe(2);
      const reviewBtn = screen.getByTestId('review-btn') as HTMLButtonElement;
      expect(reviewBtn.textContent).toMatch(/Controleren \(2\)/);
      expect(reviewBtn.disabled).toBe(false);
    });

    fireEvent.click(screen.getByTestId('review-btn'));

    await waitFor(() => {
      expect(screen.getAllByTestId('export-bundle')).toHaveLength(2);
    });
    expect(codecSpy).not.toHaveBeenCalled();
  });

  it('serialiseert snelle Scan nu -> Nieuwe partij -> Scan nu -> Controleren terwijl takePhoto() nog loopt en behoudt beide opnames plus scheiding', async () => {
    const createDeferred = <T,>() => {
      let resolve!: (value: T) => void;
      let reject!: (reason?: unknown) => void;
      const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
      });
      return { promise, resolve, reject };
    };

    const cam = installMockCamera();
    const deferred1 = createDeferred<Blob>();
    const deferred2 = createDeferred<Blob>();
    cam.takePhoto
      .mockImplementationOnce(() => deferred1.promise)
      .mockImplementationOnce(() => deferred2.promise);

    const cleanBlob = createPngBlob(200, 280);
    const thumbBlob = createPngBlob(60, 84);
    const batchSpy = vi
      .spyOn(cvClient, 'processBatch')
      .mockImplementation(async (requests) =>
        requests.map((req) => ({
          requestId: req.requestId,
          rawCaptureId: req.rawCapture.id,
          outputs: [
            {
              spreadSide: 'SINGLE' as const,
              cleanBlob,
              thumbBlob,
              widthPx: 200,
              heightPx: 280,
              // Both pages report NO title header so 2 bundles prove manualDividerAfter survived
              hasTitleHeader: false,
            },
          ],
        })),
      );

    render(createElement(App, { db }));
    await waitFor(() => {
      expect(screen.getByTestId('scan-now-btn')).toBeTruthy();
    });

    const scanBtn = screen.getByTestId('scan-now-btn');
    const newPartBtn = screen.getByTestId('new-part-btn');
    const reviewBtn = screen.getByTestId('review-btn') as HTMLButtonElement;

    // Rapid clicks while takePhoto() #1 is still pending (captureCount is still 0)
    fireEvent.click(scanBtn);
    fireEvent.click(newPartBtn);
    fireEvent.click(scanBtn);

    await waitFor(() => {
      expect(cam.takePhoto).toHaveBeenCalledTimes(1);
    });
    expect(reviewBtn.disabled).toBe(true);

    // Resolve capture #1 -> divider commits, capture #2 starts takePhoto() #2 and blocks on deferred2
    deferred1.resolve(createPngBlob(200, 280));

    await waitFor(() => {
      expect(cam.takePhoto).toHaveBeenCalledTimes(2);
      expect(reviewBtn.disabled).toBe(false);
    });

    // Click Controleren immediately while capture #2 takePhoto() is still pending
    fireEvent.click(reviewBtn);
    expect(reviewBtn.disabled).toBe(true);
    // Duplicate click while draining must be ignored
    fireEvent.click(reviewBtn);

    // Flush microtasks; batch processing must NOT start before capture #2 finishes
    await Promise.resolve();
    await Promise.resolve();
    expect(batchSpy).not.toHaveBeenCalled();

    // Now resolve capture #2
    deferred2.resolve(createPngBlob(200, 280));

    await waitFor(() => {
      expect(screen.getAllByTestId('export-bundle')).toHaveLength(2);
    });

    expect(batchSpy).toHaveBeenCalledTimes(1);
    const batchRequests = batchSpy.mock.calls[0][0];
    expect(batchRequests).toHaveLength(2);
    expect(batchRequests[0].rawCapture.manualDividerAfter).toBe(true);
    expect(batchRequests[1].rawCapture.manualDividerAfter).toBe(false);
    expect(await db.rawBlobs.count()).toBe(2);
  });

  it('GAP-1: synchroniseert snelle sessie-kleurwissel (potlood-grijs -> Zwart-Wit) zonder verouderde CV-resultaten achter te laten', async () => {
    installMockCamera();
    await seedReviewSession(db, 'PARTS', 2);

    const createDeferred = <T,>() => {
      let resolve!: (value: T) => void;
      const promise = new Promise<T>((res) => {
        resolve = res;
      });
      return { promise, resolve };
    };

    const deferredGray1 = createDeferred<
      Awaited<ReturnType<typeof cvClient.processCapture>>
    >();
    const deferredGray2 = createDeferred<
      Awaited<ReturnType<typeof cvClient.processCapture>>
    >();
    const grayBlob = createPngBlob(200, 280);
    const bwBlob = createPngBlob(200, 280);
    const thumbBlob = createPngBlob(60, 84);

    let callIdx = 0;
    vi.spyOn(cvClient, 'processCapture').mockImplementation(async (req) => {
      callIdx += 1;
      if (callIdx === 1) return deferredGray1.promise;
      if (callIdx === 2) return deferredGray2.promise;
      return {
        requestId: req.requestId,
        rawCaptureId: req.rawCapture.id,
        outputs: [
          {
            spreadSide: 'SINGLE',
            cleanBlob: bwBlob,
            thumbBlob,
            widthPx: 200,
            heightPx: 280,
          },
        ],
      };
    });

    render(createElement(App, { db }));
    await waitFor(() => {
      expect(screen.getAllByTestId('review-page-card')).toHaveLength(2);
    });

    fireEvent.click(screen.getByRole('button', { name: 'Alles potlood-grijs' }));
    await waitFor(async () => {
      const s = await getSession('session-parts-1', db);
      expect(s?.defaultColorMode).toBe('GRAYSCALE');
    });

    // Toggle back to BW before the pending GRAYSCALE CV jobs resolve
    fireEvent.click(screen.getByRole('button', { name: 'Alles Zwart-Wit' }));
    await waitFor(async () => {
      const s = await getSession('session-parts-1', db);
      expect(s?.defaultColorMode).toBe('BW');
    });

    deferredGray1.resolve({
      requestId: 'gray-1',
      rawCaptureId: 'raw-1',
      outputs: [
        {
          spreadSide: 'SINGLE',
          cleanBlob: grayBlob,
          thumbBlob,
          widthPx: 200,
          heightPx: 280,
        },
      ],
    });
    deferredGray2.resolve({
      requestId: 'gray-2',
      rawCaptureId: 'raw-2',
      outputs: [
        {
          spreadSide: 'SINGLE',
          cleanBlob: grayBlob,
          thumbBlob,
          widthPx: 200,
          heightPx: 280,
        },
      ],
    });

    await waitFor(async () => {
      const finalSession = await getSession('session-parts-1', db);
      expect(finalSession?.defaultColorMode).toBe('BW');
      expect(finalSession?.processedPages.every((p) => p.colorMode === 'BW')).toBe(
        true,
      );
    });
  });

  it('GAP-2a: voorkomt dat lopende AI-herkenning handmatige metadata-bewerkingen overschrijft', async () => {
    installMockCamera();
    await seedReviewSession(db, 'BOOK', 2);
    localStorage.setItem(GEMINI_API_KEY_STORAGE_KEY, 'test-key-2a');

    let resolveFetch!: (res: Response) => void;
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      () =>
        new Promise<Response>((res) => {
          resolveFetch = res;
        }),
    );

    render(createElement(App, { db }));
    await waitFor(() => {
      expect(screen.getByTestId('ai-analyze-btn')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('ai-analyze-btn'));
    await waitFor(() => {
      expect(typeof resolveFetch).toBe('function');
    });

    // User manually edits page-1 printed page number while AI fetch is in-flight
    const pageInputs = screen.getAllByTestId('page-number-input');
    fireEvent.change(pageInputs[0], { target: { value: '99' } });
    await waitFor(async () => {
      const s = await getSession('session-book-1', db);
      expect(s?.bookMetadata['page-1']?.gedruktPaginanummer).toBe('99');
    });

    resolveFetch(
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      pages: [
                        {
                          pageId: 'page-1',
                          gedruktPaginanummer: '12',
                          hoofdstuk: 'Les 1',
                          oefeningenEnTitels: ['Oefening 1'],
                        },
                        {
                          pageId: 'page-2',
                          gedruktPaginanummer: '13',
                          hoofdstuk: 'Les 1',
                          oefeningenEnTitels: ['Oefening 2'],
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    await waitFor(async () => {
      const s = await getSession('session-book-1', db);
      expect(s?.bookMetadata['page-2']?.gedruktPaginanummer).toBe('13');
    });

    const finalSession = await getSession('session-book-1', db);
    expect(finalSession?.bookMetadata['page-1']?.gedruktPaginanummer).toBe('99');
    expect(finalSession?.bookMetadata['page-2']?.gedruktPaginanummer).toBe('13');
  });

  it('GAP-2b: schrijft geen verweesde processedBlobs als sessie wordt verwijderd terwijl CV-herverwerking loopt', async () => {
    installMockCamera();
    await seedReviewSession(db, 'PARTS', 1);

    let resolveCv!: (
      val: Awaited<ReturnType<typeof cvClient.processCapture>>,
    ) => void;
    vi.spyOn(cvClient, 'processCapture').mockImplementation(
      () =>
        new Promise((res) => {
          resolveCv = res;
        }),
    );

    render(createElement(App, { db }));
    await waitFor(() => {
      expect(screen.getByTestId('rotate-90-btn')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('rotate-90-btn'));
    await waitFor(() => {
      expect(typeof resolveCv).toBe('function');
    });

    fireEvent.click(screen.getByTestId('delete-session-btn'));
    fireEvent.click(screen.getByRole('button', { name: 'Bevestigen' }));

    await waitFor(() => {
      expect(screen.getByTestId('scan-now-btn')).toBeTruthy();
    });
    expect(await db.processedBlobs.count()).toBe(0);

    resolveCv({
      requestId: 'rot-after-delete',
      rawCaptureId: 'raw-1',
      outputs: [
        {
          spreadSide: 'SINGLE',
          cleanBlob: createPngBlob(200, 280),
          thumbBlob: createPngBlob(60, 84),
          widthPx: 280,
          heightPx: 200,
        },
      ],
    });

    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 20));

    expect(await db.processedBlobs.count()).toBe(0);
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('GAP-2c: muteert sessie niet nadat gebruiker terugkeert naar scannen terwijl AI-herkenning loopt', async () => {
    installMockCamera();
    await seedReviewSession(db, 'PARTS', 1);
    localStorage.setItem(GEMINI_API_KEY_STORAGE_KEY, 'test-key-2c');

    let resolveFetch!: (res: Response) => void;
    vi.spyOn(globalThis, 'fetch').mockImplementation(
      () =>
        new Promise<Response>((res) => {
          resolveFetch = res;
        }),
    );

    render(createElement(App, { db }));
    await waitFor(() => {
      expect(screen.getByTestId('ai-analyze-btn')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('ai-analyze-btn'));
    await waitFor(() => {
      expect(typeof resolveFetch).toBe('function');
    });

    fireEvent.click(screen.getByTestId('back-to-scanner-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('scan-now-btn')).toBeTruthy();
    });

    resolveFetch(
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      pages: [
                        {
                          pageId: 'page-1',
                          startsNewPart: true,
                          titel: 'Mars',
                          instrument: 'Klarinet',
                          partijNummer: '1',
                          stemming: 'Bes',
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 20));

    const sessionAfter = await getSession('session-parts-1', db);
    expect(sessionAfter?.partMetadata['page-1']?.instrument).toBe('');
  });

  it('GAP-3: toont processingError in ReviewGrid wanneer Opnieuw verwerken faalt', async () => {
    installMockCamera();
    await seedReviewSession(db, 'PARTS', 1);
    await db.processedBlobs.clear();
    await db.rawBlobs.clear();

    render(createElement(App, { db }));
    await waitFor(() => {
      expect(screen.getByTestId('reprocess-missing-btn')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('reprocess-missing-btn'));

    await waitFor(() => {
      const currentBtn = screen.getByTestId(
        'reprocess-missing-btn',
      ) as HTMLButtonElement;
      expect(currentBtn.disabled).toBe(false);
      const alerts = screen.getAllByRole('alert');
      expect(
        alerts.some((el) => /Ruwe opname ontbreekt/i.test(el.textContent ?? '')),
      ).toBe(true);
    });
  });

  it('GAP-4b: blokkeert QuadEditorModal Toepassen met Nederlandse waarschuwing bij samengevallen of collineaire hoeken', async () => {
    installMockCamera();
    await seedReviewSession(db, 'PARTS', 1);

    render(createElement(App, { db }));
    await waitFor(() => {
      expect(screen.getByTestId('adjust-corners-btn')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('adjust-corners-btn'));
    const confirmBtn = screen.getByTestId(
      'quad-confirm-btn',
    ) as HTMLButtonElement;
    expect(confirmBtn.disabled).toBe(false);

    // Move handle 0 (0.05, 0.05) down to (0.05, 0.95) and handle 1 (0.95, 0.05) down to (0.95, 0.95) -> collinear on y=0.95
    const handle0 = screen.getByTestId('quad-handle-0');
    const handle1 = screen.getByTestId('quad-handle-1');
    for (let i = 0; i < 18; i += 1) {
      fireEvent.keyDown(handle0, { key: 'ArrowDown', shiftKey: true });
      fireEvent.keyDown(handle1, { key: 'ArrowDown', shiftKey: true });
    }

    await waitFor(() => {
      expect(confirmBtn.disabled).toBe(true);
      expect(screen.getByTestId('quad-invalid-warning').textContent).toMatch(
        /geldige vierhoek/i,
      );
    });

    // Resetting restores valid quad and re-enables confirm button
    fireEvent.click(screen.getByRole('button', { name: 'Herstellen' }));
    await waitFor(() => {
      expect(confirmBtn.disabled).toBe(false);
      expect(screen.queryByTestId('quad-invalid-warning')).toBeNull();
    });
  });

  it('GAP-5: voorkomt valse foutmelding bij Sessie verwijderen -> Bevestigen en direct Controleren tijdens lopende opname', async () => {
    const cam = installMockCamera();
    let resolveSecond!: (blob: Blob) => void;
    cam.takePhoto
      .mockResolvedValueOnce(createPngBlob(200, 280))
      .mockImplementationOnce(
        () =>
          new Promise<Blob>((res) => {
            resolveSecond = res;
          }),
      );

    render(createElement(App, { db }));
    await waitFor(() => {
      expect(screen.getByTestId('scan-now-btn')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('scan-now-btn'));
    await waitFor(() => {
      expect(
        (screen.getByTestId('review-btn') as HTMLButtonElement).disabled,
      ).toBe(false);
    });

    // Queue capture #2 (pending in takePhoto)
    fireEvent.click(screen.getByTestId('scan-now-btn'));
    await waitFor(() => {
      expect(cam.takePhoto).toHaveBeenCalledTimes(2);
    });

    fireEvent.click(screen.getByTestId('delete-session-btn'));
    fireEvent.click(screen.getByRole('button', { name: 'Bevestigen' }));
    fireEvent.click(screen.getByTestId('review-btn'));

    resolveSecond(createPngBlob(200, 280));

    await waitFor(async () => {
      expect(await db.sessions.count()).toBe(0);
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('GAP-6: speelt geen DIVIDER-bevestigingstoon af bij lege sessie (0 opnames) en wel na een echte opname', async () => {
    installMockCamera();
    const toneSpy = vi.spyOn(PointerListener.prototype, 'playConfirmationTone');

    render(createElement(App, { db }));
    await waitFor(() => {
      expect(screen.getByTestId('scan-now-btn')).toBeTruthy();
    });

    // Press 'b' with 0 captures -> no session created, no DIVIDER tone played
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', cancelable: true }));
    await new Promise((r) => setTimeout(r, 20));
    expect(await db.sessions.count()).toBe(0);
    expect(toneSpy).not.toHaveBeenCalledWith('DIVIDER');

    // Capture 1 frame, then press 'b' -> DIVIDER tone IS played
    fireEvent.click(screen.getByTestId('scan-now-btn'));
    await waitFor(async () => {
      expect(await db.rawBlobs.count()).toBe(1);
    });

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'b', cancelable: true }));
    await waitFor(() => {
      expect(toneSpy).toHaveBeenCalledWith('DIVIDER');
    });
  });

  it('GAP-R2-1a: negeert lopende buildPartsZip-export wanneer gebruiker terugkeert naar scannen', async () => {
    installMockCamera();
    await seedReviewSession(db, 'PARTS', 1);

    let resolveZip!: (res: Awaited<ReturnType<typeof pdfBuilder.buildPartsZip>>) => void;
    vi.spyOn(pdfBuilder, 'buildPartsZip').mockImplementation(
      () =>
        new Promise((res) => {
          resolveZip = res;
        }),
    );
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);

    render(createElement(App, { db }));
    await waitFor(() => {
      expect(screen.getByTestId('export-btn')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('export-btn'));
    fireEvent.click(screen.getByTestId('download-zip-btn'));
    await waitFor(() => {
      expect(typeof resolveZip).toBe('function');
    });

    fireEvent.click(screen.getByTestId('back-to-scanner-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('scan-now-btn')).toBeTruthy();
    });

    resolveZip({
      zipBlob: new Blob([new Uint8Array([1, 2, 3])], { type: 'application/zip' }),
      individualPdfs: [],
    });

    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 20));

    expect(screen.getByTestId('scan-now-btn')).toBeTruthy();
    expect(screen.queryByTestId('export-btn')).toBeNull();
    expect(anchorClickSpy).not.toHaveBeenCalled();
    const s = await getSession('session-parts-1', db);
    expect(s?.status).toBe('CAPTURING');
  });

  it('GAP-R2-1b: negeert lopende buildBundlePdf-export wanneer sessie tussentijds wordt verwijderd', async () => {
    installMockCamera();
    await seedReviewSession(db, 'BOOK', 1);

    let resolvePdf!: (bytes: Uint8Array) => void;
    vi.spyOn(pdfBuilder, 'buildBundlePdf').mockImplementation(
      () =>
        new Promise<Uint8Array>((res) => {
          resolvePdf = res;
        }),
    );
    const anchorClickSpy = vi
      .spyOn(HTMLAnchorElement.prototype, 'click')
      .mockImplementation(() => undefined);

    render(createElement(App, { db }));
    await waitFor(() => {
      expect(screen.getByTestId('download-bundle-pdf-btn')).toBeTruthy();
    });

    fireEvent.click(screen.getByTestId('download-bundle-pdf-btn'));
    await waitFor(() => {
      expect(typeof resolvePdf).toBe('function');
    });

    fireEvent.click(screen.getByTestId('delete-session-btn'));
    fireEvent.click(screen.getByRole('button', { name: 'Bevestigen' }));
    await waitFor(async () => {
      expect(await db.sessions.count()).toBe(0);
    });

    resolvePdf(new Uint8Array([37, 80, 68, 70]));

    await Promise.resolve();
    await Promise.resolve();
    await new Promise((r) => setTimeout(r, 20));

    expect(await db.sessions.count()).toBe(0);
    expect(anchorClickSpy).not.toHaveBeenCalled();
    expect(screen.queryByRole('alert')).toBeNull();
  });

  it('GAP-R2-2: bewaart handmatig splitsen en samenvoegen over AI-herkenning en Opnieuw verwerken heen', async () => {
    installMockCamera();
    await seedReviewSession(db, 'PARTS', 2);
    localStorage.setItem(GEMINI_API_KEY_STORAGE_KEY, 'test-key-r2-2');

    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      pages: [
                        {
                          pageId: 'page-1',
                          startsNewPart: true,
                          titel: 'Mars',
                          instrument: 'Trompet',
                          partijNummer: '1',
                          stemming: 'Bes',
                        },
                        {
                          pageId: 'page-2',
                          startsNewPart: false,
                          titel: 'Mars',
                          instrument: 'Klarinet',
                          partijNummer: '2',
                          stemming: 'Bes',
                        },
                      ],
                    }),
                  },
                ],
              },
            },
          ],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      ),
    );

    render(createElement(App, { db }));
    await waitFor(() => {
      expect(screen.getAllByTestId('split-bundle-btn')).toHaveLength(2);
    });

    // Split at page 2 -> 2 bundles and rawCaptures[0].manualDividerAfter === true
    fireEvent.click(screen.getAllByTestId('split-bundle-btn')[1]);
    await waitFor(async () => {
      expect(screen.getAllByTestId('export-bundle')).toHaveLength(2);
      const s = await getSession('session-parts-1', db);
      expect(s?.rawCaptures[0].manualDividerAfter).toBe(true);
    });

    // Run AI-herkenning where Gemini claims page-2 startsNewPart: false -> manual split MUST survive
    fireEvent.click(screen.getByTestId('ai-analyze-btn'));
    await waitFor(async () => {
      const s = await getSession('session-parts-1', db);
      expect(s?.partMetadata['page-2']?.instrument).toBe('Klarinet');
    });
    expect(screen.getAllByTestId('export-bundle')).toHaveLength(2);

    // Merge bundle 2 back into bundle 1 -> clears manualDividerAfter & persists manualMergeAfter
    fireEvent.click(screen.getAllByTestId('merge-prev-btn')[1]);
    await waitFor(async () => {
      expect(screen.getAllByTestId('export-bundle')).toHaveLength(1);
      const s = await getSession('session-parts-1', db);
      expect(s?.rawCaptures[0].manualDividerAfter).toBe(false);
      expect(s?.rawCaptures[0].manualMergeAfter).toBe(true);
    });

    // Simulate Opnieuw verwerken where page-2 even reports hasTitleHeader: true -> merge MUST survive
    const cleanBlob = createPngBlob(200, 280);
    const thumbBlob = createPngBlob(60, 84);
    vi.spyOn(cvClient, 'processBatch').mockImplementation(async (requests) =>
      requests.map((req, idx) => ({
        requestId: req.requestId,
        rawCaptureId: req.rawCapture.id,
        outputs: [
          {
            spreadSide: 'SINGLE' as const,
            cleanBlob,
            thumbBlob,
            widthPx: 200,
            heightPx: 280,
            hasTitleHeader: idx === 1,
          },
        ],
      })),
    );

    // Clear processedBlobs to surface the Opnieuw verwerken button and trigger it
    await db.processedBlobs.clear();
    fireEvent.click(screen.getByTestId('back-to-scanner-btn'));
    await waitFor(() => {
      expect(screen.getByTestId('scan-now-btn')).toBeTruthy();
    });
    // Back to review via seedReviewSession state? Wait: processedBlobs cleared won't stop entering review; instead click Controleren to reprocess!
    // Wait: Controleren only processes captures missing from processedPages, whereas Opnieuw verwerken in ReviewGrid passes forceReprocessAll=true.
    // Re-enter ReviewGrid and trigger reprocess-missing-btn:
    await db.sessions.update('session-parts-1', { status: 'REVIEW' });
    cleanup();
    render(createElement(App, { db }));
    await waitFor(() => {
      expect(screen.getByTestId('reprocess-missing-btn')).toBeTruthy();
    });
    fireEvent.click(screen.getByTestId('reprocess-missing-btn'));
    await waitFor(() => {
      expect(screen.queryByTestId('reprocess-missing-btn')).toBeNull();
      expect(screen.getAllByTestId('review-page-card')).toHaveLength(2);
    });
    expect(screen.getAllByTestId('export-bundle')).toHaveLength(1);
  });

  it('GAP-R2-3: pauzeert LiveDetector zodra Instellingen open is, negeert vertraagde onTrigger, en hervat na sluiten', async () => {
    const cam = installMockCamera();
    const triggerHolder: { fn?: (res: LiveDetectionResult) => void } = {};

    const origStart = LiveDetector.prototype.start;
    const startSpy = vi
      .spyOn(LiveDetector.prototype, 'start')
      .mockImplementation(function (
        this: LiveDetector,
        videoEl,
        mode,
        config,
        onResult,
        onTrigger,
      ) {
        triggerHolder.fn = onTrigger;
        return origStart.call(this, videoEl, mode, config, onResult, onTrigger);
      });
    const stopSpy = vi.spyOn(LiveDetector.prototype, 'stop');

    render(createElement(App, { db }));
    await waitFor(() => {
      expect(startSpy).toHaveBeenCalledTimes(1);
    });

    fireEvent.click(screen.getByTestId('auto-scan-toggle'));
    const stopsBeforeSettings = stopSpy.mock.calls.length;

    fireEvent.click(screen.getByTestId('settings-btn'));
    await waitFor(() => {
      expect(screen.getByRole('dialog', { name: /Instellingen/i })).toBeTruthy();
      expect(stopSpy.mock.calls.length).toBeGreaterThan(stopsBeforeSettings);
    });

    // Even if a stale onTrigger callback fires while SettingsModal is open, takePhoto must NOT run
    triggerHolder.fn?.({
      quad: null,
      confidence: 1,
      motionScore: 0,
      state: 'CAPTURED_WAIT_FOR_CHANGE',
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(cam.takePhoto).not.toHaveBeenCalled();

    const startsWhileOpen = startSpy.mock.calls.length;
    fireEvent.click(screen.getByRole('button', { name: 'Annuleren' }));
    await waitFor(() => {
      expect(screen.queryByRole('dialog', { name: /Instellingen/i })).toBeNull();
      expect(startSpy.mock.calls.length).toBeGreaterThan(startsWhileOpen);
    });
  });
});
