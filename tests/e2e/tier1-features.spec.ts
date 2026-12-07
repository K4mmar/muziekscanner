import { createHash } from 'node:crypto';
import { test, expect, type Page } from '@playwright/test';
import {
  CameraHarnessController,
  type HarnessConfig,
} from './helpers/cameraHarness';
import {
  assertZeroBase64Everywhere,
  clearAllBrowserStorage,
  inspectDownloadedPdf,
  inspectDownloadedZip,
  inspectImagePixels,
  inspectIndexedDb,
  installGeminiRouteMock,
  installOfflineNetworkGuard,
  readBlobFromIndexedDb,
} from './helpers/inspectors';
import {
  createAutoScanFrameSequence,
  createLandscapeMarchBooklet,
  createPortraitPartSheet,
  createSkewedSheetOnDarkTable,
  createYellowedUnevenBookSpread,
} from './helpers/syntheticFixtures';
import {
  aiHerkenningButton,
  allBundleGroups,
  allPageCards,
  autoScanToggle,
  bookSeamLine,
  bundleFilenameInput,
  bundleGroup,
  controlerenButton,
  dimOverlay,
  dimschermButton,
  downloadZipButton,
  draaien90Button,
  exerciseTitlesInput,
  exporterenButton,
  exposureLockToggle,
  focusLockToggle,
  geminiApiKeyInput,
  grijswaardenButton,
  hoekenAanpassenButton,
  instellingenButton,
  lesboekModeTab,
  liveVideo,
  nieuwePartijButton,
  pageCard,
  pageNumberInput,
  partijenModeTab,
  partijSplitsenButton,
  quadConfirmButton,
  quadCornerHandle,
  quadEditorDialog,
  quadOverlay,
  samenvoegenVorigeButton,
  scanNuButton,
  sensitivityInput,
  settingsDialog,
  settingsSaveButton,
  stabilizationMsInput,
  terugNaarScannenButton,
  waitForServiceWorkerReady,
  whiteBalanceLockToggle,
} from './helpers/uiSelectors';

function trackRuntimeErrors(page: Page): {
  pageErrors: Error[];
  consoleErrors: string[];
} {
  const pageErrors: Error[] = [];
  const consoleErrors: string[] = [];
  page.on('pageerror', (err) => pageErrors.push(err));
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      consoleErrors.push(msg.text());
    }
  });
  return { pageErrors, consoleErrors };
}

async function bootFreshApp(
  page: Page,
  config: HarnessConfig = {},
): Promise<CameraHarnessController> {
  const harness = await CameraHarnessController.install(page, config);
  await page.goto('./');
  await clearAllBrowserStorage(page);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(scanNuButton(page)).toBeVisible();
  return harness;
}

async function assertCaptureCountStableFor(
  page: Page,
  expectedCount: number,
  durationMs: number,
): Promise<void> {
  const deadline = Date.now() + durationMs;
  await expect
    .poll(
      async () => {
        const count = (await inspectIndexedDb(page)).rawBlobs.length;
        expect(count).toBe(expectedCount);
        return Date.now() >= deadline;
      },
      { timeout: durationMs + 5_000, intervals: [150] },
    )
    .toBe(true);
}

function buildSchemaCompatibleGeminiPayload(
  responseSchema: unknown,
  items: Array<Record<string, unknown>>,
): unknown {
  if (
    responseSchema &&
    typeof responseSchema === 'object' &&
    'properties' in responseSchema
  ) {
    const props = (responseSchema as { properties?: Record<string, unknown> }).properties;
    if (props) {
      for (const [key, def] of Object.entries(props)) {
        if (
          def &&
          typeof def === 'object' &&
          (def as { type?: string }).type?.toUpperCase() === 'ARRAY'
        ) {
          return { [key]: items };
        }
      }
    }
  }
  return items;
}

test.describe('Tier 1 — Isolated Feature Happy-Path Tests (R1–R6)', () => {
  // =========================================================================
  // R1: Architecture, Contracts, Dexie Storage, Zero-Base64 & Recovery
  // =========================================================================

  test('T1-R1.1: App boots under /muziekscanner/ with HTTP 200, zero errors, and Dutch UI', async ({
    page,
  }) => {
    const { pageErrors, consoleErrors } = trackRuntimeErrors(page);
    await CameraHarnessController.install(page);

    const response = await page.goto('./');
    expect(response?.status()).toBe(200);
    expect(page.url()).toContain('/muziekscanner/');

    await expect(page.locator('h1')).toContainText(/Bladmuziek|Scanner/i);
    await expect(partijenModeTab(page)).toBeVisible();
    await expect(lesboekModeTab(page)).toBeVisible();
    await expect(scanNuButton(page)).toBeVisible();
    await expect(instellingenButton(page)).toBeVisible();

    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test('T1-R1.2: Clicking "Scan nu" writes RawCaptureItem + binary Blob to MuziekScannerDB.rawBlobs without running export/AI', async ({
    page,
  }) => {
    const { pageErrors } = trackRuntimeErrors(page);
    const guard = await installOfflineNetworkGuard(page);
    const harness = await bootFreshApp(page);
    const sheet = await createPortraitPartSheet({ seed: 101 });
    await harness.feedFrame(sheet);

    await scanNuButton(page).click();

    await expect
      .poll(async () => (await inspectIndexedDb(page)).rawBlobs.length)
      .toBe(1);

    const db = await inspectIndexedDb(page);
    expect(db.sessions.length).toBeGreaterThanOrEqual(1);
    expect(db.sessions[0].rawCaptureCount).toBe(1);
    expect(db.rawBlobs[0].isBlob).toBe(true);
    expect(db.rawBlobs[0].size).toBeGreaterThan(1_000);
    expect(db.processedBlobs.length).toBe(0);

    guard.assertZeroExternalRequests();
    expect(pageErrors).toEqual([]);
  });

  test('T1-R1.3: Zero Base64 strings anywhere in IndexedDB, localStorage, sessionStorage, or DOM after capture and review', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);
    for (let i = 0; i < 3; i += 1) {
      const sheet = await createPortraitPartSheet({
        seed: 200 + i,
        pageNumber: String(i + 1),
        isContinuation: i > 0,
      });
      await harness.feedFrame(sheet);
      await scanNuButton(page).click();
    }

    await expect
      .poll(async () => (await inspectIndexedDb(page)).rawBlobs.length)
      .toBe(3);

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(3);

    const imgSrcs = await page
      .locator('img')
      .evaluateAll((imgs) => imgs.map((el) => el.getAttribute('src') ?? ''));
    expect(imgSrcs.length).toBeGreaterThanOrEqual(3);
    for (const src of imgSrcs) {
      expect(src.startsWith('blob:') || src.startsWith('/muziekscanner/')).toBe(true);
    }

    await assertZeroBase64Everywhere(page);
  });

  test('T1-R1.4: Leaving ReviewGrid or deleting session revokes temporary ObjectURLs via URL.revokeObjectURL()', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);
    const sheet = await createPortraitPartSheet({ seed: 104 });
    await harness.feedFrame(sheet);
    await scanNuButton(page).click();

    await expect
      .poll(async () => (await inspectIndexedDb(page)).rawBlobs.length)
      .toBe(1);

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(1);

    const duringReview = await harness.getObjectUrlStats();
    expect(duringReview.createdCount).toBeGreaterThan(0);

    await terugNaarScannenButton(page).click();
    await expect(scanNuButton(page)).toBeVisible();

    await expect
      .poll(async () => (await harness.getObjectUrlStats()).revokedCount)
      .toBeGreaterThan(0);

    const afterLeave = await harness.getObjectUrlStats();
    expect(afterLeave.activeCount).toBeLessThan(duringReview.createdCount);
  });

  test('T1-R1.5: Reloading browser during active session restores session and captures from MuziekScannerDB', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);
    const sheet1 = await createPortraitPartSheet({ seed: 105, pageNumber: '1' });
    const sheet2 = await createPortraitPartSheet({
      seed: 106,
      pageNumber: '2',
      isContinuation: true,
    });

    await harness.feedFrame(sheet1);
    await scanNuButton(page).click();
    await harness.feedFrame(sheet2);
    await scanNuButton(page).click();

    await expect
      .poll(async () => (await inspectIndexedDb(page)).rawBlobs.length)
      .toBe(2);

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(2);

    await page.reload({ waitUntil: 'domcontentloaded' });

    await expect(allPageCards(page)).toHaveCount(2);
    const dbAfterReload = await inspectIndexedDb(page);
    expect(dbAfterReload.rawBlobs).toHaveLength(2);
    expect(dbAfterReload.processedBlobs.length).toBeGreaterThanOrEqual(2);
    await assertZeroBase64Everywhere(page);
  });

  // =========================================================================
  // R2: Camera, ImageCapture, Manual Locks, HID Pointer, Web Audio & Auto-Scan
  // =========================================================================

  test('T1-R2.1: ScannerView starts <video> preview, calls ImageCapture.takePhoto(), and applies manual Focus/Exposure/WB locks', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page, {
      photoWidth: 4000,
      photoHeight: 3000,
      supportsManualLocks: true,
    });
    const hiResSheet = await createPortraitPartSheet({ seed: 201, hiRes12Mp: true });
    const previewSheet = await createPortraitPartSheet({
      seed: 201,
      width: 720,
      height: 960,
    });
    await harness.feedFrame(previewSheet, hiResSheet);

    await expect
      .poll(async () =>
        liveVideo(page).evaluate((v) => (v as HTMLVideoElement).videoWidth),
      )
      .toBeGreaterThan(0);

    await focusLockToggle(page).click();
    await exposureLockToggle(page).click();
    await whiteBalanceLockToggle(page).click();

    await scanNuButton(page).click();

    await expect
      .poll(async () => (await harness.getCameraStats()).takePhotoCalls.length)
      .toBe(1);

    const stats = await harness.getCameraStats();
    expect(stats.getUserMediaCalls).toBeGreaterThanOrEqual(1);
    expect(stats.appliedConstraints.length).toBeGreaterThanOrEqual(1);
    const serializedConstraints = JSON.stringify(stats.appliedConstraints);
    expect(serializedConstraints).toContain('manual');
  });

  test('T1-R2.2: HID scan keys (PageDown, ArrowRight, Space, Enter) each trigger 1 capture and short high Web Audio tick', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);
    const keys = ['PageDown', 'ArrowRight', 'Space', 'Enter'];

    for (let i = 0; i < keys.length; i += 1) {
      const sheet = await createPortraitPartSheet({ seed: 210 + i });
      await harness.feedFrame(sheet);
      await page.locator('body').focus();
      await page.keyboard.press(keys[i]);
      await expect
        .poll(async () => (await inspectIndexedDb(page)).rawBlobs.length)
        .toBe(i + 1);
    }

    const tones = await harness.getAudioTones();
    expect(tones.length).toBeGreaterThanOrEqual(4);
    const highTicks = tones.filter((t) => t.frequencyHz >= 700);
    expect(highTicks.length).toBeGreaterThanOrEqual(4);
  });

  test('T1-R2.3: HID divider keys (PageUp, ArrowLeft, b, B, .) set manualDividerAfter and emit double low Web Audio tone', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);
    const dividerKeys = ['PageUp', 'ArrowLeft', 'b', 'B', '.'];

    for (let i = 0; i < dividerKeys.length; i += 1) {
      const sheet = await createPortraitPartSheet({ seed: 220 + i });
      await harness.feedFrame(sheet);
      await scanNuButton(page).click();
      await expect
        .poll(async () => (await inspectIndexedDb(page)).rawBlobs.length)
        .toBe(i + 1);

      const tonesBefore = (await harness.getAudioTones()).length;
      await page.locator('body').focus();
      await page.keyboard.press(dividerKeys[i]);

      await expect
        .poll(async () => (await harness.getAudioTones()).length)
        .toBeGreaterThanOrEqual(tonesBefore + 2);

      const allTones = await harness.getAudioTones();
      const newTones = allTones.slice(tonesBefore);
      const lowTones = newTones.filter((t) => t.frequencyHz <= 550);
      expect(lowTones.length).toBeGreaterThanOrEqual(2);
    }

    await controlerenButton(page).click();
    await expect(allBundleGroups(page)).toHaveCount(5);
  });

  test('T1-R2.4: Live 150 ms quad detector renders 4-corner green overlay for skewed sheet on dark desk', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);
    const skewed = await createSkewedSheetOnDarkTable({
      seed: 230,
      width: 720,
      height: 960,
      skewDeg: 22,
    });
    await harness.setPreviewFrame(skewed);

    await expect(quadOverlay(page)).toBeVisible({ timeout: 5_000 });
  });

  test('T1-R2.5: Auto-Scan FSM (0.7s) captures steady sheet once and locks shutter until distinct page arrives', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);
    const seq = await createAutoScanFrameSequence({ seed: 240 });

    await harness.setPreviewFrame(seq.emptyTable);
    await autoScanToggle(page).click();

    await harness.feedFrame(seq.steadyPage1);
    await expect
      .poll(async () => (await inspectIndexedDb(page)).rawBlobs.length, {
        timeout: 10_000,
      })
      .toBe(1);

    // Feed sub-threshold jittered version -> shutter must remain locked
    await harness.setPreviewFrame(seq.jitteredPage1);
    await assertCaptureCountStableFor(page, 1, 1_200);

    // Feed distinct page 2 -> triggers 2nd capture
    await harness.feedFrame(seq.steadyPage2);
    await expect
      .poll(async () => (await inspectIndexedDb(page)).rawBlobs.length, {
        timeout: 10_000,
      })
      .toBe(2);
  });

  test('T1-R2.6: Enabling Auto-Scan acquires Screen Wake Lock and "Dimscherm" displays battery-saving overlay', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);
    await autoScanToggle(page).click();

    await expect
      .poll(async () => (await harness.getWakeLockStats()).isCurrentlyHeld)
      .toBe(true);

    await dimschermButton(page).click();
    await expect(dimOverlay(page)).toBeVisible();
  });

  // =========================================================================
  // R3: Offline OpenCV.js Web Worker, De-skew, 300 DPI A4, BOOK Split & B&W
  // =========================================================================

  test('T1-R3.1: Processing in CV Web Worker loads OpenCV.js WASM locally with zero external network requests', async ({
    page,
  }) => {
    const guard = await installOfflineNetworkGuard(page);
    const harness = await bootFreshApp(page);
    const sheet = await createPortraitPartSheet({ seed: 301, skewDeg: 18 });
    await harness.feedFrame(sheet);

    await scanNuButton(page).click();
    await expect
      .poll(async () => (await inspectIndexedDb(page)).rawBlobs.length)
      .toBe(1);

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(1);

    await expect
      .poll(async () => (await inspectIndexedDb(page)).processedBlobs.length)
      .toBeGreaterThanOrEqual(2); // clean + thumb

    guard.assertZeroExternalRequests();
  });

  test('T1-R3.2: 22° skewed portrait A4 sheet is de-skewed to exact 2480x3508 px + 300 px thumbnail', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);
    const skewedPortrait = await createSkewedSheetOnDarkTable({
      seed: 302,
      orientation: 'portrait',
      skewDeg: 22,
    });
    await harness.feedFrame(skewedPortrait);
    await scanNuButton(page).click();

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(1);

    await expect
      .poll(async () => (await inspectIndexedDb(page)).processedBlobs.length)
      .toBeGreaterThanOrEqual(2);

    const db = await inspectIndexedDb(page);
    expect(db.processedBlobs.length).toBeGreaterThanOrEqual(2);

    const dims = await Promise.all(
      db.processedBlobs.map(async (b) => {
        const buf = await readBlobFromIndexedDb(page, 'processedBlobs', b.key);
        return inspectImagePixels(buf);
      }),
    );

    const hasFullA4 = dims.some((d) => d.width === 2480 && d.height === 3508);
    const hasThumb = dims.some((d) => d.width === 300 && d.height > 300);
    expect(hasFullA4).toBe(true);
    expect(hasThumb).toBe(true);
  });

  test('T1-R3.3: 18° skewed landscape march booklet in PARTS mode warps to exact 3508x2480 px', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);
    const marchLandscape = await createLandscapeMarchBooklet({
      seed: 303,
      skewDeg: 18,
    });
    await harness.feedFrame(marchLandscape);
    await scanNuButton(page).click();

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(1);

    await expect
      .poll(async () => {
        const db = await inspectIndexedDb(page);
        if (db.processedBlobs.length < 2) return false;
        const dims = await Promise.all(
          db.processedBlobs.map(async (b) => {
            const buf = await readBlobFromIndexedDb(page, 'processedBlobs', b.key);
            return inspectImagePixels(buf);
          }),
        );
        return dims.some((d) => d.width === 3508 && d.height === 2480);
      })
      .toBe(true);
  });

  test('T1-R3.4: BOOK mode spread (seamX=0.49, spine shadow & curvature) splits into LEFT & RIGHT with equalized brightness', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);
    await lesboekModeTab(page).click();

    const spread = await createYellowedUnevenBookSpread({
      seed: 304,
      seamXNormalized: 0.49,
      spineShadowStrength: 0.5,
      spineCurvaturePx: 14,
      leftPageNumber: '12',
      rightPageNumber: '13',
    });
    await harness.feedFrame(spread);
    await scanNuButton(page).click();

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(2);

    await expect
      .poll(async () => {
        const db = await inspectIndexedDb(page);
        const imgs = await Promise.all(
          db.processedBlobs.map(async (b) => {
            const buf = await readBlobFromIndexedDb(page, 'processedBlobs', b.key);
            return inspectImagePixels(buf);
          }),
        );
        return imgs.filter((img) => img.width >= 2000).length;
      })
      .toBe(2);

    const db = await inspectIndexedDb(page);
    const cleanImages = (
      await Promise.all(
        db.processedBlobs.map(async (b) => {
          const buf = await readBlobFromIndexedDb(page, 'processedBlobs', b.key);
          return inspectImagePixels(buf);
        }),
      )
    ).filter((img) => img.width >= 2000);

    expect(cleanImages).toHaveLength(2);
    for (const img of cleanImages) {
      expect(img.width).toBe(2480);
      expect(img.height).toBe(3508);
      expect(img.pureWhiteRatio).toBeGreaterThan(0.75);
      expect(Math.abs(img.leftHalfMeanLuminance - img.rightHalfMeanLuminance)).toBeLessThan(
        35,
      );
    }
  });

  test('T1-R3.5: Default "Print Zwart-Wit" normalizes yellowed uneven lighting to #FFFFFF paper with crisp black staves', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);
    const yellowedSheet = await createPortraitPartSheet({
      seed: 305,
      yellowedAndUneven: true,
      skewDeg: 16,
    });
    await harness.feedFrame(yellowedSheet);
    await scanNuButton(page).click();

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(1);

    await expect
      .poll(async () => {
        const db = await inspectIndexedDb(page);
        const imgs = await Promise.all(
          db.processedBlobs.map(async (b) => {
            const buf = await readBlobFromIndexedDb(page, 'processedBlobs', b.key);
            return inspectImagePixels(buf);
          }),
        );
        return imgs.filter((d) => d.width >= 2000).length;
      })
      .toBe(1);

    const db = await inspectIndexedDb(page);
    const cleanImgs = (
      await Promise.all(
        db.processedBlobs.map(async (b) => {
          const buf = await readBlobFromIndexedDb(page, 'processedBlobs', b.key);
          return inspectImagePixels(buf);
        }),
      )
    ).filter((d) => d.width >= 2000);

    expect(cleanImgs).toHaveLength(1);
    expect(cleanImgs[0].pureWhiteRatio).toBeGreaterThan(0.78);
    expect(cleanImgs[0].deepBlackRatio).toBeGreaterThan(0.008);
  });

  test('T1-R3.6: "Grijswaarden" preserves pencil markings and "90° draaien" swaps 2480x3508 <-> 3508x2480', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);
    const pencilSheet = await createPortraitPartSheet({
      seed: 306,
      pencilAnnotations: true,
    });
    await harness.feedFrame(pencilSheet);
    await scanNuButton(page).click();

    await controlerenButton(page).click();
    const card = pageCard(page, 0);
    await expect(card).toBeVisible();

    await grijswaardenButton(card).click();
    await expect
      .poll(async () => {
        const db = await inspectIndexedDb(page);
        const imgs = await Promise.all(
          db.processedBlobs.map(async (b) => {
            const buf = await readBlobFromIndexedDb(page, 'processedBlobs', b.key);
            return inspectImagePixels(buf);
          }),
        );
        const full = imgs.find((i) => i.width >= 2000);
        return full?.midGrayRatio ?? 0;
      })
      .toBeGreaterThan(0.002);

    await draaien90Button(card).click();
    await expect
      .poll(async () => {
        const db = await inspectIndexedDb(page);
        const imgs = await Promise.all(
          db.processedBlobs.map(async (b) => {
            const buf = await readBlobFromIndexedDb(page, 'processedBlobs', b.key);
            return inspectImagePixels(buf);
          }),
        );
        return imgs.some((i) => i.width === 3508 && i.height === 2480);
      })
      .toBe(true);
  });

  // =========================================================================
  // R4: Offline Heuristics, Opt-In Gemini 3 Flash Strips & Skip Cache
  // =========================================================================

  test('T1-R4.1: Full PARTS capture -> CV -> ReviewGrid -> export works 100% offline with zero Gemini key', async ({
    page,
  }) => {
    const guard = await installOfflineNetworkGuard(page);
    const harness = await bootFreshApp(page);

    const p1 = await createPortraitPartSheet({ seed: 401, instrument: 'Dwarsfluit' });
    await harness.feedFrame(p1);
    await scanNuButton(page).click();

    await controlerenButton(page).click();
    await expect(allBundleGroups(page)).toHaveCount(1);

    await exporterenButton(page).click();
    const downloadPromise = page.waitForEvent('download');
    await downloadZipButton(page).click();
    const download = await downloadPromise;

    const zip = await inspectDownloadedZip(download);
    expect(zip.entryNames).toHaveLength(1);
    const pdf = Object.values(zip.pdfEntries)[0];
    expect(pdf.hasPdfMagicHeader).toBe(true);
    expect(pdf.pages[0].isExactA4Portrait).toBe(true);
    guard.assertZeroExternalRequests();
  });

  test('T1-R4.2: Local heuristics bundle a title-header sheet + continuation sheet into 1 ExportBundle', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);
    const titleSheet = await createPortraitPartSheet({
      seed: 402,
      title: 'CONCERTMARS',
      instrument: 'Altsax 1',
      pageNumber: '1',
      isContinuation: false,
    });
    const contSheet = await createPortraitPartSheet({
      seed: 403,
      pageNumber: '2',
      isContinuation: true,
    });

    await harness.feedFrame(titleSheet);
    await scanNuButton(page).click();
    await harness.feedFrame(contSheet);
    await scanNuButton(page).click();

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(2);
    await expect(allBundleGroups(page)).toHaveCount(1);
  });

  test('T1-R4.3: Configuring Gemini API key in Instellingen persists to localStorage and never auto-triggers AI during scan/export', async ({
    page,
  }) => {
    const geminiMock = await installGeminiRouteMock(page, () => ({
      status: 200,
      jsonBody: {},
    }));
    const harness = await bootFreshApp(page);

    await instellingenButton(page).click();
    const dialog = settingsDialog(page);
    await expect(dialog).toBeVisible();
    await geminiApiKeyInput(dialog).fill('AIzaSyTestKey1234567890');
    await settingsSaveButton(dialog).click();
    await expect(dialog).toBeHidden();

    const storedKey = await page.evaluate(
      () => localStorage.getItem('muziekscanner_gemini_api_key') ?? '',
    );
    expect(storedKey).toContain('AIzaSyTestKey1234567890');

    const p1 = await createPortraitPartSheet({ seed: 404 });
    await harness.feedFrame(p1);
    await scanNuButton(page).click();
    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(1);

    await expect(aiHerkenningButton(page)).toContainText(/1/);
    await exporterenButton(page).click();
    const dlPromise = page.waitForEvent('download');
    await downloadZipButton(page).click();
    await dlPromise;

    expect(geminiMock.getCalls()).toHaveLength(0);
  });

  test('T1-R4.4: On-demand "AI-herkenning" in PARTS mode sends single batch with compact top 25-30% strips and updates sanitized bundle names', async ({
    page,
  }) => {
    const geminiMock = await installGeminiRouteMock(page, (call) => ({
      status: 200,
      jsonBody: {
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify(
                    buildSchemaCompatibleGeminiPayload(call.responseSchema, [
                      {
                        pageIndex: 0,
                        startsNewPart: true,
                        titel: 'Mars der Muzikanten',
                        instrument: '1e Trompet in Bb',
                        partijNummer: '1',
                        stemming: 'Bb',
                        paginaInPartij: 1,
                      },
                      {
                        pageIndex: 1,
                        startsNewPart: false,
                        titel: 'Mars der Muzikanten',
                        instrument: '1e Trompet in Bb',
                        partijNummer: '1',
                        stemming: 'Bb',
                        paginaInPartij: 2,
                      },
                    ]),
                  ),
                },
              ],
            },
          },
        ],
      },
    }));

    const harness = await bootFreshApp(page);
    await instellingenButton(page).click();
    const dialog = settingsDialog(page);
    await geminiApiKeyInput(dialog).fill('AIzaSyTestPartsKey');
    await settingsSaveButton(dialog).click();

    await harness.feedFrame(
      await createPortraitPartSheet({ seed: 410, pageNumber: '1' }),
    );
    await scanNuButton(page).click();
    await harness.feedFrame(
      await createPortraitPartSheet({ seed: 411, pageNumber: '2', isContinuation: true }),
    );
    await scanNuButton(page).click();

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(2);

    await aiHerkenningButton(page).click();

    await expect.poll(() => geminiMock.getCalls().length).toBe(1);
    const call = geminiMock.getCalls()[0];
    expect(call.model).toContain('gemini-3-flash-preview');
    expect(call.responseMimeType).toBe('application/json');
    expect(call.responseSchema).toBeTruthy();
    expect(call.promptText.length).toBeLessThanOrEqual(1_800);
    expect(call.strips).toHaveLength(2);
    for (const strip of call.strips) {
      expect(strip.widthPx).toBeLessThanOrEqual(1_200);
      expect(strip.byteLength).toBeLessThanOrEqual(180_000);
      expect(strip.aspectRatio).toBeGreaterThan(2.0);
      expect(strip.aspectRatio).toBeLessThan(3.4);
    }

    await expect(allBundleGroups(page)).toHaveCount(1);
    await expect(bundleFilenameInput(bundleGroup(page, 0))).toHaveValue(/Trompet/i);
  });

  test('T1-R4.5: On-demand "AI-herkenning" in BOOK mode sends stitched top 12%+bottom 12% strips and caches analyzed pages', async ({
    page,
  }) => {
    const geminiMock = await installGeminiRouteMock(page, (call) => ({
      status: 200,
      jsonBody: {
        candidates: [
          {
            content: {
              parts: [
                {
                  text: JSON.stringify(
                    buildSchemaCompatibleGeminiPayload(call.responseSchema, [
                      {
                        pageIndex: 0,
                        gedruktPaginanummer: '12',
                        hoofdstuk: 'Hoofdstuk 3',
                        oefeningenEnTitels: ['Oefening 14: Arpeggio'],
                      },
                      {
                        pageIndex: 1,
                        gedruktPaginanummer: '13',
                        hoofdstuk: 'Hoofdstuk 3',
                        oefeningenEnTitels: ['Oefening 15: Etude'],
                      },
                    ]),
                  ),
                },
              ],
            },
          },
        ],
      },
    }));

    const harness = await bootFreshApp(page);
    await instellingenButton(page).click();
    const dialog = settingsDialog(page);
    await geminiApiKeyInput(dialog).fill('AIzaSyTestBookKey');
    await settingsSaveButton(dialog).click();

    await lesboekModeTab(page).click();
    await harness.feedFrame(await createYellowedUnevenBookSpread({ seed: 420 }));
    await scanNuButton(page).click();

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(2);

    await aiHerkenningButton(page).click();
    await expect.poll(() => geminiMock.getCalls().length).toBe(1);

    const call = geminiMock.getCalls()[0];
    expect(call.strips).toHaveLength(2);
    for (const strip of call.strips) {
      expect(strip.widthPx).toBeLessThanOrEqual(1_200);
      expect(strip.aspectRatio).toBeGreaterThan(2.2);
      expect(strip.aspectRatio).toBeLessThan(3.8);
    }

    await expect(pageNumberInput(pageCard(page, 0))).toHaveValue('12');
    await expect(pageNumberInput(pageCard(page, 1))).toHaveValue('13');

    // Second click must skip already-analyzed pages (0 strips sent)
    await expect(aiHerkenningButton(page)).toContainText(/0/);
    if (await aiHerkenningButton(page).isEnabled()) {
      await aiHerkenningButton(page).click();
      const settleDeadline = Date.now() + 400;
      await expect
        .poll(
          async () => {
            await inspectIndexedDb(page);
            expect(geminiMock.getCalls()).toHaveLength(1);
            return Date.now() >= settleDeadline;
          },
          { timeout: 5_000, intervals: [100] },
        )
        .toBe(true);
    }
    expect(geminiMock.getCalls()).toHaveLength(1);
  });

  // =========================================================================
  // R5: Dutch Mobile UI, ReviewGrid Actions, 300 DPI PDF & ZIP Export
  // =========================================================================

  test('T1-R5.1: ScannerView switches between Partijen and Lesboek modes and shows dashed seam guide only in BOOK mode', async ({
    page,
  }) => {
    await bootFreshApp(page);
    await expect(partijenModeTab(page)).toBeVisible();
    await expect(bookSeamLine(page)).toBeHidden();

    await lesboekModeTab(page).click();
    await expect(bookSeamLine(page)).toBeVisible();

    await partijenModeTab(page).click();
    await expect(bookSeamLine(page)).toBeHidden();
  });

  test('T1-R5.2: Instellingen modal updates stabilizationMs (1200) and sensitivity and persists across reload', async ({
    page,
  }) => {
    await bootFreshApp(page);
    await instellingenButton(page).click();
    const dialog = settingsDialog(page);
    await expect(dialog).toBeVisible();

    await stabilizationMsInput(dialog).fill('1200');
    await sensitivityInput(dialog).fill('0.75');
    await settingsSaveButton(dialog).click();
    await expect(dialog).toBeHidden();

    await page.reload({ waitUntil: 'domcontentloaded' });
    await instellingenButton(page).click();
    const reopened = settingsDialog(page);
    await expect(stabilizationMsInput(reopened)).toHaveValue('1200');
  });

  test('T1-R5.3: ReviewGrid supports Hoeken aanpassen (QuadEditorModal), Partij splitsen, and Samenvoegen met vorige', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);
    for (let i = 0; i < 2; i += 1) {
      await harness.feedFrame(
        await createPortraitPartSheet({
          seed: 510 + i,
          pageNumber: String(i + 1),
          isContinuation: i === 1,
        }),
      );
      await scanNuButton(page).click();
    }

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(2);
    await expect(allBundleGroups(page)).toHaveCount(1);

    await expect
      .poll(async () => (await inspectIndexedDb(page)).processedBlobs.length)
      .toBeGreaterThanOrEqual(4);

    const dbBeforeQuad = await inspectIndexedDb(page);
    const beforeHashes = new Map<string, string>();
    for (const b of dbBeforeQuad.processedBlobs) {
      const buf = await readBlobFromIndexedDb(page, 'processedBlobs', b.key);
      beforeHashes.set(b.key, createHash('sha256').update(buf).digest('hex'));
    }

    // QuadEditorModal corner drag + confirm
    await hoekenAanpassenButton(pageCard(page, 0)).click();
    const quadDlg = quadEditorDialog(page);
    await expect(quadDlg).toBeVisible();
    const handle0 = quadCornerHandle(quadDlg, 0);
    await expect(handle0).toBeVisible();
    const box = await handle0.boundingBox();
    expect(box).not.toBeNull();
    await page.mouse.move(box!.x + box!.width / 2, box!.y + box!.height / 2);
    await page.mouse.down();
    await page.mouse.move(box!.x + box!.width / 2 + 24, box!.y + box!.height / 2 + 24);
    await page.mouse.up();
    await quadConfirmButton(quadDlg).click();
    await expect(quadDlg).toBeHidden();

    // Verify processedBlobs updates/re-processes after quadConfirmButton
    await expect
      .poll(
        async () => {
          const dbNow = await inspectIndexedDb(page);
          if (dbNow.processedBlobs.some((b) => !beforeHashes.has(b.key))) {
            return true;
          }
          for (const b of dbNow.processedBlobs) {
            const prevHash = beforeHashes.get(b.key);
            if (!prevHash) return true;
            try {
              const buf = await readBlobFromIndexedDb(page, 'processedBlobs', b.key);
              const nowHash = createHash('sha256').update(buf).digest('hex');
              if (nowHash !== prevHash) return true;
            } catch (err) {
              if (err instanceof Error && err.message.includes('Missing blob')) {
                // Transient rotated key deleted mid-poll; retry next poll
                return false;
              }
              throw err;
            }
          }
          return false;
        },
        { timeout: 20_000 },
      )
      .toBe(true);

    // Split bundle at page 2 -> 2 bundles
    await partijSplitsenButton(pageCard(page, 1)).click();
    await expect(allBundleGroups(page)).toHaveCount(2);

    // Merge bundle 2 back with previous -> 1 bundle
    await samenvoegenVorigeButton(bundleGroup(page, 1)).click();
    await expect(allBundleGroups(page)).toHaveCount(1);
  });

  test('T1-R5.4: ReviewGrid inline editing of filename (PARTS) and page number / exercise titles (BOOK) reflects in export', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);
    await lesboekModeTab(page).click();
    await harness.feedFrame(await createYellowedUnevenBookSpread({ seed: 520 }));
    await scanNuButton(page).click();

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(2);

    await pageNumberInput(pageCard(page, 0)).fill('42');
    await exerciseTitlesInput(pageCard(page, 0)).fill('Oefening 99: Staccato');
    await bundleFilenameInput(bundleGroup(page, 0)).fill('Gitaarboek_Deel2');

    await exporterenButton(page).click();
    const dlPromise = page.waitForEvent('download');
    await page
      .getByRole('button', { name: /Download PDF|PDF downloaden/i })
      .first()
      .click();
    const download = await dlPromise;

    expect(download.suggestedFilename()).toContain('Gitaarboek_Deel2');
    const pdf = await inspectDownloadedPdf(download);
    const outlineTitles = pdf.flattenedOutlines.map((o) => o.title).join(' | ');
    expect(outlineTitles).toContain('42');
    expect(outlineTitles).toContain('Oefening 99: Staccato');
  });

  test('T1-R5.5: PARTS export generates valid ZIP with individual 300 DPI A4 portrait and landscape PDFs', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);

    await harness.feedFrame(
      await createPortraitPartSheet({ seed: 530, instrument: 'Trompet 1' }),
    );
    await scanNuButton(page).click();
    await nieuwePartijButton(page).click();

    await harness.feedFrame(
      await createLandscapeMarchBooklet({ seed: 531, instrument: 'Trombone 1' }),
    );
    await scanNuButton(page).click();

    await controlerenButton(page).click();
    await expect(allBundleGroups(page)).toHaveCount(2);

    await exporterenButton(page).click();
    const dlPromise = page.waitForEvent('download');
    await downloadZipButton(page).click();
    const zipDownload = await dlPromise;

    const zip = await inspectDownloadedZip(zipDownload);
    expect(zip.hasUnsafePaths).toBe(false);
    expect(zip.entryNames).toHaveLength(2);

    const pdfs = Object.values(zip.pdfEntries);
    expect(pdfs.some((p) => p.pages[0].isExactA4Portrait)).toBe(true);
    expect(pdfs.some((p) => p.pages[0].isExactA4Landscape)).toBe(true);
  });

  test('T1-R5.6: BOOK export generates 300 DPI A4 PDF with /Outlines bookmarks mapped to exact 0-based page indices', async ({
    page,
  }) => {
    const harness = await bootFreshApp(page);
    await lesboekModeTab(page).click();
    await harness.feedFrame(
      await createYellowedUnevenBookSpread({
        seed: 540,
        leftPageNumber: '10',
        rightPageNumber: '11',
      }),
    );
    await scanNuButton(page).click();

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(2);

    await pageNumberInput(pageCard(page, 0)).fill('10');
    await exerciseTitlesInput(pageCard(page, 0)).fill('Etude 10A');
    await pageNumberInput(pageCard(page, 1)).fill('11');
    await exerciseTitlesInput(pageCard(page, 1)).fill('Etude 11B');

    await exporterenButton(page).click();
    const dlPromise = page.waitForEvent('download');
    await page
      .getByRole('button', { name: /Download PDF|PDF downloaden/i })
      .first()
      .click();
    const download = await dlPromise;

    const pdf = await inspectDownloadedPdf(download);
    expect(pdf.pageCount).toBe(2);
    expect(pdf.pages[0].isExactA4Portrait).toBe(true);
    expect(pdf.pages[1].isExactA4Portrait).toBe(true);
    expect(pdf.flattenedOutlines.length).toBeGreaterThanOrEqual(2);
    expect(
      pdf.flattenedOutlines.some(
        (o) => o.pageIndex === 0 && /10|Etude 10A/.test(o.title),
      ),
    ).toBe(true);
    expect(
      pdf.flattenedOutlines.some(
        (o) => o.pageIndex === 1 && /11|Etude 11B/.test(o.title),
      ),
    ).toBe(true);
  });

  // =========================================================================
  // R6: Installable Offline PWA, Subpath /muziekscanner/ & SW WASM Precache
  // =========================================================================

  test('T1-R6.1: Web App Manifest at /muziekscanner/manifest.webmanifest is valid Dutch PWA config and icons return 200', async ({
    page,
  }) => {
    await page.goto('./');
    const manifestRes = await page.request.get('/muziekscanner/manifest.webmanifest');
    expect(manifestRes.status()).toBe(200);
    const manifest = (await manifestRes.json()) as {
      lang: string;
      start_url: string;
      scope: string;
      display: string;
      icons: Array<{ src: string; sizes: string }>;
    };
    expect(manifest.lang).toBe('nl');
    expect(manifest.start_url).toBe('/muziekscanner/');
    expect(manifest.scope).toBe('/muziekscanner/');
    expect(manifest.display).toBe('standalone');
    expect(manifest.icons.length).toBeGreaterThanOrEqual(2);

    for (const icon of manifest.icons) {
      const iconUrl = new URL(icon.src, 'http://localhost:4179/muziekscanner/').toString();
      const iconRes = await page.request.get(iconUrl);
      expect(iconRes.status()).toBe(200);
    }
  });

  test('T1-R6.2: Service Worker registers under /muziekscanner/ scope and becomes activated', async ({
    page,
  }) => {
    await page.goto('./');
    await waitForServiceWorkerReady(page);

    const swState = await page.evaluate(async () => {
      const reg = await navigator.serviceWorker.ready;
      return {
        scope: reg.scope,
        activeState: reg.active?.state,
        hasController: navigator.serviceWorker.controller !== null,
      };
    });

    expect(swState.scope).toBe('http://localhost:4179/muziekscanner/');
    expect(swState.activeState).toBe('activated');
    expect(swState.hasController).toBe(true);
  });

  test('T1-R6.3: Workbox precache contains app shell, worker bundle, and OpenCV WASM under /muziekscanner/', async ({
    page,
  }) => {
    await page.goto('./');
    await waitForServiceWorkerReady(page);

    const cachedEntries = await page.evaluate(async () => {
      const cacheNames = await caches.keys();
      const entries: Array<{ url: string; byteLength: number }> = [];
      for (const name of cacheNames) {
        const cache = await caches.open(name);
        const reqs = await cache.keys();
        for (const r of reqs) {
          const resp = await cache.match(r);
          const byteLength = resp ? (await resp.arrayBuffer()).byteLength : 0;
          entries.push({ url: r.url, byteLength });
        }
      }
      return entries;
    });

    const cachedUrls = cachedEntries.map((e) => e.url);
    expect(cachedUrls.some((u) => u.includes('/muziekscanner/index.html'))).toBe(true);
    expect(cachedUrls.some((u) => u.endsWith('.js'))).toBe(true);
    expect(cachedUrls.some((u) => u.endsWith('.css'))).toBe(true);
    expect(
      cachedEntries.some(
        (e) =>
          e.url.includes('/muziekscanner/') &&
          (e.url.endsWith('.wasm') ||
            (e.url.endsWith('.js') && e.byteLength > 5 * 1024 * 1024)),
      ),
    ).toBe(true);
  });

  test('T1-R6.4: Navigating offline after SW activation renders full Dutch app shell with zero 404/console errors', async ({
    page,
    context,
  }) => {
    const { pageErrors, consoleErrors } = trackRuntimeErrors(page);
    await page.goto('./');
    await waitForServiceWorkerReady(page);

    await context.setOffline(true);
    const res = await page.goto('/muziekscanner/');
    expect(res?.status()).toBe(200);

    await expect(partijenModeTab(page)).toBeVisible();
    await expect(scanNuButton(page)).toBeVisible();
    expect(pageErrors).toEqual([]);
    expect(consoleErrors).toEqual([]);
  });

  test('T1-R6.5: Offline reload + capture + OpenCV Web Worker processing runs cleanly from SW precache', async ({
    page,
    context,
  }) => {
    const harness = await bootFreshApp(page);
    await waitForServiceWorkerReady(page);

    await context.setOffline(true);
    await page.reload({ waitUntil: 'domcontentloaded' });

    const sheet = await createSkewedSheetOnDarkTable({ seed: 605, skewDeg: 20 });
    await harness.feedFrame(sheet);
    await scanNuButton(page).click();

    await controlerenButton(page).click();
    await expect(allPageCards(page)).toHaveCount(1);

    await expect
      .poll(async () => (await inspectIndexedDb(page)).processedBlobs.length)
      .toBeGreaterThanOrEqual(2);

    const db = await inspectIndexedDb(page);
    expect(db.processedBlobs.length).toBeGreaterThanOrEqual(2);
  });

  test('T1-R6.6: Subpath PWA icons and root assets resolve strictly under /muziekscanner/ with zero failed asset requests', async ({
    page,
  }) => {
    const failedResponses: Array<{ url: string; status: number }> = [];
    page.on('response', (res) => {
      if (res.status() >= 400) {
        failedResponses.push({ url: res.url(), status: res.status() });
      }
    });

    await page.goto('./');
    await expect(scanNuButton(page)).toBeVisible();

    const assetUrls = await page.evaluate(() => {
      const links = Array.from(document.querySelectorAll('link[href], script[src]'));
      return links.map(
        (el) => el.getAttribute('href') ?? el.getAttribute('src') ?? '',
      );
    });

    for (const url of assetUrls) {
      if (url && !url.startsWith('http')) {
        expect(url.startsWith('/muziekscanner/') || url.startsWith('./')).toBe(true);
      }
    }
    expect(failedResponses).toEqual([]);
  });
});
